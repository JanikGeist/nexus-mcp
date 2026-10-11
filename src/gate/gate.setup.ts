import type { NestExpressApplication } from "@nestjs/platform-express";

/** Largest body Traefik forwards to the gate (its forwardAuth maxBodySize matches). */
export const GATE_MAX_BODY_BYTES = 256 * 1024;

/**
 * The forwarded request's body is kept as raw bytes, whatever its content
 * type: the gate only hashes it (a sensitive call's fingerprint), it never
 * parses it. Needs the app created with `bodyParser: false`. Shared by
 * gate.main and the e2e test.
 */
export function configureGate(app: NestExpressApplication): void {
  app.useBodyParser("raw", { type: () => true, limit: GATE_MAX_BODY_BYTES });
}
