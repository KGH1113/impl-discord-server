import { Events, type Client, type VoiceState } from "discord.js";
import type { DiscordConfig } from "./client";
import type { AdminLogWriter } from "./server-log";

type VoiceLogConfig = Pick<DiscordConfig, "guildId" | "botId" | "serverLogChannelId">;

export function bindVoiceLog(client: Client, config: VoiceLogConfig, write: AdminLogWriter) {
  if (!config.serverLogChannelId) return async () => {};
  const pending = new Map<string, Promise<void>>();

  function onVoiceState(before: VoiceState, after: VoiceState) {
    if (client.user?.id !== config.botId || after.guild.id !== config.guildId ||
        before.guild.id !== after.guild.id || before.id !== after.id || before.channelId === after.channelId) return;
    const from = before.channelId;
    const to = after.channelId;
    const title = from && to ? "음성 채널 이동" : to ? "음성 채널 입장" : "음성 채널 퇴장";
    const fields = [{ name: "멤버", value: `<@${after.id}>`, inline: true }];
    if (from) fields.push({ name: "이전 채널", value: `<#${from}>`, inline: true });
    if (to) fields.push({ name: "입장 채널", value: `<#${to}>`, inline: true });
    const embed = { title, fields, timestamp: new Date().toISOString() };
    // Preserve a member's event order even when the first delivery is still waiting on Discord.
    const task = (pending.get(after.id) ?? Promise.resolve())
      .then(async () => { await write({ embeds: [embed] }); })
      .catch(error => console.error("Discord voice log unavailable:", error instanceof Error ? error.name : "unknown error"));
    pending.set(after.id, task);
    void task.finally(() => { if (pending.get(after.id) === task) pending.delete(after.id); });
  }
  client.on(Events.VoiceStateUpdate, onVoiceState);
  return async () => {
    client.off(Events.VoiceStateUpdate, onVoiceState);
    await Promise.all(pending.values());
  };
}
