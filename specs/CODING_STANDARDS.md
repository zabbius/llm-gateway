# Coding Standards

> **Read this document before writing or editing code.**

## Comment Policy

Adopted by [ADR-021](./decisions/021-comment-policy.md), which records why the
policy exists as a standalone document; the policy text itself lives here and
evolves here.

### Context

This repository's TypeScript sources accumulated large prose comment blocks
that restate behavior already specified in `specs/` — the request lifecycle
retold in `src/httpapi/app.ts`, balancing semantics retold in
`src/httpapi/handlers/completions.ts`, contract prose duplicated in
`upstreams/upstream.ts`. This duplicates knowledge in two places that drift
independently (a spec edit no longer reaches the code comment and vice versa),
inflates every agent context window that opens the file, and buries the
comments that carry genuinely local information. The reverse case also exists:
unique cross-cutting invariants survive only as code comments, appearing
nowhere in `specs/`.

### The A–D comment classifier

Every multi-line comment block in touched code is classified into one of four
classes and handled accordingly:

| Class | Meaning | Action |
| ----- | ------- | ------ |
| **A** | Duplicate of an existing spec | Replace with a 1–4 line essence + relative link into `specs/` |
| **B** | Unique cross-cutting invariant not yet specified | Document it in the fitting spec — through `vibespec-update` (existing spec) or `vibespec-create` (new spec or ADR) — then leave a short essence + link |
| **C** | Local why (affects only this code: field contracts, non-obvious local mechanics) | Keep, tightened |
| **D** | Drift or noise (states something the code/spec contradicts, or restates the obvious) | Delete; fix the underlying drift (in spec or code) rather than rewording the comment |

### Rules

- `specs/` is the source of truth for behavior, interfaces, and invariants;
  code comments carry pointers and local whys, not parallel specifications.
  The essence may legitimately be empty when the identifier and the body alone
  carry the contract and the spec names the construct by name — the comment is
  then just the doc summary plus the link.
- A comment is as short as its meaning allows: every sentence must carry
  information the identifier, the body, the declaration comments of the
  constructs involved, or the linked spec does not already say.
- Comments that state a cross-cutting invariant (anything a second subsystem,
  a contract partner, or a future refactor depends on) belong in a spec, not
  in the file.
- Links use the spec path from the repo root (e.g.
  `specs/domains/load-balancing.md`); per META.md, no line anchors.
- A de-duplication pass covers every comment block in its declared scope —
  declaration docs, inline paragraphs, and trailing comments alike — each
  classified individually. A sweep over a subset of the blocks in scope is a
  spot-fix, not a pass.
- Prose reduction target for a de-duplication pass over touched files: large
  (≥3-line) comment blocks shrink by ≥70% in total.
- A de-duplication pass is executed in two phases: **manifest first** — before
  any edit, the complete classification manifest for the declared scope is
  produced (every comment block with its location, class, action, and for
  classes A/B the named spec target, verified to actually name the construct
  before anything links to it); then **bulk application** — the manifest is
  applied in batched multi-block edits or whole-section rewrites. Spec
  discovery and classification never happen between edits, and the manifest is
  the agent's plan statement in its working output, not a repository artifact.
- Block-by-block application is forbidden in a pass: a chain of
  one-block-per-edit calls multiplies the pass's agent iterations by the block
  count and interleaves a verification run into every edit. A pass's cost
  scales with the number of files in scope, not the number of blocks in them;
  whole-file rewrites of large files are not pass mechanics either
  (dropped-line risk, output budget).
- The pass target is checked by the reference counter below, run exactly
  twice — before the manifest phase and after application — and both readings
  are reported with the pass; ad-hoc re-measurement inside the edit loop is
  waste. Per file (sum across the scope):

  ```awk
  awk '/^[[:space:]]*\/\//{cur++; next}
       {if(cur){blocks++;lines+=cur;if(cur>=3){bigblocks++;biglines+=cur};cur=0}}
       END{if(cur){blocks++;lines+=cur;if(cur>=3){bigblocks++;biglines+=cur}}
           printf "blocks %d, comment lines %d | big(>=3) blocks %d, lines %d\n",blocks,lines,bigblocks,biglines}'
  ```

- A pass is terminal: it ends when its manifest is exhausted, not "when the
  volume stops shrinking". If the post-measurement misses the target, the
  defect is in the manifest — re-plan with a fresh manifest instead of
  re-iterating the file block-by-block. A second pass remains a user decision
  and starts from a fresh manifest.
- Enum-like constructs — TS string-literal union types, `const`-object variant
  sets, and similar variant sets — are commented in place: a short header
  comment carries the shared context, and each variant carries its own inline
  comment (see the canonical shape below).
- Tightening prose is the only way to shorten a comment. Joining a multi-line
  comment's lines into one long single-line comment is forbidden: a stretched
  comment produces a disproportionately long line, defeats the wrapping the
  block already had, and reads worse in diffs and side-by-side views.
- A piece of state documents its own protocol exactly once, at the declaration
  (producer, consumer, synchronization rationale, sentinel semantics); each
  accessor's comment carries only its delta — what makes this accessor
  different. Assurance that restates the body ("mutex-guarded", "idempotent",
  "a no-op when empty") is noise, not documentation.
- A doc comment does not census callers. "Who calls this" is an observation
  about the present that goes stale at every new call site; state the
  requirement in modal form ("must be cleared whenever the armed task dies"),
  name the stable funnel if one exists ("via `report()`"), and leave
  enumeration to tooling (find-usages, call-graph search). A genuinely closed
  writer set may be stated as an invariant ("set by the startup build only"),
  ideally enforced by a test.
- Tool directives and linter pragmas (`/// <reference>`, `// @ts-expect-error`,
  `// @ts-ignore`, `// eslint-disable-*`, `// biome-ignore` and their kin) are
  functional source, not prose: the classifier never applies to them, and they
  are never tightened, de-duplicated, or linked away.
- Generated code is out of scope: the classifier never applies to files a tool
  regenerates (`web/dist/`, `dist/openapi.json`, and every other
  machine-generated output) — a comment there is owned by its generator.

#### Canonical in-place shape for enum-like constructs

```ts
/** How one balance strategy schedules an alias's routes; the schedule shape
 *  decides whether a rotation pointer exists (specs/domains/load-balancing.md). */
export type BalanceStrategy =
  | 'round-robin' // config order, one rotation pointer
  | 'weighted-round-robin' // each route expanded `weight` times, one pointer
  | 'priority' // tier-sorted schedule, rescanned from the top, no pointer
```

### Invariants

- `specs/` is always the single source of truth for behavior, interfaces, and
  invariants; code comments carry pointers and local whys.
- Every cross-cutting invariant lands in a spec first; the comment site keeps a
  1–4 line essence plus a relative link.
- Every enum-like construct carries a short header comment plus one inline
  comment per variant, with each description adjacent to its variant.
- Tightening prose is the only way to shorten a comment.
- The ≥70% shrink target applies to de-duplication passes, not to everyday
  comments — a new C-class comment may legitimately be 3 lines.
- A de-duplication pass is planned as a complete manifest before any edit,
  applied in batches, and measured by the canonical counter exactly twice; its
  iteration cost scales with the files in scope, not the blocks in them.
- A de-duplication pass covers every comment block in its scope; the volume
  reduction follows from full coverage (most bulk in a spec-duplicated file is
  class A), not from a minimization mandate — genuine class-C mechanics is
  preserved.
- Every state protocol is documented once, at the declaration; accessor
  comments carry deltas only, and caller enumeration stays in tooling.

### Anti-Patterns

- **A block comment that enumerates variant descriptions above the construct**
  — it separates each description from its variant and drifts from the variant
  list whenever a variant is added, removed, or renamed.
- **A stretched comment (a multi-line block joined into one long single
  line)** — it produces a disproportionately long line, defeats the wrapping
  the block already had, and reads worse in diffs and side-by-side views.
- **A parallel specification in comments** — restating spec content in prose
  guarantees drift; replace with essence + link (class A).
- **Rewording a drifted comment instead of fixing the drift** — a comment that
  contradicts the code or the spec is fixed at the drift site (class D: in the
  spec or the code), not in the wording.
- **A caller census in a doc comment** — enumerating a callee's current
  callers (with per-site glosses) duplicates the call graph in prose and drifts
  at every new call site; replace with the modal-form contract plus the stable
  funnel name, and let tooling enumerate.
- **A protocol restated at every accessor** — the state's contract retold by
  each of its accessors, drowned in "safe to call / mutex-guarded / idempotent"
  boilerplate; the protocol lives once at the state declaration, each accessor
  carries only its delta.
- **A caller restating the callee's documented contract** — retelling the
  callee's doc comment at the call site duplicates the declaration's contract
  and drifts when the callee changes; the call site carries only its delta,
  the contract lives at the callee's declaration.
- **A spot-fix billed as a pass** — a sweep over a subset of the blocks in
  scope (declaration docs only, drift fixes only) while the file's inline bulk
  stays unclassified; the file appears touched but remains non-compliant, and
  the pass target is claimed without the coverage that defines a pass.
- **A block-by-block pass** — applying a pass as a chain of single-block edits
  (one edit per comment block, a verification run interleaved into every
  edit): the pass's iteration count multiplies by the block count. Apply the
  manifest in batches and verify once after application.
- **An open-ended pass** — running a pass "until the volume stops shrinking":
  a pass without a terminal state. A pass ends when its manifest is exhausted;
  the two canonical measurements then say whether the target was met, and a
  further pass remains a user decision that starts from a fresh manifest.
