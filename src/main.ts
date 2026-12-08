import { createAnnouncements } from "./announcements";
import { loadConfig } from "./config";
import { createDiscord } from "./discord";
import { createApp } from "./http";
import { Queue } from "./queue";
import { createSearch } from "./search";

async function main() {
  process.umask(0o077);
  const config = loadConfig();
  const queue = new Queue(config.databasePath);
  const discord = createDiscord(config.discord, queue);
  const announcements = createAnnouncements(config, discord.client);
  const app = createApp({
    token: config.token, ownerToken: config.ownerToken, queue,
    ready: discord.ready, post: discord.post,
    search: createSearch(discord.client, config.discord), publish: announcements.publish
  });
  queue.cleanup();
  const cleanup = setInterval(() => {
    try { queue.cleanup(); } catch { console.error("SQLite retention cleanup failed"); }
  }, 86_400_000);
  cleanup.unref();
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(cleanup);
    try {
      if (app.server) await app.stop(false);
    } finally {
      await discord.stop();
      announcements.close();
      queue.close();
    }
  }
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  try {
    await discord.start();
    if (shuttingDown) return;
    app.listen({ hostname: config.host, port: config.port });
    console.info("Arlo relay ready on port", config.port);
  } catch (err) {
    await shutdown();
    throw err;
  }
}
main().catch(error => {
  // Startup errors may originate in third-party clients. Never print request headers or tokens.
  const reason = error instanceof Error ? error.message.replace(/[A-Za-z0-9_./+=-]{28,}/g, "[redacted]") : "unknown error";
  console.error("Relay startup failed:", reason);
  process.exitCode = 1;
});
