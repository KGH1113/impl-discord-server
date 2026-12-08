import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { HttpError, type PostInput, type Queue } from "../support/queue.service";

const TTL = 15 * 60_000;
const BODY_LIMIT = 12 * 1024;
const readPaths = new Set(["/pending", "/unreported"]);
const writePaths = new Set(["/reply", "/ack"]);

interface Grant {
  sha256: string;
  issuedAt: number;
  expiresAt: number;
  channelId: string;
  question: string;
  answer: string;
}

function response(status: number, body: unknown) {
  const headers: Record<string, string> = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
  if (status === 401) headers["www-authenticate"] = "Bearer";
  if (status === 429) headers["retry-after"] = "60";
  return Response.json(body, { status, headers });
}

async function authenticate(path: string, digest: Buffer): Promise<Grant | null> {
  try {
    const grant: Grant = JSON.parse(await readFile(path, "utf8"));
    const now = Date.now();
    if (typeof grant?.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(grant.sha256) ||
        !timingSafeEqual(digest, Buffer.from(grant.sha256, "hex")) ||
        !Number.isSafeInteger(grant.issuedAt) || !Number.isSafeInteger(grant.expiresAt) ||
        grant.issuedAt > now || grant.expiresAt <= now || grant.expiresAt - grant.issuedAt > TTL ||
        typeof grant.channelId !== "string" || !/^\d{17,20}$/.test(grant.channelId) ||
        typeof grant.question !== "string" || !grant.question.trim() || grant.question.length > 2000 ||
        typeof grant.answer !== "string" || !grant.answer.trim() || grant.answer.length > 2000) return null;
    return grant;
  } catch {
    // A missing/unreadable/invalid grant is equivalent to revocation.
    return null;
  }
}

async function bodyObject(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "Expected a JSON body");
  }
  if (Number(request.headers.get("content-length")) > BODY_LIMIT) throw new HttpError(413, "Body too large");
  if (!request.body) throw new HttpError(400, "Missing body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        void reader.cancel().catch(() => {});
        throw new HttpError(413, "Body too large");
      }
      chunks.push(value);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "Invalid JSON object");
  } finally {
    reader.releaseLock();
  }
}

export function createTestAccess(
  queue: Pick<Queue, "findTestRequest" | "reply" | "acknowledge">,
  post: (input: PostInput) => Promise<string>,
  config: { guildOwnerId: string; grantPath: string },
) {
  let recent: number[] = [];
  return async function handle(request: Request): Promise<Response> {
    const token = request.headers.get("authorization")?.match(/^Bearer (arlo_test_[A-Za-z0-9_-]{32,128})$/i)?.[1];
    const unauthorized = () => response(401, { error: "Invalid or expired test token" });
    if (!token) return unauthorized();
    const digest = createHash("sha256").update(token).digest();
    let grant = await authenticate(config.grantPath, digest);
    if (!grant) return unauthorized();
    const now = Date.now();
    recent = recent.filter(ts => ts > now - 60_000);
    if (recent.length >= 120) return response(429, { error: "Rate limit reached" });
    recent.push(now);
    const url = new URL(request.url);
    const read = request.method === "GET" && readPaths.has(url.pathname);
    const write = request.method === "POST" && writePaths.has(url.pathname);
    if (!read && !write) return response(403, { error: "Outside test scope" });
    if (url.search && (!read || [...url.searchParams].length !== 1 || !/^(?:[1-9]\d?|100)$/.test(url.searchParams.get("limit") ?? ""))) {
      return response(400, { error: "Invalid query" });
    }
    try {
      let body: Record<string, unknown> = {};
      if (write) {
        body = await bodyObject(request);
        // A slow upload must not outlive the grant or a revocation.
        grant = await authenticate(config.grantPath, digest);
        if (!grant) return unauthorized();
      }
      const record = queue.findTestRequest({
        channelId: grant.channelId, authorId: config.guildOwnerId, question: grant.question,
        issuedAt: grant.issuedAt, expiresAt: grant.expiresAt,
      });
      const compatible = record && !record.escalate && (record.answer === null || record.answer === grant.answer);
      if (url.pathname === "/pending") {
        const requests = compatible && record.pending ? [{
          request_id: record.request_id, channel_id: record.channel_id, author_id: record.author_id, question: record.question,
          ...(record.answer === null ? {} : { answer_to_retry: record.answer, escalate: false }),
        }] : [];
        return response(200, { requests });
      }
      if (url.pathname === "/unreported") {
        const receipts = compatible && record.message_url && record.answer === grant.answer && !record.acknowledged
          ? [{ request_id: record.request_id, question: record.question, answer: record.answer, message_url: record.message_url }] : [];
        return response(200, { receipts });
      }
      if (!compatible || body.request_id !== record.request_id) return response(403, { error: "Outside test scope" });
      if (url.pathname === "/reply") {
        if (Object.keys(body).some(k => !["request_id", "answer", "escalate"].includes(k)) ||
            body.answer !== grant.answer || ("escalate" in body && body.escalate !== false)) {
          return response(403, { error: "Outside test scope" });
        }
        return response(200, await queue.reply(record.request_id, grant.answer, post, false));
      }
      if (Object.keys(body).length !== 1 || !record.message_url || record.answer !== grant.answer) {
        return response(403, { error: "Outside test scope" });
      }
      return response(200, queue.acknowledge(record.request_id));
    } catch (error) {
      if (error instanceof HttpError) return response(error.status, { error: error.message });
      return response(503, { error: "Test operation unavailable" });
    }
  };
}
