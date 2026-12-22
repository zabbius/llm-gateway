/**
 * ConversationAffinity contracts: the domain-tagged rolling chain, the
 * canonical JSON's key-order insensitivity, and the continuation candidates
 * (minus-2/-3/-4) that let a grown conversation find the turn it extends —
 * plus the undefined/shortened edges (non-array, empty, n<3).
 */
import { describe, expect, test } from "bun:test";
import {
  CONVERSATION_KEY_TAG,
  canonicalJson,
  conversationAffinity,
  rollingChain,
} from "./conversation-key.ts";

const CONV_KEY_RE = /^conv:[0-9a-f]{64}$/;

/** A minimal chat turn, the shape the OpenAI surface receives. */
function turn(role: string, content: string): Record<string, string> {
  return { role, content };
}

describe("canonicalJson", () => {
  test("key order does not change the hash — flat and nested", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    const left = { messages: [{ content: "x", role: "user" }], model: "m", stream: false };
    const right = { stream: false, model: "m", messages: [{ role: "user", content: "x" }] };
    expect(canonicalJson(left)).toBe(canonicalJson(right));
  });

  test("array order is preserved, scalars pass through", () => {
    expect(canonicalJson([{ b: 1 }, { a: 2 }])).toBe(`[${canonicalJson({ b: 1 })},${canonicalJson({ a: 2 })}]`);
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson("hi")).toBe('"hi"');
    expect(canonicalJson(undefined)).toBe("null");
  });
});

describe("the rolling chain", () => {
  test("prefix-stable across growth", () => {
    const first = [turn("system", "s"), turn("user", "a")];
    const second = [...first, turn("assistant", "b")];
    expect(rollingChain(second).slice(0, first.length)).toEqual(rollingChain(first));
  });

  test("content and message order are sensitive", () => {
    const chain = rollingChain([turn("user", "a")]);
    expect(rollingChain([turn("user", "b")])).not.toEqual(chain);
    expect(rollingChain([turn("assistant", "a"), turn("user", "b")])).not.toEqual(
      rollingChain([turn("user", "b"), turn("assistant", "a")]),
    );
  });

  test("empty input yields an empty chain; the tag is the module's own", () => {
    expect(rollingChain([])).toEqual([]);
    expect(CONVERSATION_KEY_TAG).toBe("llm-gateway/affinity/conv/v1");
    expect(CONVERSATION_KEY_TAG).toContain("affinity/conv/v1");
  });
});

describe("conversationAffinity", () => {
  test("an identical repeated turn matches canonical", () => {
    const messages = [turn("system", "s"), turn("user", "a"), turn("assistant", "b")];
    const again = [turn("system", "s"), turn("user", "a"), turn("assistant", "b")];
    expect(conversationAffinity(messages)).toEqual(conversationAffinity(again));
    const canonical = conversationAffinity(messages)!.canonical;
    expect(canonical).toMatch(CONV_KEY_RE);
    expect(canonical).toBe(`conv:${rollingChain(messages).at(-1)}`);
  });

  test("a plain turn continuation (+2) matches the minus-2 prefix", () => {
    const turn1 = [turn("system", "s"), turn("user", "a")];
    const turn2 = [...turn1, turn("assistant", "b"), turn("user", "c")];
    const affinity = conversationAffinity(turn2)!;
    const expected = conversationAffinity(turn1)!.canonical;
    expect(affinity.prefixes[0]).toBe(expected);
    expect(affinity.prefixes).toHaveLength(2);
    expect(affinity.prefixes.every((k) => CONV_KEY_RE.test(k))).toBe(true);
    expect(affinity.prefixes).not.toContain(affinity.canonical);
  });

  test("an agent-style turn (+3) matches the minus-3 prefix", () => {
    const previous = [turn("user", "a")];
    const next = [...previous, turn("assistant", "b"), turn("user", "tool"), turn("tool", "r")];
    const affinity = conversationAffinity(next)!;
    const expected = conversationAffinity(previous)!.canonical;
    expect(affinity.prefixes[1]).toBe(expected);
    expect(affinity.prefixes).toHaveLength(2);
    expect(affinity.prefixes[0]).not.toBe(expected);
  });

  test("a +4 turn matches the minus-4 prefix", () => {
    const previous = [turn("user", "a"), turn("assistant", "b")];
    const next = [
      ...previous,
      turn("user", "c"),
      turn("assistant", "d"),
      turn("user", "tool"),
      turn("tool", "r"),
    ];
    const affinity = conversationAffinity(next)!;
    expect(affinity.prefixes[2]).toBe(conversationAffinity(previous)!.canonical);
    expect(affinity.prefixes).toHaveLength(3);
  });

  test("candidates shorten with conversation length (n<3)", () => {
    const one = conversationAffinity([turn("user", "a")])!;
    expect(one.prefixes).toEqual([]);
    const two = conversationAffinity([turn("user", "a"), turn("assistant", "b")])!;
    expect(two.prefixes).toEqual([]);
    const three = conversationAffinity([turn("user", "a"), turn("assistant", "b"), turn("user", "c")])!;
    expect(three.prefixes).toHaveLength(1);
    expect(three.prefixes[0]).toBe(conversationAffinity([turn("user", "a")])!.canonical);
    const four = conversationAffinity([
      turn("user", "a"),
      turn("assistant", "b"),
      turn("user", "c"),
      turn("assistant", "d"),
    ])!;
    expect(four.prefixes).toHaveLength(2);
  });

  test("non-array and empty inputs are undefined", () => {
    expect(conversationAffinity(undefined)).toBeUndefined();
    expect(conversationAffinity(null)).toBeUndefined();
    expect(conversationAffinity("not an array")).toBeUndefined();
    expect(conversationAffinity({ role: "user", content: "x" })).toBeUndefined();
    expect(conversationAffinity(42)).toBeUndefined();
    expect(conversationAffinity([])).toBeUndefined();
  });

  test("every derived key is namespaced conv:<hex64>", () => {
    const affinity = conversationAffinity([
      turn("system", "s"),
      turn("user", "a"),
      turn("assistant", "b"),
      turn("user", "c"),
      turn("assistant", "d"),
      turn("user", "e"),
    ])!;
    expect(affinity.canonical).toMatch(CONV_KEY_RE);
    for (const key of affinity.prefixes) expect(key).toMatch(CONV_KEY_RE);
  });
});
