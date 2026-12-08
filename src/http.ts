import { createHash, timingSafeEqual } from "node:crypto";
import { Elysia, t } from "elysia";
import { HttpError, type PostInput, type Queue } from "./queue";
import type { SearchScope } from "./search";

type Dependencies = {
  token: string;
  ownerToken?: string;
  queue: Pick<Queue, "pending" | "reply" | "unreported" | "acknowledge">;
  ready(): boolean;
  post(input: PostInput): Promise<string>;
  search(scope: SearchScope, query: string): Promise<unknown>;
  publish(input: { request_id: string; text: string; role_id?: string }): Promise<{ message_url: string }>;
};

const digest = (value: string) => createHash("sha256").update(value).digest();
const id = t.String({ pattern: "^\\d{17,20}$" });
const limit = t.Optional(t.Numeric({ minimum: 1, maximum: 100, multipleOf: 1 }));
const queryLimit = t.Object({ limit }, { additionalProperties: false });
const protectedPaths = new Set(["/announce", "/pending", "/reply", "/unreported", "/ack", "/search"]);

export function createApp(deps: Dependencies) {
  const worker = digest(deps.token);
  const owner = deps.ownerToken ? digest(deps.ownerToken) : undefined;
  const recent = new Map<string, number[]>();
  function allow(key: string, maximum: number) {
    const now = Date.now();
    const hits = (recent.get(key) ?? []).filter(ts => ts > now - 60_000);
    if (hits.length >= maximum) return false;
    hits.push(now);
    recent.set(key, hits);
    return true;
  }
  return new Elysia({ serve: { maxRequestBodySize: 24_576, idleTimeout: 60 }, strictPath: true })
    .onRequest(({ request, set }) => {
      const path = new URL(request.url).pathname;
      set.headers["cache-control"] = "private, no-store";
      set.headers["x-content-type-options"] = "nosniff";
      if (path === "/health" || path === "/ready") return;
      if (!protectedPaths.has(path)) {
        set.status = 404;
        return { error: "Unknown endpoint" };
      }
      const supplied = request.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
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
      // Apply limits to fixed credential classes, independent of client-provided IP headers.
      const bucket = path === "/search" ? "search" : path === "/announce" ? "announce" : "work";
      if (!allow((isOwner ? "owner:" : "worker:") + bucket, bucket === "work" ? 120 : 12)) {
        set.status = 429;
        set.headers["retry-after"] = "60";
        return { error: "Rate limit reached" };
      }
    })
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
    .get("/pending", ({ query }) => ({ requests: deps.queue.pending(query.limit ?? 3) }), { query: queryLimit })
    .post("/reply", ({ body }) => deps.queue.reply(body.request_id, body.answer, deps.post, body.escalate ?? false), {
      body: t.Object({ request_id: id, answer: t.String({ minLength: 1, maxLength: 2000 }), escalate: t.Optional(t.Boolean()) }, { additionalProperties: false })
    })
    .get("/unreported", ({ query }) => ({ receipts: deps.queue.unreported(query.limit ?? 20) }), { query: queryLimit })
    .post("/ack", ({ body }) => deps.queue.acknowledge(body.request_id), {
      body: t.Object({ request_id: id }, { additionalProperties: false })
    })
    .get("/search", ({ query }) => {
      const term = query.q.trim();
      if (term.length < 2) throw new HttpError(400, "Search needs at least two characters");
      return deps.search(query.scope, term);
    }, { query: t.Object({
      q: t.String({ minLength: 2, maxLength: 200 }),
      scope: t.Union([t.Literal("help"), t.Literal("qna")])
    }, { additionalProperties: false }) })
    .post("/announce", ({ body }) => deps.publish(body), { body: t.Object({
      request_id: t.String({ pattern: "^[a-zA-Z0-9_-]{8,64}$" }), text: t.String({ minLength: 1, maxLength: 1900 }),
      role_id: t.Optional(id)
    }, { additionalProperties: false }) });
}
