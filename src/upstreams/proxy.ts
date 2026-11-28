// Shim: outbound-proxy transport primitives live in the root upstreams/ domain; this re-export keeps src-internal import paths stable.
export * from "../../upstreams/proxy.ts";
