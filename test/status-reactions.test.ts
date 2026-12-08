import { expect, test } from "bun:test";
import { Routes, type REST } from "discord.js";
import { createReactionSync, updateStatusReaction } from "../src/integrations/discord/status-reactions";

const job = { request_id: "100000000000000001", channel_id: "200000000000000002", status: "processing" as const };
const route = (name: string) => Routes.channelMessageOwnReaction(job.channel_id, job.request_id, encodeURIComponent(name));
const signal = new AbortController().signal;

test("moves only the bot's standard status emoji using @me and keeps members' reactions", async () => {
  const calls: string[] = [];
  const message = {
    id: job.request_id, channel_id: job.channel_id, reactions: [
      { me: true, emoji: { name: "👀" } }, { me: false, emoji: { name: "🔄" } },
      { me: true, emoji: { name: "📌" } }, { me: false, emoji: { name: "⏳" } },
      { me: true, emoji: { id: "300000000000000003", name: "👀" } },
    ]
  };
  const rest = {
    get: async () => message,
    put: async (endpoint: string) => calls.push("PUT " + endpoint),
    delete: async (endpoint: string) => calls.push("DELETE " + endpoint),
  } as unknown as REST;
  await updateStatusReaction(rest, job, signal);
  expect(calls).toEqual(["PUT " + route("⏳"), "DELETE " + route("👀")]);
  calls.length = 0;
  message.reactions = [{ me: true, emoji: { name: "⏳" } }];
  await updateStatusReaction(rest, job, signal);
  expect(calls).toEqual([]);
});

test("a failed status addition leaves any previous visible status in place", async () => {
  let removed = false;
  const rest = {
    get: async () => ({ id: job.request_id, channel_id: job.channel_id, reactions: [{ me: true, emoji: { name: "👀" } }] }),
    put: async () => { throw new Error("missing permissions"); },
    delete: async () => { removed = true; },
  } as unknown as REST;
  await expect(updateStatusReaction(rest, job, signal)).rejects.toThrow("missing permissions");
  expect(removed).toBe(false);
});

test("reconciliation serializes wakeups, defers failed jobs, and continues the batch", async () => {
  const calls: string[] = [];
  const gate = Promise.withResolvers<void>();
  const second = { ...job, request_id: "100000000000000002" };
  const store = {
    nextReactions: () => [job, second], markReaction: (id: string) => calls.push("mark:" + id),
    deferReaction: (id: string) => calls.push("defer:" + id),
  };
  const sync = createReactionSync(store, () => true, async item => {
    calls.push("start:" + item.request_id);
    await gate.promise;
    if (item === job) throw new Error("timeout");
  }, () => {});
  sync.start();
  const first = sync.kick();
  expect(sync.kick()).toBe(first);
  expect(calls).toEqual(["start:" + job.request_id]);
  gate.resolve();
  await first;
  await sync.stop();
  expect(calls).toEqual(["start:" + job.request_id, "defer:" + job.request_id, "start:" + second.request_id, "mark:" + second.request_id]);
  expect(sync.kick()).toBeUndefined();
});
