import { convexTest } from "convex-test";
import type { FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { describe, expect, test, vi } from "vitest";
import { api, components } from "./_generated/api";
import schema from "./schema";
import { register } from "../../src/test";
import {
  Events,
  EventValidationError,
  EVENT_ERROR_CODES,
  type EventErrorCode,
  type EventsComponent,
} from "../../src/client/index.js";
import crons from "../../src/component/crons";
import componentSchema from "../../src/component/schema";
import { api as componentApi } from "../../src/component/_generated/api";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}

/** Real delay so successive `record` calls get distinct `Date.now()` stamps. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 2));
}

/** Record `n` events for `subject`, draining scheduled work between writes. */
async function seed(
  t: ReturnType<typeof setup>,
  subject: string,
  n: number,
  type = "t",
): Promise<void> {
  for (let i = 0; i < n; i++) {
    await t.mutation(api.example.record, { subjectRef: subject, type });
  }
}

/** A default client on the example mount, for bulk seeding inside one `t.run` transaction. */
const bulkEvents = new Events(components.events);

/** Record `n` events for `subject` in a single transaction (fast for large feeds). */
async function bulkSeed(
  t: ReturnType<typeof setup>,
  subject: string,
  n: number,
): Promise<void> {
  await t.run(async (ctx) => {
    for (let i = 0; i < n; i++) {
      await bulkEvents.record(ctx, subject, "t");
    }
  });
}

/** Settle `promise` and return what it rejected with (or `undefined` if it resolved). */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** Assert `promise` rejects with a component `ConvexError` whose `data.code` is exactly `code`. */
async function expectConvexCode(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  const error = await rejectionOf(promise);
  expect(error).toBeInstanceOf(ConvexError);
  expect(error).toMatchObject({ data: { code } });
}

/** Assert `promise` rejects with a client-boundary `EventValidationError` of exactly `code`. */
async function expectGuardCode(
  promise: Promise<unknown>,
  code: EventErrorCode,
): Promise<void> {
  const error = await rejectionOf(promise);
  expect(error).toBeInstanceOf(EventValidationError);
  expect(error).toMatchObject({ code });
}

describe("events — record / list", () => {
  test("an idempotency key replays the original event id within one subject", async () => {
    const t = setup();
    const first = await t.mutation(api.example.record, {
      subjectRef: "s",
      type: "created",
      idempotencyKey: "request-1",
    });
    const replay = await t.mutation(api.example.record, {
      subjectRef: "s",
      type: "different-payload-is-not-rewritten",
      idempotencyKey: "request-1",
    });
    const otherSubject = await t.mutation(api.example.record, {
      subjectRef: "other",
      type: "created",
      idempotencyKey: "request-1",
    });
    expect(replay).toBe(first);
    expect(otherSubject).not.toBe(first);
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 1,
      isExact: true,
    });
    const [event] = await t.query(api.example.list, { subjectRef: "s" });
    expect(event).not.toHaveProperty("idempotencyKey");
    const page = await t.query(api.example.paginate, {
      subjectRef: "s",
      paginationOpts: { cursor: null, numItems: 1 },
    });
    expect(page.page[0]).not.toHaveProperty("idempotencyKey");
  });

  test.each(["", "x".repeat(257)])("rejects invalid idempotency key length", async (idempotencyKey) => {
    const t = setup();
    await expectConvexCode(
      t.mutation(api.example.record, {
        subjectRef: "s",
        type: "created",
        idempotencyKey,
      }),
      "INVALID_IDEMPOTENCY_KEY",
    );
  });

  test.each([1, 256])(
    "accepts an idempotency key of exactly %i chars, and after purge the key writes a new event",
    async (length) => {
      const t = setup();
      const idempotencyKey = "k".repeat(length);
      const first = await t.mutation(api.example.record, {
        subjectRef: "s",
        type: "created",
        idempotencyKey,
      });
      expect(
        await t.mutation(api.example.record, { subjectRef: "s", type: "created", idempotencyKey }),
      ).toBe(first);
      expect(await t.mutation(api.example.purge, { subjectRef: "s" })).toBe(1);
      const second = await t.mutation(api.example.record, {
        subjectRef: "s",
        type: "created",
        idempotencyKey,
      });
      expect(second).not.toBe(first);
      const items = await t.query(api.example.list, { subjectRef: "s" });
      expect(items.map((item) => item._id)).toEqual([second]);
    },
  );

  test("record then list round-trips, newest-first (happy path)", async () => {
    const t = setup();
    const id1 = await t.mutation(api.example.record, {
      subjectRef: "subj_1",
      type: "created",
      actorRef: "user_1",
      metadata: { note: "first" },
    });
    expect(typeof id1).toBe("string");
    await tick();
    const id2 = await t.mutation(api.example.record, {
      subjectRef: "subj_1",
      type: "updated",
    });
    expect(typeof id2).toBe("string");

    const items = await t.query(api.example.list, { subjectRef: "subj_1" });
    expect(items).toHaveLength(2);
    expect(items[0]!._id).toBe(id2);
    expect(items[0]!.type).toBe("updated");
    expect(items[0]!.actorRef).toBeUndefined();
    expect(items[1]!._id).toBe(id1);
    expect(items[1]!.actorRef).toBe("user_1");
    expect(items[1]!.metadata).toEqual({ note: "first" });
  });

  test("omitted metadata round-trips as absent — shape stays honest (edge)", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "t" });
    const [item] = await t.query(api.example.list, { subjectRef: "s" });
    // recorded without metadata → field absent (undefined), never a fake Meta shape
    expect(item!.metadata).toBeUndefined();
    expect("metadata" in item!).toBe(false);
  });

  test("list / count for an unknown subject are empty (edge: empty)", async () => {
    const t = setup();
    expect(await t.query(api.example.list, { subjectRef: "ghost" })).toEqual([]);
    expect(await t.query(api.example.count, { subjectRef: "ghost" })).toEqual({
      count: 0,
      isExact: true,
    });
  });

  test("list honors the limit argument", async () => {
    const t = setup();
    await seed(t, "s", 3);
    const items = await t.query(api.example.list, { subjectRef: "s", limit: 2 });
    expect(items).toHaveLength(2);
  });

  test("type filter narrows list + count to one verb", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "login" });
    await t.mutation(api.example.record, { subjectRef: "s", type: "login" });
    await t.mutation(api.example.record, { subjectRef: "s", type: "logout" });

    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 3,
      isExact: true,
    });
    expect(
      await t.query(api.example.count, { subjectRef: "s", type: "login" }),
    ).toEqual({ count: 2, isExact: true });

    const logins = await t.query(api.example.list, {
      subjectRef: "s",
      type: "login",
    });
    expect(logins).toHaveLength(2);
    expect(logins.every((e) => e.type === "login")).toBe(true);
  });

  test("since filter excludes older events (both indexes)", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "a" });
    await tick();
    await t.mutation(api.example.record, { subjectRef: "s", type: "a" });
    const all = await t.query(api.example.list, { subjectRef: "s" });
    expect(all).toHaveLength(2);
    const cutoff = all[0]!.createdAt;

    const recent = await t.query(api.example.list, {
      subjectRef: "s",
      since: cutoff,
    });
    expect(recent).toHaveLength(1);
    expect(recent[0]!.createdAt).toBeGreaterThanOrEqual(cutoff);

    const recentTyped = await t.query(api.example.list, {
      subjectRef: "s",
      type: "a",
      since: cutoff,
    });
    expect(recentTyped).toHaveLength(1);
  });

  test("scopes by subject — events of one subject do not leak into another", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "a", type: "x" });
    await t.mutation(api.example.record, { subjectRef: "b", type: "x" });
    expect(await t.query(api.example.count, { subjectRef: "a" })).toEqual({
      count: 1,
      isExact: true,
    });
    const aItems = await t.query(api.example.list, { subjectRef: "a" });
    expect(aItems.every((e) => e.subjectRef === "a")).toBe(true);
  });
});

describe("events — paginate (cursor)", () => {
  test("pages a feed across ≥2 pages via continueCursor until isDone", async () => {
    const t = setup();
    await seed(t, "s", 5);

    const first = await t.query(api.example.paginate, {
      subjectRef: "s",
      paginationOpts: { cursor: null, numItems: 2 },
    });
    expect(first.page).toHaveLength(2);
    expect(first.isDone).toBe(false);

    const second = await t.query(api.example.paginate, {
      subjectRef: "s",
      paginationOpts: { cursor: first.continueCursor, numItems: 2 },
    });
    expect(second.page).toHaveLength(2);
    expect(second.isDone).toBe(false);

    const third = await t.query(api.example.paginate, {
      subjectRef: "s",
      paginationOpts: { cursor: second.continueCursor, numItems: 2 },
    });
    expect(third.page).toHaveLength(1);
    expect(third.isDone).toBe(true);

    // five distinct ids paged past the per-call numItems of 2
    const ids = [...first.page, ...second.page, ...third.page].map((e) => e._id);
    expect(new Set(ids).size).toBe(5);
  });

  test("pages are newest-first by createdAt across page boundaries", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const recorded: string[] = [];
      for (let i = 0; i < 5; i++) {
        recorded.push(await t.mutation(api.example.record, { subjectRef: "s", type: "t" }));
        vi.advanceTimersByTime(10);
      }
      const pages = [];
      let cursor: string | null = null;
      let isDone = false;
      while (!isDone) {
        const result: FunctionReturnType<typeof api.example.paginate> = await t.query(api.example.paginate, {
          subjectRef: "s",
          paginationOpts: { cursor, numItems: 2 },
        });
        pages.push(...result.page);
        cursor = result.continueCursor;
        isDone = result.isDone;
      }
      expect(pages.map((e) => e._id)).toEqual([...recorded].reverse());
      const stamps = pages.map((e) => e.createdAt);
      expect(stamps).toEqual([...stamps].sort((a, b) => b - a));
      expect(new Set(stamps).size).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  test("paginate honors the type + since filters (typed index path)", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "a" });
    await tick();
    await t.mutation(api.example.record, { subjectRef: "s", type: "a" });
    await t.mutation(api.example.record, { subjectRef: "s", type: "b" });
    const all = await t.query(api.example.list, { subjectRef: "s", type: "a" });
    const cutoff = all[0]!.createdAt;

    const typed = await t.query(api.example.paginate, {
      subjectRef: "s",
      type: "a",
      since: cutoff,
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(typed.page).toHaveLength(1);
    expect(typed.page[0]!.type).toBe("a");
    expect(typed.isDone).toBe(true);
  });

  test("paginate untyped with `since` excludes older events (untyped+since branch)", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "a" });
    await tick();
    await t.mutation(api.example.record, { subjectRef: "s", type: "b" });
    const all = await t.query(api.example.list, { subjectRef: "s" });
    const cutoff = all[0]!.createdAt;

    const recent = await t.query(api.example.paginate, {
      subjectRef: "s",
      since: cutoff,
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(recent.page).toHaveLength(1);
    expect(recent.page[0]!.createdAt).toBeGreaterThanOrEqual(cutoff);
    expect(recent.isDone).toBe(true);
  });

  test("paginate typed with no `since` returns every event of the type (typed no-since branch)", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "a" });
    await t.mutation(api.example.record, { subjectRef: "s", type: "a" });
    await t.mutation(api.example.record, { subjectRef: "s", type: "b" });

    const typed = await t.query(api.example.paginate, {
      subjectRef: "s",
      type: "a",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(typed.page).toHaveLength(2);
    expect(typed.page.every((e) => e.type === "a")).toBe(true);
    expect(typed.isDone).toBe(true);
  });
});

describe("events — count (bounded)", () => {
  test("count caps at maxCount and reports isExact:false past the bound", async () => {
    const t = setup();
    await seed(t, "s", 3);
    // exact when under the bound
    expect(
      await t.query(api.example.count, { subjectRef: "s", maxCount: 5 }),
    ).toEqual({ count: 3, isExact: true });
    // capped when the feed exceeds the bound
    expect(
      await t.query(api.example.count, { subjectRef: "s", maxCount: 2 }),
    ).toEqual({ count: 2, isExact: false });
  });

  test("count filters by type (by_subject_type path)", async () => {
    const t = setup();
    await seed(t, "s", 2);
    await t.mutation(api.example.record, { subjectRef: "s", type: "login" });
    expect(
      await t.query(api.example.count, { subjectRef: "s", type: "login", maxCount: 10 }),
    ).toEqual({ count: 1, isExact: true });
    // capped + typed exercises the by_subject_type branch under the bound too
    expect(
      await t.query(api.example.count, { subjectRef: "s", type: "login", maxCount: 0 }),
    ).toEqual({ count: 0, isExact: false });
  });

  test("capped client default maxCount bounds an unbounded count", async () => {
    const t = setup();
    await seed(t, "s", 3);
    // cappedEvents.defaultMaxCount = 2 → capped, isExact false
    expect(await t.query(api.example.countCapped, { subjectRef: "s" })).toEqual({
      count: 2,
      isExact: false,
    });
  });

  test("component count falls back to its own DEFAULT_MAX_COUNT with no maxCount", async () => {
    const t = setup();
    await seed(t, "s", 3);
    // countRaw calls the component query directly with no maxCount → exact under the default bound
    expect(await t.query(api.example.countRaw, { subjectRef: "s" })).toEqual({
      count: 3,
      isExact: true,
    });
  });
});

describe("events — purge (batched)", () => {
  test("purge-all deletes every event for the subject and returns the count", async () => {
    const t = setup();
    await seed(t, "s", 2);
    const deleted = await t.mutation(api.example.purge, { subjectRef: "s" });
    expect(deleted).toBe(2);
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 0,
      isExact: true,
    });
  });

  test("purge-before deletes only events older than the cutoff", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "t" });
    await tick();
    await t.mutation(api.example.record, { subjectRef: "s", type: "t" });
    const all = await t.query(api.example.list, { subjectRef: "s" });
    const cutoff = all[0]!.createdAt;

    const deleted = await t.mutation(api.example.purge, {
      subjectRef: "s",
      before: cutoff,
    });
    expect(deleted).toBe(1);
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 1,
      isExact: true,
    });
  });

  test("purge of an empty subject is a no-op returning 0 (edge)", async () => {
    const t = setup();
    expect(await t.mutation(api.example.purge, { subjectRef: "ghost" })).toBe(0);
  });

  test("batched purge drains a feed larger than one batch via self-reschedule", async () => {
    // Fake timers from the top so the self-rescheduled batches are tracked and
    // advanced by `finishAllScheduledFunctions`.
    vi.useFakeTimers();
    try {
      const t = setup();
      await seed(t, "s", 5);
      // batch=2 → first call deletes 2, reschedules follow-up batches until short
      const firstBatch = await t.mutation(api.example.purge, {
        subjectRef: "s",
        batch: 2,
      });
      expect(firstBatch).toBe(2);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
        count: 0,
        isExact: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("purge of subject A leaves subject B untouched", async () => {
    const t = setup();
    await seed(t, "a", 3);
    await seed(t, "b", 2);
    expect(await t.mutation(api.example.purge, { subjectRef: "a" })).toBe(3);
    expect(await t.query(api.example.count, { subjectRef: "a" })).toEqual({
      count: 0,
      isExact: true,
    });
    const bItems = await t.query(api.example.list, { subjectRef: "b" });
    expect(bItems).toHaveLength(2);
    expect(bItems.every((e) => e.subjectRef === "b")).toBe(true);
  });

  test("batched purge with `before` drains only older rows across batches and keeps newer ones", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await seed(t, "s", 5);
      vi.advanceTimersByTime(100);
      const newerAt = Date.now();
      await seed(t, "s", 2);
      const firstBatch = await t.mutation(api.example.purge, {
        subjectRef: "s",
        before: newerAt,
        batch: 2,
      });
      expect(firstBatch).toBe(2);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const remaining = await t.query(api.example.list, { subjectRef: "s" });
      expect(remaining).toHaveLength(2);
      expect(remaining.every((e) => e.createdAt === newerAt)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("events — documented maximums are accepted", () => {
  test("list limit 1000, paginate numItems 1000 and count maxCount 1000 are accepted", async () => {
    const t = setup();
    await seed(t, "s", 2);
    expect(await t.query(api.example.list, { subjectRef: "s", limit: 1000 })).toHaveLength(2);
    const page = await t.query(api.example.paginate, {
      subjectRef: "s",
      paginationOpts: { cursor: null, numItems: 1000 },
    });
    expect(page.page).toHaveLength(2);
    expect(page.isDone).toBe(true);
    expect(await t.query(api.example.count, { subjectRef: "s", maxCount: 1000 })).toEqual({
      count: 2,
      isExact: true,
    });
  });

  test("purge batch 500 is accepted", async () => {
    const t = setup();
    await seed(t, "s", 2);
    expect(await t.mutation(api.example.purge, { subjectRef: "s", batch: 500 })).toBe(2);
  });

  test("pruneExpired batch 500 is accepted with retention set", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await seed(t, "s", 2);
      vi.advanceTimersByTime(1000);
      await t.mutation(api.example.configure, { retentionMs: 500 });
      expect(await t.mutation(api.example.pruneExpired, { batch: 500 })).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("events — documented defaults", () => {
  test("list with no limit on a default client returns 50 of 51 events", async () => {
    const t = setup();
    await bulkSeed(t, "s", 51);
    expect(await t.query(api.example.list, { subjectRef: "s" })).toHaveLength(50);
  });

  test("count with no maxCount on 1001 rows returns { count: 1000, isExact: false }", async () => {
    const t = setup();
    await bulkSeed(t, "s", 1001);
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 1000,
      isExact: false,
    });
    // the component's own fallback (no maxCount sent at all) uses the same bound
    expect(await t.query(api.example.countRaw, { subjectRef: "s" })).toEqual({
      count: 1000,
      isExact: false,
    });
  });

  test("purge with no batch deletes 256 of 257 rows first, then the follow-up drains the rest", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await bulkSeed(t, "s", 257);
      expect(await t.mutation(api.example.purge, { subjectRef: "s" })).toBe(256);
      // the follow-up batch is only scheduled, not yet run
      expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
        count: 1,
        isExact: true,
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
        count: 0,
        isExact: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("events — mutation input bounds", () => {
  test.each([Number.NaN, 0, -1, 1.5, 501])("purge rejects invalid batch %s", async (batch) => {
    const t = setup();
    await expectConvexCode(
      t.mutation(api.example.purge, { subjectRef: "s", batch }),
      "INVALID_BATCH",
    );
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "purge rejects a non-finite cutoff %s",
    async (before) => {
      const t = setup();
      await expectConvexCode(
        t.mutation(api.example.purge, { subjectRef: "s", before }),
        "INVALID_BEFORE",
      );
    },
  );

  test.each([0, 501, 1.5, Number.NaN])(
    "pruneExpired rejects invalid batch %s after retention is configured",
    async (batch) => {
      const t = setup();
      await t.mutation(api.example.configure, { retentionMs: 1 });
      await expectConvexCode(
        t.mutation(api.example.pruneExpired, { batch }),
        "INVALID_BATCH",
      );
    },
  );

  test("pruneExpired with retention off returns 0 without checking the batch", async () => {
    const t = setup();
    expect(await t.mutation(api.example.pruneExpired, { batch: 0 })).toBe(0);
  });

  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "configure rejects destructive retention %s",
    async (retentionMs) => {
      const t = setup();
      await expectConvexCode(
        t.mutation(api.example.configure, { retentionMs }),
        "INVALID_RETENTION",
      );
    },
  );

  test("configure accepts a zero retention window and it turns retention on, not off", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      expect(await t.mutation(api.example.configure, { retentionMs: 0 })).toBeNull();
      await t.mutation(api.example.record, { subjectRef: "s", type: "t" });
      vi.advanceTimersByTime(1);
      // window 0 → cutoff = now; the event is 1 ms older, so the sweep deletes it
      expect(await t.mutation(api.example.pruneExpired, {})).toBe(1);
      expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
        count: 0,
        isExact: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("events — retention (configure + pruneExpired cron)", () => {
  test("pruneExpired is a no-op until retention is configured", async () => {
    const t = setup();
    await seed(t, "s", 2);
    // not configured → no-op
    expect(await t.mutation(api.example.pruneExpired, {})).toBe(0);
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 2,
      isExact: true,
    });
  });

  test("configured retention prunes events older than the window (batched)", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await seed(t, "s", 5); // stamped at the frozen fake-clock "now"
      // advance the clock so the seeded events fall outside the retention window
      vi.advanceTimersByTime(1000);
      await t.mutation(api.example.configure, { retentionMs: 500 });
      // cutoff = now(+1000) - 500 = now+500; all 5 events (at now+0) are older
      const firstBatch = await t.mutation(api.example.pruneExpired, { batch: 2 });
      expect(firstBatch).toBe(2);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
        count: 0,
        isExact: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("retention keeps events inside the window, and configure can be re-set/cleared", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "t" });
    // huge window → nothing is old enough to prune
    await t.mutation(api.example.configure, { retentionMs: 1_000_000_000 });
    expect(await t.mutation(api.example.pruneExpired, {})).toBe(0);
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 1,
      isExact: true,
    });
    // clearing retention (undefined) → patch path + back to no-op
    await t.mutation(api.example.configure, {});
    expect(await t.mutation(api.example.pruneExpired, {})).toBe(0);
  });

  test("pruneExpired deletes expired events across several subjects", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await seed(t, "a", 2);
      await seed(t, "b", 1);
      await seed(t, "c", 3);
      vi.advanceTimersByTime(1000);
      await t.mutation(api.example.record, { subjectRef: "a", type: "fresh" });
      await t.mutation(api.example.configure, { retentionMs: 500 });
      expect(await t.mutation(api.example.pruneExpired, {})).toBe(6);
      const counts = await Promise.all(
        ["a", "b", "c"].map((subjectRef) => t.query(api.example.count, { subjectRef })),
      );
      expect(counts).toEqual([
        { count: 1, isExact: true },
        { count: 0, isExact: true },
        { count: 0, isExact: true },
      ]);
      const [survivor] = await t.query(api.example.list, { subjectRef: "a" });
      expect(survivor!.type).toBe("fresh");
    } finally {
      vi.useRealTimers();
    }
  });

  test("an event stamped exactly at now - retentionMs survives the sweep (strict <)", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.mutation(api.example.record, { subjectRef: "s", type: "edge" });
      vi.advanceTimersByTime(500);
      await t.mutation(api.example.configure, { retentionMs: 500 });
      // cutoff = createdAt exactly → not strictly older → kept
      expect(await t.mutation(api.example.pruneExpired, {})).toBe(0);
      expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
        count: 1,
        isExact: true,
      });
      // one millisecond later it is strictly older → pruned
      vi.advanceTimersByTime(1);
      expect(await t.mutation(api.example.pruneExpired, {})).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("events — retention cron registration", () => {
  test("prune-expired-events runs pruneExpired daily at 00:00 UTC", () => {
    expect(Object.keys(crons.crons)).toEqual(["prune-expired-events"]);
    expect(crons.crons["prune-expired-events"]).toEqual({
      name: "mutations:pruneExpired",
      args: [{}],
      schedule: { type: "daily", hourUTC: 0, minuteUTC: 0 },
    });
  });
});

describe("events — client guards (boundary rejection)", () => {
  test("guarded record accepts an allowed type and trims metadata (happy)", async () => {
    const t = setup();
    const id = await t.mutation(api.example.recordGuarded, {
      subjectRef: "s",
      type: "created",
      metadata: { note: "  hi  " },
    });
    expect(typeof id).toBe("string");
    const [item] = await t.query(api.example.list, { subjectRef: "s" });
    expect(item!.metadata).toEqual({ note: "hi" }); // validator trimmed
  });

  test("guarded record without metadata skips the validator (happy)", async () => {
    const t = setup();
    const id = await t.mutation(api.example.recordGuarded, {
      subjectRef: "s",
      type: "updated",
    });
    expect(typeof id).toBe("string");
  });

  test("rejects a type outside allowedTypes", async () => {
    const t = setup();
    await expectGuardCode(
      t.mutation(api.example.recordGuarded, { subjectRef: "s", type: "deleted" }),
      EVENT_ERROR_CODES.TYPE_NOT_ALLOWED,
    );
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 0,
      isExact: true,
    });
  });

  test("length-guarded client rejects a type past maxTypeLength (standalone guard)", async () => {
    const t = setup();
    // lengthGuardedEvents has NO allow-list, maxTypeLength 8 → the length guard fires
    await expectGuardCode(
      t.mutation(api.example.recordLengthGuarded, {
        subjectRef: "s",
        type: "way-too-long-type",
      }),
      EVENT_ERROR_CODES.TYPE_TOO_LONG,
    );
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 0,
      isExact: true,
    });
  });

  test("length-guarded client accepts a type within maxTypeLength (happy)", async () => {
    const t = setup();
    const id = await t.mutation(api.example.recordLengthGuarded, {
      subjectRef: "s",
      type: "short",
    });
    expect(typeof id).toBe("string");
  });

  test("maxTypeLength 8 accepts an 8-char type and rejects a 9-char one", async () => {
    const t = setup();
    const id = await t.mutation(api.example.recordLengthGuarded, {
      subjectRef: "s",
      type: "x".repeat(8),
    });
    expect(typeof id).toBe("string");
    await expectGuardCode(
      t.mutation(api.example.recordLengthGuarded, { subjectRef: "s", type: "x".repeat(9) }),
      EVENT_ERROR_CODES.TYPE_TOO_LONG,
    );
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 1,
      isExact: true,
    });
  });

  test("a type failing both allowedTypes and maxTypeLength reports TYPE_NOT_ALLOWED (guard order)", async () => {
    const t = setup();
    // guardedEvents: allowedTypes [created, updated], maxTypeLength 12
    await expectGuardCode(
      t.mutation(api.example.recordGuarded, {
        subjectRef: "s",
        type: "not-allowed-and-too-long",
      }),
      EVENT_ERROR_CODES.TYPE_NOT_ALLOWED,
    );
  });

  test("rejects metadata larger than maxMetadataBytes", async () => {
    const t = setup();
    await expectGuardCode(
      t.mutation(api.example.recordGuarded, {
        subjectRef: "s",
        type: "created",
        metadata: { note: "x".repeat(200) },
      }),
      EVENT_ERROR_CODES.METADATA_TOO_LARGE,
    );
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 0,
      isExact: true,
    });
  });

  test("host metadata validator rejects an invalid payload", async () => {
    const t = setup();
    const error = await rejectionOf(
      t.mutation(api.example.recordGuarded, {
        subjectRef: "s",
        type: "created",
        metadata: { note: "   " },
      }),
    );
    expect(error).toBeInstanceOf(EventValidationError);
    expect(error).toMatchObject({
      code: EVENT_ERROR_CODES.METADATA_INVALID,
      message: "note must not be blank",
    });
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 0,
      isExact: true,
    });
  });

  test("metadata over the cap before the validator trims it, and under it after, is accepted", async () => {
    const t = setup();
    // `{"note":"…"}` wraps the note in 11 bytes; 53 bytes of payload = the 64-byte cap
    const note = "x".repeat(53);
    const padded = `${" ".repeat(20)}${note}${" ".repeat(20)}`;
    expect(new TextEncoder().encode(JSON.stringify({ note: padded })).length).toBeGreaterThan(64);
    await t.mutation(api.example.recordGuarded, {
      subjectRef: "s",
      type: "created",
      metadata: { note: padded },
    });
    const [item] = await t.query(api.example.list, { subjectRef: "s" });
    expect(item!.metadata).toEqual({ note });
  });

  test("maxMetadataBytes measures UTF-8 bytes, not string length (multi-byte é)", async () => {
    const t = setup();
    // "é" is 1 UTF-16 unit but 2 UTF-8 bytes. 11 wrapper bytes + 2 * n.
    const fits = { note: "é".repeat(26) }; // 63 bytes, 37 chars
    const tooBig = { note: "é".repeat(27) }; // 65 bytes, only 38 chars
    expect(JSON.stringify(tooBig).length).toBeLessThan(64);
    const id = await t.mutation(api.example.recordGuarded, {
      subjectRef: "s",
      type: "created",
      metadata: fits,
    });
    expect(typeof id).toBe("string");
    await expectGuardCode(
      t.mutation(api.example.recordGuarded, { subjectRef: "s", type: "created", metadata: tooBig }),
      EVENT_ERROR_CODES.METADATA_TOO_LARGE,
    );
    expect(await t.query(api.example.count, { subjectRef: "s" })).toEqual({
      count: 1,
      isExact: true,
    });
  });

  test("a client with defaultLimit 0 throws INVALID_LIMIT on list() but works with an explicit limit", async () => {
    const t = setup();
    await seed(t, "s", 2);
    const zeroDefault = new Events(components.events, { defaultLimit: 0 });
    await expectConvexCode(
      t.run((ctx) => zeroDefault.list(ctx, "s")),
      "INVALID_LIMIT",
    );
    expect(await t.run((ctx) => zeroDefault.list(ctx, "s", { limit: 1 }))).toHaveLength(1);
  });
});

describe("events — client default-limit option", () => {
  test("a client built with { defaultLimit: 1 } caps an unbounded list", async () => {
    const t = setup();
    await seed(t, "s", 2);
    expect(await t.query(api.example.list, { subjectRef: "s" })).toHaveLength(2);
    expect(
      await t.query(api.example.listCapped, { subjectRef: "s" }),
    ).toHaveLength(1);
  });
});

describe("events — empty identifiers and non-finite since", () => {
  test.each([
    { subjectRef: "", type: "t" },
    { subjectRef: "s", type: "" },
    { subjectRef: "s", type: "t", actorRef: "" },
  ])("record rejects empty identifiers %j", async (args) => {
    const t = setup();
    await expectConvexCode(t.mutation(api.example.record, args), "INVALID_ARGUMENT");
  });

  test("purge rejects an empty subjectRef", async () => {
    const t = setup();
    await expectConvexCode(
      t.mutation(api.example.purge, { subjectRef: "" }),
      "INVALID_ARGUMENT",
    );
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "list and paginate reject since %s",
    async (since) => {
      const t = setup();
      await expectConvexCode(
        t.query(api.example.list, { subjectRef: "s", limit: 1, since }),
        "INVALID_SINCE",
      );
      await expectConvexCode(
        t.query(api.example.paginate, {
          subjectRef: "s",
          since,
          paginationOpts: { cursor: null, numItems: 1 },
        }),
        "INVALID_SINCE",
      );
    },
  );

  test("reads with an empty subjectRef return nothing instead of throwing", async () => {
    const t = setup();
    await seed(t, "s", 1);
    expect(await t.query(api.example.list, { subjectRef: "" })).toEqual([]);
    const page = await t.query(api.example.paginate, {
      subjectRef: "",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(page.page).toEqual([]);
    expect(page.isDone).toBe(true);
    expect(await t.query(api.example.count, { subjectRef: "" })).toEqual({
      count: 0,
      isExact: true,
    });
  });
});

type RefField = "subjectRef" | "type" | "actorRef";

/** `record` args with `field` set to `value` and the other identifiers short. */
function refArgs(field: RefField, value: string) {
  return { subjectRef: "s", type: "t", actorRef: "a", [field]: value };
}

describe("events — record caps subjectRef, type and actorRef at 512 UTF-16 code units", () => {
  const fields: RefField[] = ["subjectRef", "type", "actorRef"];

  test.each(fields)("record accepts a %s of exactly 512 characters", async (field) => {
    const t = setup();
    const args = refArgs(field, "x".repeat(512));
    await t.mutation(api.example.record, args);
    const events = await t.query(api.example.list, { subjectRef: args.subjectRef });
    expect(events).toHaveLength(1);
    expect(events[0]?.[field]).toBe(args[field]);
  });

  test.each(fields)("record rejects a %s of 513 characters with INVALID_ARGUMENT", async (field) => {
    const t = setup();
    const args = refArgs(field, "x".repeat(513));
    await expectConvexCode(t.mutation(api.example.record, args), "INVALID_ARGUMENT");
    expect(await t.query(api.example.list, { subjectRef: args.subjectRef })).toEqual([]);
  });

  test.each(fields)(
    "record counts %s length as UTF-16 code units (256 emoji = 512 accepted, 257 = 514 rejected)",
    async (field) => {
      const t = setup();
      // "😀" is one code point, two UTF-16 code units and four UTF-8 bytes.
      expect("😀".length).toBe(2);
      const atCap = refArgs(field, "😀".repeat(256));
      await t.mutation(api.example.record, atCap);
      expect(await t.query(api.example.list, { subjectRef: atCap.subjectRef })).toHaveLength(1);
      // 257 code points would pass a code-point rule; 514 code units must not.
      await expectConvexCode(
        t.mutation(api.example.record, refArgs(field, "😀".repeat(257))),
        "INVALID_ARGUMENT",
      );
    },
  );
});

describe("events — rows stored before the cap stay readable, countable and purgeable", () => {
  const longSubject = "s".repeat(600);
  const longType = "t".repeat(600);
  const longActor = "a".repeat(600);

  /** The component alone, so rows can be inserted directly as an older version would have stored them. */
  async function setupWithOldRows() {
    const t = convexTest(componentSchema, import.meta.glob("../../src/component/**/*.ts"));
    await t.run(async (ctx) => {
      for (const createdAt of [1, 2]) {
        await ctx.db.insert("events", {
          subjectRef: longSubject,
          type: longType,
          actorRef: longActor,
          createdAt,
        });
      }
    });
    return t;
  }

  test("list, listPaginated and count return 600-character rows, including by type", async () => {
    const t = await setupWithOldRows();
    const listed = await t.query(componentApi.queries.list, {
      subjectRef: longSubject,
      type: longType,
      limit: 10,
    });
    expect(listed.map((e) => [e.subjectRef, e.type, e.actorRef, e.createdAt])).toEqual([
      [longSubject, longType, longActor, 2],
      [longSubject, longType, longActor, 1],
    ]);
    const page = await t.query(componentApi.queries.listPaginated, {
      subjectRef: longSubject,
      type: longType,
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(page.page).toHaveLength(2);
    expect(page.isDone).toBe(true);
    expect(await t.query(componentApi.queries.count, { subjectRef: longSubject })).toEqual({
      count: 2,
      isExact: true,
    });
    expect(
      await t.query(componentApi.queries.count, { subjectRef: longSubject, type: longType }),
    ).toEqual({ count: 2, isExact: true });
  });

  test("purge by a 600-character subjectRef deletes the rows", async () => {
    const t = await setupWithOldRows();
    expect(await t.mutation(componentApi.mutations.purge, { subjectRef: longSubject })).toBe(2);
    expect(await t.query(componentApi.queries.count, { subjectRef: longSubject })).toEqual({
      count: 0,
      isExact: true,
    });
  });

  test("record retried with an old 600-character subjectRef and its idempotencyKey throws INVALID_ARGUMENT", async () => {
    const t = await setupWithOldRows();
    await t.run(async (ctx) => {
      await ctx.db.insert("events", {
        subjectRef: longSubject,
        type: "t",
        idempotencyKey: "retry-key",
        createdAt: 3,
      });
    });
    await expectConvexCode(
      t.mutation(componentApi.mutations.record, {
        subjectRef: longSubject,
        type: "t",
        idempotencyKey: "retry-key",
      }),
      "INVALID_ARGUMENT",
    );
    expect(await t.query(componentApi.queries.count, { subjectRef: longSubject })).toEqual({
      count: 3,
      isExact: true,
    });
  });

  test("record still rejects a new event for that 600-character subjectRef", async () => {
    const t = await setupWithOldRows();
    await expectConvexCode(
      t.mutation(componentApi.mutations.record, { subjectRef: longSubject, type: "t" }),
      "INVALID_ARGUMENT",
    );
  });
});

describe("events — read bounds", () => {
  test.each([Number.NaN, 0, -1, 1.5, 1001])("list rejects invalid limit %s", async (limit) => {
    const t = setup();
    await expectConvexCode(
      t.query(api.example.list, { subjectRef: "s", limit }),
      "INVALID_LIMIT",
    );
  });

  test.each([Number.NaN, 0, -1, 1.5, 1001])(
    "pagination rejects invalid numItems %s",
    async (numItems) => {
      const t = setup();
      await expectConvexCode(
        t.query(api.example.paginate, {
          subjectRef: "s",
          paginationOpts: { cursor: null, numItems },
        }),
        "INVALID_LIMIT",
      );
    },
  );

  test.each([Number.NaN, -1, 1.5, 1001])("count rejects invalid maxCount %s", async (maxCount) => {
    const t = setup();
    await expectConvexCode(
      t.query(api.example.count, { subjectRef: "s", maxCount }),
      "INVALID_LIMIT",
    );
  });

  test("count permits an explicit zero bound", async () => {
    const t = setup();
    await seed(t, "s", 1);
    expect(await t.query(api.example.count, { subjectRef: "s", maxCount: 0 })).toEqual({
      count: 0,
      isExact: false,
    });
  });
});

describe("events — count boundary (exact maxCount edge)", () => {
  test("count at exactly maxCount → { count: maxCount, isExact: true } (=== edge)", async () => {
    const t = setup();
    const maxCount = 3;
    await seed(t, "s", maxCount);
    expect(
      await t.query(api.example.count, { subjectRef: "s", maxCount }),
    ).toEqual({ count: maxCount, isExact: true });
  });

  test("count at maxCount+1 → { count: maxCount, isExact: false } (over edge)", async () => {
    const t = setup();
    const maxCount = 3;
    await seed(t, "s", maxCount + 1);
    expect(
      await t.query(api.example.count, { subjectRef: "s", maxCount }),
    ).toEqual({ count: maxCount, isExact: false });
  });

  test("count at exactly maxCount on by_subject_type path → isExact: true (=== edge, typed)", async () => {
    const t = setup();
    const maxCount = 2;
    await seed(t, "s", maxCount, "login");
    expect(
      await t.query(api.example.count, {
        subjectRef: "s",
        type: "login",
        maxCount,
      }),
    ).toEqual({ count: maxCount, isExact: true });
  });

  test("count at maxCount+1 on by_subject_type path → isExact: false (over edge, typed)", async () => {
    const t = setup();
    const maxCount = 2;
    await seed(t, "s", maxCount + 1, "login");
    expect(
      await t.query(api.example.count, {
        subjectRef: "s",
        type: "login",
        maxCount,
      }),
    ).toEqual({ count: maxCount, isExact: false });
  });
});

describe("events — selective retention", () => {
  test("pruneExpired deletes only events outside the window, survivor is the newer event", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.mutation(api.example.record, { subjectRef: "s", type: "old" });
      vi.advanceTimersByTime(400);
      await t.mutation(api.example.record, { subjectRef: "s", type: "new" });
      vi.advanceTimersByTime(700);
      await t.mutation(api.example.configure, { retentionMs: 800 });
      const deleted = await t.mutation(api.example.pruneExpired, {});
      expect(deleted).toBe(1);
      const remaining = await t.query(api.example.list, { subjectRef: "s" });
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.type).toBe("new");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("events — purge strict-< boundary", () => {
  test("an event stamped at exactly `before` survives purge (strict-< only deletes older)", async () => {
    const t = setup();
    await t.mutation(api.example.record, { subjectRef: "s", type: "t" });
    await tick();
    await t.mutation(api.example.record, { subjectRef: "s", type: "t" });
    const all = await t.query(api.example.list, { subjectRef: "s" });
    expect(all).toHaveLength(2);
    const newestTs = all[0]!.createdAt;
    const deleted = await t.mutation(api.example.purge, {
      subjectRef: "s",
      before: newestTs,
    });
    expect(deleted).toBe(1);
    const remaining = await t.query(api.example.list, { subjectRef: "s" });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.createdAt).toBe(newestTs);
  });
});

describe("events — METADATA_INVALID wiring", () => {
  test("metadataValidator that throws surfaces EventValidationError with code METADATA_INVALID", async () => {
    const throwingEvents = new Events<{ note: string }>(
      {} as EventsComponent<{ note: string }>,
      {
        allowedTypes: ["t"],
        metadataValidator: () => {
          throw new Error("validator blew up");
        },
      },
    );
    let caught: unknown;
    try {
      await throwingEvents.record(
        { runMutation: async () => "" } as never,
        "subj",
        "t",
        { metadata: { note: "x" } },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EventValidationError);
    expect((caught as EventValidationError).code).toBe(
      EVENT_ERROR_CODES.METADATA_INVALID,
    );
    expect((caught as EventValidationError).message).toBe("validator blew up");
  });

  test("metadataValidator throwing a non-Error surfaces a generic METADATA_INVALID message", async () => {
    const throwingEvents = new Events<{ note: string }>(
      {} as EventsComponent<{ note: string }>,
      {
        allowedTypes: ["t"],
        metadataValidator: () => {
          throw "raw string error";
        },
      },
    );
    let caught: unknown;
    try {
      await throwingEvents.record(
        { runMutation: async () => "" } as never,
        "subj",
        "t",
        { metadata: { note: "x" } },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EventValidationError);
    expect((caught as EventValidationError).code).toBe(
      EVENT_ERROR_CODES.METADATA_INVALID,
    );
  });
});

describe("events — metadata byte-size boundary", () => {
  test("metadata at exactly maxMetadataBytes is accepted (boundary allowed)", async () => {
    const t = setup();
    const target = 64;
    const wrapper = '{"note":"';
    const closingQuotesBrace = '"}';
    const payloadLen = target - wrapper.length - closingQuotesBrace.length;
    const id = await t.mutation(api.example.recordGuarded, {
      subjectRef: "s",
      type: "created",
      metadata: { note: "x".repeat(payloadLen) },
    });
    expect(typeof id).toBe("string");
  });

  test("metadata at maxMetadataBytes+1 is rejected as METADATA_TOO_LARGE (boundary+1 rejected)", async () => {
    const t = setup();
    const target = 64;
    const wrapper = '{"note":"';
    const closingQuotesBrace = '"}';
    const payloadLen = target - wrapper.length - closingQuotesBrace.length + 1;
    await expectGuardCode(
      t.mutation(api.example.recordGuarded, {
        subjectRef: "s",
        type: "created",
        metadata: { note: "x".repeat(payloadLen) },
      }),
      EVENT_ERROR_CODES.METADATA_TOO_LARGE,
    );
  });
});

describe("events — maxMetadataBytes counts bytes and bigint values", () => {
  /** A client over a fake `ctx` that records what `record` would write. */
  function fakeClient(maxMetadataBytes: number) {
    const component = { mutations: { record: "record" } } as unknown as EventsComponent<unknown>;
    const events = new Events<unknown>(component, { maxMetadataBytes });
    const written: unknown[] = [];
    const ctx = {
      runMutation: (_ref: unknown, args: unknown) => {
        written.push(args);
        return Promise.resolve("id");
      },
    };
    const record = (metadata: unknown) =>
      events.record(ctx as never, "subject", "upload", { metadata });
    return { record, written };
  }

  test("rejects 10 KB of ArrayBuffer metadata when the cap is 100 bytes", async () => {
    const { record, written } = fakeClient(100);
    const error = await rejectionOf(record({ blob: new ArrayBuffer(10_000) }));
    expect(error).toBeInstanceOf(EventValidationError);
    expect(error).toMatchObject({ code: EVENT_ERROR_CODES.METADATA_TOO_LARGE });
    expect(written).toHaveLength(0);
  });

  test("measures a bigint instead of throwing a TypeError", async () => {
    const { record, written } = fakeClient(100);
    expect(await record({ n: 5n })).toBe("id");
    expect(written).toHaveLength(1);
  });
});

describe("events — record reports guard errors as rejections", () => {
  const component = { mutations: { record: "record" } } as unknown as EventsComponent<unknown>;
  const ctx = { runMutation: () => Promise.resolve("id") };

  test("a guard error rejects the promise instead of throwing, so .catch() runs", async () => {
    const events = new Events<unknown>(component, { allowedTypes: ["ok"] });
    let pending: Promise<string> | undefined;
    expect(() => {
      pending = events.record(ctx as never, "subject", "not-allowed");
    }).not.toThrow();
    const error = await rejectionOf(pending!);
    expect(error).toBeInstanceOf(EventValidationError);
    expect(error).toMatchObject({ code: EVENT_ERROR_CODES.TYPE_NOT_ALLOWED });
  });

  test("Promise.allSettled keeps the other writes when one is rejected by a guard", async () => {
    const events = new Events<unknown>(component, { allowedTypes: ["ok"] });
    const results = await Promise.allSettled([
      events.record(ctx as never, "subject", "ok"),
      events.record(ctx as never, "subject", "not-allowed"),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  });

  test("an awaiting caller still gets the id, and a guard error in try/catch", async () => {
    const events = new Events<unknown>(component, { allowedTypes: ["ok"] });
    expect(await events.record(ctx as never, "subject", "ok")).toBe("id");
    let caught: unknown;
    try {
      await events.record(ctx as never, "subject", "not-allowed");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: EVENT_ERROR_CODES.TYPE_NOT_ALLOWED });
  });
});
