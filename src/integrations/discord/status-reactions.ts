import { DiscordAPIError, Routes, type APIMessage, type REST } from "discord.js";
import type { Queue, ReactionStatus } from "../../modules/support/queue.service";

const emoji: Record<ReactionStatus, string> = {
  queued: "👀", processing: "⏳", answered: "✅", escalated: "🙋", retrying: "🔄",
};
const managed = new Set(Object.values(emoji));
type Store = Pick<Queue, "nextReactions" | "markReaction" | "deferReaction">;
type Job = ReturnType<Store["nextReactions"]>[number];

export async function updateStatusReaction(rest: Pick<REST, "get" | "put" | "delete">, job: Job, signal: AbortSignal) {
  const { channel_id, request_id, status } = job;
  const message = await rest.get(Routes.channelMessage(channel_id, request_id), { signal }) as APIMessage;
  if (message.channel_id !== channel_id || message.id !== request_id) throw new Error("Reaction target mismatch");
  const present = (message.reactions ?? []).flatMap(r =>
    r.me && !r.emoji.id && r.emoji.name && managed.has(r.emoji.name) ? [r.emoji.name] : []);
  const route = (name: string) => Routes.channelMessageOwnReaction(channel_id, request_id, encodeURIComponent(name));
  // Add first so a permissions or rate limit failure doesn't erase the only visible status.
  if (!present.includes(emoji[status])) await rest.put(route(emoji[status]), { signal });
  for (const name of present) {
    if (name !== emoji[status]) await rest.delete(route(name), { signal });
  }
}

/** SQLite holds desired states. A single writer reconciles only Arlo's own reactions. */
export function createReactionSync(
  store: Store, ready: () => boolean, apply: (job: Job, signal: AbortSignal) => Promise<void>,
  logError: (error: unknown) => void,
) {
  const controller = new AbortController();
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  async function flush() {
    for (const job of store.nextReactions(10)) {
      if (!ready() || controller.signal.aborted) return;
      try {
        await apply(job, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof DiscordAPIError && (error.code === 10003 || error.code === 10008)) {
          // Deleted channels and messages cannot reappear under the same ID.
          store.markReaction(job.request_id, job.status);
          continue;
        }
        store.deferReaction(job.request_id, job.status);
        logError(error);
        continue;
      }
      store.markReaction(job.request_id, job.status);
    }
  }
  function kick() {
    if (!active && !controller.signal.aborted && ready()) {
      active = flush().catch(logError).finally(() => { active = undefined; });
    }
    return active;
  }
  return {
    kick,
    start() {
      if (timer || controller.signal.aborted) return;
      timer = setInterval(kick, 3000);
      timer.unref();
      void kick();
    },
    async stop() {
      clearInterval(timer);
      controller.abort();
      await active;
    },
  };
}
