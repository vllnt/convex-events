import { componentsGeneric, defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";

import { Events } from "../../src/client/index.js";
import type { ComponentApi } from "../../src/component/_generated/component.js";
import { register } from "../../src/test";

import { api } from "./_generated/api";

/** A host schema with its own table, unlike the example app's empty schema. */
const hostSchema = defineSchema({
  notes: defineTable({ body: v.string() }),
});

const modules = import.meta.glob("./**/*.ts");

/**
 * Function references for a mount registered under `name`. The generated
 * `components` object is typed for the example app's single `events` mount, so
 * other names come from the same untyped proxy behind it, typed here as
 * the component's generated API.
 */
function mountRef(name: string): ComponentApi {
  return componentsGeneric()[name] as unknown as ComponentApi;
}

test("register accepts a convexTest instance built from a host schema with its own tables", async () => {
  const t = convexTest(hostSchema, modules);
  register(t);

  await t.run(async (ctx) => {
    await ctx.db.insert("notes", { body: "host row" });
  });
  await t.mutation(api.mutations.record, { subjectRef: "s", type: "created" });

  const events = await t.query(api.queries.list, { subjectRef: "s" });
  expect(events.map((event) => event.type)).toEqual(["created"]);
  const notes = await t.run((ctx) => ctx.db.query("notes").collect());
  expect(notes.map((note) => note.body)).toEqual(["host row"]);
});

test('register(t, "custom") mounts the component under that name and it works at runtime', async () => {
  const t = convexTest(hostSchema, modules);
  register(t, "custom");
  const custom = new Events(mountRef("custom"));

  const id = await t.run((ctx) => custom.record(ctx, "s", "created"));
  expect(typeof id).toBe("string");
  const listed = await t.run((ctx) => custom.list(ctx, "s"));
  expect(listed.map((event) => event._id)).toEqual([id]);
  expect(await t.run((ctx) => custom.count(ctx, "s"))).toEqual({
    count: 1,
    isExact: true,
  });
  expect(await t.run((ctx) => custom.purge(ctx, "s"))).toBe(1);
});

test("two named mounts keep their events and retention apart", async () => {
  vi.useFakeTimers();
  try {
    const t = convexTest(hostSchema, modules);
    register(t, "audit");
    register(t, "game");
    const audit = new Events(mountRef("audit"));
    const game = new Events(mountRef("game"));

    await t.run(async (ctx) => {
      await audit.record(ctx, "s", "a", { idempotencyKey: "k" });
      await audit.record(ctx, "s", "a");
      await game.record(ctx, "s", "g", { idempotencyKey: "k" });
    });
    expect(await t.run((ctx) => audit.count(ctx, "s"))).toEqual({
      count: 2,
      isExact: true,
    });
    expect(await t.run((ctx) => game.count(ctx, "s"))).toEqual({
      count: 1,
      isExact: true,
    });

    vi.advanceTimersByTime(1000);
    await t.run((ctx) => audit.configure(ctx, 500));
    expect(await t.run((ctx) => game.pruneExpired(ctx))).toBe(0);
    expect(await t.run((ctx) => audit.pruneExpired(ctx))).toBe(2);

    expect(await t.run((ctx) => audit.count(ctx, "s"))).toEqual({
      count: 0,
      isExact: true,
    });
    const gameEvents = await t.run((ctx) => game.list(ctx, "s"));
    expect(gameEvents.map((event) => event.type)).toEqual(["g"]);
  } finally {
    vi.useRealTimers();
  }
});
