/**
 * The build-time OpenAPI generator — `bun run apidocs`
 * (specs/domains/api-docs.md): stub routes on a scratch Hono app, one per
 * `OPENAPI_ROUTES` row, compiled by hono-openapi into the document that is
 * serialized to `dist/openapi.json` and served statically. Build-time
 * only — no runtime import (specs/decisions/011-openapi-docs-surface.md);
 * the openapi.test.ts sync guard asserts document ≡ table ≡ mounted
 * surface. Tests import `buildOpenApiDocument` / `writeOpenApiArtifact`
 * instead of shelling out.
 */
import { Hono } from "hono";
import { describeRoute, generateSpecs } from "hono-openapi";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OPENAPI_DOCUMENT_OPTIONS, OPENAPI_ROUTES, ROUTE_DESCRIPTIONS } from "./openapi.ts";

/** The default artifact location — covered by the bare `dist` .gitignore rule. */
export const OPENAPI_ARTIFACT_PATH = join("dist", "openapi.json");

/**
 * Generate the full OpenAPI document (pretty JSON + trailing newline)
 * without touching the filesystem: a scratch app carries the stub routes,
 * `generateSpecs` compiles the document from them.
 */
export async function buildOpenApiDocument(): Promise<string> {
  const scratch = new Hono();
  for (const route of OPENAPI_ROUTES) {
    scratch.on(
      route.method,
      route.path,
      describeRoute(ROUTE_DESCRIPTIONS[route.key]),
      () => new Response(null, { status: 204 }),
    );
  }
  const document = await generateSpecs(scratch, OPENAPI_DOCUMENT_OPTIONS);
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Generate and write the artifact (default `dist/openapi.json`); returns the body. */
export async function writeOpenApiArtifact(
  targetPath: string = OPENAPI_ARTIFACT_PATH,
): Promise<string> {
  const body = await buildOpenApiDocument();
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, body);
  return body;
}

if (import.meta.main) {
  const body = await writeOpenApiArtifact();
  const document = JSON.parse(body) as {
    paths?: Record<string, Record<string, unknown>>;
  };
  const operations = Object.values(document.paths ?? {})
    .map((item) =>
      Object.keys(item).filter((method) => method === "get" || method === "post" || method === "put" || method === "delete").length,
    )
    .reduce((sum, count) => sum + count, 0);
  console.log(
    `apidocs: wrote ${OPENAPI_ARTIFACT_PATH} — ${operations} operations across ${Object.keys(document.paths ?? {}).length} paths, ${body.length} bytes`,
  );
}
