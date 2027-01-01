import { WalkEntry } from "@std/fs/walk";
import { importToCalibre } from "../utils/calibre.ts";
import {
  auditMediaLibrary,
  convertCbrToCbz,
  optimizeCbzLibrary,
} from "../utils/cbr2cbz.ts";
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
import { enrichLibraryMetadata } from "../utils/enrich.ts";
import { statFilesBatched, walkExistingFiles } from "../utils/fsWalk.ts";
import { applyPostDownloadSidecars } from "../utils/hooks.ts";
import { mirrorLibrary } from "../utils/mirror.ts";
import { isOptionExplicitlySet } from "../utils/options.ts";
import { optimizePdfLibrary } from "../utils/pdfOptimize.ts";
import { MultiBarWrapper, writeRawStdout } from "../utils/progressWrapper.ts";
import { printRunHistory, printUpgradesReport } from "../utils/reports.ts";
import {
  generateAudioPlaylists,
  writeExternalLinkSidecars,
  writeReadingListsCbl,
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

const SIDECAR_FLAG_KEYS = [
  "covers",
  "opf",
  "nfo",
  "comicInfo",
  "embedComicInfo",
  "seriesJson",
  "playlists",
  "externalLinks",
  "readingList",
] as const;

type SidecarFlagKey = (typeof SIDECAR_FLAG_KEYS)[number];

/**
 * When a user invokes `sidecars` with explicit CLI sidecar flag(s) (e.g.
 * `sidecars --opf --overwrite`), scope the backfill ONLY to those explicitly
 * requested sidecars instead of also re-downloading covers or rewriting multi-GB
 * `.cbz` archives inherited from `.humblerc.json`. When no sidecar flags are
 * explicitly passed on the CLI (e.g. bare `sidecars`), all `.humblerc.json`
 * sidecar flags and per-bundle rules apply.
 */
export function resolveEffectiveSidecarOptions(
  options: Options,
  cliArgs: string[] = Deno.args,
): {
  effectiveOptions: Options;
  explicitlyScoped: boolean;
  activeLabels: string[];
} {
  const explicitPositive = SIDECAR_FLAG_KEYS.filter(
    (k) => isOptionExplicitlySet(k, cliArgs) && Boolean(options[k]),
  );
  if (explicitPositive.length === 0) {
    const activeLabels = SIDECAR_FLAG_KEYS.filter((k) => Boolean(options[k]));
    return {
      effectiveOptions: options,
      explicitlyScoped: false,
      activeLabels,
    };
  }
  const allowedSet = new Set<SidecarFlagKey>(explicitPositive);
  const scoped: Options = { ...options };
  for (const k of SIDECAR_FLAG_KEYS) {
    scoped[k] = allowedSet.has(k);
  }
  return {
    effectiveOptions: scoped,
    explicitlyScoped: true,
    activeLabels: explicitPositive,
  };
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
  const { effectiveOptions, explicitlyScoped, activeLabels } =
    resolveEffectiveSidecarOptions(options);
  const hasRuleSidecar = !explicitlyScoped && Boolean(
    effectiveOptions.rules?.some((r) =>
      r.covers || r.opf || r.nfo || r.comicInfo || r.embedComicInfo ||
      r.seriesJson
    ),
  );
  const hasAnySidecarFlag = activeLabels.length > 0 || hasRuleSidecar;
  if (!hasAnySidecarFlag) {
    progress.log(
      "No sidecar flags specified (pass any of --covers, --opf, --nfo, --comic-info, --embed-comic-info, --series-json, --playlists, --external-links, --reading-list).",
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
  const scopeLabel = activeLabels.length > 0
    ? ` [${activeLabels.join(", ")}]`
    : "";
  progress.log(
    `${
      effectiveOptions.dryRun ? "[Dry Run] Would backfill" : "Backfilling"
    } sidecars${scopeLabel} for ${existingLocal.length} existing local file(s)...`,
  );
  if (effectiveOptions.dryRun) return;

  const sidecarBar = progress.create(existingLocal.length, 0, {
    file: "Sidecar Backfill",
  });
  const maybeFlushChecksums = createChecksumFlusher(
    effectiveOptions,
    checksums,
    stateStore,
  );
  const overwriteSidecars = Boolean(
    effectiveOptions.overwrite || effectiveOptions.update,
  );
  const rawChecksums = unwrapChecksumsMap(checksums);

  for (const item of existingLocal) {
    queues.fileCheck.add(async () => {
      try {
        if (signal.aborted) return;
        const cacheKey = getChecksumCacheKey(
          item.filePath,
          item.fileName,
          effectiveOptions.downloadFolder,
        );
        const scopedItem = explicitlyScoped && item.ruleOverrides
          ? { ...item, ruleOverrides: undefined }
          : item;
        const res = await applyPostDownloadSidecars(
          scopedItem,
          overwriteSidecars,
          effectiveOptions,
          signal,
          {
            alreadyEmbeddedComicInfo:
              rawChecksums[cacheKey]?.embeddedComicInfo === true,
            embedOverwrite: Boolean(effectiveOptions.overwrite),
          },
        );
        if (res.cbzModified) {
          await recordEmbeddedCbzChecksum(
            scopedItem,
            checksums,
            cacheKey,
            effectiveOptions,
          ).catch(() => {});
          await maybeFlushChecksums();
          totals.doneDownloads++;
        } else if (
          overwriteSidecars ||
          effectiveOptions.covers ||
          effectiveOptions.opf ||
          effectiveOptions.nfo ||
          effectiveOptions.comicInfo ||
          effectiveOptions.seriesJson ||
          hasRuleSidecar
        ) {
          totals.doneDownloads++;
        }
      } finally {
        sidecarBar.increment(1, { file: item.fileName });
      }
    })?.catch(() => {});
  }

  if (effectiveOptions.playlists) {
    const generated = await generateAudioPlaylists(existingLocal, false);
    if (generated.length > 0) {
      progress.log(`Generated ${generated.length} M3U8 playlist(s)`);
    }
  }
  if (effectiveOptions.readingList) {
    const lists = await writeReadingListsCbl(
      existingLocal,
      effectiveOptions,
      progress,
    );
    if (lists.length > 0) {
      progress.log(`Generated ${lists.length} .cbl reading list(s)`);
    }
  }
  if (effectiveOptions.externalLinks && allBundles.length > 0) {
    const linkCount = await writeExternalLinkSidecars(
      allBundles,
      effectiveOptions,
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
): Promise<{ printedJson: boolean; failed: number }> {
  progress.stop();
  const res = await importToCalibre(
    filteredBundles,
    checksums,
    options,
    progress,
    signal,
  );
  totals.doneDownloads += res.imported + res.formatsAdded;
  if (res.failed > 0) {
    totals.failedDownloads = totals.failedDownloads ?? [];
    totals.failedDownloads.push({
      fileName: "calibre-import",
      bundle: res.target,
      error: `${res.failed} item(s) failed to import into Calibre`,
    });
  }
  return { printedJson: Boolean(options.json), failed: res.failed };
}

export async function runCbr2CbzCommand(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  totals: Totals,
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
): Promise<{ printedJson: boolean; converted: number; failed: number }> {
  const res = await convertCbrToCbz(
    filteredBundles,
    checksums,
    options,
    progress,
    signal,
  );
  progress.stop();
  totals.doneDownloads += res.converted;
  if (res.failed > 0) {
    totals.failedDownloads = totals.failedDownloads ?? [];
    totals.failedDownloads.push({
      fileName: "cbr2cbz",
      bundle: options.downloadFolder,
      error: `${res.failed} .cbr archive(s) failed conversion`,
    });
  }
  return {
    printedJson: Boolean(options.json),
    converted: res.converted,
    failed: res.failed,
  };
}

export async function runAuditMediaCommand(
  filteredBundles: DownloadInfo[],
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
): Promise<{ printedJson: boolean; issueCount: number }> {
  const res = await auditMediaLibrary(
    filteredBundles,
    options,
    progress,
    signal,
  );
  progress.stop();
  return {
    printedJson: Boolean(options.json),
    issueCount: res.errorCount,
  };
}

export async function runOptimizeCbzCommand(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  totals: Totals,
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
  stateStore?: LibraryStateStore,
): Promise<{ printedJson: boolean; optimized: number; failed: number }> {
  const res = await optimizeCbzLibrary(
    filteredBundles,
    checksums,
    options,
    progress,
    signal,
    stateStore,
  );
  progress.stop();
  totals.doneDownloads += res.optimized;
  if (res.failed > 0) {
    totals.failedDownloads = totals.failedDownloads ?? [];
    totals.failedDownloads.push({
      fileName: "optimize-cbz",
      bundle: options.downloadFolder,
      error: `${res.failed} .cbz archive(s) failed optimization`,
    });
  }
  return {
    printedJson: Boolean(options.json),
    optimized: res.optimized,
    failed: res.failed,
  };
}

export async function runOptimizePdfCommand(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  totals: Totals,
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
  stateStore?: LibraryStateStore,
): Promise<{ printedJson: boolean; optimized: number; failed: number }> {
  const res = await optimizePdfLibrary(
    filteredBundles,
    checksums,
    options,
    progress,
    signal,
    stateStore,
  );
  progress.stop();
  totals.doneDownloads += res.optimized;
  if (res.failed > 0) {
    totals.failedDownloads = totals.failedDownloads ?? [];
    totals.failedDownloads.push({
      fileName: "optimize-pdf",
      bundle: options.downloadFolder,
      error: `${res.failed} .pdf file(s) failed optimization`,
    });
  }
  return {
    printedJson: Boolean(options.json),
    optimized: res.optimized,
    failed: res.failed,
  };
}

export async function runEnrichCommand(
  filteredBundles: DownloadInfo[],
  stateStore: LibraryStateStore | undefined,
  totals: Totals,
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
): Promise<{ printedJson: boolean; failed: number }> {
  const res = await enrichLibraryMetadata(
    filteredBundles,
    options,
    stateStore,
    progress,
    signal,
  );
  progress.stop();
  totals.doneDownloads += res.opfUpdated;
  if (res.failed > 0) {
    totals.failedDownloads = totals.failedDownloads ?? [];
    totals.failedDownloads.push({
      fileName: "enrich",
      bundle: options.downloadFolder,
      error: `${res.failed} item(s) failed metadata enrichment`,
    });
  }
  return { printedJson: Boolean(options.json), failed: res.failed };
}

export async function runMirrorCommand(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  stateStore: LibraryStateStore | undefined,
  destDir: string,
  totals: Totals,
  options: Options,
  progress: MultiBarWrapper,
  signal: AbortSignal,
): Promise<{ printedJson: boolean; failed: number }> {
  progress.stop();
  const res = await mirrorLibrary(
    filteredBundles,
    checksums,
    stateStore,
    destDir,
    options,
    progress,
    signal,
  );
  totals.doneDownloads += res.filesCopied;
  totals.downloadedBytes = (totals.downloadedBytes ?? 0) + res.bytesCopied;
  if (res.failed > 0) {
    totals.failedDownloads = totals.failedDownloads ?? [];
    totals.failedDownloads.push({
      fileName: "mirror",
      bundle: res.destDir,
      error: `${res.failed} item(s) failed to mirror`,
    });
  }
  return { printedJson: Boolean(options.json), failed: res.failed };
}

export function runUpgradesCommand(
  allBundles: Bundle[],
  stateStore: LibraryStateStore | undefined,
  options: Options,
  progress: MultiBarWrapper,
): { printedJson: boolean } {
  progress.stop();
  const history = stateStore ? stateStore.loadFileHistory(200) : [];
  printUpgradesReport(allBundles, history, Boolean(options.json), options);
  return { printedJson: Boolean(options.json) };
}
