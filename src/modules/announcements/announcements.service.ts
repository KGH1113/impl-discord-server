import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ChannelType, DiscordAPIError, PermissionFlagsBits, Routes, type APIMessage, type Client } from "discord.js";
import type { Config } from "../../config/env";
import { HttpError } from "../support/queue.service";

export interface AnnouncementInput {
  request_id: string;
  text: string;
  role_id?: string | undefined;
}

export function createAnnouncements(config: Config, client: Client) {
  const db = new Database(config.databasePath, { create: true, strict: true });
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS announcements (
      request_id TEXT PRIMARY KEY,
      payload_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('attempted', 'rejected', 'published')),
      message_url TEXT
    ) STRICT
  `);
  const { guildId, botId, announcementChannelId, ownerId, pingRoleIds } = config.discord;

  async function publish(input: AnnouncementInput): Promise<{ message_url: string }> {
    if (!config.ownerToken || !announcementChannelId) throw new HttpError(503, "Announcements are not configured");
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(input.request_id)) throw new HttpError(400, "Invalid announcement request ID");
    if (Object.keys(input).some(k => !["request_id", "text", "role_id"].includes(k))) {
      throw new HttpError(400, "Unexpected announcement field");
    }
    if (input.role_id !== undefined && (!pingRoleIds.includes(input.role_id) || input.role_id === guildId)) {
      throw new HttpError(403, "Announcement role is outside the configured scope");
    }
    if (!input.text.trim() || /@everyone|@here|<@(?:[!&])?\d+>/i.test(input.text)) {
      throw new HttpError(400, "Provide announcement text without mentions; use role_id for the optional ping");
    }
    const content = input.role_id ? `<@&${input.role_id}> ${input.text}` : input.text;
    if (content.length > 2000) throw new HttpError(400, "Announcement including its role mention exceeds 2000 characters");
    const hash = createHash("sha256").update(JSON.stringify([guildId, announcementChannelId, botId, input.request_id, content])).digest("hex");
    const marker = `Arlo · Announcement ${hash.slice(0, 24)}`;
    const getRow = db.query<{ payload_hash: string; state: string; message_url: string | null }, [string]>(
      "SELECT payload_hash, state, message_url FROM announcements WHERE request_id = ?",
    );
    const prior = getRow.get(input.request_id);
    if (prior && prior.payload_hash !== hash) throw new HttpError(409, "Announcement ID was already used for different content");
    if (prior?.message_url) return { message_url: prior.message_url };
    if (!client.isReady() || client.user.id !== botId) throw new HttpError(503, "Discord identity unavailable");
    const channel = await client.channels.fetch(announcementChannelId, { force: true });
    if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) ||
        channel.guild.id !== guildId || channel.id !== announcementChannelId ||
        channel.guild.ownerId !== ownerId) {
      throw new HttpError(403, "Discord announcement destination or server owner differs from configuration");
    }
    const me = channel.guild.members.me;
    const permissions = me && channel.permissionsFor(me);
    if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
      throw new HttpError(403, "Missing Discord announcement permissions");
    }
    if (input.role_id) {
      const role = await channel.guild.roles.fetch(input.role_id, { force: true });
      if (!role || role.managed || role.guild.id !== guildId ||
          (!role.mentionable && !permissions.has(PermissionFlagsBits.MentionEveryone))) {
        throw new HttpError(403, "Discord role cannot be mentioned");
      }
    }
    const maySend = db.transaction(() => {
      const saved = getRow.get(input.request_id);
      if (saved && saved.payload_hash !== hash) throw new HttpError(409, "Announcement ID conflict");
      if (saved?.state === "attempted" || saved?.state === "published") return false;
      db.query(`
        INSERT INTO announcements (request_id, payload_hash, state) VALUES (?, ?, 'attempted')
        ON CONFLICT(request_id) DO UPDATE SET state = 'attempted'
      `).run(input.request_id, hash);
      return true;
    }).immediate();
    const isReceipt = (message: APIMessage) => message.channel_id === channel.id && message.author.id === botId &&
      !message.webhook_id && message.embeds.some(embed => embed.footer?.text === marker);
    const route = Routes.channelMessages(channel.id);
    let receipt: APIMessage | undefined;
    if (maySend) {
      try {
        const posted = await client.rest.post(route, { body: {
          content, embeds: [{ footer: { text: marker } }],
          allowed_mentions: { parse: [], roles: input.role_id ? [input.role_id] : [], replied_user: false },
          nonce: `A${hash.slice(0, 24)}`, enforce_nonce: true,
        } }) as APIMessage;
        if (isReceipt(posted)) receipt = posted;
      } catch (error) {
        if (error instanceof DiscordAPIError && [400, 401, 403, 404, 429].includes(error.status)) {
          db.query("UPDATE announcements SET state = 'rejected' WHERE request_id = ? AND state = 'attempted'").run(input.request_id);
          throw new HttpError(error.status === 429 ? 503 : 409, "Discord rejected the announcement");
        }
        throw new HttpError(503, "Discord publication outcome unknown. Retry the identical announcement.");
      }
    } else {
      const concurrent = getRow.get(input.request_id);
      if (concurrent?.message_url) return { message_url: concurrent.message_url };
      let before: string | undefined;
      for (let page = 0; page < 10; page++) {
        const query = new URLSearchParams({ limit: "100" });
        if (before) query.set("before", before);
        const messages = await client.rest.get(route, { query }) as APIMessage[];
        receipt = messages.find(isReceipt);
        if (receipt || messages.length < 100) break;
        before = messages.at(-1)?.id;
      }
    }
    if (!receipt) throw new HttpError(409, "No confirmed Discord announcement receipt. Reconcile before retrying.");
    const message_url = `https://discord.com/channels/${guildId}/${channel.id}/${receipt.id}`;
    db.query("UPDATE announcements SET state = 'published', message_url = ? WHERE request_id = ? AND payload_hash = ?")
      .run(message_url, input.request_id, hash);
    return { message_url };
  }
  return { publish, close: () => db.close() };
}
