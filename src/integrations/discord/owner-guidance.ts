import { ChannelType, MessageType, PermissionFlagsBits, Routes, type APIMessage, type Message } from "discord.js";
import type { DiscordConfig } from "./client";

// Match requests to remember, not a discussion of memory or a question about
// what Arlo already remembers. A bare "remember this" needs an attributed source.
const koMemory = /(?:기억|메모|(?:지침|규칙|메모)(?:으로|로)\s*저장)\s*(?:해\s*(?:놓아|놓|놔|두|둬)?\s*(?:줘|주세요|세요)?|하자)[.!~\s]*$/u;
const koPointerWords = /^(?:(?:이거|이걸|이건|이것[을도]?|이\s*(?:내용|말|규칙|지침)(?:을|도)?|방금\s*(?:한\s*)?말(?:을)?|내\s*(?:말|메시지)(?:을|를)?|꼭|잘|좀|계속|앞으로)\s*)*$/u;
const koMemoryPrefix = /^(?:기억해(?:줘|둬|놔|주세요)?|메모해(?:줘|둬|놔|주세요)?)\s*[:：]\s*\S/u;
const enMemory = /^(?:(?:please|can you|could you)\s+)?(?:remember|keep in mind|save as (?:a )?(?:rule|preference))\s*[:,]?\s+(.+?)[.!?\s]*$/isu;
const enPointer = /^(?:this|that|it|my (?:last |previous )?message|what I just said)$/iu;
const enBarePointer = /^(?:please\s+)?(?:keep (?:this|that|it) in mind|save this (?:as (?:a )?(?:rule|preference)|for later))[.!\s]*$/iu;

// Two independent signs are needed for an implicit instruction: repeated or
// conditional use, and a directive about how Arlo answers.
const recurring = /앞으로|다음부터|이제부터|항상|언제나|매번|기본적으로|평소에는|평소엔|때\s*(?:에?만|마다|에는|는)|경우에?만|요청(?:할|하면|시에)|\b(?:always|never|whenever|only (?:if|when)|only\b.+\bwhen|by default|from now on|going forward|in future|for future)\b/iu;
const style = /답변|대답|응답|설명|안내|표현|말투|용어|전문|한국어|영어|존댓말|반말|\b(?:answers?|repl(?:y|ies)|respond|explain|explanations?|tone|language|jargon|technical terms?|terminology|Korean|English)\b/iu;
const koDirective = /(?:해|써|알려|말해|적어|줄여|풀어|피해|지\s*마)(?:\s*(?:줘|주세요|요|라|세요|십시오))?[.!~\s]*$|(?:사용|작성|답변|설명|안내)(?:할\s*것|하기)[.!\s]*$/u;
const terminology = /(?:이?라고|으?로)\s*(?:불러|써|적어|표기해)\s*(?:줘|주세요|요|라)[.!~\s]*$/u;
const enDirective = /(?:^|[,.:;!]\s*|\bplease\s+|\b(?:you|arlo)\s+(?:should|must)\s+)(?:(?:only|always|never|please|don't|do not)\s+)*(?:answer|reply|respond|explain|use|avoid|keep|give|include|write|say|ask|mention)\b/iu;
const testOnly = /^(?:\[\s*(?:운영\s*)?(?:테스트|시험|test)\s*\]|(?:운영\s*)?테스트\s*[:：]|(?:just a )?test(?: message)?\s*[:：])|(?:이번(?:에)?만|이번\s*(?:답변|답장)(?:만|에서만)|\b(?:just this once|for this (?:one|answer|reply) only)\b)/iu;

function sentenceIntent(text: string): "source" | "text" | undefined {
  const ko = koMemory.exec(text);
  if (ko) return koPointerWords.test(text.slice(0, ko.index).trim()) ? "source" : "text";
  if (koMemoryPrefix.test(text)) return "text";
  if (enBarePointer.test(text)) return "source";
  const en = enMemory.exec(text);
  if (en && !/^(?:when|whether|how to)\b/i.test(en[1]!)) {
    if (/^to\s/i.test(en[1]!) && !style.test(en[1]!)) return;
    return enPointer.test(en[1]!) ? "source" : "text";
  }
  if (!/[?？]\s*$/u.test(text) && recurring.test(text) &&
      (terminology.test(text) || (style.test(text) && (koDirective.test(text) || enDirective.test(text))))) return "text";
}

export function guidanceIntent(text: string): "source" | "text" | undefined {
  if (!text || testOnly.test(text)) return;
  const sentences = text.split(/\n+|(?<=[.!?。！？])\s+/u);
  let pointer = false;
  for (const sentence of sentences) {
    const intent = sentenceIntent(sentence.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim());
    if (intent === "text") return intent;
    if (intent === "source") pointer = true;
  }
  return pointer ? "source" : undefined;
}

// Quoted lines, forwarded blocks, and code examples aren't directives by their author.
function authorText(content: string) {
  return content.replace(/```[\s\S]*?(?:```|$)/gu, "").replace(/^\s*>>>[\s\S]*$/mu, "")
    .replace(/^\s*>[^\n]*/gmu, "").trim();
}

export async function readSameChannelMessage(message: Message<true>, id: string): Promise<APIMessage | undefined> {
  const result = await message.client.rest.get(Routes.channelMessage(message.channel.id, id))
    .catch(() => undefined) as APIMessage | undefined;
  return result?.id === id && result.channel_id === message.channel.id &&
    (!("guild_id" in result) || result.guild_id === message.guild.id) ? result : undefined;
}

const snowflake = /^\d{17,20}$/;

async function immediatelyBefore(message: Message<true>): Promise<APIMessage | undefined> {
  if (!snowflake.test(message.id)) return;
  const batch = await message.client.rest.get(Routes.channelMessages(message.channel.id), {
    query: new URLSearchParams({ before: message.id, limit: "1" }),
  }).catch(() => undefined) as APIMessage[] | undefined;
  if (!Array.isArray(batch) || batch.length !== 1) return;
  const prior = batch[0]!;
  return prior.channel_id === message.channel.id && (!("guild_id" in prior) || prior.guild_id === message.guild.id) &&
    snowflake.test(prior.id) && BigInt(prior.id) < BigInt(message.id) ? prior : undefined;
}

export async function ownerGuidance(config: DiscordConfig, message: Message<true>, isSupportReceipt: (m: APIMessage) => boolean) {
  const mention = new RegExp(`<@!?${config.botId}>`, "g");
  const room = message.channel;
  const standingRulesRoom = room.type === ChannelType.GuildText && config.channelIds.includes(room.id) ||
    room.type === ChannelType.PublicThread && !!room.parentId && config.helpForumIds.includes(room.parentId);
  const ownText = authorText(message.content);
  const text = ownText.replace(mention, "").trim();
  const intent = guidanceIntent(text);
  if (!intent || text.length > 4000) return;
  if (room.type === ChannelType.PrivateThread || (room.isThread() && !room.parentId)) return;
  const surface = room.isThread() ? room.parent ?? await message.guild.channels.fetch(room.parentId!).catch(() => null) : room;
  if (!surface || surface.guildId !== config.guildId || (room.isThread() && room.parentId !== surface.id) ||
      !("nsfw" in surface) || surface.nsfw ||
      !surface.permissionsFor(message.guild.roles.everyone)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) return;
  const record = { messageId: message.id, channelId: room.id, authorId: config.ownerId };
  const ping = mention.test(ownText);
  const addressed = standingRulesRoom || ping;
  if (intent === "text" && addressed) return { ...record, text };
  const ref = message.reference;
  let source: APIMessage | undefined;
  if (ref) {
    if (message.type !== MessageType.Reply || !ref.messageId || !snowflake.test(ref.messageId) ||
        ref.channelId !== room.id || (ref.guildId && ref.guildId !== config.guildId)) return;
    source = await readSameChannelMessage(message, ref.messageId);
  } else if (message.type === MessageType.Default && ping && intent === "source") {
    source = await immediatelyBefore(message);
  }
  if (intent === "text") return source && isSupportReceipt(source) ? { ...record, text } : undefined;
  if (!addressed) return;
  if (!source || source.author.id !== config.ownerId || source.author.bot || source.webhook_id ||
      source.message_snapshots?.length ||
      (source.type !== MessageType.Default && source.type !== MessageType.Reply)) return;
  const originalText = authorText(source.content).replace(mention, "").trim();
  if (!originalText || originalText.length > 4000 || testOnly.test(originalText)) return;
  return { ...record, sourceMessageId: source.id, text: originalText };
}
