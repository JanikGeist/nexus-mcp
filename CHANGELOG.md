# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Updated NestJS to 11.2.16, class-validator to 0.15, the MCP SDK (server and client 2.6), Prettier and the test tools

## [1.6.2] - 2027-01-01

### Security

- `hono` 4.13.28, which closes an advisory in its AWS Lambda adapters (not used here); patched versions of the development tools behind open advisories

## [1.6.1] - 2027-01-01

### Changed

- The shared libraries come from npmjs.com as `@nexusofconstructs/*` 1.0.1 (authz, http, messaging, config, testing) instead of `@janikgeist/nexus-*` on GitHub Packages: `npm ci` and the Docker build need no token, so `.npmrc`, the `npm_token` build secret and the Dependabot registry token are gone (TKT-138)
- The shared workflows are pinned to nexus-packages v1.0.1

## [1.6.0] - 2026-12-04

### Fixed

- Tools with a date path parameter (`meals_plan_day`, `meals_plan_clear` and its preview) were refused by the mcp-gate as "not an opted-in operation": it only knew uuid parameters. It now also accepts a `format: date` parameter, strictly `YYYY-MM-DD` and a real calendar day, and the tool runner rejects an invalid date before calling the API; every other format is still refused

### Added

- `npm run fixtures:openapi` regenerates the services' OpenAPI test fixtures from their repos, and a conformance test checks every tool's output schema against a captured real response of the service (a tool with a schema but no sample, or a sample without a tool, fails it).
- Output schemas: every tool whose service route declares a JSON object response (`@ApiOkResponse` / `@ApiCreatedResponse`) advertises it as the tool's `outputSchema` (`$ref`s inlined, `nullable` turned into JSON Schema, only the usual keywords, objects stay open for new fields; a recursive, non-object or over-24,000-character schema is skipped), and returns the result as `structuredContent` next to the framed text, with `_meta: { "nexus/trust": "data" }` marking it as untrusted data. `structuredContent` is sent only when the result validates against the schema (a shortened list still does); otherwise (or when a 2xx answer has no body) the framed text is returned with `isError: true`, preceded by a note that the request itself may have succeeded and should be checked with the matching read tool before a write is repeated, and a warning is logged; the activity log keeps the call as `OK`. Tools with no response body (204) or a top-level array (`meals_ingredients`, `meals_units`) have no output schema
- Bulk-write guard: after an AI client made 10 successful changes within 2 minutes, the next change needs the user's approval, shown on the Connected AI page and sent as a notification with the tools used; once approved, the client can carry on for the next 2 minutes

### Changed

- A write that gets no answer from the Nexus service is waited on for 30 seconds instead of 15 (reads stay at 15), and when it times out (or its answer stalls after the headers) the error tells the AI that it may have been done anyway and to check with the matching list tool before trying again
- Tools are named `<source>_<name>` (`todos_list`, `meals_recipe_create`, `nexus_whoami`) instead of `todos.list`: AI clients rewrite the dots anyway, so descriptions that named `todos.labels` named a tool the model could not see. The tool names stored in the activity log and in approvals are renamed by a migration (the rollback SQL is in the migration file); users' AI clients show the new names after reconnecting
- The tool input schemas now carry a parameter's `default` and `examples` (short scalars of the declared type only)
- When a tool needs a permission the client doesn't have, the step-up request also names the write permissions the client already holds (that the user hasn't switched off), so a client that replaces its permissions doesn't lose them
- `nexus_whoami` now also returns today's date, weekday and ISO week in Europe/Berlin and the write permissions that are switched on for the connection (as untrusted-data-framed JSON), and the server instructions tell the AI that dates are Europe/Berlin and to call it before resolving "today", "Friday" or "next week"
- Approval notifications: a batch approval (several items, or the bulk-write guard's) can no longer be approved or denied from the phone notification, which only offers "Review" and opens the page where every item is shown; e-mail and Discord get a generic "An AI action is waiting for your approval" text with the link, without item titles or tool names; every approval text says to approve only on the Nexus site; the notification list shows the generic e-mail text as a second entry next to the full one

### Fixed

- Tool results no longer cut long texts: a recipe step or todo description comes back whole, so an AI can't write a shortened copy back by mistake. A list that is too long loses whole items and says how many of how many are shown; a single item too large for one result is refused with the names of its largest fields

## [1.5.0] - 2026-12-04

### Changed

- The mcp-gate refuses only the calls of a service whose OpenAPI document isn't loaded, instead of every AI call; a document that failed to load is retried after 2, 5 and 15 seconds, then every minute, until it loads
- A connection's "last used" time is written at most once a minute per AI client, so `tools/list` and pings no longer write to the database on every message
- A call waiting for the user's approval continues as soon as the user decides, instead of polling the database every second
- nexus-mcp gets 30 seconds to finish open requests when its container stops
- Approvals, with the arguments the AI sent, are deleted 30 days after they were used, denied, cancelled or expired
- The approval lookup uses a much smaller index, and a redundant index on connections is dropped
- Container memory limit lowered from 256 to 192 MiB, with the V8 heap capped at 144 MiB (`NODE_OPTIONS`) (the mcp-gate: 128 MiB, heap 96 MiB), and the connection pool set explicitly (`connection_limit=3`, `pool_timeout=10` in the `DATABASE_URL` of `.env.example`) so it no longer depends on the host's CPU count

## [1.4.0] - 2026-12-02

### Changed

- Broker messages are handled once: a consumer's database changes and the record that it handled the message commit in one transaction, and at most two are handled at a time
- The outbox no longer stalls on a message the broker refuses (e.g. a command no service consumes): it is retried with a growing delay and parked after 5 attempts while later messages keep flowing; two instances never publish the same message
- Releases are built once in CI and deployed by image digest: the VPS no longer builds, the migration runs before the swap, and a failed smoke test rolls back to the previous release (also by hand with the Rollback workflow)

## [1.3.1] - 2026-12-01

### Security

- Updated body-parser, multer and @nestjs/platform-express to fix denial-of-service advisories; zod 4.6.7 fixes unbounded memory use when validating oversized collections

## [1.3.0] - 2026-10-18

### Added

- Published under the Apache License 2.0, with NOTICE, SECURITY.md, CONTRIBUTING.md, a README and this changelog

### Changed

- Calls to other services use Keycloak service-account tokens with one audience per target, instead of a shared HMAC secret; exchanged tokens also address nexus-vacations
- NestJS 11 on Express 5
- The container runs as a non-root user with tini, a healthcheck and no capabilities; migrations run once as a one-off container, not on start
- Joins `nexus-edge` and its own backend network instead of the flat `nexus-net`
- CI runs the shared workflows from nexus-packages, with a blocking dependency audit

### Fixed

- Honest answers when the gate refuses an approved call
- A `{ items, nextCursor }` page that is too long is shortened by its items

### Security

- Every user request is authenticated by verifying the Keycloak access token Traefik passes on (`X-Auth-Request-Access-Token`) against the realm's keys, instead of trusting the forwarded headers
- mcp-gate lets a sensitive call through only with the user's approval for exactly that request, once
- Tool data can't close its untrusted-data block

## [1.2.0] - 2026-10-08

### Added

- RFC 9457 Problem Details for the page API, the gate and tool errors

### Changed

- Lint, format and tsconfig from the shared preset

## [1.1.0] - 2026-10-06

### Added

- AI approvals for sensitive actions
- One approval for a batch of items
- Tell the user what else an approved call changes
- Approve or deny an AI action from the phone

## [1.0.0] - 2026-10-06

### Added

- Initial release
- Nexus-mcp: OAuth-protected MCP endpoint with nexus.whoami
- Tools from the services' OpenAPI documents with token exchange
- Mcp-gate: edge check for AI tool calls
- Write tools with step-up permission
- Arrays of flat objects as tool input
- Confirm, disconnect and accept terms for AI connections
- Permission switches and an activity log for AI connections

### Changed

- Meals as a tool source in the example config
- Vacations as a tool source in the example config

[Unreleased]: https://github.com/JanikGeist/nexus-mcp/compare/v1.6.2...HEAD
[1.6.2]: https://github.com/JanikGeist/nexus-mcp/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/JanikGeist/nexus-mcp/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/JanikGeist/nexus-mcp/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/JanikGeist/nexus-mcp/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/JanikGeist/nexus-mcp/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/JanikGeist/nexus-mcp/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/JanikGeist/nexus-mcp/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/JanikGeist/nexus-mcp/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/JanikGeist/nexus-mcp/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/JanikGeist/nexus-mcp/releases/tag/v1.0.0
