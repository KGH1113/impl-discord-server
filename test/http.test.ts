import { afterEach, expect, test } from "bun:test";
import { createApp } from "../src/http";
import { Queue } from "../src/queue";

const token = "s".repeat(48);
const owner = "o".repeat(48);
const id = "1111111111111111111";
const databases: Queue[] = [];
afterEach(() => { databases.splice(0).forEach(db => db.close()); });
function fixture() {
  const queue = new Queue(":memory:");
  databases.push(queue);
  const posts: string[] = [];
  const url = "https://discord.com/channels/1/2/3";
  const app = createApp({
    token, ownerToken: owner, queue, ready: () => true,
    post: async input => { posts.push(input.answer); return url; },
    publish: async () => ({ message_url: url }),
    search: async (scope, query) => ({ scope, query })
  });
  function request(path: string, credential?: string, body?: unknown) {
    const headers = new Headers();
    if (credential) headers.set("Authorization", "Bearer " + credential);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    return app.handle(new Request("http://localhost" + path, {
      method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body)
    }));
  }
  return { queue, posts, url, request };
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
  for (const path of ["/pending", "/reply", "/unreported", "/ack", "/announce", "/search"]) {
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
