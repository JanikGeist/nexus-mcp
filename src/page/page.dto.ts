import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { ACTIVITY_OUTCOMES } from "../connections/activity.service";

/** Body of PATCH /connections/{id}: confirm / allow again, or disconnect. */
export class UpdateConnectionDto {
  @ApiProperty({ enum: ["ACTIVE", "BLOCKED"] })
  @IsIn(["ACTIVE", "BLOCKED"])
  status!: "ACTIVE" | "BLOCKED";
}

/** Body of PATCH /approvals/{id}: the user's decision. */
export class DecideApprovalDto {
  @ApiProperty({ enum: ["APPROVED", "DENIED"] })
  @IsIn(["APPROVED", "DENIED"])
  status!: "APPROVED" | "DENIED";
}

/** Body of PUT /connections/{id}/permissions/{scope}: switch it on or off. */
export class SetPermissionDto {
  @IsBoolean()
  enabled!: boolean;
}

/** Query of GET /activity. */
export class QueryActivityDto {
  /** `nextCursor` of the previous page. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  /** Only this agent's calls (a connection's clientId). */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  clientId?: string;
}

/** Body of PUT /acknowledgment: the notice version the page showed. */
export class AcceptNoticeDto {
  @IsInt()
  @Min(1)
  @Max(1_000)
  version!: number;
}

// Response shapes, for the OpenAPI document.

export class PermissionViewDoc {
  scope!: string;
  label!: string;
  granted!: boolean;
  enabled!: boolean;
}

export class ConnectionViewDoc {
  id!: string;
  clientId!: string;
  clientHost!: string;
  @ApiProperty({ enum: ["PENDING", "ACTIVE", "BLOCKED"] })
  status!: string;
  connectedAt!: string;
  lastUsedAt!: string;
  activatedAt!: string | null;
  blockedAt!: string | null;
  @ApiProperty({ type: [PermissionViewDoc] })
  permissions!: PermissionViewDoc[];
}

export class ActivityViewDoc {
  id!: string;
  at!: string;
  clientId!: string;
  clientHost!: string;
  tool!: string;
  @ApiProperty({ enum: ACTIVITY_OUTCOMES })
  outcome!: string;
  @ApiPropertyOptional({ type: Number, nullable: true })
  status!: number | null;
}

export class ActivityPageDoc {
  @ApiProperty({ type: [ActivityViewDoc] })
  items!: ActivityViewDoc[];
  @ApiPropertyOptional({ type: String, nullable: true })
  nextCursor!: string | null;
}

export class ApprovalConsequenceDoc {
  path!: string;
  /** The numeric field of the response at `url`. */
  count!: string;
  /** Shown with `{count}` filled in when the count is above 0. */
  text!: string;
  /** The consequence route filled with the call's arguments. */
  url!: string;
}

export class ApprovalPreviewDoc {
  path!: string;
  title!: string;
  @ApiProperty({ type: [String] })
  details!: string[];
  /** A batch tool's array argument, one item per element. */
  list?: string;
  /** The read route filled with the call's arguments; the page fetches it with the user's session. */
  url!: string;
  /** One read route per item (a single item is a list of one). */
  @ApiProperty({ type: [String] })
  urls!: string[];
  consequence?: ApprovalConsequenceDoc;
}

export class ApprovalViewDoc {
  id!: string;
  tool!: string;
  clientId!: string;
  clientHost!: string;
  /** What the AI sent; show as plain text. */
  @ApiProperty({ type: Object })
  args!: Record<string, unknown>;
  @ApiProperty({ type: ApprovalPreviewDoc })
  preview!: ApprovalPreviewDoc;
  @ApiProperty({
    enum: ["PENDING", "APPROVED", "DENIED", "EXPIRED", "USED", "CANCELLED"],
  })
  status!: string;
  createdAt!: string;
  expiresAt!: string;
  @ApiPropertyOptional({ type: String, nullable: true })
  decidedAt!: string | null;
  /** Where the user decided: the approval page or an ntfy button. */
  @ApiPropertyOptional({ enum: ["browser", "phone"], nullable: true })
  decidedVia!: "browser" | "phone" | null;
}

export class ApprovalListDoc {
  @ApiProperty({ type: [ApprovalViewDoc] })
  items!: ApprovalViewDoc[];
}

export class ConnectionListDoc {
  @ApiProperty({ type: [ConnectionViewDoc] })
  items!: ConnectionViewDoc[];
}

export class SetupDoc {
  /** What users paste into their AI client: the MCP endpoint. */
  connectorUrl!: string;
  /** Keycloak's account console, where consent and offline sessions can be removed. */
  accountConsoleUrl!: string;
}

export class BlockAllResultDoc {
  blocked!: number;
}

export class AcknowledgmentDoc {
  currentVersion!: number;
  @ApiProperty({ type: [String] })
  notice!: string[];
  accepted!: boolean;
  acceptedAt!: string | null;
}
