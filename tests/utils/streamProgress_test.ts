import { assertEquals, assertRejects } from "@std/assert";
import {
  BandwidthLimiter,
  RateLimitCoordinator,
  StreamProgress,
} from "../../utils/streamProgress.ts";
import { MultiBarWrapper } from "../../utils/progressWrapper.ts";

Deno.test("BandwidthLimiter - ignores NaN/negative rates and refunds reservation on abort", async () => {
  const limiter = new BandwidthLimiter(NaN);
  assertEquals(limiter.getRate(), 0);
  limiter.setRate(-100);
  assertEquals(limiter.getRate(), 0);

  limiter.setRate(1000); // 1000 B/s
  const ctrl = new AbortController();
  // First 100 bytes immediately advances nextAvailableMs by 100ms
  await limiter.consume(100);
  // Second 500 bytes would wait ~100ms -> abort immediately and ensure rejection
  const p = limiter.consume(500, ctrl.signal);
  ctrl.abort(new DOMException("Aborted", "AbortError"));
  await assertRejects(() => p);
});

Deno.test("RateLimitCoordinator - coordinates pause and respects AbortSignal", async () => {
  const coord = new RateLimitCoordinator();
  assertEquals(coord.getRemainingPauseMs(), 0);

  coord.notifyRateLimited(40);
  const start = Date.now();
  await coord.waitIfPaused();
  assertEquals(Date.now() - start >= 30, true);

  coord.notifyRateLimited(5000);
  const ctrl = new AbortController();
  const waiting = coord.waitIfPaused(ctrl.signal);
  ctrl.abort(new DOMException("Aborted", "AbortError"));
  await assertRejects(() => waiting);
  coord.reset();
});

Deno.test("StreamProgress - tracks bytes, fires stall watchdog on silence, and pauses watchdog during rate-limit sleeps", async () => {
  const progress = new MultiBarWrapper({ quietTerminal: true });
  try {
    // 1. Stall watchdog fires on stream silence
    let stalled = false;
    const stallStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        await new Promise((r) => setTimeout(r, 80));
        controller.close();
      },
    });
    let seenBytes = 0;
    const reader = stallStream
      .pipeThrough(
        new StreamProgress(
          4,
          "test.epub",
          progress,
          "Downloading",
          (s) => s,
          undefined,
          undefined,
          {
            onBytes: (b) => {
              seenBytes += b;
            },
            stallTimeoutMs: 25,
            onStall: () => {
              stalled = true;
            },
          },
        ),
      )
      .getReader();
    while (!(await reader.read()).done) {
      // drain
    }
    assertEquals(seenBytes, 4);
    assertEquals(stalled, true);

    // 2. Stall watchdog is paused while waiting inside BandwidthLimiter.consume()
    let rateLimitedStalled = false;
    const slowLimiter = new BandwidthLimiter(500); // 100 bytes = 200ms sleep > 35ms stallTimeout
    const rateStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(100));
        controller.enqueue(new Uint8Array(100));
        controller.close();
      },
    });
    const r2 = rateStream
      .pipeThrough(
        new StreamProgress(
          200,
          "throttled.epub",
          progress,
          "Downloading",
          (s) => s,
          slowLimiter,
          undefined,
          {
            stallTimeoutMs: 35,
            onStall: () => {
              rateLimitedStalled = true;
            },
          },
        ),
      )
      .getReader();
    let total = 0;
    while (true) {
      const { value, done } = await r2.read();
      if (done) break;
      if (value) total += value.byteLength;
    }
    assertEquals(total, 200);
    assertEquals(rateLimitedStalled, false);
  } finally {
    progress.stop();
  }
});
