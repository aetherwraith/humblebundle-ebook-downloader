import { WalkEntry } from "@std/fs/walk";
import { importToCalibre } from "../utils/calibre.ts";
import { convertCbrToCbz } from "../utils/cbr2cbz.ts";
import {
  checksum,
  getChecksumCacheKey,
  pruneMissingChecksums,
} from "../utils/checksums.ts";
import { findAndDedupDuplicates } from "../utils/dedup.ts";
import {
  createChecksumFlusher,
  recordEmbeddedCbzChecksum,
} from "../utils/download.ts";
import { statFilesBatched, walkExistingFiles } from "../utils/fsWalk.ts";
import { applyPostDownloadSidecars } from "../utils/hooks.ts";
import { MultiBarWrapper, writeRawStdout } from "../utils/progressWrapper.ts";
import { printRunHistory } from "../utils/reports.ts";
import {
  generateAudioPlaylists,
  writeExternalLinkSidecars,
} from "../utils/sidecars.ts";
import {
  LibraryStateStore,
  unwrapChecksumsMap,
} from "../utils/sqliteCatalog.ts";
import { pruneTrash, restoreTrash } from "../utils/trashAndClean.ts";
import { CryptoWorkerPool } from "../utils/workerPool.ts";
import { Bundle, Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options, Queues, Totals } from "../types/general.ts";

export async function runCleanupTrashCommand(
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
  stateStore?: LibraryStateStore,
): Promise<void> {
  const removed = await pruneTrash(
    options.downloadFolder,
    options.trashMaxAge,
    Boolean(options.dryRun),
    progress,
    stateStore,
  );
  totals.removedFiles += removed;
  progress.log(
    `${
      options.dryRun ? "[Dry Run] Would remove" : "Removed"
    } ${removed} file(s) from .trash`,
  );
}

export async function runRestoreTrashCommand(
  options: Options,
  progress: MultiBarWrapper,
  stateStore?: LibraryStateStore,
): Promise<{ printedJson: boolean }> {
  const { restored, skipped } = await restoreTrash(
    options.downloadFolder,
    options,
    progress,
    stateStore,
  );
  if (options.json) {
    writeRawStdout(
      `${
        JSON.stringify(
          { restored, skipped, dryRun: Boolean(options.dryRun) },
          null,
          2,
        )
      }\n`,
    );
    return { printedJson: true };
  }
  progress.log(
    `${
      options.dryRun ? "[Dry Run] Would restore" : "Restored"
    } ${restored} file(s) from .trash${
      skipped > 0 ? ` (${skipped} skipped)` : ""
    }`,
  );
  return { printedJson: false };
}

export async function runDuplicatesCommand(
  checksums: Record<string, Checksums>,
  options: Options,
  progress: MultiBarWrapper,
): Promise<{ printedJson: boolean }> {
  progress.stop();
  await findAndDedupDuplicates(
    checksums,
    options.downloadFolder,
    options,
    progress,
  );
  return { printedJson: Boolean(options.json) };
}

export function runHistoryCommand(
  options: Options,
  progress: MultiBarWrapper,
  stateStore?: LibraryStateStore,
): { printedJson: boolean } {
  progress.stop();
  const limit = options.limit ?? 20;
  const records = stateStore ? stateStore.loadRunHistory(limit) : [];
  printRunHistory(records, Boolean(options.json));
  return { printedJson: Boolean(options.json) };
}

export async function runChecksumsCommand(
  options: Options,
  checksums: Record<string, Checksums>,
  queues: Queues,
  totals: Totals,
  progress: MultiBarWrapper,
  signal: AbortSignal,
  workerPool?: CryptoWorkerPool,
  stateStore?: LibraryStateStore,
): Promise<void> {
  progress.log(
    `Calculating checksums of all files in ${options.downloadFolder}`,
  );
  const checksumProgress = progress.create(0, 0, {
    file: "File Hash Queue",
  });
  const maybeFlushChecksums = createChecksumFlusher(
    options,
    checksums,
    stateStore,
  );

  const seenCacheKeys = new Set<string>();
  const rawChecksums = unwrapChecksumsMap(checksums);
  const processFile = (file: WalkEntry) => {
    checksumProgress.setTotal(checksumProgress.getTotal() + 1);
    const cacheKey = getChecksumCacheKey(
      file.path,
      file.name,
      options.downloadFolder,
    );
    queues.fileCheck.add(async () => {
      try {
        if (signal.aborted) return;
        const existing = rawChecksums[cacheKey];
        const st = await Deno.stat(file.path);
        seenCacheKeys.add(cacheKey);
        if (
          !options.update &&
          existing?.sha1 &&
          existing?.md5 &&
          (existing.verifiedSize === undefined ||
            existing.verifiedSize === st.size) &&
          (existing.verifiedMtime === undefined ||
            !st.mtime ||
            existing.verifiedMtime === st.mtime.getTime())
        ) {
          if (
            existing.verifiedSize === undefined ||
            (existing.verifiedMtime === undefined && st.mtime)
          ) {
            checksums[cacheKey] = {
              ...existing,
              verifiedSize: st.size,
              ...(st.mtime ? { verifiedMtime: st.mtime.getTime() } : {}),
            };
          }
          return;
        }

        const computed = workerPool
          ? await workerPool.hashFile(file.path, st.size, {
            sha1: true,
            md5: true,
          })
          : await checksum(file.path, progress, st.size);
        checksums[cacheKey] = {
          ...existing,
          sha1: computed.sha1,
          md5: computed.md5,
          verifiedSize: st.size,
          ...(st.mtime ? { verifiedMtime: st.mtime.getTime() } : {}),
        };
        totals.checksums++;
        await maybeFlushChecksums();
      } catch (err) {
        progress.debug(
          `Skipping checksum for ${file.path}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        checksumProgress.increment();
      }
    })?.catch(() => {});
  };

  for await (const file of walkExistingFiles(options)) {
    if (signal.aborted) break;
    processFile(file);
  }

  if (options.prune && !signal.aborted) {
    await queues.fileCheck.done();
    if (!signal.aborted) {
      const pruned = await pruneMissingChecksums(
        checksums,
        options.downloadFolder,
        Boolean(options.dryRun),
        progress,
        seenCacheKeys,
      );
      totals.removedChecksums += pruned;
      progress.log(
        `${
          options.dryRun ? "[Dry Run] Would prune" : "Pruned"
        } ${pruned} stale checksum entry(ies)`,
      );
    }
  }
}

export async function runSidecarsCommand(
  allBundles: Bundle[],
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  queues: Queues,
  totals: Totals,
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
  stateStore?: LibraryStateStore,
): Promise<void> {
  const hasAnySidecarFlag = Boolean(
    options.covers ||
      options.opf ||
      options.nfo ||
      options.comicInfo ||
      options.embedComicInfo ||
      options.seriesJson ||
      options.playlists ||
      options.externalLinks,
  );
  if (!hasAnySidecarFlag) {
    progress.log(
      "No sidecar flags specified (pass any of --covers, --opf, --nfo, --comic-info, --embed-comic-info, --series-json, --playlists, --external-links).",
    );
    return;
  }

  const statMap = await statFilesBatched(
    filteredBundles.map((d) => d.filePath),
  );
  const existingLocal = filteredBundles.filter((d) => {
    const st = statMap.get(d.filePath);
    return Boolean(st?.isFile && st.size > 0);
  });
  progress.log(
    `${
      options.dryRun ? "[Dry Run] Would backfill" : "Backfilling"
    } sidecars for ${existingLocal.length} existing local file(s)...`,
  );
  if (options.dryRun) return;

  const sidecarBar = progress.create(existingLocal.length, 0, {
    file: "Sidecar Backfill",
  });
  const maybeFlushChecksums = createChecksumFlusher(
    options,
    checksums,
    stateStore,
  );
  const overwriteSidecars = Boolean(options.overwrite || options.update);
  const rawChecksums = unwrapChecksumsMap(checksums);

  for (const item of existingLocal) {
    queues.fileCheck.add(async () => {
      try {
        if (signal.aborted) return;
        const cacheKey = getChecksumCacheKey(
          item.filePath,
          item.fileName,
          options.downloadFolder,
        );
        const res = await applyPostDownloadSidecars(
          item,
          overwriteSidecars,
          options,
          signal,
          {
            alreadyEmbeddedComicInfo:
              rawChecksums[cacheKey]?.embeddedComicInfo === true,
            embedOverwrite: Boolean(options.overwrite),
          },
        );
        if (res.cbzModified) {
          await recordEmbeddedCbzChecksum(
            item,
            checksums,
            cacheKey,
            options,
          ).catch(() => {});
          await maybeFlushChecksums();
          totals.doneDownloads++;
        } else if (
          overwriteSidecars ||
          options.covers ||
          options.opf ||
          options.nfo ||
          options.comicInfo ||
          options.seriesJson
        ) {
          // Only bump doneDownloads for non-embed-only operations when files were processed
          if (overwriteSidecars) totals.doneDownloads++;
        }
      } finally {
        sidecarBar.increment();
      }
    })?.catch(() => {});
  }

  if (options.playlists) {
    const generated = await generateAudioPlaylists(existingLocal, false);
    if (generated.length > 0) {
      progress.log(`Generated ${generated.length} M3U8 playlist(s)`);
    }
  }
  if (options.externalLinks && allBundles.length > 0) {
    const linkCount = await writeExternalLinkSidecars(
      allBundles,
      options,
      progress,
    );
    if (linkCount > 0) {
      progress.log(`Wrote ${linkCount} external link (.url) sidecar(s)`);
    }
  }
}

export async function runCalibreImportCommand(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  totals: Totals,
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
): Promise<{ printedJson: boolean }> {
  progress.stop();
  const res = await importToCalibre(
    filteredBundles,
    checksums,
    options,
    progress,
    signal,
  );
  totals.doneDownloads += res.imported;
  return { printedJson: Boolean(options.json) };
}

export async function runCbr2CbzCommand(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  totals: Totals,
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
): Promise<{ printedJson: boolean }> {
  progress.stop();
  const res = await convertCbrToCbz(
    filteredBundles,
    checksums,
    options,
    progress,
    signal,
  );
  totals.doneDownloads += res.converted;
  return { printedJson: Boolean(options.json) };
}
