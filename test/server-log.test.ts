import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import {
  AuditLogEvent as Action, ChannelType, Collection, Events, OverwriteType, PermissionFlagsBits, PermissionsBitField,
  type Client, type MessageCreateOptions,
} from "discord.js";
import { bindServerLog } from "../src/integrations/discord/server-log";

const config = { guildId: "guild", ownerId: "owner", botId: "bot", serverLogChannelId: "admin-log" };
const entry = {
  action: Action.MemberUpdate, executorId: "123456789012345678", targetId: "234567890123456789",
  id: "345678901234567890", createdAt: new Date("2026-12-08T06:00:00Z"), reason: "hidden reason",
  changes: [{ key: "communication_disabled_until", new: "hidden change value" }],
};

function fixture() {
  const permissions = (v: bigint) => new PermissionsBitField(v);
  const view = PermissionFlagsBits.ViewChannel;
  const overwrites = new Collection([[config.guildId, {
    type: OverwriteType.Role, id: config.guildId, allow: permissions(0n), deny: permissions(view),
  }]]);
  const guild = {
    id: config.guildId, ownerId: config.ownerId,
    roles: { fetch: async () => {}, everyone: { permissions: permissions(0n) }, cache: new Collection() },
    channels: { cache: new Collection([["stats", { type: ChannelType.GuildVoice }]]) },
  };
  const posts: MessageCreateOptions[] = [];
  const room = {
    id: config.serverLogChannelId, type: ChannelType.GuildText, guildId: guild.id, guild,
    permissionOverwrites: { cache: overwrites }, send: async (data: MessageCreateOptions) => { posts.push(data); },
  };
  const client = Object.assign(new EventEmitter(), {
    user: { id: config.botId }, channels: { fetch: async (id: string, options: { force: boolean }) => {
      expect(id).toBe(room.id);
      expect(options.force).toBe(true);
      return room;
    } },
  });
  const stop = bindServerLog(client as unknown as Client, config);
  return { client, guild, room, posts, stop };
}

test("publishes one silent audit card for a repeated gateway event, without arbitrary reason or change values", async () => {
  const { client, guild, posts, stop } = fixture();
  client.emit(Events.GuildAuditLogEntryCreate, entry, guild);
  client.emit(Events.GuildAuditLogEntryCreate, entry, guild);
  await stop();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    nonce: "a" + entry.id, enforceNonce: true, allowedMentions: { parse: [], repliedUser: false },
    embeds: [{ title: "멤버 타임아웃 변경", timestamp: entry.createdAt.toISOString(), fields: [
      { name: "실행자", value: `<@${entry.executorId}>`, inline: true },
      { name: "대상 ID", value: entry.targetId, inline: true },
    ], footer: { text: `감사 로그 ${entry.id}` } }],
  });
  expect(JSON.stringify(posts)).not.toContain("hidden");
});

test("skips counter refreshes and foreign guilds, without hiding channel edits or other named audit actions", async () => {
  const { client, guild, posts, stop } = fixture();
  const update = { ...entry, action: Action.ChannelUpdate, targetId: "stats" };
  client.emit(Events.GuildAuditLogEntryCreate, { ...update, changes: [{ key: "name", old: "Members: 1", new: "Members: 2" }] }, guild);
  client.emit(Events.GuildAuditLogEntryCreate, { ...entry, id: "another-entry", action: Action.InviteCreate }, guild);
  client.emit(Events.GuildAuditLogEntryCreate, entry, { ...guild, id: "other" });
  client.emit(Events.GuildAuditLogEntryCreate, { ...update, changes: [{ key: "name", old: "Members: 1", new: "Game" }] }, guild);
  await stop();
  expect(posts).toHaveLength(2);
  expect(posts[0]!.embeds![0]).toMatchObject({ title: "Invite Create" });
  expect(posts[1]!.embeds![0]).toMatchObject({ title: "채널 수정" });
});

test("fails closed if anyone adds a public, member, or non-administrator bot exception", async () => {
  for (const reader of [config.guildId, "member", "bot-role"]) {
    const { client, guild, room, posts, stop } = fixture();
    const type = reader === "member" ? OverwriteType.Member : OverwriteType.Role;
    room.permissionOverwrites.cache.set(reader, { id: reader, type,
      allow: new PermissionsBitField(PermissionFlagsBits.ViewChannel), deny: new PermissionsBitField(0n) });
    if (reader === "bot-role") guild.roles.cache.set(reader, { permissions: new PermissionsBitField(0n), tags: { botId: "other" } });
    client.emit(Events.GuildAuditLogEntryCreate, entry, guild);
    await stop();
    expect(posts).toHaveLength(0);
  }
});
