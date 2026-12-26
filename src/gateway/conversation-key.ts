/**
 * The conversation-affinity key derivation (rolling-chain attribution over the
 * client's `messages`): the domain-tagged sha256 chain that turns a
 * conversation turn into a stable `conv:<hex64>` key, plus the continuation
 * candidates that let a grown conversation find the turn it extends.
 *
 * The canonicalization semantics mirror the opencode-free relay's rolling
 * chain (`upstreams/opencode-free/relay.ts`) — recursive key-sorted canonical
 * JSON, then a rolling sha256 seeded with the domain tag. The import across
 * layers is forbidden (`specs/architecture/layers.md`), so the algorithm is
 * reproduced here rather than shared as code; this module's own domain tag
 * (`llm-gateway/affinity/conv/v1`) keeps its keys domain-separated from the
 * upstream's chain: the same conversation hashes differently in the two.
 */

import { createHash } from "node:crypto";

import { DEFAULT_CONTINUATION_WINDOW_MESSAGES } from "../config/schema.ts";

/** Domain tag of the chain: a canonicalization/hash format change → new tag. */
export const CONVERSATION_KEY_TAG = "llm-gateway/affinity/conv/v1";

/** Namespace of every derived key: `conv:` + the 64-hex-char digest. */
const CONV_KEY_PREFIX = "conv:";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Log-safe identity of an affinity key (`src/logging` never sees key values):
 * a 12-hex-char sha256 prefix — stable across requests of one dialog, useless
 * for reconstructing the key. Trace fields carry this, never the key itself
 * (a `user` key may be an email — payload-adjacent metadata).
 */
export function keyId(key: string): string {
  return sha256Hex(key).slice(0, 12);
}

/** Canonical JSON: object keys sorted recursively, array order preserved —
 *  a client re-ordering keys between requests does not change the hash. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** The chain h_1..h_n in one pass: chain[i] = hash of the first i+1 messages,
 *  seeded with the domain tag. Empty messages → empty chain (nothing to
 *  match), and prefix-stable: growing a conversation keeps its earlier chain
 *  entries byte-identical. */
export function rollingChain(messages: unknown[]): string[] {
  const chain: string[] = [];
  let h = CONVERSATION_KEY_TAG;
  for (const message of messages) {
    h = sha256Hex(`${h}\n${canonicalJson(message)}`);
    chain.push(h);
  }
  return chain;
}

/** The namespaced key of one chain digest: `conv:<hex64>`. */
function convKey(digest: string): string {
  return `${CONV_KEY_PREFIX}${digest}`;
}

/** One derived conversation key: the input's own canonical key plus the
 *  continuation candidates (the canonical keys of the input minus its last
 *  2..window messages — the keys a turn grown by that many messages would
 *  have stored its predecessor under). */
export interface ConversationAffinity {
  /** Key of the full input — what this turn stores itself under. */
  canonical: string;
  /** Continuation candidates, minus-2..minus-window order, only where they exist. */
  prefixes: string[];
}

/** The affinity keys of one chat request's `messages`: `undefined` for a
 *  non-array input and for an empty conversation (an empty chain has nothing
 *  to match); otherwise the full-input key plus the minus-2..minus-N
 *  candidates (N = `windowMessages`, defaulting to the configured window,
 *  today's 4 → minus-2/3/4) — shortened where the drop exceeds the chain
 *  (n<3 → no candidates). */
export function conversationAffinity(
  messages: unknown,
  windowMessages: number = DEFAULT_CONTINUATION_WINDOW_MESSAGES,
): ConversationAffinity | undefined {
  if (!Array.isArray(messages)) return undefined;
  const chain = rollingChain(messages);
  if (chain.length === 0) return undefined;
  const canonical = convKey(chain[chain.length - 1]!);
  const prefixes: string[] = [];
  for (let drop = 2; drop <= windowMessages; drop++) {
    const index = chain.length - 1 - drop;
    if (index >= 0) prefixes.push(convKey(chain[index]!));
  }
  return { canonical, prefixes };
}
