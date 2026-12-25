/**
 * The in-memory session directory: turns a content-derived conversation turn
 * (`ConversationAffinity`) into a stable, minted session id, so consecutive
 * turns of one dialog — grown within the continuation window, or matched via
 * a digest an earlier turn recorded — share one id. Process-local and purely
 * in-memory: the idle TTL and the entry bound keep it finite, and everything
 * it holds dies with the process.
 *
 * One `resolve` walks the whole lifecycle: idle sessions sweep first (now −
 * lastSeen > ttl, head-first in recency order), the turn resolves against the
 * digest index canonical-first then candidates, a hit touches the session's
 * recency and records the turn's canonical digest, a miss mints `sid:<hex>`,
 * and the entry bound LRU-evicts the oldest sessions — each together with
 * every digest it recorded.
 */
import { randomBytes } from "node:crypto";

import { DEFAULT_SESSION_IDLE_SECONDS } from "../config/schema.ts";
import type { ConversationAffinity } from "./conversation-key.ts";

/** Randomness behind one minted `sid:` id — 128 bits, collision-negligible. */
const SESSION_ID_HEX_BYTES = 16;

/** Live sessions the directory holds at most, LRU-evicted — mirrors the
 *  balancer's AFFINITY_MAX_ENTRIES rationale: client-derived digests cannot
 *  grow the directory without bound. */
export const SESSION_DIRECTORY_MAX_ENTRIES = 10_000;

/** Injectable knobs — tests pin the clock, the TTL, and the entry bound. */
export interface SessionDirectoryOptions {
  /** Idle-session lifetime in ms; defaults to DEFAULT_SESSION_IDLE_SECONDS * 1000. */
  idleTtlMs?: number;
  /** Entry bound on live sessions; defaults to SESSION_DIRECTORY_MAX_ENTRIES. */
  maxEntries?: number;
  /** Wall clock; defaults to Date.now. */
  now?: () => number;
}

/** The turn→session resolution surface. */
export interface SessionDirectory {
  /** The session id the turn belongs to, minting one when nothing matches. */
  resolve(affinity: ConversationAffinity): string;
}

/** One live session: its minted id, its last-seen time, and every canonical
 *  digest recorded for it — exactly what a sweep or eviction must unindex. */
interface SessionRecord {
  readonly id: string;
  lastSeen: number;
  readonly digests: Set<string>;
}

export function createSessionDirectory(options: SessionDirectoryOptions = {}): SessionDirectory {
  const idleTtlMs = options.idleTtlMs ?? DEFAULT_SESSION_IDLE_SECONDS * 1000;
  const maxEntries = options.maxEntries ?? SESSION_DIRECTORY_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  // Both maps iterate in recency order (oldest first): a touch deletes and
  // re-sets the session, so the head is always the least recently used one.
  const sessions = new Map<string, SessionRecord>();
  const digestIndex = new Map<string, string>();

  function recordDigest(session: SessionRecord, digest: string): void {
    session.digests.add(digest);
    digestIndex.set(digest, session.id);
  }

  /** Remove one session and unindex exactly the digests it recorded. */
  function dropSession(id: string): void {
    const session = sessions.get(id);
    if (session === undefined) return;
    for (const digest of session.digests) {
      if (digestIndex.get(digest) === id) digestIndex.delete(digest);
    }
    sessions.delete(id);
  }

  /** Full recency-order scan (not head-limited): a non-monotone injected
   *  clock must not strand an idle session behind a live one. */
  function sweepIdle(at: number): void {
    for (const [id, session] of sessions) {
      if (at - session.lastSeen > idleTtlMs) dropSession(id);
    }
  }

  function evictPastBound(): void {
    while (sessions.size > maxEntries) {
      const oldest = sessions.keys().next();
      if (oldest.done) break;
      dropSession(oldest.value);
    }
  }

  return {
    resolve(affinity: ConversationAffinity): string {
      const at = now();
      sweepIdle(at);
      let hit = digestIndex.get(affinity.canonical);
      if (hit === undefined) {
        for (const digest of affinity.prefixes) {
          const viaPrefix = digestIndex.get(digest);
          if (viaPrefix !== undefined) {
            hit = viaPrefix;
            break;
          }
        }
      }
      if (hit !== undefined) {
        const session = sessions.get(hit)!;
        sessions.delete(hit); // touch: re-setting moves the session to the recency tail
        session.lastSeen = at;
        sessions.set(hit, session);
        recordDigest(session, affinity.canonical);
        return hit;
      }
      const session: SessionRecord = {
        id: `sid:${randomBytes(SESSION_ID_HEX_BYTES).toString("hex")}`,
        lastSeen: at,
        digests: new Set(),
      };
      sessions.set(session.id, session);
      recordDigest(session, affinity.canonical);
      evictPastBound();
      return session.id;
    },
  };
}
