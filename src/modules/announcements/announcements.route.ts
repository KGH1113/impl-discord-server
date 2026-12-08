import { Elysia, t } from "elysia";
import type { AnnouncementInput } from "./announcements.service";

export function announcementsRoute(publish: (input: AnnouncementInput) => Promise<{ message_url: string }>) {
  return new Elysia({ strictPath: true }).post("/announce", ({ body }) => publish(body), { body: t.Object({
    request_id: t.String({ pattern: "^[a-zA-Z0-9_-]{8,64}$" }),
    text: t.String({ minLength: 1, maxLength: 1900 }),
    role_id: t.Optional(t.String({ pattern: "^\\d{17,20}$" }))
  }, { additionalProperties: false }) });
}
