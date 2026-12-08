import { Elysia, t } from "elysia";
import type { PostInput, Queue } from "./queue.service";

const id = t.String({ pattern: "^\\d{17,20}$" });
const queryLimit = t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100, multipleOf: 1 })) }, { additionalProperties: false });

export function supportRoute(
  queue: Pick<Queue, "pending" | "beginProcessing" | "reply" | "unreported" | "acknowledge">,
  post: (input: PostInput) => Promise<string>,
) {
  return new Elysia({ strictPath: true })
    .get("/pending", ({ query }) => ({ requests: queue.pending(query.limit ?? 3) }), { query: queryLimit })
    .post("/processing", ({ body }) => queue.beginProcessing(body.request_id), {
      body: t.Object({ request_id: id }, { additionalProperties: false })
    })
    .post("/reply", ({ body }) => queue.reply(body.request_id, body.answer, post, body.escalate ?? false), {
      body: t.Object({ request_id: id, answer: t.String({ minLength: 1, maxLength: 2000 }), escalate: t.Optional(t.Boolean()) }, { additionalProperties: false })
    })
    .get("/unreported", ({ query }) => ({ receipts: queue.unreported(query.limit ?? 20) }), { query: queryLimit })
    .post("/ack", ({ body }) => queue.acknowledge(body.request_id), {
      body: t.Object({ request_id: id }, { additionalProperties: false })
    });
}
