import {
  Controller,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
} from "@nestjs/common";
import { ApiNoContentResponse, ApiOperation } from "@nestjs/swagger";
import { ApprovalService } from "../approvals/approval.service";

const BEARER = /^Bearer ([A-Za-z0-9_-]{1,128})$/;

/**
 * The ntfy Approve / Deny buttons POST here from the user's phone. Routed by
 * Traefik without the SSO gate (the ntfy app can't carry the cookie), POST
 * only, rate limited; the only credential is the one-time token of exactly
 * this approval and decision, sent as a bearer header (never in the URL).
 */
@Controller("approval-actions")
export class ApprovalActionsController {
  constructor(private readonly approvals: ApprovalService) {}

  @Post(":id/:decision")
  @HttpCode(204)
  @ApiOperation({
    summary:
      "Approve or deny with the one-time token from the ntfy push (no session)",
  })
  @ApiNoContentResponse()
  async decide(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Param("decision") decision: string,
    @Headers("authorization") authorization: string | undefined,
  ): Promise<void> {
    if (decision !== "approve" && decision !== "deny") {
      throw new NotFoundException();
    }
    await this.approvals.decideByToken(
      id,
      decision === "approve" ? "APPROVED" : "DENIED",
      BEARER.exec(authorization ?? "")?.[1],
    );
  }
}
