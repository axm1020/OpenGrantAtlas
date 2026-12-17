import SwaggerParser from "@apidevtools/swagger-parser";
import { resolve } from "node:path";

const specificationPath = resolve(process.cwd(), "openapi.yaml");
const api = await SwaggerParser.validate(specificationPath);

if (api.openapi !== "3.1.0") {
  throw new Error(`Expected OpenAPI 3.1.0, received ${api.openapi ?? "unknown"}`);
}

const operations = Object.entries(api.paths ?? {}).reduce(
  (total, [, pathItem]) => total + ["get", "post", "put", "patch", "delete", "options", "head", "trace"]
    .filter(method => pathItem[method]).length,
  0
);

if (operations < 15) {
  throw new Error(`OpenAPI contract unexpectedly exposes only ${operations} operations`);
}

process.stdout.write(`OpenAPI ${api.openapi} valid: ${operations} operations across ${Object.keys(api.paths).length} paths.\n`);
