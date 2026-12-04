# Golden samples of the services' responses

`<tool>.json` holds one real response body of the tool's route (what the
connector returns as `structuredContent`), anonymised. `test/tools/output-conformance.spec.ts`
validates it against the output schema nexus-mcp derives from
`test/fixtures/openapi/*.json`. Every tool with an output schema needs a
sample, and every sample needs a tool.

`PENDING.txt` lists tools whose sample is not captured yet (one per line); the
spec skips only those, and fails if a listed tool already has a sample or no
longer has a schema. Capturing a sample means deleting its line.

## Capturing a sample

1. Start the dev stack with the service on the branch to be checked, and sign
   in as a dev user with some data (create a todo, a label, a recipe, a trip).
2. Connect Claude (or any MCP client) to the dev connector and call the tool
   with real arguments; for a write tool, the write permission has to be on.
   Write tools: create, then update/delete your own test data.
3. Save the result's `structuredContent` as `<tool>.json` (tool name as in
   `tools/list`, e.g. `todos_create.json`), pretty-printed with two spaces.
4. Anonymise: no real names, titles, places, e-mail addresses or user ids;
   replace them with neutral ones. Keep every field the response has and the
   value types (ids stay UUIDs, dates stay ISO strings, null stays null).
   Include optional fields where the service sends them.
5. Delete the tool's line from `PENDING.txt`, run `npm test`.
