import { expect, test } from "bun:test";
import { loadConfig } from "../src/config/env";

test("product help forums and the existing help forum share one validated intake list", () => {
  const old = "100000000000000001";
  const product = "100000000000000002";
  const base = { ARLO_RELAY_TOKEN: "w".repeat(40), DISCORD_TOKEN: "fixture", DISCORD_GUILD_ID: old,
    DISCORD_BOT_ID: old, DISCORD_OWNER_ID: old };
  expect(loadConfig({ ...base, DISCORD_HELP_FORUM_ID: old }).discord.helpForumIds).toEqual([old]);
  const combined = loadConfig({ ...base, DISCORD_HELP_FORUM_ID: old, DISCORD_HELP_FORUM_IDS: `${product}, ${old}, ${product}` }).discord;
  expect(combined.helpForumIds).toEqual([product, old]);
  expect(combined.legacyHelpForumId).toBe(old);
  expect(loadConfig({ ...base, DISCORD_HELP_FORUM_IDS: product }).discord.helpForumIds).toEqual([product]);
  expect(() => loadConfig({ ...base, DISCORD_HELP_FORUM_IDS: `${product},oops` })).toThrow("DISCORD_HELP_FORUM_IDS");
});

test("split member cards require a complete pair of distinct channel IDs even with a shared fallback", () => {
  const join = "100000000000000001", leave = "100000000000000002";
  const base = { ARLO_RELAY_TOKEN: "w".repeat(40), DISCORD_TOKEN: "fixture", DISCORD_GUILD_ID: join,
    DISCORD_BOT_ID: join, DISCORD_OWNER_ID: join, DISCORD_CHANNEL_IDS: join, DISCORD_MEMBER_ACTIVITY_CHANNEL_ID: join };
  expect(loadConfig(base).discord.memberChannels).toBeUndefined();
  expect(() => loadConfig({ ...base, DISCORD_MEMBER_JOIN_CHANNEL_ID: join })).toThrow("two different channels");
  expect(() => loadConfig({ ...base, DISCORD_MEMBER_LEAVE_CHANNEL_ID: leave })).toThrow("two different channels");
  expect(() => loadConfig({ ...base, DISCORD_MEMBER_JOIN_CHANNEL_ID: join, DISCORD_MEMBER_LEAVE_CHANNEL_ID: join })).toThrow("two different channels");
  expect(loadConfig({ ...base, DISCORD_MEMBER_JOIN_CHANNEL_ID: join, DISCORD_MEMBER_LEAVE_CHANNEL_ID: leave }).discord.memberChannels)
    .toEqual({ join, leave });
});

test("release delivery is optional and uses a separate database beside the existing queue", () => {
  const id = "1111111111111111111";
  const base = {
    ARLO_RELAY_TOKEN: "w".repeat(40), DISCORD_TOKEN: "fixture",
    DISCORD_GUILD_ID: id, DISCORD_BOT_ID: id, DISCORD_OWNER_ID: id,
    DISCORD_CHANNEL_IDS: id, DATABASE_PATH: "/data/support.sqlite"
  };
  expect(loadConfig(base).githubReleases).toBeUndefined();
  expect(() => loadConfig({ ...base, GITHUB_RELEASE_SECRET: "fixture" })).toThrow("Configure both");
  const env = { ...base, GITHUB_RELEASE_SECRET: "fixture", DISCORD_RELEASE_WEBHOOK_URL: "https://example.invalid/hook" };
  expect(loadConfig(env).githubReleases?.databasePath).toBe("/data/github-releases.sqlite");
  expect(() => loadConfig({ ...env, DATABASE_PATH: "/data/github-releases.sqlite" })).toThrow("distinct");
  const activity = { GITHUB_ACTIVITY_SECRET: "activity-signer", DISCORD_ACTIVITY_WEBHOOK_URL: "https://example.invalid/activity" };
  expect(loadConfig({ ...base, ...activity }).githubActivity?.databasePath).toBe("/data/github-activity.sqlite");
  expect(loadConfig({ ...base, ...activity }).githubReleases).toBeUndefined();
  expect(() => loadConfig({ ...base, GITHUB_ACTIVITY_SECRET: "activity-signer" })).toThrow("Configure both");
  expect(() => loadConfig({ ...env, ...activity, GITHUB_ACTIVITY_SECRET: env.GITHUB_RELEASE_SECRET })).toThrow("distinct");
});
