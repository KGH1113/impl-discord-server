import {
  ChannelType, Client, DiscordAPIError, Events, GatewayIntentBits, MessageType,
  Partials, PermissionFlagsBits, Routes, type APIMessage, type Message, type GuildBasedChannel,
} from "discord.js";
import { HttpError, PostNotSentError, type OwnerGuidanceInput, type PostInput, type Queue } from "../../modules/support/queue.service";
import { productNames } from "../../config/products";
import { createReactionSync, updateStatusReaction } from "./status-reactions";
import { bindMemberWelcome } from "./member-welcome";
import { bindMemberRole } from "./member-role";
import { bindServerLog, createAdminLogWriter } from "./server-log";
import { bindMessageLog } from "./message-log";
import { bindVoiceLog } from "./voice-log";
import { bindMemberActivityLog } from "./member-activity-log";
import type { MessageSnapshots } from "./message-snapshots";
import { ownerGuidance, readSameChannelMessage } from "./owner-guidance";

export interface DiscordConfig {
  token: string;
  guildId: string;
  botId: string;
  ownerId: string;
  channelIds: readonly string[];
  helpForumIds: readonly string[];
  legacyHelpForumId?: string;
  joinLogChannelId?: string;
  memberRoleId?: string;
  serverLogChannelId?: string;
  memberChannels?: { join: string; leave: string };
  memberActivityChannelId?: string;
  qnaForumId?: string | undefined;
}

type Room = Pick<GuildBasedChannel, "id" | "guildId" | "type" | "parentId">;

export function allowsRoom(config: DiscordConfig, room: Room): boolean {
  if (room.guildId !== config.guildId) return false;
  switch (room.type) {
    case ChannelType.GuildText:
    case ChannelType.GuildAnnouncement:
    case ChannelType.PrivateThread:
      return config.channelIds.includes(room.id);
    case ChannelType.PublicThread:
    case ChannelType.AnnouncementThread:
      return config.channelIds.includes(room.id) || (room.parentId !== null &&
        (config.helpForumIds.includes(room.parentId) || room.parentId === config.qnaForumId ||
          config.channelIds.includes(room.parentId)));
    default:
      return false;
  }
}

type Question = {
  messageId: string;
  content: string;
  room: Room;
  threadName?: string;
  hasAttachment: boolean;
};

function memberText(content: string, hasAttachment: boolean, mention: RegExp) {
  // Attachment URLs can contain temporary access credentials. Relay text only.
  return [content.replace(mention, "").trim(), hasAttachment ? "[Discord attachment omitted]" : ""]
    .filter(Boolean).join("\n\n");
}

export function questionText(config: DiscordConfig, input: Question): string | undefined {
  if (!allowsRoom(config, input.room)) return;
  const starter = input.room.type === ChannelType.PublicThread &&
    input.room.parentId !== null && config.helpForumIds.includes(input.room.parentId) && input.messageId === input.room.id;
  const mention = new RegExp(`<@!?${config.botId}>`, "g");
  if (!starter && !input.content.match(mention)) return;
  const title = starter ? input.threadName?.trim() : undefined;
  return [title, memberText(input.content, input.hasAttachment, mention)]
    .filter(Boolean).join("\n\n") || undefined;
}

function receiptLabel(id: string) { return `Arlo · ${id}`; }

export function replyBody(input: PostInput, ownerId: string) {
  const embed = {
    footer: { text: receiptLabel(input.requestId) },
    ...(input.escalate ? { description: input.answer } : {}),
  };
  return {
    content: input.escalate ? `<@${ownerId}>` : input.answer,
    embeds: [embed],
    allowed_mentions: {
      parse: [], replied_user: false, ...(input.escalate ? { users: [ownerId] } : {}),
    },
    message_reference: { message_id: input.requestId, fail_if_not_exists: true },
    nonce: input.requestId, enforce_nonce: true,
  };
}

type ReceiptMessage = Pick<APIMessage, "webhook_id" | "message_reference" | "embeds"> &
  { author: Pick<APIMessage["author"], "id"> };

export function isReceipt(message: ReceiptMessage, botId: string, requestId: string): boolean {
  return message.author.id === botId && !message.webhook_id &&
    message.message_reference?.message_id === requestId &&
    message.embeds.some(embed => embed.footer?.text === receiptLabel(requestId));
}

function referencedQuestionId(config: DiscordConfig, channelId: string, previous?: APIMessage) {
  const original = previous?.message_reference;
  const id = original?.message_id;
  if (previous?.type === MessageType.Reply && id && /^\d{17,20}$/.test(id) &&
      original.channel_id === channelId && (!original.guild_id || original.guild_id === config.guildId) &&
      isReceipt(previous, config.botId, id)) return id;
}

export async function guidanceForOwnerMessage(config: DiscordConfig, message: Message): Promise<OwnerGuidanceInput | undefined> {
  if (!message.inGuild() || message.author.id !== config.ownerId || message.author.bot || message.webhookId || message.messageSnapshots?.size ||
      message.guild.id !== config.guildId || message.guild.ownerId !== config.ownerId ||
      !allowsRoom(config, message.channel) || (message.type !== MessageType.Default && message.type !== MessageType.Reply)) return;
  return ownerGuidance(config, message, previous => !!referencedQuestionId(config, message.channel.id, previous));
}

async function intakeQuestion(config: DiscordConfig, message: Message<true>) {
  const channel = message.channel;
  const hasAttachment = message.attachments.size > 0;
  const direct = questionText(config, {
    messageId: message.id, content: message.content, room: channel, hasAttachment,
    ...(channel.isThread() ? { threadName: channel.name } : {}),
  });
  const reference = message.reference;
  if (message.type !== MessageType.Reply || channel.type !== ChannelType.PublicThread ||
      channel.guildId !== config.guildId || !channel.parentId || !config.helpForumIds.includes(channel.parentId) ||
      !reference?.messageId || reference.channelId !== channel.id ||
      (reference.guildId && reference.guildId !== config.guildId) ||
      (message.mentions.repliedUser && message.mentions.repliedUser.id !== config.botId)) return direct;

  const forum = channel.parent;
  if (forum?.type !== ChannelType.GuildForum || forum.nsfw ||
      !forum.permissionsFor(forum.guild.roles.everyone).has([
        PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
      ])) return direct;
  const current = direct ?? memberText(message.content, hasAttachment, new RegExp(`<@!?${config.botId}>`, "g"));
  if (!current) return direct;

  // Read at most two known messages, both from this public thread. An ordinary
  // mention can still stand on its own if the referenced message was deleted.
  const previous = await readSameChannelMessage(message, reference.messageId);
  const originalId = referencedQuestionId(config, channel.id, previous);
  if (!previous || !originalId) return direct;

  const marked = previous.embeds.find(embed => embed.footer?.text === receiptLabel(originalId));
  const previousAnswer = marked?.description || previous.content;
  const prior = await readSameChannelMessage(message, originalId);
  // Keep speaker boundaries intact even when quoted content contains newlines or labels.
  return {
    member_follow_up: current,
    quoted_public_context: {
      previous_member_question: prior && !prior.author.bot && !prior.webhook_id ?
        prior.content.slice(0, 750) || undefined : undefined,
      previous_arlo_answer: previousAnswer.slice(0, 1000),
    },
  };
}

const helpTopics = new Map<string, { product: string; kind?: string }>();
for (const product of productNames) {
  helpTopics.set(product, { product });
  // Earlier shared-forum posts may still carry a combined product/kind tag.
  for (const [name, kind] of Object.entries({ 질문: "question", 버그: "bug", 제안: "idea" })) {
    helpTopics.set(product + " " + name, { product, kind });
  }
}

async function encodeQuestion(config: DiscordConfig, message: Message<true>, question: NonNullable<Awaited<ReturnType<typeof intakeQuestion>>>) {
  const thread = message.channel;
  if (thread.type !== ChannelType.PublicThread || !thread.parentId ||
      !config.helpForumIds.includes(thread.parentId) || thread.parentId === config.legacyHelpForumId) {
    return typeof question === "string" ? question : JSON.stringify(question);
  }
  const forum = thread.parent ?? await message.guild.channels.fetch(thread.parentId).catch(() => null);
  const member = typeof question === "string" ? { member_question: question } : question;
  let product: string | undefined;
  if (forum?.type === ChannelType.GuildForum && forum.id === thread.parentId && forum.guildId === config.guildId) {
    const topics = forum.availableTags.flatMap(tag => {
      const topic = helpTopics.get(tag.name);
      return topic ? [{ id: tag.id, topic }] : [];
    });
    if (topics.length) {
      // Preserve the product/kind pairing when a member selects several tags.
      const selected = topics.filter(tag => thread.appliedTags.includes(tag.id)).map(tag => tag.topic);
      const products = new Set(selected.map(tag => tag.product));
      return JSON.stringify({ product: products.size === 1 ? selected[0]!.product : undefined,
        product_forum_id: forum.id, help_topics: selected, ...member });
    }
    if (forum.parentId) {
      const category = forum.parent ?? await message.guild.channels.fetch(forum.parentId).catch(() => null);
      if (category?.type === ChannelType.GuildCategory && category.id === forum.parentId && category.guildId === config.guildId) {
        product = category.name;
      }
    }
  }
  return JSON.stringify({ product, product_forum_id: thread.parentId, ...member });
}

function describeError(error: unknown): string {
  if (error instanceof DiscordAPIError) return `Discord HTTP ${error.status} (code ${error.code})`;
  return error instanceof Error ? error.name : "unknown error";
}

export function createDiscord(config: DiscordConfig, queue: Pick<Queue, "enqueue" | "nextReactions" | "markReaction" | "deferReaction" | "saveOwnerGuidance">, snapshots?: MessageSnapshots) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages,
      ...(config.serverLogChannelId ? [GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessageReactions] : []),
      ...(config.serverLogChannelId || config.memberRoleId || config.memberChannels || config.memberActivityChannelId || config.joinLogChannelId ? [GatewayIntentBits.GuildMembers] : []),
      ...(config.helpForumIds.length || config.channelIds.length || config.serverLogChannelId ? [GatewayIntentBits.MessageContent] : []),
    ],
    partials: config.memberChannels || config.memberActivityChannelId ? [Partials.GuildMember] : [],
    allowedMentions: { parse: [], repliedUser: false },
    // Discord responses can be lost after accepting a message. Our queue owns retries.
    rest: { retries: 0, timeout: 15_000 },
  });
  let verified = false;
  const stopWelcome = bindMemberWelcome(client, config);
  const stopMemberRole = bindMemberRole(client, config);
  const writeLog = createAdminLogWriter(client, config);
  const stopServerLog = bindServerLog(client, config, writeLog);
  const stopMessageLog = bindMessageLog(client, config, writeLog, snapshots);
  const stopVoiceLog = bindVoiceLog(client, config, writeLog);
  const stopMemberActivityLog = bindMemberActivityLog(client, config, writeLog);
  const reactions = createReactionSync(queue, ready, async (job, signal) => {
    const room = await client.channels.fetch(job.channel_id, { force: true });
    if (!room || room.isDMBased() || !allowsRoom(config, room) || client.user?.id !== config.botId) {
      throw new Error("Reaction destination outside configured scope");
    }
    await updateStatusReaction(client.rest, job, signal);
  }, error => console.error("Discord status reaction deferred:", describeError(error)));
  const notices = new Map<string, number>();
  let nextCleanup = 0;

  async function notice(message: Message, content: string) {
    const now = Date.now();
    if (now >= nextCleanup) {
      for (const [id, expiry] of notices) if (expiry <= now) notices.delete(id);
      nextCleanup = now + 60_000;
    }
    if ((notices.get(message.author.id) ?? 0) > now) return;
    notices.set(message.author.id, now + 300_000);
    await message.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
  }

  async function accept(message: Message) {
    if (!message.inGuild() || !verified || message.author.bot || message.webhookId ||
      (message.type !== MessageType.Default && message.type !== MessageType.Reply)) return;
    const channel = message.channel;
    if (!allowsRoom(config, channel)) return;
    const question = await intakeQuestion(config, message);
    if (message.author.id === config.ownerId) {
      try {
        const guidance = await guidanceForOwnerMessage(config, message);
        if (guidance) {
          queue.saveOwnerGuidance(guidance);
          // Discord's own reaction PUT is idempotent, including on a redelivered event.
          void message.react("📌").catch(error => console.error("Discord guidance reaction failed:", describeError(error)));
        }
      } catch (error) {
        console.error("Discord owner guidance write failed:", describeError(error));
      }
    }
    if (!question) {
      if (new RegExp(`^\\s*<@!?${config.botId}>\\s*$`).test(message.content)) {
        await notice(message, "Arlo를 멘션할 때 질문을 함께 적어 주세요. / Mention Arlo with your question so I can help.");
      }
      return;
    }
    const status = queue.enqueue({
      id: message.id, channelId: channel.id, authorId: message.author.id, question: await encodeQuestion(config, message, question),
    });
    if (status === "queued") void reactions.kick();
  }
  client.on(Events.MessageCreate, message => {
    void accept(message).catch(error => console.error("Discord intake failed:", describeError(error)));
  });
  client.on(Events.ThreadCreate, (thread, newlyCreated) => {
    if (!newlyCreated || !verified || thread.guildId !== config.guildId ||
      !thread.parentId || !config.helpForumIds.includes(thread.parentId)) return;
    // A forum post can arrive via THREAD_CREATE before its MESSAGE_CREATE event.
    // The message ID is the primary key, so receiving both still queues one question.
    void thread.fetchStarterMessage().then(message => message && accept(message))
      .catch(error => console.error("Discord forum starter fetch failed:", describeError(error)));
  });
  client.on(Events.Error, error => console.error("Discord client error:", describeError(error)));
  client.on(Events.ShardError, error => console.error("Discord gateway error:", describeError(error)));
  client.on(Events.ShardDisconnect, event => {
    if (event.code === 4014) console.error("Discord rejected a privileged gateway intent. Check Message Content for forums and Server Members for the join log.");
    else if (event.code !== 1000) console.warn("Discord gateway disconnected:", event.code);
  });

  function ready() { return verified && client.isReady(); }

  async function start() {
    let readyListener: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const authenticated = new Promise<void>((resolve, reject) => {
        readyListener = () => {
          if (client.user?.id !== config.botId || !client.guilds.cache.has(config.guildId)) {
            reject(new Error("Discord bot identity or configured server membership differs"));
            return;
          }
          verified = true;
          resolve();
        };
        client.once(Events.ClientReady, readyListener);
        timer = setTimeout(() => reject(new Error("Discord gateway readiness timed out")), 45_000);
      });
      await Promise.all([authenticated, client.login(config.token)]);
      reactions.start();
    } catch (error) {
      verified = false;
      await client.destroy();
      if (error instanceof Error && /disallowed intents|4014/i.test(error.message)) {
        throw new Error("Discord rejected the configured intents. Check Message Content for forums and Server Members for the join log.");
      }
      throw error;
    } finally {
      if (readyListener) client.off(Events.ClientReady, readyListener);
      clearTimeout(timer);
    }
  }

  const messageUrl = (channel: string, id: string) =>
    `https://discord.com/channels/${config.guildId}/${channel}/${id}`;

  async function recover(input: PostInput) {
    let before: string | undefined;
    // Search only this question's room. Lack of evidence is never permission to resend.
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({ limit: "100" });
      if (before) query.set("before", before);
      const messages = await client.rest.get(Routes.channelMessages(input.channelId), { query }) as APIMessage[];
      const matches = messages.filter(m => isReceipt(m, config.botId, input.requestId));
      if (matches.length > 1) throw new HttpError(409, "Multiple Discord receipts; operator review required");
      const match = matches[0];
      if (match) return messageUrl(input.channelId, match.id);
      const last = messages.at(-1);
      if (!last || messages.length < 100 || BigInt(last.id) <= BigInt(input.requestId)) break;
      before = last.id;
    }
    throw new HttpError(409, "Publication unconfirmed; operator review required");
  }

  async function post(input: PostInput): Promise<string> {
    const preflightError = (status: number, message: string) =>
      input.reconcileOnly ? new HttpError(status, message) : new PostNotSentError(status, message);
    if (!ready()) throw preflightError(503, "Discord gateway not ready");
    // Force a fresh channel lookup so moves and permission changes take effect.
    const room = await client.channels.fetch(input.channelId, { force: true }).catch(() => {
      throw preflightError(503, "Discord channel could not be verified");
    });
    if (!room || room.isDMBased() || !allowsRoom(config, room)) {
      throw preflightError(403, "Question destination is outside the configured scope");
    }
    if (input.reconcileOnly) return recover(input);
    if (!room.isTextBased() || !room.isSendable() || (room.isThread() && (room.archived || room.locked))) {
      throw new PostNotSentError(409, "Question destination is no longer writable");
    }
    const me = room.guild.members.me;
    const permissions = me && room.permissionsFor(me);
    if (!permissions?.has([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.EmbedLinks,
      room.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
    ])) throw new PostNotSentError(403, "Arlo lacks Discord reply or receipt permissions");
    let posted: APIMessage;
    try {
      posted = await client.rest.post(Routes.channelMessages(room.id), {
        body: replyBody(input, config.ownerId),
      }) as APIMessage;
    } catch (error) {
      if (error instanceof DiscordAPIError && [400, 401, 403, 404, 429].includes(error.status)) {
        throw new PostNotSentError(error.status === 429 ? 503 : 409, "Discord rejected the reply");
      }
      throw new HttpError(503, "Discord publication could not be confirmed");
    }
    if (posted.channel_id !== room.id || !isReceipt(posted, config.botId, input.requestId)) {
      throw new HttpError(503, "Discord reply receipt could not be verified");
    }
    return messageUrl(room.id, posted.id);
  }
  return { client, start, ready, post, async stop() {
    verified = false;
    await Promise.all([stopWelcome(), stopMemberRole(), stopServerLog(), stopMessageLog(), stopVoiceLog(), stopMemberActivityLog(), reactions.stop()]);
    await client.destroy();
  } };
}
