/**
 * The spec system's own structural contract (specs/META.md "Validation
 * checklist", specs/INDEX.md "File Listing"): the tree META.md declares is the
 * tree on disk, INDEX.md lists every spec file, every cross-reference link
 * resolves to an existing file and heading, ADR numbers are unique and
 * contiguous from 001, and every domain/contract doc carries its META.md
 * template sections. A violation here is spec-system drift — fix the spec, not
 * the test.
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SPECS = join(ROOT, "specs");

function specFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".md")) out.push(p);
    }
  };
  walk(SPECS);
  return out.sort();
}

/** GitHub-style heading slug: lowercase, drop punctuation, spaces -> hyphens. */
function headingSlugs(text: string): Set<string> {
  const slugs = new Set<string>();
  let inCode = false;
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = line.match(/^#{1,6}\s+(.*)$/);
    if (!m) continue;
    const t = m[1]
      .trim()
      .toLowerCase()
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s/g, "-");
    slugs.add(t);
  }
  return slugs;
}

const FILES = specFiles();
const TEXTS = new Map(FILES.map((p) => [p, readFileSync(p, "utf-8")]));
const SLUGS = new Map([...TEXTS].map(([p, t]) => [p, headingSlugs(t)]));

describe("spec system structure (META.md, INDEX.md)", () => {
  it("META.md's File Organization tree names exactly the spec files on disk", () => {
    const meta = TEXTS.get(join(SPECS, "META.md"))!;
    const section = meta.split("## File Organization")[1]!.split("## Naming Conventions")[0]!;
    const listed = new Set<string>();
    let inCode = false;
    for (const line of section.split("\n")) {
      if (line.trim().startsWith("```")) {
        inCode = !inCode;
        continue;
      }
      if (!inCode) continue;
      const m = line.match(/[├└]──\s+(\S+)/);
      if (m && m[1].endsWith(".md")) listed.add(m[1]);
    }
    const base = (p: string) => p.split("/").pop()!;
    const actual = new Set(FILES.map(base));
    const missing = [...actual].filter((f) => !listed.has(f));
    const stale = [...listed].filter((f) => !actual.has(f));
    expect(missing).toEqual([]);
    expect(stale).toEqual([]);
  });

  it("INDEX.md's File Listing names every spec file and its counts line matches", () => {
    const index = TEXTS.get(join(SPECS, "INDEX.md"))!;
    const section = index.split("## File Listing")[1]!;
    const listed = new Set<string>();
    let inCode = false;
    for (const line of section.split("\n")) {
      if (line.trim().startsWith("```")) {
        inCode = !inCode;
        continue;
      }
      if (!inCode) continue;
      const m = line.match(/[├└]──\s+(\S+)/);
      if (m && m[1].endsWith(".md")) listed.add(m[1]);
    }
    const basenames = new Set(FILES.map((p) => p.split("/").pop()!));
    for (const b of basenames) expect(listed.has(b)).toBe(true);
    const counts = index.match(
      /All (\d+) spec files \((\d+) architecture \+ (\d+) domain \+ (\d+) contracts \+ (\d+) ADRs\)/,
    );
    expect(counts).not.toBeNull();
    const n = (s: string) => FILES.filter((p) => p.includes(`/${s}/`)).length;
    expect(Number(counts![2])).toBe(n("architecture"));
    expect(Number(counts![3])).toBe(n("domains"));
    expect(Number(counts![4])).toBe(n("contracts"));
    expect(Number(counts![5])).toBe(n("decisions") - 1); // _template.md is not an ADR
    expect(Number(counts![1])).toBe(
      FILES.length - 4, // the four groups exclude META.md, this INDEX, CODING_STANDARDS.md, and the ADR template
    );
  });

  it("every markdown cross-reference resolves to an existing file and heading", () => {
    const link = /\[[^\]]*\]\(([^)\s]+)\)/g;
    const broken: string[] = [];
    for (const [p, text] of TEXTS) {
      let inCode = false;
      for (const [i, line] of text.split("\n").entries()) {
        if (line.trim().startsWith("```")) {
          inCode = !inCode;
          continue;
        }
        if (inCode) continue;
        const prose = line.replace(/`[^`]*`/g, '""');
        for (const m of prose.matchAll(link)) {
          const target = m[1];
          if (/^(https?:|mailto:)/.test(target)) continue;
          let [path, anchor] = target.split("#") as [string, string | undefined];
          const tpath = path
            ? resolve(p, "..", path)
            : p;
          const isSpec = TEXTS.has(tpath);
          if (!isSpec && !statSync(tpath, { throwIfNoEntry: false })) {
            broken.push(`${relative(ROOT, p)}:${i + 1} -> ${target}`);
            continue;
          }
          if (anchor && (!isSpec || !SLUGS.get(tpath)!.has(anchor))) {
            broken.push(`${relative(ROOT, p)}:${i + 1} -> ${target}`);
          }
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("ADR numbers are unique and contiguous from 001", () => {
    const nums = FILES.filter((p) => p.includes("/decisions/"))
      .map((p) => p.split("/").pop()!)
      .filter((f) => f !== "_template.md")
      .map((f) => Number(f.match(/^(\d{3})-/)![1]));
    expect(new Set(nums).size).toBe(nums.length);
    expect([...nums].sort((a, b) => a - b)).toEqual(
      Array.from({ length: nums.length }, (_, i) => i + 1),
    );
  });

  it("every domain and contract doc carries its META.md template sections in order", () => {
    const required = (rel: string): string[] | null => {
      if (/^specs\/domains\/[^/]+\.md$/.test(rel)) {
        return ["Purpose", "Key Files", "Core Types", "Flow", "Invariants", "Configuration", "Extension Points", "Related Specs"];
      }
      if (/^specs\/domains\/[^/]+\/README\.md$/.test(rel)) {
        return ["Purpose", "Key Files", "Core Types", "Flow", "Invariants", "Configuration", "Extension Points", "Related Specs"];
      }
      if (/^specs\/domains\/[^/]+\/[^/]+\.md$/.test(rel)) {
        return ["Role", "Key Files", "Behavior", "Error Handling", "Invariants", "Related Specs"];
      }
      if (/^specs\/contracts\/[^/]+\.md$/.test(rel)) {
        return ["Boundary Rule", "Interfaces", "Initialization", "Data Flow Across Boundary", "Error Propagation", "Breaking Change Checklist"];
      }
      return null;
    };
    const problems: string[] = [];
    for (const p of FILES) {
      const rel = relative(ROOT, p);
      const need = required(rel);
      if (!need) continue;
      let inCode = false;
      const heads: string[] = [];
      for (const line of TEXTS.get(p)!.split("\n")) {
        if (line.trim().startsWith("```")) {
          inCode = !inCode;
          continue;
        }
        if (!inCode && /^#{2,3}\s+/.test(line)) heads.push(line.replace(/^#+\s*/, "").trim());
      }
      const idx = heads
        .map((h) => need.findIndex((n) => h === n || h.startsWith(n)))
        .filter((v) => v >= 0);
      const ordered =
        idx.length === need.length && idx.every((v, i) => i === 0 || v > idx[i - 1]);
      if (!ordered) problems.push(`${rel}: needs ${need.join(", ")}`);
    }
    expect(problems).toEqual([]);
  });
});
