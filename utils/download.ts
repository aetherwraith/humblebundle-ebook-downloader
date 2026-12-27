import { newQueue } from "@henrygd/queue";
import { retry, RetryError } from "@std/async";
import { cyan } from "@std/fmt/colors";
import { resolve } from "@std/path/resolve";
import { MultiBarWrapper, progressDebug } from "./progressWrapper.ts";
import { createStreamHasher, hashFileDirect } from "./hasher.ts";
import type { CryptoWorkerPool } from "./workerPool.ts";
import {
  cleanupActiveStagingDirsSync,
  extractArchiveDetailed,
  getExtractedDirPath,
  isExtractableArchive,
} from "./archives.ts";
import {
  addChecksumToHashIndex,
  buildChecksumHashIndex,
  checkSignatureMatch,
  checksum,
  getChecksumCacheKey,
  getChecksumEntry,
  getExpectedApiHashFingerprint,
  getRequiredHashOptions,
  hasExpectedHash,
  HashOptions,
  isHashVerified,
  tryHardlinkExistingFile,
  tryRelocateExistingFile,
  validateFileStructure,
  verifyHashWithLazyMd5Fallback,
} from "./checksums.ts";
import {
  cacheFileName,
  createRetryOptions,
  retryOptions,
} from "./constants.ts";
import { getAvailableDiskSpaceBytes } from "./fileUtils.ts";
import { applyPostDownloadSidecars, runShellHook } from "./hooks.ts";
export { applyPostDownloadSidecars, runShellHook };
import { formatBytes } from "./formatNumbers.ts";
import {
  ensureDirCached,
  isChecksumCacheDirty,
  normalizeFsKey,
  renameWithWindowsRetry,
  writeJsonFile,
} from "./fsStore.ts";
import { parseSize } from "./generic.ts";
import {
  globalBandwidthLimiter,
  globalRateLimitCoordinator,
  StreamProgress,
} from "./streamProgress.ts";

import { DownloadInfo, Options, Queues, Totals } from "../types/general.ts";
import { Checksums } from "../types/bundle.ts";
import { getTroveURL, parseRetryAfterMs, refreshDownloadUrl } from "./web.ts";

// Track in-flight temporary .part files so clean() protects them and shutdown cleans non-resumable temps
const activePartFiles = new Set<string>();
const ephemeralTempPartFiles = new Set<string>();

/**
 * Returns the read-only set of currently active `.part` file paths.
 */
export function getActivePartFiles(): ReadonlySet<string> {
  return activePartFiles;
}

function recordFailedDownload(
  totals: Totals | undefined,
  download: DownloadInfo,
  error: string,
): void {
  if (!totals) return;
  totals.failedDownloads = totals.failedDownloads ?? [];
  totals.failedDownloads.push({
    fileName: download.fileName,
    bundle: download.bundle,
    error,
    gameKey: download.gameKey,
    machineName: download.machineName,
    filePath: download.filePath,
    lastFailedAt: new Date().toISOString(),
  });
}

const extractionQueue = newQueue(2);
const activeExtractionPromises = new Set<Promise<void>>();
const activeChecksumFlushPromises = new Set<Promise<void>>();

export async function waitForExtractions(): Promise<void> {
  await extractionQueue.done();
  if (activeExtractionPromises.size > 0) {
    await Promise.allSettled([...activeExtractionPromises]);
  }
}

export function clearExtractionQueue(): void {
  try {
    extractionQueue.clear();
  } catch {
    // Ignore errors clearing extraction queue
  }
}

export async function waitForChecksumFlushes(): Promise<void> {
  if (activeChecksumFlushPromises.size > 0) {
    await Promise.allSettled([...activeChecksumFlushPromises]);
  }
}

async function extractAndMaybeClean(
  filePath: string,
  overwrite: boolean,
  progress: MultiBarWrapper,
  options?: Options,
  totals?: Totals,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const result = await extractArchiveDetailed(
    filePath,
    overwrite,
    progress,
    signal,
  ).catch(() => "failed" as const);
  if (result === "extracted") {
    if (totals) {
      totals.extractedArchives = (totals.extractedArchives ?? 0) + 1;
    }
  }
  if (
    (result === "extracted" || result === "already_exists") &&
    options?.extractClean
  ) {
    await Deno.remove(filePath).catch(() => {});
  }
}

/**
 * Removes any currently active non-resumable `.part` temp files and in-flight
 * extraction staging directories synchronously on shutdown, preserving resumable
 * `<filePath>.part` files so subsequent runs can resume via HTTP Range.
 */
export function cleanupActivePartFilesSync(): void {
  for (const partPath of ephemeralTempPartFiles) {
    try {
      Deno.removeSync(partPath);
    } catch {
      // Ignore if already removed or renamed
    }
    try {
      Deno.removeSync(`${partPath}.meta`);
    } catch {
      // Ignore
    }
  }
  ephemeralTempPartFiles.clear();
  activePartFiles.clear();
  cleanupActiveStagingDirsSync();
}

function isVaultDownload(download: DownloadInfo): boolean {
  return Boolean(download.subProductId);
}

async function writeAllToFsFile(
  file: Deno.FsFile,
  chunk: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    offset += await file.write(chunk.subarray(offset));
  }
}

const DOWNLOAD_WRITE_BUFFER_SIZE = 256 * 1024; // 256 KiB double-buffered writes

/**
 * Single-pass streaming writer + hasher: coalesces small network chunks into 256 KiB
 * double-buffered disk writes and overlaps asynchronous OS writes with synchronous
 * hardware SHA-1 / native MD5 hashing.
 */
async function writeAndHashSinglePass(
  downloadStream: ReadableStream<Uint8Array>,
  saveFile: Deno.FsFile,
  hashOptions: HashOptions,
  onAbort?: () => void,
): Promise<Checksums> {
  const hasher = createStreamHasher(hashOptions);
  const reader = downloadStream.getReader();
  let activeBuf = new Uint8Array(DOWNLOAD_WRITE_BUFFER_SIZE);
  let flushBuf = new Uint8Array(DOWNLOAD_WRITE_BUFFER_SIZE);
  let offset = 0;
  let pendingWrite: Promise<void> | undefined;

  const swapAndFlush = async () => {
    if (offset === 0) return;
    if (pendingWrite) {
      await pendingWrite;
      pendingWrite = undefined;
    }
    const toWrite = activeBuf;
    const len = offset;
    activeBuf = flushBuf;
    flushBuf = toWrite;
    offset = 0;
    pendingWrite = writeAllToFsFile(saveFile, toWrite.subarray(0, len));
    // Attach immediate catch handler to prevent unhandled rejection if reader throws before next await
    pendingWrite.catch(() => {});
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (value.byteLength >= DOWNLOAD_WRITE_BUFFER_SIZE) {
        // Large chunk: flush buffered data first, kick off async write, hash concurrently
        if (offset > 0) await swapAndFlush();
        if (pendingWrite) {
          await pendingWrite;
          pendingWrite = undefined;
        }
        pendingWrite = writeAllToFsFile(saveFile, value);
        pendingWrite.catch(() => {});
        hasher.update(value);
        await pendingWrite;
        pendingWrite = undefined;
      } else {
        if (offset + value.byteLength > DOWNLOAD_WRITE_BUFFER_SIZE) {
          await swapAndFlush();
        }
        activeBuf.set(value, offset);
        offset += value.byteLength;
        // Hash immediately while any previous 256 KiB buffer is flushing asynchronously to disk
        hasher.update(value);
      }
    }

    if (offset > 0) {
      await swapAndFlush();
    }
    if (pendingWrite) {
      await pendingWrite;
      pendingWrite = undefined;
    }
    return await hasher.digest();
  } catch (err) {
    onAbort?.();
    hasher.dispose();
    if (pendingWrite) {
      await pendingWrite.catch(() => {});
    }
    await reader.cancel(err).catch(() => {});
    throw err;
  } finally {
    hasher.dispose();
    reader.releaseLock();
  }
}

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

/**
 * Tracks accurate live transfer statistics across concurrent downloads:
 * - 5-second rolling window live speed (decays to 0 B/s when idle/stalled;
 *   never diluted by pre-download local file hashing or idle waits)
 * - Per-download byte accounting that reconciles stale/missing Humble API `file_size`
 *   with actual CDN `Content-Length` / `Content-Range`, credits resumed `.part` bytes,
 *   and resets attempt bytes on retries so progress never double-counts or mismatches.
 */
export class LiveTransferTracker {
  private slots = new Map<number, TransferSlot>();
  private nextSlotId = 1;
  private activeCount = 0;
  private doneCount = 0;
  private failedCount = 0;
  private totalNetworkBytes = 0;
  private firstTransferMs?: number;
  private lastTransferMs?: number;
  private samples: Array<{ t: number; bytes: number }> = [];
  private sampleHead = 0;
  private windowBytes = 0;

  constructor(private readonly onChange?: () => void) {}

  register(estimatedBytes: number): number {
    const id = this.nextSlotId++;
    this.slots.set(id, {
      estimated: Math.max(0, estimatedBytes),
      current: 0,
      done: false,
      failed: false,
    });
    this.onChange?.();
    return id;
  }

  onAttemptStart(id: number): void {
    const slot = this.slots.get(id);
    if (slot && !slot.done) {
      slot.current = 0;
    }
    this.activeCount++;
    this.onChange?.();
  }

  onAttemptEnd(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.onChange?.();
  }

  onResolvedTotalSize(id: number, actualTotalBytes: number): void {
    if (actualTotalBytes <= 0) return;
    const slot = this.slots.get(id);
    if (slot) {
      slot.resolved = actualTotalBytes;
      this.onChange?.();
    }
  }

  onResumeOffset(id: number, existingPartBytes: number): void {
    if (existingPartBytes <= 0) return;
    const slot = this.slots.get(id);
    if (slot) {
      slot.current = Math.max(slot.current, existingPartBytes);
      this.onChange?.();
    }
  }

  onNetworkBytes(
    id: number,
    deltaBytes: number,
    now = performance.now(),
  ): void {
    if (deltaBytes <= 0) return;
    const slot = this.slots.get(id);
    if (slot) {
      slot.current += deltaBytes;
    }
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
    if (slot && !slot.done) {
      slot.done = true;
      slot.resolved = Math.max(0, finalBytes);
      slot.current = Math.max(0, finalBytes);
      this.doneCount++;
      this.onChange?.();
    }
  }

  onFailed(id: number): void {
    const slot = this.slots.get(id);
    if (slot && !slot.done && !slot.failed) {
      slot.failed = true;
      slot.current = 0;
      this.failedCount++;
      this.onChange?.();
    }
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

  getTotals(): {
    active: number;
    currentBytes: number;
    expectedBytes: number;
    registered: number;
  } {
    let currentBytes = 0;
    let expectedBytes = 0;
    for (const slot of this.slots.values()) {
      const target = slot.resolved ?? slot.estimated;
      expectedBytes += target;
      currentBytes += slot.done
        ? target
        : Math.min(slot.current, target || slot.current);
    }
    return {
      active: this.activeCount,
      currentBytes,
      expectedBytes,
      registered: this.slots.size,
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

/**
 * Downloads a single file from Humble Bundle to a temporary `.part` file,
 * tracks stream progress, calculates and verifies checksums on the fly,
 * and atomically renames the file to its final path on completion.
 * If authentication on the URL has expired (401/403), attempts to refresh the URL.
 */
export async function doDownload(
  download: DownloadInfo,
  progress: MultiBarWrapper,
  checksums: Record<string, Checksums>,
  signal?: AbortSignal,
  options?: Options,
  totals?: Totals,
  onBytesTransferred?: ((bytes: number) => void) | DownloadTransferCallbacks,
): Promise<void> {
  const transferCallbacks: DownloadTransferCallbacks =
    typeof onBytesTransferred === "function"
      ? { onBytesTransferred }
      : (onBytesTransferred ?? {});
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  // Sign Vault or migrated Bundle URLs lazily right before downloading.
  // Legacy unmigrated bundles already hold a full https:// URL and have neither
  // `subProductId` nor `entitlementId`, so they must NOT be routed to `getTroveURL`.
  if (options) {
    if (isVaultDownload(download) && download.webFilename) {
      download.url = await getTroveURL(
        download.machineName,
        download.webFilename,
        options,
        download.subProductId,
        false,
        signal,
      );
    } else if (
      download.entitlementId ||
      (download.webFilename && !/^https?:\/\//i.test(download.webFilename))
    ) {
      download.url = await refreshDownloadUrl(download, options, false, signal);
    }
  }
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }

  const filePath = resolve(download.filePath);
  const resumePartPath = `${filePath}.part`;
  await ensureDirCached(download.downloadPath);

  // Claim the resumable .part path before inspecting/requesting HTTP Range so
  // concurrent workers never send Range against a file owned by another worker.
  const canResumePart = !activePartFiles.has(resumePartPath);
  const partPath = canResumePart
    ? resumePartPath
    : `${filePath}.${crypto.randomUUID()}.part`;
  activePartFiles.add(partPath);
  if (!canResumePart) {
    ephemeralTempPartFiles.add(partPath);
  }

  let saveFile: Deno.FsFile | undefined;
  let existingPartSize = 0;
  const partMetaPath = `${partPath}.meta`;
  let resumeValidator: string | undefined;

  const removePartAndMeta = async () => {
    await Deno.remove(partPath).catch(() => {});
    await Deno.remove(partMetaPath).catch(() => {});
  };

  try {
    if (canResumePart) {
      try {
        const partStat = await Deno.stat(partPath);
        if (partStat.isFile && partStat.size > 0) {
          existingPartSize = partStat.size;
          try {
            const rawMeta = JSON.parse(
              await Deno.readTextFile(partMetaPath),
            ) as { etag?: string; lastModified?: string };
            resumeValidator = rawMeta.etag || rawMeta.lastModified || undefined;
          } catch {
            // Legacy .part without .meta sidecar
          }
        }
      } catch {
        // No existing .part file
      }
    }

    const stallController = new AbortController();
    const effectiveSignal = signal
      ? AbortSignal.any([signal, stallController.signal])
      : stallController.signal;
    const stallTimeoutMs = (options?.stallTimeout ?? 60) * 1000;

    const fetchWithRange = async (
      url: URL,
      offset: number,
    ): Promise<Response> => {
      await globalRateLimitCoordinator.waitIfPaused(effectiveSignal);
      const headers = new Headers();
      if (offset > 0) {
        headers.set("Range", `bytes=${offset}-`);
        headers.set("Accept-Encoding", "identity");
        if (resumeValidator) {
          headers.set("If-Range", resumeValidator);
        }
      }
      let headerTimer: ReturnType<typeof setTimeout> | undefined;
      const headerController = stallTimeoutMs > 0
        ? new AbortController()
        : undefined;
      if (headerController) {
        headerTimer = setTimeout(() => {
          headerController.abort(
            new Error(
              `Timed out waiting for response headers (${
                options?.stallTimeout ?? 60
              }s): ${download.fileName}`,
            ),
          );
        }, stallTimeoutMs);
        try {
          Deno.unrefTimer(headerTimer as unknown as number);
        } catch {
          // Ignore if unrefTimer unavailable
        }
      }
      const reqSignal = headerController
        ? AbortSignal.any([effectiveSignal, headerController.signal])
        : effectiveSignal;
      try {
        return await fetch(url, { signal: reqSignal, headers });
      } finally {
        if (headerTimer !== undefined) {
          clearTimeout(headerTimer);
        }
      }
    };

    let alreadyCompletePart = false;
    const handle416 = async (
      resp: Response,
      url: URL,
    ): Promise<Response> => {
      if (resp.status === 416 && existingPartSize > 0) {
        const cr = resp.headers.get("content-range");
        const totalMatch = cr?.match(/\/(\d+)$/);
        // Only trust server's authoritative Content-Range total (never stale API file_size)
        const remoteTotal = totalMatch ? Number(totalMatch[1]) : undefined;
        await resp.body?.cancel().catch(() => {});
        if (
          remoteTotal && remoteTotal > 0 && existingPartSize === remoteTotal
        ) {
          alreadyCompletePart = true;
          return resp;
        }
        await removePartAndMeta();
        existingPartSize = 0;
        resumeValidator = undefined;
        return await fetchWithRange(url, 0);
      }
      return resp;
    };

    const handleRateLimitOrRefresh = async (
      resp: Response,
      offset: number,
      allowRefresh = true,
      rateLimitAttempt = 0,
    ): Promise<Response> => {
      if (resp.status === 429 || resp.status === 503) {
        const waitMs = parseRetryAfterMs(resp.headers.get("retry-after")) ??
          2000;
        await resp.body?.cancel().catch(() => {});
        globalRateLimitCoordinator.notifyRateLimited(waitMs);
        await globalRateLimitCoordinator.waitIfPaused(effectiveSignal);
        // Retry inline up to 3 times after coordinated pause instead of double-backing-off
        // and consuming finite retry attempts
        if (rateLimitAttempt < 3) {
          const retried = await handle416(
            await fetchWithRange(download.url, offset),
            download.url,
          );
          if (alreadyCompletePart) return retried;
          return await handleRateLimitOrRefresh(
            retried,
            offset,
            allowRefresh,
            rateLimitAttempt + 1,
          );
        }
        throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
      }
      if (!resp.ok) {
        if (
          allowRefresh &&
          (resp.status === 403 || resp.status === 401 || resp.status === 404) &&
          options
        ) {
          await resp.body?.cancel().catch(() => {});
          progressDebug(
            progress,
            `URL expired for ${download.fileName}, refreshing...`,
          );
          if (signal?.aborted) {
            throw signal.reason ?? new DOMException("Aborted", "AbortError");
          }
          download.url = isVaultDownload(download) && download.webFilename
            ? await getTroveURL(
              download.machineName,
              download.webFilename,
              options,
              download.subProductId,
              true,
              signal,
            )
            : await refreshDownloadUrl(download, options, true, signal);
          const refreshed = await handle416(
            await fetchWithRange(download.url, offset),
            download.url,
          );
          if (alreadyCompletePart) {
            return refreshed;
          }
          return await handleRateLimitOrRefresh(
            refreshed,
            offset,
            false,
            rateLimitAttempt,
          );
        }
        await resp.body?.cancel().catch(() => {});
        throw new Error(
          allowRefresh
            ? `HTTP ${resp.status}: ${resp.statusText}`
            : `Failed to download after refresh: HTTP ${resp.status} ${resp.statusText}`,
        );
      }
      return resp;
    };

    let req = await handle416(
      await fetchWithRange(download.url, existingPartSize),
      download.url,
    );
    if (!alreadyCompletePart) {
      req = await handleRateLimitOrRefresh(req, existingPartSize);
    }

    const contentEncodingRaw = !alreadyCompletePart
      ? req.headers.get("content-encoding")?.trim().toLowerCase()
      : undefined;
    const hasNonIdentityEncoding = Boolean(
      contentEncodingRaw && contentEncodingRaw !== "identity",
    );

    let isPartial = !alreadyCompletePart && req.status === 206 &&
      existingPartSize > 0;
    let rangeChunkLength = 0;
    let rangeTotalSize = 0;
    if (isPartial) {
      const cr = req.headers.get("content-range");
      const rangeMatch = cr?.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
      const startMismatch = Boolean(
        rangeMatch && Number(rangeMatch[1]) !== existingPartSize,
      );
      const endMismatch = Boolean(
        rangeMatch &&
          rangeMatch[3] !== "*" &&
          Number(rangeMatch[2]) !== Number(rangeMatch[3]) - 1,
      );
      const invalidTotal = Boolean(
        rangeMatch &&
          rangeMatch[3] !== "*" &&
          existingPartSize >= Number(rangeMatch[3]),
      );
      if (
        !cr ||
        !rangeMatch ||
        startMismatch ||
        endMismatch ||
        invalidTotal ||
        hasNonIdentityEncoding
      ) {
        await req.body?.cancel().catch(() => {});
        await removePartAndMeta();
        existingPartSize = 0;
        resumeValidator = undefined;
        isPartial = false;
        req = await handleRateLimitOrRefresh(
          await fetchWithRange(download.url, 0),
          0,
        );
      } else {
        rangeChunkLength = Number(rangeMatch[2]) - Number(rangeMatch[1]) + 1;
        if (rangeMatch[3] !== "*") {
          rangeTotalSize = Number(rangeMatch[3]);
        }
      }
    }
    const headerContentLength = alreadyCompletePart
      ? 0
      : Number(req.headers.get("content-length")) || 0;
    const contentLength = headerContentLength > 0
      ? headerContentLength
      : rangeChunkLength;
    const expectedTotalSize = alreadyCompletePart
      ? existingPartSize
      : isPartial
      ? (rangeTotalSize > 0
        ? rangeTotalSize
        : (contentLength > 0 ? existingPartSize + contentLength : 0))
      : contentLength;

    if (expectedTotalSize > 0) {
      transferCallbacks.onTotalSizeResolved?.(expectedTotalSize);
    }
    if ((isPartial || alreadyCompletePart) && existingPartSize > 0) {
      transferCallbacks.onResumeOffset?.(existingPartSize);
    }

    // Persist ETag / Last-Modified validator alongside resumable `.part` for safe `If-Range` resume
    if (!alreadyCompletePart && canResumePart && !isPartial) {
      const etag = req.headers.get("etag")?.trim();
      const lastModified = req.headers.get("last-modified")?.trim();
      if (etag || lastModified) {
        await Deno.writeTextFile(
          partMetaPath,
          JSON.stringify({
            ...(etag ? { etag } : {}),
            ...(lastModified ? { lastModified } : {}),
            ...(expectedTotalSize > 0 ? { totalSize: expectedTotalSize } : {}),
          }),
        ).catch(() => {});
      } else {
        await Deno.remove(partMetaPath).catch(() => {});
      }
    }

    // Only compute the hash algorithm(s) actually needed by `download` (handling swapped lengths)
    const hashOptions = getRequiredHashOptions(download);

    let hash: Checksums;
    if (alreadyCompletePart) {
      hash = await hashFileDirect(partPath, existingPartSize, hashOptions);
    } else {
      if (!req.body) {
        throw new Error("Response body is empty");
      }

      saveFile = await Deno.open(
        partPath,
        isPartial
          ? { write: true, create: true, append: true }
          : { write: true, create: true, truncate: true },
      );

      const downloadStream = req.body.pipeThrough(
        new StreamProgress(
          contentLength,
          download.filePath,
          progress,
          isPartial ? "Resuming" : "Downloading",
          cyan,
          globalBandwidthLimiter,
          effectiveSignal,
          {
            onBytes: transferCallbacks.onBytesTransferred,
            stallTimeoutMs,
            onStall: () =>
              stallController.abort(
                new Error(
                  `Download stalled for ${
                    options?.stallTimeout ?? 60
                  }s: ${download.fileName}`,
                ),
              ),
          },
        ),
      );

      if (isPartial && partPath === resumePartPath) {
        const reader = downloadStream.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              await writeAllToFsFile(saveFile, value);
            }
          }
        } catch (err) {
          stallController.abort(err);
          await reader.cancel(err).catch(() => {});
          throw err;
        } finally {
          reader.releaseLock();
          try {
            saveFile.close();
          } catch {
            // ignore
          }
          saveFile = undefined;
        }
        hash = await hashFileDirect(partPath, undefined, hashOptions);
      } else {
        try {
          hash = await writeAndHashSinglePass(
            downloadStream,
            saveFile,
            hashOptions,
            () => stallController.abort(),
          );
        } finally {
          try {
            saveFile.close();
          } catch {
            // ignore
          }
          saveFile = undefined;
        }
      }
    }

    const stat = await Deno.stat(partPath);
    const finalContentEncoding = !alreadyCompletePart
      ? req.headers.get("content-encoding")?.trim().toLowerCase()
      : undefined;
    const isCompressedResponse = Boolean(
      finalContentEncoding && finalContentEncoding !== "identity",
    );
    if (
      expectedTotalSize > 0 &&
      !isCompressedResponse &&
      stat.size !== expectedTotalSize
    ) {
      if (stat.size > expectedTotalSize) {
        // Oversized .part is corrupt — discard before throwing so retry restarts at byte 0
        await removePartAndMeta();
      }
      throw new Error(
        `Incomplete download for ${download.fileName}: received ${stat.size} of ${expectedTotalSize} bytes`,
      );
    }

    const cacheKey = getChecksumCacheKey(
      download.filePath,
      download.fileName,
      options?.downloadFolder,
    );
    const existingEntry = getChecksumEntry(
      checksums,
      cacheKey,
      download.fileName,
    );
    const previousErrors = existingEntry?.hashErrors ?? 0;

    hash.verifiedSize = stat.size;
    if (hasExpectedHash(download)) {
      const lazyResult = await verifyHashWithLazyMd5Fallback(
        download,
        partPath,
        stat.size,
        hash,
        progress,
        totals,
      );
      hash = { ...lazyResult.hash, verifiedSize: stat.size };
    }
    if (hasExpectedHash(download) && !isHashVerified(download, hash)) {
      // NEVER accept a mismatched hash from a resumed/pre-existing `.part` file without
      // first retrying a clean byte-0 download (protects against spliced or corrupt `.part`s).
      if (isPartial || alreadyCompletePart) {
        await removePartAndMeta();
        throw new Error(
          `Resumed partial download for ${download.fileName} failed checksum verification; discarded .part to retry cleanly from byte 0`,
        );
      }

      const errorCount = previousErrors + 1;
      hash.hashErrors = errorCount;
      hash.failedApiHash = getExpectedApiHashFingerprint(download);
      hash.acceptedApiMismatch = true;
      if (totals) {
        totals.hashErrors = (totals.hashErrors ?? 0) + 1;
      }
      if (options?.strictChecksums) {
        await removePartAndMeta();
        throw new Error(
          `Strict checksum mismatch for ${download.fileName} (calculated sha1=${
            hash.sha1 ?? "none"
          } md5=${hash.md5 ?? "none"}, expected sha1=${
            download.sha1 ?? "none"
          } md5=${download.md5 ?? "none"})`,
        );
      }
      const matchedPreviousLocal = Boolean(
        existingEntry &&
          ((existingEntry.sha1 && existingEntry.sha1 === hash.sha1) ||
            (existingEntry.md5 && existingEntry.md5 === hash.md5)),
      );
      progressDebug(
        progress,
        matchedPreviousLocal
          ? `Warning: API checksum mismatch #${errorCount} for ${download.fileName} matches previous local hash — Humble Bundle API checksum appears stale/incorrect. Keeping file and skipping future re-downloads.`
          : `Warning: API checksum mismatch #${errorCount} for ${download.fileName} (calculated sha1=${
            hash.sha1 ?? "none"
          } md5=${hash.md5 ?? "none"}, API expected sha1=${
            download.sha1 ?? "none"
          } md5=${download.md5 ?? "none"}). Keeping downloaded file.`,
      );
    }

    await renameWithWindowsRetry(partPath, filePath);
    await Deno.remove(partMetaPath).catch(() => {});
    transferCallbacks.onCompleted?.(stat.size);
    if (totals) {
      totals.downloadedBytes = (totals.downloadedBytes ?? 0) + stat.size;
    }
    if (options?.preserveMtime && !isNaN(download.date.getTime())) {
      try {
        await Deno.utime(filePath, download.date, download.date);
        hash.verifiedMtime = download.date.getTime();
      } catch {
        if (stat.mtime) hash.verifiedMtime = stat.mtime.getTime();
      }
    } else if (stat.mtime) {
      hash.verifiedMtime = stat.mtime.getTime();
    }
    checksums[cacheKey] = hash;
    await applyPostDownloadSidecars(download, true, options, signal);
    if (options?.onDownload && !options?.dryRun) {
      await runShellHook(
        options.onDownload,
        {
          file: filePath,
          dir: download.downloadPath,
          bundle: download.bundle,
          product: download.name,
          format: download.structName,
        },
        progress,
        signal,
      );
    }
    const shouldExtract = download.ruleOverrides?.extract ?? options?.extract;
    if (shouldExtract) {
      const extPromise = Promise.resolve(
        extractionQueue.add(async () => {
          if (signal?.aborted) return;
          await extractAndMaybeClean(
            filePath,
            true,
            progress,
            options,
            totals,
            signal,
          );
        }),
      ).catch(() => {});
      activeExtractionPromises.add(extPromise);
      extPromise.finally(() => activeExtractionPromises.delete(extPromise));
    }
  } catch (err) {
    if (saveFile) {
      try {
        saveFile.close();
      } catch {
        // Already closed
      }
    }
    // Remove non-resumable unique temp files; keep resumePartPath if partial bytes were written so retry can resume
    if (partPath !== resumePartPath) {
      await removePartAndMeta();
    }
    throw err;
  } finally {
    activePartFiles.delete(partPath);
    ephemeralTempPartFiles.delete(partPath);
  }
}

/**
 * Creates a debounced periodic checkpoint flusher for `checksums.json`.
 */
export function createChecksumFlusher(
  options: Options | undefined,
  checksums: Record<string, Checksums>,
  batchSize = 20,
): () => Promise<void> {
  let pendingCacheUpdates = 0;
  let flushInFlight = false;
  return async () => {
    pendingCacheUpdates++;
    if (
      options?.downloadFolder &&
      !options.dryRun &&
      pendingCacheUpdates >= batchSize &&
      !flushInFlight &&
      isChecksumCacheDirty(checksums)
    ) {
      pendingCacheUpdates = 0;
      flushInFlight = true;
      const flushPromise = writeJsonFile(
        options.downloadFolder,
        cacheFileName,
        checksums,
      )
        .catch(() => {})
        .finally(() => {
          flushInFlight = false;
          activeChecksumFlushPromises.delete(flushPromise);
        });
      activeChecksumFlushPromises.add(flushPromise);
      await flushPromise;
    }
  };
}

interface EnqueueDownloadParams {
  download: DownloadInfo;
  progress: MultiBarWrapper;
  checksums: Record<string, Checksums>;
  queues: Queues;
  totals: Totals;
  progressBar: { increment: () => void };
  signal?: AbortSignal;
  options?: Options;
  actionLabel?: string;
  onSuccess?: () => Promise<void> | void;
  onAttemptStart?: () => void;
  onAttemptEnd?: () => void;
  onFailed?: () => void;
  onFinish?: () => void;
  transferCallbacks?: DownloadTransferCallbacks;
}

function enqueueDownloadWithRetry({
  download,
  progress,
  checksums,
  queues,
  totals,
  progressBar,
  signal,
  options,
  actionLabel = "download",
  onSuccess,
  onAttemptStart,
  onAttemptEnd,
  onFailed,
  onFinish,
  transferCallbacks,
}: EnqueueDownloadParams): void {
  const effectiveRetry = createRetryOptions(
    options?.retries ?? retryOptions.maxAttempts,
  );
  queues.downloads.add(async () => {
    if (signal?.aborted) {
      onFinish?.();
      return;
    }

    let abortedDuringRetry = false;
    try {
      await retry(
        async () => {
          if (signal?.aborted) {
            abortedDuringRetry = true;
            return;
          }
          onAttemptStart?.();
          try {
            await doDownload(
              download,
              progress,
              checksums,
              signal,
              options,
              totals,
              transferCallbacks,
            );
          } catch (err) {
            if (signal?.aborted) {
              // Return cleanly instead of throwing into `retry()`'s backoff sleep loop
              abortedDuringRetry = true;
              return;
            }
            progressDebug(
              progress,
              `Error ${actionLabel}ing `,
              download.fileName,
            );
            progressDebug(
              progress,
              err instanceof Error ? err.message : String(err),
            );
            if (err instanceof RetryError) {
              progressDebug(progress, "Retry error :", err.message);
              progressDebug(progress, "Error cause :", err.cause);
            }
            throw err;
          } finally {
            onAttemptEnd?.();
          }
        },
        effectiveRetry,
      );
      if (abortedDuringRetry || signal?.aborted) return;
      totals.doneDownloads++;
      if (onSuccess) await onSuccess();
    } catch (err) {
      if (abortedDuringRetry || signal?.aborted) return;
      const rootErr = err instanceof RetryError && err.cause ? err.cause : err;
      const errorMsg = rootErr instanceof Error
        ? rootErr.message
        : String(rootErr);
      progress.log(
        `Failed to ${actionLabel} ${download.fileName} after ${effectiveRetry.maxAttempts} attempts: ${errorMsg}`,
      );
      recordFailedDownload(totals, download, errorMsg);
      onFailed?.();
    } finally {
      onFinish?.();
      if (!abortedDuringRetry && !signal?.aborted) {
        progressBar.increment();
      }
    }
  })?.catch(() => {});
}

async function isExtractedArchiveVerifiedOnDisk(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  cacheKey: string,
  options?: Options,
): Promise<boolean> {
  const shouldExtract = download.ruleOverrides?.extract ?? options?.extract;
  if (
    !shouldExtract || !options?.extractClean ||
    !isExtractableArchive(download.filePath)
  ) {
    return false;
  }
  const cached = getChecksumEntry(checksums, cacheKey, download.fileName);
  const hashOk = Boolean(
    cached &&
      (hasExpectedHash(download)
        ? (isHashVerified(download, cached) ||
          (cached.acceptedApiMismatch === true && !options?.strictChecksums))
        : Boolean(cached.verifiedSize)),
  );
  if (!hashOk) {
    return false;
  }
  try {
    const dirStat = await Deno.stat(getExtractedDirPath(download.filePath));
    return dirStat.isDirectory;
  } catch {
    return false;
  }
}

function getDownloadDedupHashKeys(download: DownloadInfo): string[] {
  const keys: string[] = [];
  const s1 = download.sha1?.trim().toLowerCase();
  const m5 = download.md5?.trim().toLowerCase();
  if (s1) keys.push(`sha1:${s1}`);
  if (m5) keys.push(`md5:${m5}`);
  return keys;
}

/**
 * Enqueues a list of filtered downloads into parallel processing queues.
 * Verifies local checksums before queuing actual network downloads, and applies retry logic.
 */
export function downloadItems(
  filteredBundles: DownloadInfo[],
  progress: MultiBarWrapper,
  checksums: Record<string, Checksums>,
  queues: Queues,
  totals: Totals,
  signal?: AbortSignal,
  options?: Options,
): void {
  globalBandwidthLimiter.setRate(parseSize(options?.rateLimit) ?? 0);
  const downloadProgress = progress.create(filteredBundles.length, 0, {
    file: "Download Queue",
  });

  const hashIndex = buildChecksumHashIndex(checksums);
  const activeTargetPaths = new Set(
    filteredBundles.map((d) => normalizeFsKey(d.filePath)),
  );
  const dryRunRelocated = new Set<string>();
  const maybeFlushChecksums = createChecksumFlusher(options, checksums);
  const maxDownloads = options?.limit;
  const maxTotalBytes = parseSize(options?.maxBytes);
  const minFreeSpaceBytes = parseSize(options?.minFreeSpace);
  let queuedDownloadsCount = 0;
  let queuedDownloadBytes = 0;
  let loggedFreeSpaceWarning = false;
  let initialFreeSpacePromise: Promise<number | undefined> | undefined;
  const inFlightByHash = new Map<string, Promise<void>>();
  const transferTracker = new LiveTransferTracker(() => progress.render());

  if (!options?.dryRun && typeof progress.setSummaryProvider === "function") {
    progress.setSummaryProvider(() =>
      transferTracker.formatSummary(totals.failedDownloads?.length ?? 0)
    );
  }

  for (const download of filteredBundles) {
    queues.fileCheck.add(async () => {
      if (signal?.aborted) return;

      let reservedKeys: string[] = [];
      let releaseReservation: (() => void) | undefined;
      const releaseHashReservation = () => {
        if (releaseReservation) {
          for (const rk of reservedKeys) {
            inFlightByHash.delete(rk);
          }
          const fn = releaseReservation;
          releaseReservation = undefined;
          reservedKeys = [];
          fn();
        }
      };

      try {
        const cacheKey = getChecksumCacheKey(
          download.filePath,
          download.fileName,
          options?.downloadFolder,
        );
        const prevEntryRef = checksums[cacheKey];
        let match = await checkSignatureMatch(
          download,
          checksums,
          progress,
          totals,
          options?.downloadFolder,
        );
        if (checksums[cacheKey] && checksums[cacheKey] !== prevEntryRef) {
          addChecksumToHashIndex(hashIndex, cacheKey, checksums[cacheKey]);
          await maybeFlushChecksums();
        }
        if (signal?.aborted) return;

        if (!match) {
          match = await isExtractedArchiveVerifiedOnDisk(
            download,
            checksums,
            cacheKey,
            options,
          );
        }

        // Skip relocation during --retry-failed since activeTargetPaths only covers the retry subset
        if (!match && !options?.retryFailed) {
          match = await tryRelocateExistingFile(
            download,
            checksums,
            progress,
            totals,
            options?.downloadFolder,
            options?.dryRun,
            hashIndex,
            activeTargetPaths,
            dryRunRelocated,
          );
        }

        if (!match && options?.linkDuplicates) {
          const dedupKeys = getDownloadDedupHashKeys(download);
          while (dedupKeys.length > 0) {
            const existingWait = dedupKeys
              .map((k) => inFlightByHash.get(k))
              .find(Boolean);
            if (existingWait) {
              if (signal) {
                let onAbort!: () => void;
                await Promise.race([
                  existingWait,
                  new Promise<void>((res) => {
                    onAbort = res;
                    if (signal.aborted) {
                      res();
                    } else {
                      signal.addEventListener("abort", onAbort, { once: true });
                    }
                  }),
                ]);
                signal.removeEventListener("abort", onAbort);
              } else {
                await existingWait;
              }
              if (signal?.aborted) return;
              continue;
            }
            // Synchronously claim all hash keys for this item before yielding to tryHardlinkExistingFile
            if (!options?.dryRun) {
              let resolver!: () => void;
              const waitPromise = new Promise<void>((r) => {
                resolver = r;
              });
              for (const k of dedupKeys) {
                inFlightByHash.set(k, waitPromise);
              }
              reservedKeys = dedupKeys;
              releaseReservation = resolver;
            }
            break;
          }

          match = await tryHardlinkExistingFile(
            download,
            checksums,
            progress,
            totals,
            options?.downloadFolder,
            options?.dryRun,
            hashIndex,
          );
          if (match) {
            releaseHashReservation();
          }
        }

        if (!match) {
          const itemSize = download.file_size ?? 0;

          // Await free-space snapshot BEFORE synchronous budget evaluation so concurrent
          // fileCheck workers cannot race past --limit / --max-bytes / --min-free-space
          let freeBytes: number | undefined;
          if (
            !options?.dryRun &&
            minFreeSpaceBytes !== undefined &&
            options?.downloadFolder
          ) {
            if (!initialFreeSpacePromise) {
              initialFreeSpacePromise = getAvailableDiskSpaceBytes(
                options.downloadFolder,
              );
            }
            freeBytes = await initialFreeSpacePromise;
            if (signal?.aborted) {
              releaseHashReservation();
              return;
            }
          }

          const overLimit = maxDownloads !== undefined &&
            queuedDownloadsCount >= maxDownloads;
          const overBytes = maxTotalBytes !== undefined &&
            (queuedDownloadBytes >= maxTotalBytes ||
              (itemSize > 0 && queuedDownloadBytes + itemSize > maxTotalBytes));
          const overFreeSpace = freeBytes !== undefined &&
            minFreeSpaceBytes !== undefined &&
            freeBytes - (queuedDownloadBytes + itemSize) < minFreeSpaceBytes;

          if (
            overFreeSpace && !loggedFreeSpaceWarning && freeBytes !== undefined
          ) {
            loggedFreeSpaceWarning = true;
            progress.log(
              `Warning: Skipping item(s) because free space (${
                formatBytes(freeBytes)
              }) would drop below --min-free-space (${
                formatBytes(minFreeSpaceBytes!)
              })`,
            );
          }

          if (overLimit || overBytes || overFreeSpace) {
            releaseHashReservation();
            totals.skippedDownloads = (totals.skippedDownloads ?? 0) + 1;
            progressDebug(
              progress,
              `Skipping ${download.fileName}: download budget or free-space threshold reached`,
            );
            downloadProgress.increment();
            return;
          }
          queuedDownloadsCount++;
          queuedDownloadBytes += itemSize;
          totals.queuedBytes = queuedDownloadBytes;
          totals.downloads++;
          if (options?.dryRun) {
            releaseHashReservation();
            progress.log(`[Dry Run] Would download: ${download.filePath}`);
            totals.doneDownloads++;
            downloadProgress.increment();
            return;
          }
          const slotId = transferTracker.register(itemSize);
          enqueueDownloadWithRetry({
            download,
            progress,
            checksums,
            queues,
            totals,
            progressBar: downloadProgress,
            signal,
            options,
            actionLabel: "download",
            onAttemptStart: () => {
              transferTracker.onAttemptStart(slotId);
            },
            onAttemptEnd: () => {
              transferTracker.onAttemptEnd();
            },
            onFailed: () => {
              transferTracker.onFailed(slotId);
            },
            transferCallbacks: {
              onBytesTransferred: (bytes) => {
                transferTracker.onNetworkBytes(slotId, bytes);
              },
              onResumeOffset: (bytes) => {
                transferTracker.onResumeOffset(slotId, bytes);
              },
              onTotalSizeResolved: (totalBytes) => {
                transferTracker.onResolvedTotalSize(slotId, totalBytes);
                totals.queuedBytes = transferTracker.getTotals().expectedBytes;
              },
              onCompleted: (finalBytes) => {
                transferTracker.onCompleted(slotId, finalBytes);
                totals.queuedBytes = transferTracker.getTotals().expectedBytes;
              },
            },
            onFinish: () => {
              releaseHashReservation();
            },
            onSuccess: async () => {
              addChecksumToHashIndex(hashIndex, cacheKey, checksums[cacheKey]);
              await maybeFlushChecksums();
            },
          });
        } else {
          releaseHashReservation();
          if (!options?.dryRun) {
            await applyPostDownloadSidecars(download, false, options, signal);
            const shouldExtract = download.ruleOverrides?.extract ??
              options?.extract;
            if (shouldExtract) {
              const extPromise = Promise.resolve(
                extractionQueue.add(async () => {
                  if (signal?.aborted) return;
                  await extractAndMaybeClean(
                    download.filePath,
                    false,
                    progress,
                    options,
                    totals,
                    signal,
                  );
                }),
              ).catch(() => {});
              activeExtractionPromises.add(extPromise);
              extPromise.finally(() =>
                activeExtractionPromises.delete(extPromise)
              );
            }
          }
          totals.doneDownloads++;
          downloadProgress.increment();
        }
      } catch (err) {
        releaseHashReservation();
        if (signal?.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        progress.log(`Failed to check ${download.fileName}: ${msg}`);
        recordFailedDownload(totals, download, msg);
        downloadProgress.increment();
      }
    })?.catch(() => {});
  }
}

/**
 * Performs a deep integrity check (`verify` / `repair` command) across all filtered items by
 * re-computing hashes directly from disk (bypassing cached hashes) and reporting
 * any missing, truncated, or mismatched files. When `repair` is true, automatically
 * queues missing or corrupted files for re-download.
 */
export function verifyItems(
  filteredBundles: DownloadInfo[],
  progress: MultiBarWrapper,
  checksums: Record<string, Checksums>,
  queues: Queues,
  totals: Totals,
  signal?: AbortSignal,
  options?: Options,
  repair = false,
  workerPool?: CryptoWorkerPool,
): void {
  globalBandwidthLimiter.setRate(parseSize(options?.rateLimit) ?? 0);
  const verifyProgress = progress.create(filteredBundles.length, 0, {
    file: repair ? "Repair Queue" : "Verify Queue",
  });

  const maybeFlushChecksums = createChecksumFlusher(options, checksums);
  const maxDownloads = options?.limit;
  const maxTotalBytes = parseSize(options?.maxBytes);
  const minFreeSpaceBytes = parseSize(options?.minFreeSpace);
  let queuedRepairCount = 0;
  let queuedRepairBytes = 0;
  let initialRepairFreeSpacePromise: Promise<number | undefined> | undefined;
  const repairTracker = repair
    ? new LiveTransferTracker(() => progress.render())
    : undefined;
  if (
    repair && repairTracker && !options?.dryRun &&
    typeof progress.setSummaryProvider === "function"
  ) {
    progress.setSummaryProvider(() =>
      repairTracker.formatSummary(totals.failedDownloads?.length ?? 0)
    );
  }

  const enqueueRepairDownload = async (
    download: DownloadInfo,
    reason: string,
  ) => {
    const itemSize = download.file_size ?? 0;
    let freeBytes: number | undefined;
    if (
      !options?.dryRun &&
      minFreeSpaceBytes !== undefined &&
      options?.downloadFolder
    ) {
      if (!initialRepairFreeSpacePromise) {
        initialRepairFreeSpacePromise = getAvailableDiskSpaceBytes(
          options.downloadFolder,
        );
      }
      freeBytes = await initialRepairFreeSpacePromise;
      if (signal?.aborted) return;
    }
    const overLimit = maxDownloads !== undefined &&
      queuedRepairCount >= maxDownloads;
    const overBytes = maxTotalBytes !== undefined &&
      (queuedRepairBytes >= maxTotalBytes ||
        (itemSize > 0 && queuedRepairBytes + itemSize > maxTotalBytes));
    const overFreeSpace = freeBytes !== undefined &&
      minFreeSpaceBytes !== undefined &&
      freeBytes - (queuedRepairBytes + itemSize) < minFreeSpaceBytes;
    if (overLimit || overBytes || overFreeSpace) {
      totals.skippedDownloads = (totals.skippedDownloads ?? 0) + 1;
      verifyProgress.increment();
      return;
    }
    queuedRepairCount++;
    queuedRepairBytes += itemSize;
    totals.queuedBytes = queuedRepairBytes;
    totals.downloads++;
    if (options?.dryRun) {
      progress.log(
        `[Dry Run] Would repair (${reason}): ${download.filePath}`,
      );
      totals.doneDownloads++;
      verifyProgress.increment();
      return;
    }
    progressDebug(
      progress,
      `Queueing repair download for ${download.fileName} (${reason})`,
    );
    const stalePartPath = `${resolve(download.filePath)}.part`;
    if (!activePartFiles.has(stalePartPath)) {
      await Deno.remove(stalePartPath).catch(() => {});
      await Deno.remove(`${stalePartPath}.meta`).catch(() => {});
    }
    const repairSlotId = repairTracker?.register(itemSize);
    enqueueDownloadWithRetry({
      download,
      progress,
      checksums,
      queues,
      totals,
      progressBar: verifyProgress,
      signal,
      options,
      actionLabel: "repair",
      onAttemptStart: () => {
        if (repairSlotId !== undefined) {
          repairTracker?.onAttemptStart(repairSlotId);
        }
      },
      onAttemptEnd: () => {
        repairTracker?.onAttemptEnd();
      },
      onFailed: () => {
        if (repairSlotId !== undefined) repairTracker?.onFailed(repairSlotId);
      },
      transferCallbacks: repairSlotId !== undefined && repairTracker
        ? {
          onBytesTransferred: (bytes) =>
            repairTracker.onNetworkBytes(repairSlotId, bytes),
          onResumeOffset: (bytes) =>
            repairTracker.onResumeOffset(repairSlotId, bytes),
          onTotalSizeResolved: (totalBytes) => {
            repairTracker.onResolvedTotalSize(repairSlotId, totalBytes);
            totals.queuedBytes = repairTracker.getTotals().expectedBytes;
          },
          onCompleted: (finalBytes) => {
            repairTracker.onCompleted(repairSlotId, finalBytes);
            totals.queuedBytes = repairTracker.getTotals().expectedBytes;
          },
        }
        : undefined,
      onSuccess: maybeFlushChecksums,
    });
  };

  for (const download of filteredBundles) {
    queues.fileCheck.add(async () => {
      if (signal?.aborted) return;

      const failOrRepair = async (
        repairReason: string,
        failedError: string,
        category: "missing" | "checksum" | "corrupt",
      ) => {
        totals.verifyBreakdown ??= { missing: 0, checksum: 0, corrupt: 0 };
        totals.verifyBreakdown[category]++;
        if (repair) {
          await enqueueRepairDownload(download, repairReason);
        } else {
          recordFailedDownload(totals, download, failedError);
          verifyProgress.increment();
        }
      };

      try {
        let stat: Deno.FileInfo;
        try {
          stat = await Deno.stat(download.filePath);
          if (!stat.isFile) {
            throw new Error("Not a regular file");
          }
        } catch {
          const cacheKey = getChecksumCacheKey(
            download.filePath,
            download.fileName,
            options?.downloadFolder,
          );
          if (
            await isExtractedArchiveVerifiedOnDisk(
              download,
              checksums,
              cacheKey,
              options,
            )
          ) {
            totals.doneDownloads++;
            verifyProgress.increment();
            return;
          }
          progressDebug(progress, `Missing file on disk: ${download.filePath}`);
          await failOrRepair("missing on disk", "Missing on disk", "missing");
          return;
        }

        const expectedHashPresent = hasExpectedHash(download);
        const reqHashOpts = getRequiredHashOptions(download);
        const initialDiskHash = workerPool
          ? await workerPool.hashFile(download.filePath, stat.size, reqHashOpts)
          : await checksum(
            download.filePath,
            progress,
            stat.size,
            reqHashOpts,
          );
        totals.checksums++;
        const lazyVerify = expectedHashPresent
          ? await verifyHashWithLazyMd5Fallback(
            download,
            download.filePath,
            stat.size,
            initialDiskHash,
            progress,
            totals,
          )
          : { verified: true, hash: initialDiskHash };
        const diskHash = lazyVerify.hash;

        const cacheKey = getChecksumCacheKey(
          download.filePath,
          download.fileName,
          options?.downloadFolder,
        );
        const existing = getChecksumEntry(
          checksums,
          cacheKey,
          download.fileName,
        );
        const nextMtime = stat.mtime?.getTime();

        const expectedFp = getExpectedApiHashFingerprint(download);
        const hashMismatch = expectedHashPresent && !lazyVerify.verified;
        const isKnownStaleApiHash = hashMismatch &&
          !options?.strictChecksums &&
          existing?.acceptedApiMismatch === true &&
          (!existing.failedApiHash || existing.failedApiHash === expectedFp) &&
          (existing.verifiedSize === undefined ||
            existing.verifiedSize === stat.size) &&
          ((existing.sha1 && existing.sha1 === diskHash.sha1) ||
            (existing.md5 && existing.md5 === diskHash.md5));

        if (isKnownStaleApiHash) {
          progressDebug(
            progress,
            `Accepted known stale Humble API checksum for ${download.fileName} (disk file still matches previously verified download)`,
          );
          if (
            existing.verifiedSize !== stat.size ||
            (nextMtime !== undefined && existing.verifiedMtime !== nextMtime)
          ) {
            checksums[cacheKey] = {
              ...existing,
              ...diskHash,
              verifiedSize: stat.size,
              ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
            };
            await maybeFlushChecksums();
          }
        } else if (hashMismatch) {
          if (!repair) {
            totals.hashErrors = (totals.hashErrors ?? 0) + 1;
            checksums[cacheKey] = {
              ...(checksums[cacheKey] ?? existing),
              ...diskHash,
              verifiedSize: stat.size,
              ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
              hashErrors: (existing?.hashErrors ?? 0) + 1,
              failedApiHash: expectedFp,
              // Never mark a locally corrupted file as an accepted API mismatch
              acceptedApiMismatch: false,
            };
            await maybeFlushChecksums();
          }
          progressDebug(
            progress,
            `Hash mismatch for ${download.fileName}: disk sha1=${
              diskHash.sha1 ?? "none"
            } md5=${diskHash.md5 ?? "none"}`,
          );
          await failOrRepair(
            "checksum mismatch",
            "Checksum mismatch against Humble Bundle API",
            "checksum",
          );
          return;
        } else {
          const hadStaleErrors = Boolean(
            existing?.hashErrors ||
              existing?.failedApiHash ||
              existing?.acceptedApiMismatch !== undefined,
          );
          const unchanged = existing &&
            !hadStaleErrors &&
            existing.sha1 === (diskHash.sha1 ?? existing.sha1) &&
            existing.md5 === (diskHash.md5 ?? existing.md5) &&
            existing.verifiedSize === stat.size &&
            (nextMtime === undefined || existing.verifiedMtime === nextMtime);

          if (!unchanged) {
            const cleanEntry: Checksums = {
              sha1: diskHash.sha1 ?? existing?.sha1,
              md5: diskHash.md5 ?? existing?.md5,
              verifiedSize: stat.size,
              ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
            };
            checksums[cacheKey] = cleanEntry;
            await maybeFlushChecksums();
          }
        }

        if (options?.deep || !expectedHashPresent || isKnownStaleApiHash) {
          const structure = await validateFileStructure(
            download.filePath,
            Boolean(options?.deep),
            workerPool,
          );
          if (!structure.valid) {
            const reason = structure.reason ?? "Corrupt file structure";
            if (!repair && checksums[cacheKey]?.acceptedApiMismatch) {
              checksums[cacheKey] = {
                ...checksums[cacheKey],
                acceptedApiMismatch: false,
              };
              await maybeFlushChecksums();
            }
            progressDebug(
              progress,
              `Structural validation failed for ${download.fileName}: ${reason}`,
            );
            await failOrRepair(reason, reason, "corrupt");
            return;
          }
        }

        totals.doneDownloads++;
        verifyProgress.increment();
      } catch (err) {
        if (signal?.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        progress.log(`Failed to verify ${download.fileName}: ${msg}`);
        recordFailedDownload(totals, download, msg);
        verifyProgress.increment();
      }
    })?.catch(() => {});
  }
}
