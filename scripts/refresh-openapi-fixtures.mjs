#!/usr/bin/env node
// Regenerates test/fixtures/openapi/{todos,meals,vacations}.json from the
// services' own OpenAPI documents (what `nest build` + SwaggerModule produce),
// so the output-schema tests run against what the services really declare.
//
//   npm run fixtures:openapi
//   npm run fixtures:openapi -- --todos ../nexus-todos --meals ../nexus-meals
//   npm run fixtures:openapi -- --only todos
//   node scripts/refresh-openapi-fixtures.mjs --check-trim   (re-trim the fixtures, no services needed)
//
// Needs each service checked out (default ../nexus-<service>, on the branch
// whose routes you want) with `npm ci` done; no Docker, no database, no broker
// (Prisma is mocked, as in the services' own mcp-tools.spec.ts). For a moment
// it writes one temporary test file, test/openapi-dump.tmp.spec.ts, into the
// service repo and removes it again; don't run it while someone runs that
// repo's tests.
//
// Trimming (deterministic, only what nexus-mcp reads): keep the `openapi`
// version, only the operations that carry `x-mcp` (the tools; a path with
// none is dropped) and all of components.schemas, in the document's order;
// written as ASCII JSON with one space of indentation. `--check-trim` shows
// that this reproduces the committed fixtures byte for byte.
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = join(root, "test/fixtures/openapi");
const SERVICES = ["todos", "meals", "vacations"];
const SPEC = "test/openapi-dump.tmp.spec.ts";
const TRANSFORMER = "openapi-dump.tmp.transformer.js";
const CONFIG = "openapi-dump.tmp.config.js";

const TRANSFORMER_SOURCE = `
const swagger = require("@nestjs/swagger/plugin");
module.exports.name = "openapi-dump-swagger-transformer";
module.exports.version = 1;
module.exports.factory = (compiler) =>
  swagger.before({ introspectComments: true }, compiler.program);
`;

const CONFIG_SOURCE = `
const { existsSync } = require("node:fs");
module.exports = {
  moduleFileExtensions: ["js", "json", "ts"],
  rootDir: ".",
  testRegex: "test/openapi-dump\\\\.tmp\\\\.spec\\\\.ts$",
  transform: {
    "^.+\\\\.(t|j)s$": [
      "ts-jest",
      { astTransformers: { before: ["<rootDir>/${TRANSFORMER}"] } },
    ],
  },
  testEnvironment: "node",
  setupFiles: existsSync("./test/setup.ts") ? ["./test/setup.ts"] : [],
};
`;

// The same document the services' mcp-tools.spec.ts builds.
const DUMP_SPEC = `
import { writeFileSync } from "node:fs";
import { Test } from "@nestjs/testing";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { mockDeep } from "jest-mock-extended";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";

it("dumps the OpenAPI document", async () => {
  process.env["INTERNAL_JWT_SECRET"] ??= "test-secret-at-least-32-bytes-long!!";
  process.env["INTERNAL_JWT_ISSUER"] ??= "http://auth.localhost";
  process.env["AMQP_URL"] ??= "amqp://dump:test@127.0.0.1:1/nexus";
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(mockDeep<PrismaService>())
    .compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  const document = SwaggerModule.createDocument(app, new DocumentBuilder().build());
  writeFileSync(process.env["OPENAPI_DUMP_OUT"]!, JSON.stringify(document));
  await app.close();
}, 60_000);
`;

/** Only what nexus-mcp needs (see the header). */
export function trim(document) {
  const paths = {};
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    const operations = Object.fromEntries(
      Object.entries(item).filter(
        ([, op]) => op && typeof op === "object" && "x-mcp" in op,
      ),
    );
    if (Object.keys(operations).length > 0) paths[path] = operations;
  }
  return {
    openapi: document.openapi,
    paths,
    components: { schemas: document.components?.schemas ?? {} },
  };
}

// ASCII only (non-ASCII as \uXXXX), like the committed fixtures.
const serialize = (document) =>
  `${JSON.stringify(document, null, 1).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )}\n`;

function dump(service, repo) {
  if (!existsSync(join(repo, "node_modules"))) {
    throw new Error(`${repo} has no node_modules: run npm ci there first`);
  }
  const dir = mkdtempSync(join(tmpdir(), `openapi-${service}-`));
  const out = join(dir, "document.json");
  const temporary = [SPEC, TRANSFORMER, CONFIG].map((f) => join(repo, f));
  try {
    writeFileSync(join(repo, SPEC), DUMP_SPEC);
    writeFileSync(join(repo, TRANSFORMER), TRANSFORMER_SOURCE);
    writeFileSync(join(repo, CONFIG), CONFIG_SOURCE);
    const run = spawnSync(
      "npx",
      [
        "jest",
        "-c",
        CONFIG,
        "--runTestsByPath",
        SPEC,
        "--silent",
        "--forceExit",
      ],
      {
        cwd: repo,
        env: { ...process.env, OPENAPI_DUMP_OUT: out },
        stdio: "inherit",
      },
    );
    if (run.status !== 0) throw new Error(`jest failed in ${repo}`);
    return JSON.parse(readFileSync(out, "utf8"));
  } finally {
    for (const file of temporary) rmSync(file, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  const option = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const only = option("only");
  const selected = SERVICES.filter((s) => !only || s === only);
  if (selected.length === 0) throw new Error(`unknown service: ${only}`);
  const check = args.includes("--check-trim");
  let drift = false;
  for (const service of selected) {
    const file = join(fixtures, `${service}.json`);
    if (check) {
      const current = readFileSync(file, "utf8");
      const same = serialize(trim(JSON.parse(current))) === current;
      console.log(`${service}: trimming ${same ? "is stable" : "CHANGES it"}`);
      drift ||= !same;
      continue;
    }
    const repo = resolve(root, option(service) ?? `../nexus-${service}`);
    const document = trim(dump(service, repo));
    writeFileSync(file, serialize(document));
    const operations = Object.values(document.paths).reduce(
      (n, item) => n + Object.keys(item).length,
      0,
    );
    console.log(`${service}: ${operations} tool routes written to ${file}`);
  }
  if (drift) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
