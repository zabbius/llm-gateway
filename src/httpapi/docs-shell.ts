/**
 * The Swagger UI shell — the body `GET /docs` serves (specs/domains/
 * api-docs.md): an HTML constant, dependency-free — the one docs module
 * the gateway imports at runtime. The assets are pinned
 * (`swagger-ui-dist@5.35.0`) and load from unpkg in the operator's
 * browser with Subresource Integrity hashes; the gateway itself never
 * fetches anything, and the page carries no data beyond the document URL.
 */
export const SWAGGER_UI_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>llm-gateway — API documentation</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.35.0/swagger-ui.css" integrity="sha384-WlYgdmXYOOBWL5apwjDEZwN+U3HmXSSu5R6V5aGxEcf7z+KuRNwBhoxKVN1i3D5I" crossorigin="anonymous" />
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5.35.0/swagger-ui-bundle.js" integrity="sha384-gjRm0bEPMeTmMh5jT2cHccIwCUZSTd8YC+j0d0sXw0MdGEfScduGpSyF3ZSSLkX9" crossorigin="anonymous"></script>
    <script>
      window.addEventListener("DOMContentLoaded", function () {
        window.SwaggerUIBundle({
          url: "/docs/openapi.json",
          dom_id: "#swagger-ui",
          deepLinking: true,
          docExpansion: "none",
        });
      });
    </script>
  </body>
</html>
`;
