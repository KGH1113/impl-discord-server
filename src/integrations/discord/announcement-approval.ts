import { createHash } from "node:crypto";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, Events, SnowflakeUtil, escapeMarkdown,
  type ButtonInteraction, type Client, type Interaction, type Message, type Role,
} from "discord.js";
import type { Config } from "../../config/env";
import type { createAnnouncementDrafts, Draft } from "../../modules/announcements/announcement-drafts.service";
import { HttpError } from "../../modules/support/queue.service";

type DraftStore = Pick<ReturnType<typeof createAnnouncementDrafts>, "get" | "approve" | "reject">;
type ApprovalConfig = Pick<Config["discord"], "guildId" | "botId" | "ownerId" | "announcementChannelId" | "pingRoleIds">;
const namespace = "arlo:announcement:";
const buttonId = /^arlo:announcement:(publish|cancel):([a-zA-Z0-9_-]{8,64})$/;
const mentions = { parse: [] as never[], repliedUser: false };

function marker(draft: Draft) {
  // Bind an old button to its immutable preview even across scope changes or database restores.
  const fingerprint = createHash("sha256").update(JSON.stringify([
    draft.preview_nonce, draft.created_at, draft.expires_at, draft.text, draft.role_id,
  ])).digest("hex").slice(0, 24);
  return `Arlo · 공지 초안 ${draft.request_id} · ${fingerprint}`;
}
function plainLabel(name: string) { return escapeMarkdown(name.replaceAll("@", "@\u200b")); }

function isBotMessage(message: Message, botId: string, channelId: string) {
  return message.channelId === channelId && message.author.id === botId && !message.webhookId &&
    message.embeds.length === 1;
}
function isPreview(message: Message, botId: string, channelId: string, draft: Draft) {
  return isBotMessage(message, botId, channelId) && message.embeds[0].footer?.text === marker(draft);
}

function controls(id: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${namespace}publish:${id}`).setLabel("게시 승인").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${namespace}cancel:${id}`).setLabel("초안 취소").setStyle(ButtonStyle.Secondary),
  );
}

export function createAnnouncementApproval(client: Client, config: ApprovalConfig) {
  const { guildId, ownerId, botId, announcementChannelId, pingRoleIds } = config;
  async function verifiedGuild() {
    if (!client.isReady() || client.user.id !== botId) throw new HttpError(503, "Discord identity unavailable");
    const guild = await client.guilds.fetch({ guild: guildId, force: true });
    if (guild.id !== guildId || guild.ownerId !== ownerId) throw new HttpError(403, "Discord server owner differs");
    return guild;
  }

  async function ownerDm() {
    const dm = await client.users.createDM(ownerId, { force: true });
    if (dm.type !== ChannelType.DM || dm.recipientId !== ownerId ||
        !dm.recipientIds.every(id => id === ownerId || id === botId)) {
      throw new HttpError(403, "Discord owner DM differs from the expected recipient");
    }
    return dm;
  }

  function allowedRole(role: Role) {
    return !role.managed && role.guild.id === guildId && role.id !== guildId && pingRoleIds.includes(role.id);
  }
  async function resolveProduct(product: string) {
    const normalize = (name: string) => name.normalize("NFC").trim().toLowerCase();
    const guild = await verifiedGuild();
    const roles = await guild.roles.fetch();
    const matches = roles.filter(role => allowedRole(role) && normalize(role.name) === normalize(product));
    if (matches.size > 1) throw new HttpError(409, "Multiple allowed roles have this product name");
    return matches.first()?.id;
  }

  async function notify(draft: Draft) {
    if (!announcementChannelId) throw new HttpError(503, "Announcement channel is not configured");
    const guild = await verifiedGuild();
    const room = await client.channels.fetch(announcementChannelId, { force: true });
    if (!room || (room.type !== ChannelType.GuildText && room.type !== ChannelType.GuildAnnouncement) ||
        room.id !== announcementChannelId || room.guildId !== guildId) {
      throw new HttpError(403, "Announcement destination differs from configured channel");
    }
    const role = draft.role_id ? await guild.roles.fetch(draft.role_id, { force: true }) : null;
    if (draft.role_id && (!role || !allowedRole(role))) throw new HttpError(403, "Announcement role is unavailable");
    const dm = await ownerDm();
    if (draft.status !== "pending" || draft.expires_at <= Date.now()) throw new HttpError(409, "Draft is no longer pending");
    if (draft.preview_attempts > 1) {
      // Only a retry needs recent DM history. Allow a minute of clock skew at creation.
      const after = SnowflakeUtil.generate({ timestamp: draft.created_at - 60_000 }).toString();
      const history = await dm.messages.fetch({ limit: 100, after, cache: false });
      if (history.some(message => isPreview(message, botId, dm.id, draft))) return;
      if (history.size === 100) throw new HttpError(409, "Could not establish owner DM preview history");
    }
    const sent = await dm.send({
      content: "아래 내용으로 공지를 게시할까요?",
      embeds: [{
        title: "공지 미리보기", description: draft.text, color: 0x5865f2,
        fields: [
          { name: "게시 채널", value: `#${plainLabel(room.name)}`, inline: true },
          { name: "알림을 받을 역할", value: role ? plainLabel(role.name) : "없음", inline: true },
          { name: "승인 기한", value: `<t:${Math.floor(draft.expires_at / 1000)}:F>` },
        ],
        footer: { text: marker(draft) },
      }],
      components: [controls(draft.request_id)], allowedMentions: mentions,
      nonce: draft.preview_nonce, enforceNonce: true,
    });
    if (!isPreview(sent, botId, dm.id, draft)) throw new HttpError(503, "Discord preview not confirmed");
  }

  async function finish(interaction: ButtonInteraction, draft: Draft) {
    let content: string;
    switch (draft.status) {
      case "published":
        content = `공지를 게시했어요. ${draft.message_url}`;
        break;
      case "rejected": content = "공지 초안을 취소했어요."; break;
      case "expired": content = "승인 기한이 지났어요. 게시하려면 새 초안을 요청해 주세요."; break;
      default: return false;
    }
    // Keep the original preview visible alongside the decision or Discord receipt.
    await interaction.editReply({ content, components: [], allowedMentions: mentions });
    return true;
  }

  async function handle(event: Interaction, store: DraftStore) {
    if (!event.isButton() || event.inGuild() || event.user.id !== ownerId ||
        event.applicationId !== botId || client.user?.id !== botId) return;
    const parts = buttonId.exec(event.customId);
    if (!parts || !isBotMessage(event.message, botId, event.channelId) ||
        !event.message.embeds[0].footer?.text.startsWith(`Arlo · 공지 초안 ${parts[2]} · `)) return;
    await event.deferUpdate();
    if ((await ownerDm()).id !== event.channelId) return;
    try { await verifiedGuild(); } catch {
      await event.followUp({ content: "서버 소유자를 확인하지 못했어요. 잠시 후 다시 시도해 주세요.", allowedMentions: mentions });
      return;
    }
    const [, action, id] = parts;
    let draft: Draft;
    try { draft = store.get(id); } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      await event.editReply({ content: "이 초안의 기록이 만료됐어요.", components: [], allowedMentions: mentions });
      return;
    }
    if (!isPreview(event.message, botId, event.channelId, draft)) {
      await event.editReply({ content: "현재 초안과 다른 미리보기예요. 최신 미리보기에서 확인해 주세요.", components: [], allowedMentions: mentions });
      return;
    }
    if (await finish(event, draft)) return;
    if (action === "cancel" && draft.status === "approved") {
      await event.followUp({ content: "이미 승인이 접수됐어요. 게시 승인 버튼으로 결과를 확인해 주세요.", allowedMentions: mentions });
      return;
    }
    let result: Draft;
    try {
      result = action === "publish" ? await store.approve(id, event.user.id) : store.reject(id, event.user.id);
    } catch {
      // A competing decision may have committed, including after a network timeout.
      if (await finish(event, store.get(id))) return;
      await event.followUp({ content: "처리 결과를 확인하지 못했어요. 같은 버튼을 눌러 다시 확인해 주세요.", allowedMentions: mentions });
      return;
    }
    await finish(event, result);
  }

  function bind(store: DraftStore) {
    const pending = new Set<Promise<void>>();
    function listen(interaction: Interaction) {
      const task = handle(interaction, store).catch(error => {
        console.error("Discord announcement approval failed:", error instanceof Error ? error.name : "unknown error");
      });
      pending.add(task);
      void task.then(() => pending.delete(task));
    }
    client.on(Events.InteractionCreate, listen);
    return async () => {
      client.off(Events.InteractionCreate, listen);
      await Promise.all([...pending]);
    };
  }
  return { resolveProduct, notify, bind };
}
