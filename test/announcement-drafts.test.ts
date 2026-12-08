import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/env";
import { createAnnouncementDrafts } from "../src/modules/announcements/announcement-drafts.service";
import type { AnnouncementInput } from "../src/modules/announcements/announcements.service";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "arlo-draft-"));
  cleanup.push(() => rmSync(dir, {recursive: true, force: true}));
  const config = loadConfig({
    DATABASE_PATH: join(dir, "relay.db"), ARLO_RELAY_TOKEN: "a".repeat(32), ARLO_OWNER_TOKEN: "b".repeat(32),
    DISCORD_GUILD_ID: "111111111111111111", DISCORD_BOT_ID: "222222222222222222", DISCORD_OWNER_ID: "333333333333333333",
    DISCORD_TOKEN: "test", DISCORD_ANNOUNCEMENT_CHANNEL_ID: "444444444444444444",
    DISCORD_CHANNEL_IDS: "555555555555555555", DISCORD_PING_ROLE_IDS: "666666666666666666"
  });
  const role = config.discord.pingRoleIds[0]!;
  let time = 1_800_000_000_000;
  const published: AnnouncementInput[] = [];
  const receipt = {message_url: "https://discord.com/channels/1/2/3"};
  const make = (publish: (input: AnnouncementInput) => Promise<typeof receipt> = async input => {
    published.push(input);
    return receipt;
  }) => {
    const drafts = createAnnouncementDrafts(config, publish,
      async name => name === "Element" || name === "IMPL Pings" ? role : undefined, () => time);
    cleanup.push(drafts.close);
    return drafts;
  };
  return {config, role, owner: config.discord.ownerId, make, receipt,
    published, advance: (ms: number) => { time += ms; }};
}
const request = { request_id: "support-100", text: "Element 2.0 is available.", product: "Element" };

test("identical retries retain immutable text, role, nonce and owner-only decisions across restarts", async () => {
  const f = setup(), drafts = f.make();
  const draft = await drafts.create(request);
  expect(draft).toMatchObject({status: "pending", product: "Element", role_id: f.role, preview_status: "unsent"});
  expect(draft.preview_nonce.length).toBeLessThanOrEqual(25);
  const reopened = f.make();
  expect(await reopened.create(request)).toEqual(draft);
  await expect(reopened.create({...request, text: "Changed"})).rejects.toMatchObject({status: 409});
  await expect(reopened.approve(request.request_id, "some-member")).rejects.toMatchObject({status: 403});
  expect(() => reopened.reject(request.request_id, "some-member")).toThrow();
  expect(f.published).toHaveLength(0);
  const published = await reopened.approve(draft.request_id, f.owner);
  expect(published).toMatchObject({status: "published", message_url: f.receipt.message_url});
  expect(await drafts.approve(draft.request_id, f.owner)).toEqual(published);
  expect(f.published).toHaveLength(1);
  expect(f.published[0]).toMatchObject({text: request.text, role_id: f.role, request_id: expect.stringMatching(/^draft_[0-9a-f]{64}$/)});
  expect(() => reopened.reject(draft.request_id, f.owner)).toThrow();
});

test("rejects expired or cancelled drafts and unsafe fields", async () => {
  const f = setup(), drafts = f.make();
  const id = request.request_id;
  for (const text of ["   ", "\u200b", "@EVERYONE", "@here", "<@12345>", "<@&123456>", "a".repeat(1901)]) {
    await expect(drafts.create({...request, text})).rejects.toMatchObject({status: 400});
  }
  await expect(drafts.create({...request, product: "element"})).rejects.toMatchObject({status: 400});
  await expect(drafts.create({...request, role_id: f.role})).rejects.toMatchObject({status: 400});
  await expect(drafts.create({...request, product: undefined, role_id: f.config.discord.guildId})).rejects.toMatchObject({status: 403});
  await drafts.create({...request, product: "IMPL Pings"});
  expect(drafts.reject(id, f.owner).status).toBe("rejected");
  await expect(drafts.approve(id, f.owner)).rejects.toMatchObject({status: 409});
  await drafts.create({...request, request_id: "expired-123", product: undefined});
  f.advance(24 * 3600_000);
  expect(drafts.get("expired-123").status).toBe("expired");
  await expect(drafts.approve("expired-123", f.owner)).rejects.toMatchObject({status: 410});
  let sent = 0;
  await drafts.notify("expired-123", async () => { sent++; });
  expect(sent).toBe(0);
  expect(f.published).toHaveLength(0);
});

test("new previews are bounded in rolling time windows; existing receipts remain available", async () => {
  const f = setup(), drafts = f.make();
  for (let hour = 0; hour < 4; hour++) {
    for (let n = 0; n < 3; n++) {
      await drafts.create({...request, request_id: `preview-${hour}-${n}`});
    }
    await expect(drafts.create({...request, request_id: "overflow-01"})).rejects.toMatchObject({status: 429});
    expect(await drafts.create({...request, request_id: "preview-0-0"})).toMatchObject({request_id: "preview-0-0"});
    f.advance(3600_000);
  }
  await expect(drafts.create({...request, request_id: "daily-limit"})).rejects.toMatchObject({status: 429});
  f.advance(20 * 3600_000);
  expect(await drafts.create({...request, request_id: "another-day"})).toMatchObject({status: "pending"});
});

test("private previews survive DM failures with a stable nonce and finite retry budget", async () => {
  const f = setup(), drafts = f.make(), other = f.make();
  const draft = await drafts.create(request);
  const seen: string[] = [];
  const attempts: number[] = [];
  const fail = async (d: typeof draft) => {
    seen.push(d.preview_nonce);
    attempts.push(d.preview_attempts);
    throw new Error("DM unavailable");
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    expect((await drafts.notify(draft.request_id, fail)).preview_status).toBe("failed");
    await other.notify(draft.request_id, fail);
    expect(seen).toHaveLength(attempt + 1);
    f.advance(120_000);
  }
  await other.notify(draft.request_id, fail);
  expect(seen).toEqual([draft.preview_nonce, draft.preview_nonce, draft.preview_nonce]);
  expect(attempts).toEqual([1, 2, 3]);
  expect(other.get(draft.request_id).status).toBe("pending");
});

test("overlapping deliveries or decisions cannot send duplicate previews or cancel an approval", async () => {
  const f = setup();
  const publication = Promise.withResolvers<typeof f.receipt>();
  const delivery = Promise.withResolvers<void>();
  const drafts = f.make(async () => publication.promise), other = f.make();
  const {request_id} = await drafts.create(request);
  const first = drafts.notify(request_id, async () => delivery.promise);
  let repeated = false;
  await other.notify(request_id, async () => { repeated = true; });
  delivery.resolve();
  expect((await first).preview_status).toBe("sent");
  expect(repeated).toBe(false);
  const approval = drafts.approve(request_id, f.owner);
  expect(() => other.reject(request_id, f.owner)).toThrow();
  await expect(other.approve(request_id, f.owner)).rejects.toMatchObject({status: 409});
  publication.resolve(f.receipt);
  expect((await approval).message_url).toBe(f.receipt.message_url);
  expect((await other.approve(request_id, f.owner)).message_url).toBe(f.receipt.message_url);
  expect(f.published).toHaveLength(0);
});

test("failed publication can be reconciled through the same publisher key after restart", async () => {
  const f = setup();
  let attempted = "";
  const first = f.make(async input => { attempted = input.request_id; throw new Error("receipt unknown"); });
  await first.create(request);
  await expect(first.approve(request.request_id, f.owner)).rejects.toThrow("receipt unknown");
  const second = f.make();
  expect(second.get(request.request_id).status).toBe("approved");
  await second.approve(request.request_id, f.owner);
  expect(f.published[0]?.request_id).toBe(attempted);
});
