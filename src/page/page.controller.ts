import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  UseGuards,
} from "@nestjs/common";
import {
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from "@nestjs/swagger";
import {
  CurrentIdentity,
  ForwardedIdentityGuard,
  type Identity,
} from "@janikgeist/nexus-authz";
import { ConnectionsService } from "../connections/connections.service";
import { AcknowledgmentService } from "../connections/acknowledgment.service";
import { PageRequestGuard } from "./page-request.guard";
import {
  AcceptNoticeDto,
  AcknowledgmentDoc,
  BlockAllResultDoc,
  ConnectionListDoc,
  ConnectionViewDoc,
  UpdateConnectionDto,
} from "./page.dto";

/**
 * The Connected AI page's API, served at `/api/mcp/*` on the main domain
 * (Traefik strips the prefix) behind the cookie gate. Never routed on
 * `mcp.<domain>` and never on a bearer router.
 */
@ApiTags("connected-ai")
@Controller()
@UseGuards(PageRequestGuard, ForwardedIdentityGuard)
export class PageController {
  constructor(
    private readonly connections: ConnectionsService,
    private readonly acknowledgments: AcknowledgmentService,
  ) {}

  @Get("connections")
  @ApiOperation({ summary: "The caller's AI connections, newest first" })
  @ApiOkResponse({ type: ConnectionListDoc })
  list(@CurrentIdentity() identity: Identity) {
    return this.connections.list(identity.userId);
  }

  @Patch("connections/:id")
  @ApiOperation({
    summary:
      "Confirm or allow again (ACTIVE), or disconnect (BLOCKED) one connection",
  })
  @ApiOkResponse({ type: ConnectionViewDoc })
  @ApiNotFoundResponse()
  update(
    @CurrentIdentity() identity: Identity,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateConnectionDto,
  ) {
    return this.connections.setStatus(identity.userId, id, dto.status);
  }

  @Post("connections/block-all")
  @HttpCode(200)
  @ApiOperation({
    summary: "Disconnect every AI connection of the caller",
  })
  @ApiOkResponse({ type: BlockAllResultDoc })
  blockAll(@CurrentIdentity() identity: Identity) {
    return this.connections.blockAll(identity.userId);
  }

  @Get("acknowledgment")
  @ApiOperation({
    summary: "The current risk notice and whether the caller accepted it",
  })
  @ApiOkResponse({ type: AcknowledgmentDoc })
  acknowledgment(@CurrentIdentity() identity: Identity) {
    return this.acknowledgments.get(identity.userId);
  }

  @Put("acknowledgment")
  @ApiOperation({ summary: "Accept the notice version the page showed" })
  @ApiOkResponse({ type: AcknowledgmentDoc })
  @ApiConflictResponse({ description: "The notice has a newer version" })
  accept(@CurrentIdentity() identity: Identity, @Body() dto: AcceptNoticeDto) {
    return this.acknowledgments.accept(identity.userId, dto.version);
  }
}
