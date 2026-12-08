import { ConvexError, v } from "convex/values";

import { api } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { mutation, type MutationCtx } from "./_generated/server.js";
import { jsonValue } from "./validators.js";

/** Default number of rows deleted per `purge` / prune batch before rescheduling. */
const DEFAULT_PURGE_BATCH = 256;
const MAX_PURGE_BATCH = 500;
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
/** Write-path cap on `subjectRef`, `type` and `actorRef`, in UTF-16 code units (`.length`). */
const MAX_REF_LENGTH = 512;

function validateBatch(batch: number): void {
  if (
    !Number.isFinite(batch) ||
    !Number.isInteger(batch) ||
    batch < 1 ||
    batch > MAX_PURGE_BATCH
  ) {
    throw new ConvexError({
      code: "INVALID_BATCH",
      message: `batch must be an integer between 1 and ${MAX_PURGE_BATCH}`,
    });
  }
}

/**
 * One `[name, value]` identifier to check. Callers pass an ordered list because the
 * error names the first bad field, so the order is part of the behavior.
 */
type Field = readonly [name: string, value: string | undefined];

function validateIdempotencyKey(key: string | undefined): void {
  if (
    key !== undefined &&
    (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH)
  ) {
    throw new ConvexError({
      code: "INVALID_IDEMPOTENCY_KEY",
      message: `idempotencyKey must be between 1 and ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    });
  }
}

/** The id of the subject's event already recorded under `idempotencyKey`, or `null`. */
async function findByIdempotencyKey(
  ctx: MutationCtx,
  subjectRef: string,
  idempotencyKey: string,
): Promise<Id<"events"> | null> {
  const existing = await ctx.db
    .query("events")
    .withIndex("by_subject_idempotency", (q) =>
      q.eq("subjectRef", subjectRef).eq("idempotencyKey", idempotencyKey),
    )
    .unique();
  return existing?._id ?? null;
}

/** Reject empty identifiers: an empty ref or type would store a meaningless ledger row. */
function assertNonEmpty(fields: readonly Field[]): void {
  for (const [name, value] of fields) {
    if (value === "") {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: `${name} must be non-empty`,
      });
    }
  }
}

/**
 * Reject over-long identifiers on `record` only. Reads and `purge` stay uncapped so rows an
 * older version stored with a longer value remain readable, countable and purgeable.
 */
function assertMaxRefLength(fields: readonly Field[]): void {
  for (const [name, value] of fields) {
    if (value !== undefined && value.length > MAX_REF_LENGTH) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: `${name} must be at most ${MAX_REF_LENGTH} characters`,
      });
    }
  }
}

export const record = mutation({
  args: {
    actorRef: v.optional(v.string()),
    idempotencyKey: v.optional(v.string()),
    metadata: v.optional(jsonValue),
    subjectRef: v.string(),
    type: v.string(),
  },
  handler: async (ctx, args) => {
    const references: readonly Field[] = [
      ["subjectRef", args.subjectRef],
      ["type", args.type],
      ["actorRef", args.actorRef],
    ];
    assertNonEmpty(references);
    assertMaxRefLength(references);
    validateIdempotencyKey(args.idempotencyKey);
    if (args.idempotencyKey !== undefined) {
      const existing = await findByIdempotencyKey(
        ctx,
        args.subjectRef,
        args.idempotencyKey,
      );
      if (existing !== null) return existing;
    }
    return await ctx.db.insert("events", {
      ...(args.actorRef === undefined ? {} : { actorRef: args.actorRef }),
      createdAt: Date.now(),
      ...(args.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: args.idempotencyKey }),
      ...(args.metadata === undefined ? {} : { metadata: args.metadata }),
      subjectRef: args.subjectRef,
      type: args.type,
    });
  },
  returns: v.id("events"),
});

/**
 * Delete a batch of a subject's events, oldest-first, rescheduling itself until
 * fewer than `batch` rows remain. Idempotent and at-least-once safe: a redelivery
 * deletes the next (or zero) batch. Returns the count deleted this batch.
 */
export const purge = mutation({
  args: {
    batch: v.optional(v.number()),
    before: v.optional(v.number()),
    subjectRef: v.string(),
  },
  handler: async (ctx, args) => {
    assertNonEmpty([["subjectRef", args.subjectRef]]);
    const before = args.before;
    const batch = args.batch ?? DEFAULT_PURGE_BATCH;
    validateBatch(batch);
    if (before !== undefined && !Number.isFinite(before)) {
      throw new ConvexError({
        code: "INVALID_BEFORE",
        message: "before must be finite",
      });
    }
    const rows = await ctx.db
      .query("events")
      .withIndex("by_subject", (q) => {
        const scoped = q.eq("subjectRef", args.subjectRef);
        return before === undefined ? scoped : scoped.lt("createdAt", before);
      })
      .take(batch);
    for (const row of rows) {
      await ctx.db.delete("events", row._id);
    }
    if (rows.length === batch) {
      await ctx.scheduler.runAfter(0, api.mutations.purge, {
        batch,
        ...(before === undefined ? {} : { before }),
        subjectRef: args.subjectRef,
      });
    }
    return rows.length;
  },
  returns: v.number(),
});

/** Set (or clear) the singleton retention window the daily cron prunes against. */
export const configure = mutation({
  args: { retentionMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    if (
      args.retentionMs !== undefined &&
      !(args.retentionMs >= 0 && Number.isFinite(args.retentionMs))
    ) {
      throw new ConvexError({
        code: "INVALID_RETENTION",
        message: "retentionMs must be a non-negative finite number",
      });
    }
    const existing = await ctx.db.query("config").first();
    await (existing === null
      ? ctx.db.insert(
          "config",
          args.retentionMs === undefined
            ? {}
            : { retentionMs: args.retentionMs },
        )
      : ctx.db.patch("config", existing._id, {
          retentionMs: args.retentionMs,
        }));
    return null;
  },
  returns: v.null(),
});

/**
 * Prune a batch of events older than the configured retention window across all
 * subjects, rescheduling until short. The component's daily cron calls this; the
 * host may also trigger a manual sweep. No config (or no `retentionMs`) ⇒ no-op.
 * Idempotent and at-least-once safe: a redelivery prunes the next/zero batch.
 */
export const pruneExpired = mutation({
  args: { batch: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const cfg = await ctx.db.query("config").first();
    const retentionMs = cfg?.retentionMs;
    if (retentionMs === undefined) {
      return 0;
    }
    const batch = args.batch ?? DEFAULT_PURGE_BATCH;
    validateBatch(batch);
    const cutoff = Date.now() - retentionMs;
    const rows = await ctx.db
      .query("events")
      .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoff))
      .take(batch);
    for (const row of rows) {
      await ctx.db.delete("events", row._id);
    }
    if (rows.length === batch) {
      await ctx.scheduler.runAfter(0, api.mutations.pruneExpired, { batch });
    }
    return rows.length;
  },
  returns: v.number(),
});
