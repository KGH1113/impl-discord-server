import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const LEASE_MS = 2 * 60_000;
const PROCESSING_LEASE_MS = 10 * 60_000;
const RETRY_DELAY_MS = 60_000;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const GUIDANCE_PAGE_SIZE = 8;
const discordId = /^\d{17,20}$/;

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** The adapter has positive evidence its initial attempt did not create a Discord message. */
export class PostNotSentError extends HttpError {}

export interface Question {
  id: string;
  channelId: string;
  authorId: string;
  question: string;
}

export interface OwnerGuidanceInput {
  messageId: string;
  channelId: string;
  authorId: string;
  text: string;
  sourceMessageId?: string;
}

type GuidanceRecord = {
  message_id: string; channel_id: string; author_id: string; text: string; source_message_id: string | null;
};

export type ReactionStatus = "queued" | "processing" | "retrying" | "answered" | "escalated";
type ReactionUpdate = { request_id: string; channel_id: string; status: ReactionStatus };

export interface PostInput {
  requestId: string;
  channelId: string;
  answer: string;
  reconcileOnly: boolean;
  escalate?: boolean;
}

type TestRequestScope = {
  channelId: string; authorId: string; question: string; issuedAt: number; expiresAt: number;
};
type TestRequestRow = {
  request_id: string; channel_id: string; author_id: string; question: string;
  answer: string | null; message_url: string | null;
  acknowledged: number; pending: number; escalate: number;
};

type Pending = { request_id: string; channel_id: string; author_id: string; question: string; answer_to_retry?: string; escalate?: boolean };
type Receipt = { request_id: string; question: string; answer: string; message_url: string };
type Claim = { postedUrl: string } | { channelId: string; token: string; reconcileOnly: boolean };

function pageSize(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new HttpError(400, "limit must be an integer from 1 to 100");
  }
  return limit;
}

export class Queue {
  private readonly db: Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS questions (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        author_id TEXT,
        question TEXT,
        created_at INTEGER NOT NULL,
        ready_at INTEGER NOT NULL,
        answer TEXT,
        answer_hash TEXT,
        escalate INTEGER NOT NULL DEFAULT 0 CHECK(escalate IN (0, 1)),
        lease_token TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        message_url TEXT,
        posted_at INTEGER,
        acknowledged_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS questions_by_author ON questions(author_id, created_at);
      CREATE INDEX IF NOT EXISTS questions_pending ON questions(ready_at, created_at)
        WHERE message_url IS NULL;
      CREATE INDEX IF NOT EXISTS questions_unreported ON questions(posted_at)
        WHERE message_url IS NOT NULL AND acknowledged_at IS NULL;
      CREATE TABLE IF NOT EXISTS test_request_bindings (
        scope_hash TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS owner_support_guidance (
        message_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        author_id TEXT NOT NULL,
        text TEXT NOT NULL,
        source_message_id TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS owner_guidance_by_message
        ON owner_support_guidance(length(message_id) DESC, message_id DESC);
    `);
    this.db.transaction(() => {
      const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(questions)").all();
      if (!columns.some(column => column.name === "escalate")) {
        this.db.exec("ALTER TABLE questions ADD COLUMN escalate INTEGER NOT NULL DEFAULT 0 CHECK(escalate IN (0, 1))");
      }
      if (!columns.some(column => column.name === "reaction_status")) {
        // NULL for old rows: do not add unsolicited reactions to historic messages.
        this.db.exec(`
          ALTER TABLE questions ADD COLUMN reaction_status TEXT
            CHECK(reaction_status IN ('queued','processing','retrying','answered','escalated'));
          ALTER TABLE questions ADD COLUMN reaction_due_at INTEGER;
          ALTER TABLE questions ADD COLUMN reaction_failures INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE questions ADD COLUMN processing_until INTEGER NOT NULL DEFAULT 0;
          CREATE INDEX questions_reaction_outbox ON questions(reaction_due_at)
            WHERE reaction_due_at IS NOT NULL;
          CREATE INDEX questions_research_leases ON questions(processing_until)
            WHERE reaction_status = 'processing';
        `);
      }
    }).immediate();
  }

  saveOwnerGuidance(input: OwnerGuidanceInput): "saved" | "duplicate" {
    const { messageId, channelId, authorId, sourceMessageId } = input;
    if (![messageId, channelId, authorId].every(id => discordId.test(id)) ||
        (sourceMessageId !== undefined && !discordId.test(sourceMessageId))) {
      throw new HttpError(400, "Invalid Discord guidance source");
    }
    const text = input.text.trim();
    if (!text || text.length > 4000) throw new HttpError(400, "Guidance must contain 1–4000 characters");
    const saved = this.db.query(`
      INSERT INTO owner_support_guidance (message_id, channel_id, author_id, text, source_message_id)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING
    `).run(messageId, channelId, authorId, text, sourceMessageId ?? null);
    return saved.changes ? "saved" : "duplicate";
  }

  listOwnerGuidance(before?: string) {
    if (before !== undefined && !discordId.test(before)) throw new HttpError(400, "Invalid guidance cursor");
    // Discord snowflake order, even across a digit-length boundary or a late gateway delivery.
    const cursor = before === undefined ? [] : [before.length, before];
    const records = this.db.query<GuidanceRecord, (string | number)[]>(`
      SELECT message_id, channel_id, author_id, text, source_message_id FROM owner_support_guidance
      ${before === undefined ? "" : "WHERE (length(message_id), message_id) < (?, ?)"}
      ORDER BY length(message_id) DESC, message_id DESC LIMIT ?
    `).all(...cursor, GUIDANCE_PAGE_SIZE + 1);
    const more = records.length > GUIDANCE_PAGE_SIZE;
    if (more) records.pop();
    return {
      owner_guidance: records,
      ...(more && { owner_guidance_next_before: records[records.length - 1].message_id })
    };
  }

  enqueue(input: Question, now = Date.now()): "queued" | "duplicate" {
    const result = this.db.query(`
      INSERT INTO questions (id, channel_id, author_id, question, created_at, ready_at, reaction_status, reaction_due_at)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)
      ON CONFLICT(id) DO NOTHING
    `).run(input.id, input.channelId, input.authorId, input.question, now, now, now);
    return result.changes === 1 ? "queued" : "duplicate";
  }

  beginProcessing(id: string): { request_id: string; status: "processing" } {
    return this.db.transaction(() => {
      const now = Date.now();
      const row = this.db.query<{
        ready_at: number; processing_until: number; lease_until: number; message_url: string | null;
      }, [string]>("SELECT ready_at, processing_until, lease_until, message_url FROM questions WHERE id = ?").get(id);
      if (!row) throw new HttpError(404, "Unknown request");
      if (row.message_url !== null) throw new HttpError(409, "Already answered");
      if (row.processing_until > now || row.lease_until > now) throw new HttpError(409, "Already processing");
      if (row.ready_at > now) throw new HttpError(409, "Question is waiting to retry");
      this.checkCapacity(id, now);
      this.db.query(`UPDATE questions SET processing_until = ?, reaction_status = 'processing',
        reaction_due_at = ?, reaction_failures = 0 WHERE id = ?`).run(now + PROCESSING_LEASE_MS, now, id);
      return { request_id: id, status: "processing" as const };
    }).immediate();
  }

  private checkCapacity(id: string, now: number) {
    const active = this.db.query(`SELECT id FROM questions WHERE id != ? AND message_url IS NULL
      AND (processing_until > ? OR lease_until > ?) LIMIT 3`).all(id, now, now);
    if (active.length >= 3) throw new HttpError(429, "Too many requests in progress");
  }

  nextReactions(limit = 10): ReactionUpdate[] {
    const now = Date.now();
    // A worker can disappear during research or a Discord send. Lost send
    // receipts need reconciliation; abandoned research is eligible for pickup again.
    this.db.query(`UPDATE questions SET processing_until = 0, reaction_due_at = ?, reaction_failures = 0,
      reaction_status = CASE WHEN answer_hash IS NULL THEN 'queued' ELSE 'retrying' END
      WHERE reaction_status = 'processing' AND processing_until <= ? AND lease_until <= ?
        AND message_url IS NULL`).run(now, now, now);
    return this.db.query<ReactionUpdate, [number, number]>(`
      SELECT id AS request_id, channel_id, reaction_status AS status FROM questions
      WHERE reaction_due_at <= ? ORDER BY reaction_due_at, created_at, id LIMIT ?
    `).all(now, pageSize(limit));
  }

  markReaction(id: string, status: ReactionStatus): void {
    this.db.query(`UPDATE questions SET reaction_due_at = NULL, reaction_failures = 0
      WHERE id = ? AND reaction_status = ?`).run(id, status);
  }

  deferReaction(id: string, status: ReactionStatus): void {
    this.db.query(`UPDATE questions SET reaction_due_at = ? + MIN(3600000, 60000 * (1 << MIN(reaction_failures, 6))),
      reaction_failures = MIN(6, reaction_failures + 1)
      WHERE id = ? AND reaction_status = ? AND reaction_due_at IS NOT NULL`).run(Date.now(), id, status);
  }

  pending(limit = 3): Pending[] {
    const now = Date.now();
    const rows = this.db.query<{
      request_id: string; channel_id: string; author_id: string; question: string; answer: string | null; escalate: number;
    }, [number, number, number, number]>(`
      SELECT id AS request_id, channel_id, author_id, question, answer, escalate FROM questions
      WHERE message_url IS NULL AND ready_at <= ? AND lease_until <= ? AND processing_until <= ?
      ORDER BY ready_at, created_at, id LIMIT ?
    `).all(now, now, now, pageSize(limit));
    return rows.map(({ answer, escalate, ...question }) =>
      answer === null ? question : { ...question, answer_to_retry: answer, escalate: Boolean(escalate) });
  }

  findTestRequest(scope: TestRequestScope) {
    const { channelId, authorId, question, issuedAt, expiresAt } = scope;
    const now = Date.now();
    if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || now < issuedAt || now >= expiresAt) return null;
    const hash = createHash("sha256").update(JSON.stringify([channelId, authorId, question, issuedAt, expiresAt])).digest("hex");
    return this.db.transaction(() => {
      // Persist the first match: replies, acknowledgements, or a delayed gateway
      // event with an earlier timestamp must never move a grant to another ID.
      this.db.query(`
        INSERT OR IGNORE INTO test_request_bindings (scope_hash, request_id, expires_at)
        SELECT ?, id, ? FROM questions
        WHERE author_id = ? AND channel_id = ? AND question = ? AND created_at BETWEEN ? AND ?
        ORDER BY created_at, id LIMIT 1
      `).run(hash, expiresAt, authorId, channelId, question, issuedAt, expiresAt);
      const row = this.db.query<TestRequestRow, [number, number, number, string]>(`
        SELECT q.id AS request_id, q.channel_id, q.author_id, q.question, q.answer, q.message_url, q.escalate,
          q.acknowledged_at IS NOT NULL AS acknowledged,
          (q.message_url IS NULL AND q.ready_at <= ? AND q.lease_until <= ? AND q.processing_until <= ?) AS pending
        FROM test_request_bindings b JOIN questions q ON q.id = b.request_id
        WHERE b.scope_hash = ?
      `).get(now, now, now, hash);
      if (!row) return null;
      return { ...row, pending: Boolean(row.pending), acknowledged: Boolean(row.acknowledged), escalate: Boolean(row.escalate) };
    }).immediate();
  }

  private claim(id: string, answer: string, hash: string, escalate: boolean): Claim {
    return this.db.transaction((): Claim => {
      const now = Date.now();
      const row = this.db.query<{
        channel_id: string; answer_hash: string | null; escalate: number; lease_until: number; message_url: string | null;
      }, [string]>("SELECT channel_id, answer_hash, escalate, lease_until, message_url FROM questions WHERE id = ?").get(id);
      if (!row) throw new HttpError(404, "Unknown request");
      if (row.answer_hash !== null && (row.answer_hash !== hash || Boolean(row.escalate) !== escalate)) {
        throw new HttpError(409, "Answer or escalation differs from first attempt");
      }
      if (row.message_url !== null) return { postedUrl: row.message_url };
      if (row.lease_until > now) throw new HttpError(409, "This reply is already in progress");
      this.checkCapacity(id, now);
      const token = randomUUID();
      this.db.query(`
        UPDATE questions SET answer = ?, answer_hash = ?, escalate = ?, lease_token = ?, lease_until = ?,
          processing_until = 0, reaction_status = 'processing',
          reaction_due_at = CASE WHEN reaction_status = 'processing' THEN reaction_due_at ELSE ? END
        WHERE id = ?
      `).run(answer, hash, Number(escalate), token, now + LEASE_MS, now, id);
      return { token, channelId: row.channel_id, reconcileOnly: row.answer_hash !== null };
    }).immediate();
  }

  async reply(id: string, answer: string, poster: (input: PostInput) => Promise<string>, escalate = false): Promise<{ message_url: string }> {
    if (!answer.trim() || answer.length > 2000) throw new HttpError(400, "Answer must contain 1–2000 characters");
    // Preserve pre-escalation answer hashes for previously stored receipts.
    const hash = createHash("sha256").update(escalate ? "escalate\0" + answer : answer).digest("hex");
    const claim = this.claim(id, answer, hash, escalate);
    if ("postedUrl" in claim) return { message_url: claim.postedUrl };
    let url: string;
    try {
      url = await poster({ requestId: id, channelId: claim.channelId, answer, reconcileOnly: claim.reconcileOnly, escalate });
      if (!url) throw new Error("Missing Discord receipt");
    } catch (error) {
      // An interrupted HTTP response may mean Discord already published the message.
      // Only positively rejected first attempts may become sendable again.
      if (error instanceof PostNotSentError && !claim.reconcileOnly) {
        this.db.query(`
          UPDATE questions SET lease_token = NULL, lease_until = 0, ready_at = ?, answer = NULL, answer_hash = NULL,
            reaction_status = 'retrying', reaction_due_at = ?, reaction_failures = 0
          WHERE id = ? AND lease_token = ?
        `).run(Date.now() + RETRY_DELAY_MS, Date.now(), id, claim.token);
      } else {
        this.db.query(`
          UPDATE questions SET lease_token = NULL, lease_until = 0, ready_at = ?,
            reaction_status = 'retrying', reaction_due_at = ?, reaction_failures = 0 WHERE id = ? AND lease_token = ?
        `).run(Date.now() + RETRY_DELAY_MS, Date.now(), id, claim.token);
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "Discord delivery could not be confirmed. Retry the same answer.");
    }
    const saved = this.db.query(`
      UPDATE questions SET message_url = ?, posted_at = ?, lease_token = NULL, lease_until = 0,
        reaction_status = ?, reaction_due_at = ?, reaction_failures = 0
      WHERE id = ? AND lease_token = ?
    `).run(url, Date.now(), escalate ? "escalated" : "answered", Date.now(), id, claim.token);
    if (saved.changes === 0) throw new HttpError(409, "Reply ownership changed. Retry the same answer.");
    return { message_url: url };
  }

  unreported(limit = 20): Receipt[] {
    return this.db.query<Receipt, [number]>(`
      SELECT id AS request_id, question, answer, message_url FROM questions
      WHERE message_url IS NOT NULL AND acknowledged_at IS NULL
      ORDER BY posted_at, id LIMIT ?
    `).all(pageSize(limit));
  }

  acknowledge(id: string): { request_id: string; acknowledged: true } {
    const saved = this.db.query(`
      UPDATE questions SET acknowledged_at = COALESCE(acknowledged_at, ?) WHERE id = ? AND message_url IS NOT NULL
    `).run(Date.now(), id);
    if (saved.changes === 0) throw new HttpError(404, "No published receipt for this request");
    return { request_id: id, acknowledged: true };
  }

  cleanup(now = Date.now()): number {
    this.db.query("DELETE FROM test_request_bindings WHERE expires_at <= ?").run(now);
    return this.db.query(`
      UPDATE questions SET question = NULL, answer = NULL, author_id = NULL
      WHERE acknowledged_at <= ? AND question IS NOT NULL
    `).run(now - RETENTION_MS).changes;
  }

  close(): void {
    this.db.close();
  }
}
