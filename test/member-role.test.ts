import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Events, GatewayIntentBits, Routes, type Client } from "discord.js";
import { bindMemberRole } from "../src/integrations/discord/member-role";
import { createDiscord } from "../src/integrations/discord/client";

const config = { guildId: "guild", botId: "bot", memberRoleId: "member" };
function fixture() {
  const role = { guild: { id: config.guildId }, name: "Member", managed: false, hoist: false,
    mentionable: false, permissions: { bitfield: 0n }, editable: true };
  const channels = [{ permission_overwrites: [] as { id: string }[] }];
  const guild = { id: config.guildId, ownerId: "owner", available: true,
    roles: { fetch: async () => new Map([[config.memberRoleId, role]]) } };
  const member = { user: { id: "new", bot: false }, roles: [] as string[], pending: false,
    communication_disabled_until: null as string | null, joined_at: new Date().toISOString() };
  const granted: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    user: { id: config.botId }, guilds: { cache: new Map([[guild.id, guild]]) },
    rest: {
      async get(path: string) {
        if (path === Routes.guildChannels(guild.id)) return channels;
        if (path === Routes.guildMember(guild.id, member.user.id)) return member;
        if (path === Routes.guildMembers(guild.id)) return [member];
        throw new Error("Unexpected test route");
      },
      async put(path: string) { granted.push(path); },
    },
  });
  const gatewayMember = () => ({ guild, id: member.user.id, user: member.user,
    pending: member.pending, roles: { cache: new Set([guild.id, ...member.roles]) } });
  const stop = bindMemberRole(client as unknown as Client, config);
  return { client, member, role, guild, channels, granted, gatewayMember, stop };
}

test("a new roleless human receives Member once when the join overlaps startup reconciliation", async () => {
  const f = fixture();
  f.client.emit(Events.ClientReady);
  f.client.emit(Events.GuildMemberAdd, f.gatewayMember());
  await Bun.sleep(0);
  expect(f.granted).toEqual([Routes.guildMemberRole(config.guildId, "new", config.memberRoleId)]);
  await f.stop();
});

test("startup catches missed joins and waits for screening to clear on an uncached member", async () => {
  const f = fixture();
  f.member.pending = true;
  f.client.emit(Events.ClientReady);
  await Bun.sleep(0);
  expect(f.granted).toEqual([]);
  f.member.pending = false;
  f.client.emit(Events.GuildMemberAvailable, f.gatewayMember());
  await Bun.sleep(0);
  expect(f.granted).toHaveLength(1);
  f.member.roles = [config.memberRoleId];
  const before = f.gatewayMember();
  f.member.roles = [];
  f.client.emit(Events.GuildMemberUpdate, before, f.gatewayMember());
  f.client.emit(Events.ShardResume);
  await Bun.sleep(0);
  expect(f.granted).toHaveLength(1);
  await f.stop();
});

test("startup reconciles a roleless human whose original join occurred offline", async () => {
  const f = fixture();
  f.member.joined_at = new Date(Date.now() - 86_400_000).toISOString();
  f.client.emit(Events.ClientReady);
  await Bun.sleep(0);
  expect(f.granted).toHaveLength(1);
  await f.stop();
});

test("assignment checks current member, role hierarchy and every channel before granting", async () => {
  const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.role.permissions.bitfield = 8n; }, f => { f.role.name = "Admin"; },
    f => { f.role.hoist = true; }, f => { f.role.mentionable = true; },
    f => { f.role.managed = true; }, f => { f.role.editable = false; },
    f => { f.channels[0]!.permission_overwrites = [{ id: config.memberRoleId }]; },
    f => { f.member.user.bot = true; }, f => { f.member.roles = ["other"]; },
    f => { f.member.communication_disabled_until = new Date(Date.now() + 100_000).toISOString(); },
    f => { f.member.pending = true; }, f => { f.guild.ownerId = f.member.user.id; },
    f => { f.client.user.id = "other-bot"; }, f => { f.guild.id = "other-guild"; },
  ];
  for (const alter of cases) {
    const f = fixture();
    const event = f.gatewayMember();
    alter(f);
    f.client.emit(Events.GuildMemberAdd, event);
    await Bun.sleep(0);
    expect(f.granted).toEqual([]);
    await f.stop();
  }
});

test("member role assignment subscribes to member events even without member cards", async () => {
  const relay = createDiscord({ ...config, token: "unused", ownerId: "owner", channelIds: [], helpForumIds: [] }, {
    enqueue: () => "queued", saveOwnerGuidance: () => "saved", nextReactions: () => [], markReaction() {}, deferReaction() {},
  });
  expect(relay.client.options.intents.has(GatewayIntentBits.GuildMembers)).toBe(true);
  await relay.stop();
});
