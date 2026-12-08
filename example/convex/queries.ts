import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import {
  countResult,
  eventDocument,
  eventPage,
} from "../../src/component/validators";

import { components } from "./_generated/api";
import { query } from "./_generated/server";
import { cappedEvents, events } from "./clients";

export const list = query({
  args: {
    limit: v.optional(v.number()),
    since: v.optional(v.number()),
    subjectRef: v.string(),
    type: v.optional(v.string()),
  },
  handler: (ctx, { subjectRef, ...options }) =>
    events.list(ctx, subjectRef, options),
  returns: v.array(eventDocument),
});

export const paginate = query({
  args: {
    paginationOpts: paginationOptsValidator,
    since: v.optional(v.number()),
    subjectRef: v.string(),
    type: v.optional(v.string()),
  },
  handler: (ctx, { paginationOpts, subjectRef, ...options }) =>
    events.paginate(ctx, subjectRef, paginationOpts, options),
  returns: eventPage,
});

export const count = query({
  args: {
    maxCount: v.optional(v.number()),
    subjectRef: v.string(),
    type: v.optional(v.string()),
  },
  handler: (ctx, { subjectRef, ...options }) =>
    events.count(ctx, subjectRef, options),
  returns: countResult,
});

/** Capped-page-size variant — `list` with no `limit` uses the client's `defaultLimit: 1`. */
export const listCapped = query({
  args: { subjectRef: v.string() },
  handler: (ctx, a) => cappedEvents.list(ctx, a.subjectRef),
  returns: v.array(eventDocument),
});

/** Capped count variant — `count` with no `maxCount` uses the client's `defaultMaxCount: 2`. */
export const countCapped = query({
  args: { subjectRef: v.string() },
  handler: (ctx, a) => cappedEvents.count(ctx, a.subjectRef),
  returns: countResult,
});

/**
 * Calls the component `count` query directly with no `maxCount` — exercising the
 * component's own `DEFAULT_MAX_COUNT` fallback (the client always supplies one).
 */
export const countRaw = query({
  args: { subjectRef: v.string() },
  handler: (ctx, a) =>
    ctx.runQuery(components.events.queries.count, { subjectRef: a.subjectRef }),
  returns: countResult,
});
