/**
 * The layer dependency contract (specs/architecture/layers.md, invariants 1–7
 * and the documented type-only edges): runtime imports point strictly
 * downward — config → nothing in-repo; gateway → never the HTTP layer;
 * upstreams → never the gateway core or the HTTP layer; concrete upstream
 * modules are named only by the entry point's UPSTREAM_MODULES bundle. The
 * documented exceptions are listed as the explicit allowlist below; an import
 * that is not on the allowlist and crosses a forbidden edge fails here.
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

function tsFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name)) out.push(p);
    }
  };
  walk(join(ROOT, "src"));
  walk(join(ROOT, "upstreams"));
  walk(join(ROOT, "web", "src"));
  return out
    .filter((p) => !p.includes(`${ROOT}/upstreams/opencode-free`))
    .filter((p) => !/\.test\.tsx?$/.test(p)) // the invariants govern production imports; test fixtures wire modules directly
    .sort();
}

const IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;\n]*?from\s+"([^"]+)"/g;

/** repo-root-relative path of the module a file imports, or null for external/builtin */
function resolveImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null; // builtin or npm package
  const target = resolve(fromFile, "..", spec);
  return relative(ROOT, target);
}

describe("layer import contract (specs/architecture/layers.md)", () => {
  it("runtime imports never cross a forbidden upward edge", () => {
    // Documented deliberate edges (layers.md "Invariants" preamble + api-docs.md):
    // - src/gateway/session-directory.ts + conversation-key.ts import the two
    //   DEFAULT_* constants from src/config/schema.ts (values only);
    // - type folders' config.ts + the interface re-export import the grammar
    //   helpers / vocabulary from src/config/schema.ts (ADR-017's one edge);
    // - openapi.test.ts imports the openai-compatible descriptor (the one
    //   deliberate test edge, api-docs.md).
    const ALLOWED = [
      "src/gateway/session-directory.ts -> src/config/schema.ts",
      "src/gateway/conversation-key.ts -> src/config/schema.ts",
      "upstreams/upstream.ts -> src/config/schema.ts",
      "upstreams/openai-compatible/config.ts -> src/config/schema.ts",
      "src/httpapi/openapi.test.ts -> upstreams/openai-compatible/config.ts",
    ];
    const violations: string[] = [];
    for (const file of tsFiles()) {
      const rel = relative(ROOT, file);
      const text = readFileSync(file, "utf-8");
      for (const m of text.matchAll(IMPORT)) {
        const target = resolveImport(file, m[1]!);
        if (target === null) continue;
        const edge = `${rel} -> ${target}`;
        if (ALLOWED.includes(edge)) continue;
        const inDir = (dir: string) => rel.startsWith(`${dir}/`);
        const toDir = (dir: string) => target.startsWith(`${dir}/`);
        // config imports no gateway/httpapi/upstreams (invariant 1 + ADR-017 edge aside)
        if (inDir("src/config") && (toDir("src/gateway") || toDir("src/httpapi") || target.startsWith("upstreams/"))) {
          violations.push(edge);
          continue;
        }
        // gateway core never imports the HTTP layer (invariant 3)
        if (inDir("src/gateway") && toDir("src/httpapi")) {
          violations.push(edge);
          continue;
        }
        // upstreams never import the gateway core or the HTTP layer (invariant 5)
        if (target.startsWith("upstreams/") === false && inDir("upstreams") === false && false) continue;
        if (rel.startsWith("upstreams/") && (toDir("src/gateway") || toDir("src/httpapi"))) {
          violations.push(edge);
          continue;
        }
        // concrete upstream modules are named only by the entry point (invariant 2)
        // plus the src/upstreams shims — the stable mount address (ADR-017 D6)
        if (/^upstreams\/[^/]+\/index\.ts$/.test(target) && rel !== "src/index.ts" && !inDir("src/upstreams")) {
          violations.push(`${edge} (concrete module named outside UPSTREAM_MODULES)`);
          continue;
        }
        // the HTTP layer reaches upstreams only through the src/upstreams shims
        // (type-only vocabulary plus the three documented runtime values)
        if (inDir("src/httpapi") && target.startsWith("upstreams/") && !target.startsWith("upstreams/testing/")) {
          violations.push(`${edge} (httpapi bypassed the src/upstreams shim)`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
