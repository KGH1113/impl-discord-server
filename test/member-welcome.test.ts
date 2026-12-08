import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import {
  ChannelType, Collection, Events, GatewayIntentBits, OverwriteType, Partials, PermissionFlagsBits, PermissionsBitField,
  type Client, type GuildMember, type TextChannel,
} from "discord.js";
import { bindMemberWelcome, estimatedInviter, memberCard, privateJoinLog, publicMemberChannel } from "../src/integrations/discord/member-welcome";
import { createDiscord } from "../src/integrations/discord/client";

const config = { guildId: "guild", ownerId: "owner", botId: "bot", joinLogChannelId: "logs" };
const publicConfig = { ...config, memberActivityChannelId: "public" };
const splitConfig = { ...publicConfig, memberChannels: { join: "arrivals", leave: "departures" } };
const view = PermissionFlagsBits.ViewChannel;
const history = PermissionFlagsBits.ReadMessageHistory;
const permissions = (bits: bigint) => new PermissionsBitField(bits);
function logRoom(allowedId?: string, type = OverwriteType.Member, hide = true) {
  const rules = new Collection([["guild", { id: "guild", type: OverwriteType.Role, deny: permissions(hide ? view : 0n), allow: permissions(0n) }]]);
  if (allowedId) rules.set(allowedId, { id: allowedId, type, deny: permissions(0n), allow: permissions(view) });
  return {
    id: "logs", type: ChannelType.GuildText, guildId: "guild", permissionOverwrites: { cache: rules },
    guild: { ownerId: "owner", roles: { everyone: { permissions: permissions(0n) },
      cache: new Collection([["admin", { permissions: permissions(PermissionFlagsBits.Administrator) }]]) } },
  };
}

test("private log requires the expected channel, owner, everyone deny and no extra readers", () => {
  const valid = (room: ReturnType<typeof logRoom>) => privateJoinLog(room as unknown as TextChannel, config);
  expect(valid(logRoom("owner"))).toBe(true);
  expect(valid(logRoom("bot"))).toBe(true);
  expect(valid(logRoom("admin", OverwriteType.Role))).toBe(true);
  expect(valid(logRoom("member"))).toBe(false);
  expect(valid(logRoom("subscribers", OverwriteType.Role))).toBe(false);
  expect(valid(logRoom(undefined, OverwriteType.Role, false))).toBe(false);
  expect(valid({ ...logRoom(), id: "another" })).toBe(false);
});

function publicRoom(bits = view | history) {
  const everyone = { id: "guild" };
  return {
    id: "public", guildId: "guild", type: ChannelType.GuildText, guild: { roles: { everyone } },
    permissionsFor: (role: typeof everyone) => permissions(role === everyone ? bits : 0n),
  };
}

test("public cards require both everyone read permissions in the exact configured server and channel", () => {
  const valid = (room: ReturnType<typeof publicRoom>) => publicMemberChannel(room as unknown as TextChannel, config.guildId, "public");
  expect(valid(publicRoom())).toBe(true);
  expect(valid(publicRoom(view))).toBe(false);
  expect(valid(publicRoom(history))).toBe(false);
  expect(valid({ ...publicRoom(), guildId: "other" })).toBe(false);
  expect(valid({ ...publicRoom(), id: "logs" })).toBe(false);
});

test("invite attribution requires one increment on an otherwise unchanged complete invite set", () => {
  const snapshot = (a: number, b: number) => new Map([
    ["a", { uses: a, inviterId: "alex" }], ["b", { uses: b, inviterId: "beck" }],
  ]);
  const old = snapshot(2, 0);
  expect(estimatedInviter(old, snapshot(2, 1))).toBe("beck");
  expect(estimatedInviter(undefined, old)).toBeUndefined();
  expect(estimatedInviter(old, old)).toBeUndefined();
  expect(estimatedInviter(old, snapshot(3, 1))).toBeUndefined();
  expect(estimatedInviter(old, snapshot(4, 0))).toBeUndefined();
  expect(estimatedInviter(old, new Map([["b", { uses: 1, inviterId: "beck" }]]))).toBeUndefined();
  expect(estimatedInviter(old, new Map(old).set("a", { uses: 3, inviterId: "other" }))).toBeUndefined();
  expect(estimatedInviter(old, new Map(old).set("c", { uses: 1, inviterId: "alex" }))).toBeUndefined();
});

const joinedAt = 1780000123000;
const member = {
  id: "123456789123456789", displayName: "@everyone", joinedTimestamp: joinedAt,
  guild: { id: "guild", memberCount: 8 }, user: { createdTimestamp: joinedAt - 500000, bot: false },
  displayAvatarURL: () => "https://cdn.discordapp.com/avatars/123456789123456789/avatar.png",
};
test("card has actual account and join timestamps, a count not an ordinal, and silent mentions", () => {
  const data = memberCard(member as unknown as GuildMember, 8, { kind: "join", inviterId: "123" });
  expect(data.allowedMentions).toEqual({ parse: [], repliedUser: false });
  expect(data.embeds[0]!.fields.map(f => f.value)).toEqual([
    "<@123456789123456789> · @\u200beveryone", "<t:1780000123:F> · <t:1780000123:R>",
    "<t:1779999623:F> · <t:1779999623:R>", "<@123> · 초대 사용 횟수 기준 추정",
  ]);
  expect(data.embeds[0]!.title).toBe("멤버 입장 · 현재 8명");
  expect(data.nonce).toBe(memberCard(member as unknown as GuildMember, 8, { kind: "join" }).nonce);
  expect(data.nonce).not.toBe(memberCard({ ...member, joinedTimestamp: joinedAt + 1000 } as unknown as GuildMember, 8, { kind: "join" }).nonce);
});

test("simultaneous genuine joins produce separate private cards without guessed inviters", async () => {
  let uses = 0;
  const guild = { ...member.guild, available: true, vanityURLCode: null, invites: { fetch: async () =>
    new Map([["invite", { uses, inviterId: "owner" }]]) } };
  const sent: ReturnType<typeof memberCard>[] = [];
  let complete!: () => void;
  const done = new Promise<void>(resolve => { complete = resolve; });
  const room = { ...logRoom(), send: async (card: ReturnType<typeof memberCard>) => {
    sent.push(card);
    if (sent.length === 2) complete();
  } };
  const events = Object.assign(new EventEmitter(), {
    user: { id: "bot" }, guilds: { cache: new Map([["guild", guild]]) }, channels: { fetch: async () => room },
  });
  const stop = bindMemberWelcome(events as unknown as Client, config);
  try {
    expect(events.listenerCount(Events.GuildMemberRemove)).toBe(0);
    events.emit(Events.ClientReady);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(0);
    uses++;
    events.emit(Events.GuildMemberAdd, { ...member, guild });
    events.emit(Events.GuildMemberAdd, { ...member, id: "another", guild });
    await done;
    expect(sent.map(c => c.embeds[0]!.fields.at(-1)?.value)).toEqual(["확인 불가", "확인 불가"]);
  } finally {
    await stop();
  }
  expect(events.listenerCount(Events.GuildMemberAdd)).toBe(0);
});

test.each([
  { label: "shared", settings: publicConfig, expected: ["public", "public"] },
  { label: "separate", settings: splitConfig, expected: ["arrivals", "departures"] },
])("$label public destinations receive joins and immediate leaves in order, including partial members", async ({ settings, expected }) => {
  const sent: ReturnType<typeof memberCard>[] = [];
  const destinations: string[] = [];
  let complete!: () => void;
  const done = new Promise<void>(resolve => { complete = resolve; });
  const room = { ...publicRoom(), send: async (card: ReturnType<typeof memberCard>) => {
    sent.push(card);
    if (sent.length === 2) complete();
  } };
  const events = Object.assign(new EventEmitter(), {
    user: { id: "bot" }, channels: { fetch: async (id: string) => { destinations.push(id); return { ...room, id }; } },
  });
  const stop = bindMemberWelcome(events as unknown as Client, settings);
  try {
    events.emit(Events.GuildMemberAdd, member);
    events.emit(Events.GuildMemberRemove, { ...member, joinedTimestamp: null, guild: { ...member.guild, memberCount: 7 } });
    await done;
    const [arrival, departure] = sent;
    expect(destinations).toEqual([...expected]);
    expect(arrival!.embeds[0]!.title).toBe("멤버 입장 · 현재 8명");
    const embed = departure!.embeds[0]!;
    expect(embed.title).toBe("멤버 퇴장 · 현재 7명");
    expect(embed.thumbnail.url).toBe(member.displayAvatarURL());
    expect(embed.fields.map(f => f.name)).toEqual(["멤버", "서버에 입장한 시간", "서버를 떠난 시간", "계정 생성일"]);
    expect(embed.fields[1]!.value).toBe("확인 불가");
    expect(embed.fields[2]!.value).toMatch(/^<t:\d+:F> · <t:\d+:R>$/);
    expect(departure!.allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(departure!.nonce).not.toBe(arrival!.nonce);
  } finally {
    await stop();
  }
  expect(events.listenerCount(Events.GuildMemberRemove)).toBe(0);
});

test("a hidden split departure channel does not redirect to the arrival, combined or private log", async () => {
  const fetched: string[] = [];
  const sent: string[] = [];
  const events = Object.assign(new EventEmitter(), {
    user: { id: "bot" }, channels: { fetch: async (id: string) => {
      fetched.push(id);
      return { ...publicRoom(0n), id, send: () => sent.push(id) };
    } },
  });
  const stop = bindMemberWelcome(events as unknown as Client, splitConfig);
  events.emit(Events.GuildMemberRemove, member);
  await new Promise<void>(resolve => setImmediate(resolve));
  await stop();
  expect(fetched).toEqual(["departures"]);
  expect(sent).toBeEmpty();
});

test("member intent and partials follow the configured public and private routes", async () => {
  for (const routes of [
    {}, { joinLogChannelId: "logs" }, { memberActivityChannelId: "public" },
    { memberChannels: splitConfig.memberChannels }, splitConfig,
  ]) {
    const relay = createDiscord({ guildId: "guild", botId: "bot", ownerId: "owner", ...routes,
      token: "fixture", channelIds: [], helpForumIds: [] }, {
      saveOwnerGuidance() { return "duplicate"; },
      enqueue() { return "queued"; }, nextReactions: () => [], markReaction() {}, deferReaction() {},
    });
    const publicCards = "memberChannels" in routes || "memberActivityChannelId" in routes;
    expect(relay.client.options.intents.has(GatewayIntentBits.GuildMembers)).toBe(publicCards || "joinLogChannelId" in routes);
    expect(relay.client.options.partials?.includes(Partials.GuildMember)).toBe(publicCards);
    await relay.stop();
  }
});
