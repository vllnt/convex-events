import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
  PaginationOptions,
} from "convex/server";
import { convexToJson, type Value } from "convex/values";

import {
  DEFAULT_LIMIT,
  DEFAULT_MAX_COUNT,
  EVENT_ERROR_CODES,
  EventValidationError,
} from "../shared.js";

import type {
  CountResult,
  // eslint-disable-next-line unicorn/prevent-abbreviations -- published type name; the emitted .d.ts keeps importing it under this name
  EventDoc,
  EventPage,
  EventsOptions,
  MetadataValidator,
} from "./types.js";

/**
 * The events component's function references, as exposed on the host via
 * `components.events`. Generic over the host's metadata type `TMeta`.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface EventsComponent<TMeta = unknown> {
  mutations: {
    configure: FunctionReference<
      "mutation",
      "internal",
      { retentionMs?: number },
      null
    >;
    pruneExpired: FunctionReference<
      "mutation",
      "internal",
      { batch?: number },
      number
    >;
    purge: FunctionReference<
      "mutation",
      "internal",
      { batch?: number; before?: number; subjectRef: string },
      number
    >;
    record: FunctionReference<
      "mutation",
      "internal",
      {
        actorRef?: string;
        idempotencyKey?: string;
        metadata?: TMeta;
        subjectRef: string;
        type: string;
      },
      string
    >;
  };
  queries: {
    count: FunctionReference<
      "query",
      "internal",
      { maxCount?: number; subjectRef: string; type?: string },
      CountResult
    >;
    list: FunctionReference<
      "query",
      "internal",
      { limit: number; since?: number; subjectRef: string; type?: string },
      EventDoc<TMeta>[]
    >;
    listPaginated: FunctionReference<
      "query",
      "internal",
      {
        paginationOpts: PaginationOptions;
        since?: number;
        subjectRef: string;
        type?: string;
      },
      EventPage<TMeta>
    >;
  };
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
interface RunQueryCtx {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name is emitted into the published .d.ts
  runQuery<Q extends FunctionReference<"query", "internal">>(
    reference: Q,
    args: FunctionArgs<Q>,
  ): Promise<FunctionReturnType<Q>>;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
interface RunMutationCtx {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name is emitted into the published .d.ts
  runMutation<M extends FunctionReference<"mutation", "internal">>(
    reference: M,
    args: FunctionArgs<M>,
  ): Promise<FunctionReturnType<M>>;
}

/**
 * Serialized byte size of a defined value (UTF-8 of its Convex JSON form, so
 * `ArrayBuffer` bytes count as base64 and a `bigint` as `{"$integer": ...}`),
 * for the `maxMetadataBytes` guard. Only ever called with non-`undefined` metadata.
 */
function byteSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(convexToJson(value as Value)))
    .length;
}

/**
 * Run the host's metadata validator, turning any throw into an
 * {@link EventValidationError} with the `METADATA_INVALID` code.
 */
function validateMetadata<TMeta>(
  validator: MetadataValidator<TMeta>,
  metadata: TMeta,
): TMeta {
  try {
    return validator(metadata);
  } catch (error) {
    throw new EventValidationError(
      EVENT_ERROR_CODES.METADATA_INVALID,
      error instanceof Error ? error.message : "metadata validation failed",
    );
  }
}

/**
 * Consumer-facing client for the append-only per-subject activity feed. The
 * host owns meaning and auth; it passes opaque `subjectRef` / `actorRef` refs
 * and a host-typed `metadata` payload (typed here as `TMeta`).
 *
 * @see https://oss.vllnt.com/packages/convex-events
 */
export class Events<TMeta = unknown> {
  private readonly defaultLimit: number;
  private readonly defaultMaxCount: number;
  private readonly allowedTypes?: ReadonlySet<string>;
  private readonly maxTypeLength?: number;
  private readonly maxMetadataBytes?: number;
  private readonly metadataValidator?: MetadataValidator<TMeta>;

  constructor(
    private readonly component: EventsComponent<TMeta>,
    options: EventsOptions<TMeta> = {},
  ) {
    this.defaultLimit = options.defaultLimit ?? DEFAULT_LIMIT;
    this.defaultMaxCount = options.defaultMaxCount ?? DEFAULT_MAX_COUNT;
    if (options.allowedTypes) {
      this.allowedTypes = new Set(options.allowedTypes);
    }
    if (options.maxTypeLength !== undefined) {
      this.maxTypeLength = options.maxTypeLength;
    }
    if (options.maxMetadataBytes !== undefined) {
      this.maxMetadataBytes = options.maxMetadataBytes;
    }
    if (options.metadataValidator) {
      this.metadataValidator = options.metadataValidator;
    }
  }

  /**
   * Apply the configured client-boundary guards to one `record` call.
   * Returns the (possibly transformed) metadata to store; throws an
   * {@link EventValidationError} on rejection.
   */
  private guard(type: string, metadata?: TMeta): TMeta | undefined {
    if (this.allowedTypes && !this.allowedTypes.has(type)) {
      throw new EventValidationError(
        EVENT_ERROR_CODES.TYPE_NOT_ALLOWED,
        `event type "${type}" is not in the allowed set`,
      );
    }
    if (this.maxTypeLength !== undefined && type.length > this.maxTypeLength) {
      throw new EventValidationError(
        EVENT_ERROR_CODES.TYPE_TOO_LONG,
        `event type exceeds maxTypeLength (${this.maxTypeLength})`,
      );
    }
    const next =
      metadata !== undefined && this.metadataValidator
        ? validateMetadata(this.metadataValidator, metadata)
        : metadata;
    if (
      this.maxMetadataBytes !== undefined &&
      next !== undefined &&
      byteSize(next) > this.maxMetadataBytes
    ) {
      throw new EventValidationError(
        EVENT_ERROR_CODES.METADATA_TOO_LARGE,
        `metadata exceeds maxMetadataBytes (${this.maxMetadataBytes})`,
      );
    }
    return next;
  }

  /**
   * Append an event of `type` for `subjectRef`. Returns the new event id.
   * Applies the configured boundary guards (`allowedTypes`, `maxTypeLength`,
   * `metadataValidator`, `maxMetadataBytes`, in that order) before writing. A rejection
   * rejects the returned promise with an {@link EventValidationError}; it never throws
   * synchronously, so `.catch()` and `Promise.allSettled` see it.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  async record(
    ctx: RunMutationCtx,
    subjectRef: string,
    type: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts
    opts: {
      actorRef?: string;
      idempotencyKey?: string;
      metadata?: TMeta;
    } = {},
  ): Promise<string> {
    const metadata = this.guard(type, opts.metadata);
    return ctx.runMutation(this.component.mutations.record, {
      ...(opts.actorRef === undefined ? {} : { actorRef: opts.actorRef }),
      ...(opts.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: opts.idempotencyKey }),
      ...(metadata === undefined ? {} : { metadata }),
      subjectRef,
      type,
    });
  }

  /** List events for `subjectRef`, newest-first. Filter by `type` / `since`; `limit` defaults to the client's `defaultLimit`. */
  list(
    ctx: RunQueryCtx,
    subjectRef: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts
    opts: { limit?: number; since?: number; type?: string } = {},
  ): Promise<EventDoc<TMeta>[]> {
    return ctx.runQuery(this.component.queries.list, {
      limit: opts.limit ?? this.defaultLimit,
      ...(opts.since === undefined ? {} : { since: opts.since }),
      subjectRef,
      ...(opts.type === undefined ? {} : { type: opts.type }),
    });
  }

  /**
   * Cursor-paginated feed for `subjectRef`, newest-first, honoring the same
   * `type` / `since` filters as {@link Events.list}. Returns Convex's
   * `{ page, isDone, continueCursor }` so a host can page past any `limit`.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  paginate(
    ctx: RunQueryCtx,
    subjectRef: string,
    paginationOpts: PaginationOptions,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts
    opts: { since?: number; type?: string } = {},
  ): Promise<EventPage<TMeta>> {
    return ctx.runQuery(this.component.queries.listPaginated, {
      paginationOpts,
      ...(opts.since === undefined ? {} : { since: opts.since }),
      subjectRef,
      ...(opts.type === undefined ? {} : { type: opts.type }),
    });
  }

  /**
   * Bounded count for `subjectRef` (optionally one `type`). Scans at most
   * `maxCount + 1` rows (default the client's `defaultMaxCount`); `isExact` is
   * `false` when the feed is larger than the bound.
   */
  count(
    ctx: RunQueryCtx,
    subjectRef: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts
    opts: { maxCount?: number; type?: string } = {},
  ): Promise<CountResult> {
    return ctx.runQuery(this.component.queries.count, {
      maxCount: opts.maxCount ?? this.defaultMaxCount,
      subjectRef,
      ...(opts.type === undefined ? {} : { type: opts.type }),
    });
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, which this change keeps identical
  /**
   * Delete events for `subjectRef` (all, or only those before `before`). Batched
   * and self-rescheduling for large feeds; returns the count deleted in the
   * first batch (the remainder is pruned by scheduled follow-ups).
   */
  purge(
    ctx: RunMutationCtx,
    subjectRef: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts
    opts: { batch?: number; before?: number } = {},
  ): Promise<number> {
    return ctx.runMutation(this.component.mutations.purge, {
      ...(opts.batch === undefined ? {} : { batch: opts.batch }),
      ...(opts.before === undefined ? {} : { before: opts.before }),
      subjectRef,
    });
  }

  /**
   * Set (or clear, with `undefined`) the retention window the component's daily
   * cron prunes against. Without this, the retention sweep is a no-op.
   */
  configure(ctx: RunMutationCtx, retentionMs?: number): Promise<null> {
    return ctx.runMutation(
      this.component.mutations.configure,
      retentionMs === undefined ? {} : { retentionMs },
    );
  }

  /**
   * Manually run the retention sweep (the same work the daily cron performs):
   * prune one batch of events older than the configured window, rescheduling
   * follow-up batches. A no-op until {@link Events.configure} sets a window.
   * Returns the count deleted in the first batch.
   */
  pruneExpired(
    ctx: RunMutationCtx,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts
    opts: { batch?: number } = {},
  ): Promise<number> {
    return ctx.runMutation(this.component.mutations.pruneExpired, {
      ...(opts.batch === undefined ? {} : { batch: opts.batch }),
    });
  }
}

export type { EventErrorCode } from "../shared.js";
export { EVENT_ERROR_CODES, EventValidationError } from "../shared.js";
export {
  type CountResult,
  type EventDoc,
  type EventPage,
  type EventsOptions,
  type MetadataValidator,
} from "./types.js";
