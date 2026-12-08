/** Public TypeScript surface for the events client. */

/**
 * A stored event, as returned by {@link Events.list} / {@link Events.paginate}.
 * `TMeta` is the host's metadata type. `metadata` is optional: a record made
 * without it round-trips as `undefined`, so the shape never lies to a host whose
 * `TMeta` is non-nullable.
 */

// eslint-disable-next-line unicorn/prevent-abbreviations, @typescript-eslint/consistent-type-definitions -- published name and interface form; changing either would break consumers
export interface EventDoc<TMeta = unknown> {
  _creationTime: number;
  _id: string;
  /** Opaque host-owned actor that caused the event, if any. */
  actorRef?: string;
  /** Creation time (ms since epoch), stamped by the component with `Date.now()` when recorded; the ledger's sort key. */
  createdAt: number;
  /** Host-owned payload. Opaque to the component; typed as `TMeta` for the host. Omitted when the event was recorded without metadata. */
  metadata?: TMeta;
  /** Opaque host-owned subject this event belongs to. */
  subjectRef: string;
  /** Host-defined event type / verb (e.g. `"created"`, `"login"`). */
  type: string;
}

/** One page of events, as returned by {@link Events.paginate}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface EventPage<TMeta = unknown> {
  continueCursor: string;
  isDone: boolean;
  page: EventDoc<TMeta>[];
  pageStatus?: "SplitRecommended" | "SplitRequired" | null;
  splitCursor?: null | string;
}

/** A capped count, as returned by {@link Events.count}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface CountResult {
  /** Number of matching events, capped at the scan bound. */
  count: number;
  /** `false` when more events exist than the scan bound (so `count` is the bound). */
  isExact: boolean;
}

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, which this change keeps identical
/**
 * Validate (or parse) a host metadata payload at the `record` boundary. Return
 * the value to store (optionally transformed); throw to reject. Lets a host with
 * a non-`unknown` `TMeta` enforce its own shape without the component knowing it.
 */
export type MetadataValidator<TMeta> = (metadata: TMeta) => TMeta;

/** Construction options for the {@link Events} client. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface EventsOptions<TMeta = unknown> {
  /** If set, `record` rejects any `type` not in this allow-list. Default: freeform. */
  allowedTypes?: readonly string[];
  /** Page size applied when a `list` call omits `limit`. Default `50`. */
  defaultLimit?: number;
  /** Scan bound applied when a `count` call omits `maxCount`. Default `1000`. */
  defaultMaxCount?: number;
  /** Max serialized byte size of `metadata`. `record` rejects larger. Default: unbounded. */
  maxMetadataBytes?: number;
  /**
   * Max length of an event `type`. `record` rejects longer. Default: no client limit. The
   * component caps `type` at 512 on `record`, so a value above 512 has no effect.
   */
  maxTypeLength?: number;
  /** Host-supplied validator/parser run on `metadata` at the `record` boundary. */
  metadataValidator?: MetadataValidator<TMeta>;
}
