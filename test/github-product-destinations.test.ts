import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/env";
import { parseDestinations } from "../src/integrations/github/destinations";
import { projects } from "../src/integrations/github/webhook";
import type { Http } from "../src/integrations/discord/webhook";
import { createGithubActivityModule } from "../src/modules/github-activity/github-activity.route";
import { createGithubReleasesModule } from "../src/modules/github-releases/github-releases.route";

function routes(prefix: number) {
  return Object.fromEntries([...projects.values()].map(([repo], i) => {
    const channelId = prefix + "0000000000000000" + i;
    return [repo, { channelId, webhookUrl: `https://discord.com/api/webhooks/${channelId}/fixture` }];
  }));
}

const repos = [...projects].map(([id, [full_name, product, role]]) => ({ id, full_name, product, role, private: false }));
const key = "fixture";
function signed(path: string, event: string, body: unknown) {
  const raw = JSON.stringify(body);
  return new Request("http://localhost/github/" + path, {
    method: "POST", body: raw, headers: {
      "content-type": "application/json", "x-github-event": event, "x-github-delivery": randomUUID(),
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(raw).digest("hex")
    }
  });
}

test("configuration needs all five public routes and accepts them without a legacy URL", () => {
  const release = routes(1), activity = routes(2), id = "111111111111111111";
  const env = { ARLO_RELAY_TOKEN: "w".repeat(40), DISCORD_TOKEN: "fixture", DISCORD_GUILD_ID: id,
    DISCORD_BOT_ID: id, DISCORD_OWNER_ID: id, DISCORD_CHANNEL_IDS: id, GITHUB_RELEASE_SECRET: "release",
    GITHUB_ACTIVITY_SECRET: "activity", DISCORD_RELEASE_DESTINATIONS_JSON: JSON.stringify(release),
    DISCORD_ACTIVITY_DESTINATIONS_JSON: JSON.stringify(activity) };
  const config = loadConfig(env);
  for (const repo of repos) {
    expect(config.githubReleases?.destinations?.get(repo.id)).toEqual(release[repo.full_name]);
    expect(config.githubActivity?.destinations?.get(repo.id)).toEqual(activity[repo.full_name]);
  }
  delete release[repos[0].full_name];
  expect(() => loadConfig({ ...env, DISCORD_RELEASE_DESTINATIONS_JSON: JSON.stringify(release) })).toThrow();
  release["KGH1113/web-adofai"] = activity[repos[0].full_name];
  expect(() => loadConfig({ ...env, DISCORD_RELEASE_DESTINATIONS_JSON: JSON.stringify(release) })).toThrow();
});

test.each(["releases", "activity"] as const)("%s verifies and delivers to the signed repository's own channel", async kind => {
  const raw = routes(1), destinations = parseDestinations(JSON.stringify(raw), "fixture");
  const posts: string[] = [], checks: string[] = [];
  const http: Http = async (address, opts) => {
    const url = address.split("?")[0];
    const repo = repos.find(r => raw[r.full_name].webhookUrl === url)!;
    const { channelId } = raw[repo.full_name];
    if (!opts.method) {
      checks.push(repo.full_name);
      return Response.json({ type: 1, channel_id: channelId });
    }
    const body = JSON.parse(String(opts.body));
    expect(body.allowed_mentions).toEqual(kind === "releases" ? { parse: [], roles: [repo.role] } : { parse: [] });
    expect(body.content).toContain("https://github.com/" + repo.full_name + "/");
    posts.push(repo.full_name);
    return Response.json({ channel_id: channelId, id: "111111111111111111" });
  };
  const create = kind === "releases" ? createGithubReleasesModule : createGithubActivityModule;
  const module = create({ secret: key, databasePath: ":memory:", webhookUrl: "https://discord.com/api/webhooks/111111111111111111/legacy",
    destinations, http });
  try {
    for (const repo of repos) {
      const repository = { id: repo.id, full_name: repo.full_name, private: false };
      expect((await module.app.handle(signed(kind, "ping", { repository, zen: "test" }))).status).toBe(200);
      expect(checks.at(-1)).toBe(repo.full_name);
      const req = kind === "releases"
        ? signed(kind, "release", { repository, action: "published",
          release: { id: 7, tag_name: "v1", draft: false, prerelease: false, published_at: "2026-01-01T00:00:00Z" } })
        : signed(kind, "issues", { repository, action: "opened", issue: { number: 7, created_at: "2026-01-01T00:00:00Z" } });
      expect((await module.app.handle(req)).status).toBe(202);
    }
    const deadline = Date.now() + 2000;
    while (posts.length < repos.length && Date.now() < deadline) await Bun.sleep(10);
    expect(posts.sort()).toEqual(repos.map(r => r.full_name).sort());
  } finally {
    await module.close();
  }
});

test("queued releases survive switching from the shared webhook; one limited channel does not delay another", async () => {
  const dir = mkdtempSync(join(tmpdir(), "product-routes-")), databasePath = join(dir, "releases.sqlite");
  const raw = routes(1), destinations = parseDestinations(JSON.stringify(raw), "fixture");
  const old = createGithubReleasesModule({ secret: key, databasePath, webhookUrl: raw[repos[0].full_name].webhookUrl });
  await old.close();
  const db = new Database(databasePath);
  try {
    // State layout and global rate-limit key used by the previous deployment.
    for (const repo of repos.slice(0, 2)) db.query("INSERT INTO github_releases VALUES(?,1,'v1','queued',0,2,NULL)").run(repo.id);
    db.query("INSERT INTO github_release_limits VALUES('discord',?)").run(Date.now() + 400);
    const posts: string[] = [];
    const http: Http = async (url, options) => {
      const repo = repos.find(r => url.startsWith(raw[r.full_name].webhookUrl))!;
      const {channelId} = raw[repo.full_name];
      if (!options.method) return Response.json({ type: 1, channel_id: channelId });
      posts.push(repo.full_name);
      if (repo.id === repos[0].id) return Response.json({ retry_after: 60 }, {status: 429});
      return Response.json({ channel_id: channelId, id: "111111111111111111" });
    };
    const mod = createGithubReleasesModule({ secret: key, databasePath, destinations, http });
    try {
      await Bun.sleep(40);
      expect(posts).toHaveLength(0);
      const deadline = Date.now() + 2000;
      while (posts.length < 2 && Date.now() < deadline) await Bun.sleep(10);
      expect(posts.sort()).toEqual(repos.slice(0, 2).map(r => r.full_name).sort());
      expect(db.query("SELECT state,attempts FROM github_releases WHERE repo_id=?").get(repos[0].id))
        .toEqual({state: "queued", attempts: 3});
      expect(db.query("SELECT state FROM github_releases WHERE repo_id=?").get(repos[1].id)).toEqual({state:"sent"});
    } finally { await mod.close(); }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
