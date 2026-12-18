import { basename } from "@std/path/basename";
import { MultiBarWrapper, SingleBarWrapper } from "./progressWrapper.ts";

/**
 * Shared virtual-time bandwidth rate limiter that paces concurrent download streams
 * so total throughput across all active workers stays within `bytesPerSecond`.
 */
export class BandwidthLimiter {
  private bytesPerSecond: number;
  private nextAvailableMs = 0;

  constructor(bytesPerSecond = 0) {
    this.bytesPerSecond = bytesPerSecond;
  }

  setRate(bytesPerSecond = 0) {
    this.bytesPerSecond = bytesPerSecond;
    this.nextAvailableMs = 0;
  }

  getRate(): number {
    return this.bytesPerSecond;
  }

  async consume(bytes: number, signal?: AbortSignal): Promise<void> {
    if (this.bytesPerSecond <= 0 || bytes <= 0) return;
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    const now = Date.now();
    const durationMs = (bytes / this.bytesPerSecond) * 1000;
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
            Date.now(),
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
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    const clearStallTimer = () => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };

    const armStallTimer = () => {
      clearStallTimer();
      if (opts?.stallTimeoutMs && opts.stallTimeoutMs > 0 && opts.onStall) {
        stallTimer = setTimeout(() => {
          stallTimer = undefined;
          opts.onStall?.();
        }, opts.stallTimeoutMs);
        try {
          Deno.unrefTimer(stallTimer as unknown as number);
        } catch {
          // Ignore if unrefTimer unavailable
        }
      }
    };

    const cleanupBar = () => {
      clearStallTimer();
      if (progressBar) {
        progress.remove(progressBar);
        progressBar = undefined;
      }
    };

    super({
      start() {
        progressBar = progress.create(size, 0, {
          file: colour(`${operation}: ${basename(file)}`),
          type: "bytes",
        });
        armStallTimer();
      },
      async transform(
        chunk: Uint8Array,
        controller: TransformStreamDefaultController<Uint8Array>,
      ) {
        try {
          armStallTimer();
          if (limiter) {
            await limiter.consume(chunk.byteLength, signal);
          }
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
