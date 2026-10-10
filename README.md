# nexus-mcp

MCP server for NexusOfConstructs: lets AI clients (Claude) reach your own Nexus data through OAuth 2.1 with Keycloak.
NestJS + Prisma (MySQL), served behind Traefik at `mcp.<domain>/mcp`.

## How it works

- **Endpoint:** `POST /mcp`, Streamable HTTP, stateless. MCP spec 2026-07-28, with 2025-11-25 clients served by the SDK's stateless fallback (`@modelcontextprotocol/server` v2).
- **Auth:** an OAuth 2.1 resource server. Every request needs `Authorization: Bearer <access token>` from realm `nexus`, with `aud` = `MCP_CANONICAL_URI` and scope `nexus:read`. No token → `401` with `WWW-Authenticate: Bearer resource_metadata="…", scope="nexus:read"`, so the client discovers Keycloak via the Protected Resource Metadata (`/.well-known/oauth-protected-resource/mcp`).
- **Hardening:** browser `Origin`s outside `MCP_ALLOWED_ORIGINS` get `403`; tokens of the platform's own clients are refused; rate limit per (user, AI client); `X-Auth-Request-*` headers are never read.
- **Tools:** `nexus.whoami`, plus every route a service opts in with `@McpTool` (`MCP_SPEC_SOURCES`), named `<source>.<name>`. Path, query and JSON-body fields become the tool input (body arrays may hold flat objects, e.g. recipe lines). Sensitive and `DELETE` operations aren't listed until approvals exist (TKT-76).
- **Permissions (step-up):** reads need `nexus:read`; writes need their source's scope, e.g. `todos:write`. A write tool called without it is answered with `403` + `WWW-Authenticate: Bearer error="insufficient_scope", scope="todos:write nexus:read"`, so the client asks the user on Keycloak's consent screen and retries. Before every token exchange nexus-mcp checks the scope again: Keycloak's exchange could upscope, so this check is what keeps a read-only connection from writing.
- **Connections:** every authenticated call upserts a `connections` row (user, client, first/last seen). `user.user.deleted` (queue `mcp.user-cleanup`) removes a deleted user's rows.

The Keycloak side (scope, CIMD client policy, nexus-mcp's own client) is configured by `make keycloak-mcp` in nexus-infra.

## Development

```bash
cp .env.example .env      # DB and broker passwords from the nexus-infra .env
docker compose build
docker compose run --rm --no-deps nexus-mcp npx prisma migrate deploy   # the container doesn't migrate on start
docker compose up -d
curl http://mcp.nexus.localhost/health
```

Checks (same as CI): `npm run lint:check && npm run typecheck && npm run format:check && npm test`.
`test/app.e2e.spec.ts` drives the endpoint with the official MCP client SDK in both protocol revisions.
