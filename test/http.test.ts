import { afterEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { createHash } from "node:crypto";
import { createApp } from "../src/app";
import type { Draft } from "../src/modules/announcements/announcement-drafts.service";
import { Queue } from "../src/modules/support/queue.service";

const token = "s".repeat(48);
const owner = "o".repeat(48);
const pickleWorker = "arlo_worker_" + "k".repeat(43);
const id = "1111111111111111111";
const databases: Queue[] = [];
afterEach(() => { databases.splice(0).forEach(db => db.close()); });
function fixture(releasesApp?: Pick<Elysia, "handle">, activityApp?: Pick<Elysia, "handle">,
  announcementDrafts?: NonNullable<Parameters<typeof createApp>[0]["announcementDrafts"]>) {
  const queue = new Queue(":memory:");
  databases.push(queue);
  const posts: string[] = [];
  const url = "https://discord.com/channels/1/2/3";
  const app = createApp({
    token, ownerToken: owner, pickleWorkerDigest: createHash("sha256").update(pickleWorker).digest("hex"),
    queue, ready: () => true,
    ...(announcementDrafts && { announcementDrafts }),
    post: async input => { posts.push(input.answer); return url; },
    publish: async () => ({ message_url: url }),
    search: async (scope, query) => ({ scope, query })
  }, releasesApp, activityApp);
  function request(path: string, credential?: string, body?: unknown) {
    const headers = new Headers();
    if (credential) headers.set("Authorization", "Bearer " + credential);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    return app.handle(new Request("http://localhost" + path, {
      method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body)
    }));
  }
  return { app, queue, posts, url, request };
}

test("poll, synchronous publication, lost response retry and private report acknowledgement", async () => {
  const { queue, request, posts, url } = fixture();
  queue.enqueue({ id, channelId: id, authorId: id, question: "Which release?" });
  expect((await (await request("/pending", token)).json()).requests[0].request_id).toBe(id);
  for (let i = 0; i < 2; i++) {
    const reply = await request("/reply", token, { request_id: id, answer: "The current stable release." });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ message_url: url });
  }
  expect(posts).toHaveLength(1);
  expect((await request("/reply", token, { request_id: id, answer: "Changed text" })).status).toBe(409);
  expect((await (await request("/unreported", token)).json()).receipts[0].message_url).toBe(url);
  expect((await request("/ack", token, { request_id: id })).status).toBe(200);
  expect(await (await request("/unreported", token)).json()).toEqual({ receipts: [] });
});

test("private routes enforce capabilities before validating input", async () => {
  const { request } = fixture();
  for (const path of ["/pending", "/processing", "/reply", "/unreported", "/ack", "/announce", "/search"]) {
    expect((await request(path)).status).toBe(401);
  }
  expect((await request("/announce", token, { text: "hi" })).status).toBe(403);
  expect((await request("/pending", owner)).status).toBe(403);
  expect((await request("/announce", owner, { request_id: "owner-123", text: "hi" })).status).toBe(200);
  expect((await request("/announce/", token, {})).status).toBe(404);
  expect((await request("/%61nnounce", token, {})).status).toBe(404);
  expect((await request("/reply", token, { request_id: id, answer: "" })).status).toBe(400);
  expect((await request("/pending?limit=0", token)).status).toBe(400);
  expect((await request("/search?scope=dm&q=hello", token)).status).toBe(400);
  expect((await request("/search?scope=qna&q=hello", owner)).status).toBe(200);
  expect((await request("/health")).headers.get("cache-control")).toContain("no-store");
});

test("only production readers see guidance, bundled with polls and successful research claims", async () => {
  const { queue, request } = fixture();
  queue.saveOwnerGuidance({ messageId: id, authorId: id, channelId: id, text: "Use a short example." });
  const page = queue.listOwnerGuidance();
  expect((await request("/owner-guidance")).status).toBe(401);
  for (const credential of [token, pickleWorker, owner]) {
    expect(await (await request("/owner-guidance", credential)).json()).toEqual(page);
    expect((await request("/owner-guidance", credential, { text: "other" })).status).toBe(404);
  }
  expect((await request("/owner-guidance?before=invalid", token)).status).toBe(400);
  expect(await (await request("/pending?limit=3", pickleWorker)).json()).toEqual({ requests: [] });
  queue.enqueue({ id, channelId: id, authorId: id, question: "How?" });
  expect(await (await request("/pending?limit=3", pickleWorker)).json()).toEqual({ requests: queue.pending(), ...page });
  queue.saveOwnerGuidance({ messageId: "1111111111111111112", authorId: id, channelId: id, text: "Prefer Korean." });
  expect(await (await request("/processing", pickleWorker, { request_id: id })).json())
    .toEqual({ request_id: id, status: "processing", ...queue.listOwnerGuidance() });
  expect((await request("/processing", pickleWorker, { request_id: id })).status).toBe(409);
});

test("Pickle worker claims an actual question once and cannot announce", async () => {
  const { request, queue } = fixture();
  queue.enqueue({ id, channelId: id, authorId: id, question: "How do I update?" });
  expect((await request("/processing", owner, { request_id: id })).status).toBe(403);
  expect((await request("/processing", pickleWorker + "x", { request_id: id })).status).toBe(401);
  expect((await request("/processing", pickleWorker, { request_id: "invalid" })).status).toBe(400);
  expect((await request("/announce", pickleWorker, { text: "hi" })).status).toBe(403);
  expect((await request("/pending", pickleWorker)).status).toBe(200);
  const claim = await request("/processing", pickleWorker, { request_id: id });
  expect(claim.status).toBe(200);
  expect(await claim.json()).toEqual({ request_id: id, status: "processing" });
  expect((await request("/processing", pickleWorker, { request_id: id })).status).toBe(409);
  expect(await (await request("/pending", pickleWorker)).json()).toEqual({ requests: [] });
});

test("an authenticated draft returns a bounded status receipt and can only be approved on Discord", async () => {
  const draft: Draft = {
    request_id: "draft-request", text: "Update to version 3", product: null, role_id: null,
    created_at: 1, expires_at: 2, preview_status: "sent", preview_attempts: 1, preview_nonce: "nonce",
    status: "pending", message_url: null
  };
  const { request } = fixture(undefined, undefined, { prepare: async () => draft, get: () => draft });
  const path = "/announcement-drafts";
  const payload = { request_id: draft.request_id, text: draft.text };
  expect((await request(path, undefined, payload)).status).toBe(401);
  expect((await request(path, pickleWorker, payload)).status).toBe(200);
  const result = await request(path + "?request_id=draft-request", pickleWorker);
  expect(await result.json()).toEqual({ request_id: draft.request_id, expires_at: 2, preview_status: "sent", status: "pending", message_url: null });
  expect((await request(path, pickleWorker)).status).toBe(400);
  expect((await request(path + "/approve", pickleWorker, payload)).status).toBe(404);
  expect((await request("/announce", pickleWorker, payload)).status).toBe(403);
});

test("only exact POST /github/releases reaches the independent raw-body handler", async () => {
  const captured: Request[] = [];
  const { app, request } = fixture({ handle: async req => {
    captured.push(req);
    if (req.headers.get("x-hub-signature-256") !== "test-signature") {
      return new Response("Webhook signature required", { status: 401 });
    }
    return new Response(await req.arrayBuffer(), { status: 202 });
  } });
  const body = Buffer.from(" \n" + "가".repeat(18_000) + "\r\n");
  const req = new Request("https://example.test/github/releases", {
    method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": "test-signature" }
  });
  const response = await app.handle(req);
  expect(captured).toEqual([req]);
  expect(response.status).toBe(202);
  expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
  expect((await request("/github/releases", owner, {})).status).toBe(401);
  expect((await request("/github/releases", token, {})).status).toBe(401);
  for (const path of ["/github/releases/", "/github/%72eleases", "/github/releases/other"]) {
    expect((await request(path, undefined, {})).status).toBe(404);
  }
  expect((await request("/github/releases")).status).toBe(404);
  expect(captured).toHaveLength(3);
  expect((await fixture().request("/github/releases", owner, {})).status).toBe(404);
  const signedOnly = new Request("https://example.test/pending", { headers: { "x-hub-signature-256": "test-signature" } });
  expect((await app.handle(signedOnly)).status).toBe(401);
});

test("only enabled GitHub endpoints receive the original POST body", async () => {
  const activity = { handle: async (req: Request) => new Response(await req.text(), { status: 202 }) };
  const { app, request } = fixture(undefined, activity);
  const original = '  {"action":"opened"}\n';
  const response = await app.handle(new Request("http://localhost/github/activity", {
    method: "POST", headers: { "content-type": "application/json" }, body: original
  }));
  expect(response.status).toBe(202);
  expect(await response.text()).toBe(original);
  expect((await request("/github/releases", owner, {})).status).toBe(404);
  expect((await request("/github/activity/", undefined, {})).status).toBe(404);
  expect((await request("/github/activity")).status).toBe(404);
  expect((await request("/pending")).status).toBe(401);
});

test("enabling the webhook preserves relay size limits, including streamed JSON", async () => {
  const { app } = fixture({ handle: async () => new Response("not used") });
  const input = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array(12_288));
    controller.enqueue(new Uint8Array(12_289));
    controller.close();
  } });
  const request = new Request("http://localhost/reply", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: input
  });
  expect(request.headers.get("content-length")).toBeNull();
  expect((await app.handle(request)).status).toBe(413);
});

test("Bun socket listener dispatches webhook with original bytes and default auth intact", async () => {
  let received = 0;
  const delegated = new Elysia().post("/github/releases", async ({ request }) => {
    received = (await request.arrayBuffer()).byteLength;
    return { received };
  }, { parse: "none" });
  const { app } = fixture(delegated);
  app.listen({ port: 0, hostname: "127.0.0.1" });
  const base = new URL("/", app.server!.url);
  try {
    const res = await fetch(new URL("github/releases", base), {
      method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(80_000)
    });
    expect(res.status).toBe(200);
    expect(received).toBe(80_000);
    expect((await fetch(new URL("pending", base))).status).toBe(401);
    const tooLarge = await fetch(new URL("reply", base), {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: "x".repeat(80_000)
    });
    expect(tooLarge.status).toBe(413);
  } finally {
    await app.stop(true);
  }
});
