import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGithubActivityModule } from "../src/modules/github-activity/github-activity.route";
import type { Http } from "../src/integrations/discord/webhook";

const channel = "1579685691040727141";
const secret = "activity-test-secret";
const repository = { id: 1276706770, full_name: "KGH1113/TUFReplay", private: false };
const issue = { number: 23, created_at: "2026-02-01T00:00:00Z", closed_at: "2026-02-02T00:00:00Z", title: "@everyone" };
const pull = { number: 21, merged: true, merged_at: "2026-02-03T13:05:08Z" };
const closed = { repository, action: "closed", issue };
const merged = { repository, action: "closed", pull_request: pull };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function fixture(http: Http, existing?: string) {
  const dir = existing ? undefined : mkdtempSync(join(tmpdir(), "activity-test-"));
  const path = existing ?? join(dir!, "activity.sqlite");
  if (dir) cleanup.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  const { app, close } = createGithubActivityModule({
    secret, webhookUrl: "https://discord.com/api/webhooks/111111111111111111/fixture", databasePath: path, http
  });
  app.listen({ port: 0, hostname: "127.0.0.1" });
  const target = new URL("/github/activity", app.server!.url);
  const db = new Database(path, { readonly: true });
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await app.stop(true);
    await close();
    db.close();
  }
  cleanup.push(stop);
  function request(event: string, data: unknown, delivery = randomUUID(), key = secret, tamper = false) {
    const raw = "\n" + JSON.stringify(data, null, 2) + "\n";
    return fetch(target, { method: "POST", headers: {
      "Content-Type": "application/json", "X-GitHub-Event": event, "X-GitHub-Delivery": delivery,
      "X-Hub-Signature-256": "sha256=" + createHmac("sha256", key).update(raw).digest("hex")
    }, body: raw + (tamper ? " " : "") });
  }
  function count(state: string) {
    return db.query<{n: number}, [string]>("SELECT count(*) AS n FROM github_activity WHERE state=?").get(state)!.n;
  }
  return { path, request, count, stop, db };
}

const destination = () => Response.json({ type: 1, channel_id: channel });
const receipt = () => Response.json({ id: "111111111111111111", channel_id: channel });
async function waitUntil(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(10);
  expect(condition()).toBe(true);
}

test("activity verifies raw bytes, its own signer, public repository identity and exact feed channel", async () => {
  let reads = 0;
  const f = fixture(async (_url, opts) => {
    expect(opts.method).toBeUndefined();
    return ++reads === 1 ? destination() : Response.json({ type: 1, channel_id: "1579685688087941212" });
  });
  const ping = { repository, zen: "hello" };
  expect((await f.request("ping", ping, randomUUID(), "release-test-secret")).status).toBe(401);
  expect((await f.request("ping", ping, randomUUID(), secret, true)).status).toBe(401);
  expect((await f.request("ping", ping)).status).toBe(200);
  expect((await f.request("ping", ping)).status).toBe(503);
  for (const repo of [{ ...repository, private: true }, { ...repository, full_name: "other/project" }, { ...repository, id: 1 }]) {
    expect((await f.request("issues", { ...closed, repository: repo })).status).toBe(403);
  }
  expect((await f.request("issues", { ...closed, issue: { number: 2 } })).status).toBe(400);
  for (const [event, data] of [
    ["issues", { ...closed, action: "reopened" }], ["pull_request", { ...merged, action: "opened" }],
    ["pull_request", { ...merged, pull_request: { ...pull, merged: false } }], ["release", { repository, action: "published" }]
  ] as const) expect((await f.request(event, data)).status).toBe(202);
  expect(reads).toBe(2);
  expect(f.db.query("SELECT 1 FROM github_activity").get()).toBeNull();
});

test("open, distinct closes and merge are delivered once across restarts without pings", async () => {
  const posts: { content: string; allowed_mentions: unknown }[] = [];
  const http: Http = async (url, options) => {
    if (!options.method) return destination();
    expect(url.endsWith("?wait=true")).toBe(true);
    posts.push(JSON.parse(String(options.body)));
    return receipt();
  };
  const first = fixture(http);
  const second = fixture(http, first.path);
  const id = randomUUID();
  await Promise.all([first.request("issues", closed, id), second.request("issues", closed, id),
    second.request("issues", closed), second.request("issues", { ...closed, action: "opened" })]);
  expect((await first.request("pull_request", merged, id)).status).toBe(409);
  expect((await first.request("pull_request", merged)).status).toBe(202);
  const later = { ...closed, issue: { ...issue, closed_at: "2026-02-05T00:00:00Z" } };
  expect((await first.request("issues", later)).status).toBe(202);
  await waitUntil(() => first.count("sent") === 4);
  await first.stop();
  await second.stop();
  const reopened = fixture(http, first.path);
  expect((await reopened.request("issues", later)).status).toBe(200);
  expect(posts).toHaveLength(4);
  for (const body of posts) {
    expect(body.content).not.toContain("@");
    expect(body.allowed_mentions).toEqual({ parse: [] });
  }
  expect(posts.filter(p => p.content.includes("Issue closed"))).toHaveLength(2);
  expect(posts.find(p => p.content.includes("PR merged"))?.content).toContain("github.com/KGH1113/TUFReplay/pull/21");
});

test("429 resumes after restart and an ambiguous write stays held", async () => {
  let writes = 0;
  const http: Http = async (_url, options) => {
    if (!options.method) return destination();
    switch (++writes) {
      case 1: return Response.json({ retry_after: 0.4 }, { status: 429 });
      case 2: return receipt();
      default: throw new Error("Discord response lost");
    }
  };
  const first = fixture(http);
  await first.request("issues", closed);
  await waitUntil(() => first.db.query("SELECT 1 FROM github_activity_limits").get() !== null);
  await first.stop();
  const second = fixture(http, first.path);
  await waitUntil(() => second.count("sent") === 1);
  await second.request("pull_request", merged);
  await waitUntil(() => writes === 3);
  await second.stop();
  const final = fixture(http, first.path);
  expect(final.count("unconfirmed")).toBe(1);
  expect((await final.request("pull_request", merged)).status).toBe(503);
  expect(writes).toBe(3);
});
