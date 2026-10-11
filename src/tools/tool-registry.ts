import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig, SpecSource } from "../config/mcp-config";
import {
  buildApiOperations,
  toolsOf,
  type ApiOperation,
  type ApiTool,
} from "./openapi-tools";

/** Upper bound for a service's OpenAPI document. */
const MAX_SPEC_BYTES = 2 * 1024 * 1024;

/**
 * Loads the configured services' OpenAPI documents at startup and every
 * `MCP_SPEC_REFRESH_SECONDS`, and keeps the tools built from them. A source
 * that fails to load keeps its last good tools; one that never loaded has none.
 */
@Injectable()
export class ToolRegistry implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ToolRegistry.name);
  private readonly bySource = new Map<string, ApiOperation[]>();
  private timer: NodeJS.Timeout | undefined;
  /** Replaceable in tests. */
  fetchFn: typeof fetch = (input, init) => fetch(input, init);

  constructor(
    @Inject(MCP_CONFIG)
    private readonly config: Pick<McpConfig, "specSources" | "specRefreshMs">,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.specSources.length === 0) return;
    await this.refresh();
    this.timer = setInterval(
      () => void this.refresh(),
      this.config.specRefreshMs,
    );
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** The operations offered as MCP tools (GET only so far). */
  tools(): ApiTool[] {
    return toolsOf(this.operations(), []);
  }

  /** Every opted-in operation of every loaded source; what the mcp-gate allows. */
  operations(): ApiOperation[] {
    return [...this.bySource.values()].flat();
  }

  /** Whether a source has been loaded at least once (the gate fails closed until then). */
  loaded(source: string): boolean {
    return this.bySource.has(source);
  }

  async refresh(): Promise<void> {
    await Promise.all(
      this.config.specSources.map((source) => this.load(source)),
    );
  }

  private async load(source: SpecSource): Promise<void> {
    try {
      const response = await this.fetchFn(source.specUrl, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_SPEC_BYTES) throw new Error("document too large");
      const problems: string[] = [];
      const tools = buildApiOperations(source, JSON.parse(text), problems);
      for (const problem of problems) this.logger.warn(problem);
      const before = this.bySource
        .get(source.name)
        ?.map((t) => t.name)
        .join(",");
      this.bySource.set(source.name, tools);
      if (before !== tools.map((t) => t.name).join(",")) {
        this.logger.log(
          `${source.name}: ${tools.length} opted-in operation(s): ${tools.map((t) => `${t.name} (${t.method})`).join(", ") || "none"}`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `${source.name}: could not load ${source.specUrl.href}: ${(err as Error).message}`,
      );
    }
  }
}
