import { dirname, extname, relative, resolve } from "@std/path";
import { cyan, green, yellow } from "@std/fmt/colors";
import { COVER_EXTENSIONS, getChecksumCacheKey } from "./checksums.ts";
import { formatBytes } from "./formatNumbers.ts";
import {
  ensureDirCached,
  normalizeFsKey,
  renameWithWindowsRetry,
} from "./fsStore.ts";
import {
  inspectFilesystemCapabilities,
  statFilesBatched,
  walkExistingFiles,
} from "./fsWalk.ts";
import { replaceFileExtension } from "./generic.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import {
  type LibraryStateStore,
  openLibraryStateStore,
  unwrapChecksumsMap,
} from "./sqliteCatalog.ts";
import { Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";

const SIDE_EXTS = [...COVER_EXTENSIONS, ".opf", ".xml", ".nfo"];
const TOP_LEVEL_EXPORT_FILES = [
  "catalog.json",
  "catalog.csv",
  "catalog.html",
  "opds.xml",
];

export interface MirrorResult {
  sourceDir: string;
  destDir: string;
  filesCopied: number;
  sidecarsCopied: number;
  filesSkippedUnchanged: number;
  bytesCopied: number;
  orphansRemoved: number;
  dbSnapshotted: boolean;
  warnings: string[];
  failed: number;
  dryRun: boolean;
}

async function copyFileAtomic(
  srcPath: string,
  destPath: string,
  preserveMtime = true,
): Promise<void> {
  await ensureDirCached(dirname(destPath));
  const tmpPath = `${destPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    await Deno.copyFile(srcPath, tmpPath);
    if (preserveMtime) {
      try {
        const st = await Deno.stat(srcPath);
        if (st.mtime) {
          await Deno.utime(tmpPath, st.atime ?? st.mtime, st.mtime);
        }
      } catch {
        // Ignore utime failures on FAT32/FUSE mounts
      }
    }
    await renameWithWindowsRetry(tmpPath, destPath);
  } catch (err) {
    await Deno.remove(tmpPath).catch(() => {});
    throw err;
  }
}

function isChecksumMatching(
  srcEntry: Checksums | undefined,
  dstEntry: Checksums | undefined,
  srcStat: Deno.FileInfo,
  dstStat: Deno.FileInfo | undefined,
): boolean {
  if (!dstStat || !dstStat.isFile || dstStat.size !== srcStat.size) {
    return false;
  }
  // If both source & destination DBs have verified hashes for this file, compare hashes directly
  if (srcEntry?.sha1 && dstEntry?.sha1) {
    return srcEntry.sha1.toLowerCase() === dstEntry.sha1.toLowerCase();
  }
  if (srcEntry?.md5 && dstEntry?.md5) {
    return srcEntry.md5.toLowerCase() === dstEntry.md5.toLowerCase();
  }
  // Otherwise match size + mtime (allowing 2s FAT32/exFAT timestamp granularity)
  const srcMtime = srcStat.mtime?.getTime() ?? 0;
  const dstMtime = dstStat.mtime?.getTime() ?? 0;
  return Math.abs(srcMtime - dstMtime) <= 2000;
}

/**
 * Incrementally mirrors a local Humble library (media files, sidecars, exports, and a
 * consistent `VACUUM INTO` snapshot of `library.db`) to a cold-backup destination drive
 * or NAS directory (`mirror <destDir>`), with zero full-disk re-hashing.
 */
export async function mirrorLibrary(
  items: DownloadInfo[],
  checksums: Record<string, Checksums>,
  stateStore: LibraryStateStore | undefined,
  destDirInput: string,
  options: Options,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<MirrorResult> {
  const sourceDir = resolve(options.downloadFolder);
  const destDir = resolve(destDirInput);
  if (normalizeFsKey(sourceDir) === normalizeFsKey(destDir)) {
    throw new Error(
      `Mirror destination cannot be the same directory as --download-folder (${sourceDir}).`,
    );
  }
  const dryRun = Boolean(options.dryRun);
  const rawSrcChecksums = unwrapChecksumsMap(checksums);

  // Pre-flight USB / filesystem portability inspection on the destination
  const fsCaps = await inspectFilesystemCapabilities(destDir, items, false);
  const warnings = [...fsCaps.warnings];
  for (const w of warnings) {
    progressLog(progress, yellow(`[Mirror Pre-flight] ${w}`));
  }

  // Read destination's existing library.db (if any) so we can compare verified hashes without hashing disk
  let rawDstChecksums: Record<string, Checksums> = {};
  try {
    const dstDbStat = await Deno.stat(resolve(destDir, "library.db"));
    if (dstDbStat.isFile && dstDbStat.size > 0) {
      const dstStore = await openLibraryStateStore(destDir, {
        skipMigration: true,
      });
      try {
        rawDstChecksums = unwrapChecksumsMap(dstStore.loadChecksums());
      } finally {
        dstStore.close();
      }
    }
  } catch {
    // Fresh destination without an existing library.db
  }

  const srcPaths = items.map((d) => resolve(d.filePath));
  const srcStatMap = await statFilesBatched(srcPaths);

  // Pair each present source file with its mirrored destination path
  const presentItems: Array<{
    item: DownloadInfo;
    srcPath: string;
    relPath: string;
    dstPath: string;
    srcStat: Deno.FileInfo;
  }> = [];
  const mirroredRelSet = new Set<string>();

  for (const item of items) {
    const srcPath = resolve(item.filePath);
    const st = srcStatMap.get(srcPath);
    if (!st || !st.isFile || st.size === 0) continue;
    const relPath = relative(sourceDir, srcPath);
    if (!relPath || relPath.startsWith("..")) continue;
    const dstPath = resolve(destDir, relPath);
    presentItems.push({ item, srcPath, relPath, dstPath, srcStat: st });
    mirroredRelSet.add(normalizeFsKey(relPath));
  }

  const dstStatMap = await statFilesBatched(
    presentItems.map((p) => p.dstPath),
  );

  let filesCopied = 0;
  let sidecarsCopied = 0;
  let filesSkippedUnchanged = 0;
  let bytesCopied = 0;
  let orphansRemoved = 0;
  let failed = 0;

  if (!dryRun) {
    await ensureDirCached(destDir);
  }

  const copyOne = async (
    srcPath: string,
    dstPath: string,
    srcStat: Deno.FileInfo,
    isSidecar: boolean,
  ) => {
    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would mirror ${isSidecar ? "sidecar" : "file"}: ${
          relative(sourceDir, srcPath)
        } (${formatBytes(srcStat.size)})`,
      );
      if (isSidecar) sidecarsCopied++;
      else filesCopied++;
      bytesCopied += srcStat.size;
      return;
    }
    try {
      await copyFileAtomic(srcPath, dstPath, true);
      if (isSidecar) sidecarsCopied++;
      else filesCopied++;
      bytesCopied += srcStat.size;
      progressDebug(progress, `Mirrored: ${relative(sourceDir, srcPath)}`);
    } catch (err) {
      failed++;
      progressLog(
        progress,
        yellow(
          `Failed to mirror ${relative(sourceDir, srcPath)}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
      );
    }
  };

  // Bounded copy concurrency (2 for USB/NVMe cold backup keeps sustained throughput high without thrashing)
  const COPY_CONCURRENCY = 2;
  let idx = 0;
  const runWorker = async () => {
    while (idx < presentItems.length && !signal?.aborted) {
      const entry = presentItems[idx++];
      const ck = getChecksumCacheKey(
        entry.srcPath,
        entry.item.fileName,
        sourceDir,
      );
      const dstStat = dstStatMap.get(entry.dstPath);
      if (
        !options.overwrite &&
        isChecksumMatching(
          rawSrcChecksums[ck],
          rawDstChecksums[ck],
          entry.srcStat,
          dstStat,
        )
      ) {
        filesSkippedUnchanged++;
      } else {
        await copyOne(entry.srcPath, entry.dstPath, entry.srcStat, false);
      }

      // Check and mirror matching sidecars (.opf, .xml, .nfo, covers)
      for (const ext of SIDE_EXTS) {
        if (signal?.aborted) break;
        const srcSide = resolve(replaceFileExtension(entry.srcPath, ext));
        let sStat: Deno.FileInfo;
        try {
          sStat = await Deno.stat(srcSide);
          if (!sStat.isFile || sStat.size === 0) continue;
        } catch {
          continue;
        }
        const sideRel = relative(sourceDir, srcSide);
        mirroredRelSet.add(normalizeFsKey(sideRel));
        const dstSide = resolve(destDir, sideRel);
        let dStat: Deno.FileInfo | undefined;
        try {
          dStat = await Deno.stat(dstSide);
        } catch {
          dStat = undefined;
        }
        if (
          !options.overwrite &&
          dStat?.isFile &&
          dStat.size === sStat.size &&
          Math.abs(
              (sStat.mtime?.getTime() ?? 0) - (dStat.mtime?.getTime() ?? 0),
            ) <= 2000
        ) {
          continue;
        }
        await copyOne(srcSide, dstSide, sStat, true);
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(COPY_CONCURRENCY, presentItems.length) },
      () => runWorker(),
    ),
  );

  // Mirror top-level exports + folder-level sidecars (.cbl, .m3u8, series.json, album.nfo)
  for (const name of TOP_LEVEL_EXPORT_FILES) {
    if (signal?.aborted) break;
    const src = resolve(sourceDir, name);
    try {
      const sStat = await Deno.stat(src);
      if (!sStat.isFile || sStat.size === 0) continue;
      mirroredRelSet.add(normalizeFsKey(name));
      const dst = resolve(destDir, name);
      const dStat = await Deno.stat(dst).catch(() => undefined);
      if (
        !options.overwrite &&
        dStat?.isFile &&
        dStat.size === sStat.size &&
        Math.abs(
            (sStat.mtime?.getTime() ?? 0) - (dStat.mtime?.getTime() ?? 0),
          ) <= 2000
      ) {
        continue;
      }
      await copyOne(src, dst, sStat, true);
    } catch {
      // Optional file not present
    }
  }

  // Mirror any `.cbl`, `.m3u8`, `series.json`, `album.nfo` inside the source tree
  try {
    for await (const f of walkExistingFiles(options, true)) {
      if (signal?.aborted) break;
      const lowerName = f.name.toLowerCase();
      const ext = extname(lowerName);
      if (
        ext !== ".cbl" &&
        ext !== ".m3u8" &&
        lowerName !== "series.json" &&
        lowerName !== "album.nfo"
      ) {
        continue;
      }
      const rel = relative(sourceDir, f.path);
      if (!rel || rel.startsWith("..")) continue;
      mirroredRelSet.add(normalizeFsKey(rel));
      const sStat = await Deno.stat(f.path).catch(() => undefined);
      if (!sStat?.isFile || sStat.size === 0) continue;
      const dst = resolve(destDir, rel);
      const dStat = await Deno.stat(dst).catch(() => undefined);
      if (
        !options.overwrite &&
        dStat?.isFile &&
        dStat.size === sStat.size &&
        Math.abs(
            (sStat.mtime?.getTime() ?? 0) - (dStat.mtime?.getTime() ?? 0),
          ) <= 2000
      ) {
        continue;
      }
      await copyOne(f.path, dst, sStat, true);
    }
  } catch {
    // Source walk best-effort
  }

  // Clone library.db cleanly using transactional `VACUUM INTO`
  let dbSnapshotted = false;
  if (stateStore && !signal?.aborted) {
    const destDb = resolve(destDir, "library.db");
    mirroredRelSet.add(normalizeFsKey("library.db"));
    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would write consistent SQLite snapshot: ${destDb}`,
      );
      dbSnapshotted = true;
    } else {
      try {
        await stateStore.exportSnapshot(destDb);
        dbSnapshotted = true;
      } catch (err) {
        failed++;
        progressLog(
          progress,
          yellow(
            `Failed to snapshot library.db to ${destDb}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
      }
    }
  }

  // Optional `--clean`: prune destination files no longer present in the mirrored source library
  if (options.clean && !signal?.aborted) {
    try {
      const dstOptions = { ...options, downloadFolder: destDir };
      for await (const f of walkExistingFiles(dstOptions, true)) {
        if (signal?.aborted) break;
        const rel = relative(destDir, f.path);
        if (!rel || rel.startsWith("..")) continue;
        if (mirroredRelSet.has(normalizeFsKey(rel))) continue;
        if (dryRun) {
          progressLog(progress, `[Dry Run] Would remove mirror orphan: ${rel}`);
          orphansRemoved++;
        } else {
          try {
            await Deno.remove(f.path);
            orphansRemoved++;
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // Destination may not exist yet in dry-run
    }
  }

  const result: MirrorResult = {
    sourceDir,
    destDir,
    filesCopied,
    sidecarsCopied,
    filesSkippedUnchanged,
    bytesCopied,
    orphansRemoved,
    dbSnapshotted,
    warnings,
    failed,
    dryRun,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== Cold-Backup Library Mirror Summary ===")}`);
    console.log(`  Source:            ${sourceDir}`);
    console.log(`  Destination:       ${destDir}`);
    console.log(
      `  ${dryRun ? "Would Copy Files:" : "Files Copied:    "}  ${
        green(String(filesCopied))
      } (${formatBytes(bytesCopied)})`,
    );
    if (sidecarsCopied > 0) {
      console.log(`  Sidecars Copied:   ${green(String(sidecarsCopied))}`);
    }
    console.log(`  Skipped Unchanged: ${filesSkippedUnchanged}`);
    console.log(
      `  library.db Backup: ${
        dbSnapshotted ? green("VACUUM INTO snapshot OK") : yellow("skipped")
      }`,
    );
    if (orphansRemoved > 0) {
      console.log(`  Orphans Pruned:    ${yellow(String(orphansRemoved))}`);
    }
    if (failed > 0) {
      console.log(`  Failed:            ${yellow(String(failed))}`);
    }
    console.log("");
  }

  return result;
}
