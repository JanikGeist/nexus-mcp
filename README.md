# nexus-mcp

MCP server for NexusOfConstructs: lets AI clients (Claude) reach your own Nexus data through OAuth 2.1 with Keycloak.
NestJS + Prisma (MySQL), served behind Traefik at `mcp.<domain>/mcp`.

Part of [Nexus of Constructs](https://nexusofconstructs.de), a set of
independent services behind one sign-in. Infrastructure (Traefik, Keycloak,
MySQL, RabbitMQ, networks) comes from
[nexus-infra](https://github.com/JanikGeist/nexus-infra), the shared libraries
from [nexus-packages](https://github.com/JanikGeist/nexus-packages).

## How it works

- **Endpoint:** `POST /mcp`, Streamable HTTP, stateless. MCP spec 2026-07-28, with 2025-11-25 clients served by the SDK's stateless fallback (`@modelcontextprotocol/server` v2).
- **Auth:** an OAuth 2.1 resource server. Every request needs `Authorization: Bearer <access token>` from realm `nexus`, with `aud` = `MCP_CANONICAL_URI` and scope `nexus:read`. No token → `401` with `WWW-Authenticate: Bearer resource_metadata="…", scope="nexus:read"`, so the client discovers Keycloak via the Protected Resource Metadata (`/.well-known/oauth-protected-resource/mcp`).
- **Hardening:** browser `Origin`s outside `MCP_ALLOWED_ORIGINS` get `403`; tokens of the platform's own clients are refused; rate limit per (user, AI client); `X-Auth-Request-*` headers are never read.
- **Tools:** `nexus_whoami` (today's date in Europe/Berlin, ISO week and the write permissions that are switched on), plus every route a service opts in with `@McpTool` (`MCP_SPEC_SOURCES`), named `<source>_<name>`. Path, query and JSON-body fields become the tool input (body arrays may hold flat objects, e.g. recipe lines). A `DELETE` route that isn't marked sensitive is never offered.
- **Results:** the service's JSON, framed as untrusted data in the text block (`<nexus-data-…>`, markup escaped, a long list shortened by whole items). A tool whose route declares a JSON object response (`@ApiOkResponse` / `@ApiCreatedResponse` in the service) also advertises it as the tool's `outputSchema` (`$ref`s inlined, only the usual keywords kept, `additionalProperties` open), and returns the same data as `structuredContent` with `_meta: { "nexus/trust": "data" }`, but only when it validates against that schema; otherwise (or for a 2xx without a body) the framed text comes back with `isError: true` and a server-written note before it ("the data did not match its documented shape; the request itself may have succeeded"), and a warning in the log. The activity log still records the call as `OK` with the service's status, so a write that went through is not counted as a failure. Routes with no body (204) and top-level arrays have no output schema and return text only.
- **Permissions (step-up):** reads need `nexus:read`; writes need their source's scope, e.g. `todos:write`. A write tool called without it is answered with `403` + `WWW-Authenticate: Bearer error="insufficient_scope", scope="todos:write nexus:read"`, so the client asks the user on Keycloak's consent screen and retries. Before every token exchange nexus-mcp checks the scope again: Keycloak's exchange could upscope, so this check is what keeps a read-only connection from writing.
- **Approvals:** a tool marked `sensitive` never runs on the AI's word alone. nexus-mcp stores an approval bound to the user, the AI client, the tool and the exact arguments, notifies the user, and runs the call once after the user approves it in the browser (`/ai/approvals/<id>` in the frontend, or the buttons of the phone push).
- **Connected AI page:** `/api/mcp/*` (browser session only, never a bearer token) backs the frontend's `/ai` page: the risk notice, confirming or blocking an AI client, approvals and recent activity.
- **mcp-gate:** a second container from this repo (`src/gate.main.ts`) that Traefik asks on every AI tool call to a service API. It checks the call again, independently of nexus-mcp: only offered tools, with their scope, and a sensitive call only once and only if the user approved exactly that request.
- **Connections:** every authenticated call upserts a `connections` row (user, client, first/last seen). `user.user.deleted` (queue `mcp.user-cleanup`) removes a deleted user's rows.

The Keycloak side (scope, CIMD client policy, nexus-mcp's own client) is configured by `make keycloak-mcp` in nexus-infra.

## Run locally

Start [nexus-infra](https://github.com/JanikGeist/nexus-infra) first (see its
README): it creates the Docker networks, MySQL with this service's database,
RabbitMQ and Keycloak. Then:

```bash
cp .env.example .env    # passwords from the nexus-infra .env
make -C ../nexus-infra keycloak-service-secret SERVICE=nexus-mcp   # → OIDC_CLIENT_SECRET in .env
make -C ../nexus-infra keycloak-mcp   # scope, CIMD policy and nexus-mcp's client; prints MCP_CLIENT_SECRET
docker compose build    # needs ~/.npm-token, see below
docker compose run --rm --no-deps nexus-mcp npx prisma migrate deploy   # the container doesn't migrate on start
make -C ../nexus-infra mysql-mcp-gate   # mcp-gate's MySQL user, needs the migrated tables
docker compose up -d
curl http://mcp.nexus.localhost/health
```

The `@janikgeist/*` packages are installed from GitHub Packages, which needs a
token even for reading: a classic personal access token with only
`read:packages`, in `~/.npm-token` for the Docker build and in
`NODE_AUTH_TOKEN` for `npm ci`.

## Tests

```bash
npm ci
npm run lint:check && npm run typecheck && npm run format:check && npm test
```

The same checks run in CI on every pull request. `test/app.e2e.spec.ts` drives
the endpoint with the official MCP client SDK in both protocol revisions; these
tests need no database or broker.

`test/fixtures/openapi/{todos,meals,vacations}.json` are the services' real
OpenAPI documents, trimmed to their tool routes, and `test/tools/output-conformance.spec.ts`
checks that every tool's derived output schema validates a real, anonymised
response of that tool (`test/fixtures/results/<tool>.json`, see the README
there; tools whose sample is not captured yet are listed in `PENDING.txt`).
After a service changes a route or its response, regenerate the documents
without Docker (needs each service checked out with `npm ci`):

```bash
npm run fixtures:openapi                       # ../nexus-todos, ../nexus-meals, ../nexus-vacations
npm run fixtures:openapi -- --only meals --meals ~/src/nexus-meals
```

It runs the service's app with a mocked database through jest and the Nest
Swagger plugin (as `nest build` does), keeps the operations that carry `x-mcp`
and writes the files; then re-capture the samples of changed tools.

```bash
npm run test:integration
```

The integration suites in `test/integration` need Docker: they start MySQL and
RabbitMQ (the production images) with
[`@janikgeist/nexus-testing`](https://github.com/JanikGeist/nexus-packages/tree/main/packages/testing)
and run the real app against them, with the push to nexus-realtime replaced by a
stand-in. They check every route of the Connected AI page API against another
user's connection, approvals and activity (404, nothing changed or shown), the
page API's own rules (a change only from the platform's origin, never a bearer
token), and that a phone approval token works once. The mcp-gate runs with
exactly the MySQL rights `scripts/mysql-mcp-gate.sh` in nexus-infra gives it: it
lets an approved request through once and can't read or change anything else.
They also check that the migrations apply as a production service user and match
`schema.prisma`, and the user cleanup. CI runs them in their own job.

## Configuration

Every variable is described in `.env.example`. The main ones:

| Variable                                                     | Purpose                                                                                 |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                               | MySQL connection string for the `nexus_mcp` schema                                      |
| `MCP_CANONICAL_URI`                                          | The MCP endpoint as users paste it into Claude; the required token `aud`                |
| `KEYCLOAK_ISSUER`, `KEYCLOAK_JWKS_URL`, `KEYCLOAK_TOKEN_URL` | Keycloak realm, keys and token endpoint                                                 |
| `MCP_CLIENT_SECRET`                                          | nexus-mcp's own Keycloak client, for the token exchange                                 |
| `MCP_SPEC_SOURCES`                                           | Services whose `@McpTool` routes become tools: `name=OpenAPI URL`, comma-separated      |
| `MCP_API_BASE_URL`                                           | Where tool calls go (through Traefik)                                                   |
| `MCP_ALLOWED_ORIGINS`                                        | Browser origins allowed to call `/mcp`                                                  |
| `MCP_RATE_LIMIT_PER_MINUTE`                                  | Requests per user and AI client and minute                                              |
| `MCP_GATE_DATABASE_URL`                                      | mcp-gate's own MySQL user (`make mysql-mcp-gate` in nexus-infra)                        |
| `OIDC_ISSUER`, `OIDC_JWKS_URL`                               | Verify the browser session's token on the Connected AI page API                         |
| `OIDC_CLIENT_SECRET`                                         | This service's Keycloak client, for its calls to nexus-notifications and nexus-realtime |
| `AMQP_URL`                                                   | RabbitMQ connection as broker user `mcp`                                                |

## License

[Apache License 2.0](LICENSE), see also [NOTICE](NOTICE). Provided as is,
without support. Contributions are not accepted
([CONTRIBUTING.md](CONTRIBUTING.md)); security issues go through
[SECURITY.md](SECURITY.md).
