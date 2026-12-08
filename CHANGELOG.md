# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Internal: code meets @vllnt/eslint-config 2.4.0 and @vllnt/typescript with no
  loosening; no API change.

## [0.2.1] - 2026-12-02

### Changed

- Privacy check: same result on macOS as on Linux (unsupported pattern forms are refused instead of silently missing); scripts run on macOS bash 3.2; CI fails red on an invalid private-pattern secret line. No effect on the published code.
- Internal: the dev-only minimatch override moves to 11.0.9 (fixes GHSA-cf2h-pxjq-68xw in dev
  tooling; the published package is unchanged).

### Fixed

- `maxMetadataBytes` now measures the metadata's Convex JSON form, so `ArrayBuffer` metadata counts its bytes instead of measuring as `{}`, and `bigint` metadata is measured instead of throwing a `TypeError`. Upgrade note: binary metadata that passed the cap before can now throw `EVENTS_METADATA_TOO_LARGE`.
- `record` is now `async`, so a guard error (`EventValidationError`, or Convex's own `Error` for metadata that is not a Convex value) rejects the returned promise instead of throwing before the promise exists. Callers that `await` see no change; `.catch()` and `Promise.allSettled` now receive the error. Upgrade note: a `record` call that is neither awaited nor returned no longer throws at the call site (a synchronous `try`/`catch` around it no longer catches, and a mutation no longer aborts on a guard error); await it.
- Code comments on `EventDoc.createdAt` and the schema no longer say `createdAt` is host-stamped; the component stamps it with `Date.now()`.

## [0.2.0] - 2026-11-28

### Changed

- **Breaking:** `record` throws `ConvexError({ code: "INVALID_ARGUMENT" })` for an empty
  `subjectRef` or `type`. Pass non-empty strings.
- **Breaking:** `record` throws `INVALID_ARGUMENT` for `actorRef: ""`. Omit `actorRef` when there
  is no actor.
- **Breaking:** `purge` throws `INVALID_ARGUMENT` for an empty `subjectRef`. Pass the subject to
  purge.
- **Breaking:** `record` throws `INVALID_ARGUMENT` when `subjectRef`, `type` or `actorRef` is longer
  than 512 characters (UTF-16 code units), so oversized refs never reach storage or indexes. Keep
  them at or under 512 characters, for example by hashing longer ids. Hashing a long id gives a new
  `subjectRef`, so read or purge older events with the original value. Events are append-only and
  never updated, so there is no update path: rows stored earlier keep their longer values and stay
  readable, countable and purgeable, because `list`, `paginate`, `count` and `purge` do not check
  the length. Only new `record` calls are checked. The cap runs before the duplicate check, so a
  retried `record` with an old long ref and the same `idempotencyKey` now throws `INVALID_ARGUMENT`
  instead of returning the existing id.
- **Breaking:** `list` and `paginate` throw `ConvexError({ code: "INVALID_SINCE" })` when `since`
  is `NaN`, `Infinity` or `-Infinity`. Pass a millisecond timestamp, or omit `since` to read from
  the start.
- **Breaking:** `engines.node` is raised from `>=18` to `>=20`: convex 1.45 to 1.48 need Node.js
  20, and convex 1.49 and newer need Node.js 22. The `convex` peer range is unchanged
  (`^1.45.0`).
- README rewritten in a fixed, agent-first order, with every error code and its fix, limits,
  compatibility and testing, plus the `canary` install, the React and test dependency commands
  and the `convex/schema.ts` the test example imports; `docs/API.md` has one section per export
  and method; `llms.txt` links to the shipped docs.
- `package.json` `description`, `keywords` and `homepage`
  (`https://oss.vllnt.com/packages/convex-events`) describe the package, and the `record` TSDoc
  lists the guards in the order they run.
- CI, package and docs checks, more tests, dev-tooling upgrades, a 7-day dependency
  release-age gate, no update bot, and pnpm through Corepack in CI; no effect on the published
  code.

### Added

- The npm tarball ships `docs/API.md`, `CHANGELOG.md` and `llms.txt` next to `README.md`, so
  coding agents can read version-matched docs from `node_modules/@vllnt/convex-events/`.

### Fixed

- The tarball no longer ships the React test file.
- `@vllnt/convex-events/test` type-checks under `moduleResolution: nodenext` (explicit `.js`
  relative imports). It references the `vite/client` types, so `vite` must be resolvable in the
  consuming project.
- `register` from `@vllnt/convex-events/test` is generic over the host schema, so it accepts a
  `convexTest` instance built from a host schema with its own tables, with no cast.

## [0.1.0] - 2026-09-01

### Added

- First release of `@vllnt/convex-events`: append-only per-subject activity
  ledger with `record` / `list` / `count` / `purge` and a typed-generic client.
- `paginate` — cursor pagination returning Convex's
  `{ page, isDone, continueCursor }`, honoring the `type` / `since` filters; feeds
  page past any single-call limit.
- Bounded `count` — scans at most `maxCount + 1` rows and returns
  `{ count, isExact }` instead of loading the whole feed.
- Batched, self-rescheduling `purge` — drains arbitrarily large feeds without a
  single huge transaction.
- Retention — `configure(retentionMs)` plus an internal idempotent daily cron
  (`prune-expired-events` / `pruneExpired`) that prunes events past the window;
  a no-op until configured.
- Client value guards — optional `allowedTypes`, `maxTypeLength`,
  `maxMetadataBytes`, and a host `metadataValidator`, validated at the `record`
  boundary and throwing a code-tagged `EventValidationError`.

### Changed

- `count` now returns `{ count, isExact }` (was a bare `number`).
- `purge` and `count` take an options object; `purge` returns the count deleted
  in the first batch.
- `EventDoc.metadata` is now optional (`metadata?: TMeta`) — an event recorded
  without metadata round-trips as absent, so the shape never lies to a host with
  a non-nullable `TMeta`.
- Treat Convex `_generated` output as CLI-owned, exclude it from formatting, and expose a
  dedicated codegen script.
- Require `convex@^1.45.0` and update `convex-test` to `^0.0.56`.

### Fixed

- Reject unsafe purge/prune batches, non-finite cutoffs, and negative or non-finite retention
  windows before they can trigger scheduler loops or destructive retention.
- Bound and validate list/count controls so malformed values cannot produce invalid results or
  caller-controlled read amplification.
- Add optional per-subject idempotency keys so ambiguous host retries replay the original event ID
  instead of duplicating ledger entries.
- `metadataValidator` errors are now wrapped as `EventValidationError` with code
  `EVENTS_METADATA_INVALID` (preserving the original message), making the error
  contract real and catchable by consumers. Previously the host's plain `Error`
  surfaced unwrapped, so `EVENTS_METADATA_INVALID` was never thrown.
