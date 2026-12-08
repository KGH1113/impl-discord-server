import {
  ChannelType, Client, DiscordAPIError, Events, GatewayIntentBits, MessageType,
  PermissionFlagsBits, Routes, type APIMessage, type Message, type GuildBasedChannel,
} from "discord.js";
import { HttpError, PostNotSentError, type PostInput, type Queue } from "../../modules/support/queue.service";
import { createReactionSync, updateStatusReaction } from "./status-reactions";

export interface DiscordConfig {
  token: string;
  guildId: string;
  botId: string;
  ownerId: string;
  channelIds: readonly string[];
  helpForumId?: string | undefined;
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
        (room.parentId === config.helpForumId || room.parentId === config.qnaForumId ||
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

export function questionText(config: DiscordConfig, input: Question): string | undefined {
  if (!allowsRoom(config, input.room)) return;
  const starter = input.room.type === ChannelType.PublicThread &&
    input.room.parentId === config.helpForumId && input.messageId === input.room.id;
  const mention = new RegExp(`<@!?${config.botId}>`, "g");
  if (!starter && !input.content.match(mention)) return;
  const body = input.content.replace(mention, "").trim();
  const title = starter ? input.threadName?.trim() : undefined;
  // Attachment URLs can contain temporary access credentials. Relay text only.
  return [title, body, input.hasAttachment ? "[Discord attachment omitted]" : undefined]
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

function describeError(error: unknown): string {
  if (error instanceof DiscordAPIError) return `Discord HTTP ${error.status} (code ${error.code})`;
  return error instanceof Error ? error.name : "unknown error";
}

export function createDiscord(config: DiscordConfig, queue: Pick<Queue, "enqueue" | "nextReactions" | "markReaction" | "deferReaction">) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages,
      ...(config.helpForumId ? [GatewayIntentBits.MessageContent] : []),
    ],
    allowedMentions: { parse: [], repliedUser: false },
    // Discord responses can be lost after accepting a message. Our queue owns retries.
    rest: { retries: 0, timeout: 15_000 },
  });
  let verified = false;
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
    const question = questionText(config, {
      messageId: message.id, content: message.content, room: channel,
      ...(channel.isThread() ? { threadName: channel.name } : {}),
      hasAttachment: message.attachments.size > 0,
    });
    if (!question) {
      if (allowsRoom(config, channel) && new RegExp(`^\\s*<@!?${config.botId}>\\s*$`).test(message.content)) {
        await notice(message, "Arlo를 멘션할 때 질문을 함께 적어 주세요. / Mention Arlo with your question so I can help.");
      }
      return;
    }
    const status = queue.enqueue({
      id: message.id, channelId: channel.id, authorId: message.author.id, question,
    });
    if (status === "queued") void reactions.kick();
    if (status !== "limited") return;
    await notice(message, "지금은 질문을 더 접수할 수 없어요. 잠시 후 다시 시도해 주세요. / Please try again shortly.");
  }
  client.on(Events.MessageCreate, message => {
    void accept(message).catch(error => console.error("Discord intake failed:", describeError(error)));
  });
  client.on(Events.ThreadCreate, (thread, newlyCreated) => {
    if (!newlyCreated || !verified || thread.guildId !== config.guildId ||
      thread.parentId !== config.helpForumId) return;
    // A forum post can arrive via THREAD_CREATE before its MESSAGE_CREATE event.
    // The message ID is the primary key, so receiving both still queues one question.
    void thread.fetchStarterMessage().then(message => message && accept(message))
      .catch(error => console.error("Discord forum starter fetch failed:", describeError(error)));
  });
  client.on(Events.Error, error => console.error("Discord client error:", describeError(error)));
  client.on(Events.ShardError, error => console.error("Discord gateway error:", describeError(error)));
  client.on(Events.ShardDisconnect, event => {
    if (event.code === 4014) console.error("Discord rejected gateway intents (4014). Enable Message Content Intent for automatic forum questions.");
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
        throw new Error("Discord rejected the configured intents. Enable Message Content Intent to receive forum questions.");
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
    await reactions.stop();
    await client.destroy();
  } };
}
