/**
 * The in-memory session directory: turns a content-derived conversation turn
 * (`ConversationAffinity`) into a stable, minted session id, so consecutive
 * turns of one dialog — grown within the continuation window, or matched via
 * a digest an earlier turn recorded — share one id. Process-local and purely
 * in-memory: the idle TTL, the entry bound, and the per-session digest cap
 * keep it finite, and everything it holds dies with the process.
 *
 * One `resolve` walks the whole lifecycle: idle sessions sweep first (now −
 * lastSeen > ttl — head-first while the clock is monotone, a full recency
 * pass at the sweep cadence otherwise), the turn resolves against the
 * digest index canonical-first then candidates, a hit touches the session's
 * recency and records the turn's canonical digest (the session's oldest
 * digest is unindexed past the cap), a miss mints `sid:<hex>`, and the
 * entry bound LRU-evicts the oldest sessions — each together with every
 * digest it recorded.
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

/** Digests one session records at most; past the cap the oldest recorded
 *  digest is unindexed from the digest index. Matching needs only recent
 *  digests — the continuation window reaches at most `window` messages back
 *  — so the cap costs nothing but exact replays of stale turns, which then
 *  conservatively re-mint. */
export const SESSION_DIRECTORY_MAX_DIGESTS = 64;

/** Resolves between mandatory full recency passes of the idle sweep: the
 *  head-first skip holds only while insertion order is recency order, and
 *  the cadence bounds how long a clock anomaly can hide an idle session
 *  behind a live head. */
export const SESSION_DIRECTORY_FULL_SWEEP_EVERY = 64;

/** Injectable knobs — tests pin the clock, the TTL, the entry bound, the
 *  digest cap, and the sweep cadence. */
export interface SessionDirectoryOptions {
  /** Idle-session lifetime in ms; defaults to DEFAULT_SESSION_IDLE_SECONDS * 1000. */
  idleTtlMs?: number;
  /** Entry bound on live sessions; defaults to SESSION_DIRECTORY_MAX_ENTRIES. */
  maxEntries?: number;
  /** Digest cap per session; defaults to SESSION_DIRECTORY_MAX_DIGESTS. */
  maxDigests?: number;
  /** Resolves between mandatory full sweep passes; defaults to SESSION_DIRECTORY_FULL_SWEEP_EVERY. */
  fullSweepEvery?: number;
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
  const maxDigests = options.maxDigests ?? SESSION_DIRECTORY_MAX_DIGESTS;
  const fullSweepEvery = options.fullSweepEvery ?? SESSION_DIRECTORY_FULL_SWEEP_EVERY;
  const now = options.now ?? Date.now;
  // Both maps iterate in recency order (oldest first): a touch deletes and
  // re-sets the session, so the head is always the least recently used one.
  const sessions = new Map<string, SessionRecord>();
  const digestIndex = new Map<string, string>();

  /** Record one canonical digest under its session, unindexing the session's
   *  oldest digest past the cap — Set iteration is insertion order, so the
   *  head is always the oldest recorded one. */
  function recordDigest(session: SessionRecord, digest: string): void {
    session.digests.add(digest);
    digestIndex.set(digest, session.id);
    while (session.digests.size > maxDigests) {
      const oldest = session.digests.values().next();
      if (oldest.done) break;
      session.digests.delete(oldest.value);
      if (digestIndex.get(oldest.value) === session.id) digestIndex.delete(oldest.value);
    }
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

  // Sweep cadence state: resolves since the last full pass, and the clock
  // reading of the previous resolve (a step back breaks the head shortcut).
  let sinceFullSweep = 0;
  let lastResolveAt = Number.NEGATIVE_INFINITY;

  /** Idle-session sweep, head-first: while the clock is monotone, insertion
   *  order is recency order, so a fresh head means nothing behind it is
   *  staler and the scan is skipped. A clock step back — or the cadence —
   *  forces the full recency-order scan, so a clock anomaly cannot strand
   *  an idle session behind a live head for more than one sweep interval. */
  function sweepIdle(at: number): void {
    sinceFullSweep += 1;
    const head = sessions.values().next();
    const headFresh = head.done || at - head.value.lastSeen <= idleTtlMs;
    if (headFresh && at >= lastResolveAt && sinceFullSweep < fullSweepEvery) {
      lastResolveAt = at;
      return;
    }
    for (const [id, session] of sessions) {
      if (at - session.lastSeen > idleTtlMs) dropSession(id);
    }
    sinceFullSweep = 0;
    lastResolveAt = at;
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
