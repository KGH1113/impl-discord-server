import { Events, GatewayDispatchEvents as Event, escapeMarkdown, type Client, type GatewayDispatchPayload } from "discord.js";
import type { DiscordConfig } from "./client";
import type { AdminLogWriter } from "./server-log";

export function bindMemberActivityLog(client: Client, config: DiscordConfig, write: AdminLogWriter) {
  if (!config.serverLogChannelId) return async () => {};
  let pending = Promise.resolve();
  function record(packet: GatewayDispatchPayload) {
    if (client.user?.id !== config.botId) return;
    let title: string;
    const fields: { name: string; value: string; inline: boolean }[] = [];
    switch (packet.t) {
      case Event.GuildMemberAdd:
      case Event.GuildMemberRemove:
        if (packet.d.guild_id !== config.guildId) return;
        title = packet.t === Event.GuildMemberAdd ? "서버 입장" : "서버 퇴장";
        fields.push({ name: "멤버", value: `<@${packet.d.user.id}>`, inline: true });
        break;
      case Event.MessageReactionAdd:
      case Event.MessageReactionRemove:
      case Event.MessageReactionRemoveAll:
      case Event.MessageReactionRemoveEmoji: {
        const d = packet.d;
        if (d.guild_id !== config.guildId || d.channel_id === config.serverLogChannelId) return;
        title = packet.t === Event.MessageReactionAdd ? "반응 추가" :
          packet.t === Event.MessageReactionRemoveAll ? "반응 전체 제거" : "반응 제거";
        fields.push({ name: "채널", value: `<#${d.channel_id}>`, inline: true },
          { name: "메시지 ID", value: d.message_id, inline: true });
        if ("user_id" in d) fields.push({ name: "멤버", value: `<@${d.user_id}>`, inline: true });
        if ("emoji" in d) fields.push({ name: "이모지", value: escapeMarkdown(d.emoji.name || d.emoji.id || "—"), inline: true });
        break;
      }
      default: return;
    }
    const embed = { title, fields, timestamp: new Date().toISOString() };
    pending = pending.then(async () => { await write({ embeds: [embed] }); })
      .catch(error => console.error("Discord member activity log unavailable:", error instanceof Error ? error.name : "unknown error"));
  }
  client.on(Events.Raw, record);
  return async () => {
    client.off(Events.Raw, record);
    await pending;
  };
}
