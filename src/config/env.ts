import { dirname, join, resolve } from "node:path";

export function loadConfig(env: Record<string, string | undefined> = process.env) {
  function required(name: string) {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  }
  function snowflake(name: string, value = required(name)) {
    if (!/^\d{17,20}$/.test(value)) throw new Error(`Invalid ID in ${name}`);
    return value;
  }
  function ids(name: string) {
    return [...new Set((env[name] ?? "").split(",").map(x => x.trim()).filter(Boolean)
      .map(x => snowflake(name, x)))];
  }
  function optionalId(name: string) {
    return env[name]?.trim() ? snowflake(name) : undefined;
  }
  const token = required("ARLO_RELAY_TOKEN");
  const ownerToken = env.ARLO_OWNER_TOKEN?.trim();
  if (token.length < 32 || (ownerToken && (ownerToken.length < 32 || ownerToken === token))) {
    throw new Error("Use distinct, randomly generated worker and owner tokens (32+ characters)");
  }
  const port = Number(env.PORT ?? 4328);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  const discord = {
    guildId: snowflake("DISCORD_GUILD_ID"), botId: snowflake("DISCORD_BOT_ID"),
    ownerId: snowflake("DISCORD_OWNER_ID"), token: required("DISCORD_TOKEN").replace(/^Bot\s+/i, ""),
    channelIds: ids("DISCORD_CHANNEL_IDS"), helpForumId: optionalId("DISCORD_HELP_FORUM_ID"),
    qnaForumId: optionalId("DISCORD_QNA_FORUM_ID"),
    announcementChannelId: optionalId("DISCORD_ANNOUNCEMENT_CHANNEL_ID"),
    pingRoleIds: ids("DISCORD_PING_ROLE_IDS")
  };
  if (!discord.helpForumId && !discord.channelIds.length) throw new Error("Configure an intake channel");
  if (discord.pingRoleIds.includes(discord.guildId)) throw new Error("Invalid ping role: everyone");
  const databasePath = resolve(env.DATABASE_PATH ?? "var/relay.sqlite");
  const secret = env.GITHUB_RELEASE_SECRET?.trim();
  const webhookUrl = env.DISCORD_RELEASE_WEBHOOK_URL?.trim();
  if (Boolean(secret) !== Boolean(webhookUrl)) {
    throw new Error("Configure both GITHUB_RELEASE_SECRET and DISCORD_RELEASE_WEBHOOK_URL to enable releases");
  }
  const githubReleases = secret && webhookUrl
    ? { secret, webhookUrl, databasePath: join(dirname(databasePath), "github-releases.sqlite") }
    : undefined;
  if (githubReleases?.databasePath === databasePath) throw new Error("Release and relay databases must be distinct");
  return {
    token, ownerToken, discord, port, host: env.HOST ?? "127.0.0.1", databasePath, githubReleases
  };
}
export type Config = ReturnType<typeof loadConfig>;
