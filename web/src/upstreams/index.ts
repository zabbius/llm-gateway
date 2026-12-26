/**
 * The SPA's upstream-type registry (ADR-017, ui-as-data): one entry per
 * implementation type the config grammar accepts, each carrying that type
 * folder's browser-safe UI descriptor — the form fields, labels, hints,
 * client-side validators, submit semantics, the Get-pin affordance flag and
 * the table columns the Upstreams section renders from. The sections import
 * this module and nothing per-type: a new upstream type is one shim here
 * (`./<type>.ts` re-exporting `<repo>/upstreams/<type>/ui.ts`) plus one
 * registry row, and the editor form, the validation pass and the table
 * columns follow the descriptor with no section change.
 *
 * Only `ui.ts` descriptors ride this edge — the type folders' runtime
 * modules (implementation, config grammar) never enter the browser bundle.
 */

import { openaiCompatibleUi } from "./openai-compatible.ts";
import { opencodeFreeUi } from "./opencode-free.ts";
import type { UpstreamUiColumn, UpstreamUiDescriptor } from "./openai-compatible.ts";

/** The upstream implementation types the config grammar accepts today, in editor-select order. */
export const UPSTREAM_TYPES = ["openai-compatible", "opencode-free"] as const;

/** The registered type names as a union — the `type` discriminator's domain. */
export type UpstreamType = (typeof UPSTREAM_TYPES)[number];

/** One registered type: its config `type` literal plus its UI descriptor. */
export interface UpstreamUiModule {
  readonly type: UpstreamType;
  readonly ui: UpstreamUiDescriptor;
}

/** The registry itself — kept in the same order as `UPSTREAM_TYPES`. */
const UI_MODULES: readonly UpstreamUiModule[] = [
  { type: "openai-compatible", ui: openaiCompatibleUi },
  { type: "opencode-free", ui: opencodeFreeUi },
];

/** The registered descriptor of a config `type` value, or null for an unregistered one. */
export function upstreamUiFor(type: string): UpstreamUiModule | null {
  return UI_MODULES.find((module) => module.type === type) ?? null;
}

/** The columns the upstreams table's header is built from — the first
 * registered type's descriptor columns (the table is one shared grid; each
 * row renders its own type's columns at the same positions). */
export function upstreamUiColumns(): readonly UpstreamUiColumn[] {
  return UI_MODULES[0]?.ui.columns ?? [];
}

export type { UpstreamUiDescriptor, UpstreamUiField, UpstreamUiColumn, UpstreamUiSubmit, UpstreamUiEditPrefill } from "./openai-compatible.ts";

/**
 * The ADR-016 probe's input rule (the descriptor's `tlsProbe` affordance
 * probes the form's current `baseUrl`, https-only) — re-exported so the
 * section's Get button stays a descriptor consumer with no per-type import.
 */
export { isHttpsUrl } from "./openai-compatible.ts";
