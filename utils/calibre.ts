import { DatabaseSync } from "node:sqlite";
import { basename, extname, resolve } from "@std/path";
import { cyan, green, yellow } from "@std/fmt/colors";
import { getChecksumCacheKey } from "./checksums.ts";
import { ensureDirCached, renameWithWindowsRetry } from "./fsStore.ts";
import { statFilesBatched } from "./fsWalk.ts";
import { stripFileExtension } from "./generic.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import { unwrapChecksumsMap } from "./sqliteCatalog.ts";
import { Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";

const CALIBRE_IMPORTABLE_EXT_RE =
  /\.(epub|pdf|mobi|prc|azw3|cbz|cbr|cb7|cbt|cba)$/i;

export interface CalibreBookRecord {
  id: number;
  title: string;
  normalizedTitle: string;
  humbleIds: string[];
  isbns: string[];
  formats: string[];
  fileNames: string[];
}

export interface CalibreLibraryIndex {
  libraryDir: string;
  dbPath: string;
  totalBooks: number;
  byHumbleId: Map<string, CalibreBookRecord>;
  byTitle: Map<string, CalibreBookRecord[]>;
  byStem: Map<string, CalibreBookRecord[]>;
}

/**
 * Normalizes a book/comic title for fuzzy cross-library matching against Calibre's `metadata.db`.
 */
export function normalizeBookTitle(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\.(hd\.pdf|hq\.pdf|epub|pdf|cbz|cbr|cb7|cbt|cba|mobi|azw3)$/i, "")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Reads Calibre's `metadata.db` strictly read-only via built-in `node:sqlite`
 * (zero locks or writes to Calibre's library) and indexes books by `HUMBLE` identifier,
 * normalized title, and stored filename stem.
 */
export function readCalibreLibrary(
  calibreDirOrDbPath: string,
): CalibreLibraryIndex {
  const resolvedInput = resolve(calibreDirOrDbPath);
  const dbPath = resolvedInput.toLowerCase().endsWith("metadata.db")
    ? resolvedInput
    : resolve(resolvedInput, "metadata.db");
  const libraryDir = resolvedInput.toLowerCase().endsWith("metadata.db")
    ? resolve(resolvedInput, "..")
    : resolvedInput;

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");

    const bookRows = db.prepare("SELECT id, title FROM books").all() as Array<{
      id: number;
      title: string;
    }>;

    const byId = new Map<number, CalibreBookRecord>();
    for (const r of bookRows) {
      byId.set(r.id, {
        id: r.id,
        title: r.title ?? "",
        normalizedTitle: normalizeBookTitle(r.title ?? ""),
        humbleIds: [],
        isbns: [],
        formats: [],
        fileNames: [],
      });
    }

    // Optional `identifiers` table (present in all standard Calibre libraries)
    try {
      const idRows = db.prepare(
        "SELECT book, type, val FROM identifiers",
      ).all() as Array<{ book: number; type: string; val: string }>;
      for (const r of idRows) {
        const rec = byId.get(r.book);
        if (!rec || !r.val) continue;
        const t = (r.type ?? "").toLowerCase();
        if (t === "humble") {
          rec.humbleIds.push(r.val.trim().toLowerCase());
        } else if (t === "isbn") {
          rec.isbns.push(r.val.replace(/[^0-9Xx]/g, "").toLowerCase());
        }
      }
    } catch {
      // Table may not exist in minimal test fixtures
    }

    // Optional `data` table (stores format + filename stems inside Calibre)
    try {
      const dataRows = db.prepare(
        "SELECT book, format, name FROM data",
      ).all() as Array<{ book: number; format: string; name: string }>;
      for (const r of dataRows) {
        const rec = byId.get(r.book);
        if (!rec) continue;
        if (r.format) rec.formats.push(r.format.toLowerCase());
        if (r.name) rec.fileNames.push(normalizeBookTitle(r.name));
      }
    } catch {
      // Table may not exist in minimal test fixtures
    }

    const byHumbleId = new Map<string, CalibreBookRecord>();
    const byTitle = new Map<string, CalibreBookRecord[]>();
    const byStem = new Map<string, CalibreBookRecord[]>();

    for (const rec of byId.values()) {
      for (const hid of rec.humbleIds) {
        byHumbleId.set(hid, rec);
      }
      if (rec.normalizedTitle) {
        const list = byTitle.get(rec.normalizedTitle) ?? [];
        list.push(rec);
        byTitle.set(rec.normalizedTitle, list);
      }
      for (const stem of rec.fileNames) {
        if (!stem) continue;
        const list = byStem.get(stem) ?? [];
        list.push(rec);
        byStem.set(stem, list);
      }
    }

    return {
      libraryDir,
      dbPath,
      totalBooks: byId.size,
      byHumbleId,
      byTitle,
      byStem,
    };
  } finally {
    db.close();
  }
}

/**
 * Checks whether a Humble `DownloadInfo` item is already present in a Calibre library
 * (matching by `HUMBLE` identifier first, then normalized product title or filename stem).
 */
export function isItemInCalibre(
  item: DownloadInfo,
  calibre: CalibreLibraryIndex,
): boolean {
  const idCandidates = [item.gameKey, item.machineName, item.fileName]
    .filter(Boolean)
    .map((v) => v.trim().toLowerCase());
  for (const id of idCandidates) {
    if (calibre.byHumbleId.has(id)) return true;
  }
  const normName = normalizeBookTitle(item.name || "");
  if (normName && calibre.byTitle.has(normName)) return true;
  const normStem = normalizeBookTitle(stripFileExtension(item.fileName || ""));
  if (
    normStem && (calibre.byStem.has(normStem) || calibre.byTitle.has(normStem))
  ) {
    return true;
  }
  return false;
}

export interface CalibreDiffReport {
  calibreLibraryDir: string;
  calibreTotalBooks: number;
  matchedItems: number;
  inCalibreCount: number;
  missingFromCalibreCount: number;
  coveragePct: number;
  missingItems: DownloadInfo[];
  bundlesMissingItems: Map<string, number>;
}

/**
 * Computes which filtered Humble items are present vs missing in a Calibre library.
 */
export function diffAgainstCalibre(
  items: DownloadInfo[],
  calibre: CalibreLibraryIndex,
): CalibreDiffReport {
  const missingItems: DownloadInfo[] = [];
  const bundlesMissingItems = new Map<string, number>();
  let inCalibreCount = 0;

  for (const item of items) {
    if (isItemInCalibre(item, calibre)) {
      inCalibreCount++;
    } else {
      missingItems.push(item);
      bundlesMissingItems.set(
        item.gameKey,
        (bundlesMissingItems.get(item.gameKey) ?? 0) + 1,
      );
    }
  }

  const coveragePct = items.length > 0
    ? Math.round((inCalibreCount / items.length) * 1000) / 10
    : 100;

  return {
    calibreLibraryDir: calibre.libraryDir,
    calibreTotalBooks: calibre.totalBooks,
    matchedItems: items.length,
    inCalibreCount,
    missingFromCalibreCount: missingItems.length,
    coveragePct,
    missingItems,
    bundlesMissingItems,
  };
}

function getCalibreImportFingerprint(
  entry: Checksums | undefined,
  stat: Deno.FileInfo,
): string {
  const hashPart = entry?.sha1 || entry?.md5 || entry?.originalApiHash || "";
  return `${hashPart}:${stat.size}:${stat.mtime?.getTime() ?? 0}`;
}

export interface CalibreImportResult {
  mode: "calibredb" | "autoadd";
  target: string;
  scanned: number;
  imported: number;
  skippedAlreadyImported: number;
  skippedInCalibre: number;
  skippedMissingOnDisk: number;
  failed: number;
  dryRun: boolean;
}

/**
 * Incrementally imports newly downloaded or updated ebook/comic files into Calibre:
 * - `--calibre-autoadd <dir>`: copies/hardlinks new files + accompanying `.opf` & cover sidecars
 *   into Calibre's watched auto-add folder (works even while Calibre GUI is running!).
 * - `--calibre <libDir>`: invokes `calibredb add --with-library <libDir> --duplicates` directly
 *   (skipping books already detected in `metadata.db` or already tracked in `library.db`'s
 *   `checksums.calibre_imported_at` / `calibre_imported_hash`).
 */
export async function importToCalibre(
  items: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<CalibreImportResult> {
  const autoAddDir = options.calibreAutoadd?.trim();
  const calibreLibDir = options.calibre?.trim();
  if (!autoAddDir && !calibreLibDir) {
    throw new Error(
      "Specify either --calibre <libraryDir> or --calibre-autoadd <autoAddDir>.",
    );
  }

  const mode: "calibredb" | "autoadd" = autoAddDir ? "autoadd" : "calibredb";
  const target = resolve(autoAddDir || calibreLibDir!);
  const dryRun = Boolean(options.dryRun);
  const rawChecksums = unwrapChecksumsMap(checksums);

  // If a Calibre library path was provided, read its metadata.db read-only to avoid re-importing existing titles
  let calibreIndex: CalibreLibraryIndex | undefined;
  if (calibreLibDir) {
    try {
      calibreIndex = readCalibreLibrary(calibreLibDir);
    } catch (err) {
      progressDebug(
        progress,
        `Could not read Calibre metadata.db at ${calibreLibDir} (${
          err instanceof Error ? err.message : String(err)
        }); proceeding using library.db import tracking only.`,
      );
    }
  }

  const eligible = items.filter((d) =>
    CALIBRE_IMPORTABLE_EXT_RE.test(d.fileName)
  );
  const statMap = await statFilesBatched(eligible.map((d) => d.filePath));

  let imported = 0;
  let skippedAlreadyImported = 0;
  let skippedInCalibre = 0;
  let skippedMissingOnDisk = 0;
  let failed = 0;

  if (mode === "autoadd" && !dryRun) {
    await ensureDirCached(target);
  }

  for (const item of eligible) {
    if (signal?.aborted) break;
    const st = statMap.get(item.filePath);
    if (!st || !st.isFile || st.size === 0) {
      skippedMissingOnDisk++;
      continue;
    }

    const cacheKey = getChecksumCacheKey(
      item.filePath,
      item.fileName,
      options.downloadFolder,
    );
    const entry = rawChecksums[cacheKey];
    const fp = getCalibreImportFingerprint(entry, st);

    if (
      !options.overwrite && entry?.calibreImportedAt &&
      entry.calibreImportedHash === fp
    ) {
      skippedAlreadyImported++;
      continue;
    }

    if (
      !options.overwrite && calibreIndex && isItemInCalibre(item, calibreIndex)
    ) {
      skippedInCalibre++;
      if (!dryRun) {
        checksums[cacheKey] = {
          ...entry,
          verifiedSize: entry?.verifiedSize ?? st.size,
          calibreImportedAt: Date.now(),
          calibreImportedHash: fp,
        };
      }
      continue;
    }

    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would import into Calibre (${mode}): ${item.filePath}`,
      );
      imported++;
      continue;
    }

    if (mode === "autoadd") {
      const destFile = resolve(target, basename(item.filePath));
      const tmpDest = `${destFile}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      try {
        try {
          await Deno.link(item.filePath, tmpDest);
          await renameWithWindowsRetry(tmpDest, destFile);
        } catch {
          await Deno.remove(tmpDest).catch(() => {});
          await Deno.copyFile(item.filePath, tmpDest);
          await renameWithWindowsRetry(tmpDest, destFile);
        }
        checksums[cacheKey] = {
          ...entry,
          verifiedSize: entry?.verifiedSize ?? st.size,
          calibreImportedAt: Date.now(),
          calibreImportedHash: fp,
        };
        imported++;
        progressDebug(
          progress,
          `Queued for Calibre Auto-Add: ${item.fileName}`,
        );
      } catch (err) {
        await Deno.remove(tmpDest).catch(() => {});
        failed++;
        progressLog(
          progress,
          yellow(
            `Failed to stage ${item.fileName} for Calibre Auto-Add: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
      }
    } else {
      try {
        const args = [
          "add",
          "--with-library",
          target,
          item.filePath,
        ];
        const cmd = new Deno.Command("calibredb", {
          args,
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
          signal,
        });
        const out = await cmd.output();
        if (!out.success) {
          const errText = new TextDecoder().decode(out.stderr).trim().slice(
            0,
            300,
          );
          failed++;
          progressLog(
            progress,
            yellow(
              `calibredb failed for ${item.fileName}: ${
                errText || `exit ${out.code}`
              }`,
            ),
          );
          continue;
        }
        checksums[cacheKey] = {
          ...entry,
          verifiedSize: entry?.verifiedSize ?? st.size,
          calibreImportedAt: Date.now(),
          calibreImportedHash: fp,
        };
        imported++;
        progressDebug(progress, `Imported into Calibre: ${item.fileName}`);
      } catch (err) {
        failed++;
        progressLog(
          progress,
          yellow(
            `Failed to invoke calibredb for ${item.fileName}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
      }
    }
  }

  const result: CalibreImportResult = {
    mode,
    target,
    scanned: eligible.length,
    imported,
    skippedAlreadyImported,
    skippedInCalibre,
    skippedMissingOnDisk,
    failed,
    dryRun,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== Calibre Import Summary ===")}`);
    console.log(`  Mode:                    ${mode} (${target})`);
    console.log(`  Eligible Local Books:    ${eligible.length}`);
    console.log(
      `  ${dryRun ? "Would Import:" : "Imported:    "}           ${
        green(String(imported))
      }`,
    );
    console.log(`  Already Imported (DB):   ${skippedAlreadyImported}`);
    if (calibreIndex) {
      console.log(`  Already in Calibre DB:   ${skippedInCalibre}`);
    }
    if (skippedMissingOnDisk > 0) {
      console.log(`  Missing on Disk:         ${skippedMissingOnDisk}`);
    }
    if (failed > 0) {
      console.log(`  Failed:                  ${yellow(String(failed))}`);
    }
    console.log("");
  }

  return result;
}

export function isCalibreImportableExt(fileName: string): boolean {
  return CALIBRE_IMPORTABLE_EXT_RE.test(extname(fileName) || fileName);
}
