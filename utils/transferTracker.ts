import { formatBytes } from "./formatNumbers.ts";

export interface DownloadTransferCallbacks {
  onBytesTransferred?: (bytes: number) => void;
  onResumeOffset?: (bytes: number) => void;
  onTotalSizeResolved?: (totalBytes: number) => void;
  onCompleted?: (finalBytes: number) => void;
}

interface TransferSlot {
  estimated: number;
  resolved?: number;
  current: number;
  done: boolean;
  failed: boolean;
}

const SPEED_WINDOW_MS = 5_000;

function slotExpected(slot: TransferSlot): number {
  return slot.resolved ?? slot.estimated;
}

function slotEffectiveCurrent(slot: TransferSlot): number {
  const target = slotExpected(slot);
  return slot.done ? target : Math.min(slot.current, target || slot.current);
}

/**
 * Tracks accurate live transfer statistics across concurrent downloads in O(1):
 * - 5-second rolling window live speed (decays to 0 B/s when idle/stalled;
 *   never diluted by pre-download local file hashing or idle waits)
 * - Incremental O(1) expected & completed byte totals reconciling stale/missing
 *   Humble API `file_size` with CDN `Content-Length`/`Content-Range`, crediting
 *   resumed `.part` bytes, and resetting attempt bytes on retry.
 */
export class LiveTransferTracker {
  private slots = new Map<number, TransferSlot>();
  private nextSlotId = 1;
  private activeCount = 0;
  private doneCount = 0;
  private failedCount = 0;
  private totalExpectedBytes = 0;
  private totalCurrentBytes = 0;
  private totalNetworkBytes = 0;
  private firstTransferMs?: number;
  private lastTransferMs?: number;
  private samples: Array<{ t: number; bytes: number }> = [];
  private sampleHead = 0;
  private windowBytes = 0;

  constructor(private readonly onChange?: () => void) {}

  private mutateSlot(id: number, fn: (slot: TransferSlot) => void): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    const prevExp = slotExpected(slot);
    const prevCur = slotEffectiveCurrent(slot);
    fn(slot);
    this.totalExpectedBytes += slotExpected(slot) - prevExp;
    this.totalCurrentBytes += slotEffectiveCurrent(slot) - prevCur;
  }

  register(estimatedBytes: number): number {
    const id = this.nextSlotId++;
    const est = Math.max(0, estimatedBytes);
    this.slots.set(id, {
      estimated: est,
      current: 0,
      done: false,
      failed: false,
    });
    this.totalExpectedBytes += est;
    this.onChange?.();
    return id;
  }

  onAttemptStart(id: number): void {
    this.mutateSlot(id, (slot) => {
      if (!slot.done) slot.current = 0;
    });
    this.activeCount++;
    this.onChange?.();
  }

  onAttemptEnd(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.onChange?.();
  }

  onResolvedTotalSize(id: number, actualTotalBytes: number): void {
    if (actualTotalBytes <= 0) return;
    this.mutateSlot(id, (slot) => {
      slot.resolved = actualTotalBytes;
    });
    this.onChange?.();
  }

  onResumeOffset(id: number, existingPartBytes: number): void {
    if (existingPartBytes <= 0) return;
    this.mutateSlot(id, (slot) => {
      slot.current = Math.max(slot.current, existingPartBytes);
    });
    this.onChange?.();
  }

  onNetworkBytes(
    id: number,
    deltaBytes: number,
    now = performance.now(),
  ): void {
    if (deltaBytes <= 0) return;
    this.mutateSlot(id, (slot) => {
      slot.current += deltaBytes;
    });
    this.totalNetworkBytes += deltaBytes;
    if (this.firstTransferMs === undefined) {
      this.firstTransferMs = now;
    }
    this.lastTransferMs = now;
    this.samples.push({ t: now, bytes: deltaBytes });
    this.windowBytes += deltaBytes;
    this.pruneSamples(now);
  }

  onCompleted(id: number, finalBytes: number): void {
    const slot = this.slots.get(id);
    if (!slot || slot.done) return;
    this.mutateSlot(id, (s) => {
      s.done = true;
      s.resolved = Math.max(0, finalBytes);
      s.current = Math.max(0, finalBytes);
    });
    this.doneCount++;
    this.onChange?.();
  }

  onFailed(id: number): void {
    const slot = this.slots.get(id);
    if (!slot || slot.done || slot.failed) return;
    this.mutateSlot(id, (s) => {
      s.failed = true;
      s.current = 0;
    });
    this.failedCount++;
    this.onChange?.();
  }

  private pruneSamples(now: number): void {
    const cutoff = now - SPEED_WINDOW_MS;
    while (
      this.sampleHead < this.samples.length &&
      this.samples[this.sampleHead].t < cutoff
    ) {
      this.windowBytes -= this.samples[this.sampleHead].bytes;
      this.sampleHead++;
    }
    if (this.sampleHead > 64 && this.sampleHead * 2 >= this.samples.length) {
      this.samples = this.samples.slice(this.sampleHead);
      this.sampleHead = 0;
    }
    if (this.windowBytes < 0) this.windowBytes = 0;
  }

  getTotals(now = performance.now()): {
    active: number;
    currentBytes: number;
    expectedBytes: number;
    registered: number;
    bytesPerSec: number;
  } {
    this.pruneSamples(now);
    let bytesPerSec = 0;
    if (
      this.activeCount > 0 &&
      this.windowBytes > 0 &&
      this.firstTransferMs !== undefined
    ) {
      const windowStart = Math.max(
        this.firstTransferMs,
        now - SPEED_WINDOW_MS,
      );
      const spanSec = Math.max((now - windowStart) / 1000, 0.25);
      bytesPerSec = this.windowBytes / spanSec;
    }
    return {
      active: this.activeCount,
      currentBytes: Math.max(0, this.totalCurrentBytes),
      expectedBytes: Math.max(0, this.totalExpectedBytes),
      registered: this.slots.size,
      bytesPerSec,
    };
  }

  formatSummary(
    externalFailedCount?: number,
    now = performance.now(),
  ): string | undefined {
    const { active, currentBytes, expectedBytes, registered } = this
      .getTotals();
    if (registered === 0 && active === 0) return undefined;

    this.pruneSamples(now);
    const failed = externalFailedCount ?? this.failedCount;
    const allFinished = active === 0 &&
      registered > 0 &&
      this.doneCount + this.failedCount >= registered;

    let speedStr: string;
    if (active > 0) {
      if (this.windowBytes > 0 && this.firstTransferMs !== undefined) {
        const windowStart = Math.max(
          this.firstTransferMs,
          now - SPEED_WINDOW_MS,
        );
        const spanSec = Math.max((now - windowStart) / 1000, 0.25);
        speedStr = `${formatBytes(this.windowBytes / spanSec)}/s`;
      } else {
        speedStr = "0 B/s";
      }
    } else if (
      allFinished &&
      this.totalNetworkBytes > 0 &&
      this.firstTransferMs !== undefined &&
      this.lastTransferMs !== undefined
    ) {
      const spanSec = Math.max(
        (this.lastTransferMs - this.firstTransferMs) / 1000,
        0.1,
      );
      speedStr = `avg ${formatBytes(this.totalNetworkBytes / spanSec)}/s`;
    } else {
      speedStr = "0 B/s";
    }

    const displayExpected = Math.max(expectedBytes, currentBytes);
    const queuedStr = displayExpected > 0
      ? `/${formatBytes(displayExpected)}`
      : "";
    return `${active} active | ${speedStr} | ${
      formatBytes(currentBytes)
    }${queuedStr} | ${failed} failed`;
  }
}
