import { verifiedGithubEvent, webhookReply as reply } from "../../integrations/github/webhook";
import { validWebhookUrl } from "../../integrations/discord/webhook";
import { Elysia } from "elysia";
import { releaseMessage, type Http } from "./github-releases.discord";
import { createGithubReleaseService } from "./github-releases.service";

export interface GithubReleasesOptions {
  secret: string;
  webhookUrl: string;
  databasePath: string;
  http?: Http;
}

export function createGithubReleasesModule(options: GithubReleasesOptions) {
  const { secret, webhookUrl, databasePath, http = fetch } = options;
  if (!secret || !validWebhookUrl(webhookUrl)) {
    throw new Error("Invalid GitHub releases webhook configuration");
  }
  const service = createGithubReleaseService(databasePath, webhookUrl, http);
  const app = new Elysia({ name: "github-releases", strictPath: true })
    .post("/github/releases", async ({ request }) => {
      const verified = await verifiedGithubEvent(request, secret);
      if (verified instanceof Response) return verified;
      const { body, delivery, repoId, event } = verified;
      if (event === "ping" && typeof body.zen === "string") {
        return await service.verify()
          ? reply(200, "Verified signature, repository and Discord release channel")
          : reply(503, "Incorrect or unreachable Discord destination");
      }
      if (event !== "release" || !["published", "released"].includes(body.action)) return reply(202, "Ignored event");
      const release = body.release;
      if (!release || release.draft !== false || release.prerelease !== false || !release.published_at) return reply(202, "Ignored draft or prerelease");
      if (!Number.isSafeInteger(release.id) || release.id <= 0 || typeof release.tag_name !== "string" ||
          !release.tag_name || release.tag_name.length > 512 || !release.tag_name.isWellFormed()) return reply(400, "Invalid release");
      if (releaseMessage(repoId, release.tag_name).content.length > 2000) return reply(422, "Release link too long");
      const state = service.enqueue(delivery, repoId, release.id, release.tag_name);
      if (state === "conflict") return reply(409, "Delivery ID mismatch");
      if (state === "failed" || state === "unconfirmed") return reply(503, "Review delivery in the release ledger");
      if (state === "sent") return reply(200, "Already delivered");
      if (state === "unavailable") return reply(503, "Shutting down");
      return reply(202, "Queued");
    }, { parse: "none" });
  return { app, close: service.close };
}
