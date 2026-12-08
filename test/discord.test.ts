import { describe, expect, spyOn, test } from "bun:test";
import { ChannelType, Events, MessageType, type Client, type GuildTextBasedChannel, type Message } from "discord.js";
import { allowsRoom, createDiscord, isReceipt, questionText, replyBody } from "../src/integrations/discord/client";
import { Queue } from "../src/modules/support/queue.service";

const config = {
  guildId: "100000000000000001", botId: "200000000000000002", ownerId: "800000000000000008", token: "unused",
  channelIds: ["300000000000000003"], legacyHelpForumId: "400000000000000004",
  helpForumIds: ["400000000000000004", "400000000000000015"],
};
const general = {
  guildId: config.guildId, id: config.channelIds[0]!, type: ChannelType.GuildText, parentId: null,
} as const;
const thread = {
  guildId: config.guildId, id: "500000000000000005", type: ChannelType.PublicThread, parentId: config.legacyHelpForumId,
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

test.each([
  { forumId: config.legacyHelpForumId, layout: "untagged" },
  { forumId: config.helpForumIds[1]!, layout: "untagged" },
  { forumId: config.helpForumIds[1]!, layout: "combined" },
  { forumId: config.helpForumIds[1]!, layout: "product" },
])("public support starters and verified Arlo follow-ups %o", async ({ forumId, layout }) => {
  const tagged = layout !== "untagged";
  const combined = layout === "combined";
  const queue = new Queue(":memory:");
  const relay = createDiscord(config, {
    saveOwnerGuidance: entry => queue.saveOwnerGuidance(entry),
    enqueue: input => queue.enqueue(input), nextReactions: () => [], markReaction() {}, deferReaction() {},
  });
  const { client } = relay;
  Object.defineProperty(client, "user", { configurable: true, value: { id: config.botId } });
  spyOn(client.guilds.cache, "has").mockReturnValue(true);
  spyOn(client, "login").mockImplementation(async () => {
    client.emit(Events.ClientReady, client as Client<true>);
    return "unused";
  });
  const forum = { type: ChannelType.GuildForum, nsfw: false, guild: { roles: { everyone: {} } },
    permissionsFor: () => ({ has: () => true }) };
  const parent = { ...forum, id: forumId, guildId: config.guildId, parentId: "category",
    availableTags: tagged ? [
      { id: "replay", name: combined ? "TUFReplay 질문" : "TUFReplay" },
      { id: "element", name: combined ? "Element 버그" : "Element" }, { id: "solved", name: "Solved · 해결" },
    ] : [],
    parent: { id: "category", guildId: config.guildId, type: ChannelType.GuildCategory, name: tagged ? "Projects" : "TUFReplay" } };
  const channel = { ...thread, parentId: forumId, parent, name: "Playback", isThread: () => true,
    appliedTags: tagged ? ["element", "solved"] : [] };
  const productContext = forumId === config.legacyHelpForumId ? {} : {
    product: tagged ? "Element" : "TUFReplay", product_forum_id: forumId,
    ...(tagged ? { help_topics: [{ product: "Element", ...(combined ? { kind: "bug" } : {}) }] } : {}),
  };
  const member = { id: "700000000000000001", bot: false };
  const original = { id: question.messageId, channel_id: thread.id, author: member, content: "Playback skips." };
  const receipt = { id: "700000000000000002", channel_id: thread.id, author: { id: config.botId, bot: true },
    type: MessageType.Reply, content: "Which version?", embeds: [{ footer: { text: `Arlo · ${original.id}` } }],
    message_reference: { channel_id: thread.id, guild_id: config.guildId, message_id: original.id } };
  const follow = { client, channel, inGuild: () => true, id: "700000000000000003", content: "Version 2",
    author: member, attachments: { size: 0 }, mentions: { repliedUser: null }, type: MessageType.Reply,
    reference: { messageId: receipt.id, channelId: thread.id, guildId: config.guildId } };
  const get = spyOn(client.rest, "get");
  async function emit(overrides: Record<string, unknown> = {}) {
    client.emit(Events.MessageCreate, { ...follow, ...overrides } as unknown as Message<true>);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  await relay.start();
  try {
    await emit({ channel: { ...channel, parentId: "another-forum" } });
    await emit({ channel: { ...channel, parent: { ...forum, permissionsFor: () => ({ has: () => false }) } } });
    await emit({ reference: { ...follow.reference, channelId: "elsewhere" } });
    await emit({ mentions: { repliedUser: member } });
    await emit({ author: { ...member, bot: true } });
    expect(get).not.toHaveBeenCalled();
    for (const invalid of [
      { ...receipt, author: { id: "another-bot", bot: true } }, { ...receipt, webhook_id: "webhook" },
      { ...receipt, embeds: [] }, { ...receipt, channel_id: "another-room" },
      { ...receipt, message_reference: { ...receipt.message_reference, message_id: follow.id } },
    ]) {
      get.mockResolvedValueOnce(invalid);
      await emit();
    }
    expect(queue.pending()).toEqual([]);
    get.mockImplementation(async route => route.endsWith("/" + original.id) ? original : receipt);
    await emit();
    await emit();
    expect(queue.pending().map(q => [q.request_id, q.author_id, q.channel_id, JSON.parse(q.question)])).toEqual([
      [follow.id, member.id, thread.id, { ...productContext, member_follow_up: "Version 2", quoted_public_context: {
        previous_member_question: original.content, previous_arlo_answer: receipt.content,
      } }],
    ]);
    get.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error("original question deleted"));
    await emit({ id: "700000000000000004" });
    expect(JSON.parse(queue.pending()[1]!.question).quoted_public_context).toEqual({ previous_arlo_answer: receipt.content });
    get.mockRejectedValueOnce(new Error("referenced reply deleted"));
    await emit({ id: "700000000000000005", content: `<@${config.botId}> Different question` });
    expect(queue.pending()[2]!.question).toBe(forumId === config.legacyHelpForumId ? "Different question"
      : JSON.stringify({ ...productContext, member_question: "Different question" }));
    await emit({ id: channel.id, content: "How do I install it?", author: { id: "other-member", bot: false },
      type: MessageType.Default, reference: null });
    const starter = queue.pending(10).find(q => q.request_id === channel.id)!.question;
    expect(starter).toBe(forumId === config.legacyHelpForumId ? "Playback\n\nHow do I install it?"
      : JSON.stringify({ ...productContext, member_question: "Playback\n\nHow do I install it?" }));
    if (tagged) {
      for (const [id, tags, topics] of [
        ["multi", ["replay", "element"], combined
          ? [{ product: "TUFReplay", kind: "question" }, { product: "Element", kind: "bug" }]
          : [{ product: "TUFReplay" }, { product: "Element" }]],
        ["existing", ["solved"], []],
      ] as const) {
        await emit({ id, channel: { ...channel, appliedTags: tags }, content: `<@${config.botId}> More information`,
          type: MessageType.Default, author: { id, bot: false }, reference: null });
        const extra = queue.pending(10).find(q => q.request_id === id)!;
        expect(JSON.parse(extra.question)).toEqual({
          product_forum_id: forumId, help_topics: topics, member_question: "More information",
        });
      }
    }
  } finally {
    await relay.stop();
    queue.close();
  }
});

test("a lost Discord response is reconciled from the original channel without a second send", async () => {
  const relay = createDiscord(config, {
    saveOwnerGuidance() { return "duplicate"; },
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
