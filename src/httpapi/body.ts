/**
 * The request-body readers for the dispatch's two body kinds — the JSON
 * methods and the multipart methods of the canonical OpenAI method table
 * (ADR-019) — plus `POST /api/login` (JSON). Both read the body under the
 * configured byte cap (`server.maxRequestBodyBytes`, default 4 MiB —
 * specs/domains/configuration.md; schema.ts owns the validation and the
 * default, this module only enforces it): an over-limit request is answered
 * 413 (specs/contracts/client-gateway.md) before any upstream contact and
 * before any parse ever sees it, so one giant body cannot buffer the whole
 * process. The listener is deliberately not given the runtime's own body
 * limit — a runtime-level rejection would bypass the OpenAI envelope; here
 * every 413 is an envelope.
 *
 * The multipart side (ADR-019 D6): a `multipart/form-data` body is buffered
 * whole under the same cap, parsed into its parts at the declared boundary,
 * and handed to the dispatch, which rewrites the `model` part per failover
 * attempt and rebuilds the form with a fresh gateway boundary. Binary part
 * payloads are kept as raw bytes — never decoded, transformed, or logged.
 */

/** The body exceeded the configured request-body cap — the caller answers 413. */
export class BodyLimitError extends Error {
  constructor(maxBytes: number) {
    super(`request body exceeds the ${maxBytes}-byte limit`);
    this.name = "BodyLimitError";
  }
}

/** A structurally broken `multipart/form-data` body — the caller answers 400. */
export class MultipartParseError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "MultipartParseError";
  }
}

/**
 * The shared capped read behind both body readers: the declared
 * `content-length` fails fast before reading, the stream is cancelled (the
 * remainder never buffered) as soon as more than `maxBytes` has arrived, and
 * an empty body is a parse error for the caller to map — the same behavior
 * `c.req.json()` had, minus the unbounded read.
 */
export async function readRawBody(request: Request, maxBytes: number): Promise<Buffer> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new BodyLimitError(maxBytes);
  }
  const reader = request.body?.getReader();
  if (reader === undefined) throw new SyntaxError("the request body is empty");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new BodyLimitError(maxBytes);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Parse the request's JSON body under `maxBytes` — the configured
 * `server.maxRequestBodyBytes` cap, which every caller takes from the
 * entry point's redacted config view. Throws `BodyLimitError` for an
 * over-cap body and a parse error for an empty or malformed body.
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  return JSON.parse((await readRawBody(request, maxBytes)).toString("utf8"));
}

/* ------------------------------------------------------------------ *
 * multipart/form-data (ADR-019 D6): parse the form's parts, preserve
 * every byte of them, rewrite the `model` part, rebuild per attempt.
 * ------------------------------------------------------------------ */

/**
 * One parsed multipart part. `headerBlock` and `value` are the part's raw
 * bytes exactly as received — a rebuild copies them verbatim, so every
 * non-`model` part survives a gateway round-trip byte-for-byte.
 */
export interface MultipartPart {
  /** The part's `name` parameter (Content-Disposition) — required for form-data. */
  readonly name: string;
  /** The part's `filename` parameter when it carries a file. */
  readonly filename?: string;
  /** The part's declared Content-Type when it sent one. */
  readonly contentType?: string;
  /** The raw header block (between the boundary line and the blank line). */
  readonly headerBlock: Uint8Array;
  /** The part's payload bytes, exactly as received. Rewritten only for `model`. */
  value: Uint8Array;
}

/**
 * Extract the boundary parameter from a `Content-Type` header — `undefined`
 * unless the media type is `multipart/form-data` and a non-empty boundary
 * is declared (quoted or bare).
 */
export function multipartBoundary(contentType: string | null | undefined): string | undefined {
  if (contentType === null || contentType === undefined) return undefined;
  const [mediaType, ...params] = contentType.split(";");
  if (mediaType === undefined || mediaType.trim().toLowerCase() !== "multipart/form-data") return undefined;
  for (const param of params) {
    const eq = param.indexOf("=");
    if (eq === -1) continue;
    if (param.slice(0, eq).trim().toLowerCase() !== "boundary") continue;
    let value = param.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (value.length > 0) return value;
  }
  return undefined;
}

/** A quoted-string parameter value with its escapes folded, or the bare token. */
function paramValue(raw: string): string {
  let value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return value;
}

/** The form fields of one part's header block — undefined without a usable name. */
function partFields(headerText: string): Omit<MultipartPart, "headerBlock" | "value"> | undefined {
  let name: string | undefined;
  let filename: string | undefined;
  let contentType: string | undefined;
  for (const line of headerText.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const header = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (header === "content-disposition") {
      const [disposition, ...params] = value.split(";");
      if (disposition === undefined || disposition.trim().toLowerCase() !== "form-data") continue;
      for (const param of params) {
        const eq = param.indexOf("=");
        if (eq === -1) continue;
        const key = param.slice(0, eq).trim().toLowerCase();
        if (key === "name" && name === undefined) name = paramValue(param.slice(eq + 1));
        if (key === "filename" && filename === undefined) filename = paramValue(param.slice(eq + 1));
      }
    } else if (header === "content-type" && contentType === undefined) {
      contentType = value;
    }
  }
  if (name === undefined) return undefined;
  return {
    name,
    ...(filename !== undefined ? { filename } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
  };
}

/** The first header/value separator — a blank line — after `from`. */
function indexOfHeaderEnd(buffer: Buffer, from: number): { start: number; after: number } | undefined {
  const crlf2 = buffer.indexOf("\r\n\r\n", from);
  const lf2 = buffer.indexOf("\n\n", from);
  if (crlf2 === -1 && lf2 === -1) return undefined;
  if (crlf2 === -1 || (lf2 !== -1 && lf2 < crlf2)) return { start: lf2, after: lf2 + 2 };
  return { start: crlf2, after: crlf2 + 4 };
}

/**
 * Parse a buffered `multipart/form-data` body at its boundary — the whole
 * form is already in memory (the cap was enforced by the reader), so this
 * is pure byte scanning. Every part's header block and payload are kept as
 * the raw received bytes; the line break preceding a delimiter belongs to
 * the delimiter (RFC 2046), not to the payload. Throws `MultipartParseError`
 * for a body the boundary grammar cannot explain: no delimiter, a boundary
 * line without a line break, unterminated part headers, or a truncated form
 * (no closing delimiter). A preamble or epilogue around the parts is ignored.
 */
export function parseMultipartBody(body: Uint8Array, boundary: string): MultipartPart[] {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const delimiter = Buffer.from(`--${boundary}`, "utf8");
  const first = buffer.indexOf(delimiter);
  if (first === -1) throw new MultipartParseError("the body carries no multipart boundary");
  let cursor = first + delimiter.byteLength;
  const parts: MultipartPart[] = [];
  for (;;) {
    if (buffer[cursor] === 0x2d && buffer[cursor + 1] === 0x2d) break; // closing delimiter; epilogue ignored
    if (buffer[cursor] === 0x0d && buffer[cursor + 1] === 0x0a) cursor += 2;
    else if (buffer[cursor] === 0x0a) cursor += 1;
    else throw new MultipartParseError("a boundary line is not terminated by a line break");
    const headerEnd = indexOfHeaderEnd(buffer, cursor);
    if (headerEnd === undefined) throw new MultipartParseError("a part's headers are not terminated by a blank line");
    const fields = partFields(buffer.subarray(cursor, headerEnd.start).toString("utf8"));
    if (fields === undefined) throw new MultipartParseError("a part carries no Content-Disposition form-data name");
    const next = buffer.indexOf(delimiter, headerEnd.after);
    if (next === -1) throw new MultipartParseError("the form is truncated — the closing boundary is missing");
    let valueEnd = next;
    if (valueEnd > headerEnd.after && buffer[valueEnd - 1] === 0x0a) valueEnd -= 1;
    if (valueEnd > headerEnd.after && buffer[valueEnd - 1] === 0x0d) valueEnd -= 1;
    parts.push({ ...fields, headerBlock: buffer.subarray(cursor, headerEnd.start), value: buffer.subarray(headerEnd.after, valueEnd) });
    cursor = next + delimiter.byteLength;
  }
  return parts;
}

/**
 * Rebuild a multipart form from parsed parts at `boundary` — the framing the
 * gateway controls (a fresh boundary per attempt, `newMultipartBoundary`),
 * the part bytes it preserves (headerBlock + value verbatim). Always the
 * canonical CRLF framing with an empty epilogue.
 */
export function buildMultipartBody(parts: readonly MultipartPart[], boundary: string): Buffer {
  const pieces: Uint8Array[] = [];
  for (const part of parts) {
    pieces.push(
      Buffer.from(`--${boundary}\r\n`, "utf8"),
      part.headerBlock,
      Buffer.from("\r\n\r\n", "utf8"),
      part.value,
      Buffer.from("\r\n", "utf8"),
    );
  }
  pieces.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return Buffer.concat(pieces);
}

/**
 * A fresh gateway boundary for one rebuilt form — 128 bits of randomness in
 * the RFC 2046 bchar set, so it can never collide with a part payload the
 * parser just accepted (a payload containing `\\r\\n--<boundary>` would have
 * ended that part before it reached the dispatch).
 */
export function newMultipartBoundary(): string {
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  return `gateway-${Buffer.from(random).toString("hex")}`;
}

/** The part named `name` — first one wins when a form repeats a field. */
export function findPart(parts: readonly MultipartPart[], name: string): MultipartPart | undefined {
  return parts.find((part) => part.name === name);
}

/** The part's payload as text (UTF-8) — for the form's textual fields. */
export function partText(part: MultipartPart): string {
  return Buffer.from(part.value.buffer, part.value.byteOffset, part.value.byteLength).toString("utf8");
}

/** Replace a part's payload — the `model` rewrite (D6) is the only caller. */
export function setPartValue(part: MultipartPart, value: Uint8Array): void {
  part.value = value;
}

/**
 * Read and parse the request's `multipart/form-data` body under `maxBytes` —
 * the same configured cap as the JSON reader: an over-cap body throws
 * `BodyLimitError` (the caller answers 413 before any upstream contact), a
 * body that is not a boundary-carrying multipart form throws
 * `MultipartParseError` (the caller answers 400), and an empty body throws
 * the shared parse error. Returns the parsed parts.
 */
export async function readMultipartBody(request: Request, maxBytes: number): Promise<MultipartPart[]> {
  const bytes = await readRawBody(request, maxBytes);
  const boundary = multipartBoundary(request.headers.get("content-type"));
  if (boundary === undefined) {
    throw new MultipartParseError("the request is not a multipart/form-data body with a boundary");
  }
  return parseMultipartBody(bytes, boundary);
}
