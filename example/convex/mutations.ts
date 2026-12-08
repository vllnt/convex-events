import { v } from "convex/values";

import { jsonValue } from "../../src/component/validators";

import { mutation } from "./_generated/server";
import { events, guardedEvents, lengthGuardedEvents } from "./clients";

export const record = mutation({
  args: {
    actorRef: v.optional(v.string()),
    idempotencyKey: v.optional(v.string()),
    metadata: v.optional(jsonValue),
    subjectRef: v.string(),
    type: v.string(),
  },
  handler: (ctx, { subjectRef, type, ...options }) =>
    events.record(ctx, subjectRef, type, options),
  returns: v.string(),
});

export const purge = mutation({
  args: {
    batch: v.optional(v.number()),
    before: v.optional(v.number()),
    subjectRef: v.string(),
  },
  handler: (ctx, { subjectRef, ...options }) =>
    events.purge(ctx, subjectRef, options),
  returns: v.number(),
});

export const configure = mutation({
  args: { retentionMs: v.optional(v.number()) },
  handler: (ctx, a) => events.configure(ctx, a.retentionMs),
  returns: v.null(),
});

export const pruneExpired = mutation({
  args: { batch: v.optional(v.number()) },
  handler: (ctx, options) => events.pruneExpired(ctx, options),
  returns: v.number(),
});

/** Guarded record — routes through the guarded client so the boundary guards fire. */
export const recordGuarded = mutation({
  args: {
    metadata: v.optional(jsonValue),
    subjectRef: v.string(),
    type: v.string(),
  },
  handler: (ctx, a) =>
    guardedEvents.record(ctx, a.subjectRef, a.type, { metadata: a.metadata }),
  returns: v.string(),
});

/** Length-guarded record — exercises the standalone `maxTypeLength` branch. */
export const recordLengthGuarded = mutation({
  args: { subjectRef: v.string(), type: v.string() },
  handler: (ctx, a) => lengthGuardedEvents.record(ctx, a.subjectRef, a.type),
  returns: v.string(),
});
