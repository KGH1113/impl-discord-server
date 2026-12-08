import { createHash } from "node:crypto";
import {
  Events, GatewayDispatchEvents as Event, type Client, type GatewayDispatchPayload,
  type GatewayMessageCreateDispatchData, type MessageCreateOptions,
} from "discord.js";
import type { DiscordConfig } from "./client";
import type { MessageSnapshot, MessageSnapshots } from "./message-snapshots";
import type { AdminLogWriter } from "./server-log";

type Config = Pick<DiscordConfig, "guildId" | "botId" | "serverLogChannelId">;

function safeText(text: string) {
  return text
    .replace(/https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[^\s<>]+/gi, "[웹훅 주소 생략]")
    .replace(/https?:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/attachments\/[^\s<>]+/gi, "[첨부 링크 생략]")
    .replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{20,}|mfa\.[\w-]{20,}|\b[\w-]{24,40}\.[\w-]{6}\.[\w-]{20,}/g, "[인증 정보 생략]")
    .replace(/(https?:\/\/)[^/\s<>]+@/gi, "$1")
    .replace(/(https?:\/\/[^\s<>?#]+)[?#][^\s<>]+/gi, "$1")
    .replace(/https?:\/\//gi, match => match.replace(":", ":\u200b"))
    .replace(/@/g, "@\u200b");
}

function clipped(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit - 9) + " … (일부 생략)";
}

function body(snapshot: MessageSnapshot | undefined, limit: number) {
  if (!snapshot) return "이벤트 수신 전에 본문을 확인하지 못했어요.";
  const files = snapshot.attachments.length ? "\n첨부 · " + snapshot.attachments.join(", ") : "";
  const literal = ((snapshot.text || "(텍스트 없음)") + files).replace(/[\\`*_~|\[\]]/g, "\\$&");
  return clipped(literal, limit);
}

function contentFrom(data: Partial<GatewayMessageCreateDispatchData>, previous?: MessageSnapshot): MessageSnapshot | undefined {
  let text = typeof data.content === "string" ? safeText(data.content) : previous?.text;
  if (!text && data.embeds?.length) text = `(임베드 ${data.embeds.length}개)`;
  if (!text && data.sticker_items?.length) text = `(스티커 ${data.sticker_items.length}개)`;
  if (!text && data.components?.length) text = "(메시지 구성 요소)";
  if (!text && data.poll) text = "(투표)";
  if (text === undefined && !data.attachments) return;
  return {
    text: text ?? "", authorId: data.author?.id ?? previous?.authorId,
    attachments: data.attachments?.map(file => safeText(file.filename)) ?? previous?.attachments ?? [],
    editedAt: data.edited_timestamp ? Date.parse(data.edited_timestamp) : previous?.editedAt,
  };
}

export function bindMessageLog(client: Client, config: Config, write: AdminLogWriter, snapshots?: MessageSnapshots) {
  if (!config.serverLogChannelId) return async () => {};
  let pending = Promise.resolve();
  const seen = new Set<string>();

  function enqueue(key: string, payload: MessageCreateOptions) {
    const nonce = createHash("sha256").update(key).digest("hex").slice(0, 24);
    if (seen.has(nonce)) return;
    seen.add(nonce);
    if (seen.size > 4096) seen.delete(seen.values().next().value!);
    pending = pending.then(async () => { await write({ ...payload, nonce, enforceNonce: true }); }).catch(error => {
      seen.delete(nonce);
      console.error("Discord message log unavailable:", error instanceof Error ? error.name : "unknown error");
    });
  }

  function remembered(channelId: string, id: string): MessageSnapshot | undefined {
    const saved = snapshots?.get(id);
    if (saved) return saved;
    const channel = client.channels.cache.get(channelId);
    const message = channel?.isTextBased() ? channel.messages.cache.get(id) : undefined;
    if (!message || message.partial) return;
    return {
      text: safeText(message.content) || (message.embeds.length ? `(임베드 ${message.embeds.length}개)` : ""),
      authorId: message.author.id, attachments: message.attachments.map(file => safeText(file.name)),
      editedAt: message.editedTimestamp ?? undefined,
    };
  }

  function activity(packet: GatewayDispatchPayload) {
    if (packet.t !== Event.MessageCreate && packet.t !== Event.MessageUpdate &&
        packet.t !== Event.MessageDelete && packet.t !== Event.MessageDeleteBulk) return;
    const data = packet.d;
    if (data.guild_id !== config.guildId || data.channel_id === config.serverLogChannelId || client.user?.id !== config.botId) return;
    const timestamp = new Date().toISOString();
    if (packet.t === Event.MessageDeleteBulk) {
      let page = "";
      let n = 0;
      const ids = packet.d.ids;
      const bulkKey = ids.join(",");
      const flush = () => {
        enqueue("bulk:" + bulkKey + ":" + n++, { embeds: [{
          title: `메시지 일괄 삭제 · ${ids.length}개`, description: page, timestamp,
          fields: [{ name: "채널", value: `<#${data.channel_id}>` }],
        }] });
        page = "";
      };
      for (const id of ids) {
        const before = remembered(data.channel_id, id);
        const details = `**${id}** · ${before?.authorId ? "<@" + before.authorId + ">" : "작성자 미상"}\n${body(before, 2700)}`;
        if (page.length + details.length > 3900) flush();
        page += (page ? "\n\n" : "") + details;
        snapshots?.delete(id);
      }
      if (page) flush();
      return;
    }

    const id = packet.d.id;
    const before = packet.t === Event.MessageCreate ? undefined : remembered(data.channel_id, id);
    let after: MessageSnapshot | undefined;
    let title: string;
    let description: string;
    let key: string;
    if (packet.t === Event.MessageDelete) {
      snapshots?.delete(id);
      title = "메시지 삭제";
      description = body(before, 3750);
      key = "delete:" + id;
    } else {
      after = contentFrom(packet.d, before);
      if (!after) return;
      snapshots?.set(id, after);
      if (packet.t === Event.MessageCreate) {
        title = "메시지 작성";
        description = body(after, 3750);
        key = "create:" + id;
      } else {
        // Discord also sends updates for generated link previews, pins and flags.
        if (before && before.text === after.text && JSON.stringify(before.attachments) === JSON.stringify(after.attachments) &&
            before.editedAt === after.editedAt) return;
        title = "메시지 수정";
        description = `**수정 전**\n${body(before, 1800)}\n\n**수정 후**\n${body(after, 1800)}`;
        key = "edit:" + id + ":" + JSON.stringify(after);
      }
    }
    const author = after?.authorId ?? before?.authorId;
    enqueue(key, { embeds: [{
      title, description, timestamp, footer: { text: `메시지 ID ${id}` },
      fields: [{ name: "채널", value: `<#${data.channel_id}>`, inline: true },
        { name: "작성자", value: author ? `<@${author}>` : "확인 불가", inline: true }],
      ...(packet.t === Event.MessageDelete ? {} : { url: `https://discord.com/channels/${config.guildId}/${data.channel_id}/${id}` }),
    }] });
  }

  // Raw guild dispatches retain partial update fields and every bulk-delete ID,
  // even if discord.js has evicted the channel or message from its cache.
  const onRaw = (packet: GatewayDispatchPayload) => {
    try { activity(packet); } catch (error) {
      console.error("Discord message log capture failed:", error instanceof Error ? error.name : "unknown error");
    }
  };
  client.on(Events.Raw, onRaw);
  return async () => { client.off(Events.Raw, onRaw); await pending; };
}
