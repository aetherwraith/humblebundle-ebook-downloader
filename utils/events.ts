import { Options, Totals } from "../types/general.ts";
import { parseSize } from "./generic.ts";
import type { LibraryStateStore } from "./sqliteCatalog.ts";
import {
  BandwidthLimiter,
  globalRateLimitCoordinator,
  parseBandwidthSchedule,
  RateLimitCoordinator,
} from "./streamProgress.ts";
import type { CryptoWorkerPool } from "./workerPool.ts";

/**
 * Structured lifecycle and progress events emitted by core operations so both
 * the CLI terminal renderer and the `serve --ui` Web Control Plane (SSE) can
 * subscribe without coupling core logic to ANSI/console APIs.
 */
export type SyncEvent =
  | { type: "log"; level: "info" | "debug" | "warn" | "error"; message: string }
  | { type: "cycle:start"; command: string; cycle: number }
  | {
    type: "cycle:complete";
    command: string;
    totals: Totals;
    exitCode: number;
  }
  | {
    type: "transfer:progress";
    fileName?: string;
    bytesDone: number;
    bytesTotal: number;
    resumed?: boolean;
    active?: number;
    bytesPerSec?: number;
    failed?: number;
  }
  | {
    type: "transfer:complete";
    fileName: string;
    filePath: string;
    bytes: number;
  }
  | { type: "transfer:error"; fileName: string; error: string };

export interface EventSink {
  emit(event: SyncEvent): void;
}

export class NullEventSink implements EventSink {
  emit(_event: SyncEvent): void {
    // no-op
  }
}

export class CallbackEventSink implements EventSink {
  private readonly listeners = new Set<(event: SyncEvent) => void>();

  subscribe(listener: (event: SyncEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: SyncEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures from core pipeline
      }
    }
  }
}

/**
 * Per-run execution context grouping signal, options, rate limiters, SQLite state
 * store, worker pool, active `.part` file tracking, and event sink so CLI runs,
 * `serve --ui` jobs, and tests run cleanly isolated without module globals.
 */
export interface RunContext {
  options: Options;
  signal: AbortSignal;
  sink: EventSink;
  bandwidthLimiter: BandwidthLimiter;
  rateLimitCoordinator: RateLimitCoordinator;
  stateStore?: LibraryStateStore;
  workerPool?: CryptoWorkerPool;
  activePartFiles: Set<string>;
  ephemeralTempPartFiles: Set<string>;
}

export function createRunContext(
  options: Options,
  signal: AbortSignal,
  opts?: {
    sink?: EventSink;
    stateStore?: LibraryStateStore;
    workerPool?: CryptoWorkerPool;
    rateLimitCoordinator?: RateLimitCoordinator;
  },
): RunContext {
  const bytesPerSec = parseSize(options.rateLimit) ?? 0;
  const bandwidthLimiter = new BandwidthLimiter(bytesPerSec);
  if (options.rateLimitSchedule) {
    try {
      const rules = parseBandwidthSchedule(options.rateLimitSchedule);
      bandwidthLimiter.setSchedule(rules, bytesPerSec);
    } catch {
      // Invalid schedule falls back to static rateLimit
    }
  }
  return {
    options,
    signal,
    sink: opts?.sink ?? new NullEventSink(),
    bandwidthLimiter,
    rateLimitCoordinator: opts?.rateLimitCoordinator ??
      globalRateLimitCoordinator,
    stateStore: opts?.stateStore,
    workerPool: opts?.workerPool,
    activePartFiles: new Set<string>(),
    ephemeralTempPartFiles: new Set<string>(),
  };
}
