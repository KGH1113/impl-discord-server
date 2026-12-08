import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { checkDestination, publish, type Http } from "./github-releases.discord";

type ReleaseRow = { repo_id: number; release_id: number; tag: string; attempts: number };

export function createGithubReleaseService(databasePath: string, webhookUrl: string, http: Http) {
  if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const db = new Database(databasePath, { create: true, strict: true });
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS github_releases (
      repo_id INTEGER NOT NULL, release_id INTEGER NOT NULL, tag TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','sent','unconfirmed','failed')),
      ready_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, message_id TEXT,
      PRIMARY KEY(repo_id, release_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS github_releases_ready ON github_releases(ready_at) WHERE state='queued';
    CREATE TABLE IF NOT EXISTS github_release_deliveries (
      delivery_id TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, release_id INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS github_release_limits (
      destination TEXT PRIMARY KEY, resume_at INTEGER NOT NULL
    ) STRICT;
  `);

  const record = db.transaction((delivery: string, repo: number, release: number, tag: string) => {
    db.query("INSERT OR IGNORE INTO github_release_deliveries VALUES(?,?,?)").run(delivery, repo, release);
    const identity = db.query("SELECT 1 FROM github_release_deliveries WHERE delivery_id=? AND repo_id=? AND release_id=?")
      .get(delivery, repo, release);
    if (!identity) return "conflict";
    db.query("INSERT OR IGNORE INTO github_releases(repo_id,release_id,tag,state,ready_at) VALUES(?,?,?,'queued',?)")
      .run(repo, release, tag, Date.now());
    return db.query<{state: string}, [number, number]>("SELECT state FROM github_releases WHERE repo_id=? AND release_id=?")
      .get(repo, release)!.state;
  });

  let closing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;

  async function drain() {
    while (!closing) {
      const limit = db.query<{resume_at: number}, []>("SELECT resume_at FROM github_release_limits WHERE destination='discord'").get();
      if (limit && limit.resume_at > Date.now()) return;
      const job = db.query<ReleaseRow, [number]>(
        "SELECT * FROM github_releases WHERE state='queued' AND ready_at<=? ORDER BY ready_at,release_id LIMIT 1"
      ).get(Date.now());
      if (!job) return;
      const { repo_id, release_id, tag, attempts } = job;
      // A failed read-only destination check can be repeated safely after restart.
      if (!await checkDestination(http, webhookUrl).catch(() => false)) {
        const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts, 8));
        db.query("UPDATE github_releases SET ready_at=?,attempts=attempts+1 WHERE repo_id=? AND release_id=? AND state='queued'")
          .run(Date.now() + delay, repo_id, release_id);
        console.error("GitHub release destination unavailable", repo_id, release_id);
        continue;
      }
      // Commit before the external POST. Another process or a restarted worker
      // cannot resend an ambiguous delivery without an operator's reconciliation.
      const claim = db.query(`UPDATE github_releases SET state='unconfirmed',attempts=attempts+1
        WHERE repo_id=? AND release_id=? AND state='queued' AND ready_at<=?`).run(repo_id, release_id, Date.now());
      if (!claim.changes) continue;
      const result = await publish(http, webhookUrl, repo_id, tag);
      if (result.state === "retry") {
        const next = Date.now() + result.delayMs;
        db.transaction(() => {
          db.query("INSERT INTO github_release_limits VALUES('discord',?) ON CONFLICT(destination) DO UPDATE SET resume_at=MAX(resume_at,excluded.resume_at)").run(next);
          db.query("UPDATE github_releases SET state='queued',ready_at=? WHERE repo_id=? AND release_id=?").run(next, repo_id, release_id);
        }).immediate();
        return;
      }
      db.query("UPDATE github_releases SET state=?, message_id=? WHERE repo_id=? AND release_id=?")
        .run(result.state, result.state === "sent" ? result.messageId : null, repo_id, release_id);
      if (result.state !== "sent") console.error("GitHub release requires review", repo_id, release_id, result.state);
    }
  }

  function schedule(minimumDelay = 0) {
    if (closing || running) return;
    clearTimeout(timer);
    const pending = db.query<{due: number | null}, []>(`
      SELECT MAX(MIN(ready_at), COALESCE((SELECT resume_at FROM github_release_limits WHERE destination='discord'),0)) AS due
      FROM github_releases WHERE state='queued'
    `).get()!;
    if (pending.due === null) return;
    timer = setTimeout(() => {
      let backoff = 0;
      running = drain().catch(() => {
        console.error("GitHub release worker unavailable");
        backoff = 30_000;
      }).finally(() => { running = undefined; schedule(backoff); });
    }, Math.min(2_147_483_647, Math.max(minimumDelay, pending.due - Date.now(), 0)));
    timer.unref();
  }

  function enqueue(delivery: string, repo: number, release: number, tag: string) {
    if (closing) return "unavailable";
    const state = record.immediate(delivery, repo, release, tag);
    if (state === "queued") schedule();
    return state;
  }

  async function verify() {
    db.query("SELECT 1 FROM github_releases LIMIT 1").get();
    return checkDestination(http, webhookUrl).catch(() => false);
  }

  async function close() {
    closing = true;
    clearTimeout(timer);
    await running;
    db.close();
  }
  schedule();
  return { enqueue, verify, close };
}
