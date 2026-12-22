/**
 * The capped request-body readers (src/httpapi/body.ts): every parsed request
 * body is bounded — an over-cap body throws `BodyLimitError` before any parse
 * ever sees it, via the declared `content-length` (fast path) or the
 * streaming byte count. Handlers map it to the 413 envelope
 * (specs/contracts/client-gateway.md); the cap itself is the configured
 * `server.maxRequestBodyBytes` (default 4 MiB — src/config/schema.ts), so
 * every call here states the cap explicitly, like the wired handlers do.
 * The multipart side (ADR-019 D6) parses the form's parts as raw bytes,
 * rebuilds them at a gateway-chosen boundary, and preserves every non-model
 * part byte-for-byte across the round-trip.
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_MAX_REQUEST_BODY_BYTES } from "../config/schema.ts";
import {
  BodyLimitError,
  MultipartParseError,
  type MultipartPart,
  buildMultipartBody,
  findPart,
  multipartBoundary,
  newMultipartBoundary,
  parseMultipartBody,
  partText,
  readJsonBody,
  readMultipartBody,
  setPartValue,
} from "./body.ts";

describe("readJsonBody", () => {
  test("parses a body under the configured cap", async () => {
    const request = new Request("http://gateway/", {
      method: "POST",
      body: JSON.stringify({ model: "alpha/gpt-4o" }),
    });
    expect(await readJsonBody(request, DEFAULT_MAX_REQUEST_BODY_BYTES)).toEqual({ model: "alpha/gpt-4o" });
  });

  test("a declared content-length over the cap fails before reading", async () => {
    const request = new Request("http://gateway/", {
      method: "POST",
      headers: { "content-length": String(DEFAULT_MAX_REQUEST_BODY_BYTES + 1) },
      body: "{}",
    });
    await expect(readJsonBody(request, DEFAULT_MAX_REQUEST_BODY_BYTES)).rejects.toBeInstanceOf(BodyLimitError);
  });

  test("a streamed body over the cap throws without buffering the remainder", async () => {
    const request = new Request("http://gateway/", { method: "POST", body: "1234567890" });
    await expect(readJsonBody(request, 8)).rejects.toBeInstanceOf(BodyLimitError);
  });

  test("a streamed body exactly at the cap parses", async () => {
    const request = new Request("http://gateway/", { method: "POST", body: "12345678" });
    expect(await readJsonBody(request, 8)).toEqual(12345678);
  });
});

/* ------------------------------------------------------------------ *
 * multipart/form-data (ADR-019 D6): boundary extraction, the byte
 * parser, the rebuild, and the capped read — every non-`model` part
 * survives a parse/rebuild round-trip byte-for-byte.
 * ------------------------------------------------------------------ */

/** A form builder the tests control byte-for-byte (always CRLF framing). */
function buildForm(
  boundary: string,
  parts: Array<{ name: string; value: string | Uint8Array; filename?: string; contentType?: string }>,
): Buffer {
  const enc = (s: string): Buffer => Buffer.from(s, "utf8");
  const pieces: Buffer[] = [];
  for (const part of parts) {
    pieces.push(
      enc(`--${boundary}\r\n`),
      enc(`Content-Disposition: form-data; name="${part.name}"`),
      ...(part.filename !== undefined ? [enc(`; filename="${part.filename}"`)] : []),
      enc("\r\n"),
      ...(part.contentType !== undefined ? [enc(`Content-Type: ${part.contentType}\r\n`)] : []),
      enc("\r\n"),
      typeof part.value === "string" ? enc(part.value) : Buffer.from(part.value),
      enc("\r\n"),
    );
  }
  pieces.push(enc(`--${boundary}--\r\n`));
  return Buffer.concat(pieces);
}

describe("multipartBoundary", () => {
  test("extracts bare and quoted boundaries from a multipart content-type", () => {
    expect(multipartBoundary("multipart/form-data; boundary=abc123")).toBe("abc123");
    expect(multipartBoundary('multipart/form-data; boundary="quoted boundary"')).toBe("quoted boundary");
    expect(multipartBoundary("multipart/form-data;charset=utf-8;boundary=late")).toBe("late");
  });

  test("undefined for anything that is not a boundary-carrying multipart form", () => {
    expect(multipartBoundary("application/json")).toBeUndefined();
    expect(multipartBoundary("multipart/form-data")).toBeUndefined();
    expect(multipartBoundary("multipart/form-data; charset=utf-8")).toBeUndefined();
    expect(multipartBoundary(null)).toBeUndefined();
    expect(multipartBoundary(undefined)).toBeUndefined();
  });
});

describe("parseMultipartBody / buildMultipartBody", () => {
  const BINARY = Uint8Array.from([0, 1, 2, 0x0d, 0x0a, 0x2d, 0x2d, 255, 254, 7]); // CRLF and "--" lookalikes inside

  test("parses every part with its raw bytes, name, filename and content-type", () => {
    const file = Buffer.concat([Buffer.from("audio bytes"), Buffer.from(BINARY)]);
    const body = buildForm("bnd", [
      { name: "model", value: "whisper-alias" },
      { name: "file", value: file, filename: "clip.wav", contentType: "audio/wav" },
      { name: "prompt", value: "héllo — ünïcode" },
    ]);
    const parts = parseMultipartBody(body, "bnd");
    expect(parts.map((p) => p.name)).toEqual(["model", "file", "prompt"]);
    expect(partText(parts[0] as MultipartPart)).toBe("whisper-alias");
    expect(parts[1]?.filename).toBe("clip.wav");
    expect(parts[1]?.contentType).toBe("audio/wav");
    expect(Buffer.from(parts[1]?.value ?? []).equals(file)).toBe(true);
    expect(partText(parts[2] as MultipartPart)).toBe("héllo — ünïcode");
  });

  test("a parse/rebuild round-trip preserves the non-model parts byte-for-byte", () => {
    const file = Buffer.concat([Buffer.from(BINARY), Buffer.from(BINARY)]);
    const body = buildForm("orig-boundary", [
      { name: "model", value: "whisper-alias" },
      { name: "file", value: file, filename: "clip.wav", contentType: "audio/wav" },
      { name: "prompt", value: "keep\r\ncrlf\r\nlines" },
    ]);
    const parts = parseMultipartBody(body, "orig-boundary");
    const rebuilt = buildMultipartBody(parts, "gw-boundary");
    const reParsed = parseMultipartBody(rebuilt, "gw-boundary");
    expect(reParsed).toHaveLength(3);
    // the untouched parts' header blocks and payloads are byte-identical
    for (const name of ["file", "prompt"]) {
      const before = parts.find((p) => p.name === name);
      const after = reParsed.find((p) => p.name === name);
      expect(Buffer.from(after?.headerBlock ?? []).equals(Buffer.from(before?.headerBlock ?? []))).toBe(true);
      expect(Buffer.from(after?.value ?? []).equals(Buffer.from(before?.value ?? []))).toBe(true);
    }
    // the framing itself carries the new boundary; the old one is gone
    expect(rebuilt.toString("latin1")).toContain("--gw-boundary--");
    expect(rebuilt.toString("latin1")).not.toContain("orig-boundary");
  });

  test("the model part rewrites per attempt without touching the others", () => {
    const body = buildForm("bnd", [
      { name: "model", value: "alias-one" },
      { name: "file", value: Buffer.from(BINARY) },
    ]);
    const parts = parseMultipartBody(body, "bnd");
    const modelPart = findPart(parts, "model");
    if (modelPart === undefined) throw new Error("no model part");
    expect(partText(modelPart)).toBe("alias-one");
    setPartValue(modelPart, Buffer.from("provider-native-model", "utf8"));
    const after = parseMultipartBody(buildMultipartBody(parts, "bnd2"), "bnd2");
    expect(partText(findPart(after, "model") as MultipartPart)).toBe("provider-native-model");
    const relayedFile = findPart(after, "file");
    if (relayedFile === undefined) throw new Error("no file part");
    expect(Buffer.from(relayedFile.value).equals(Buffer.from(BINARY))).toBe(true);
  });

  test("newMultipartBoundary yields safe, unique boundaries", () => {
    const a = newMultipartBoundary();
    const b = newMultipartBoundary();
    expect(a).toMatch(/^gateway-[0-9a-f]{32}$/);
    expect(b).toMatch(/^gateway-[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(70); // RFC 2046 boundary length bound
  });

  test("structurally broken forms throw MultipartParseError", () => {
    // no delimiter at all
    expect(() => parseMultipartBody(Buffer.from("garbage, no boundary here"), "bnd")).toThrow(MultipartParseError);
    // a boundary line not terminated by a line break
    expect(() => parseMultipartBody(Buffer.from("--bndnotabreak"), "bnd")).toThrow(MultipartParseError);
    // part headers never terminated by a blank line
    expect(() => parseMultipartBody(Buffer.from("--bnd\r\nContent-Disposition: form-data; name=\"x\"\r\n--bnd--\r\n"), "bnd")).toThrow(
      MultipartParseError,
    );
    // a part with no Content-Disposition name
    expect(() => parseMultipartBody(Buffer.from("--bnd\r\nX-Other: 1\r\n\r\nvalue\r\n--bnd--\r\n"), "bnd")).toThrow(MultipartParseError);
    // truncated form — the closing boundary is missing
    expect(() => parseMultipartBody(Buffer.from("--bnd\r\n\r\nvalue\r\n"), "bnd")).toThrow(MultipartParseError);
  });
});

describe("readMultipartBody", () => {
  test("reads and parses a multipart request under the cap", async () => {
    const body = buildForm("bnd", [{ name: "model", value: "whisper-alias" }]);
    const request = new Request("http://gateway/llm/v1/audio/transcriptions", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=bnd" },
      body,
    });
    const parts = await readMultipartBody(request, DEFAULT_MAX_REQUEST_BODY_BYTES);
    expect(parts.map((p) => p.name)).toEqual(["model"]);
  });

  test("a declared content-length over the cap fails before reading — 413 path", async () => {
    const request = new Request("http://gateway/", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=bnd",
        "content-length": String(DEFAULT_MAX_REQUEST_BODY_BYTES + 1),
      },
      body: "--bnd--\r\n",
    });
    await expect(readMultipartBody(request, DEFAULT_MAX_REQUEST_BODY_BYTES)).rejects.toBeInstanceOf(BodyLimitError);
  });

  test("a streamed body over the cap throws without buffering the remainder", async () => {
    const body = buildForm("bnd", [{ name: "model", value: "alias" }, { name: "pad", value: "x".repeat(64) }]);
    const request = new Request("http://gateway/", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=bnd" },
      body,
    });
    await expect(readMultipartBody(request, 16)).rejects.toBeInstanceOf(BodyLimitError);
  });

  test("a body that is not a boundary-carrying multipart form is a parse error — 400 path", async () => {
    const request = new Request("http://gateway/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await expect(readMultipartBody(request, DEFAULT_MAX_REQUEST_BODY_BYTES)).rejects.toBeInstanceOf(MultipartParseError);
  });
});
