import type { ReactNode } from "react";

/**
 * About section — static overview: what llm-gateway is, the stack, the one
 * detail every OpenAI client needs (the baseURL), and where the documents
 * live. No API calls, no state.
 */
export function AboutSection(): ReactNode {
  return (
    <section aria-labelledby="about-heading">
      <h1 className="h3 mb-2" id="about-heading">
        About
      </h1>
      <p>
        <strong>llm-gateway</strong> is an OpenAI-protocol proxy: clients speak
        the OpenAI API, and the gateway resolves each request's <code>model</code>{" "}
        against its alias table — an alias maps to load-balanced routes of{" "}
        <code>upstream/model</code> pairs — forwards the request to the selected
        upstream with the model rewritten to the route's provider-native name,
        and streams the answer back. One gateway fronts many LLM providers
        behind a single fixed client surface.
      </p>

      <h2 className="h5 mt-4">Using it</h2>
      <p>
        Point any OpenAI client at <code>{"<host>"}/llm/v1</code> as its
        baseURL and request models by their configured alias, as listed by{" "}
        <code>GET /llm/v1/models</code> — for example <code>smart</code>. The
        management API at <code>/api/*</code> reports the gateway's state and
        carries its runtime CRUD (upstreams, model aliases, clients); this UI
        at <code>/ui</code> is its browser view.
      </p>

      <h2 className="h5 mt-4">Stack</h2>
      <ul className="mb-0">
        <li>
          Gateway: TypeScript on Bun, Hono as the HTTP framework, pino logging
          to stderr
        </li>
        <li>This UI: React 19 + Bootstrap 5.3 via react-bootstrap, built by Vite</li>
      </ul>

      <h2 className="h5 mt-4">Documents</h2>
      <ul className="mb-0">
        <li>
          <code>README.md</code> — setup, configuration, and commands
        </li>
        <li>
          <code>specs/</code> — the design contracts; start at{" "}
          <code>specs/INDEX.md</code>
        </li>
        <li>
          <code>config.example.json</code> — an annotated configuration file
        </li>
      </ul>
    </section>
  );
}
