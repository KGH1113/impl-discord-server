import { createHash } from "node:crypto";
import type { DiscordConfig } from "./client";
import {
  ChannelType, Events, OverwriteType, PermissionFlagsBits, escapeMarkdown,
  type Client, type Guild, type GuildMember, type PartialGuildMember, type TextChannel,
} from "discord.js";

type InviteUses = ReadonlyMap<string, { uses: number; inviterId: string | null }>;
type WelcomeConfig = Pick<DiscordConfig, "guildId" | "ownerId" | "botId" | "joinLogChannelId" | "memberActivityChannelId" | "memberChannels">;
type Member = GuildMember | PartialGuildMember;
type Activity = { kind: "join"; inviterId?: string } | { kind: "leave"; receivedAt: number };

// A member-add event contains no invite code. Compare only complete observations
// of the same invite set and label even an unambiguous count change as an estimate.
export function estimatedInviter(before?: InviteUses, after?: InviteUses): string | undefined {
  if (!before || !after || before.size !== after.size) return;
  let inviter: string | undefined;
  for (const [code, current] of after) {
    const old = before.get(code);
    if (!old || old.inviterId !== current.inviterId) return;
    const delta = current.uses - old.uses;
    if (delta === 0) continue;
    if (inviter || delta !== 1 || !current.inviterId) return;
    inviter = current.inviterId;
  }
  return inviter;
}

async function snapshot(guild: Guild): Promise<InviteUses | undefined> {
  if (!guild.available || guild.vanityURLCode) return;
  const invites = await guild.invites.fetch({ cache: false }).catch(() => undefined);
  if (!invites) return;
  const result = new Map<string, { uses: number; inviterId: string | null }>();
  for (const [code, invite] of invites) {
    if (invite.uses === null) return;
    result.set(code, { uses: invite.uses, inviterId: invite.inviterId });
  }
  return result;
}

export function privateJoinLog(room: TextChannel, config: WelcomeConfig): boolean {
  const { Administrator, ViewChannel } = PermissionFlagsBits;
  const overwrites = room.permissionOverwrites.cache;
  if (room.guildId !== config.guildId || room.guild.ownerId !== config.ownerId ||
      room.id !== config.joinLogChannelId || room.guild.roles.everyone.permissions.has(Administrator) ||
      !overwrites.get(room.guildId)?.deny.has(ViewChannel)) return false;
  return overwrites.every(rule => {
    if (!rule.allow.has(ViewChannel)) return true;
    if (rule.type === OverwriteType.Member) return rule.id === config.ownerId || rule.id === config.botId;
    const role = room.guild.roles.cache.get(rule.id);
    return role?.permissions.has(Administrator) === true || role?.tags?.botId === config.botId;
  });
}

export function publicMemberChannel(room: TextChannel, guildId: string, channelId: string): boolean {
  return room.guildId === guildId && room.id === channelId &&
    room.permissionsFor(room.guild.roles.everyone).has([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
    ]);
}

export function memberCard(member: Member, memberCount: number, activity: Activity) {
  const stamp = (timestamp: number) => {
    const seconds = Math.floor(timestamp / 1000);
    return `<t:${seconds}:F> · <t:${seconds}:R>`;
  };
  const name = escapeMarkdown(member.displayName).replaceAll("@", "@\u200b");
  const tag = activity.kind === "join" ? "입장" : "퇴장";
  const subject = member.user.bot ? "봇" : "멤버";
  const fields = [
    { name: "멤버", value: `<@${member.id}> · ${name}` },
    { name: "서버에 입장한 시간", value: member.joinedTimestamp ? stamp(member.joinedTimestamp) : "확인 불가" },
  ];
  if (activity.kind === "leave") fields.push({ name: "서버를 떠난 시간", value: stamp(activity.receivedAt) });
  fields.push({ name: "계정 생성일", value: stamp(member.user.createdTimestamp) });
  if (activity.kind === "join") {
    fields.push({ name: "초대자", value: activity.inviterId ? `<@${activity.inviterId}> · 초대 사용 횟수 기준 추정` : "확인 불가" });
  }
  // Preserve the nonce for existing join cards. Leaves belong to a different event.
  const session = activity.kind === "join" ? member.joinedTimestamp : `leave:${member.joinedTimestamp ?? activity.receivedAt}`;
  const nonce = createHash("sha256").update(`${member.guild.id}:${member.id}:${session}`).digest("hex").slice(0, 24);
  return {
    nonce, enforceNonce: true, allowedMentions: { parse: [] as never[], repliedUser: false },
    embeds: [{
      title: `${subject} ${tag} · 현재 ${memberCount}명`,
      color: activity.kind === "join" ? 0x57bd91 : 0xd77b74,
      thumbnail: { url: member.displayAvatarURL({ size: 128 }) },
      fields,
      footer: { text: `${tag} 시점 서버 인원 기준 · 봇 포함` },
    }],
  };
}

export function bindMemberWelcome(client: Client, config: WelcomeConfig) {
  const joinChannelId = config.memberChannels?.join ?? config.memberActivityChannelId ?? config.joinLogChannelId;
  const leaveChannelId = config.memberChannels?.leave ?? config.memberActivityChannelId;
  if (!joinChannelId) return () => Promise.resolve();
  let previous: InviteUses | undefined;
  let revision = 0;
  let connected = false;
  let stopped = false;
  const pending = new Set<Promise<void>>();
  const joining = new Map<string, Promise<void>>();

  function invalidate() {
    previous = undefined;
    revision++;
  }
  function observe(work: Promise<void>) {
    const task = work.catch(error => console.error("Discord member card unavailable:", error instanceof Error ? error.name : "unknown error"));
    pending.add(task);
    void task.finally(() => pending.delete(task));
    return task;
  }
  async function baseline() {
    invalidate();
    connected = true;
    const version = revision;
    const guild = client.guilds.cache.get(config.guildId);
    if (!guild || client.user?.id !== config.botId) return;
    const uses = await snapshot(guild);
    if (version === revision) previous = uses;
  }
  async function publish(member: Member, count: number, activity: Activity) {
    const channelId = activity.kind === "join" ? joinChannelId : leaveChannelId;
    if (stopped || !channelId) return;
    const room = await client.channels.fetch(channelId, { force: true });
    if (room?.type !== ChannelType.GuildText ||
        !(leaveChannelId ? publicMemberChannel(room, config.guildId, channelId) : privateJoinLog(room, config))) {
      console.warn("Discord member card skipped: destination or visibility changed");
      return;
    }
    if (!stopped) await room.send(memberCard(member, count, activity));
  }
  async function announceJoin(member: GuildMember) {
    if (member.guild.id !== config.guildId || client.user?.id !== config.botId) return;
    const count = member.guild.memberCount;
    const before = previous;
    invalidate();
    const version = revision;
    // Give a burst of gateway events a chance to invalidate attribution. Only
    // the most recent join refreshes the baseline, even during a large influx.
    await new Promise<void>(resolve => setTimeout(resolve, 1200));
    if (stopped) return;
    const after = connected && revision === version ? await snapshot(member.guild) : undefined;
    if (version === revision) previous = after;
    const inviter = version === revision && !member.user.bot ? estimatedInviter(before, after) : undefined;
    await publish(member, count, { kind: "join", inviterId: inviter });
  }
  const onJoin = (member: GuildMember) => {
    if (member.guild.id !== config.guildId) return;
    const task = observe(announceJoin(member));
    joining.set(member.id, task);
    void task.finally(() => { if (joining.get(member.id) === task) joining.delete(member.id); });
  };
  const onLeave = (member: Member) => {
    if (member.guild.id !== config.guildId || client.user?.id !== config.botId) return;
    const count = member.guild.memberCount;
    const receivedAt = Date.now();
    // A quick departure may arrive while invite attribution for this join is pending.
    observe(Promise.resolve(joining.get(member.id)).then(() => publish(member, count, { kind: "leave", receivedAt })));
  };
  const onReady = () => observe(baseline());
  const onDisconnect = () => { connected = false; invalidate(); };
  client.on(Events.ClientReady, onReady);
  client.on(Events.ShardDisconnect, onDisconnect);
  client.on(Events.ShardReconnecting, onDisconnect);
  client.on(Events.ShardResume, onReady);
  client.on(Events.GuildMemberAdd, onJoin);
  if (leaveChannelId) client.on(Events.GuildMemberRemove, onLeave);
  return async () => {
    stopped = true;
    invalidate();
    client.off(Events.ClientReady, onReady);
    client.off(Events.ShardDisconnect, onDisconnect);
    client.off(Events.ShardReconnecting, onDisconnect);
    client.off(Events.ShardResume, onReady);
    client.off(Events.GuildMemberAdd, onJoin);
    client.off(Events.GuildMemberRemove, onLeave);
    await Promise.all(pending);
  };
}
