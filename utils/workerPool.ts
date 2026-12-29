import { getHashBackendInfo, HasherOptions, hashFileDirect } from "./hasher.ts";
import { verifyZipArchiveIntegrity } from "./zipReader.ts";
import type { WorkerRequest, WorkerResponse } from "./hashWorker.ts";
import { Checksums } from "../types/bundle.ts";

interface PendingTask {
  req: WorkerRequest;
  fallback: () => Promise<unknown>;
  resolve: (val: unknown) => void;
  reject: (err: unknown) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  completedCount: number;
  current?: PendingTask;
}

// Files smaller than this hash faster on the main thread than worker IPC + USB contention
const MIN_OFFLOAD_FILE_BYTES_WASM = 512 * 1024;
const MIN_OFFLOAD_FILE_BYTES_FFI = 2 * 1024 * 1024;

/**
 * Multi-core Deno Web Worker pool for CPU-bound file hashing (SHA-1/MD5) and
 * deep ZIP/EPUB/CBZ integrity verification (Deflate + CRC-32).
 * Lazily spawns workers up to `min(desiredConcurrency, hardwareConcurrency)`,
 * transparently falls back to main-thread execution if workers fail to start or are unavailable,
 * and cleanly terminates all workers on `close()`.
 */
export class CryptoWorkerPool {
  readonly maxWorkers: number;
  private readonly minOffloadBytes: number;
  private slots: WorkerSlot[] = [];
  private queue: PendingTask[] = [];
  private queueHead = 0;
  private totalCompletedCount = 0;
  private nextId = 1;
  private closed = false;
  private workersDisabled = false;

  constructor(
    desiredConcurrency = 4,
    options?: { minOffloadBytes?: number },
  ) {
    const hw = typeof navigator !== "undefined" && navigator.hardwareConcurrency
      ? navigator.hardwareConcurrency
      : 4;
    this.maxWorkers = Math.max(1, Math.min(desiredConcurrency, hw));
    const defaultThreshold = getHashBackendInfo().sha1OneShot === "openssl-ffi"
      ? MIN_OFFLOAD_FILE_BYTES_FFI
      : MIN_OFFLOAD_FILE_BYTES_WASM;
    this.minOffloadBytes = options?.minOffloadBytes ?? defaultThreshold;
  }

  private drainQueueToMainThread(): void {
    const remaining = this.queue.slice(this.queueHead);
    this.queue = [];
    this.queueHead = 0;
    for (const task of remaining) {
      task.fallback().then(task.resolve, task.reject);
    }
  }

  private disableWorkersAndDrain(): void {
    this.workersDisabled = true;
    const activeSlots = this.slots.splice(0, this.slots.length);
    for (const sibling of activeSlots) {
      const siblingTask = sibling.current;
      sibling.current = undefined;
      sibling.busy = false;
      try {
        sibling.worker.terminate();
      } catch {
        // ignore
      }
      if (siblingTask) {
        siblingTask.fallback().then(siblingTask.resolve, siblingTask.reject);
      }
    }
    this.drainQueueToMainThread();
  }

  private trySpawnSlot(): WorkerSlot | undefined {
    if (this.workersDisabled || this.closed) return undefined;
    try {
      const worker = new Worker(
        new URL("./hashWorker.ts", import.meta.url).href,
        { type: "module" },
      );
      const slot: WorkerSlot = { worker, busy: false, completedCount: 0 };

      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const task = slot.current;
        slot.current = undefined;
        slot.busy = false;
        slot.completedCount++;
        this.totalCompletedCount++;
        if (task) {
          if (event.data.ok) {
            task.resolve(event.data.result);
          } else {
            task.reject(new Error(event.data.error));
          }
        }
        this.pump();
      };

      worker.onmessageerror = () => {
        const task = slot.current;
        slot.current = undefined;
        slot.busy = false;
        if (task) {
          task.fallback().then(task.resolve, task.reject);
        }
        this.pump();
      };

      worker.onerror = (event: ErrorEvent) => {
        event.preventDefault();
        const task = slot.current;
        slot.current = undefined;
        slot.busy = false;
        this.slots = this.slots.filter((s) => s !== slot);
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        // Only permanently disable workers if the entire pool has never completed a task
        // (e.g. module load / permission error), and terminate sibling slots cleanly.
        if (this.totalCompletedCount === 0) {
          if (task) {
            task.fallback().then(task.resolve, task.reject);
          }
          this.disableWorkersAndDrain();
          return;
        }
        if (task) {
          task.reject(new Error(event.message || "Worker error"));
        }
        this.pump();
      };

      this.slots.push(slot);
      return slot;
    } catch {
      this.disableWorkersAndDrain();
      return undefined;
    }
  }

  private shiftQueue(): PendingTask | undefined {
    if (this.queueHead >= this.queue.length) return undefined;
    const task = this.queue[this.queueHead++];
    if (this.queueHead >= 64 && this.queueHead * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueHead = 0;
    } else if (this.queueHead === this.queue.length) {
      this.queue = [];
      this.queueHead = 0;
    }
    return task;
  }

  private pump(): void {
    if (this.closed) return;
    if (this.workersDisabled) {
      this.drainQueueToMainThread();
      return;
    }
    while (this.queueHead < this.queue.length) {
      let idle = this.slots.find((s) => !s.busy);
      if (!idle && this.slots.length < this.maxWorkers) {
        idle = this.trySpawnSlot();
      }
      if (!idle) {
        if (this.workersDisabled) {
          this.drainQueueToMainThread();
        }
        return;
      }
      const task = this.shiftQueue()!;
      idle.busy = true;
      idle.current = task;
      try {
        idle.worker.postMessage(task.req);
      } catch {
        idle.busy = false;
        idle.current = undefined;
        task.fallback().then(task.resolve, task.reject);
      }
    }
  }

  private enqueue<T>(
    buildReq: (id: number) => WorkerRequest,
    fallback: () => Promise<T>,
  ): Promise<T> {
    if (this.closed || this.workersDisabled) {
      return fallback();
    }
    if (this.slots.length === 0 && !this.trySpawnSlot()) {
      return fallback();
    }
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      this.queue.push({
        req: buildReq(id),
        fallback,
        resolve: resolve as (val: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  /**
   * Hashes a local file on a worker thread (or directly on main thread for tiny files).
   */
  hashFile(
    filePath: string,
    knownSize?: number,
    options: HasherOptions = { sha1: true, md5: true },
  ): Promise<Checksums> {
    if (knownSize !== undefined && knownSize < this.minOffloadBytes) {
      return hashFileDirect(filePath, knownSize, options);
    }
    return this.enqueue<Checksums>(
      (id) => ({ id, kind: "hashFile", filePath, size: knownSize, options }),
      () => hashFileDirect(filePath, knownSize, options),
    );
  }

  /**
   * Runs pure-Deno ZIP/EPUB/CBZ Deflate + CRC-32 integrity verification on a worker thread.
   */
  verifyZip(
    zipPath: string,
    limits?: {
      maxTotalBytes?: number;
      maxEntryBytes?: number;
      requiredEntry?: string;
    },
    knownSize?: number,
  ): Promise<{ valid: boolean; reason?: string; unsupported?: boolean }> {
    if (knownSize !== undefined && knownSize < this.minOffloadBytes) {
      return verifyZipArchiveIntegrity(zipPath, limits);
    }
    return this.enqueue(
      (id) => ({ id, kind: "verifyZip", zipPath, limits }),
      () => verifyZipArchiveIntegrity(zipPath, limits),
    );
  }

  /**
   * Immediately terminates all spawned workers and rejects any pending tasks.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const err = new Error("CryptoWorkerPool closed");
    for (let i = this.queueHead; i < this.queue.length; i++) {
      this.queue[i].reject(err);
    }
    this.queue = [];
    this.queueHead = 0;
    for (const slot of this.slots) {
      if (slot.current) {
        slot.current.reject(err);
        slot.current = undefined;
      }
      try {
        slot.worker.terminate();
      } catch {
        // ignore
      }
    }
    this.slots = [];
  }
}
