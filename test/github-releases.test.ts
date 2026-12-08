import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGithubReleasesModule } from "../src/modules/github-releases/github-releases.route";
import type { Http } from "../src/modules/github-releases/github-releases.discord";

const channel = "1579685688087941212";
const secret = "test-fixture-for-release-hooks";
const url = "https://discord.com/api/webhooks/123456789012345678/test";
const repository = { id: 1276706770, full_name: "KGH1113/TUFReplay", private: false };
const release = { id: 17, tag_name: "v2.0", draft: false, prerelease: false, published_at: "2026-01-01T12:00:00Z" };
const event = { repository, action: "published", release };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function fixture(http: Http, existing?: string) {
  const dir = existing ? undefined : mkdtempSync(join(tmpdir(), "release-test-"));
  const path = existing ?? join(dir!, "ledger.sqlite");
  if (dir) cleanup.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  const { app, close } = createGithubReleasesModule({ secret, webhookUrl: url, databasePath: path, http });
  app.listen({ port: 0, hostname: "127.0.0.1" });
  const target = new URL("/github/releases", app.server!.url);
  const db = new Database(path, { readonly: true });
  let closed = false;
  async function stop() {
    if (closed) return;
    closed = true;
    await app.stop(true);
    await close();
    db.close();
  }
  cleanup.push(stop);
  function request(data: unknown, type = "release", delivery = randomUUID(), tamper = false) {
    const raw = " \n" + JSON.stringify(data, null, 2) + "\n";
    return fetch(target, {
      method: "POST", headers: {
        "Content-Type": "application/json", "X-GitHub-Delivery": delivery, "X-GitHub-Event": type,
        "X-Hub-Signature-256": "sha256=" + createHmac("sha256", secret).update(raw).digest("hex")
      }, body: raw + (tamper ? " " : "")
    });
  }
  function state() { return db.query<{state: string}, []>("SELECT state FROM github_releases LIMIT 1").get()?.state; }
  return { path, request, state, stop, db };
}

const destination = () => Response.json({ type: 1, channel_id: channel });
const receipt = () => Response.json({ id: "111111111111111111", channel_id: channel });

async function waitUntil(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(10);
  expect(condition()).toBe(true);
}

test("wire HMAC uses original bytes, ping checks destination and inserts nothing", async () => {
  let reads = 0;
  const f = fixture(async (address, options) => {
    expect(address).toBe(url);
    expect(options.method).toBeUndefined();
    reads++;
    return reads === 1 ? destination() : Response.json({ type: 1, channel_id: "other" });
  });
  const ping = { repository, zen: "hello" };
  expect((await f.request(ping, "ping", randomUUID(), true)).status).toBe(401);
  expect((await f.request(ping, "ping")).status).toBe(200);
  expect((await f.request(ping, "ping")).status).toBe(503);
  expect((await f.request({ ...event, repository: { ...repository, private: true } })).status).toBe(403);
  expect((await f.request({ ...event, repository: { ...repository, full_name: "other/repo" } })).status).toBe(403);
  for (const change of [{ draft: true }, { prerelease: true }, { published_at: null }]) {
    expect((await f.request({ ...event, release: { ...release, ...change } })).status).toBe(202);
  }
  expect((await f.request({ ...event, action: "edited" })).status).toBe(202);
  expect(f.state()).toBeUndefined();
  expect(reads).toBe(2);
});

test("concurrent promotion and publication deduplicate by delivery and release across workers", async () => {
  const posts: {content: string; allowed_mentions: unknown}[] = [];
  const http: Http = async (address, options) => {
    if (!options.method) return destination();
    expect(address).toBe(url + "?wait=true");
    posts.push(JSON.parse(String(options.body)));
    return receipt();
  };
  const first = fixture(http);
  const second = fixture(http, first.path);
  const body = { ...event, release: { ...release, tag_name: "release/@everyone" } };
  const id = randomUUID();
  await Promise.all([first.request(body, "release", id), second.request(body, "release", id),
    second.request({ ...body, action: "released" })]);
  await waitUntil(() => first.state() === "sent");
  expect((await second.request(body)).status).toBe(200);
  expect((await first.request({ ...event, release: { ...release, id: 18 } }, "release", id)).status).toBe(409);
  expect(posts).toHaveLength(1);
  expect(posts[0].content).toContain("<@&1579685696820486306>");
  expect(posts[0].content).toContain("/releases/tag/release%2F%40everyone");
  expect(posts[0].allowed_mentions).toEqual({ parse: [], roles: ["1579685696820486306"] });
});

test("definite 429 is retried from the durable queue after restart without another webhook", async () => {
  let posts = 0;
  const http: Http = async (_url, options) => {
    if (!options.method) return destination();
    return ++posts === 1 ? Response.json({ retry_after: 0.5 }, { status: 429 }) : receipt();
  };
  const first = fixture(http);
  expect((await first.request(event)).status).toBe(202);
  await waitUntil(() => first.db.query("SELECT 1 FROM github_release_limits").get() !== null);
  await first.stop();
  const second = fixture(http, first.path);
  await waitUntil(() => second.state() === "sent");
  expect(posts).toBe(2);
});

test.each(["timeout", "server-error", "wrong-receipt"])("ambiguous %s never causes a duplicate ping", async fault => {
  let posts = 0;
  const http: Http = async (_url, options) => {
    if (!options.method) return destination();
    posts++;
    if (fault === "timeout") throw new Error("lost response");
    if (fault === "server-error") return new Response(null, { status: 502 });
    return Response.json({ id: "111111111111111111", channel_id: "wrong" });
  };
  const first = fixture(http);
  expect((await first.request(event)).status).toBe(202);
  await waitUntil(() => posts === 1);
  await first.stop();
  const second = fixture(http, first.path);
  expect((await second.request(event)).status).toBe(503);
  expect(second.state()).toBe("unconfirmed");
  expect(posts).toBe(1);
});
