/**
 * The alias metadata builder (specs/domains/routing.md "Alias metadata"):
 * pure and read-only — folds the metadata store's per-upstream snapshots
 * and the config's manual `limits` into one frozen `AliasMetadata` per
 * configured alias, running the first-wins detector chain
 * (`src/gateway/modelmetadata.ts`) per route. Contacts no upstream and
 * never mutates the store; the aggregation rules (minima, strict AND,
 * no-entry-when-unknown) are the spec's.
 */
import type { ModelConfig } from "../config/schema.ts";
import {
  detectModelMetadata,
  type ModelCapabilities,
  type ModelMetadata,
} from "./modelmetadata.ts";
import type { MetadataStore, ModelSnapshot } from "./metastore.ts";

/** One alias's client-facing metadata; an absent field is unknown, not zero. */
export interface AliasMetadata {
  /** The smallest context window any of the alias's routes can serve. */
  contextWindow?: number;
  /** The smallest output limit any of the alias's routes can serve. */
  outputLimit?: number;
  /** Declared only when every route fully declared its own capabilities. */
  capabilities?: ModelCapabilities;
}

/**
 * Builds the alias → metadata table over the store's current snapshots.
 * Returns a frozen Map: entries and their capabilities objects are frozen,
 * and the map's mutators are shadowed before the map itself is frozen, so
 * `set`/`delete`/`clear` fail loudly instead of corrupting the table.
 */
export function buildAliasMetadata(
  models: readonly ModelConfig[],
  store: MetadataStore,
): ReadonlyMap<string, AliasMetadata> {
  const rows: [string, AliasMetadata][] = [];
  for (const entry of models) {
    const metadata = aggregateEntry(entry, store);
    if (metadata !== undefined) {
      rows.push([entry.alias, metadata]);
    }
  }
  return frozenMap(rows);
}

/** The route's entry in its upstream's current snapshot, by provider-native id. */
function routeEntry(store: MetadataStore, upstream: string, model: string): ModelSnapshot[number] | undefined {
  return store.entries(upstream).find((candidate) => candidate.id === model);
}

/** Aggregates one `models` entry; `undefined` when no dimension is known. */
function aggregateEntry(entry: ModelConfig, store: MetadataStore): AliasMetadata | undefined {
  const routeMetadata = entry.routes.map((route) => {
    const raw = routeEntry(store, route.upstream, route.model);
    return raw === undefined ? undefined : detectModelMetadata(raw);
  });

  const contextWindow = minLimit(
    routeMetadata.map((metadata) => metadata?.contextWindow),
    entry.limits?.context,
  );
  const outputLimit = minLimit(
    routeMetadata.map((metadata) => metadata?.outputLimit),
    entry.limits?.output,
  );
  const capabilities = andCapabilities(routeMetadata);

  if (contextWindow === undefined && outputLimit === undefined && capabilities === undefined) {
    return undefined;
  }
  const metadata: AliasMetadata = {};
  if (contextWindow !== undefined) {
    metadata.contextWindow = contextWindow;
  }
  if (outputLimit !== undefined) {
    metadata.outputLimit = outputLimit;
  }
  if (capabilities !== undefined) {
    metadata.capabilities = Object.freeze(capabilities);
  }
  return Object.freeze(metadata);
}

/**
 * The dimension minimum over the routes that declared it, then with the
 * entry's manual `limits` value (the detector contract's "0 == undeclared"
 * reading; negatives declined defensively too).
 */
function minLimit(declared: readonly (number | undefined)[], manual: number | undefined): number | undefined {
  let min: number | undefined;
  for (const value of declared) {
    if (value !== undefined && value > 0) {
      min = min === undefined ? value : Math.min(min, value);
    }
  }
  if (manual !== undefined) {
    min = min === undefined ? manual : Math.min(min, manual);
  }
  return min;
}

/**
 * The strict AND over the routes — the header's rule at one site: an
 * incomplete declaration leaves the alias undeclared, a complete one is
 * authoritative (false flags emitted as false).
 */
function andCapabilities(routeMetadata: readonly (ModelMetadata | undefined)[]): ModelCapabilities | undefined {
  if (routeMetadata.length === 0) {
    return undefined;
  }
  const and: ModelCapabilities = { attachment: true, reasoning: true, temperature: true, toolCall: true };
  for (const metadata of routeMetadata) {
    if (metadata === undefined || metadata.capabilities === undefined) {
      return undefined;
    }
    and.attachment = and.attachment && metadata.capabilities.attachment;
    and.reasoning = and.reasoning && metadata.capabilities.reasoning;
    and.temperature = and.temperature && metadata.capabilities.temperature;
    and.toolCall = and.toolCall && metadata.capabilities.toolCall;
  }
  return and;
}

/**
 * A Map that is frozen for real: the mutators are shadowed by throwing own
 * properties before the instance freezes, so `set`/`delete`/`clear` fail
 * loudly while `get`/`has`/iteration stay intact.
 */
function frozenMap<K, V>(rows: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
  const map = new Map<K, V>(rows);
  const refuse = () => {
    throw new TypeError("the alias metadata map is frozen");
  };
  for (const name of ["set", "delete", "clear"] as const) {
    Object.defineProperty(map, name, { value: refuse, enumerable: false, configurable: true });
  }
  return Object.freeze(map);
}
