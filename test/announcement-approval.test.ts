import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  ChannelType, Collection, Events, type APIEmbed, type ActionRowBuilder, type ButtonBuilder, type Client,
} from "discord.js";
import { createAnnouncementApproval } from "../src/integrations/discord/announcement-approval";
import type { Draft } from "../src/modules/announcements/announcement-drafts.service";
import { HttpError } from "../src/modules/support/queue.service";

type Preview = {
  content: string; embeds: APIEmbed[]; components: ActionRowBuilder<ButtonBuilder>[];
  nonce: string; enforceNonce: boolean; allowedMentions: { parse: string[]; repliedUser: boolean };
};
function fixture() {
  const config = { guildId: "guild", botId: "bot", ownerId: "owner", announcementChannelId: "public", pingRoleIds: ["product", "second"] };
  const role = { id: "product", name: "TUFReplay", managed: false, guild: { id: config.guildId } };
  const roles = new Collection([[role.id, role]]);
  const guild = { id: config.guildId, ownerId: config.ownerId, roles: { fetch: async (id?: string) => id ? roles.get(id) : roles } };
  const room = { id: "public", type: ChannelType.GuildAnnouncement, guildId: guild.id, name: "announcements" };
  const receipt = (embeds: APIEmbed[]) => ({
    id: "original", channelId: "private", author: { id: "bot" }, webhookId: null, embeds,
  });
  const history = new Collection<string, ReturnType<typeof receipt>>();
  const dm = {
    id: "private", recipientId: "owner", recipientIds: ["owner"], type: ChannelType.DM,
    messages: { fetch: mock(async (_options: {limit: number; after: string; cache: boolean}) => history) },
    send: mock(async (body: Preview) => {
      const message = receipt(body.embeds);
      history.set(message.id, message);
      return message;
    }),
  };
  const client = Object.assign(new EventEmitter(), {
    isReady: () => true, user: { id: "bot" }, channels: { fetch: async () => room },
    guilds: { fetch: async () => guild }, users: { createDM: mock(async () => dm) },
  });
  const approval = createAnnouncementApproval(client as unknown as Client, config);
  const draft: Draft = {
    request_id: "draft_123", text: "**설치 안내**\n버전을 업데이트해 주세요.", role_id: "product", product: "TUFReplay",
    status: "pending", preview_status: "sending", preview_nonce: "D123", preview_attempts: 1,
    message_url: null, created_at: Date.now(), expires_at: Date.now() + 86_400_000,
  };
  const url = "https://discord.com/channels/111/222/333";
  const store = {
    get: mock((_id: string): Draft => draft),
    approve: mock(async (_id: string, _actor: string): Promise<Draft> => ({ ...draft, status: "published", message_url: url })),
    reject: mock((_id: string, _actor: string): Draft => ({ ...draft, status: "rejected" })),
  };
  function click(action = "publish") {
    return {
      isButton: () => true, inGuild: () => false, user: { id: "owner" }, applicationId: "bot",
      channelId: "private", message: history.get("original")!, customId: `arlo:announcement:${action}:draft_123`,
      deferUpdate: mock(async () => {}), editReply: mock(async (_body: { content: string; components: unknown[] }) => {}),
      followUp: mock(async (_body: { content: string }) => {}),
    };
  }
  async function dispatch(...events: ReturnType<typeof click>[]) {
    const stop = approval.bind(store);
    for (const event of events) client.emit(Events.InteractionCreate, event);
    await stop();
  }
  return { config, guild, roles, room, dm, client, draft, history, role, approval, store, click, dispatch, url };
}

test("owner DM previews only the immutable text and readable destination, with official actionable buttons", async () => {
  const f = fixture();
  await f.approval.notify(f.draft);
  expect(f.dm.messages.fetch).not.toHaveBeenCalled();
  const body = f.dm.send.mock.calls[0][0];
  expect(body.embeds[0]).toMatchObject({
    description: f.draft.text,
    fields: [{ name: "게시 채널", value: "#announcements" }, { name: "알림을 받을 역할", value: "TUFReplay" }, { name: "승인 기한" }],
  });
  expect(body.components[0].toJSON().components).toMatchObject([
    { custom_id: "arlo:announcement:publish:draft_123", label: "게시 승인" },
    { custom_id: "arlo:announcement:cancel:draft_123", label: "초안 취소" },
  ]);
  expect(body.allowedMentions).toEqual({ parse: [], repliedUser: false });
  expect(JSON.stringify(body)).not.toContain("<@");
  expect(body).toMatchObject({ enforceNonce: true, nonce: f.draft.preview_nonce });
});

test("role resolution checks the live allowlist, exact normalized names, conflicts, and owner identity", async () => {
  const f = fixture();
  f.roles.set("other", { ...f.role, id: "other" });
  expect(await f.approval.resolveProduct(" tufreplay ")).toBe("product");
  expect(await f.approval.resolveProduct("TUF")).toBeUndefined();
  f.roles.set("second", { ...f.role, id: "second" });
  await expect(f.approval.resolveProduct("TUFReplay")).rejects.toMatchObject({ status: 409 });
  f.role.managed = true;
  expect(await f.approval.resolveProduct("TUFReplay")).toBe("second");
  f.guild.ownerId = "other";
  await expect(f.approval.notify(f.draft)).rejects.toMatchObject({ status: 403 });
  expect(f.client.users.createDM).not.toHaveBeenCalled();
});

test("preview delivery recovers its own receipt and bounds retries after lost Discord responses", async () => {
  const f = fixture();
  await f.approval.notify(f.draft);
  const retry = { ...f.draft, preview_attempts: 2 };
  await f.approval.notify(retry);
  expect(f.dm.send).toHaveBeenCalledTimes(1);
  expect(f.dm.messages.fetch.mock.calls[0][0]).toMatchObject({ limit: 100, cache: false, after: expect.any(String) });
  const copy = { ...f.history.get("original")!, author: { id: "other" } };
  f.history.clear();
  for (let n = 0; n < 100; n++) f.history.set(String(n), copy);
  await expect(f.approval.notify(retry)).rejects.toMatchObject({ status: 409 });
  expect(f.dm.send).toHaveBeenCalledTimes(1);
  f.history.clear();
  await f.approval.notify(retry);
  expect(f.dm.send.mock.calls[1][0].nonce).toBe(f.draft.preview_nonce);
});

test("authenticated publish or cancel uses the stored draft and the Discord user, then removes the buttons", async () => {
  for (const action of ["publish", "cancel"]) {
    const f = fixture();
    await f.approval.notify(f.draft);
    const click = f.click(action);
    await f.dispatch(click);
    expect(click.deferUpdate).toHaveBeenCalledTimes(1);
    expect(action === "publish" ? f.store.approve : f.store.reject).toHaveBeenCalledWith("draft_123", "owner");
    expect(click.editReply.mock.calls[0][0].components).toEqual([]);
    expect(click.editReply.mock.calls[0][0].content).toContain(action === "publish" ? f.url : "취소");
  }
});

test("unrelated DMs, copied messages, other actors, guild interactions, and old scope buttons cannot approve", async () => {
  const f = fixture();
  await f.approval.notify(f.draft);
  const wrongRoom = { ...f.click(), channelId: "group", message: { ...f.click().message, channelId: "group" } };
  await f.dispatch(
    { ...f.click(), user: { id: "not-owner" } }, { ...f.click(), inGuild: () => true }, wrongRoom,
    { ...f.click(), isButton: () => false }, { ...f.click(), applicationId: "other" },
    { ...f.click(), customId: "other:publish:draft_123" }, { ...f.click(), customId: "arlo:announcement:publish:draft_12X" },
    { ...f.click(), message: { ...f.click().message, author: { id: "other" } } },
  );
  expect(f.store.get).not.toHaveBeenCalled();
  f.draft.preview_nonce = "a-different-scope";
  const stale = f.click();
  await f.dispatch(stale);
  expect(stale.editReply.mock.calls[0][0].content).toContain("다른 미리보기");
  expect(f.store.approve).not.toHaveBeenCalled();
  expect(f.store.reject).not.toHaveBeenCalled();
});

test("stale terminal decisions and expiry remove controls, while unconfirmed delivery keeps a retry available", async () => {
  const f = fixture();
  await f.approval.notify(f.draft);
  f.draft.status = "expired";
  const expired = f.click();
  await f.dispatch(expired);
  expect(expired.editReply.mock.calls[0][0]).toMatchObject({ components: [], content: expect.stringContaining("기한") });
  expect(f.store.approve).not.toHaveBeenCalled();
  f.draft.status = "approved";
  f.store.approve.mockRejectedValue(new Error("network timeout"));
  const retry = f.click();
  await f.dispatch(retry);
  expect(retry.editReply).not.toHaveBeenCalled();
  expect(retry.followUp.mock.calls[0][0].content).toContain("다시");
  f.store.get.mockImplementation(() => { throw new HttpError(404, "missing"); });
  const missing = f.click();
  await f.dispatch(missing);
  expect(missing.editReply.mock.calls[0][0].components).toEqual([]);
});
