import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestAccess } from "../src/modules/test-access/test-access";
import { Queue } from "../src/modules/support/queue.service";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));
const id = "1111111111111111111", owner = "2222222222222222222", room = "3333333333333333333";
const token = "arlo_test_" + "x".repeat(43);
const answer = "42 — relay-test-K7M4";
const question = "relay-test-K7M4: What is 17 + 25?";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "arlo-test-grant-"));
  const grantPath = join(dir, "grant.json");
  const queue = new Queue(":memory:");
  cleanups.push(() => { queue.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now();
  const grant = {
    sha256: createHash("sha256").update(token).digest("hex"),
    issuedAt: now - 1000, expiresAt: now + 60_000, channelId: room, answer, question,
  };
  function saveGrant(value: unknown) { writeFileSync(grantPath, JSON.stringify(value)); }
  saveGrant(grant);
  const sends: unknown[] = [];
  const handle = createTestAccess(queue, async input => {
    sends.push(input);
    return `https://discord.com/channels/4444444444444444444/${room}/5555555555555555555`;
  }, { guildOwnerId: owner, grantPath });
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  function call(path: string, body?: unknown) {
    return handle(new Request("https://relay.invalid" + path, {
      method: body === undefined ? "GET" : "POST", headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  }
  return { now, grant, saveGrant, grantPath, queue, call, headers, sends, handle };
}

test("one synthetic owner question can be answered and acknowledged without exposing other messages", async () => {
  const { queue, call, sends, now } = fixture();
  const foreignId = "6111111111111111111", secondId = "7111111111111111111";
  queue.enqueue({ id: foreignId, channelId: room, authorId: "other", question }, now - 400);
  queue.enqueue({ id, channelId: room, authorId: owner, question }, now - 300);
  queue.enqueue({ id: secondId, channelId: room, authorId: owner, question }, now - 200);
  queue.saveOwnerGuidance({ messageId: secondId, channelId: room, authorId: owner, text: "Private support guidance" });
  expect((await call("/owner-guidance")).status).toBe(403);
  const pending = await (await call("/pending?limit=3")).json();
  expect(pending).not.toHaveProperty("owner_guidance");
  expect(pending.requests).toEqual([{ request_id: id, channel_id: room, author_id: owner, question }]);
  for (const forbidden of [
    { request_id: foreignId, answer }, { request_id: secondId, answer },
    { request_id: id, answer: "arbitrary public reply" }, { request_id: id, answer, escalate: true },
    { request_id: id, answer, channel_id: "another-room" },
  ]) expect((await call("/reply", forbidden)).status).toBe(403);
  expect((await call("/ack", { request_id: id })).status).toBe(403);
  expect(await (await call("/reply", { request_id: id, answer })).json())
    .toEqual(await (await call("/reply", { request_id: id, answer, escalate: false })).json());
  expect(sends.length).toBe(1);
  expect((await (await call("/unreported")).json()).receipts.map((r: {request_id: string}) => r.request_id)).toEqual([id]);
  expect((await call("/ack", { request_id: id })).status).toBe(200);
  expect((await call("/ack", { request_id: id })).status).toBe(200);
  expect(await (await call("/unreported")).json()).toEqual({ receipts: [] });
  expect(await (await call("/pending")).json()).toEqual({ requests: [] });
  expect((await call("/reply", { request_id: secondId, answer })).status).toBe(403);
});

test("denies malformed, expired, future, overly long, incorrect and revoked grants", async () => {
  const { saveGrant, grant, now, call, grantPath } = fixture();
  for (const delta of [
    { issuedAt: now - 1000, expiresAt: now - 1 }, { issuedAt: now + 1000 },
    { expiresAt: grant.issuedAt + 900_001 }, { sha256: "f".repeat(64) }, { channelId: 123 },
  ]) {
    saveGrant({ ...grant, ...delta });
    expect((await call("/pending")).status).toBe(401);
  }
  rmSync(grantPath);
  expect((await call("/pending")).status).toBe(401);
});

test("cannot use other endpoints, oversized or revoked in-flight writes", async () => {
  const { call, handle, headers, grantPath, queue, sends } = fixture();
  queue.enqueue({ id, channelId: room, authorId: owner, question });
  for (const path of ["/search", "/announce", "/pending/", "/%70ending", "/github/releases"]) {
    expect((await call(path)).status).toBe(403);
  }
  expect((await call("/reply", { request_id: id, answer: "x".repeat(14000) })).status).toBe(413);
  expect((await call("/pending?limit=0")).status).toBe(400);
  const stream = new TransformStream<Uint8Array>();
  const result = handle(new Request("https://relay.invalid/reply", { method: "POST", headers, body: stream.readable }));
  const writer = stream.writable.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify({ request_id: id, answer })));
  rmSync(grantPath);
  await writer.close();
  expect((await result).status).toBe(401);
  expect(sends.length).toBe(0);
});
