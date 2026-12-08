import { Events } from "../../src/client";

import { components } from "./_generated/api";

/**
 * Host-app wrappers. The host owns auth: resolve identity here, then pass an
 * opaque `subjectRef` (and optional `actorRef` / typed `metadata`) into the
 * events client. Here the host types its metadata as `{ note?: string }`.
 */
type Meta = {
  note?: string;
};

export const events = new Events<Meta>(components.events);

/** A second client with a non-default page size — exercises the default-limit branch. */
export const cappedEvents = new Events<Meta>(components.events, {
  defaultLimit: 1,
  defaultMaxCount: 2,
});

/**
 * A guarded client — exercises every client-boundary guard: a `type` allow-list,
 * a `type` length cap, a `metadata` byte cap, and a host metadata validator that
 * trims `note` (transform) and rejects an empty one.
 */
export const guardedEvents = new Events<Meta>(components.events, {
  allowedTypes: ["created", "updated"],
  maxMetadataBytes: 64,
  maxTypeLength: 12,
  metadataValidator: (m) => {
    if (m.note !== undefined) {
      const note = m.note.trim();
      if (note.length === 0) {
        throw new Error("note must not be blank");
      }
      return { note };
    }
    return m;
  },
});

/**
 * A length-guarded client with NO type allow-list — so a too-long `type` trips
 * the `maxTypeLength` guard directly rather than the allow-list.
 */
export const lengthGuardedEvents = new Events<Meta>(components.events, {
  maxTypeLength: 8,
});
