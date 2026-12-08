import { Elysia, t } from "elysia";
import { HttpError } from "../support/queue.service";
import type { SearchScope } from "./search.service";

export function searchRoute(search: (scope: SearchScope, query: string) => Promise<unknown>) {
  return new Elysia({ strictPath: true }).get("/search", ({ query }) => {
    const term = query.q.trim();
    if (term.length < 2) throw new HttpError(400, "Search needs at least two characters");
    return search(query.scope, term);
  }, { query: t.Object({
    q: t.String({ minLength: 2, maxLength: 200 }),
    scope: t.Union([t.Literal("help"), t.Literal("qna")])
  }, { additionalProperties: false }) });
}
