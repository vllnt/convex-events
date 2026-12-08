import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import { jsonValue } from "./validators.js";

/**
 * Sandboxed tables — the activity ledger's own concern. `subjectRef` and
 * `actorRef` are opaque host-owned references (never assume their shape).
 * Events are append-only; ordering is by `createdAt`, stamped by the component with
 * `Date.now()` when recorded.
 */
export default defineSchema({
  /**
   * Singleton retention config, written by the host via `configure`. The daily
   * cron reads it to prune events older than `retentionMs`; absent ⇒ no-op.
   */
  config: defineTable({
    retentionMs: v.optional(v.number()),
  }),
  events: defineTable({
    actorRef: v.optional(v.string()),
    createdAt: v.number(),
    idempotencyKey: v.optional(v.string()),
    metadata: v.optional(jsonValue),
    subjectRef: v.string(),
    type: v.string(),
  })
    .index("by_subject", ["subjectRef", "createdAt"])
    .index("by_subject_idempotency", ["subjectRef", "idempotencyKey"])
    .index("by_subject_type", ["subjectRef", "type", "createdAt"])
    .index("by_createdAt", ["createdAt"]),
});
