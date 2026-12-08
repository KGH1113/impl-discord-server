import { dirname, join, resolve } from "node:path";
import { parseDestinations } from "../integrations/github/destinations";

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
  const pickleWorkerDigest = env.PICKLE_WORKER_SHA256?.trim() || undefined;
  if (pickleWorkerDigest && !/^[a-f0-9]{64}$/.test(pickleWorkerDigest)) {
    throw new Error("Invalid PICKLE_WORKER_SHA256");
  }
  if (token.length < 32 || (ownerToken && (ownerToken.length < 32 || ownerToken === token))) {
    throw new Error("Use distinct, randomly generated worker and owner tokens (32+ characters)");
  }
  const port = Number(env.PORT ?? 4328);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  const legacyHelpForum = optionalId("DISCORD_HELP_FORUM_ID");
  const helpForumIds = new Set(ids("DISCORD_HELP_FORUM_IDS"));
  if (legacyHelpForum) helpForumIds.add(legacyHelpForum);
  const memberJoin = optionalId("DISCORD_MEMBER_JOIN_CHANNEL_ID");
  const memberLeave = optionalId("DISCORD_MEMBER_LEAVE_CHANNEL_ID");
  if ((memberJoin || memberLeave) && (!memberJoin || !memberLeave || memberJoin === memberLeave)) {
    throw new Error("Set DISCORD_MEMBER_JOIN_CHANNEL_ID and DISCORD_MEMBER_LEAVE_CHANNEL_ID to two different channels");
  }
  const discord = {
    guildId: snowflake("DISCORD_GUILD_ID"), botId: snowflake("DISCORD_BOT_ID"),
    ownerId: snowflake("DISCORD_OWNER_ID"), token: required("DISCORD_TOKEN").replace(/^Bot\s+/i, ""),
    channelIds: ids("DISCORD_CHANNEL_IDS"), helpForumIds: [...helpForumIds], legacyHelpForumId: legacyHelpForum,
    qnaForumId: optionalId("DISCORD_QNA_FORUM_ID"),
    memberRoleId: optionalId("DISCORD_MEMBER_ROLE_ID"),
    joinLogChannelId: optionalId("DISCORD_JOIN_LOG_CHANNEL_ID"),
    serverLogChannelId: optionalId("DISCORD_SERVER_LOG_CHANNEL_ID"),
    memberChannels: memberJoin && memberLeave ? { join: memberJoin, leave: memberLeave } : undefined,
    memberActivityChannelId: optionalId("DISCORD_MEMBER_ACTIVITY_CHANNEL_ID"),
    announcementChannelId: optionalId("DISCORD_ANNOUNCEMENT_CHANNEL_ID"),
    pingRoleIds: ids("DISCORD_PING_ROLE_IDS")
  };
  if (!discord.helpForumIds.length && !discord.channelIds.length) throw new Error("Configure an intake channel");
  if (discord.pingRoleIds.includes(discord.guildId)) throw new Error("Invalid ping role: everyone");
  const databasePath = resolve(env.DATABASE_PATH ?? "var/relay.sqlite");
  function webhookConfig(key: string, urlKey: string, mapKey: string, file: string) {
    const secret = env[key]?.trim();
    const webhookUrl = env[urlKey]?.trim();
    const rawMap = env[mapKey]?.trim();
    if (!secret && !webhookUrl && !rawMap) return undefined;
    if (!secret || (!webhookUrl && !rawMap)) throw new Error(`Configure both ${key} and a Discord destination (${urlKey} or ${mapKey})`);
    const path = join(dirname(databasePath), file);
    if (path === databasePath) throw new Error("Webhook and relay databases must be distinct");
    return { secret, webhookUrl, destinations: rawMap ? parseDestinations(rawMap, mapKey) : undefined, databasePath: path };
  }
  const githubReleases = webhookConfig("GITHUB_RELEASE_SECRET", "DISCORD_RELEASE_WEBHOOK_URL", "DISCORD_RELEASE_DESTINATIONS_JSON", "github-releases.sqlite");
  const githubActivity = webhookConfig("GITHUB_ACTIVITY_SECRET", "DISCORD_ACTIVITY_WEBHOOK_URL", "DISCORD_ACTIVITY_DESTINATIONS_JSON", "github-activity.sqlite");
  if (githubActivity && githubReleases && githubActivity.secret === githubReleases.secret) {
    throw new Error("Use distinct signing secrets for activity and release webhooks");
  }
  return {
    token, ownerToken, pickleWorkerDigest, discord, port, host: env.HOST ?? "127.0.0.1", databasePath, githubReleases, githubActivity
  };
}
export type Config = ReturnType<typeof loadConfig>;
