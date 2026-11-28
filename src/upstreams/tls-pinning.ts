// Shim: SPKI pinning lives in the root upstreams/ domain; this re-export keeps src-internal import paths stable.
export * from "../../upstreams/tls-pinning.ts";
