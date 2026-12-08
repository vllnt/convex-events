// @vitest-environment jsdom
/**
 * Unit tests for the optional React front-tooling. `convex/react` is mocked so
 * the hooks are exercised in isolation — we assert each thin wrapper forwards
 * the right arguments to the underlying Convex hook and returns its
 * result unchanged (loaded and loading branches). No backend runs here.
 */
import { act } from "react";

import { usePaginatedQuery, useQuery } from "convex/react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ActivityFeedRef,
  type EventCountRef,
  useActivityFeed,
  useEventCount,
} from "./index.js";

vi.mock("convex/react", () => ({
  usePaginatedQuery: vi.fn(),
  useQuery: vi.fn(),
}));

const mockedUseQuery = vi.mocked(useQuery);
const mockedUsePaginatedQuery = vi.mocked(usePaginatedQuery);

// Opaque function references — the hooks pass these straight through; their
// runtime shape is irrelevant because the underlying Convex hook is mocked.
const countRef = { _ref: "count" } as unknown as EventCountRef;
const paginateRef = { _ref: "paginate" } as unknown as ActivityFeedRef;

// Tells React this is a test environment, so `act` flushes renders without warnings.
declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

/** Renders `hook` once inside a throwaway component and exposes its return value. */
function renderHook<T>(hook: () => T): { result: { current: T } } {
  const result = {} as { current: T };
  function Probe(): null {
    result.current = hook();
    // eslint-disable-next-line unicorn/no-null -- a React component renders nothing by returning null
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => {
    root.render(<Probe />);
  });
  return { result };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
});

describe("useEventCount", () => {
  it("forwards (ref, args) to useQuery and returns the loaded value", () => {
    const args = { subjectRef: "user:1", type: "login" };
    mockedUseQuery.mockReturnValue({ count: 3, isExact: true });

    const { result } = renderHook(() => useEventCount(countRef, args));

    expect(mockedUseQuery).toHaveBeenCalledTimes(1);
    expect(mockedUseQuery).toHaveBeenCalledWith(countRef, args);
    expect(result.current).toEqual({ count: 3, isExact: true });
  });

  it("returns undefined while loading", () => {
    const args = { subjectRef: "user:2" };
    mockedUseQuery.mockReset();

    const { result } = renderHook(() => useEventCount(countRef, args));

    expect(mockedUseQuery).toHaveBeenCalledWith(countRef, args);
    expect(result.current).toBeUndefined();
  });
});

describe("useActivityFeed", () => {
  it("forwards (ref, args, opts) to usePaginatedQuery and returns its result", () => {
    const args = { subjectRef: "user:1", type: "login" } as never;
    const options = { initialNumItems: 10 };
    const loadMore = vi.fn();
    const paginated = {
      isLoading: false as const,
      loadMore,
      results: [{ id: "e1" }],
      status: "CanLoadMore" as const,
    };
    mockedUsePaginatedQuery.mockReturnValue(paginated);

    const { result } = renderHook(() =>
      useActivityFeed(paginateRef, args, options),
    );

    expect(mockedUsePaginatedQuery).toHaveBeenCalledTimes(1);
    expect(mockedUsePaginatedQuery).toHaveBeenCalledWith(
      paginateRef,
      args,
      options,
    );
    expect(result.current).toBe(paginated);
    expect(result.current.results).toEqual([{ id: "e1" }]);
    expect(result.current.status).toBe("CanLoadMore");
    expect(result.current.loadMore).toBe(loadMore);
  });

  it("forwards loadMore — calling it invokes the paginated hook's loadMore", () => {
    const args = { subjectRef: "user:3" } as never;
    const options = { initialNumItems: 5 };
    const loadMore = vi.fn();
    mockedUsePaginatedQuery.mockReturnValue({
      isLoading: false as const,
      loadMore,
      results: [],
      status: "CanLoadMore" as const,
    });

    const { result } = renderHook(() =>
      useActivityFeed(paginateRef, args, options),
    );

    result.current.loadMore(20);
    expect(loadMore).toHaveBeenCalledWith(20);
  });

  it("returns Exhausted status when the feed is fully loaded", () => {
    const args = { subjectRef: "user:4" } as never;
    const options = { initialNumItems: 10 };
    const loadMore = vi.fn();
    const paginated = {
      isLoading: false as const,
      loadMore,
      results: [{ id: "e1" }, { id: "e2" }],
      status: "Exhausted" as const,
    };
    mockedUsePaginatedQuery.mockReturnValue(paginated);

    const { result } = renderHook(() =>
      useActivityFeed(paginateRef, args, options),
    );

    expect(result.current.status).toBe("Exhausted");
    expect(result.current.results).toHaveLength(2);
  });
});

describe("useEventCount — with type", () => {
  it("forwards type in args when present", () => {
    const args = { subjectRef: "user:5", type: "purchase" };
    mockedUseQuery.mockReturnValue({ count: 7, isExact: true });

    const { result } = renderHook(() => useEventCount(countRef, args));

    expect(mockedUseQuery).toHaveBeenCalledWith(countRef, args);
    expect(result.current).toEqual({ count: 7, isExact: true });
  });
});
