import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "../src/modules/support/queue.service";

const input = { id: "100", authorId: "owner", channelId: "test", question: "test question" };

test("test lookup requires the exact channel, author, question and issuance window", () => {
  const now = Date.now();
  const scope = { ...input, issuedAt: now - 100, expiresAt: now + 60000 };
  const queue = new Queue(":memory:");
  try {
    expect(queue.enqueue(input, scope.issuedAt)).toBe("queued");
    for (const diff of [
      { authorId: "different" }, { channelId: "other-room" }, { question: "Test question" },
      { issuedAt: scope.issuedAt + 1 }, { expiresAt: scope.issuedAt }, { issuedAt: now + 10000 }
    ]) {
      expect(queue.findTestRequest({ ...scope, ...diff })).toBeNull();
    }
    expect(queue.findTestRequest(scope)).toMatchObject({
      request_id: input.id, question: input.question, pending: true, acknowledged: false, message_url: null
    });
  } finally { queue.close(); }
});

test("earliest matching request stays pinned across identical inputs, retries, ACK and restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scoped-queue-"));
  const path = join(dir, "relay.sqlite");
  const queue = new Queue(path);
  const second = new Queue(path);
  const now = Date.now();
  const scope = { ...input, issuedAt: now - 100, expiresAt: now + 60000 };
  const url = "https://discord.com/channels/1/2/3";
  try {
    expect(queue.enqueue({ ...input, id: "101" }, now)).toBe("queued");
    expect(queue.enqueue(input, now)).toBe("queued");
    expect(queue.findTestRequest(scope)?.request_id).toBe(input.id);
    expect(queue.enqueue({ ...input, id: "099" }, now - 1)).toBe("queued");
    const gate = Promise.withResolvers<string>();
    const attempt = queue.reply(input.id, "42", () => gate.promise);
    expect(second.findTestRequest(scope)).toMatchObject({
      request_id: input.id, pending: false, answer: "42", escalate: false
    });
    gate.reject(new Error("simulated transport loss"));
    await expect(attempt).rejects.toMatchObject({ status: 503 });
    expect(queue.findTestRequest(scope)).toMatchObject({ pending: false, answer: "42" });
    await queue.reply(input.id, "42", async () => url);
    expect(second.findTestRequest(scope)).toMatchObject({ request_id: input.id, message_url: url, acknowledged: false });
    second.acknowledge(input.id);
    const reopened = new Queue(path);
    try {
      expect(reopened.findTestRequest(scope)).toMatchObject({
        request_id: input.id, message_url: url, acknowledged: true, pending: false
      });
    } finally { reopened.close(); }
  } finally {
    queue.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
