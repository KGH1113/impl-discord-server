import { AuditLogEvent as Action, ChannelType, Events, OverwriteType, type Client, type Guild, type GuildAuditLogsEntry, type MessageCreateOptions } from "discord.js";
import { adminOnlyChannel } from "./admin-channel";
import type { DiscordConfig } from "./client";

const titles: Partial<Record<Action, string>> = {
  [Action.GuildUpdate]: "서버 설정 변경",
  [Action.ChannelCreate]: "채널 생성", [Action.ChannelUpdate]: "채널 수정", [Action.ChannelDelete]: "채널 삭제",
  [Action.ChannelPositionUpdate]: "채널 순서 변경",
  [Action.ChannelOverwriteCreate]: "채널 권한 추가", [Action.ChannelOverwriteUpdate]: "채널 권한 수정",
  [Action.ChannelOverwriteDelete]: "채널 권한 제거",
  [Action.RoleCreate]: "역할 생성", [Action.RoleUpdate]: "역할 수정", [Action.RoleDelete]: "역할 삭제",
  [Action.RolePositionUpdate]: "역할 순서 변경", [Action.MemberRoleUpdate]: "멤버 역할 변경",
  [Action.MemberKick]: "멤버 추방", [Action.MemberPrune]: "비활성 멤버 정리",
  [Action.MemberBanAdd]: "멤버 차단", [Action.MemberBanRemove]: "멤버 차단 해제",
  [Action.MemberUpdate]: "멤버 설정 변경", [Action.MemberMove]: "음성 채널 멤버 이동",
  [Action.MemberDisconnect]: "음성 연결 해제", [Action.BotAdd]: "봇 추가",
  [Action.MessageDelete]: "메시지 삭제", [Action.MessageBulkDelete]: "메시지 일괄 삭제",
  [Action.WebhookCreate]: "웹훅 생성", [Action.WebhookUpdate]: "웹훅 수정", [Action.WebhookDelete]: "웹훅 삭제",
  [Action.AutoModerationRuleCreate]: "AutoMod 규칙 생성", [Action.AutoModerationRuleUpdate]: "AutoMod 규칙 수정",
  [Action.AutoModerationRuleDelete]: "AutoMod 규칙 삭제", [Action.AutoModerationBlockMessage]: "AutoMod 메시지 차단",
  [Action.AutoModerationFlagToChannel]: "AutoMod 경고", [Action.AutoModerationUserCommunicationDisabled]: "AutoMod 타임아웃",
  [Action.AutoModerationQuarantineUser]: "AutoMod 멤버 격리",
  [Action.OnboardingUpdate]: "온보딩 설정 변경", [Action.OnboardingPromptCreate]: "온보딩 질문 생성",
  [Action.OnboardingPromptUpdate]: "온보딩 질문 수정", [Action.OnboardingPromptDelete]: "온보딩 질문 삭제",
};

function actionTitle(entry: GuildAuditLogsEntry, guild: Guild) {
  if (entry.action === Action.ChannelUpdate && entry.targetId && entry.changes.length === 1 &&
      guild.channels.cache.get(entry.targetId)?.type === ChannelType.GuildVoice) {
    const change = entry.changes[0]!;
    if (change.key === "name" && typeof change.old === "string" && typeof change.new === "string") {
      // Counter bots periodically rename voice channels, e.g. "Members: 3" → "Members: 4".
      const prefix = change.old.match(/^(.+?[:：]\s*)\d+$/u)?.[1];
      if (prefix && change.new.match(/^(.+?[:：]\s*)\d+$/u)?.[1] === prefix) return;
    }
  }
  if (entry.action === Action.MemberUpdate && entry.changes.some(change => change.key === "communication_disabled_until")) {
    return "멤버 타임아웃 변경";
  }
  return titles[entry.action] ?? Action[entry.action]?.replace(/([a-z])([A-Z])/g, "$1 $2");
}

type ServerLogConfig = Pick<DiscordConfig, "guildId" | "ownerId" | "botId" | "serverLogChannelId">;

export type AdminLogWriter = (payload: MessageCreateOptions) => Promise<boolean>;

export function createAdminLogWriter(client: Client, config: ServerLogConfig): AdminLogWriter {
  const channelId = config.serverLogChannelId;
  if (!channelId) return async () => false;
  async function destination() {
    const channel = await client.channels.fetch(channelId!, { force: true });
    if (channel?.type !== ChannelType.GuildText || channel.guildId !== config.guildId) return;
    // For a channel with only an @everyone deny and a direct owner/bot allow, no
    // other role can override the deny. Refresh role grants if the channel uses any.
    if (channel.permissionOverwrites.cache.some(rule => rule.id !== channel.guildId &&
        rule.type === OverwriteType.Role && rule.allow.has("ViewChannel"))) {
      await channel.guild.roles.fetch();
    }
    if (adminOnlyChannel(channel, config.guildId, config.ownerId, config.botId, channelId)) return channel;
  }
  // Share a single fresh permissions lookup for simultaneous sends. Never reuse a
  // completed lookup for later events, including after a role or channel change.
  let checking: ReturnType<typeof destination> | undefined;
  return async payload => {
    if (client.user?.id !== config.botId) return false;
    checking ??= destination().finally(() => { checking = undefined; });
    const channel = await checking;
    if (!channel) {
      console.warn("Discord server log skipped: destination or audience changed");
      return false;
    }
    await channel.send({ ...payload, allowedMentions: { parse: [], repliedUser: false } });
    return true;
  };
}

export function bindServerLog(client: Client, config: ServerLogConfig, write = createAdminLogWriter(client, config)) {
  if (!config.serverLogChannelId) return async () => {};
  const seen = new Set<string>();
  const pending = new Set<Promise<void>>();

  async function publish(entry: GuildAuditLogsEntry, title: string) {
    const fields = [];
    if (entry.executorId && /^\d{17,20}$/.test(entry.executorId)) fields.push({ name: "실행자", value: `<@${entry.executorId}>`, inline: true });
    if (entry.targetId && /^\d{17,20}$/.test(entry.targetId)) fields.push({ name: "대상 ID", value: entry.targetId, inline: true });
    await write({
      nonce: `a${entry.id}`, enforceNonce: true,
      embeds: [{ title, fields, timestamp: entry.createdAt.toISOString(), footer: { text: `감사 로그 ${entry.id}` } }],
    });
  }
  const onEntry = (entry: GuildAuditLogsEntry, guild: Guild) => {
    if (guild.id !== config.guildId || client.user?.id !== config.botId || seen.has(entry.id)) return;
    const title = actionTitle(entry, guild);
    if (!title) return;
    seen.add(entry.id);
    if (seen.size > 2048) seen.delete(seen.values().next().value!);
    const task = publish(entry, title).catch(error => {
      seen.delete(entry.id);
      console.error("Discord server log unavailable:", error instanceof Error ? error.name : "unknown error");
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };
  client.on(Events.GuildAuditLogEntryCreate, onEntry);
  return async () => {
    client.off(Events.GuildAuditLogEntryCreate, onEntry);
    await Promise.all(pending);
  };
}
