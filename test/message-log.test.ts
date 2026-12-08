import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { Events, GatewayDispatchEvents as Event, type Client, type MessageCreateOptions } from "discord.js";
import { bindMessageLog } from "../src/integrations/discord/message-log";
import { openMessageSnapshots } from "../src/integrations/discord/message-snapshots";

const config = { guildId: "guild", botId: "bot", serverLogChannelId: "admin-log" };
const msg = { id: "123456789012345678", guild_id: "guild", channel_id: "thread", author: { id: "234567890123456789", bot: true } };
function fixture() {
  const client = Object.assign(new EventEmitter(), { user: { id: "bot" }, channels: { cache: new Map() } });
  const store = openMessageSnapshots(":memory:");
  const posts: MessageCreateOptions[] = [];
  const stop = bindMessageLog(client as unknown as Client, config, async card => { posts.push(card); return true; }, store);
  return {
    send: (t: string, d: object) => client.emit(Events.Raw, { t, d, op: 0, s: 1 }), posts,
    finish: async () => { await stop(); store.close(); },
  };
}

test("logs ordinary guild and webhook messages in gateway order, reads previous content for edits/deletes, and deduplicates", async () => {
  const { send, posts, finish } = fixture();
  const original = { ...msg, content: "old words", webhook_id: "webhook", attachments: [{ filename: "photo.png", url: "https://secret" }] };
  send(Event.MessageCreate, original);
  send(Event.MessageCreate, original);
  send(Event.MessageUpdate, { id: msg.id, channel_id: msg.channel_id, guild_id: msg.guild_id, content: "new words", edited_timestamp: "2026-10-10T12:00:00.000Z" });
  send(Event.MessageUpdate, { id: msg.id, channel_id: msg.channel_id, guild_id: msg.guild_id, flags: 0 });
  send(Event.MessageDelete, msg);
  send(Event.MessageDelete, msg);
  await finish();
  const cards = posts.map(post => post.embeds![0]);
  expect(cards.map(card => (card as { title: string }).title)).toEqual(["메시지 작성", "메시지 수정", "메시지 삭제"]);
  expect(JSON.stringify(cards[1])).toContain("old words");
  expect(JSON.stringify(cards[1])).toContain("new words");
  expect(JSON.stringify(cards[2])).toContain("new words");
  expect(JSON.stringify(cards[2])).toContain("photo.png");
  expect(JSON.stringify(cards)).not.toContain("https://secret");
});

test("skips DMs, foreign guilds and the log itself; redacts credential URLs; handles embeds and uncached bulk deletes", async () => {
  const { send, posts, finish } = fixture();
  for (const scope of [{ guild_id: undefined }, { guild_id: "elsewhere" }, { channel_id: config.serverLogChannelId }]) {
    send(Event.MessageCreate, { ...msg, ...scope, content: "never record" });
  }
  send(Event.MessageCreate, { ...msg, content: "@everyone https://discord.com/api/webhooks/123/private-key https://example.test/path?token=hidden", attachments: [] });
  send(Event.MessageCreate, { ...msg, id: "987", content: "", embeds: [{ description: "untrusted card provided by webhook" }] });
  send(Event.MessageDeleteBulk, { guild_id: msg.guild_id, channel_id: msg.channel_id, ids: [msg.id, "987", "654"] });
  await finish();
  const output = JSON.stringify(posts);
  expect(posts).toHaveLength(3);
  for (const excluded of ["never record", "private-key", "token=hidden", "@everyone", "untrusted card provided by webhook"]) expect(output).not.toContain(excluded);
  expect(output).toContain("임베드 1개");
  expect(output).toContain("메시지 일괄 삭제 · 3개");
  expect(output).toContain("이벤트 수신 전에 본문을 확인하지 못했어요");
});

test("bounds large edit descriptions and marks truncation", async () => {
  const { send, posts, finish } = fixture();
  send(Event.MessageCreate, { ...msg, content: "a".repeat(4000) });
  send(Event.MessageUpdate, { ...msg, content: "b".repeat(4000) });
  await finish();
  const description = (posts[1]!.embeds![0] as { description: string }).description;
  expect(description.length).toBeLessThanOrEqual(4096);
  expect(description).toContain("일부 생략");
});
