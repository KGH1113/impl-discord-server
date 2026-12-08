import { Elysia } from "elysia";
import { announcementsRoute } from "./modules/announcements/announcements.route";
import { announcementDraftsRoute } from "./modules/announcements/announcement-drafts.route";
import { searchRoute } from "./modules/search/search.route";
import { HttpError } from "./modules/support/queue.service";
import { supportRoute } from "./modules/support/support.route";
import { createRelayAccess, RELAY_BODY_LIMIT, WEBHOOK_BODY_LIMIT } from "./plugins/relay-access.plugin";

type Dependencies = {
  token: string;
  ownerToken?: string;
  pickleWorkerDigest?: string;
  testAccess?: (request: Request) => Promise<Response>;
  queue: Parameters<typeof supportRoute>[0];
  ready(): boolean;
  post: Parameters<typeof supportRoute>[1];
  search: Parameters<typeof searchRoute>[0];
  publish: Parameters<typeof announcementsRoute>[0];
  announcementDrafts?: Parameters<typeof announcementDraftsRoute>[0];
};

type WebhookApp = Pick<Elysia, "handle">;

export function createApp(deps: Dependencies, releasesApp?: WebhookApp, activityApp?: WebhookApp) {
  const webhooks = new Map<string, WebhookApp>();
  if (releasesApp) webhooks.set("/github/releases", releasesApp);
  if (activityApp) webhooks.set("/github/activity", activityApp);
  const app = new Elysia({
    strictPath: true,
    serve: { maxRequestBodySize: webhooks.size ? WEBHOOK_BODY_LIMIT : RELAY_BODY_LIMIT, idleTimeout: 60 }
  })
    .use(createRelayAccess(deps.token, deps.ownerToken, new Set(webhooks.keys()), deps.testAccess, deps.pickleWorkerDigest))
    .onError(({ code, error, set }) => {
      if (error instanceof HttpError) {
        set.status = error.status;
        return { error: error.message };
      }
      if (code === "VALIDATION" || code === "PARSE" || code === "NOT_FOUND") {
        set.status = code === "NOT_FOUND" ? 404 : 400;
        return { error: code === "NOT_FOUND" ? "Unknown endpoint" : "Invalid request" };
      }
      console.error("Relay operation failed", error instanceof Error ? error.name : "unknown");
      set.status = 503;
      return { error: "Operation unavailable" };
    })
    .get("/health", () => ({ ok: true }))
    .get("/ready", ({ set }) => {
      const ready = deps.ready();
      if (!ready) set.status = 503;
      return { ready };
    })
    .use(supportRoute(deps.queue, deps.post))
    .use(searchRoute(deps.search))
    .use(announcementsRoute(deps.publish));
  if (deps.announcementDrafts) app.use(announcementDraftsRoute(deps.announcementDrafts));
  for (const [path, webhook] of webhooks) {
    app.post(path, ({ request }) => webhook.handle(request), { parse: "none" });
  }
  return app;
}
