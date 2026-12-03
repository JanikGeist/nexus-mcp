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
 * Delays before retrying a source whose document could not be loaded; the
 * last one repeats until it loads. A service that was down during a deploy is
 * back in the route map about a minute after it answers again, not only at
 * the next periodic refresh.
 */
export const SPEC_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 60_000] as const;

/**
 * Loads the configured services' OpenAPI documents at startup and every
 * `MCP_SPEC_REFRESH_SECONDS`, and keeps the tools built from them. A source
 * that fails to load keeps its last good tools; one that never loaded has none.
 * A failed load is retried with a growing delay (SPEC_RETRY_DELAYS_MS) until
 * it succeeds.
 */
@Injectable()
export class ToolRegistry implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ToolRegistry.name);
  private readonly bySource = new Map<string, ApiOperation[]>();
  private timer: NodeJS.Timeout | undefined;
  /** Pending retry per source name, and how many retries it has had. */
  private readonly retries = new Map<
    string,
    { timer: NodeJS.Timeout | undefined; attempt: number }
  >();
  /** Loads in flight per source name: a retry and a refresh never overlap. */
  private readonly inFlight = new Map<string, Promise<void>>();
  private destroyed = false;
  /** Replaceable in tests. */
  fetchFn: typeof fetch = (input, init) => fetch(input, init);
  /** Replaceable in tests. */
  retryDelaysMs: readonly number[] = SPEC_RETRY_DELAYS_MS;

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
    this.destroyed = true;
    if (this.timer) clearInterval(this.timer);
    for (const retry of this.retries.values()) clearTimeout(retry.timer);
    this.retries.clear();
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

  /** One load of `source` at a time; a call while one runs waits for that one. */
  private load(source: SpecSource): Promise<void> {
    const running = this.inFlight.get(source.name);
    if (running) return running;
    const load = this.fetchSource(source)
      .then((ok) => this.settle(source, ok))
      .finally(() => this.inFlight.delete(source.name));
    this.inFlight.set(source.name, load);
    return load;
  }

  /** Success clears the retry state; a failure schedules the next retry (one at a time). */
  private settle(source: SpecSource, ok: boolean): void {
    const retry = this.retries.get(source.name);
    if (ok) {
      if (retry) clearTimeout(retry.timer);
      this.retries.delete(source.name);
      return;
    }
    if (this.destroyed || retry?.timer) return;
    const attempt = retry?.attempt ?? 0;
    const delays = this.retryDelaysMs;
    const delay = delays[Math.min(attempt, delays.length - 1)] ?? 60_000;
    const timer = setTimeout(() => {
      this.retries.set(source.name, { timer: undefined, attempt: attempt + 1 });
      void this.load(source);
    }, delay);
    timer.unref();
    this.retries.set(source.name, { timer, attempt });
  }

  /** Fetches and builds one source's operations; false if that failed. */
  private async fetchSource(source: SpecSource): Promise<boolean> {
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
      return true;
    } catch (err) {
      this.logger.warn(
        `${source.name}: could not load ${source.specUrl.href}: ${(err as Error).message}`,
      );
      return false;
    }
  }
}
