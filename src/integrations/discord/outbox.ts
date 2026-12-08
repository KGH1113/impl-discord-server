import type { Database } from "bun:sqlite";
import { checkDestination, publishWebhook, type DiscordWebhookMessage, type Http, type WebhookDestination } from "./webhook";

const tables = {
  github_releases: { limits: "github_release_limits", where: "repo_id=? AND release_id=?", order: "release_id" },
  github_activity: { limits: "github_activity_limits", where: "event_key=?", order: "rowid" }
} as const;

// SQL identifiers come only from the two deployment-owned table definitions.
export function createDiscordOutbox<Job extends { attempts: number; repo_id: number }>(
  db: Database, queue: keyof typeof tables, destinations: ReadonlyMap<number, WebhookDestination>, http: Http,
  identity: (job: Job) => (string | number)[], message: (job: Job) => DiscordWebhookMessage
) {
  const { limits, where, order } = tables[queue];
  // Only channel IDs enter SQL. Webhook credentials stay out of the ledger.
  // The legacy 'discord' cooldown remains effective across a routing change.
  const routeValues = [...destinations].flatMap(([repoId, target]) => [repoId, target.channelId]);
  const nextJob = db.query<Job & { due: number }, (string | number)[]>(`
    WITH routes(repo_id, channel) AS (VALUES ${[...destinations.keys()].map(() => "(?,?)").join(",")})
    SELECT j.*, MAX(j.ready_at, COALESCE(l.resume_at,0),
      COALESCE((SELECT resume_at FROM ${limits} WHERE destination='discord'),0)) AS due
    FROM ${queue} j JOIN routes r ON j.repo_id=r.repo_id
    LEFT JOIN ${limits} l ON l.destination=r.channel
    WHERE j.state='queued' ORDER BY due,j.ready_at,j.${order} LIMIT 1
  `);
  let closing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;

  async function drain() {
    while (!closing) {
      const job = nextJob.get(...routeValues);
      if (!job || job.due > Date.now()) return;
      const { channelId, webhookUrl } = destinations.get(job.repo_id)!;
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
          db.query(`INSERT INTO ${limits} VALUES(?,?) ON CONFLICT(destination) DO UPDATE SET resume_at=MAX(resume_at,excluded.resume_at)`)
            .run(result.global ? "discord" : channelId, next);
          db.query(`UPDATE ${queue} SET state='queued',ready_at=? WHERE ${where}`).run(next, ...id);
        }).immediate();
        continue;
      }
      db.query(`UPDATE ${queue} SET state=?, message_id=? WHERE ${where}`)
        .run(result.state, result.state === "sent" ? result.messageId : null, ...id);
      if (result.state !== "sent") console.error(queue + " requires review", ...id, result.state);
    }
  }

  function schedule(minimumDelay = 0) {
    if (closing || running) return;
    clearTimeout(timer);
    const pending = nextJob.get(...routeValues);
    if (!pending) return;
    timer = setTimeout(() => {
      let backoff = 0;
      running = drain().catch(() => {
        console.error(queue + " worker unavailable");
        backoff = 30_000;
      }).finally(() => { running = undefined; schedule(backoff); });
    }, Math.min(2_147_483_647, Math.max(minimumDelay, pending.due - Date.now(), 0)));
    timer.unref();
  }

  async function verify(repoId: number) {
    if (closing) return false;
    db.query(`SELECT 1 FROM ${queue} LIMIT 1`).get();
    const target = destinations.get(repoId);
    return !!target && checkDestination(http, target.webhookUrl, target.channelId).catch(() => false);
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
