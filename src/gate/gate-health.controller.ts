import { Controller, Get, Res } from "@nestjs/common";
import type { Response } from "express";
import { GateApprovals } from "./gate-approvals";

/**
 * The gate's /health: 503 while its database user can't read the approvals, so
 * the container shows unhealthy and a deploy's health check catches a missing
 * grant. The gate keeps answering forwardAuth meanwhile (refusing only the
 * sensitive calls), rather than taking every AI call down with it.
 */
@Controller("health")
export class GateHealthController {
  constructor(private readonly approvals: GateApprovals) {}

  @Get()
  async check(
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ status: string }> {
    if (await this.approvals.check()) return { status: "ok" };
    res.status(503);
    return { status: "approvals unavailable" };
  }
}
