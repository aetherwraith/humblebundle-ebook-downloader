import { cyan, green, red, yellow } from "@std/fmt/colors";
import { getExtractedDirPath, isExtractableArchive } from "./archives.ts";
import {
  CalibreDiffReport,
  diffAgainstCalibre,
  readCalibreLibrary,
} from "./calibre.ts";
import { normalizeCanonicalTitle } from "./canonicalDedup.ts";
import {
  getChecksumCacheKey,
  getExpectedApiHashFingerprint,
  hasExpectedHash,
  isHashVerified,
} from "./checksums.ts";
import { formatBytes, formatTime } from "./formatNumbers.ts";
import { statFilesBatched, walkExistingFiles } from "./fsWalk.ts";
import {
  compileItemFilters,
  extractLastPathSegment,
  isMigratedPlatformKey,
  normalizeBundleKey,
} from "./generic.ts";
import {
  MultiBarWrapper,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import {
  type FileHistoryRecord,
  type RunHistoryRecord,
  type SqliteCombinedSearchResult,
  unwrapChecksumsMap,
} from "./sqliteCatalog.ts";
import {
  buildAllowedCleanPaths,
  isPathAllowedForClean,
} from "./trashAndClean.ts";
import type { HumbleChoiceMonth } from "./web.ts";

import { DownloadInfo, Options, Totals } from "../types/general.ts";
import { Bundle, Checksums } from "../types/bundle.ts";

function formatIsoDate(raw?: string): string {
  if (!raw) return "";
  const d = new Date(raw);
  return isNaN(d.getTime()) ? "" : d.toISOString().split("T")[0];
}

/**
 * Checks whether a bundle matches user filters while strictly enforcing:
 * - `--bundle-key` and `--since`/`--before` dates,
 * - `--exclude` against bundle title/machine_name (so an excluded bundle title cannot be bypassed),
 * - `--publisher` independently of bundle-title text matching.
 */
export function bundleMatchesFilters(
  bundle: Bundle,
  filters: ReturnType<typeof compileItemFilters>,
): boolean {
  if (!filters.matchesBundleKey(bundle.gamekey ?? "")) return false;
  if (!filters.matchesDate(new Date(bundle.created))) return false;
  if (
    filters.matchesExclude(
      bundle.product.human_name,
      bundle.product.machine_name,
    )
  ) {
    return false;
  }

  const subproducts = bundle.subproducts ?? [];
  if (filters.hasPublisherFilter) {
    return subproducts.some((sp) =>
      filters.matchesPublisher(sp.payee?.human_name) &&
      filters.matchesText(
        bundle.product.human_name,
        bundle.product.machine_name,
        sp.human_name,
        sp.machine_name,
      )
    );
  }

  if (
    filters.matchesText(bundle.product.human_name, bundle.product.machine_name)
  ) {
    return true;
  }
  return subproducts.some((sp) =>
    filters.matchesText(sp.human_name, sp.machine_name)
  );
}

async function checkItemsExistOnDisk(
  items: DownloadInfo[],
): Promise<(DownloadInfo | null)[]> {
  if (items.length === 0) return [];
  const paths = items.map((i) => i.filePath);
  const statMap = await statFilesBatched(paths);
  const fileResults: (DownloadInfo | null)[] = items.map((item) => {
    const st = statMap.get(item.filePath);
    return st && st.isFile && st.size > 0 ? item : null;
  });

  const missingExtractables: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (!fileResults[i] && isExtractableArchive(items[i].filePath)) {
      missingExtractables.push(i);
    }
  }
  if (missingExtractables.length === 0) return fileResults;

  const extractDirs = missingExtractables.map((idx) =>
    getExtractedDirPath(items[idx].filePath)
  );
  const dirStatMap = await statFilesBatched(extractDirs);
  for (let j = 0; j < missingExtractables.length; j++) {
    const st = dirStatMap.get(extractDirs[j]);
    if (st?.isDirectory) {
      fileResults[missingExtractables[j]] = items[missingExtractables[j]];
    }
  }
  return fileResults;
}

export async function printLibraryStats(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  downloadFolder: string,
  totalBundlesCount: number,
  jsonOutput = false,
  options?: Partial<Options>,
): Promise<void> {
  if (options?.storage) {
    await printStorageReport(
      filteredBundles,
      checksums,
      downloadFolder,
      totalBundlesCount,
      jsonOutput,
    );
    return;
  }

  let totalBytes = 0;
  let downloadedBytes = 0;
  let downloadedCount = 0;
  const byFormat = new Map<string, { count: number; bytes: number }>();
  const byPublisher = new Map<string, { count: number; bytes: number }>();

  const foundItems = await checkItemsExistOnDisk(filteredBundles);
  for (let idx = 0; idx < filteredBundles.length; idx++) {
    const item = filteredBundles[idx];
    const size = item.file_size ?? 0;
    totalBytes += size;

    const fmtKey = item.structName.toUpperCase();
    const fmtEntry = byFormat.get(fmtKey) ?? { count: 0, bytes: 0 };
    fmtEntry.count++;
    fmtEntry.bytes += size;
    byFormat.set(fmtKey, fmtEntry);

    if (item.publisher) {
      const pubEntry = byPublisher.get(item.publisher) ?? {
        count: 0,
        bytes: 0,
      };
      pubEntry.count++;
      pubEntry.bytes += size;
      byPublisher.set(item.publisher, pubEntry);
    }

    if (foundItems[idx]) {
      downloadedCount++;
      downloadedBytes += size;
    }
  }

  const sortedFormats = [...byFormat.entries()].sort(
    (a, b) => b[1].count - a[1].count,
  );
  const sortedPublishers = [...byPublisher.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].bytes - a[1].bytes)
    .slice(0, 10);

  let calibreReport: CalibreDiffReport | undefined;
  let calibreError: string | undefined;
  if (options?.calibre) {
    try {
      const calibreIdx = readCalibreLibrary(options.calibre);
      calibreReport = diffAgainstCalibre(filteredBundles, calibreIdx);
    } catch (err) {
      calibreError = err instanceof Error ? err.message : String(err);
    }
  }

  if (jsonOutput) {
    writeRawStdout(
      `${
        JSON.stringify(
          {
            totalBundles: totalBundlesCount,
            matchedItems: filteredBundles.length,
            totalBytes,
            downloadedCount,
            downloadedBytes,
            missingCount: filteredBundles.length - downloadedCount,
            missingBytes: Math.max(0, totalBytes - downloadedBytes),
            formats: Object.fromEntries(sortedFormats),
            topPublishers: Object.fromEntries(sortedPublishers),
            ...(calibreReport
              ? {
                calibre: {
                  libraryDir: calibreReport.calibreLibraryDir,
                  calibreTotalBooks: calibreReport.calibreTotalBooks,
                  inCalibreCount: calibreReport.inCalibreCount,
                  missingFromCalibreCount:
                    calibreReport.missingFromCalibreCount,
                  coveragePct: calibreReport.coveragePct,
                },
              }
              : calibreError
              ? { calibreError }
              : {}),
          },
          null,
          2,
        )
      }\n`,
    );
    return;
  }

  console.log(`\n${cyan("=== Humble Bundle Library Statistics ===")}`);
  console.log(`Total Bundles:      ${yellow(totalBundlesCount.toString())}`);
  console.log(
    `Matched Items:      ${yellow(filteredBundles.length.toString())} (${
      formatBytes(totalBytes)
    })`,
  );
  console.log(
    `Downloaded Locally: ${
      green(downloadedCount.toString())
    } / ${filteredBundles.length} (${formatBytes(downloadedBytes)})`,
  );
  console.log(
    `Missing Locally:    ${
      yellow((filteredBundles.length - downloadedCount).toString())
    } (${formatBytes(Math.max(0, totalBytes - downloadedBytes))})`,
  );

  if (calibreReport) {
    console.log(`\n${cyan("--- Calibre Library Coverage ---")}`);
    console.log(
      `  Calibre Library:  ${calibreReport.calibreLibraryDir} (${calibreReport.calibreTotalBooks} total books)`,
    );
    console.log(
      `  In Calibre:       ${
        green(String(calibreReport.inCalibreCount))
      } / ${calibreReport.matchedItems} (${calibreReport.coveragePct}%)`,
    );
    console.log(
      `  Not in Calibre:   ${
        yellow(String(calibreReport.missingFromCalibreCount))
      }`,
    );
  } else if (calibreError) {
    console.log(`\n${yellow(`Calibre check error: ${calibreError}`)}`);
  }

  if (sortedFormats.length > 0) {
    console.log(`\n${cyan("--- Breakdown by Format ---")}`);
    for (const [fmt, info] of sortedFormats) {
      console.log(
        `  ${fmt.padEnd(12)} : ${info.count.toString().padStart(5)} items (${
          formatBytes(info.bytes)
        })`,
      );
    }
  }

  if (sortedPublishers.length > 0) {
    console.log(`\n${cyan("--- Top Publishers ---")}`);
    for (const [pub, info] of sortedPublishers) {
      console.log(
        `  ${pub.slice(0, 28).padEnd(28)} : ${
          info.count.toString().padStart(5)
        } items (${formatBytes(info.bytes)})`,
      );
    }
  }
  console.log("");
}

/**
 * Storage footprint audit (`stats --storage`): breaks down actual local disk usage
 * and catalog footprint by bundle, publisher, format, and potential overlap/duplicate bloat.
 */
export async function printStorageReport(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  downloadFolder: string,
  totalBundlesCount: number,
  jsonOutput = false,
): Promise<void> {
  const paths = filteredBundles.map((d) => d.filePath);
  const statMap = await statFilesBatched(paths);
  const rawChecksums = unwrapChecksumsMap(checksums);

  // Also detect `--extract-clean` extracted directories when archive file was removed
  const missingExtractables: number[] = [];
  for (let i = 0; i < filteredBundles.length; i++) {
    const st = statMap.get(filteredBundles[i].filePath);
    if (
      (!st || !st.isFile || st.size === 0) &&
      isExtractableArchive(filteredBundles[i].filePath)
    ) {
      missingExtractables.push(i);
    }
  }
  const extractDirSet = new Set<number>();
  if (missingExtractables.length > 0) {
    const extractDirs = missingExtractables.map((idx) =>
      getExtractedDirPath(filteredBundles[idx].filePath)
    );
    const dirStatMap = await statFilesBatched(extractDirs);
    for (let j = 0; j < missingExtractables.length; j++) {
      if (dirStatMap.get(extractDirs[j])?.isDirectory) {
        extractDirSet.add(missingExtractables[j]);
      }
    }
  }

  let catalogBytes = 0;
  let localBytes = 0;
  let localCount = 0;
  let embeddedCbzCount = 0;
  let duplicateHashCount = 0;
  let duplicateHashBytes = 0;
  let hardlinkedCount = 0;
  const seenContentHashes = new Set<string>();
  const seenInodes = new Set<string>();
  const byBundle = new Map<
    string,
    { count: number; localCount: number; bytes: number; localBytes: number }
  >();
  const byPublisher = new Map<
    string,
    { count: number; localBytes: number; bytes: number }
  >();
  const byFormat = new Map<
    string,
    { count: number; localBytes: number; bytes: number }
  >();

  for (let idx = 0; idx < filteredBundles.length; idx++) {
    const item = filteredBundles[idx];
    const apiSize = item.file_size ?? 0;
    catalogBytes += apiSize;
    const st = statMap.get(item.filePath);
    const isExtractedDir = extractDirSet.has(idx);
    const onDiskSize = st?.isFile ? st.size : (isExtractedDir ? apiSize : 0);

    // Avoid double-counting hardlinked files (same dev + ino) in true physical disk usage
    let physicalContribution = onDiskSize;
    if (st?.isFile && st.ino !== null && st.dev !== null && st.ino > 0) {
      const inodeKey = `${st.dev}:${st.ino}`;
      if (seenInodes.has(inodeKey)) {
        physicalContribution = 0;
        hardlinkedCount++;
      } else {
        seenInodes.add(inodeKey);
      }
    }

    if (onDiskSize > 0) {
      localCount++;
      localBytes += physicalContribution;
    }

    const ck = getChecksumCacheKey(
      item.filePath,
      item.fileName,
      downloadFolder,
    );
    const cached = rawChecksums[ck];
    if (cached?.embeddedComicInfo) embeddedCbzCount++;

    const hashId = (cached?.sha1 || item.sha1 || cached?.md5 || item.md5 || "")
      .trim()
      .toLowerCase();
    if (hashId && physicalContribution > 0) {
      if (seenContentHashes.has(hashId)) {
        duplicateHashCount++;
        duplicateHashBytes += physicalContribution;
      } else {
        seenContentHashes.add(hashId);
      }
    }

    const bKey = item.bundle || item.gameKey;
    const bEnt = byBundle.get(bKey) ?? {
      count: 0,
      localCount: 0,
      bytes: 0,
      localBytes: 0,
    };
    bEnt.count++;
    bEnt.bytes += apiSize;
    if (onDiskSize > 0) {
      bEnt.localCount++;
      bEnt.localBytes += physicalContribution;
    }
    byBundle.set(bKey, bEnt);

    const pKey = item.publisher || "Unknown Publisher";
    const pEnt = byPublisher.get(pKey) ?? { count: 0, localBytes: 0, bytes: 0 };
    pEnt.count++;
    pEnt.bytes += apiSize;
    pEnt.localBytes += physicalContribution;
    byPublisher.set(pKey, pEnt);

    const fKey = item.structName.toUpperCase();
    const fEnt = byFormat.get(fKey) ?? { count: 0, localBytes: 0, bytes: 0 };
    fEnt.count++;
    fEnt.bytes += apiSize;
    fEnt.localBytes += physicalContribution;
    byFormat.set(fKey, fEnt);
  }

  const topBundles = [...byBundle.entries()]
    .sort((a, b) =>
      (b[1].localBytes || b[1].bytes) - (a[1].localBytes || a[1].bytes)
    )
    .slice(0, 15);
  const topPublishers = [...byPublisher.entries()]
    .sort((a, b) =>
      (b[1].localBytes || b[1].bytes) - (a[1].localBytes || a[1].bytes)
    )
    .slice(0, 10);
  const sortedFormats = [...byFormat.entries()].sort(
    (a, b) => (b[1].localBytes || b[1].bytes) - (a[1].localBytes || a[1].bytes),
  );

  if (jsonOutput) {
    writeRawStdout(
      `${
        JSON.stringify(
          {
            totalBundles: totalBundlesCount,
            matchedItems: filteredBundles.length,
            localCount,
            catalogBytes,
            localBytes,
            hardlinkedCount,
            embeddedCbzCount,
            duplicateHashCount,
            duplicateHashBytes,
            formats: Object.fromEntries(sortedFormats),
            topBundles: Object.fromEntries(topBundles),
            topPublishers: Object.fromEntries(topPublishers),
          },
          null,
          2,
        )
      }\n`,
    );
    return;
  }

  console.log(`\n${cyan("=== Storage Footprint Audit ===")}`);
  console.log(
    `  Local Disk Footprint: ${
      green(formatBytes(localBytes))
    } (${localCount}/${filteredBundles.length} items on disk)`,
  );
  console.log(
    `  Full Catalog Size:    ${
      yellow(formatBytes(catalogBytes))
    } across ${totalBundlesCount} bundles`,
  );
  if (hardlinkedCount > 0) {
    console.log(
      `  Hardlinked Files:     ${
        green(String(hardlinkedCount))
      } (zero extra disk space)`,
    );
  }
  if (embeddedCbzCount > 0) {
    console.log(`  Embedded ComicInfo:   ${embeddedCbzCount} CBZ archive(s)`);
  }
  if (duplicateHashCount > 0) {
    console.log(
      `  Cross-Bundle Overlap: ${
        yellow(String(duplicateHashCount))
      } duplicate file(s) (${
        formatBytes(duplicateHashBytes)
      }; run \`duplicates --dedup-disk\`)`,
    );
  }

  if (sortedFormats.length > 0) {
    console.log(`\n${cyan("--- Storage by Format ---")}`);
    for (const [fmt, info] of sortedFormats) {
      console.log(
        `  ${fmt.padEnd(12)} : ${
          formatBytes(info.localBytes).padStart(10)
        } on disk / ${
          formatBytes(info.bytes).padStart(10)
        } catalog (${info.count} items)`,
      );
    }
  }

  if (topBundles.length > 0) {
    console.log(`\n${cyan("--- Largest Bundles ---")}`);
    for (const [name, info] of topBundles) {
      console.log(
        `  ${name.slice(0, 38).padEnd(38)} : ${
          formatBytes(info.localBytes || info.bytes).padStart(10)
        } (${info.localCount}/${info.count} local)`,
      );
    }
  }

  if (topPublishers.length > 0) {
    console.log(`\n${cyan("--- Largest Publishers ---")}`);
    for (const [pub, info] of topPublishers) {
      console.log(
        `  ${pub.slice(0, 30).padEnd(30)} : ${
          formatBytes(info.localBytes || info.bytes).padStart(10)
        } (${info.count} items)`,
      );
    }
  }
  console.log("");
}

/**
 * Prints recent command run history from SQLite `run_history` (`history` command).
 */
export function printRunHistory(
  records: RunHistoryRecord[],
  jsonOutput = false,
): void {
  if (jsonOutput) {
    writeRawStdout(`${JSON.stringify(records, null, 2)}\n`);
    return;
  }
  console.log(`\n${cyan(`=== Recent Run History (${records.length}) ===`)}`);
  if (records.length === 0) {
    console.log("  No recorded runs yet.\n");
    return;
  }
  for (const r of records) {
    const status = r.exitCode === 0
      ? green("OK  ")
      : red(`E${String(r.exitCode).padEnd(3)}`);
    const when = r.startedAt.replace("T", " ").slice(0, 19);
    const dur = formatTime(r.durationMs / 1000);
    const bytes = r.downloadedBytes > 0
      ? ` (${formatBytes(r.downloadedBytes)})`
      : "";
    const failedStr = r.failed > 0 ? ` | ${red(`${r.failed} failed`)}` : "";
    console.log(
      `  ${when} | ${status} | ${r.command.padEnd(14)} | ${dur.padStart(6)} | ${
        String(r.downloaded).padStart(5)
      } items${bytes}${failedStr}`,
    );
  }
  console.log("");
}

/**
 * Formats fast SQLite FTS5 `searchAll` output (`items_fts` + `unredeemed_keys_fts`)
 * with the same shape as `printSearchResults`.
 */
export function printSqliteSearchResults(
  result: SqliteCombinedSearchResult,
  query: string,
  jsonOutput = false,
): void {
  const combined: SearchResultEntry[] = [
    ...result.items.map((i) => ({
      kind: "download" as const,
      bundle: i.bundleTitle,
      gameKey: i.gamekey,
      date: formatIsoDate(i.created),
      ...(i.itemIndex !== undefined ? { itemIndex: i.itemIndex } : {}),
      product: i.name,
      platforms: i.platform ? i.platform.split(",").filter(Boolean) : [],
      formats: i.formats ? i.formats.split(",").filter(Boolean) : [],
      bytes: i.fileSize,
    })),
    ...result.keys.map((k) => ({
      kind: "key" as const,
      bundle: k.bundleTitle,
      gameKey: k.gamekey,
      date: formatIsoDate(k.created),
      product: k.keyName,
      platforms: [k.platform || "key"],
      formats: [],
      bytes: 0,
    })),
  ];

  if (jsonOutput) {
    writeRawStdout(`${JSON.stringify(combined, null, 2)}\n`);
    return;
  }

  console.log(
    `\n${
      cyan(
        `=== Search Results${
          query ? ` for "${query}"` : ""
        } (${combined.length}) ===`,
      )
    }`,
  );
  if (combined.length === 0) {
    console.log("  No matching products or keys found.\n");
    return;
  }
  for (let i = 0; i < combined.length; i++) {
    const r = combined[i];
    const rawTag = r.kind === "key" ? "[KEY]" : `#${r.itemIndex ?? i + 1}`;
    const paddedTag = r.kind === "key"
      ? yellow(rawTag.padEnd(6))
      : green(rawTag.padEnd(6));
    const detail = r.kind === "key"
      ? "unredeemed key"
      : `${r.formats.join(", ") || r.platforms.join(", ")} | ${
        formatBytes(r.bytes)
      }`;
    console.log(
      `  ${paddedTag} | ${r.product} (${detail}) — ${r.bundle} [${r.gameKey}]`,
    );
  }
  console.log("");
}

export function isUnmigratedLegacyBundle(bundle: Bundle): boolean {
  return Boolean(bundle.gamekey) && !isMigratedPlatformKey(bundle.gamekey);
}

export function extractUnredeemedKeyNames(bundle: Bundle): string[] {
  const rawTpkds = bundle.product.empty_tpkds as unknown;
  const keyLabels: string[] = [];
  if (Array.isArray(rawTpkds)) {
    for (const entry of rawTpkds) {
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        if (!rec.redeemed_key_val) {
          keyLabels.push(
            String(rec.human_name ?? rec.machine_name ?? "Unredeemed Key"),
          );
        }
      }
    }
  } else if (rawTpkds && typeof rawTpkds === "object") {
    for (const [k, v] of Object.entries(rawTpkds as Record<string, unknown>)) {
      if (Array.isArray(v) && v.length > 0) {
        keyLabels.push(`${k} (${v.length})`);
      } else if (v && typeof v === "object") {
        keyLabels.push(k);
      }
    }
  }
  return keyLabels;
}

export async function printBundlesList(
  bundles: Bundle[],
  filteredBundles: DownloadInfo[],
  _checksums: Record<string, Checksums>,
  _downloadFolder: string,
  jsonOutput = false,
  options?: Partial<Options>,
): Promise<void> {
  const filters = options ? compileItemFilters(options) : undefined;
  let visibleBundles = filters
    ? bundles.filter((b) => bundleMatchesFilters(b, filters))
    : bundles;

  let calibreMissingByGameKey: Map<string, number> | undefined;
  if (options?.notInCalibre) {
    try {
      const calibreIdx = readCalibreLibrary(options.notInCalibre);
      const diff = diffAgainstCalibre(filteredBundles, calibreIdx);
      calibreMissingByGameKey = diff.bundlesMissingItems;
      visibleBundles = visibleBundles.filter((b) =>
        (calibreMissingByGameKey!.get(b.gamekey) ?? 0) > 0
      );
    } catch (err) {
      const msg = `Could not read Calibre library at ${options.notInCalibre}: ${
        err instanceof Error ? err.message : String(err)
      }`;
      if (jsonOutput) {
        writeRawStdout(`${JSON.stringify({ error: msg }, null, 2)}\n`);
      } else {
        console.error(red(`Error: ${msg}`));
      }
      return;
    }
  }

  const selectedFields = options?.field?.filter(Boolean) ?? [];
  // Skip thousands of disk `stat()` calls when `--field` doesn't request `downloaded`
  const needsDiskCheck = selectedFields.length === 0 ||
    selectedFields.includes("downloaded");

  const byGameKey = new Map<
    string,
    { total: number; downloaded: number; bytes: number }
  >();

  const foundItems = needsDiskCheck
    ? await checkItemsExistOnDisk(filteredBundles)
    : undefined;
  for (let idx = 0; idx < filteredBundles.length; idx++) {
    const item = filteredBundles[idx];
    const entry = byGameKey.get(item.gameKey) ?? {
      total: 0,
      downloaded: 0,
      bytes: 0,
    };
    entry.total++;
    entry.bytes += item.file_size ?? 0;
    if (foundItems?.[idx]) {
      entry.downloaded++;
    }
    byGameKey.set(item.gameKey, entry);
  }

  const rows = visibleBundles.map((b) => {
    const stats = byGameKey.get(b.gamekey) ?? {
      total: 0,
      downloaded: 0,
      bytes: 0,
    };
    const unredeemedKeys = extractUnredeemedKeyNames(b);
    const claimed = (b.choices_remaining ?? 0) === 0 &&
      unredeemedKeys.length === 0;
    return {
      date: formatIsoDate(b.created),
      gameKey: b.gamekey,
      name: b.product.human_name,
      downloaded: stats.downloaded,
      total: stats.total,
      bytes: stats.bytes,
      choicesRemaining: b.choices_remaining ?? 0,
      claimed,
      unmigratedLegacy: isUnmigratedLegacyBundle(b),
      ...(calibreMissingByGameKey
        ? { missingFromCalibre: calibreMissingByGameKey.get(b.gamekey) ?? 0 }
        : {}),
    };
  });

  if (selectedFields.length > 0) {
    const mapField = (
      row: (typeof rows)[number],
      field: string,
    ): string | number | boolean => {
      switch (field) {
        case "key":
          return row.gameKey;
        case "name":
          return row.name;
        case "date":
          return row.date;
        case "size":
          return row.bytes;
        case "downloaded":
          return row.downloaded;
        case "total":
          return row.total;
        case "claimed":
          return row.claimed;
        case "legacy":
          return row.unmigratedLegacy;
        default:
          return "";
      }
    };

    if (jsonOutput) {
      const projected = rows.map((row) =>
        Object.fromEntries(selectedFields.map((f) => [f, mapField(row, f)]))
      );
      writeRawStdout(`${JSON.stringify(projected, null, 2)}\n`);
      return;
    }

    for (const row of rows) {
      if (selectedFields.length === 1) {
        const val = mapField(row, selectedFields[0]);
        writeRawStdout(
          `${
            selectedFields[0] === "claimed" || selectedFields[0] === "legacy"
              ? (val ? "yes" : "no")
              : String(val)
          }\n`,
        );
      } else {
        const cells = selectedFields.map((f) => {
          const val = mapField(row, f);
          const str = f === "claimed" || f === "legacy"
            ? (val ? "yes" : "no")
            : String(val);
          return /[",\r\n]/.test(str) ? `"${str.replaceAll('"', '""')}"` : str;
        });
        writeRawStdout(`${cells.join(",")}\n`);
      }
    }
    return;
  }

  if (jsonOutput) {
    writeRawStdout(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }

  console.log(`\n${cyan(`=== Purchased Bundles (${rows.length}) ===`)}`);
  for (const r of rows) {
    const statusStr = `${r.downloaded}/${r.total}`.padStart(7);
    const statusColor = r.total > 0 && r.downloaded === r.total
      ? green
      : yellow;
    const choiceBadge = r.choicesRemaining > 0
      ? ` ${yellow(`[${r.choicesRemaining} choice(s) left]`)}`
      : "";
    const legacyBadge = r.unmigratedLegacy
      ? ` ${cyan("[Unmigrated Legacy]")}`
      : "";
    const calibreBadge =
      "missingFromCalibre" in r && typeof r.missingFromCalibre === "number"
        ? ` ${yellow(`[${r.missingFromCalibre} not in Calibre]`)}`
        : "";
    console.log(
      `  ${r.date} | ${r.gameKey.padEnd(16)} | ${statusColor(statusStr)} (${
        formatBytes(r.bytes).padStart(9)
      }) | ${r.name}${choiceBadge}${legacyBadge}${calibreBadge}`,
    );
  }
  console.log("");
}

export interface BundleDetailItem {
  index: number;
  name: string;
  machineName: string;
  publisher?: string;
  platforms: string[];
  formats: string[];
  totalBytes: number;
  downloadedFiles: number;
  matchedFiles: number;
}

export interface BundleDetailsReport {
  date: string;
  gameKey: string;
  name: string;
  totalBytes: number;
  unmigratedLegacy: boolean;
  items: BundleDetailItem[];
  unredeemedKeys: string[];
}

export async function printBundleDetails(
  bundles: Bundle[],
  filteredBundles: DownloadInfo[],
  jsonOutput = false,
  options?: Partial<Options>,
  positionalTarget?: string,
): Promise<boolean> {
  const rawTarget = positionalTarget?.trim() ||
    options?.bundleKey?.[0]?.trim() ||
    "";
  if (!rawTarget) {
    const msg =
      "Please specify a bundle key, URL, or title (e.g. `details <gamekey>` or `-k <gamekey>`).";
    if (jsonOutput) {
      writeRawStdout(`${JSON.stringify({ error: msg }, null, 2)}\n`);
    } else {
      console.error(red(`Error: ${msg}`));
    }
    return false;
  }

  const normalizedKey = normalizeBundleKey(rawTarget).toLowerCase();
  const bareNormalizedKey = normalizedKey.startsWith("group/")
    ? normalizedKey.slice(6)
    : normalizedKey;
  const lowerTarget = rawTarget.toLowerCase();

  let matched = bundles.filter((b) => {
    const bk = b.gamekey.toLowerCase();
    const bareBk = bk.startsWith("group/") ? bk.slice(6) : bk;
    return (
      (normalizedKey && bk === normalizedKey) ||
      (bareNormalizedKey && bareBk === bareNormalizedKey) ||
      bk === lowerTarget
    );
  });
  if (matched.length === 0) {
    matched = bundles.filter((b) => {
      const bk = b.gamekey.toLowerCase();
      const bareBk = bk.startsWith("group/") ? bk.slice(6) : bk;
      return (
        (normalizedKey.length > 0 &&
          (bk.startsWith(normalizedKey) ||
            bareBk.startsWith(bareNormalizedKey))) ||
        b.product.human_name.toLowerCase().includes(lowerTarget)
      );
    });
  }

  if (matched.length === 0) {
    const msg = `No bundle found matching "${rawTarget}".`;
    if (jsonOutput) {
      writeRawStdout(`${JSON.stringify({ error: msg }, null, 2)}\n`);
    } else {
      console.error(red(`Error: ${msg}`));
    }
    return false;
  }

  // Only stat items belonging to the matched bundle(s), not the entire library
  const matchedKeySet = new Set(matched.map((b) => b.gamekey.toLowerCase()));
  const matchedDownloads = filteredBundles.filter((dl) =>
    matchedKeySet.has(dl.gameKey.toLowerCase())
  );
  const foundItems = await checkItemsExistOnDisk(matchedDownloads);
  const statusBySub = new Map<
    string,
    { matched: number; downloaded: number }
  >();
  for (let i = 0; i < matchedDownloads.length; i++) {
    const dl = matchedDownloads[i];
    const key = `${dl.gameKey.toLowerCase()}::${dl.machineName.toLowerCase()}`;
    const entry = statusBySub.get(key) ?? { matched: 0, downloaded: 0 };
    entry.matched++;
    if (foundItems[i]) entry.downloaded++;
    statusBySub.set(key, entry);
  }

  const reports: BundleDetailsReport[] = matched.map((bundle) => {
    let bundleTotalBytes = 0;

    const items: BundleDetailItem[] = (bundle.subproducts ?? []).map(
      (sp, idx) => {
        const platforms = new Set<string>();
        const formats = new Set<string>();
        let itemBytes = 0;
        for (const dl of sp.downloads ?? []) {
          platforms.add(dl.platform);
          for (const st of dl.download_struct ?? []) {
            if (st.name) formats.add(st.name);
            itemBytes += st.file_size ?? 0;
          }
        }
        bundleTotalBytes += itemBytes;
        const stKey =
          `${bundle.gamekey.toLowerCase()}::${sp.machine_name.toLowerCase()}`;
        const local = statusBySub.get(stKey) ?? { matched: 0, downloaded: 0 };
        return {
          index: idx + 1,
          name: sp.human_name,
          machineName: sp.machine_name,
          ...(sp.payee?.human_name ? { publisher: sp.payee.human_name } : {}),
          platforms: [...platforms],
          formats: [...formats],
          totalBytes: itemBytes,
          downloadedFiles: local.downloaded,
          matchedFiles: local.matched,
        };
      },
    );

    return {
      date: formatIsoDate(bundle.created),
      gameKey: bundle.gamekey,
      name: bundle.product.human_name,
      totalBytes: bundleTotalBytes,
      unmigratedLegacy: isUnmigratedLegacyBundle(bundle),
      items,
      unredeemedKeys: extractUnredeemedKeyNames(bundle),
    };
  });

  if (jsonOutput) {
    writeRawStdout(
      `${
        JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2)
      }\n`,
    );
    return true;
  }

  for (const r of reports) {
    console.log(`\n${cyan(`=== ${r.name} ===`)}`);
    console.log(
      `  Key: ${r.gameKey} | Date: ${r.date || "unknown"} | Total size: ${
        formatBytes(r.totalBytes)
      }${r.unmigratedLegacy ? ` ${cyan("[Unmigrated Legacy]")}` : ""}`,
    );
    if (r.items.length === 0) {
      console.log("  (No downloadable items)");
    } else {
      for (const item of r.items) {
        const idxStr = `#${item.index}`.padStart(4);
        const fmtStr = item.formats.length > 0
          ? item.formats.join(", ")
          : item.platforms.join(", ") || "none";
        const dlBadge = item.matchedFiles > 0
          ? (item.downloadedFiles === item.matchedFiles
            ? green(`[${item.downloadedFiles}/${item.matchedFiles}]`)
            : yellow(`[${item.downloadedFiles}/${item.matchedFiles}]`))
          : "[0/0]";
        console.log(
          `  ${idxStr} | ${dlBadge} | ${
            formatBytes(item.totalBytes).padStart(9)
          } | ${item.name} (${fmtStr})`,
        );
      }
    }
    if (r.unredeemedKeys.length > 0) {
      console.log(
        `  Unredeemed keys (${r.unredeemedKeys.length}): ${
          r.unredeemedKeys.join(", ")
        }`,
      );
    }
  }
  console.log("");
  return true;
}

export interface SearchResultEntry {
  kind: "download" | "key";
  bundle: string;
  gameKey: string;
  date: string;
  itemIndex?: number;
  product: string;
  platforms: string[];
  formats: string[];
  bytes: number;
}

export function buildSearchResults(
  bundles: Bundle[],
  query: string,
  options?: Partial<Options>,
): SearchResultEntry[] {
  const filters = options
    ? compileItemFilters({ ...options, filter: undefined })
    : undefined;
  const keywords = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matchesKeywords = (...fields: (string | undefined)[]): boolean => {
    if (keywords.length === 0) return true;
    const haystack = fields.filter(Boolean).join(" ").toLowerCase();
    return keywords.every((kw) => haystack.includes(kw));
  };

  const results: SearchResultEntry[] = [];
  for (const b of bundles) {
    if (filters && !filters.matchesBundleKey(b.gamekey ?? "")) continue;
    const createdDate = new Date(b.created);
    if (filters && !filters.matchesDate(createdDate)) continue;
    const date = formatIsoDate(b.created);

    for (let idx = 0; idx < (b.subproducts ?? []).length; idx++) {
      const sp = b.subproducts[idx];
      if (filters && !filters.matchesPublisher(sp.payee?.human_name)) continue;
      const platforms = new Set<string>();
      const formats = new Set<string>();
      const filenames: string[] = [];
      let bytes = 0;
      for (const dl of sp.downloads ?? []) {
        platforms.add(dl.platform);
        for (const st of dl.download_struct ?? []) {
          if (st.name) formats.add(st.name);
          if (st.url?.web) filenames.push(extractLastPathSegment(st.url.web));
          bytes += st.file_size ?? 0;
        }
      }
      if (
        filters &&
        !filters.matchesText(
          b.product.human_name,
          sp.human_name,
          sp.machine_name,
        )
      ) {
        continue;
      }
      if (
        matchesKeywords(
          b.product.human_name,
          sp.human_name,
          sp.machine_name,
          sp.payee?.human_name,
          ...filenames,
        )
      ) {
        results.push({
          kind: "download",
          bundle: b.product.human_name,
          gameKey: b.gamekey,
          date,
          itemIndex: idx + 1,
          product: sp.human_name,
          platforms: [...platforms],
          formats: [...formats],
          bytes,
        });
      }
    }

    for (const keyTitle of extractUnredeemedKeyNames(b)) {
      if (
        filters &&
        !filters.matchesText(b.product.human_name, keyTitle)
      ) {
        continue;
      }
      if (matchesKeywords(b.product.human_name, keyTitle)) {
        results.push({
          kind: "key",
          bundle: b.product.human_name,
          gameKey: b.gamekey,
          date,
          product: keyTitle,
          platforms: ["key"],
          formats: [],
          bytes: 0,
        });
      }
    }
  }
  return results;
}

export function printSearchResults(
  bundles: Bundle[],
  query: string,
  jsonOutput = false,
  options?: Partial<Options>,
): void {
  const results = buildSearchResults(bundles, query, options);
  if (jsonOutput) {
    writeRawStdout(`${JSON.stringify(results, null, 2)}\n`);
    return;
  }

  console.log(
    `\n${
      cyan(
        `=== Search Results${
          query ? ` for "${query}"` : ""
        } (${results.length}) ===`,
      )
    }`,
  );
  if (results.length === 0) {
    console.log("  No matching products or keys found.\n");
    return;
  }
  for (const r of results) {
    const rawTag = r.kind === "key" ? "[KEY]" : `#${r.itemIndex ?? 0}`;
    const paddedTag = r.kind === "key"
      ? yellow(rawTag.padEnd(6))
      : green(rawTag.padEnd(6));
    const detail = r.kind === "key"
      ? "unredeemed key"
      : `${r.formats.join(", ") || r.platforms.join(", ")} | ${
        formatBytes(r.bytes)
      }`;
    console.log(
      `  ${paddedTag} | ${r.product} (${detail}) — ${r.bundle} [${r.gameKey}]`,
    );
  }
  console.log("");
}

export function printHumbleChoices(
  choice: HumbleChoiceMonth,
  jsonOutput = false,
): void {
  if (jsonOutput) {
    writeRawStdout(`${JSON.stringify(choice, null, 2)}\n`);
    return;
  }

  console.log(
    `\n${
      cyan(
        `=== Humble Choice (${choice.period}) — ${choice.products.length} title(s) ===`,
      )
    }`,
  );
  if (choice.products.length === 0) {
    console.log("  No titles found for this period.");
  } else {
    for (let i = 0; i < choice.products.length; i++) {
      const p = choice.products[i];
      const meta = [
        p.publisher,
        p.deliveryMethods?.length ? p.deliveryMethods.join(", ") : undefined,
      ]
        .filter(Boolean)
        .join(" | ");
      console.log(
        `  ${String(i + 1).padStart(2)}. ${p.title}${meta ? ` (${meta})` : ""}`,
      );
    }
  }
  console.log(
    `\n  Keys and reveal state: https://www.humblebundle.com/home/keys\n`,
  );
}

export interface UnclaimedReport {
  unclaimedChoices: {
    date: string;
    gameKey: string;
    bundle: string;
    choicesRemaining: number;
    totalChoices: number;
    choiceUrl?: string;
  }[];
  unredeemedKeys: {
    date: string;
    gameKey: string;
    bundle: string;
    keyCount: number;
    items: string[];
  }[];
  externalLinks: {
    bundle: string;
    gameKey: string;
    product: string;
    label: string;
    url: string;
  }[];
  unmigratedLegacy: {
    date: string;
    gameKey: string;
    bundle: string;
    itemCount: number;
  }[];
}

export function buildUnclaimedReport(
  bundles: Bundle[],
  options?: Partial<Options>,
): UnclaimedReport {
  const filters = options ? compileItemFilters(options) : undefined;
  const unclaimedChoices: UnclaimedReport["unclaimedChoices"] = [];
  const unredeemedKeys: UnclaimedReport["unredeemedKeys"] = [];
  const externalLinks: UnclaimedReport["externalLinks"] = [];
  const unmigratedLegacy: UnclaimedReport["unmigratedLegacy"] = [];

  for (const b of bundles) {
    if (filters && !bundleMatchesFilters(b, filters)) continue;
    const dateStr = formatIsoDate(b.created);

    if (isUnmigratedLegacyBundle(b)) {
      unmigratedLegacy.push({
        date: dateStr,
        gameKey: b.gamekey,
        bundle: b.product.human_name,
        itemCount: b.subproducts?.length ?? 0,
      });
    }

    if ((b.choices_remaining ?? 0) > 0) {
      unclaimedChoices.push({
        date: dateStr,
        gameKey: b.gamekey,
        bundle: b.product.human_name,
        choicesRemaining: b.choices_remaining,
        totalChoices: b.total_choices ?? b.choices_remaining,
        choiceUrl: b.product.choice_url
          ? `https://www.humblebundle.com/membership/${b.product.choice_url}`
          : `https://www.humblebundle.com/downloads?key=${b.gamekey}`,
      });
    }

    const keyLabels = extractUnredeemedKeyNames(b);
    if (keyLabels.length > 0) {
      unredeemedKeys.push({
        date: dateStr,
        gameKey: b.gamekey,
        bundle: b.product.human_name,
        keyCount: keyLabels.length,
        items: keyLabels,
      });
    }

    for (const sp of b.subproducts ?? []) {
      for (const dl of sp.downloads ?? []) {
        for (const st of dl.download_struct ?? []) {
          if (st.external_link && !st.url?.web) {
            externalLinks.push({
              bundle: b.product.human_name,
              gameKey: b.gamekey,
              product: sp.human_name,
              label: st.name ?? dl.platform,
              url: st.external_link,
            });
          }
        }
      }
    }
  }

  return { unclaimedChoices, unredeemedKeys, externalLinks, unmigratedLegacy };
}

export function printUnclaimedReport(
  bundles: Bundle[],
  jsonOutput = false,
  options?: Partial<Options>,
): void {
  const report = buildUnclaimedReport(bundles, options);
  if (jsonOutput) {
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  console.log(`\n${cyan("=== Unclaimed Choices, Keys & External Links ===")}`);
  console.log(
    `Unclaimed Choice Bundles: ${
      yellow(report.unclaimedChoices.length.toString())
    }`,
  );
  for (const c of report.unclaimedChoices) {
    console.log(
      `  ${c.date} | ${c.gameKey.padEnd(16)} | ${
        yellow(`${c.choicesRemaining}/${c.totalChoices} left`)
      } | ${c.bundle}`,
    );
  }

  console.log(
    `Bundles w/ Unused Keys:   ${
      yellow(report.unredeemedKeys.length.toString())
    }`,
  );
  for (const k of report.unredeemedKeys) {
    console.log(
      `  ${k.date} | ${k.gameKey.padEnd(16)} | ${
        yellow(`${k.keyCount} key(s)`)
      } | ${k.bundle}: ${k.items.slice(0, 5).join(", ")}${
        k.items.length > 5 ? "..." : ""
      }`,
    );
  }

  console.log(
    `External-Only Downloads:  ${
      yellow(report.externalLinks.length.toString())
    }`,
  );
  for (const ext of report.externalLinks) {
    console.log(
      `  ${
        ext.gameKey.padEnd(16)
      } | ${ext.product} (${ext.label}) -> ${ext.url}`,
    );
  }

  console.log(
    `Unmigrated Legacy Orders: ${
      yellow(report.unmigratedLegacy.length.toString())
    }`,
  );
  for (const leg of report.unmigratedLegacy) {
    console.log(
      `  ${leg.date} | ${leg.gameKey.padEnd(16)} | ${
        cyan(`${leg.itemCount} item(s)`)
      } | ${leg.bundle}`,
    );
  }
  console.log("");
}

export interface DiffReport {
  newBundles: { date: string; gameKey: string; name: string }[];
  newlyMigratedBundles: { date: string; gameKey: string; name: string }[];
  newDownloads: { bundle: string; fileName: string; filePath: string }[];
  changedDownloads: { bundle: string; fileName: string; filePath: string }[];
  removedFiles: string[];
  pendingBytes?: number;
}

export async function computeAndPrintDiff(
  previousBundles: Bundle[],
  currentBundles: Bundle[],
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  progress?: MultiBarWrapper,
): Promise<DiffReport> {
  const filters = compileItemFilters(options);
  const prevKeys = new Set(previousBundles.map((b) => b.gamekey));
  const prevLegacyTitles = new Set(
    previousBundles
      .filter((b) => isUnmigratedLegacyBundle(b))
      .map((b) => b.product.human_name.toLowerCase()),
  );

  const newBundles: DiffReport["newBundles"] = [];
  const newlyMigratedBundles: DiffReport["newlyMigratedBundles"] = [];

  for (const b of currentBundles) {
    if (!b.gamekey || prevKeys.has(b.gamekey)) continue;
    if (!bundleMatchesFilters(b, filters)) continue;
    const row = {
      date: formatIsoDate(b.created),
      gameKey: b.gamekey,
      name: b.product.human_name,
    };
    if (
      !isUnmigratedLegacyBundle(b) &&
      prevLegacyTitles.has(b.product.human_name.toLowerCase())
    ) {
      newlyMigratedBundles.push(row);
    } else {
      newBundles.push(row);
    }
  }

  const newDownloads: DiffReport["newDownloads"] = [];
  const changedDownloads: DiffReport["changedDownloads"] = [];

  const existingItems = await checkItemsExistOnDisk(filteredBundles);
  let pendingBytes = 0;
  for (let i = 0; i < filteredBundles.length; i++) {
    const item = filteredBundles[i];
    if (!existingItems[i]) {
      pendingBytes += item.file_size ?? 0;
      newDownloads.push({
        bundle: item.bundle,
        fileName: item.fileName,
        filePath: item.filePath,
      });
      continue;
    }

    const cacheKey = getChecksumCacheKey(
      item.filePath,
      item.fileName,
      options.downloadFolder,
    );
    const cached = unwrapChecksumsMap(checksums)[cacheKey];
    if (cached && hasExpectedHash(item)) {
      const expectedFp = getExpectedApiHashFingerprint(item);
      const isEmbeddedCbz = cached.embeddedComicInfo === true &&
        (!cached.originalApiHash || cached.originalApiHash === expectedFp);
      const skipRecordedMismatch = Boolean(
        !options.strictChecksums &&
          cached.hashErrors &&
          cached.hashErrors > 0 &&
          cached.acceptedApiMismatch !== false &&
          (!cached.failedApiHash || cached.failedApiHash === expectedFp),
      );
      const hashChanged = !isEmbeddedCbz &&
        !skipRecordedMismatch &&
        !isHashVerified(item, cached);
      if (hashChanged) {
        pendingBytes += item.file_size ?? 0;
        changedDownloads.push({
          bundle: item.bundle,
          fileName: item.fileName,
          filePath: item.filePath,
        });
      }
    }
  }

  const removedFiles: string[] = [];
  if (!filters.hasSubsetFilter) {
    const { allowedPaths, extractedDirs } = buildAllowedCleanPaths(
      filteredBundles,
      options,
    );
    try {
      for await (
        const file of walkExistingFiles(options, true, extractedDirs)
      ) {
        if (
          !isPathAllowedForClean(file.path, allowedPaths, extractedDirs)
        ) {
          removedFiles.push(file.path);
        }
      }
    } catch {
      // Download folder may not exist yet
    }
  }

  const report: DiffReport = {
    newBundles,
    newlyMigratedBundles,
    newDownloads,
    changedDownloads,
    removedFiles,
    pendingBytes,
  };

  const log = (msg: string) => progressLog(progress, msg);

  if (options.json) {
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
    return report;
  }

  log(`\n${cyan("=== Library Diff Summary ===")}`);
  log(`New Bundles:            ${yellow(newBundles.length.toString())}`);
  for (const b of newBundles.slice(0, 10)) {
    log(`  + ${b.date} | ${b.gameKey} | ${b.name}`);
  }
  if (newBundles.length > 10) {
    log(`  ... and ${newBundles.length - 10} more`);
  }

  log(
    `Newly Migrated Legacy:  ${yellow(newlyMigratedBundles.length.toString())}`,
  );
  for (const b of newlyMigratedBundles.slice(0, 10)) {
    log(`  ~ ${b.date} | ${b.gameKey} | ${b.name}`);
  }

  log(`New Files to Download:  ${green(newDownloads.length.toString())}`);
  log(`Changed Hashes/Files:   ${yellow(changedDownloads.length.toString())}`);
  if (pendingBytes > 0) {
    log(`Pending Transfer Size:  ${cyan(formatBytes(pendingBytes))}`);
  }
  for (const c of changedDownloads.slice(0, 10)) {
    log(`  ! ${c.fileName} (${c.bundle})`);
  }
  log(
    `${options.backupReplaced ? "Files to Trash" : "Files to Remove"}:        ${
      red(removedFiles.length.toString())
    }`,
  );
  for (const r of removedFiles.slice(0, 10)) {
    log(`  - ${r}`);
  }
  if (removedFiles.length > 10) {
    log(`  ... and ${removedFiles.length - 10} more`);
  }
  log("");

  return report;
}

export function printRunSummary(totals: Totals, jsonOutput = false): void {
  if (jsonOutput) {
    writeRawStdout(`${JSON.stringify(totals, null, 2)}\n`);
    return;
  }
  console.log(`\n${cyan("=== Run Summary ===")}`);
  console.log(`Bundles Processed:   ${yellow(totals.bundles.toString())}`);
  console.log(
    `Filtered Items:      ${
      yellow(totals.filteredDownloads.toString())
    } (from ${totals.preFilteredDownloads} total candidates)`,
  );
  console.log(
    `Checksums Loaded:    ${
      green(totals.checksumsLoaded.toString())
    } (computed ${totals.checksums} new)`,
  );
  const queuedBytesStr = totals.queuedBytes && totals.queuedBytes > 0
    ? ` (${formatBytes(totals.queuedBytes)})`
    : "";
  console.log(
    `Downloads Queued:    ${
      yellow(totals.downloads.toString())
    }${queuedBytesStr} (${
      green(totals.doneDownloads.toString())
    } completed/verified)`,
  );
  if (totals.downloadedBytes && totals.downloadedBytes > 0) {
    console.log(
      `Data Transferred:    ${green(formatBytes(totals.downloadedBytes))}`,
    );
  }
  if (totals.movedFiles) {
    console.log(
      `Files Relocated:     ${green(totals.movedFiles.toString())}`,
    );
  }
  if (totals.linkedFiles) {
    console.log(
      `Duplicates Linked:   ${green(totals.linkedFiles.toString())}`,
    );
  }
  if (totals.extractedArchives) {
    console.log(
      `Archives Extracted:  ${green(totals.extractedArchives.toString())}`,
    );
  }
  if (totals.skippedDownloads) {
    console.log(
      `Skipped (Budget):    ${yellow(totals.skippedDownloads.toString())}`,
    );
  }
  if (totals.skippedFresh) {
    console.log(
      `Skipped (Fresh):     ${cyan(totals.skippedFresh.toString())}`,
    );
  }
  if (totals.hashErrors > 0) {
    console.log(
      `API Hash Warnings:   ${yellow(totals.hashErrors.toString())}`,
    );
  }
  if (totals.verifyBreakdown) {
    const { missing, checksum, corrupt } = totals.verifyBreakdown;
    if (missing > 0 || checksum > 0 || corrupt > 0) {
      console.log(
        `Verify Issues:       ${
          yellow(
            `${missing} missing, ${checksum} hash mismatch, ${corrupt} corrupt`,
          )
        }`,
      );
    }
  }
  if (totals.removedFiles > 0 || totals.removedChecksums > 0) {
    console.log(
      `Cleaned Up:          ${totals.removedFiles} extra files, ${totals.removedChecksums} stale checksums`,
    );
  }

  if (totals.failedDownloads && totals.failedDownloads.length > 0) {
    console.log(
      `\n${red(`=== Failed Downloads (${totals.failedDownloads.length}) ===`)}`,
    );
    for (const fail of totals.failedDownloads) {
      console.log(
        `  - ${red(fail.fileName)} (${fail.bundle}): ${fail.error}`,
      );
    }
  }
  console.log("");
}

export interface CrossBundleUpgradeEntry {
  canonicalTitle: string;
  itemName: string;
  olderBundle: string;
  olderGameKey: string;
  olderFormats: string[];
  olderDate: string;
  newerBundle: string;
  newerGameKey: string;
  newerFormats: string[];
  newerDate: string;
  gainedFormats: string[];
  reason: string;
}

export interface UpgradesReport {
  crossBundleUpgrades: CrossBundleUpgradeEntry[];
  recordedHistory: FileHistoryRecord[];
}

/**
 * Analyzes bundles for cross-bundle edition/format upgrades (same canonical title appearing
 * across multiple bundles with new/higher-fidelity formats like CBZ/EPUB/PDF (HD) or newer
 * revisions) alongside persisted SQLite `file_history` records (`upgrades` command).
 */
export function buildUpgradesReport(
  bundles: Bundle[],
  fileHistory: FileHistoryRecord[] = [],
  options?: Partial<Options>,
): UpgradesReport {
  const filters = options ? compileItemFilters(options) : undefined;
  interface Occurrence {
    bundle: string;
    gameKey: string;
    createdMs: number;
    createdIso: string;
    itemName: string;
    formats: string[];
    maxSize: number;
    hashes: Set<string>;
  }
  const byTitle = new Map<string, Occurrence[]>();

  for (const b of bundles) {
    if (filters && !bundleMatchesFilters(b, filters)) continue;
    const createdMs = new Date(b.created).getTime() || 0;
    const createdIso = formatIsoDate(b.created);
    for (const sp of b.subproducts ?? []) {
      const canon = normalizeCanonicalTitle(sp.human_name || sp.machine_name);
      if (!canon || canon.length < 3) continue;
      const fmts = new Set<string>();
      const hashes = new Set<string>();
      let maxSize = 0;
      for (const dl of sp.downloads ?? []) {
        for (const st of dl.download_struct ?? []) {
          if (st.name) fmts.add(st.name.trim().toUpperCase());
          if (st.file_size && st.file_size > maxSize) maxSize = st.file_size;
          if (st.sha1) hashes.add(st.sha1.toLowerCase());
          else if (st.md5) hashes.add(st.md5.toLowerCase());
        }
      }
      if (fmts.size === 0) continue;
      const list = byTitle.get(canon) ?? [];
      list.push({
        bundle: b.product?.human_name || b.gamekey,
        gameKey: b.gamekey,
        createdMs,
        createdIso,
        itemName: sp.human_name || sp.machine_name,
        formats: [...fmts].sort(),
        maxSize,
        hashes,
      });
      byTitle.set(canon, list);
    }
  }

  const crossBundleUpgrades: CrossBundleUpgradeEntry[] = [];
  for (const [canon, occurrences] of byTitle) {
    if (occurrences.length < 2) continue;
    // Deduplicate identical gamekeys
    const uniqueByBundle = new Map<string, Occurrence>();
    for (const occ of occurrences) {
      if (!uniqueByBundle.has(occ.gameKey)) {
        uniqueByBundle.set(occ.gameKey, occ);
      }
    }
    const sorted = [...uniqueByBundle.values()].sort(
      (a, b) => a.createdMs - b.createdMs,
    );
    if (sorted.length < 2) continue;
    const oldest = sorted[0];
    const newest = sorted[sorted.length - 1];
    const oldSet = new Set(oldest.formats);
    const gainedFormats = newest.formats.filter((f) => !oldSet.has(f));
    const hashChanged = oldest.hashes.size > 0 &&
      newest.hashes.size > 0 &&
      ![...newest.hashes].some((h) => oldest.hashes.has(h));
    if (gainedFormats.length === 0 && !hashChanged) continue;

    const reasons: string[] = [];
    if (gainedFormats.length > 0) {
      reasons.push(`new format(s): ${gainedFormats.join(", ")}`);
    }
    if (hashChanged) {
      reasons.push("updated file revision");
    }

    crossBundleUpgrades.push({
      canonicalTitle: canon,
      itemName: newest.itemName,
      olderBundle: oldest.bundle,
      olderGameKey: oldest.gameKey,
      olderFormats: oldest.formats,
      olderDate: oldest.createdIso,
      newerBundle: newest.bundle,
      newerGameKey: newest.gameKey,
      newerFormats: newest.formats,
      newerDate: newest.createdIso,
      gainedFormats,
      reason: reasons.join("; "),
    });
  }

  crossBundleUpgrades.sort((a, b) =>
    b.newerDate.localeCompare(a.newerDate) ||
    a.itemName.localeCompare(b.itemName)
  );

  return {
    crossBundleUpgrades,
    recordedHistory: fileHistory,
  };
}

export function printUpgradesReport(
  bundles: Bundle[],
  fileHistory: FileHistoryRecord[] = [],
  jsonOutput = false,
  options?: Partial<Options>,
): UpgradesReport {
  const report = buildUpgradesReport(bundles, fileHistory, options);
  if (jsonOutput) {
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
    return report;
  }

  console.log(
    `\n${
      cyan(
        `=== Cross-Bundle Upgrades & Revisions (${report.crossBundleUpgrades.length} title(s), ${report.recordedHistory.length} history event(s)) ===`,
      )
    }`,
  );
  if (report.crossBundleUpgrades.length === 0) {
    console.log("  No cross-bundle format or file revision upgrades detected.");
  } else {
    for (const u of report.crossBundleUpgrades.slice(0, 50)) {
      console.log(
        `  ${green(u.itemName)} — ${yellow(u.reason)}`,
      );
      console.log(
        `    Old (${u.olderDate || "?"}): ${u.olderBundle} [${
          u.olderFormats.join(", ")
        }]`,
      );
      console.log(
        `    New (${u.newerDate || "?"}): ${u.newerBundle} [${
          u.newerFormats.join(", ")
        }]`,
      );
    }
    if (report.crossBundleUpgrades.length > 50) {
      console.log(
        `  ... and ${
          report.crossBundleUpgrades.length - 50
        } more (use --json for full list)`,
      );
    }
  }

  if (report.recordedHistory.length > 0) {
    console.log(`\n${cyan("--- Recorded File Revision History ---")}`);
    for (const h of report.recordedHistory.slice(0, 25)) {
      const when = h.recordedAt.replace("T", " ").slice(0, 19);
      const detail = h.oldFormat && h.newFormat && h.oldFormat !== h.newFormat
        ? `${h.oldFormat} -> ${h.newFormat}`
        : h.oldHash && h.newHash
        ? `${h.oldHash.slice(0, 8)} -> ${h.newHash.slice(0, 8)}`
        : h.eventType;
      console.log(
        `  ${when} | ${
          h.eventType.padEnd(14)
        } | ${h.itemName} (${detail}) — ${h.bundleTitle}`,
      );
    }
  }
  console.log("");
  return report;
}
