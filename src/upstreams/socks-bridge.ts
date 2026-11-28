// Shim: the SOCKS bridge lives in the root upstreams/ domain; this re-export keeps src-internal import paths stable.
export * from "../../upstreams/socks-bridge.ts";
