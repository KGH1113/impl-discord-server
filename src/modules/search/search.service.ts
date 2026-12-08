import { ChannelType, PermissionFlagsBits, type Client, type APIMessage } from "discord.js";
import type { Config } from "../../config/env";
import { HttpError } from "../support/queue.service";

export type SearchScope = "help" | "qna";

type SearchResult = {
  messages?: APIMessage[][];
  message?: string;
  total_results?: number;
  doing_deep_historical_index?: boolean;
};

/** Search current Discord records so deletions and visibility changes take effect. */
export function createSearch(client: Client, config: Config["discord"]) {
  return async function search(scope: SearchScope, query: string) {
    const forumId = scope === "qna" ? config.qnaForumId : config.helpForumId;
    if (!forumId) throw new HttpError(503, "Search forum is not configured");
    const forum = await client.channels.fetch(forumId, { force: true });
    if (forum?.type !== ChannelType.GuildForum || forum.guildId !== config.guildId ||
        forum.nsfw || !forum.permissionsFor(forum.guild.roles.everyone)
          .has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
      throw new HttpError(403, "Search is restricted to public forums");
    }
    const [active, archive] = await Promise.all([
      forum.threads.fetchActive(false),
      forum.threads.fetchArchived({ type: "public", limit: 100 }, false)
    ]);
    const threads = new Map<string, string>();
    for (const thread of [...active.threads.values(), ...archive.threads.values()]) {
      if (thread.parentId === forumId && thread.type === ChannelType.PublicThread) {
        threads.set(thread.id, thread.name);
      }
    }
    const ids = [...threads.keys()].slice(0, 495);
    // The topic is often in a member's thread title, while the owner's reply is
    // a short answer ("Zed", for example). Only the reply is attributable to the owner.
    const terms = query.normalize("NFKC").toLowerCase().trim().split(/\s+/u).filter(Boolean);
    const titleIds = new Set(scope === "qna" && terms.length ? ids.filter(id => {
      const title = threads.get(id)!.normalize("NFKC").toLowerCase();
      return terms.every(term => title.includes(term));
    }) : []);
    const batches: { channelIds: string[]; searchBody: boolean }[] = [];
    for (const group of [
      { channelIds: [...titleIds], searchBody: false },
      { channelIds: ids.filter(id => !titleIds.has(id)), searchBody: true }
    ]) {
      for (let i = 0; i < group.channelIds.length; i += 50) {
        batches.push({ channelIds: group.channelIds.slice(i, i + 50), searchBody: group.searchBody });
      }
    }
    const matches: { text: string; thread: string; message_url: string }[] = [];
    const seen = new Set<string>();
    let partial = archive.hasMore || ids.length < threads.size;
    for (const { channelIds, searchBody } of batches) {
      if (matches.length === 10) { partial = true; break; }
      const params = new URLSearchParams({ limit: "10" });
      if (searchBody) {
        params.set("content", query);
        params.set("sort_by", "relevance");
      }
      for (const id of channelIds) params.append("channel_id", id);
      if (scope === "qna") params.set("author_id", config.ownerId);
      const page = await client.rest.get(`/guilds/${config.guildId}/messages/search`, { query: params }) as SearchResult;
      if (!Array.isArray(page.messages)) throw new HttpError(503, "Discord search is not ready");
      partial ||= !!page.doing_deep_historical_index || (page.total_results ?? 0) > 10;
      for (const m of page.messages.flat()) {
        if (!channelIds.includes(m.channel_id) || (scope === "qna" && m.author.id !== config.ownerId) ||
            !m.content || seen.has(m.id)) continue;
        if (matches.length === 10) { partial = true; break; }
        seen.add(m.id);
        matches.push({
          thread: threads.get(m.channel_id)!, text: m.content.slice(0, 2000),
          message_url: `https://discord.com/channels/${config.guildId}/${m.channel_id}/${m.id}`
        });
      }
    }
    return { scope, matches, partial, searched_forum_id: forumId };
  };
}
