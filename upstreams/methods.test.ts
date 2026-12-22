/**
 * Tests for the canonical OpenAI method table (ADR-019,
 * specs/decisions/full-openai-method-surface.md): the table's exact
 * membership, wire shapes (verb, body kind), model scoping, immutability,
 * and the lookup the route mount and the dispatch classify through.
 */
import { describe, expect, test } from "bun:test";
import { OPENAI_HTTP_METHODS, OPENAI_METHODS, findOpenAiMethod } from "./methods.ts";

describe("the canonical OpenAI method table", () => {
  test("covers exactly the twelve ADR-019 methods (groups A+B+D)", () => {
    expect(OPENAI_METHODS.map((method) => method.path).sort()).toEqual(
      [
        "audio/speech",
        "audio/transcriptions",
        "audio/translations",
        "chat/completions",
        "completions",
        "embeddings",
        "images/edits",
        "images/generations",
        "images/variations",
        "moderations",
        "responses",
        "reasoning",
      ].sort(),
    );
  });

  test("every entry is a POST — the deferred non-POST verbs stay unused", () => {
    for (const method of OPENAI_METHODS) {
      expect(method.httpMethod).toBe("POST");
    }
  });

  test("the JSON/multipart split matches the OpenAI wire format", () => {
    const json = OPENAI_METHODS.filter((method) => method.bodyKind === "json").map((m) => m.path);
    const multipart = OPENAI_METHODS.filter((method) => method.bodyKind === "multipart").map(
      (m) => m.path,
    );
    expect(json.sort()).toEqual(
      ["audio/speech", "chat/completions", "completions", "embeddings", "images/generations", "moderations", "reasoning", "responses"].sort(),
    );
    expect(multipart.sort()).toEqual(
      ["audio/transcriptions", "audio/translations", "images/edits", "images/variations"].sort(),
    );
  });

  test("every adopted method is model-scoped", () => {
    for (const method of OPENAI_METHODS) {
      expect(method.modelScoped).toBe(true);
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

  test("the verb union is the full OpenAI surface (GET, POST, PUT, DELETE)", () => {
    expect([...OPENAI_HTTP_METHODS]).toEqual(["GET", "POST", "PUT", "DELETE"]);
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
    expect(findOpenAiMethod("chat/completions", "GET")).toBeUndefined();
    expect(findOpenAiMethod("no-such-method", "POST")).toBeUndefined();
  });
});
