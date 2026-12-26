# ADR-021: The coding standards document and its comment policy

## Status

Accepted

## Context

The gateway's TypeScript sources carry dense prose comments that restate
behavior already specified in `specs/`: the request lifecycle is retold in
`src/httpapi/app.ts` headers, balancing and retry semantics are retold in
`src/httpapi/handlers/completions.ts`, the upstream contract's prose is
duplicated in `upstreams/upstream.ts`. The duplication drifts (spec edits
never reach the retelling), inflates every context window that opens a file,
and buries the comments that carry genuinely local information. In the other
direction, some cross-cutting invariants survive only as code comments with no
spec coverage at all. The project also rewrote its history around ADR
numbering (ADR-019's churn), so the spec set is being actively curated —
comment discipline is part of the same cleanup.

A blanket "delete the comments" pass was considered and rejected: some blocks
carry real local contracts (field semantics, non-obvious local mechanics) that
no spec names. A lint rule was considered and rejected: no static tool can
classify whether a paragraph restates a spec or carries a local why — the
judgment is semantic.

The question: where does the comment discipline live so every agent and human
editing code applies it consistently, and how are pass mechanics (scope,
manifest, measurement, targets) pinned so a pass is verifiable rather than
vibes?

## Decision

- **D1 — The policy lives in `specs/CODING_STANDARDS.md`** and governs all
  handwritten TypeScript in the repository: `src/`, `upstreams/` (the shared
  modules and `openai-compatible/`), and `web/src/`. The git submodule
  `upstreams/opencode-free/` and every generated artifact (`web/dist/`,
  `dist/openapi.json`) are out of the classifier's scope — their comments are
  owned by their repos or generators.
- **D2 — The A–D classifier is the unit of every comment decision.** A =
  duplicate of a spec (essence + link), B = unique cross-cutting invariant
  (land it in a spec through `vibespec-update`/`vibespec-create`, then essence
  + link), C = local why (keep, tightened), D = drift or noise (fix the drift,
  delete the prose).
- **D3 — A de-duplication pass is manifest-first, batch-applied, and measured
  exactly twice** by the canonical awk counter; the target is ≥70% shrink of
  large (≥3-line) comment blocks in the declared scope. A pass covers every
  block in scope — a subset sweep is a spot-fix and cannot claim the target.
- **D4 — New code follows the standard immediately.** Every commit that writes
  or edits code classifies the comment blocks it touches; the C-class local
  why is preserved, the A-class retelling is not rewritten.

## Consequences

Positive:

- `specs/` becomes the single source of truth in fact, not just in META.md's
  words: retellings are replaced by links, and unique invariants migrate into
  specs where cross-reference integrity and `vibespec-check` can see them.
- Context windows shrink for every agent and human opening the sources; the
  comments that remain carry information nothing else carries.
- Passes are comparable: the counter's before/after readings make "done"
  measurable instead of impressionistic.

Negative:

- The one-time pass over the repository costs real iterations (manifests,
  batched edits, two measurements per scope).
- Everyday comment writing needs the classifier in mind — a discipline, not a
  gate: nothing mechanically enforces it.

## Alternatives Considered

- **(a) Leave the comments as they are:** rejected — the drift is live (the
  surface-cut change alone rewrites many retold paragraphs by hand), and the
  agent-context cost compounds on every task.
- **(b) Blanket comment deletion:** rejected — class-C local whys are real
  contracts the specs do not name; deleting them trades one defect for
  another.
- **(c) Enforce through a lint rule:** rejected — the classification is
  semantic (does this paragraph restate `specs/domains/load-balancing.md`?);
  no static rule can make it, and a false-positive-prone heuristic would teach
  the repo to game the linter.

## Related

- [CODING_STANDARDS.md](../CODING_STANDARDS.md) — the policy text this ADR
  adopts
- [META.md](../META.md) — spec formats and the update rules the class-B
  outcomes flow through
