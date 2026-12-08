import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Events, type Client, type MessageCreateOptions } from "discord.js";
import { bindVoiceLog } from "../src/integrations/discord/voice-log";

const config = { guildId: "guild", botId: "bot", serverLogChannelId: "logs" };
const state = (channelId: string | null, guildId = config.guildId) => ({ guild: { id: guildId }, id: "member", channelId });

test("records a member's voice join, move and leave in order without reporting unrelated state changes", async () => {
  const client = Object.assign(new EventEmitter(), { user: { id: config.botId } });
  const messages: MessageCreateOptions[] = [];
  const stop = bindVoiceLog(client as unknown as Client, config, async message => {
    await Promise.resolve();
    messages.push(message);
    return true;
  });
  const voice = (from: string | null, to: string | null) => client.emit(Events.VoiceStateUpdate, state(from), state(to));
  voice(null, "chilling");
  voice("chilling", "game");
  client.emit(Events.VoiceStateUpdate, state("game"), { ...state("game"), selfMute: true });
  voice("game", null);
  client.emit(Events.VoiceStateUpdate, state(null, "foreign"), state("room", "foreign"));
  await stop();
  voice(null, "later");
  expect(messages.map(message => message.embeds?.[0])).toEqual([
    expect.objectContaining({ title: "음성 채널 입장", fields: [
      {name: "멤버", value: "<@member>", inline: true}, {name: "입장 채널", value: "<#chilling>", inline: true},
    ]}),
    expect.objectContaining({ title: "음성 채널 이동", fields: [
      {name: "멤버", value: "<@member>", inline: true}, {name: "이전 채널", value: "<#chilling>", inline: true},
      {name: "입장 채널", value: "<#game>", inline: true},
    ]}),
    expect.objectContaining({ title: "음성 채널 퇴장", fields: [
      {name: "멤버", value: "<@member>", inline: true}, {name: "이전 채널", value: "<#game>", inline: true},
    ]}),
  ]);
});
