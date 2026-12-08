import { createHash, timingSafeEqual } from "node:crypto";
import { Elysia } from "elysia";

export const RELAY_BODY_LIMIT = 24_576;
export const RELEASE_BODY_LIMIT = 4 * 1024 * 1024;
const protectedPaths = new Set(["/announce", "/pending", "/reply", "/unreported", "/ack", "/search"]);
const digest = (value: string) => createHash("sha256").update(value).digest();

// Bun enforces the global transport limit. When sharing a server with the
// larger release webhook, preserve the lower limit before Elysia parses JSON.
async function relayBodyTooLarge(request: Request) {
  if (!request.body) return false;
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > RELAY_BODY_LIMIT) return true;
  const reader = request.clone().body!.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return false;
      bytes += value.byteLength;
      if (bytes > RELAY_BODY_LIMIT) {
        void reader.cancel().catch(() => {});
        return true;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function createRelayAccess(token: string, ownerToken: string | undefined, releasesEnabled: boolean,
  testAccess?: (request: Request) => Promise<Response>) {
  const worker = digest(token);
  const owner = ownerToken ? digest(ownerToken) : undefined;
  const recent = new Map<string, number[]>();
  function allow(key: string, maximum: number) {
    const now = Date.now();
    const hits = (recent.get(key) ?? []).filter(ts => ts > now - 60_000);
    if (hits.length >= maximum) return false;
    hits.push(now);
    recent.set(key, hits);
    return true;
  }
  return new Elysia().onRequest(async ({ request, set }) => {
    const path = new URL(request.url).pathname;
    set.headers["cache-control"] = "private, no-store";
    set.headers["x-content-type-options"] = "nosniff";
    if (path === "/health" || path === "/ready") return;
    if (releasesEnabled && path === "/github/releases" && request.method === "POST") {
      // The isolated release app verifies HMAC over the original bytes and
      // checks its own streaming limit. Never parse or clone that body here.
      if (Number(request.headers.get("content-length")) > RELEASE_BODY_LIMIT) {
        set.status = 413;
        return { error: "Request body too large" };
      }
      return;
    }
    if (!protectedPaths.has(path)) {
      set.status = 404;
      return { error: "Unknown endpoint" };
    }
    const supplied = request.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (testAccess && supplied?.startsWith("arlo_test_")) {
      return testAccess(request);
    }
    const credential = supplied ? digest(supplied) : undefined;
    const isOwner = !!(owner && credential && timingSafeEqual(owner, credential));
    const isWorker = !!(credential && timingSafeEqual(worker, credential));
    if (!isOwner && !isWorker) {
      set.status = 401;
      set.headers["www-authenticate"] = "Bearer";
      return { error: "Authentication required" };
    }
    if ((path === "/announce" && !isOwner) || (isOwner && path !== "/announce" && path !== "/search")) {
      set.status = 403;
      return { error: "Credential is not authorized for this operation" };
    }
    const bucket = path === "/search" ? "search" : path === "/announce" ? "announce" : "work";
    if (!allow((isOwner ? "owner:" : "worker:") + bucket, bucket === "work" ? 120 : 12)) {
      set.status = 429;
      set.headers["retry-after"] = "60";
      return { error: "Rate limit reached" };
    }
    if (await relayBodyTooLarge(request)) {
      set.status = 413;
      return { error: "Request body too large" };
    }
  }).as("global");
}
