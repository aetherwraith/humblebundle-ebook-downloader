import { basename } from "@std/path/basename";
import { parseSize } from "./generic.ts";
import { MultiBarWrapper, SingleBarWrapper } from "./progressWrapper.ts";

export interface BandwidthScheduleRule {
  startMinutes: number; // 0..1439
  endMinutes: number; // 0..1440 (if end < start, wraps midnight)
  bytesPerSecond: number; // 0 = unlimited
}

/**
 * Parses a comma-separated time-of-day bandwidth schedule string such as
 * `"08:00-23:00=2MB,23:00-08:00=0"` into structured rules.
 * Throws an `Error` if any rule is malformed.
 */
export function parseBandwidthSchedule(spec: string): BandwidthScheduleRule[] {
  const parts = spec.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Bandwidth schedule cannot be empty");
  }
  const rules: BandwidthScheduleRule[] = [];
  for (const part of parts) {
    const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})=(.+)$/.exec(part);
    if (!m) {
      throw new Error(
        `Invalid --rate-limit-schedule rule "${part}". Expected HH:MM-HH:MM=<rate> (e.g. "08:00-23:00=2MB,23:00-08:00=0")`,
      );
    }
    const sh = Number(m[1]);
    const sm = Number(m[2]);
    const eh = Number(m[3]);
    const em = Number(m[4]);
    if (
      sh > 23 || sm > 59 || eh > 24 || em > 59 || (eh === 24 && em > 0)
    ) {
      throw new Error(`Invalid clock time in --rate-limit-schedule: "${part}"`);
    }
    const rateRaw = m[5].trim();
    let bytesPerSecond = 0;
    if (
      rateRaw !== "0" &&
      rateRaw.toLowerCase() !== "unlimited" &&
      rateRaw.toLowerCase() !== "none"
    ) {
      const parsed = parseSize(rateRaw);
      if (parsed === undefined || parsed < 0) {
        throw new Error(
          `Invalid rate "${rateRaw}" in --rate-limit-schedule rule "${part}"`,
        );
      }
      bytesPerSecond = parsed;
    }
    rules.push({
      startMinutes: sh * 60 + sm,
      endMinutes: eh * 60 + em,
      bytesPerSecond,
    });
  }
  return rules;
}

/**
 * Evaluates a parsed bandwidth schedule at `now` (local time), returning the
 * active rate in bytes/sec (or `fallbackBytesPerSecond` if no window matches).
 */
export function evaluateBandwidthSchedule(
  rules: readonly BandwidthScheduleRule[],
  fallbackBytesPerSecond = 0,
  now: Date = new Date(),
): number {
  const mins = now.getHours() * 60 + now.getMinutes();
  for (const r of rules) {
    if (r.startMinutes === r.endMinutes) {
      return r.bytesPerSecond;
    }
    if (r.startMinutes < r.endMinutes) {
      if (mins >= r.startMinutes && mins < r.endMinutes) {
        return r.bytesPerSecond;
      }
    } else {
      // Overnight wrap-around window (e.g. 23:00-08:00)
      if (mins >= r.startMinutes || mins < r.endMinutes) {
        return r.bytesPerSecond;
      }
    }
  }
  return fallbackBytesPerSecond;
}

/**
 * Shared virtual-time bandwidth rate limiter that paces concurrent download streams
 * so total throughput across all active workers stays within `bytesPerSecond`.
 * Supports optional time-of-day `--rate-limit-schedule` dynamic evaluation.
 */
export class BandwidthLimiter {
  private bytesPerSecond: number;
  private scheduleRules: BandwidthScheduleRule[] = [];
  private lastScheduleCheckMs = 0;
  private cachedScheduleRate: number | undefined;
  private nextAvailableMs = 0;

  constructor(bytesPerSecond = 0) {
    this.bytesPerSecond = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0
      ? bytesPerSecond
      : 0;
  }

  setRate(bytesPerSecond = 0) {
    this.bytesPerSecond = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0
      ? bytesPerSecond
      : 0;
    this.scheduleRules = [];
    this.lastScheduleCheckMs = 0;
    this.cachedScheduleRate = undefined;
    this.nextAvailableMs = 0;
  }

  setSchedule(rules: BandwidthScheduleRule[], fallbackBytesPerSecond = 0) {
    this.bytesPerSecond =
      Number.isFinite(fallbackBytesPerSecond) && fallbackBytesPerSecond > 0
        ? fallbackBytesPerSecond
        : 0;
    this.scheduleRules = rules;
    this.lastScheduleCheckMs = 0;
    this.cachedScheduleRate = undefined;
    this.nextAvailableMs = 0;
  }

  isActive(): boolean {
    return this.bytesPerSecond > 0 || this.scheduleRules.length > 0;
  }

  getRate(nowDate?: Date): number {
    if (this.scheduleRules.length === 0) return this.bytesPerSecond;
    return evaluateBandwidthSchedule(
      this.scheduleRules,
      this.bytesPerSecond,
      nowDate,
    );
  }

  async consume(bytes: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    if (bytes <= 0) return;

    let activeRate = this.bytesPerSecond;
    if (this.scheduleRules.length > 0) {
      const perfNow = performance.now();
      if (
        this.cachedScheduleRate === undefined ||
        perfNow - this.lastScheduleCheckMs > 15_000
      ) {
        this.lastScheduleCheckMs = perfNow;
        this.cachedScheduleRate = evaluateBandwidthSchedule(
          this.scheduleRules,
          this.bytesPerSecond,
        );
      }
      activeRate = this.cachedScheduleRate;
    }

    if (activeRate <= 0) return;
    const now = performance.now();
    const durationMs = (bytes / activeRate) * 1000;
    const startAt = Math.max(now, this.nextAvailableMs);
    this.nextAvailableMs = startAt + durationMs;
    const waitMs = startAt - now;
    if (waitMs > 5) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, waitMs);
        const onAbort = () => {
          clearTimeout(timer);
          // Refund this worker's unused reservation without wiping sibling reservations
          this.nextAvailableMs = Math.max(
            performance.now(),
            this.nextAvailableMs - durationMs,
          );
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

export const globalBandwidthLimiter = new BandwidthLimiter(0);

/**
 * Coordinates global backoff pauses across all concurrent download and API workers
 * when Humble Bundle / Cloudflare responds with HTTP 429 or 503, preventing
 * thundering-herd retries.
 */
export class RateLimitCoordinator {
  private pausedUntilMs = 0;

  /**
   * Extends the global pause window by `waitMs` (with small positive jitter up to 15%).
   */
  notifyRateLimited(waitMs: number): number {
    if (!Number.isFinite(waitMs) || waitMs <= 0) return 0;
    const jittered = Math.round(waitMs * (1 + Math.random() * 0.15));
    const now = performance.now();
    const target = now + jittered;
    if (target > this.pausedUntilMs) {
      this.pausedUntilMs = target;
    }
    return Math.max(0, this.pausedUntilMs - now);
  }

  getRemainingPauseMs(): number {
    return Math.max(0, this.pausedUntilMs - performance.now());
  }

  reset(): void {
    this.pausedUntilMs = 0;
  }

  async waitIfPaused(signal?: AbortSignal): Promise<void> {
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const remaining = this.pausedUntilMs - performance.now();
      if (remaining <= 0) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, remaining);
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

export const globalRateLimitCoordinator = new RateLimitCoordinator();

export interface StreamProgressOptions {
  onBytes?: (bytes: number) => void;
  stallTimeoutMs?: number;
  onStall?: () => void;
}

/**
 * TransformStream that passes through Uint8Array chunks while tracking
 * bytes transferred on an active progress bar, optionally applying bandwidth rate limiting
 * and an inactivity stall watchdog.
 */
export class StreamProgress extends TransformStream<Uint8Array, Uint8Array> {
  constructor(
    size: number,
    file: string,
    progress: MultiBarWrapper,
    operation: string,
    colour: (str: string) => string,
    limiter?: BandwidthLimiter,
    signal?: AbortSignal,
    opts?: StreamProgressOptions,
  ) {
    let progressBar: SingleBarWrapper | undefined;
    let watchdogTimer: ReturnType<typeof setInterval> | undefined;
    let lastActivityMs = performance.now();
    let pausedInLimiter = false;

    const clearStallTimer = () => {
      if (watchdogTimer !== undefined) {
        clearInterval(watchdogTimer);
        watchdogTimer = undefined;
      }
    };

    const startStallWatchdog = () => {
      clearStallTimer();
      const timeoutMs = opts?.stallTimeoutMs;
      if (timeoutMs && timeoutMs > 0 && opts?.onStall) {
        lastActivityMs = performance.now();
        // Coarse watchdog interval eliminates per-chunk setTimeout/clearTimeout churn (~20k/s)
        const checkEveryMs = Math.max(
          50,
          Math.min(2000, Math.floor(timeoutMs / 3) || timeoutMs),
        );
        watchdogTimer = setInterval(() => {
          if (pausedInLimiter) {
            lastActivityMs = performance.now();
            return;
          }
          if (performance.now() - lastActivityMs >= timeoutMs) {
            clearStallTimer();
            opts.onStall?.();
          }
        }, checkEveryMs);
        try {
          Deno.unrefTimer(watchdogTimer as unknown as number);
        } catch {
          // Ignore if unrefTimer unavailable
        }
      }
    };

    const cleanupBar = () => {
      clearStallTimer();
      signal?.removeEventListener("abort", cleanupBar);
      if (progressBar) {
        progress.remove(progressBar);
        progressBar = undefined;
      }
    };

    super({
      start() {
        if (signal?.aborted) {
          return;
        }
        progressBar = progress.create(size, 0, {
          file: colour(`${operation}: ${basename(file)}`),
          type: "bytes",
        });
        signal?.addEventListener("abort", cleanupBar, { once: true });
        startStallWatchdog();
      },
      async transform(
        chunk: Uint8Array,
        controller: TransformStreamDefaultController<Uint8Array>,
      ) {
        try {
          if (signal?.aborted) {
            cleanupBar();
            throw signal.reason ?? new DOMException("Aborted", "AbortError");
          }
          if (limiter?.isActive()) {
            pausedInLimiter = true;
            try {
              await limiter.consume(chunk.byteLength, signal);
            } finally {
              pausedInLimiter = false;
            }
          }
          if (signal?.aborted) {
            cleanupBar();
            throw signal.reason ?? new DOMException("Aborted", "AbortError");
          }
          lastActivityMs = performance.now();
          progressBar?.increment(chunk.byteLength);
          opts?.onBytes?.(chunk.byteLength);
          controller.enqueue(chunk);
        } catch (err) {
          cleanupBar();
          throw err;
        }
      },
      flush() {
        cleanupBar();
      },
      cancel() {
        cleanupBar();
      },
    });
  }
}
