import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue, PostNotSentError } from "../src/modules/support/queue.service";

const paths: string[] = [];
const open: Queue[] = [];
function connect(path = ":memory:") {
  const queue = new Queue(path);
  open.push(queue);
  return queue;
}
function persistent() {
  const dir = mkdtempSync(join(tmpdir(), "arlo-queue-"));
  paths.push(dir);
  return join(dir, "relay.sqlite");
}
afterEach(() => {
  for (const queue of open.splice(0)) queue.close();
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const question = { id: "1", authorId: "user", channelId: "101", question: "How do I update?" };
const url = "https://discord.com/channels/11/101/55";
const success = async () => url;

describe("durable relay queue", () => {
  test("duplicate gateway deliveries do not count twice; limits survive another connection", () => {
    const path = persistent();
    const a = connect(path);
    const b = connect(path);
    const now = Date.now();
    expect(a.enqueue(question, now)).toBe("queued");
    expect(b.enqueue(question, now)).toBe("duplicate");
    for (const id of ["2", "3"]) expect(a.enqueue({ ...question, id }, now)).toBe("queued");
    expect(b.enqueue({ ...question, id: "4" }, now + 299_999)).toBe("limited");
    expect(b.enqueue({ ...question, id: "4" }, now + 300_000)).toBe("queued");
    expect(a.pending().map(q => q.request_id)).toEqual(["1", "2", "3"]);
  });

  test("same answer returns durable receipt across connections and different answer conflicts", async () => {
    const path = persistent();
    const a = connect(path);
    const b = connect(path);
    a.enqueue(question);
    let calls = 0;
    const post = async () => { calls++; return url; };
    expect(await a.reply("1", "answer", post)).toEqual({ message_url: url });
    expect(await b.reply("1", "answer", post)).toEqual({ message_url: url });
    await expect(b.reply("1", "changed", post)).rejects.toMatchObject({ status: 409 });
    expect(calls).toBe(1);
    expect(a.pending()).toEqual([]);
    expect(b.unreported()).toEqual([{ request_id: "1", question: question.question, answer: "answer", message_url: url }]);
    expect(a.acknowledge("1")).toEqual(b.acknowledge("1"));
    expect(b.unreported()).toEqual([]);
    expect(b.cleanup(Date.now() + 31 * 86400_000)).toBe(1);
    expect(await b.reply("1", "answer", post)).toEqual({ message_url: url });
    expect(calls).toBe(1);
  });

  test("unknown delivery is reconciled, never blindly posted again", async () => {
    const a = connect();
    a.enqueue(question);
    await expect(a.reply("1", "answer", async input => {
      expect(input.reconcileOnly).toBe(false);
      throw new Error("Response lost");
    })).rejects.toMatchObject({ status: 503 });
    expect(a.unreported()).toEqual([]);
    await expect(a.reply("1", "answer", async input => {
      expect(input.reconcileOnly).toBe(true);
      throw new PostNotSentError(503, "Lookup unavailable");
    })).rejects.toMatchObject({ status: 503 });
    expect(await a.reply("1", "answer", async input => {
      expect(input.reconcileOnly).toBe(true);
      return url;
    })).toEqual({ message_url: url });
  });

  test("a known rejection of the first delivery can be retried", async () => {
    const a = connect();
    a.enqueue(question);
    await expect(a.reply("1", "answer", async () => {
      throw new PostNotSentError(429, "Discord rate limit");
    })).rejects.toMatchObject({ status: 429 });
    expect(await a.reply("1", "answer", async input => {
      expect(input.reconcileOnly).toBe(false);
      return url;
    })).toEqual({ message_url: url });
  });

  test("busy reply cannot dispatch again; expired leases only allow reconciliation", async () => {
    const path = persistent();
    const a = connect(path);
    const b = connect(path);
    a.enqueue(question);
    const gate = Promise.withResolvers<string>();
    const original = a.reply("1", "answer", () => gate.promise);
    await expect(b.reply("1", "answer", success)).rejects.toMatchObject({ status: 409 });
    const db = new Database(path);
    db.run("UPDATE questions SET lease_until = 0 WHERE id = '1'");
    db.close();
    expect(b.pending()).toEqual([{ request_id: "1", channel_id: "101", author_id: "user", question: question.question,
      answer_to_retry: "answer", escalate: false }]);
    expect(await b.reply("1", "answer", async input => {
      expect(input.reconcileOnly).toBe(true);
      return url;
    })).toEqual({ message_url: url });
    gate.resolve(url);
    await expect(original).rejects.toMatchObject({ status: 409 });
    expect(await a.reply("1", "answer", success)).toEqual({ message_url: url });
  });

  test("three in-flight posts are the global maximum", async () => {
    const queue = connect();
    const gate = Promise.withResolvers<string>();
    for (const id of ["1", "2", "3", "4"]) queue.enqueue({ ...question, id, authorId: id });
    const inflight = ["1", "2", "3"].map(id => queue.reply(id, "answer", () => gate.promise));
    await expect(queue.reply("4", "answer", success)).rejects.toMatchObject({ status: 429 });
    gate.resolve(url);
    await Promise.all(inflight);
    expect(await queue.reply("4", "answer", success)).toEqual({ message_url: url });
  });

  test("an escalation choice persists through ambiguous sends and cannot change on retries", async () => {
    const path = persistent();
    const queue = connect(path);
    queue.enqueue(question);
    await expect(queue.reply("1", "Help", async input => {
      expect(input.escalate).toBe(true);
      throw new Error("Timeout");
    }, true)).rejects.toMatchObject({status: 503});
    const db = new Database(path);
    db.run("UPDATE questions SET ready_at = 0 WHERE id = '1'");
    db.close();
    const reopened = connect(path);
    expect(reopened.pending()[0]).toMatchObject({ answer_to_retry: "Help", escalate: true });
    await expect(reopened.reply("1", "Help", success)).rejects.toMatchObject({status: 409});
    expect(await reopened.reply("1", "Help", async input => {
      expect(input.escalate).toBe(true);
      expect(input.reconcileOnly).toBe(true);
      return url;
    }, true)).toEqual({ message_url: url });
    await expect(reopened.reply("1", "Help", success, false)).rejects.toMatchObject({status: 409});
  });

  test("upgrading a pre-escalation database retains the original answer hash and receipt", async () => {
    const path = persistent();
    const queue = connect(path);
    queue.enqueue(question);
    await queue.reply("1", "Legacy", success);
    const db = new Database(path);
    db.run("ALTER TABLE questions DROP COLUMN escalate");
    db.close();
    const reopened = connect(path);
    expect(await reopened.reply("1", "Legacy", () => { throw new Error("should not dispatch"); })).toEqual({message_url: url});
    await expect(reopened.reply("1", "Legacy", success, true)).rejects.toMatchObject({status: 409});
  });
});
