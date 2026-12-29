import { cyan, green, red, yellow } from "@std/fmt/colors";
import { extname, relative, resolve } from "@std/path";
import { getChecksumCacheKey, SIDECAR_EXTENSIONS } from "./checksums.ts";
import { formatBytes } from "./formatNumbers.ts";
import { renameWithWindowsRetry, writeFileAtomic } from "./fsStore.ts";
import { unwrapChecksumsMap } from "./sqliteCatalog.ts";
import { statFilesBatched, walkExistingFiles } from "./fsWalk.ts";
import { hashFileDirect } from "./hasher.ts";
import { CryptoWorkerPool } from "./workerPool.ts";
import {
  MultiBarWrapper,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import { Checksums } from "../types/bundle.ts";
import { Options } from "../types/general.ts";

const DEDUP_EXCLUDED_EXTS = new Set([
  ...SIDECAR_EXTENSIONS,
  ".m3u8",
  ".url",
  ".desktop",
]);
const DEDUP_EXCLUDED_ROOT_FILES = new Set(["catalog.csv", "opds.xml"]);

export interface ExportSumsResult {
  writtenFiles: string[];
  sha1Count: number;
  md5Count: number;
}

function formatGnuChecksumLine(hash: string, relPosix: string): string {
  const normalizedHash = hash.trim().toLowerCase();
  if (
    relPosix.includes("\\") || relPosix.includes("\n") ||
    relPosix.includes("\r")
  ) {
    const escaped = relPosix
      .replaceAll("\\", "\\\\")
      .replaceAll("\n", "\\n")
      .replaceAll("\r", "\\r");
    return `\\${normalizedHash}  ${escaped}\n`;
  }
  return `${normalizedHash}  ${relPosix}\n`;
}

function isCacheEntryTrustedForStat(
  entry: Checksums | undefined,
  stat: Deno.FileInfo,
): entry is Checksums {
  if (!entry) return false;
  if (!entry.sha1 && !entry.md5) return false;
  if (entry.verifiedSize !== undefined && entry.verifiedSize !== stat.size) {
    return false;
  }
  if (
    entry.verifiedMtime !== undefined &&
    stat.mtime &&
    entry.verifiedMtime !== stat.mtime.getTime()
  ) {
    return false;
  }
  return true;
}

/**
 * Exports GNU coreutils-compatible `SHA1SUMS` and/or `MD5SUMS` manifests
 * for verified files present on disk inside `downloadFolder`.
 * Only accepts exact relative `cacheKey` matches (never bare-filename collisions)
 * whose size and mtime match disk.
 */
export async function exportChecksumManifests(
  checksums: Record<string, Checksums>,
  downloadFolder: string,
  algo: "sha1" | "md5" | "both",
  dryRun = false,
  progress?: MultiBarWrapper,
): Promise<ExportSumsResult> {
  const rootDir = resolve(downloadFolder);
  const wantSha1 = algo === "sha1" || algo === "both";
  const wantMd5 = algo === "md5" || algo === "both";

  const walkedFiles: Array<{ path: string; name: string }> = [];
  for await (
    const file of walkExistingFiles({ downloadFolder: rootDir } as Options)
  ) {
    walkedFiles.push({ path: file.path, name: file.name });
  }
  const statMap = await statFilesBatched(walkedFiles.map((f) => f.path));

  const sha1Rows: Array<{ rel: string; hash: string }> = [];
  const md5Rows: Array<{ rel: string; hash: string }> = [];

  const rawChecksums = unwrapChecksumsMap(checksums);
  for (const file of walkedFiles) {
    const stat = statMap.get(file.path);
    if (!stat || !stat.isFile) continue;
    const cacheKey = getChecksumCacheKey(file.path, file.name, rootDir);
    const entry = rawChecksums[cacheKey];
    if (!isCacheEntryTrustedForStat(entry, stat)) continue;
    const relPosix = relative(rootDir, file.path).replaceAll("\\", "/");
    if (wantSha1 && entry.sha1) {
      sha1Rows.push({ rel: relPosix, hash: entry.sha1 });
    }
    if (wantMd5 && entry.md5) {
      md5Rows.push({ rel: relPosix, hash: entry.md5 });
    }
  }

  const byRel = (a: { rel: string }, b: { rel: string }) =>
    a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  sha1Rows.sort(byRel);
  md5Rows.sort(byRel);

  const writtenFiles: string[] = [];

  if (wantSha1) {
    const target = resolve(rootDir, "SHA1SUMS");
    const content = sha1Rows
      .map((r) => formatGnuChecksumLine(r.hash, r.rel))
      .join("");
    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would write ${target} (${sha1Rows.length} entries)`,
      );
    } else {
      await writeFileAtomic(target, content);
      progressLog(
        progress,
        `Exported ${sha1Rows.length} SHA-1 checksum(s) to ${target}`,
      );
    }
    writtenFiles.push(target);
  }

  if (wantMd5) {
    const target = resolve(rootDir, "MD5SUMS");
    const content = md5Rows
      .map((r) => formatGnuChecksumLine(r.hash, r.rel))
      .join("");
    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would write ${target} (${md5Rows.length} entries)`,
      );
    } else {
      await writeFileAtomic(target, content);
      progressLog(
        progress,
        `Exported ${md5Rows.length} MD5 checksum(s) to ${target}`,
      );
    }
    writtenFiles.push(target);
  }

  return {
    writtenFiles,
    sha1Count: sha1Rows.length,
    md5Count: md5Rows.length,
  };
}

export interface DuplicateFileEntry {
  path: string;
  relativePath: string;
  size: number;
  hardlinked: boolean;
}

export interface DuplicateGroup {
  hash: string;
  algorithm: "sha1" | "md5";
  size: number;
  files: DuplicateFileEntry[];
  wastedBytes: number;
  deduplicatedCount: number;
}

export interface DuplicatesReport {
  totalFilesScanned: number;
  duplicateGroups: DuplicateGroup[];
  totalDuplicateFiles: number;
  wastedBytes: number;
  reclaimedBytes: number;
  hardlinkedFiles: number;
  dryRun: boolean;
}

/**
 * Scans `downloadFolder` for identical media files (excluding sidecars/manifests),
 * requiring exact `cacheKey` + `verifiedSize` (or on-demand SHA-1 hashing for size-colliding files),
 * detects already-hardlinked inode clusters via `(dev, ino)` consistently across report, dry-run,
 * and `--dedup-disk`, and atomically replaces duplicate copies with hardlinks.
 */
export async function findAndDedupDuplicates(
  checksums: Record<string, Checksums>,
  downloadFolder: string,
  options: Options,
  progress?: MultiBarWrapper,
): Promise<DuplicatesReport> {
  const rootDir = resolve(downloadFolder);
  interface ScannedFile {
    path: string;
    relativePath: string;
    cacheKey: string;
    size: number;
    mtime?: number;
    dev: number | null;
    ino: number | null;
    sha1?: string;
    md5?: string;
  }

  const walked: Array<{ path: string; name: string; relPosix: string }> = [];
  for await (
    const file of walkExistingFiles({ ...options, downloadFolder: rootDir })
  ) {
    const ext = extname(file.name).toLowerCase();
    if (DEDUP_EXCLUDED_EXTS.has(ext)) continue;
    const relPosix = relative(rootDir, file.path).replaceAll("\\", "/");
    if (
      !relPosix.includes("/") &&
      DEDUP_EXCLUDED_ROOT_FILES.has(file.name.toLowerCase())
    ) {
      continue;
    }
    walked.push({ path: file.path, name: file.name, relPosix });
  }

  const statMap = await statFilesBatched(walked.map((w) => w.path));
  const scanned: ScannedFile[] = [];
  const sizeCounts = new Map<number, number>();

  const rawChecksumsForDedup = unwrapChecksumsMap(checksums);
  for (const file of walked) {
    const stat = statMap.get(file.path);
    if (!stat || !stat.isFile || stat.size === 0) continue;
    const cacheKey = getChecksumCacheKey(file.path, file.name, rootDir);
    // Strict lookup: NEVER fall back to bare `checksums[file.name]` for destructive dedup!
    const cached = rawChecksumsForDedup[cacheKey];
    const cacheTrusted = Boolean(
      cached &&
        cached.verifiedSize === stat.size &&
        (cached.verifiedMtime === undefined ||
          !stat.mtime ||
          cached.verifiedMtime === stat.mtime.getTime()),
    );
    scanned.push({
      path: file.path,
      relativePath: file.relPosix,
      cacheKey,
      size: stat.size,
      mtime: stat.mtime?.getTime(),
      dev: stat.dev,
      ino: stat.ino,
      sha1: cacheTrusted && cached?.sha1
        ? cached.sha1.toLowerCase()
        : undefined,
      md5: cacheTrusted && cached?.md5 ? cached.md5.toLowerCase() : undefined,
    });
    sizeCounts.set(stat.size, (sizeCounts.get(stat.size) ?? 0) + 1);
  }

  // For any size bucket with >= 2 files, ensure every file in that bucket has a SHA-1
  // Deduplicate by (dev, ino) so already-hardlinked copies are hashed once, and enqueue
  // directly onto CryptoWorkerPool (no wave barriers).
  const toHash = scanned.filter(
    (f) => (sizeCounts.get(f.size) ?? 0) >= 2 && !f.sha1,
  );
  const byInodeToHash = new Map<string, ScannedFile[]>();
  const uniqueTargets: Array<{ rep: ScannedFile; siblings: ScannedFile[] }> =
    [];
  for (const f of toHash) {
    if (f.dev !== null && f.ino !== null) {
      const ik = `${f.dev}:${f.ino}`;
      let list = byInodeToHash.get(ik);
      if (list) {
        list.push(f);
        continue;
      }
      list = [f];
      byInodeToHash.set(ik, list);
      uniqueTargets.push({ rep: f, siblings: list });
    } else {
      uniqueTargets.push({ rep: f, siblings: [f] });
    }
  }

  const HASH_BATCH = Math.max(
    1,
    Math.min(options.hashParallel || options.parallel || 4, 16),
  );
  const pool = uniqueTargets.length >= 2
    ? new CryptoWorkerPool(HASH_BATCH)
    : undefined;
  try {
    await Promise.all(
      uniqueTargets.map(async ({ rep, siblings }) => {
        try {
          const digest = pool
            ? await pool.hashFile(rep.path, rep.size, {
              sha1: true,
              md5: false,
            })
            : await hashFileDirect(rep.path, rep.size, {
              sha1: true,
              md5: false,
            });
          if (digest.sha1) {
            const sha1Lower = digest.sha1.toLowerCase();
            for (const f of siblings) {
              f.sha1 = sha1Lower;
              if (!options.dryRun) {
                const prev = rawChecksumsForDedup[f.cacheKey];
                checksums[f.cacheKey] = {
                  ...prev,
                  sha1: sha1Lower,
                  verifiedSize: f.size,
                  ...(f.mtime !== undefined ? { verifiedMtime: f.mtime } : {}),
                };
              }
            }
          }
        } catch {
          // Ignore unreadable file
        }
      }),
    );
  } finally {
    pool?.close();
  }

  // Always include `f.size` in the grouping key so hash collisions/mismatched sizes can never pair
  const byHashKey = new Map<
    string,
    {
      algorithm: "sha1" | "md5";
      hash: string;
      size: number;
      files: ScannedFile[];
    }
  >();
  for (const f of scanned) {
    const algorithm: "sha1" | "md5" | undefined = f.sha1
      ? "sha1"
      : f.md5
      ? "md5"
      : undefined;
    const hash = f.sha1 ?? f.md5;
    if (!algorithm || !hash) continue;
    const key = `${algorithm}:${hash}:${f.size}`;
    let group = byHashKey.get(key);
    if (!group) {
      group = { algorithm, hash, size: f.size, files: [] };
      byHashKey.set(key, group);
    }
    group.files.push(f);
  }

  const duplicateGroups: DuplicateGroup[] = [];
  let totalDuplicateFiles = 0;
  let totalWastedBytes = 0;
  let reclaimedBytes = 0;
  let hardlinkedFiles = 0;
  const dryRun = Boolean(options.dryRun);
  let hardlinksUnsupported = false;

  for (const group of byHashKey.values()) {
    if (group.files.length < 2) continue;
    group.files.sort((a, b) =>
      a.relativePath < b.relativePath
        ? -1
        : a.relativePath > b.relativePath
        ? 1
        : 0
    );

    const canonical = group.files[0];
    const canonicalInodeKey = canonical.dev !== null && canonical.ino !== null
      ? `${canonical.dev}:${canonical.ino}`
      : undefined;
    // Track distinct inode clusters seen in this group so pre-hardlinked pairs (B, C sharing ino 2)
    // count as 1 wasted copy of `size` bytes (matching true disk space reclaimed!).
    const seenInodes = new Set<string>();
    if (canonicalInodeKey) seenInodes.add(canonicalInodeKey);

    const entries: DuplicateFileEntry[] = [
      {
        path: canonical.path,
        relativePath: canonical.relativePath,
        size: canonical.size,
        hardlinked: false,
      },
    ];
    let groupWasted = 0;
    let groupDeduped = 0;

    for (let i = 1; i < group.files.length; i++) {
      const dup = group.files[i];
      const inodeKey = dup.dev !== null && dup.ino !== null
        ? `${dup.dev}:${dup.ino}`
        : undefined;
      const linkedToCanonical = Boolean(
        inodeKey && canonicalInodeKey && inodeKey === canonicalInodeKey,
      );
      const isNewInodeCluster = !inodeKey || !seenInodes.has(inodeKey);
      if (inodeKey) seenInodes.add(inodeKey);

      if (!linkedToCanonical && isNewInodeCluster) {
        totalDuplicateFiles++;
        groupWasted += dup.size;
        totalWastedBytes += dup.size;
      }

      if (!linkedToCanonical && options.dedupDisk && !hardlinksUnsupported) {
        if (dryRun) {
          groupDeduped++;
          hardlinkedFiles++;
          if (isNewInodeCluster) reclaimedBytes += dup.size;
          progressLog(
            progress,
            `[Dry Run] Would hardlink duplicate: ${dup.relativePath} -> ${canonical.relativePath}`,
          );
          entries.push({
            path: dup.path,
            relativePath: dup.relativePath,
            size: dup.size,
            hardlinked: false,
          });
          continue;
        } else {
          const tmpLink = `${dup.path}.${
            crypto.randomUUID().slice(0, 8)
          }.hlink.tmp`;
          try {
            await Deno.link(canonical.path, tmpLink);
            await renameWithWindowsRetry(tmpLink, dup.path);
            // Update duplicate's cached verifiedMtime to match canonical inode's mtime
            if (
              canonical.mtime !== undefined &&
              rawChecksumsForDedup[dup.cacheKey]
            ) {
              checksums[dup.cacheKey] = {
                ...rawChecksumsForDedup[dup.cacheKey],
                verifiedSize: canonical.size,
                verifiedMtime: canonical.mtime,
              };
            }
            groupDeduped++;
            hardlinkedFiles++;
            if (isNewInodeCluster) reclaimedBytes += dup.size;
            entries.push({
              path: dup.path,
              relativePath: dup.relativePath,
              size: dup.size,
              hardlinked: true,
            });
            continue;
          } catch (err) {
            await Deno.remove(tmpLink).catch(() => {});
            const errMsg = err instanceof Error ? err.message : String(err);
            if (
              err instanceof Deno.errors.NotSupported ||
              /\b(ENOTSUP|EOPNOTSUPP)\b|Operation not supported|not supported/i
                .test(errMsg)
            ) {
              hardlinksUnsupported = true;
              progressLog(
                progress,
                yellow(
                  `Warning: Filesystem does not support hardlinks (${errMsg}); stopping --dedup-disk replacements.`,
                ),
              );
            } else {
              progressLog(
                progress,
                yellow(
                  `Warning: Could not hardlink ${dup.relativePath}: ${errMsg}`,
                ),
              );
            }
          }
        }
      }

      entries.push({
        path: dup.path,
        relativePath: dup.relativePath,
        size: dup.size,
        hardlinked: linkedToCanonical || !isNewInodeCluster,
      });
    }

    duplicateGroups.push({
      hash: group.hash,
      algorithm: group.algorithm,
      size: canonical.size,
      files: entries,
      wastedBytes: groupWasted,
      deduplicatedCount: groupDeduped,
    });
  }

  duplicateGroups.sort((a, b) =>
    b.wastedBytes - a.wastedBytes || b.size - a.size
  );

  const report: DuplicatesReport = {
    totalFilesScanned: scanned.length,
    duplicateGroups,
    totalDuplicateFiles,
    wastedBytes: totalWastedBytes,
    reclaimedBytes,
    hardlinkedFiles,
    dryRun,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== Duplicate Files Report ===")}`);
    console.log(`  Files scanned     : ${scanned.length}`);
    console.log(`  Duplicate groups  : ${duplicateGroups.length}`);
    console.log(`  Unlinked copies   : ${totalDuplicateFiles}`);
    console.log(`  Wasted disk space : ${formatBytes(totalWastedBytes)}`);
    if (options.dedupDisk) {
      console.log(
        `  ${
          dryRun ? "Would hardlink   " : "Hardlinked       "
        } : ${hardlinkedFiles} file(s) (${formatBytes(reclaimedBytes)} ${
          dryRun ? "reclaimable" : "reclaimed"
        })`,
      );
    }
    for (const grp of duplicateGroups.slice(0, 25)) {
      console.log(
        `\n  ${yellow(`${grp.algorithm}:${grp.hash.slice(0, 12)}`)} (${
          formatBytes(grp.size)
        } each, ${formatBytes(grp.wastedBytes)} wasted):`,
      );
      for (let i = 0; i < grp.files.length; i++) {
        const f = grp.files[i];
        const tag = i === 0
          ? green("[keep]")
          : f.hardlinked
          ? cyan("[link]")
          : red("[dup] ");
        console.log(`    ${tag} ${f.relativePath}`);
      }
    }
    if (duplicateGroups.length > 25) {
      console.log(
        `\n  ... and ${
          duplicateGroups.length - 25
        } more duplicate group(s) (use --json for full output).`,
      );
    }
    if (totalWastedBytes > 0 && !options.dedupDisk) {
      console.log(
        `\n  Tip: Re-run with ${
          cyan("--dedup-disk")
        } to replace duplicate copies with hardlinks.`,
      );
    }
    console.log("");
  }

  return report;
}
