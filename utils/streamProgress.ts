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
          this.nextAvailableMs = Date.now();
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

export const globalBandwidthLimiter = new BandwidthLimiter(0);

/**
 * TransformStream that passes through Uint8Array chunks while tracking
 * bytes transferred on an active progress bar and optionally applying bandwidth rate limiting.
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
  ) {
    let progressBar: SingleBarWrapper | undefined;
    const cleanupBar = () => {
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
      },
      async transform(
        chunk: Uint8Array,
        controller: TransformStreamDefaultController<Uint8Array>,
      ) {
        try {
          if (limiter) {
            await limiter.consume(chunk.byteLength, signal);
          }
          progressBar?.increment(chunk.byteLength);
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
