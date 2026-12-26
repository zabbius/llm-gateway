/**
 * Session-directory contracts: content-derived continuation (a dialog grown
 * within the window — or matched by a digest an earlier turn recorded — keeps
 * one session id), idle-TTL expiry on the injected clock, the hit that
 * touches recency, the LRU entry bound that evicts a session together with
 * its recorded digests, the per-session digest cap that unindexes the oldest
 * recorded digests, and the sweep cadence that bounds a clock anomaly's
 * stranding.
 */
import { describe, expect, test } from "bun:test";
import { conversationAffinity } from "./conversation-key.ts";
import { createSessionDirectory } from "./session-directory.ts";

const SESSION_ID_RE = /^sid:[0-9a-f]{32}$/;

/** A minimal chat turn, the shape the OpenAI surface receives. */
function turn(role: string, content: string): Record<string, string> {
  return { role, content };
}

/** The first `n` messages of one deterministic dialog; `salt` keeps separate
 *  dialogs digest-disjoint (a shared prefix would alias their keys). */
function dialog(n: number, salt = ""): Record<string, string>[] {
  return Array.from({ length: n }, (_, i) =>
    turn(i % 2 === 0 ? "user" : "assistant", `${salt}m${i}`),
  );
}

function resolve(
  dir: ReturnType<typeof createSessionDirectory>,
  messages: Record<string, string>[],
  windowMessages?: number,
): string {
  return dir.resolve(conversationAffinity(messages, windowMessages)!);
}

describe("createSessionDirectory", () => {
  test("mints stable-looking distinct ids for unrelated dialogs", () => {
    const dir = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 100, now: () => 0 });
    const first = resolve(dir, dialog(4, "a"));
    const second = resolve(dir, dialog(4, "b"));
    expect(first).toMatch(SESSION_ID_RE);
    expect(second).toMatch(SESSION_ID_RE);
    expect(second).not.toBe(first);
  });

  test("a dialog growing by 2..4 messages per turn keeps one session id (default window)", () => {
    for (const growth of [2, 3, 4]) {
      const dir = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 100, now: () => 0 });
      const sid = resolve(dir, dialog(4));
      expect(resolve(dir, dialog(4 + growth))).toBe(sid);
      // and the turn after it keeps following the session
      expect(resolve(dir, dialog(4 + growth + 2))).toBe(sid);
    }
  });

  test("a jump beyond the window mints fresh; a window widened to the jump re-matches", () => {
    const base = dialog(4);
    const grown = dialog(10); // base + 6 — past the default window's reach
    const defaultWindow = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 100, now: () => 0 });
    const sid = resolve(defaultWindow, base);
    expect(resolve(defaultWindow, grown)).not.toBe(sid);
    const wideWindow = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 100, now: () => 0 });
    const wideSid = resolve(wideWindow, base);
    expect(resolve(wideWindow, grown, 6)).toBe(wideSid); // the minus-6 candidate = the base turn's digest
  });

  test("an identical repeated turn re-hits its canonical digest", () => {
    const dir = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 100, now: () => 0 });
    const messages = dialog(6);
    const sid = resolve(dir, messages);
    expect(resolve(dir, [...messages])).toBe(sid);
  });

  test("a hit touches recency, so the touched session outlives an older one at the bound", () => {
    let t = 0;
    const dir = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 2, now: () => t });
    const sidA = resolve(dir, dialog(4, "a")); // t:0
    t = 1;
    const sidB = resolve(dir, dialog(4, "b")); // t:1 — now the oldest
    t = 2;
    expect(resolve(dir, dialog(4, "a"))).toBe(sidA); // the touch moves a back to the tail
    t = 3;
    resolve(dir, dialog(4, "c")); // evicts b, the untouched head
    t = 4;
    expect(resolve(dir, dialog(4, "a"))).toBe(sidA);
    expect(resolve(dir, dialog(4, "b"))).not.toBe(sidB); // b lost its binding to the eviction
  });

  test("idle past the TTL expires the session; the boundary turn still resolves", () => {
    let t = 0;
    const dir = createSessionDirectory({ idleTtlMs: 1000, maxEntries: 100, now: () => t });
    const messages = dialog(4);
    const sid = resolve(dir, messages);
    t = 999;
    expect(resolve(dir, messages)).toBe(sid); // inside the window; the touch extends it
    t = 1999;
    expect(resolve(dir, messages)).toBe(sid); // exactly ttl after the touch is not idle (not >) — and it re-touches
    t = 3000;
    const fresh = resolve(dir, messages); // 1001ms after the last touch — swept, minted anew
    expect(fresh).not.toBe(sid);
    t = 3500;
    expect(resolve(dir, messages)).toBe(fresh); // the new binding holds for the next turn
  });

  test("the entry bound evicts the oldest session together with its digests", () => {
    let t = 0;
    const dir = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 2, now: () => t });
    const sidA = resolve(dir, dialog(4, "a")); // t:0 — the future evictee
    t = 1;
    const sidB = resolve(dir, dialog(4, "b"));
    t = 2;
    const sidC = resolve(dir, dialog(4, "c")); // bound exceeded → a (the head) evicted with its digests
    t = 3;
    expect(resolve(dir, dialog(4, "b"))).toBe(sidB); // the survivors still resolve
    expect(resolve(dir, dialog(4, "c"))).toBe(sidC);
    expect(resolve(dir, dialog(4, "a"))).not.toBe(sidA); // a's digests went with the eviction — minted fresh
    // and the bound keeps holding: the fresh mint evicts the next head (b)
    expect(resolve(dir, dialog(4, "c"))).toBe(sidC);
    expect(resolve(dir, dialog(4, "b"))).not.toBe(sidB);
  });

  test("a zero bound stores nothing: every resolve mints fresh", () => {
    const dir = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 0, now: () => 0 });
    const messages = dialog(4);
    const first = resolve(dir, messages);
    expect(resolve(dir, messages)).not.toBe(first);
  });

  test("the digest cap unindexes a session's oldest digests; live continuation holds", () => {
    let t = 0;
    const dir = createSessionDirectory({ idleTtlMs: 60_000, maxEntries: 100, maxDigests: 4, now: () => t });
    const sid = resolve(dir, dialog(4));
    for (let n = 6; n <= 24; n += 2) {
      t += 1;
      expect(resolve(dir, dialog(n))).toBe(sid); // every turn keeps following the session
    }
    // the newest digests are retained — the turn after the last still resolves
    expect(resolve(dir, dialog(26))).toBe(sid);
    // the first turn's digest is long unindexed — its exact replay re-mints
    expect(resolve(dir, dialog(4))).not.toBe(sid);
  });

  test("a clock anomaly strands an idle session behind a live head only until the cadence's full pass", () => {
    let t = 100;
    const dir = createSessionDirectory({ idleTtlMs: 100, maxEntries: 100, fullSweepEvery: 2, now: () => t });
    const sidB = resolve(dir, dialog(4, "b")); // minted at t:100 — the head
    t = 50;
    const sidA = resolve(dir, dialog(4, "a")); // the clock steps back; a minted at t:50 behind b
    t = 160;
    resolve(dir, dialog(4, "c")); // b's head reads fresh → the scan skips; a (idle 110ms) rides this resolve out
    t = 170;
    resolve(dir, dialog(4, "d")); // the second resolve since the full pass → full scan → a swept
    expect(resolve(dir, dialog(4, "a"))).not.toBe(sidA);
    expect(resolve(dir, dialog(4, "b"))).toBe(sidB);
  });
});
