import { dirname, join } from "node:path";
import { createApp } from "./app";
import { loadConfig } from "./config/env";
import { createDiscord } from "./integrations/discord/client";
import { openMessageSnapshots } from "./integrations/discord/message-snapshots";
import { createAnnouncementApproval } from "./integrations/discord/announcement-approval";
import { createAnnouncementDrafts } from "./modules/announcements/announcement-drafts.service";
import { createAnnouncements } from "./modules/announcements/announcements.service";
import { createGithubReleasesModule } from "./modules/github-releases/github-releases.route";
import { createGithubActivityModule } from "./modules/github-activity/github-activity.route";
import { createSearch } from "./modules/search/search.service";
import { Queue } from "./modules/support/queue.service";
import { createTestAccess } from "./modules/test-access/test-access";

export async function startDaemon() {
  process.umask(0o077);
  const config = loadConfig();
  const queue = new Queue(config.databasePath);
  const snapshots = config.discord.serverLogChannelId ? openMessageSnapshots(config.databasePath) : undefined;
  const discord = createDiscord(config.discord, queue, snapshots);
  const announcements = createAnnouncements(config, discord.client);
  const approval = createAnnouncementApproval(discord.client, config.discord);
  const drafts = createAnnouncementDrafts(config, announcements.publish, approval.resolveProduct);
  const stopApproval = approval.bind(drafts);
  const releases = config.githubReleases ? createGithubReleasesModule(config.githubReleases) : undefined;
  const activity = config.githubActivity ? createGithubActivityModule(config.githubActivity) : undefined;
  const app = createApp({
    token: config.token, ownerToken: config.ownerToken, pickleWorkerDigest: config.pickleWorkerDigest, queue,
    testAccess: createTestAccess(queue, discord.post, {
      guildOwnerId: config.discord.ownerId, grantPath: join(dirname(config.databasePath), "test-grant.json")
    }),
    ready: discord.ready, post: discord.post,
    ...(config.ownerToken && config.discord.announcementChannelId ? {
      announcementDrafts: {
        get: drafts.get,
        async prepare(input) {
          const draft = await drafts.create(input);
          return drafts.notify(draft.request_id, approval.notify);
        },
      },
    } : {}),
    search: createSearch(discord.client, config.discord), publish: announcements.publish
  }, releases?.app, activity?.app);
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
      try {
        await Promise.all([releases?.close(), activity?.close()]);
      } finally {
        try {
          await stopApproval();
          await discord.stop();
        } finally {
          drafts.close();
          announcements.close();
          snapshots?.close();
          queue.close();
        }
      }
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
if (import.meta.main) startDaemon().catch(error => {
  // Startup errors may originate in third-party clients. Never print request headers or tokens.
  const reason = error instanceof Error ? error.message.replace(/[A-Za-z0-9_./+=-]{28,}/g, "[redacted]") : "unknown error";
  console.error("Relay startup failed:", reason);
  process.exitCode = 1;
});
