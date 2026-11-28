// Shim: test mocks live in the root upstreams/ testing/; this re-export keeps src-internal import paths stable.
export * from "../../../upstreams/testing/mock-http-proxy.ts";
