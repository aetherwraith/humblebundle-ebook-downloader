import { newQueue } from "@henrygd/queue";
import { retry, RetryError } from "@std/async";
import { cyan } from "@std/fmt/colors";
import { resolve } from "@std/path/resolve";
import { MultiBarWrapper, progressDebug } from "./progressWrapper.ts";
import { createStreamHasher, hashFileDirect, StreamHasher } from "./hasher.ts";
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
  DirMediaIndex,
  getChecksumCacheKey,
  getChecksumEntry,
  getExpectedApiHashFingerprint,
  getRequiredHashOptions,
  hasExpectedHash,
  HashOptions,
  isHashVerified,
  tryHardlinkExistingFile,
  tryRelocateExistingFile,
  verifyHashWithLazyMd5Fallback,
} from "./checksums.ts";
import { validateFileStructure } from "./fileValidator.ts";
import { AuthError, createRetryOptions, retryOptions } from "./constants.ts";
import type { RunContext } from "./events.ts";
import { getAvailableDiskSpaceBytes } from "./fsWalk.ts";
import { applyPostDownloadSidecars, runShellHook } from "./hooks.ts";
import {
  DownloadTransferCallbacks,
  LiveTransferTracker,
} from "./transferTracker.ts";
import { formatBytes } from "./formatNumbers.ts";
import {
  ensureDirCached,
  normalizeFsKey,
  renameWithWindowsRetry,
  writeAll,
} from "./fsStore.ts";
import { parseSize } from "./generic.ts";
import type { LibraryStateStore } from "./sqliteCatalog.ts";
import {
  globalBandwidthLimiter,
  globalRateLimitCoordinator,
  parseBandwidthSchedule,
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

/**
 * Classifies whether a download error is permanent (no point burning retries/backoff)
 * vs transient (5xx, timeouts, stalls, TCP resets).
 */
export function isPermanentDownloadError(err: unknown): boolean {
  if (err instanceof AuthError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /Strict checksum mismatch/i.test(msg) ||
    /^(?:Failed to download after refresh:\s*)?HTTP\s*(404|410)\b/i.test(msg) ||
    /Failed to download after refresh:\s*HTTP\s*(403|401)\b/i.test(msg) ||
    /\bENOSPC\b|No space left on device/i.test(msg)
  );
}

function recordFailedDownload(
  totals: Totals | undefined,
  download: DownloadInfo,
  error: string,
  meta?: { attempts?: number; permanent?: boolean },
): void {
  if (!totals) return;
  const attempts = meta?.attempts ?? 1;
  const permanent = Boolean(meta?.permanent);
  // Exponential watch-mode retry cooldown for transient errors: 5m, 15m, 45m, ... capped at 24h
  const cooldownMs = Math.min(
    24 * 60 * 60_000,
    5 * 60_000 * Math.pow(3, Math.max(0, attempts - 1)),
  );
  totals.failedDownloads = totals.failedDownloads ?? [];
  totals.failedDownloads.push({
    fileName: download.fileName,
    bundle: download.bundle,
    error,
    gameKey: download.gameKey,
    machineName: download.machineName,
    filePath: download.filePath,
    lastFailedAt: new Date().toISOString(),
    attempts,
    permanent,
    ...(permanent
      ? {}
      : { nextRetryAfter: new Date(Date.now() + cooldownMs).toISOString() }),
  });
}

const extractionQueue = newQueue(2);
const activeExtractionPromises = new Set<Promise<void>>();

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
export function cleanupActivePartFilesSync(ctx?: RunContext): void {
  const ephemeralSet = ctx?.ephemeralTempPartFiles ?? ephemeralTempPartFiles;
  const activeSet = ctx?.activePartFiles ?? activePartFiles;
  for (const partPath of ephemeralSet) {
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
  ephemeralSet.clear();
  activeSet.clear();
  cleanupActiveStagingDirsSync();
}

function isVaultDownload(download: DownloadInfo): boolean {
  return Boolean(download.subProductId);
}

const DOWNLOAD_WRITE_BUFFER_SIZE = 256 * 1024; // 256 KiB double-buffered writes

/**
 * Feeds an existing `.part` file prefix into a fresh `StreamHasher` using 1 MiB reads
 * so a resumed HTTP 206 download hashes the full file in a single pass without re-reading
 * the newly downloaded tail.
 */
async function seedHasherFromPartPrefix(
  partPath: string,
  prefixBytes: number,
  hashOptions: HashOptions,
): Promise<StreamHasher> {
  const hasher = createStreamHasher(hashOptions);
  const f = await Deno.open(partPath, { read: true });
  const buf = new Uint8Array(1024 * 1024);
  let remaining = prefixBytes;
  try {
    while (remaining > 0) {
      const slice = remaining < buf.byteLength
        ? buf.subarray(0, remaining)
        : buf;
      const n = await f.read(slice);
      if (n === null || n === 0) break;
      hasher.update(slice.subarray(0, n));
      remaining -= n;
    }
    return hasher;
  } catch (err) {
    hasher.dispose();
    throw err;
  } finally {
    try {
      f.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Single-pass streaming writer + hasher: coalesces small network chunks into 256 KiB
 * double-buffered disk writes and overlaps asynchronous OS writes with synchronous
 * hardware SHA-1 / native MD5 hashing (supporting both byte-0 and resumed `.part` streams).
 */
async function writeAndHashSinglePass(
  downloadStream: ReadableStream<Uint8Array>,
  saveFile: Deno.FsFile,
  hashOptions: HashOptions,
  onAbort?: () => void,
  existingHasher?: StreamHasher,
): Promise<Checksums> {
  const hasher = existingHasher ?? createStreamHasher(hashOptions);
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
    pendingWrite = writeAll(saveFile, toWrite.subarray(0, len));
    pendingWrite.catch(() => {});
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (value.byteLength >= DOWNLOAD_WRITE_BUFFER_SIZE) {
        if (offset > 0) await swapAndFlush();
        if (pendingWrite) {
          await pendingWrite;
          pendingWrite = undefined;
        }
        pendingWrite = writeAll(saveFile, value);
        pendingWrite.catch(() => {});
        hasher.update(value);
      } else {
        if (offset + value.byteLength > DOWNLOAD_WRITE_BUFFER_SIZE) {
          await swapAndFlush();
        }
        activeBuf.set(value, offset);
        offset += value.byteLength;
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

/**
 * Re-applies `--preserve-mtime` and records the post-embed size/mtime/marker after
 * `--embed-comic-info` appends `ComicInfo.xml` to a `.cbz` archive in place.
 * Avoids re-reading gigabytes of unchanged image bytes over USB on the hot path;
 * subsequent syncs trust `(embeddedComicInfo, originalApiHash, verifiedSize, verifiedMtime)`
 * and `verify` validates full ZIP CRC-32 integrity & populates the post-embed SHA-1.
 */
export async function recordEmbeddedCbzChecksum(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  cacheKey: string,
  options?: Options,
): Promise<void> {
  const filePath = resolve(download.filePath);
  if (options?.preserveMtime && !isNaN(download.date.getTime())) {
    await Deno.utime(filePath, download.date, download.date).catch(() => {});
  }
  const st = await Deno.stat(filePath);
  checksums[cacheKey] = {
    ...checksums[cacheKey],
    sha1: undefined,
    md5: undefined,
    verifiedSize: st.size,
    ...(st.mtime ? { verifiedMtime: st.mtime.getTime() } : {}),
    embeddedComicInfo: true,
    originalApiHash: getExpectedApiHashFingerprint(download),
    hashErrors: undefined,
    failedApiHash: undefined,
    acceptedApiMismatch: undefined,
  };
}

function enqueueExtractionTask(
  filePath: string,
  overwrite: boolean,
  progress: MultiBarWrapper,
  options?: Options,
  totals?: Totals,
  signal?: AbortSignal,
): void {
  const extPromise = Promise.resolve(
    extractionQueue.add(async () => {
      if (signal?.aborted) return;
      await extractAndMaybeClean(
        filePath,
        overwrite,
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

function configureBandwidthLimiter(options?: Options): void {
  const fallbackRate = parseSize(options?.rateLimit) ?? 0;
  if (options?.rateLimitSchedule) {
    try {
      const rules = parseBandwidthSchedule(options.rateLimitSchedule);
      globalBandwidthLimiter.setSchedule(rules, fallbackRate);
      return;
    } catch {
      // Fall back to static rateLimit if invalid
    }
  }
  globalBandwidthLimiter.setRate(fallbackRate);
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
  ctx?: RunContext,
): Promise<void> {
  const partSet = ctx?.activePartFiles ?? activePartFiles;
  const ephemeralSet = ctx?.ephemeralTempPartFiles ?? ephemeralTempPartFiles;
  const bwLimiter = ctx?.bandwidthLimiter ?? globalBandwidthLimiter;
  const rateCoord = ctx?.rateLimitCoordinator ?? globalRateLimitCoordinator;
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
  const canResumePart = !partSet.has(resumePartPath);
  const partPath = canResumePart
    ? resumePartPath
    : `${filePath}.${crypto.randomUUID()}.part`;
  partSet.add(partPath);
  if (!canResumePart) {
    ephemeralSet.add(partPath);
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
      await rateCoord.waitIfPaused(effectiveSignal);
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
        rateCoord.notifyRateLimited(waitMs);
        await rateCoord.waitIfPaused(effectiveSignal);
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
          options?.authToken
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
          bwLimiter,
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

      const seededHasher = isPartial && partPath === resumePartPath &&
          existingPartSize > 0
        ? await seedHasherFromPartPrefix(
          partPath,
          existingPartSize,
          hashOptions,
        )
        : undefined;

      try {
        hash = await writeAndHashSinglePass(
          downloadStream,
          saveFile,
          hashOptions,
          () => stallController.abort(),
          seededHasher,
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
    let hashVerified = true;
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
      hashVerified = lazyResult.verified;
    }
    if (hasExpectedHash(download) && !hashVerified) {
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
    ctx?.sink.emit({
      type: "transfer:complete",
      fileName: download.fileName,
      filePath,
      bytes: stat.size,
    });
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
    const sidecarRes = await applyPostDownloadSidecars(
      download,
      true,
      options,
      signal,
    );
    if (sidecarRes.cbzModified) {
      await recordEmbeddedCbzChecksum(download, checksums, cacheKey, options)
        .catch(() => {});
    }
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
      enqueueExtractionTask(
        filePath,
        true,
        progress,
        options,
        totals,
        signal,
      );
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
    partSet.delete(partPath);
    ephemeralSet.delete(partPath);
  }
}

/**
 * Creates a throttled row-level SQLite WAL checkpoint flusher for dirty checksums
 * (~0.1ms per updated row, zero JSON serialization / USB write amplification).
 */
export function createChecksumFlusher(
  options: Options | undefined,
  checksums: Record<string, Checksums>,
  stateStore?: LibraryStateStore,
  batchSize = 50,
  minIntervalMs = 2_000,
): () => Promise<void> {
  let pendingCacheUpdates = 0;
  let lastFlushMs = performance.now();
  return () => {
    pendingCacheUpdates++;
    const now = performance.now();
    const shouldFlush = pendingCacheUpdates >= batchSize ||
      (pendingCacheUpdates >= 5 && now - lastFlushMs >= minIntervalMs);
    if (!options?.dryRun && stateStore && shouldFlush) {
      pendingCacheUpdates = 0;
      lastFlushMs = now;
      try {
        stateStore.flushDirtyChecksums(checksums);
      } catch {
        // Final shutdown/cycle flush will retry
      }
    }
    return Promise.resolve();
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
  ctx?: RunContext;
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
  ctx,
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
    let attemptsMade = 0;
    let permanentFailure: unknown = undefined;
    try {
      await retry(
        async () => {
          if (signal?.aborted) {
            abortedDuringRetry = true;
            return;
          }
          attemptsMade++;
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
              ctx,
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
            if (isPermanentDownloadError(err)) {
              // Fail fast on permanent errors (404/AuthError/ENOSPC/strict checksum) instead of burning retries
              permanentFailure = err;
              return;
            }
            throw err;
          } finally {
            onAttemptEnd?.();
          }
        },
        effectiveRetry,
      );
      if (permanentFailure !== undefined) {
        throw permanentFailure;
      }
      if (abortedDuringRetry || signal?.aborted) return;
      totals.doneDownloads++;
      if (onSuccess) await onSuccess();
    } catch (err) {
      if (abortedDuringRetry || signal?.aborted) return;
      const rootErr = err instanceof RetryError && err.cause ? err.cause : err;
      const errorMsg = rootErr instanceof Error
        ? rootErr.message
        : String(rootErr);
      const isPerm = permanentFailure !== undefined ||
        isPermanentDownloadError(rootErr);
      progress.log(
        isPerm
          ? `Failed to ${actionLabel} ${download.fileName} (permanent error): ${errorMsg}`
          : `Failed to ${actionLabel} ${download.fileName} after ${
            attemptsMade || effectiveRetry.maxAttempts
          } attempts: ${errorMsg}`,
      );
      recordFailedDownload(totals, download, errorMsg, {
        attempts: attemptsMade || effectiveRetry.maxAttempts,
        permanent: isPerm,
      });
      ctx?.sink.emit({
        type: "transfer:error",
        fileName: download.fileName,
        error: errorMsg,
      });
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
  workerPool?: CryptoWorkerPool,
  ctx?: RunContext,
): void {
  const effectivePool = workerPool ?? ctx?.workerPool;
  if (!ctx) {
    configureBandwidthLimiter(options);
  }
  const downloadProgress = progress.create(filteredBundles.length, 0, {
    file: "Download Queue",
  });

  const hashIndex = buildChecksumHashIndex(checksums);
  const activeTargetPaths = new Set(
    filteredBundles.map((d) => normalizeFsKey(d.filePath)),
  );
  const dryRunRelocated = new Set<string>();
  const dirIndexCache = new Map<string, Promise<DirMediaIndex>>();
  const maybeFlushChecksums = createChecksumFlusher(
    options,
    checksums,
    ctx?.stateStore,
  );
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
          effectivePool,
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
            dirIndexCache,
          );
          if (match) {
            await maybeFlushChecksums();
          }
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
            dirIndexCache,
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
            ctx,
          });
        } else {
          releaseHashReservation();
          if (!options?.dryRun) {
            const sidecarRes = await applyPostDownloadSidecars(
              download,
              false,
              options,
              signal,
            );
            if (sidecarRes.cbzModified) {
              await recordEmbeddedCbzChecksum(
                download,
                checksums,
                cacheKey,
                options,
              ).catch(() => {});
              await maybeFlushChecksums();
            }
            const shouldExtract = download.ruleOverrides?.extract ??
              options?.extract;
            if (shouldExtract) {
              enqueueExtractionTask(
                download.filePath,
                false,
                progress,
                options,
                totals,
                signal,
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
  ctx?: RunContext,
): void {
  const effectivePool = workerPool ?? ctx?.workerPool;
  const partSet = ctx?.activePartFiles ?? activePartFiles;
  if (!ctx) {
    configureBandwidthLimiter(options);
  }
  const verifyProgress = progress.create(filteredBundles.length, 0, {
    file: repair ? "Repair Queue" : "Verify Queue",
  });

  const maybeFlushChecksums = createChecksumFlusher(
    options,
    checksums,
    ctx?.stateStore,
  );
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
    if (!partSet.has(stalePartPath)) {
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
      ctx,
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
        const initialDiskHash = effectivePool
          ? await effectivePool.hashFile(
            download.filePath,
            stat.size,
            reqHashOpts,
          )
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
            effectivePool,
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
        const isEmbeddedCbzBase = existing?.embeddedComicInfo === true &&
          (!existing.originalApiHash ||
            existing.originalApiHash === expectedFp) &&
          existing.verifiedSize === stat.size;
        const isEmbeddedCbzHashMatch = isEmbeddedCbzBase &&
          Boolean(existing.sha1 && existing.sha1 === diskHash.sha1);
        const isEmbeddedCbzPendingHash = isEmbeddedCbzBase && !existing.sha1;

        const hashMismatch = expectedHashPresent && !lazyVerify.verified &&
          !isEmbeddedCbzHashMatch && !isEmbeddedCbzPendingHash;
        const isKnownStaleApiHash = hashMismatch &&
          !options?.strictChecksums &&
          existing?.acceptedApiMismatch === true &&
          (!existing.failedApiHash || existing.failedApiHash === expectedFp) &&
          (existing.verifiedSize === undefined ||
            existing.verifiedSize === stat.size) &&
          ((existing.sha1 && existing.sha1 === diskHash.sha1) ||
            (existing.md5 && existing.md5 === diskHash.md5));

        if (isEmbeddedCbzPendingHash) {
          // Validate full ZIP CRC-32 integrity on first verify after zero-read embed,
          // then cache the computed post-embed SHA-1 for future verifies.
          const structure = await validateFileStructure(
            download.filePath,
            true,
            effectivePool,
          );
          if (!structure.valid) {
            const reason = structure.reason ?? "Corrupt embedded CBZ archive";
            progressDebug(
              progress,
              `Embedded CBZ structural check failed for ${download.fileName}: ${reason}`,
            );
            await failOrRepair(reason, reason, "corrupt");
            return;
          }
          checksums[cacheKey] = {
            ...existing,
            sha1: diskHash.sha1,
            verifiedSize: stat.size,
            ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
          };
          await maybeFlushChecksums();
          progressDebug(
            progress,
            `Verified and cached post-embed SHA-1 for ComicInfo CBZ: ${download.fileName}`,
          );
        } else if (isEmbeddedCbzHashMatch) {
          progressDebug(
            progress,
            `Verified locally-embedded ComicInfo CBZ: ${download.fileName}`,
          );
        } else if (isKnownStaleApiHash) {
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
          const keepExistingMd5 = Boolean(
            existing?.md5 &&
              (!diskHash.sha1 || !existing.sha1 ||
                existing.sha1 === diskHash.sha1),
          );
          const keepExistingSha1 = Boolean(
            existing?.sha1 &&
              (!diskHash.md5 || !existing.md5 || existing.md5 === diskHash.md5),
          );
          const nextSha1 = diskHash.sha1 ??
            (keepExistingSha1 ? existing?.sha1 : undefined);
          const nextMd5 = diskHash.md5 ??
            (keepExistingMd5 ? existing?.md5 : undefined);
          const unchanged = existing &&
            !hadStaleErrors &&
            existing.sha1 === nextSha1 &&
            existing.md5 === nextMd5 &&
            existing.verifiedSize === stat.size &&
            (nextMtime === undefined || existing.verifiedMtime === nextMtime);

          if (!unchanged) {
            const cleanEntry: Checksums = {
              sha1: nextSha1,
              md5: nextMd5,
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
            effectivePool,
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
