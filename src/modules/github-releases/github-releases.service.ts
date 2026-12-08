import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { releaseMessage, type Http } from "./github-releases.discord";
import type { ProductDestinations } from "../../integrations/github/destinations";
import { createDiscordOutbox } from "../../integrations/discord/outbox";

type ReleaseRow = { repo_id: number; release_id: number; tag: string; attempts: number };

export function createGithubReleaseService(databasePath: string, destinations: ProductDestinations, http: Http) {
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

  const outbox = createDiscordOutbox<ReleaseRow>(
    db, "github_releases", destinations, http,
    job => [job.repo_id, job.release_id], job => releaseMessage(job.repo_id, job.tag)
  );

  function enqueue(delivery: string, repo: number, release: number, tag: string) {
    if (outbox.closing) return "unavailable";
    const state = record.immediate(delivery, repo, release, tag);
    if (state === "queued") outbox.schedule();
    return state;
  }

  return { enqueue, verify: outbox.verify, close: outbox.close };
}
