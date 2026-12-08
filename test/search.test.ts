import { expect, test } from "bun:test";
import { ChannelType, type Client } from "discord.js";
import type { Config } from "../src/config/env";
import { createSearch } from "../src/modules/search/search.service";

const cfg = { guildId: "server", ownerId: "owner", qnaForumId: "qna", helpForumId: "help" } as Config["discord"];

test("Q&A search sends scoped filters and checks authors and thread membership again on readback", async () => {
  const fake = {
    channels: { fetch: async () => ({
      type: ChannelType.GuildForum, guildId: "server", guild: { roles: { everyone: {} } },
      permissionsFor: () => ({ has: () => true }),
      threads: {
        fetchActive: async () => ({ threads: new Map([["a", { id: "a", parentId: "qna", type: ChannelType.PublicThread, name: "Question" }]]) }),
        fetchArchived: async () => ({ threads: new Map(), hasMore: true })
      }
    }) },
    rest: { get: async (_: string, { query }: { query: URLSearchParams }) => {
      expect(query.get("author_id")).toBe("owner");
      expect(query.getAll("channel_id")).toEqual(["a"]);
      const message = { id: "1", content: "confirmed", channel_id: "a", author: { id: "owner" } };
      return { messages: [[message], [{ ...message, channel_id: "private" }], [{ ...message, author: { id: "stranger" } }]] };
    } }
  } as unknown as Client;
  const res = await createSearch(fake, cfg)("qna", "query");
  expect(res.matches.map(m => m.text)).toEqual(["confirmed"]);
  expect(res.partial).toBe(true);
});

test("never searches content of a forum hidden from everyone", async () => {
  const fake = { channels: { fetch: async () => ({
    type: ChannelType.GuildForum, guildId: "server", guild: { roles: { everyone: {} } },
    permissionsFor: () => ({ has: () => false })
  }) } } as unknown as Client;
  await expect(createSearch(fake, cfg)("help", "query")).rejects.toThrow("public forums");
});
