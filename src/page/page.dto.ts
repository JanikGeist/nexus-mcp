import { ApiProperty } from "@nestjs/swagger";
import { IsIn, IsInt, Max, Min } from "class-validator";

/** Body of PATCH /connections/{id}: confirm / allow again, or disconnect. */
export class UpdateConnectionDto {
  @ApiProperty({ enum: ["ACTIVE", "BLOCKED"] })
  @IsIn(["ACTIVE", "BLOCKED"])
  status!: "ACTIVE" | "BLOCKED";
}

/** Body of PUT /acknowledgment: the notice version the page showed. */
export class AcceptNoticeDto {
  @IsInt()
  @Min(1)
  @Max(1_000)
  version!: number;
}

// Response shapes, for the OpenAPI document.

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
