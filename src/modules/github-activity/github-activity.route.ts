import { Elysia } from "elysia";
import { validWebhookUrl, type Http } from "../../integrations/discord/webhook";
import { verifiedGithubEvent, webhookReply as reply } from "../../integrations/github/webhook";
import { createActivityService, type Activity } from "./github-activity.service";

export interface GithubActivityOptions {
  secret: string;
  webhookUrl: string;
  databasePath: string;
  http?: Http;
}

type GithubIssue = { number?: unknown; created_at?: unknown; closed_at?: unknown };
type GithubPull = { number?: unknown; merged?: unknown; merged_at?: unknown };
type GithubActivityBody = { action?: unknown; issue?: GithubIssue; pull_request?: GithubPull; zen?: unknown };

function selectActivity(repoId: number, event: string | null, body: GithubActivityBody): Activity | Response {
  let kind: Activity["kind"];
  let number: unknown;
  let timestamp: unknown;
  if (event === "issues" && (body.action === "opened" || body.action === "closed")) {
    kind = body.action === "opened" ? "issue-opened" : "issue-closed";
    number = body.issue?.number;
    timestamp = body.action === "opened" ? body.issue?.created_at : body.issue?.closed_at;
  } else if (event === "pull_request" && body.action === "closed" && body.pull_request?.merged === true) {
    kind = "pr-merged";
    number = body.pull_request.number;
    timestamp = body.pull_request.merged_at;
  } else {
    return reply(202, "Ignored event");
  }
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 ||
      typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) return reply(400, "Invalid activity");
  return { repo_id: repoId, number, kind, occurred_at: new Date(timestamp).toISOString() };
}

export function createGithubActivityModule(options: GithubActivityOptions) {
  const { databasePath, secret, webhookUrl, http = fetch } = options;
  if (!secret || !validWebhookUrl(webhookUrl)) throw new Error("Invalid GitHub activity webhook configuration");
  const service = createActivityService(databasePath, webhookUrl, http);
  const app = new Elysia({ name: "github-activity", strictPath: true })
    .post("/github/activity", async ({ request }) => {
      const verified = await verifiedGithubEvent(request, secret);
      if (verified instanceof Response) return verified;
      const { delivery, body, event, repoId } = verified;
      if (event === "ping" && typeof body.zen === "string") {
        return await service.verify()
          ? reply(200, "Verified signature, repository and Discord activity channel")
          : reply(503, "Incorrect or unreachable Discord destination");
      }
      const activity = selectActivity(repoId, event, body);
      if (activity instanceof Response) return activity;
      const state = service.enqueue(delivery, activity);
      if (state === "conflict") return reply(409, "Delivery ID mismatch");
      if (state === "sent") return reply(200, "Already delivered");
      if (state === "queued") return reply(202, "Queued");
      return reply(503, state === "unavailable" ? "Shutting down" : "Review delivery in the activity ledger");
    }, { parse: "none" });
  return { app, close: service.close };
}
