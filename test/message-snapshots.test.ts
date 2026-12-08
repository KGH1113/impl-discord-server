import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMessageSnapshots } from "../src/integrations/discord/message-snapshots";

test("snapshots survive restart, reject stale updates and disappear after explicit deletion", () => {
  const dir = mkdtempSync(join(tmpdir(), "discord-messages-"));
  const path = join(dir, "relay.sqlite");
  const initial = { authorId: "52", text: "first", attachments: ["screen.png"] };
  let store = openMessageSnapshots(path);
  try {
    store.set("13", initial);
    store.close();
    store = openMessageSnapshots(path);
    expect(store.get("13")).toEqual(initial);
    store.set("13", { text: "updated", attachments: [], editedAt: 120 });
    store.set("13", initial);
    store.set("13", { text: "late update", attachments: [], editedAt: 100 });
    expect(store.get("13")).toEqual({ authorId: "52", text: "updated", attachments: [], editedAt: 120 });
    store.delete("13");
    expect(store.get("13")).toBeUndefined();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expired rows cannot be read and are purged on reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "discord-retention-"));
  const path = join(dir, "relay.sqlite");
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  let store = openMessageSnapshots(path);
  try {
    store.set("23", { text: "old", attachments: [] });
    clock.mockReturnValue(now + 7 * 86_400_000);
    expect(store.get("23")).toBeUndefined();
    store.close();
    store = openMessageSnapshots(path);
    clock.mockReturnValue(now);
    expect(store.get("23")).toBeUndefined();
  } finally {
    clock.mockRestore();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bounds message counts and field lengths and excludes attachment URLs", () => {
  const store = openMessageSnapshots(":memory:");
  try {
    for (let i = 1; i <= 10_000; i++) store.set(String(i), { text: "short", attachments: [] });
    const names = Array.from({ length: 11 }, (_, i) => `${i}${"x".repeat(260)}`);
    store.set("10001", {
      text: "x".repeat(4100), attachments: ["https://example.test/token", ...names],
    });
    expect(store.get("1")).toBeUndefined();
    expect(store.get("2")?.text).toBe("short");
    expect(store.get("10001")).toEqual({ text: "x".repeat(4000), attachments: names.slice(0, 10).map(name => name.slice(0, 255)) });
  } finally { store.close(); }
});
