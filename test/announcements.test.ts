import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, type Client } from "discord.js";
import { createAnnouncements } from "../src/modules/announcements/announcements.service";
import { loadConfig } from "../src/config/env";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "arlo-announcement-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const id = (n: number) => String(n).padStart(18, "1");
  const env = {
    ARLO_RELAY_TOKEN: "a".repeat(32), ARLO_OWNER_TOKEN: "b".repeat(32), DATABASE_PATH: join(dir, "relay.db"),
    DISCORD_GUILD_ID: id(1), DISCORD_BOT_ID: id(2), DISCORD_OWNER_ID: id(3), DISCORD_TOKEN: "test",
    DISCORD_CHANNEL_IDS: id(4), DISCORD_ANNOUNCEMENT_CHANNEL_ID: id(5), DISCORD_PING_ROLE_IDS: id(6),
  };
  const config = loadConfig(env);
  const guild = {
    id: id(1), ownerId: id(3), members: { me: {} }, roles: {
      fetch: async () => ({ guild: { id: id(1) }, managed: false, mentionable: true }),
    },
  };
  const channel = { type: ChannelType.GuildAnnouncement, id: id(5), guild, permissionsFor: () => ({ has: () => true }) };
  type Body = { content: string; enforce_nonce: boolean; nonce: string; embeds: {footer: {text: string}}[]; allowed_mentions: {parse: string[]; roles: string[]} };
  const sent: Body[] = [];
  const history: { channel_id: string; author: { id: string }; id: string; embeds: Body["embeds"] }[] = [];
  const client = {
    user: { id: id(2) }, isReady: () => true, channels: { fetch: async () => channel },
    rest: {
      post: async (_route: string, { body }: {body: Body}) => {
        sent.push(body);
        const message = { channel_id: channel.id, author: { id: client.user.id }, id: id(7), embeds: body.embeds };
        history.push(message);
        return message;
      },
      get: async () => history,
    },
  };
  const make = () => {
    const publisher = createAnnouncements(config, client as unknown as Client);
    cleanup.push(publisher.close);
    return publisher;
  };
  const input = { request_id: "release-1", text: "A new version is available.", role_id: id(6) };
  return { make, client, sent, history, input, guild, id };
}

test("publishes exactly once with an allowlisted role and durable receipt", async () => {
  const f = fixture();
  const a = f.make();
  const got = await a.publish(f.input);
  expect(got.message_url).toBe(`https://discord.com/channels/${f.id(1)}/${f.id(5)}/${f.id(7)}`);
  expect(await f.make().publish(f.input)).toEqual(got);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]?.allowed_mentions).toMatchObject({ parse: [], roles: [f.id(6)] });
  expect(f.sent[0]?.enforce_nonce).toBe(true);
  await expect(a.publish({ ...f.input, text: "different" })).rejects.toMatchObject({status: 409});
  expect(f.sent).toHaveLength(1);
});

test("a lost response reconciles persisted Discord evidence and never replays the ping", async () => {
  const f = fixture();
  const send = f.client.rest.post;
  f.client.rest.post = async (...args) => { await send(...args); throw new Error("response lost"); };
  await expect(f.make().publish(f.input)).rejects.toMatchObject({status: 503});
  const current = f.make();
  const message = f.history.pop()!;
  await expect(current.publish(f.input)).rejects.toMatchObject({status: 409});
  f.history.push({ ...message, author: { id: f.id(9) } });
  await expect(current.publish(f.input)).rejects.toMatchObject({status: 409});
  f.history.push(message);
  expect((await current.publish(f.input)).message_url.endsWith(message.id)).toBe(true);
  expect(f.sent).toHaveLength(1);
});

test("rejects mass pings, unlisted role, changed channel, and mismatched Discord identity", async () => {
  const f = fixture();
  const a = f.make();
  for (const text of ["@everyone", "@here", `<@&${f.id(6)}>`]) {
    await expect(a.publish({ ...f.input, text })).rejects.toMatchObject({status: 400});
  }
  await expect(a.publish({ ...f.input, role_id: f.id(9) })).rejects.toMatchObject({status: 403});
  await expect(a.publish(Object.assign({ ...f.input }, { channel_id: f.id(8) }))).rejects.toMatchObject({status: 400});
  f.client.user.id = f.id(9);
  await expect(a.publish(f.input)).rejects.toMatchObject({status: 503});
  f.client.user.id = f.id(2);
  f.guild.ownerId = f.id(8);
  await expect(a.publish(f.input)).rejects.toMatchObject({status: 403});
  expect(f.sent).toHaveLength(0);
});
