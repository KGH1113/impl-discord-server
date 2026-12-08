import { describe, expect, spyOn, test } from "bun:test";
import { ChannelType, Events, type Client, type GuildTextBasedChannel } from "discord.js";
import { allowsRoom, createDiscord, isReceipt, questionText, replyBody } from "../src/integrations/discord/client";

const config = {
  guildId: "100000000000000001", botId: "200000000000000002", ownerId: "800000000000000008", token: "unused",
  channelIds: ["300000000000000003"], helpForumId: "400000000000000004",
};
const general = {
  guildId: config.guildId, id: config.channelIds[0]!, type: ChannelType.GuildText, parentId: null,
} as const;
const thread = {
  guildId: config.guildId, id: "500000000000000005", type: ChannelType.PublicThread, parentId: config.helpForumId,
} as const;
const question = {
  room: general, messageId: "600000000000000006",
  content: `<@!${config.botId}> hello!`, hasAttachment: false,
};

describe("intake boundaries", () => {
  test("accepts direct bot mentions and forum starters, not role pings or ordinary chat", () => {
    expect(questionText(config, question)).toBe("hello!");
    expect(questionText(config, { ...question, content: `<@&${config.botId}> hello` })).toBeUndefined();
    expect(questionText(config, { ...question, room: thread, content: "follow-up" })).toBeUndefined();
    expect(questionText(config, {
      ...question, room: thread, messageId: thread.id, content: "After updating",
      threadName: "Playback issue", hasAttachment: true,
    })).toBe("Playback issue\n\nAfter updating\n\n[Discord attachment omitted]");
    const qna = { ...config, qnaForumId: "900000000000000009" };
    const post = { ...thread, parentId: qna.qnaForumId };
    expect(questionText(qna, { ...question, room: post, messageId: post.id, content: "Question for the owner" })).toBeUndefined();
    expect(questionText(qna, { ...question, room: post })).toBe("hello!");
  });
  test("does not transfer questions from other guilds, unrelated rooms or implicit private threads", () => {
    expect(allowsRoom(config, { ...general, guildId: "unrelated" })).toBe(false);
    expect(allowsRoom(config, { ...general, id: "unlisted" })).toBe(false);
    expect(allowsRoom(config, { ...thread, parentId: general.id })).toBe(true);
    expect(allowsRoom(config, { ...thread, type: ChannelType.PrivateThread, parentId: general.id })).toBe(false);
    expect(allowsRoom({ ...config, channelIds: [thread.id] }, { ...thread, type: ChannelType.PrivateThread })).toBe(true);
  });
});

test("a receipt is the bot's own marked reply to the exact request", () => {
  const id = question.messageId;
  const receipt = {
    author: { id: config.botId }, message_reference: { channel_id: general.id, message_id: id },
    embeds: [{ footer: { text: `Arlo · ${id}` } }],
  };
  expect(isReceipt(receipt, config.botId, id)).toBe(true);
  expect(isReceipt({ ...receipt, author: { id: "another-bot" } }, config.botId, id)).toBe(false);
  expect(isReceipt({ ...receipt, webhook_id: "webhook" }, config.botId, id)).toBe(false);
  expect(isReceipt({ ...receipt, embeds: [] }, config.botId, id)).toBe(false);
  expect(isReceipt({ ...receipt, message_reference: { channel_id: general.id, message_id: "another" } }, config.botId, id)).toBe(false);
});

test("escalation can only ping the configured owner and retains the entire answer", () => {
  const answer = "@everyone <@&999> <@111>".padEnd(2000, "!");
  const input = { requestId: question.messageId, channelId: general.id, answer, reconcileOnly: false };
  expect(replyBody(input, config.ownerId).allowed_mentions).toEqual({ parse: [], replied_user: false });
  const report = replyBody({ ...input, escalate: true }, config.ownerId);
  expect(report.content).toBe(`<@${config.ownerId}>`);
  expect(report.embeds[0]?.description).toBe(answer);
  expect(report.allowed_mentions).toEqual({ parse: [], replied_user: false, users: [config.ownerId] });
});

test("a lost Discord response is reconciled from the original channel without a second send", async () => {
  const relay = createDiscord(config, {
    enqueue() { return "queued"; }, nextReactions() { return []; }, markReaction() {}, deferReaction() {},
  });
  const { client } = relay;
  const request = { requestId: question.messageId, channelId: general.id, answer: "Pong", reconcileOnly: false };
  const posted = {
    id: "700000000000000007", channel_id: general.id, author: { id: config.botId },
    message_reference: { message_id: request.requestId, channel_id: general.id },
    embeds: [{ footer: { text: `Arlo · ${request.requestId}` } }],
  };
  Object.defineProperty(client, "user", { configurable: true, value: { id: config.botId } });
  spyOn(client.guilds.cache, "has").mockReturnValue(true);
  spyOn(client, "isReady").mockImplementation(function (this: Client): this is Client<true> { return true; });
  spyOn(client, "login").mockImplementation(async () => {
    client.emit(Events.ClientReady, client as Client<true>);
    return "unused";
  });
  spyOn(client.channels, "fetch").mockResolvedValue({
    ...general, isDMBased: () => false, isTextBased: () => true, isSendable: () => true,
    isThread: () => false, guild: { members: { me: {} } }, permissionsFor: () => ({ has: () => true }),
  } as unknown as GuildTextBasedChannel);
  const send = spyOn(client.rest, "post").mockRejectedValue(new Error("transport failure after write"));
  const get = spyOn(client.rest, "get").mockResolvedValue([posted]);
  await relay.start();
  try {
    await expect(relay.post(request)).rejects.toThrow("could not be confirmed");
    expect(await relay.post({ ...request, reconcileOnly: true })).toBe(
      `https://discord.com/channels/${config.guildId}/${general.id}/${posted.id}`);
    get.mockResolvedValue([]);
    await expect(relay.post({ ...request, reconcileOnly: true })).rejects.toThrow("operator review");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]?.body).toMatchObject({
      nonce: request.requestId, enforce_nonce: true, message_reference: { fail_if_not_exists: true },
      allowed_mentions: { parse: [], replied_user: false },
    });
  } finally {
    await relay.stop();
  }
});
