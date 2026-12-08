import type { Database } from "bun:sqlite";
import { checkDestination, publishWebhook, type DiscordWebhookMessage, type Http } from "./webhook";

const tables = {
  github_releases: { limits: "github_release_limits", where: "repo_id=? AND release_id=?", order: "release_id" },
  github_activity: { limits: "github_activity_limits", where: "event_key=?", order: "rowid" }
} as const;

// SQL identifiers come only from the two deployment-owned table definitions.
export function createDiscordOutbox<Job extends { attempts: number }>(
  db: Database, queue: keyof typeof tables, channelId: string, webhookUrl: string, http: Http,
  identity: (job: Job) => (string | number)[], message: (job: Job) => DiscordWebhookMessage
) {
  const { limits, where, order } = tables[queue];
  let closing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;

  async function drain() {
    while (!closing) {
      const limit = db.query<{resume_at: number}, []>(`SELECT resume_at FROM ${limits} WHERE destination='discord'`).get();
      if (limit && limit.resume_at > Date.now()) return;
      const job = db.query<Job, [number]>(
        `SELECT * FROM ${queue} WHERE state='queued' AND ready_at<=? ORDER BY ready_at,${order} LIMIT 1`
      ).get(Date.now());
      if (!job) return;
      const id = identity(job);
      // A failed read-only destination check can be repeated safely after restart.
      if (!await checkDestination(http, webhookUrl, channelId).catch(() => false)) {
        const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(job.attempts, 8));
        db.query(`UPDATE ${queue} SET ready_at=?,attempts=attempts+1 WHERE ${where} AND state='queued'`)
          .run(Date.now() + delay, ...id);
        console.error(queue + " destination unavailable", ...id);
        continue;
      }
      // Commit before the external POST. Another process or a restarted worker
      // cannot resend an ambiguous delivery without an operator's reconciliation.
      const claim = db.query(`UPDATE ${queue} SET state='unconfirmed',attempts=attempts+1
        WHERE ${where} AND state='queued' AND ready_at<=?`).run(...id, Date.now());
      if (!claim.changes) continue;
      const result = await publishWebhook(http, webhookUrl, channelId, message(job));
      if (result.state === "retry") {
        const next = Date.now() + result.delayMs;
        db.transaction(() => {
          db.query(`INSERT INTO ${limits} VALUES('discord',?) ON CONFLICT(destination) DO UPDATE SET resume_at=MAX(resume_at,excluded.resume_at)`).run(next);
          db.query(`UPDATE ${queue} SET state='queued',ready_at=? WHERE ${where}`).run(next, ...id);
        }).immediate();
        return;
      }
      db.query(`UPDATE ${queue} SET state=?, message_id=? WHERE ${where}`)
        .run(result.state, result.state === "sent" ? result.messageId : null, ...id);
      if (result.state !== "sent") console.error(queue + " requires review", ...id, result.state);
    }
  }

  function schedule(minimumDelay = 0) {
    if (closing || running) return;
    clearTimeout(timer);
    const pending = db.query<{due: number | null}, []>(`
      SELECT MAX(MIN(ready_at), COALESCE((SELECT resume_at FROM ${limits} WHERE destination='discord'),0)) AS due
      FROM ${queue} WHERE state='queued'
    `).get()!;
    if (pending.due === null) return;
    timer = setTimeout(() => {
      let backoff = 0;
      running = drain().catch(() => {
        console.error(queue + " worker unavailable");
        backoff = 30_000;
      }).finally(() => { running = undefined; schedule(backoff); });
    }, Math.min(2_147_483_647, Math.max(minimumDelay, pending.due - Date.now(), 0)));
    timer.unref();
  }

  async function verify() {
    if (closing) return false;
    db.query(`SELECT 1 FROM ${queue} LIMIT 1`).get();
    return checkDestination(http, webhookUrl, channelId).catch(() => false);
  }

  async function close() {
    closing = true;
    clearTimeout(timer);
    await running;
    db.close();
  }
  schedule();
  return { schedule, verify, close, get closing() { return closing; } };
}
