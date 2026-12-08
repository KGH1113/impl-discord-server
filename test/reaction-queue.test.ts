import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "../src/modules/support/queue.service";

const question = { id: "123", channelId: "456", authorId: "789", question: "Can you help?" };
const receipt = "https://discord.com/channels/1/456/999";

test("reaction outbox survives restart, ignores stale delivery and publishes a single final state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arlo-reactions-"));
  const path = join(dir, "queue.sqlite");
  let queue = new Queue(path);
  try {
    queue.enqueue(question);
    expect(queue.nextReactions()).toEqual([{ request_id: "123", channel_id: "456", status: "queued" }]);
    queue.close();
    queue = new Queue(path);
    expect(queue.pending()).toHaveLength(1);
    expect(queue.nextReactions()[0].status).toBe("queued");
    queue.beginProcessing("123");
    queue.markReaction("123", "queued");
    expect(queue.nextReactions()[0].status).toBe("processing");
    queue.markReaction("123", "processing");
    expect(queue.pending()).toEqual([]);
    expect(() => queue.beginProcessing("123")).toThrow("Already processing");
    await queue.reply("123", "Let’s ask the owner", async () => receipt, true);
    queue.deferReaction("123", "processing");
    expect(queue.nextReactions()[0].status).toBe("escalated");
    queue.acknowledge("123");
    expect(() => queue.beginProcessing("123")).toThrow("Already answered");
    queue.markReaction("123", "escalated");
    expect(queue.enqueue(question)).toBe("duplicate");
    expect(queue.nextReactions()).toEqual([]);
  } finally { queue.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("abandoned research returns to queue, while ambiguous Discord delivery goes to retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arlo-expiry-"));
  const path = join(dir, "queue.sqlite");
  const queue = new Queue(path);
  const db = new Database(path);
  try {
    queue.enqueue(question);
    queue.beginProcessing("123");
    db.run("UPDATE questions SET processing_until = 1 WHERE id = '123'");
    expect(queue.pending()[0].request_id).toBe("123");
    expect(queue.nextReactions()[0].status).toBe("queued");
    await expect(queue.reply("123", "Answer", async () => { throw Error("unknown send status"); })).rejects.toThrow();
    expect(queue.nextReactions()[0].status).toBe("retrying");
    queue.deferReaction("123", "retrying");
    queue.enqueue({ ...question, id: "124" });
    expect(queue.nextReactions().map(r => r.request_id)).toEqual(["124"]);
    await queue.reply("123", "Answer", async ({ reconcileOnly }) => {
      expect(reconcileOnly).toBe(true);
      return receipt;
    });
    expect(queue.nextReactions().find(r => r.request_id === "123")?.status).toBe("answered");
  } finally { db.close(); queue.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("three active research and publication tasks share capacity", async () => {
  const queue = new Queue(":memory:");
  try {
    for (const id of ["1", "2", "3", "4"]) queue.enqueue({ ...question, id, authorId: id });
    for (const id of ["1", "2", "3"]) queue.beginProcessing(id);
    expect(() => queue.beginProcessing("4")).toThrow("Too many");
    await expect(queue.reply("4", "answer", async () => receipt)).rejects.toThrow("Too many");
    await queue.reply("1", "answer", async () => receipt);
    expect(queue.beginProcessing("4")).toEqual({ request_id: "4", status: "processing" });
  } finally { queue.close(); }
});

test("migration leaves historical replies and unanswered records intact without reacting retroactively", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arlo-migrate-"));
  const path = join(dir, "queue.sqlite");
  let queue = new Queue(path);
  try {
    queue.enqueue(question);
    queue.enqueue({ ...question, id: "124" });
    await queue.reply("123", "old answer", async () => receipt);
    queue.close();
    const db = new Database(path);
    try {
      db.exec(`DROP INDEX questions_reaction_outbox;
        DROP INDEX questions_research_leases;
        ALTER TABLE questions DROP COLUMN reaction_status;
        ALTER TABLE questions DROP COLUMN reaction_due_at;
        ALTER TABLE questions DROP COLUMN reaction_failures;
        ALTER TABLE questions DROP COLUMN processing_until;`);
    } finally { db.close(); }
    queue = new Queue(path);
    expect(queue.nextReactions()).toEqual([]);
    expect(queue.pending().map(q => q.request_id)).toEqual(["124"]);
    expect(queue.unreported()[0].message_url).toBe(receipt);
    queue.beginProcessing("124");
    expect(queue.nextReactions()).toEqual([{ request_id: "124", channel_id: "456", status: "processing" }]);
  } finally { queue.close(); rmSync(dir, { recursive: true, force: true }); }
});
