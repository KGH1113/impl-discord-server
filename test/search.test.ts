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

test("a Q&A title can locate a short owner answer without including replies by other members", async () => {
  const title = "어떤 에디터 쓰세요?";
  const source = { id: "t1", type: ChannelType.PublicThread, parentId: "qna", name: title };
  const ownerReply = { id: "r1", channel_id: "t1", author: { id: "owner" }, content: "Zed요." };
  const queries: URLSearchParams[] = [];
  const fake = {
    channels: { fetch: async () => ({
      type: ChannelType.GuildForum, guildId: "server", guild: { roles: { everyone: {} } },
      permissionsFor: () => ({ has: () => true }),
      threads: {
        fetchActive: async () => ({ threads: new Map([
          ["t2", { ...source, id: "t2", name: "Other question" }],
          ["private", { ...source, id: "private", type: ChannelType.PrivateThread }]
        ]) }),
        fetchArchived: async () => ({ threads: new Map([["t1", source]]), hasMore: false })
      }
    }) },
    rest: { get: async (_: string, { query }: { query: URLSearchParams }) => {
      queries.push(query);
      if (query.has("content")) return { messages: [], total_results: 0 };
      return { messages: [[ownerReply], [ownerReply],
        [{ ...ownerReply, id: "r2", author: { id: "member" } }],
        [{ ...ownerReply, id: "r3", channel_id: "private" }]], total_results: 4 };
    } }
  } as unknown as Client;
  const result = await createSearch(fake, cfg)("qna", "에디터");
  expect(queries.map(q => [q.get("author_id"), q.getAll("channel_id"), q.get("content")])).toEqual([
    ["owner", ["t1"], null], ["owner", ["t2"], "에디터"]
  ]);
  expect(result.matches).toEqual([{ thread: title, text: "Zed요.", message_url: "https://discord.com/channels/server/t1/r1" }]);
  expect(result.partial).toBe(false);
});
