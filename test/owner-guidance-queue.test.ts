import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "../src/modules/support/queue.service";

const input = { channelId: "222222222222222222", authorId: "333333333333333333", text: "답변은 간결하게" };

test("guidance is idempotent, ordered by Discord message and recoverable across pages and restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "support-guidance-"));
  const path = join(dir, "queue.sqlite");
  let queue = new Queue(path);
  try {
    const ids = Array.from({ length: 12 }, (_, n) => String(99999999999999996n + BigInt(n)));
    // Out-of-order gateway deliveries and 17/18-digit snowflakes.
    for (const messageId of [...ids].reverse()) expect(queue.saveOwnerGuidance({ ...input, messageId })).toBe("saved");
    const latest = "100000000000000012";
    expect(queue.saveOwnerGuidance({ ...input, messageId: latest, text: "요청하면 기술적으로 설명", sourceMessageId: ids[0] })).toBe("saved");
    expect(queue.saveOwnerGuidance({ ...input, messageId: latest, text: "재전달" })).toBe("duplicate");
    queue.close();
    queue = new Queue(path);
    const first = queue.listOwnerGuidance();
    expect(first.owner_guidance[0]).toEqual({ message_id: latest, channel_id: input.channelId,
      author_id: input.authorId, source_message_id: ids[0], text: "요청하면 기술적으로 설명" });
    expect(first.owner_guidance.length).toBe(8);
    expect(first.owner_guidance_next_before).toBe(first.owner_guidance.at(-1)?.message_id);
    const older = queue.listOwnerGuidance(first.owner_guidance_next_before);
    expect(older.owner_guidance_next_before).toBeUndefined();
    expect([...first.owner_guidance, ...older.owner_guidance].map(record => record.message_id))
      .toEqual([latest, ...ids.reverse()]);
    expect(() => queue.listOwnerGuidance("bad")).toThrow("Invalid guidance cursor");
    expect(() => queue.saveOwnerGuidance({ ...input, messageId: latest, text: " " })).toThrow();
    expect(() => queue.saveOwnerGuidance({ ...input, messageId: latest, text: "🙂".repeat(2001) })).toThrow();
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adding guidance to an existing database preserves questions and excludes guidance from question retention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "support-guidance-upgrade-"));
  const path = join(dir, "queue.sqlite");
  let queue = new Queue(path);
  try {
    queue.enqueue({ id: "old", channelId: input.channelId, authorId: input.authorId, question: "help" });
    queue.close();
    const db = new Database(path);
    db.exec("DROP TABLE owner_support_guidance");
    db.close();
    queue = new Queue(path);
    expect(queue.pending()[0].request_id).toBe("old");
    queue.saveOwnerGuidance({ ...input, messageId: "444444444444444444" });
    await queue.reply("old", "answered", async () => "https://discord.com/channels/1/2/3");
    queue.acknowledge("old");
    expect(queue.cleanup(Date.now() + 31 * 86400_000)).toBe(1);
    expect(queue.listOwnerGuidance().owner_guidance).toHaveLength(1);
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
