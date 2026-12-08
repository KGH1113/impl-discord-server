import {
  Events, Routes, type Client, type Guild, type GuildMember, type PartialGuildMember,
  type RESTGetAPIGuildChannelsResult, type RESTGetAPIGuildMemberResult, type RESTGetAPIGuildMembersResult,
} from "discord.js";
import type { DiscordConfig } from "./client";

type Config = Pick<DiscordConfig, "guildId" | "botId" | "memberRoleId">;

function eligible(member: RESTGetAPIGuildMemberResult) {
  return !!member.user && !member.user.bot && !member.user.system && !member.pending && !member.roles.length &&
    (!member.communication_disabled_until || Date.parse(member.communication_disabled_until) <= Date.now());
}

export function bindMemberRole(client: Client, config: Config) {
  const roleId = config.memberRoleId ?? "";
  if (!roleId || roleId === config.guildId) return async () => {};
  let stopped = false;
  let lastScan = 0;
  let scan: Promise<void> | undefined;
  const grants = new Map<string, Promise<void>>();
  const removed = new Set<string>();
  const awaitingScreening = new Set<string>();

  function active(guild: Guild) {
    return !stopped && guild.id === config.guildId && guild.available && client.user?.id === config.botId;
  }

  async function assign(guild: Guild, userId: string) {
    if (!active(guild) || removed.has(userId) || userId === guild.ownerId || userId === config.botId) return;
    const [roles, channels] = await Promise.all([
      guild.roles.fetch(),
      client.rest.get(Routes.guildChannels(guild.id)) as Promise<RESTGetAPIGuildChannelsResult>,
    ]);
    const role = roles.get(roleId);
    if (!role || role.guild.id !== guild.id || role.name !== "Member" || role.managed || role.hoist ||
        role.mentionable || role.permissions.bitfield !== 0n || !role.editable ||
        !channels.every(channel => channel.permission_overwrites?.every(overwrite => overwrite.id !== roleId))) return;

    // A gateway event or a startup listing may be stale by the time we can grant.
    const member = await client.rest.get(Routes.guildMember(guild.id, userId)) as RESTGetAPIGuildMemberResult;
    if (!active(guild) || removed.has(userId) || member.user?.id !== userId || !eligible(member)) return;
    await client.rest.put(Routes.guildMemberRole(guild.id, userId, roleId), { reason: "Default Member role" });
  }

  function queueGrant(guild: Guild, userId: string) {
    const ongoing = grants.get(userId);
    if (ongoing) return ongoing;
    const task = assign(guild, userId).catch(error => {
      console.error("Discord Member role assignment failed:", error instanceof Error ? error.name : "unknown error");
    }).finally(() => grants.delete(userId));
    grants.set(userId, task);
    return task;
  }

  function onJoin(member: GuildMember) {
    if (!active(member.guild) || member.user.bot) return;
    if (member.pending) { awaitingScreening.add(member.id); return; }
    awaitingScreening.delete(member.id);
    if (member.roles.cache.size === 1) void queueGrant(member.guild, member.id);
  }
  function onUpdate(before: GuildMember | PartialGuildMember, after: GuildMember) {
    if (!active(after.guild)) return;
    if (before.roles.cache.has(roleId) && !after.roles.cache.has(roleId)) removed.add(after.id);
    if (!after.pending && (before.pending || awaitingScreening.has(after.id))) onJoin(after);
  }
  function onAvailable(member: GuildMember | PartialGuildMember) {
    if (!member.partial && awaitingScreening.has(member.id)) onJoin(member);
  }
  function onLeave(member: GuildMember | PartialGuildMember) {
    if (member.guild.id !== config.guildId) return;
    removed.delete(member.id);
    awaitingScreening.delete(member.id);
  }
  async function reconcile(guild: Guild) {
    const started = Date.now();
    const query = new URLSearchParams({ limit: "1000" });
    while (active(guild)) {
      const page = await client.rest.get(Routes.guildMembers(guild.id), { query }) as RESTGetAPIGuildMembersResult;
      for (const member of page) {
        if (!active(guild)) return;
        if (member.pending && !member.user.bot) awaitingScreening.add(member.user.id);
        // On reconnect only pick up newer memberships. A moderator can remove
        // Member while connected without having it reapplied on the next resume.
        if (eligible(member) && member.joined_at && Date.parse(member.joined_at) >= lastScan) {
          await queueGrant(guild, member.user.id);
        }
      }
      if (page.length < 1000) break;
      query.set("after", page[page.length - 1]!.user.id);
    }
    if (active(guild)) lastScan = started;
  }
  function onReady() {
    const guild = client.guilds.cache.get(config.guildId);
    if (!guild || !active(guild) || scan) return;
    scan = reconcile(guild).catch(error => {
      console.error("Discord Member role reconciliation failed:", error instanceof Error ? error.name : "unknown error");
    }).finally(() => { scan = undefined; });
  }
  client.on(Events.ClientReady, onReady);
  client.on(Events.ShardResume, onReady);
  client.on(Events.GuildMemberAdd, onJoin);
  client.on(Events.GuildMemberAvailable, onAvailable);
  client.on(Events.GuildMemberUpdate, onUpdate);
  client.on(Events.GuildMemberRemove, onLeave);
  return async () => {
    stopped = true;
    client.off(Events.ClientReady, onReady);
    client.off(Events.ShardResume, onReady);
    client.off(Events.GuildMemberAdd, onJoin);
    client.off(Events.GuildMemberAvailable, onAvailable);
    client.off(Events.GuildMemberUpdate, onUpdate);
    client.off(Events.GuildMemberRemove, onLeave);
    await Promise.all([scan, ...grants.values()]);
  };
}
