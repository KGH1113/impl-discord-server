import { Elysia, t } from "elysia";
import type { createAnnouncementDrafts } from "./announcement-drafts.service";

type Store = ReturnType<typeof createAnnouncementDrafts>;
type Draft = ReturnType<Store["get"]>;
type Handlers = {
  prepare(input: Parameters<Store["create"]>[0]): Promise<Draft>;
  get(requestId: string): Draft;
};
const id = t.String({ pattern: "^[a-zA-Z0-9_-]{8,64}$" });

function receipt(draft: Draft) {
  const { request_id, status, preview_status, expires_at, message_url } = draft;
  return { request_id, status, preview_status, expires_at, message_url };
}

export function announcementDraftsRoute(handlers: Handlers) {
  return new Elysia({ strictPath: true })
    .post("/announcement-drafts", async ({ body }) => receipt(await handlers.prepare(body)), {
      body: t.Object({
        request_id: id, text: t.String({ minLength: 1, maxLength: 1900 }),
        product: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
        role_id: t.Optional(t.String({ pattern: "^\\d{17,20}$" }))
      }, { additionalProperties: false })
    })
    .get("/announcement-drafts", ({ query }) => receipt(handlers.get(query.request_id)), {
      query: t.Object({ request_id: id }, { additionalProperties: false })
    });
}
