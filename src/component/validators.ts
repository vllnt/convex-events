import { paginationResultValidator } from "convex/server";
import { v } from "convex/values";

/**
 * Opaque host-owned event payload. The component never inspects it.
 * Prefer a host-supplied validator / typed generic on the client class;
 * `jsonValue` is the documented last resort for genuinely arbitrary data.
 */
export const jsonValue = v.any();

/** Shape of a stored event row, as returned by the read queries. */
export const eventDocument = v.object({
  _creationTime: v.number(),
  _id: v.string(),
  actorRef: v.optional(v.string()),
  createdAt: v.number(),
  metadata: v.optional(jsonValue),
  subjectRef: v.string(),
  type: v.string(),
});

/** One page of events, as returned by the paginated read (Convex's pagination shape). */
export const eventPage = paginationResultValidator(eventDocument);

/**
 * A capped count. `isExact` is `false` when the feed has more events than the
 * scan bound, so `count` is the bound rather than the true total.
 */
export const countResult = v.object({
  count: v.number(),
  isExact: v.boolean(),
});
