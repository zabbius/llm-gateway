/**
 * Tests for the canonical OpenAI method table (ADR-019,
 * specs/decisions/019-full-openai-method-surface.md): the table's exact
 * membership, the verb, immutability, and the lookup the route mount and the
 * dispatch classify through.
 */
import { describe, expect, test } from "bun:test";
import { OPENAI_HTTP_METHODS, OPENAI_METHODS, findOpenAiMethod } from "./methods.ts";

describe("the canonical OpenAI method table", () => {
  test("covers exactly the ADR-019 completion pair", () => {
    expect(OPENAI_METHODS.map((method) => method.path).sort()).toEqual(["chat/completions", "completions"].sort());
  });

  test("every entry is a POST", () => {
    for (const method of OPENAI_METHODS) {
      expect(method.httpMethod).toBe("POST");
    }
  });

  test("paths are unique and upstream-relative — no leading slash, no model in the path", () => {
    const paths = OPENAI_METHODS.map((method) => method.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const path of paths) {
      expect(path.startsWith("/")).toBe(false);
      expect(path.includes("{")).toBe(false);
    }
  });

  test("the table and every entry are frozen — the surface is not mutable state", () => {
    expect(Object.isFrozen(OPENAI_METHODS)).toBe(true);
    for (const method of OPENAI_METHODS) {
      expect(Object.isFrozen(method)).toBe(true);
    }
  });

  test("the verb union is the served surface (POST)", () => {
    expect([...OPENAI_HTTP_METHODS]).toEqual(["POST"]);
  });

  test("findOpenAiMethod resolves each entry by path and verb", () => {
    for (const method of OPENAI_METHODS) {
      expect(findOpenAiMethod(method.path, method.httpMethod)).toEqual(method);
    }
  });

  test("findOpenAiMethod answers undefined outside the table — unknown path or wrong verb", () => {
    expect(findOpenAiMethod("files", "POST")).toBeUndefined(); // group C: deferred
    expect(findOpenAiMethod("fine_tuning/jobs", "POST")).toBeUndefined(); // group C: deferred
    expect(findOpenAiMethod("batches", "POST")).toBeUndefined(); // group C: deferred
    expect(findOpenAiMethod("embeddings", "POST")).toBeUndefined(); // not adopted
    expect(findOpenAiMethod("moderations", "POST")).toBeUndefined(); // not adopted
    expect(findOpenAiMethod("images/generations", "POST")).toBeUndefined(); // not adopted
    expect(findOpenAiMethod("audio/transcriptions", "POST")).toBeUndefined(); // not adopted
    expect(findOpenAiMethod("responses", "POST")).toBeUndefined(); // not adopted
    expect(findOpenAiMethod("reasoning", "POST")).toBeUndefined(); // not adopted
    expect(findOpenAiMethod("no-such-method", "POST")).toBeUndefined();
  });
});
