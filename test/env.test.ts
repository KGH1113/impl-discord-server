import { expect, test } from "bun:test";
import { loadConfig } from "../src/config/env";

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
