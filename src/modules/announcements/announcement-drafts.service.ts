import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { Config } from "../../config/env";
import { HttpError } from "../support/queue.service";
import type { AnnouncementInput } from "./announcements.service";

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const lease = 2 * 60 * 1000;
const products = new Set([
  "TUFReplay", "Element", "EnhancedCountdown", "TUFHelperLite", "TUFExtension", "web-adofai", "IMPL Pings"
]);

export interface DraftInput {
  request_id: string;
  text: string;
  product?: string;
  role_id?: string;
}

export interface Draft {
  request_id: string;
  text: string;
  product: string | null;
  role_id: string | null;
  created_at: number;
  expires_at: number;
  preview_status: "unsent" | "sending" | "failed" | "sent";
  preview_attempts: number;
  preview_nonce: string;
  status: "pending" | "approved" | "rejected" | "expired" | "published";
  message_url: string | null;
}

type Row = Omit<Draft, "preview_nonce"> & {
  preview_after: number;
};

export function createAnnouncementDrafts(
  config: Config,
  publish: (input: AnnouncementInput) => Promise<{message_url: string}>,
  resolveProduct: (product: string) => Promise<string | undefined>,
  now: () => number = Date.now
) {
  const { guildId, botId, ownerId, announcementChannelId, pingRoleIds } = config.discord;
  const scope = [guildId, botId, announcementChannelId, ownerId].join(":");
  const db = new Database(config.databasePath, { create: true, strict: true });
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS announcement_drafts (
      scope TEXT NOT NULL,
      request_id TEXT NOT NULL,
      text TEXT NOT NULL,
      product TEXT,
      role_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','published')),
      preview_status TEXT NOT NULL DEFAULT 'unsent' CHECK(preview_status IN ('unsent','sending','failed','sent')),
      preview_attempts INTEGER NOT NULL DEFAULT 0,
      preview_after INTEGER NOT NULL DEFAULT 0,
      preview_claim TEXT,
      publish_after INTEGER NOT NULL DEFAULT 0,
      publish_claim TEXT,
      message_url TEXT,
      PRIMARY KEY(scope, request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS announcement_drafts_recent ON announcement_drafts(scope, created_at DESC);
  `);
  const byId = db.query<Row, [string, string]>("SELECT * FROM announcement_drafts WHERE scope=? AND request_id=?");
  function row(id: string) {
    const saved = byId.get(scope, id);
    if (!saved) throw new HttpError(404, "Unknown announcement draft");
    return saved;
  }
  function digest(id: string) {
    return createHash("sha256").update(`${scope}:${id}`).digest("hex");
  }
  function view(saved: Row): Draft {
    const { request_id, text, product, role_id, created_at, expires_at, preview_attempts, message_url } = saved;
    const at = now();
    const status = saved.status === "pending" && expires_at <= at ? "expired" : saved.status;
    const preview_status = saved.preview_status === "sending" && saved.preview_after <= at ? "failed" : saved.preview_status;
    return { request_id, text, product, role_id, created_at, expires_at, preview_status, preview_attempts, message_url, status,
      preview_nonce: `D${digest(request_id).slice(0, 24)}` };
  }
  function get(id: string) { return view(row(id)); }
  function allowedRole(id: string | null) {
    if (id !== null && (!/^\d{17,20}$/.test(id) || id === guildId || !pingRoleIds.includes(id))) {
      throw new HttpError(403, "Role is not an approved announcement target");
    }
  }
  function sameDraft(saved: Row, input: DraftInput) {
    if (saved.text !== input.text || saved.product !== (input.product ?? null) ||
        (!saved.product && saved.role_id !== (input.role_id ?? null))) {
      throw new HttpError(409, "Draft request ID already belongs to a different announcement");
    }
    return view(saved);
  }
  async function create(input: DraftInput): Promise<Draft> {
    if (!config.ownerToken || !announcementChannelId) throw new HttpError(503, "Announcement publishing is not configured");
    if (!input || typeof input.request_id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(input.request_id) ||
        (input.role_id !== undefined && typeof input.role_id !== "string") ||
        Object.keys(input).some(k => !["request_id", "text", "product", "role_id"].includes(k))) {
      throw new HttpError(400, "Invalid announcement draft fields or request ID");
    }
    if (typeof input.text !== "string" || input.text.length > 1900 ||
        !input.text.replace(/[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu, "") ||
        /@everyone|@here|<(?:@[!&]?|#)\d+>/i.test(input.text)) {
      throw new HttpError(400, "Use 1–1900 characters of visible text without embedded mentions");
    }
    if (input.product !== undefined && (input.role_id !== undefined || !products.has(input.product))) {
      throw new HttpError(400, "Select one named product or one approved role ID");
    }
    const saved = byId.get(scope, input.request_id);
    if (saved) return sameDraft(saved, input);
    const roleId = input.product ? await resolveProduct(input.product) : input.role_id;
    if (input.product && !roleId) throw new HttpError(400, "Product role is unavailable");
    allowedRole(roleId ?? null);
    return db.transaction(() => {
      const retry = byId.get(scope, input.request_id);
      if (retry) return sameDraft(retry, input);
      const at = now();
      const usage = db.query<{hourly: number; daily: number}, [number, string, number]>(`
        SELECT count(*) FILTER(WHERE created_at>?) AS hourly, count(*) AS daily
        FROM announcement_drafts WHERE scope=? AND created_at>?
      `).get(at - hour, scope, at - day)!;
      if (usage.hourly >= 3 || usage.daily >= 12) throw new HttpError(429, "Announcement draft limit reached");
      db.query(`INSERT INTO announcement_drafts(scope,request_id,text,product,role_id,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?)`).run(scope, input.request_id, input.text, input.product ?? null, roleId ?? null, at, at + day);
      return get(input.request_id);
    }).immediate();
  }

  // A lost DM response may have delivered a button. Each retry uses the same
  // nonce and the adapter reconciles that preview before sending again.
  async function notify(id: string, send: (draft: Draft) => Promise<void>): Promise<Draft> {
    const claim = randomUUID();
    const at = now();
    const acquired = db.query(`UPDATE announcement_drafts SET preview_status='sending', preview_claim=?,
        preview_attempts=preview_attempts+1, preview_after=?
      WHERE scope=? AND request_id=? AND status='pending' AND expires_at>?
        AND preview_status!='sent' AND preview_attempts<3 AND preview_after<=?`)
      .run(claim, at + lease, scope, id, at, at).changes;
    if (acquired) {
      let outcome: "sent" | "failed" = "sent";
      try { await send(get(id)); } catch { outcome = "failed"; }
      db.query(`UPDATE announcement_drafts SET preview_status=?, preview_claim=NULL
        WHERE scope=? AND request_id=? AND preview_claim=?`).run(outcome, scope, id, claim);
    }
    return get(id);
  }

  function checkOwner(actorId: string) {
    if (!actorId || actorId !== ownerId) throw new HttpError(403, "Only the configured Discord owner may decide");
  }
  function reject(id: string, actorId: string): Draft {
    checkOwner(actorId);
    return db.transaction(() => {
      const draft = get(id);
      if (draft.status === "expired") throw new HttpError(410, "Draft approval period has ended");
      if (draft.status === "rejected") return draft;
      if (draft.status !== "pending") throw new HttpError(409, "An approved announcement cannot be cancelled here");
      db.query("UPDATE announcement_drafts SET status='rejected' WHERE scope=? AND request_id=?").run(scope, id);
      return get(id);
    }).immediate();
  }
  async function approve(id: string, actorId: string): Promise<Draft> {
    checkOwner(actorId);
    const claim = randomUUID();
    const draft = db.transaction(() => {
      const current = get(id);
      if (current.status === "expired") throw new HttpError(410, "Draft approval period has ended");
      if (current.status === "rejected") throw new HttpError(409, "Draft was cancelled");
      if (current.status === "published") return current;
      allowedRole(current.role_id);
      const at = now();
      const acquired = db.query(`UPDATE announcement_drafts SET status='approved', publish_claim=?, publish_after=?
        WHERE scope=? AND request_id=? AND (publish_claim IS NULL OR publish_after<=?)`)
        .run(claim, at + lease, scope, id, at).changes;
      if (!acquired) throw new HttpError(409, "Publishing is already in progress");
      return current;
    }).immediate();
    if (draft.status === "published") return draft;
    try {
      const receipt = await publish({
        request_id: `draft_${digest(id)}`, text: draft.text, role_id: draft.role_id ?? undefined
      });
      db.query(`UPDATE announcement_drafts SET status='published',message_url=?,publish_claim=NULL
        WHERE scope=? AND request_id=? AND status='approved'`).run(receipt.message_url, scope, id);
    } finally {
      db.query(`UPDATE announcement_drafts SET publish_claim=NULL WHERE scope=? AND request_id=? AND publish_claim=?`)
        .run(scope, id, claim);
    }
    return get(id);
  }
  return { create, get, notify, reject, approve, close: () => db.close() };
}
