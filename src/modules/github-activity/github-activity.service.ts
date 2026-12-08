import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createDiscordOutbox } from "../../integrations/discord/outbox";
import type { Http } from "../../integrations/discord/webhook";
import { projects } from "../../integrations/github/webhook";
import type { ProductDestinations } from "../../integrations/github/destinations";

export const activityChannel = "1579685691040727141";
const labels = { "issue-opened": "Issue opened", "issue-closed": "Issue closed", "pr-merged": "PR merged" };

export interface Activity {
  kind: keyof typeof labels;
  repo_id: number;
  number: number;
  occurred_at: string;
}

type ActivityRow = Activity & { event_key: string; attempts: number };

function message(job: ActivityRow) {
  const [repo] = projects.get(job.repo_id)!;
  const path = job.kind === "pr-merged" ? "pull" : "issues";
  return {
    content: `**${repo}** · ${labels[job.kind]} · [#${job.number}](<https://github.com/${repo}/${path}/${job.number}>)`,
    allowed_mentions: { parse: [] }
  };
}

export function createActivityService(databasePath: string, destinations: ProductDestinations, http: Http) {
  if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const db = new Database(databasePath, { create: true, strict: true });
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS github_activity (
      event_key TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, number INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('issue-opened','issue-closed','pr-merged')), occurred_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','sent','unconfirmed','failed')),
      ready_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, message_id TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS github_activity_ready ON github_activity(ready_at) WHERE state='queued';
    CREATE TABLE IF NOT EXISTS github_activity_deliveries (
      delivery_id TEXT PRIMARY KEY, event_key TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS github_activity_limits (
      destination TEXT PRIMARY KEY, resume_at INTEGER NOT NULL
    ) STRICT;
  `);
  const outbox = createDiscordOutbox<ActivityRow>(
    db, "github_activity", destinations, http, job => [job.event_key], message
  );

  const record = db.transaction((delivery: string, activity: Activity) => {
    const { repo_id, number, kind, occurred_at } = activity;
    // One issue can close again after a reopen, whereas each PR merges only once.
    const key = [repo_id, kind, number].join(":") + (kind === "issue-closed" ? ":" + occurred_at : "");
    db.query("INSERT OR IGNORE INTO github_activity_deliveries VALUES(?,?)").run(delivery, key);
    if (!db.query("SELECT 1 FROM github_activity_deliveries WHERE delivery_id=? AND event_key=?").get(delivery, key)) {
      return "conflict";
    }
    db.query(`INSERT OR IGNORE INTO github_activity(event_key,repo_id,number,kind,occurred_at,state,ready_at)
              VALUES(?,?,?,?,?,'queued',?)`).run(key, repo_id, number, kind, occurred_at, Date.now());
    return db.query<{state: string}, [string]>("SELECT state FROM github_activity WHERE event_key=?").get(key)!.state;
  });
  function enqueue(delivery: string, activity: Activity) {
    if (outbox.closing) return "unavailable";
    const state = record.immediate(delivery, activity);
    if (state === "queued") outbox.schedule();
    return state;
  }
  return { enqueue, verify: outbox.verify, close: outbox.close };
}
