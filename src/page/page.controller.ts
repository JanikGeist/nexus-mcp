import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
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
import { ActivityService } from "../connections/activity.service";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { PageRequestGuard } from "./page-request.guard";
import {
  AcceptNoticeDto,
  AcknowledgmentDoc,
  ActivityPageDoc,
  BlockAllResultDoc,
  ConnectionListDoc,
  ConnectionViewDoc,
  QueryActivityDto,
  SetPermissionDto,
  SetupDoc,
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
    private readonly activity: ActivityService,
    @Inject(MCP_CONFIG) private readonly config: McpConfig,
  ) {}

  @Get("setup")
  @ApiOperation({
    summary:
      "What the page shows for connecting: the connector URL and Keycloak's account console",
  })
  @ApiOkResponse({ type: SetupDoc })
  setup() {
    return {
      connectorUrl: this.config.canonicalUri.href,
      accountConsoleUrl: `${this.config.issuer}/account`,
    };
  }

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

  @Put("connections/:id/permissions/:scope")
  @ApiOperation({
    summary:
      "Switch one permission of a connection on or off (a switched-off one is refused even if Keycloak grants it)",
  })
  @ApiOkResponse({ type: ConnectionViewDoc })
  @ApiNotFoundResponse({ description: "Unknown connection or permission" })
  setPermission(
    @CurrentIdentity() identity: Identity,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Param("scope") scope: string,
    @Body() dto: SetPermissionDto,
  ) {
    return this.connections.setPermission(
      identity.userId,
      id,
      scope,
      dto.enabled,
    );
  }

  @Get("activity")
  @ApiOperation({
    summary:
      "The caller's AI activity, newest first: one row per tool call, never arguments or results",
  })
  @ApiOkResponse({ type: ActivityPageDoc })
  listActivity(
    @CurrentIdentity() identity: Identity,
    @Query() query: QueryActivityDto,
  ) {
    return this.activity.list(identity.userId, query);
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
