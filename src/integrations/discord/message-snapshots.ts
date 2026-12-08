import { Database } from "bun:sqlite";
import { dirname, join, resolve } from "node:path";

export interface MessageSnapshot {
  authorId?: string;
  text: string;
  attachments: string[];
  editedAt?: number;
}

export interface MessageSnapshots {
  get(id: string): MessageSnapshot | undefined;
  set(id: string, snapshot: MessageSnapshot): void;
  delete(id: string): void;
}

const RETENTION_MS = 7 * 86_400_000;
const MAX_MESSAGES = 10_000;
type Row = { author_id: string | null; text: string; attachments: string; edited_at: number | null };

export function openMessageSnapshots(relayDatabasePath: string): MessageSnapshots & { close(): void } {
  const path = relayDatabasePath === ":memory:" ? ":memory:" : join(dirname(relayDatabasePath), "discord-message-snapshots.sqlite");
  if (path !== ":memory:" && resolve(path) === resolve(relayDatabasePath)) {
    throw new Error("Discord message snapshots require their own database");
  }
  const db = new Database(path, { create: true, strict: true });
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS message_snapshots (
      id TEXT PRIMARY KEY, author_id TEXT, text TEXT NOT NULL, attachments TEXT NOT NULL,
      edited_at INTEGER, stored_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS snapshot_age ON message_snapshots(stored_at);
    CREATE TRIGGER IF NOT EXISTS limit_snapshots AFTER INSERT ON message_snapshots
      WHEN (SELECT count(*) FROM message_snapshots) > ${MAX_MESSAGES}
      BEGIN
        DELETE FROM message_snapshots WHERE rowid = (
          SELECT rowid FROM message_snapshots ORDER BY stored_at, rowid LIMIT 1
        );
      END;
  `);
  const purge = db.query("DELETE FROM message_snapshots WHERE stored_at <= ?");
  const read = db.query<Row, [string, number]>(
    "SELECT author_id, text, attachments, edited_at FROM message_snapshots WHERE id = ? AND stored_at > ?",
  );
  const upsert = db.query(`
    INSERT INTO message_snapshots (id, author_id, text, attachments, edited_at, stored_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      author_id = coalesce(excluded.author_id, message_snapshots.author_id),
      text = excluded.text, attachments = excluded.attachments,
      edited_at = excluded.edited_at, stored_at = excluded.stored_at
    WHERE message_snapshots.edited_at IS NULL OR excluded.edited_at >= message_snapshots.edited_at
  `);
  const remove = db.query("DELETE FROM message_snapshots WHERE id = ?");
  let writesSincePrune = 0;
  function prune() {
    purge.run(Date.now() - RETENTION_MS);
    writesSincePrune = 0;
  }
  prune();
  const hourly = setInterval(() => {
    try { prune(); } catch { console.error("Discord message snapshot cleanup failed"); }
  }, 3_600_000);
  hourly.unref();

  return {
    get(id) {
      const row = read.get(id, Date.now() - RETENTION_MS);
      if (!row) return;
      return {
        ...(row.author_id ? { authorId: row.author_id } : {}),
        text: row.text, attachments: JSON.parse(row.attachments) as string[],
        ...(row.edited_at === null ? {} : { editedAt: row.edited_at }),
      };
    },
    set(id, snapshot) {
      if (!/^\d{1,20}$/.test(id)) return;
      if (++writesSincePrune >= 256) prune();
      const files = snapshot.attachments.filter(name => name && !/[\\/:\r\n]/.test(name))
        .slice(0, 10).map(name => name.slice(0, 255));
      const author = snapshot.authorId && /^\d{1,20}$/.test(snapshot.authorId) ? snapshot.authorId : null;
      upsert.run(id, author, snapshot.text.slice(0, 4000), JSON.stringify(files),
        snapshot.editedAt !== undefined && Number.isSafeInteger(snapshot.editedAt) ? snapshot.editedAt : null, Date.now());
    },
    delete(id) { remove.run(id); },
    close() { clearInterval(hourly); db.close(); },
  };
}
