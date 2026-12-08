import { createHmac, timingSafeEqual } from "node:crypto";
import { Elysia } from "elysia";
import { projects, releaseMessage, type Http } from "./github-releases.discord";
import { createGithubReleaseService } from "./github-releases.service";

export interface GithubReleasesOptions {
  secret: string;
  webhookUrl: string;
  databasePath: string;
  http?: Http;
}

const maxPayload = 4 * 1024 * 1024;
const reply = (status: number, text: string) => new Response(text, { status, headers: { "Cache-Control": "no-store" } });
async function signedBody(request: Request, secret: string) {
  const signature = request.headers.get("X-Hub-Signature-256") || "";
  if (!/^sha256=[0-9a-f]{64}$/.test(signature) || !request.body) return null;
  const hmac = createHmac("sha256", secret);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of request.body) {
    length += chunk.byteLength;
    if (length > maxPayload) throw new RangeError("Payload too large");
    hmac.update(chunk);
    chunks.push(chunk);
  }
  if (!timingSafeEqual(hmac.digest(), Buffer.from(signature.slice(7), "hex"))) return null;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createGithubReleasesModule(options: GithubReleasesOptions) {
  const { secret, webhookUrl, databasePath, http = fetch } = options;
  if (!secret || !/^https:\/\/discord\.com\/api(?:\/v10)?\/webhooks\/\d{17,20}\/[A-Za-z0-9._-]+$/.test(webhookUrl)) {
    throw new Error("Invalid GitHub releases webhook configuration");
  }
  const service = createGithubReleaseService(databasePath, webhookUrl, http);
  const app = new Elysia({ name: "github-releases", strictPath: true })
    .post("/github/releases", async ({ request }) => {
      const delivery = request.headers.get("X-GitHub-Delivery") || "";
      if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(delivery)) return reply(400, "Missing delivery ID");
      let body;
      try { body = await signedBody(request, secret); }
      catch (error) { return reply(error instanceof RangeError ? 413 : 400, "Invalid request body"); }
      if (!body) return reply(401, "Invalid signature");
      const repo = body.repository;
      const project = projects.get(repo?.id);
      if (!project || repo.private !== false || repo.full_name !== project[0]) return reply(403, "Repository rejected");
      const event = request.headers.get("X-GitHub-Event");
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
      if (releaseMessage(repo.id, release.tag_name).content.length > 2000) return reply(422, "Release link too long");
      const state = service.enqueue(delivery.toLowerCase(), repo.id, release.id, release.tag_name);
      if (state === "conflict") return reply(409, "Delivery ID mismatch");
      if (state === "failed" || state === "unconfirmed") return reply(503, "Review delivery in the release ledger");
      if (state === "sent") return reply(200, "Already delivered");
      if (state === "unavailable") return reply(503, "Shutting down");
      return reply(202, "Queued");
    }, { parse: "none" });
  return { app, close: service.close };
}
