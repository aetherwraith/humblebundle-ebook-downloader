import { basename, extname, relative, resolve } from "@std/path";
import { cyan, green, red, yellow } from "@std/fmt/colors";
import {
  registerActiveStagingDir,
  unregisterActiveStagingDir,
} from "./archives.ts";
import {
  getChecksumCacheKey,
  getExpectedApiHashFingerprint,
} from "./checksums.ts";
import { auditMediaFile, MediaAuditFinding } from "./fileValidator.ts";
import { formatBytes } from "./formatNumbers.ts";
import { renameWithWindowsRetry } from "./fsStore.ts";
import {
  collectFilesRecursive,
  getAvailableDiskSpaceBytes,
  statFilesBatched,
} from "./fsWalk.ts";
import { replaceFileExtension } from "./generic.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import { buildComicInfoXml } from "./sidecars.ts";
import { LibraryStateStore, unwrapChecksumsMap } from "./sqliteCatalog.ts";
import { CryptoWorkerPool } from "./workerPool.ts";
import {
  extractZipArchiveDetailed,
  StoredZipSourceEntry,
  withZipArchive,
  writeStoredZipDetailed,
} from "./zipReader.ts";
import { Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";

const numericCollator = new Intl.Collator(undefined, { numeric: true });
const COMIC_IMAGE_EXTS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".avif",
]);

async function pickStagingDir(
  fallbackBasePath: string,
  requiredBytes: number,
  tag: string,
): Promise<string> {
  const id = crypto.randomUUID().slice(0, 8);
  // Prefer OS tmpfs (/tmp) on Linux when enough free space exists to avoid QLC write amplification
  if (Deno.build.os === "linux") {
    try {
      const tmpRoot = Deno.env.get("TMPDIR") || "/tmp";
      const avail = await getAvailableDiskSpaceBytes(tmpRoot);
      if (avail !== undefined && avail > requiredBytes * 3 + 64 * 1024 * 1024) {
        return resolve(tmpRoot, `humble-${tag}-${id}.tmp`);
      }
    } catch {
      // fall through
    }
  }
  return `${fallbackBasePath}.${id}.${tag}.tmp`;
}

/**
 * Extracts a `.cbr` (RAR or misnamed PKZIP) archive into `stagingDir` using pure-Deno ZIP
 * extraction when the header is PKZIP, or external `7z` / `unrar` / `bsdtar` for RAR archives.
 */
async function extractRarOrZipToStaging(
  cbrPath: string,
  stagingDir: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; tool?: string; error?: string }> {
  // Check magic bytes first: publishers occasionally upload PKZIP files with a `.cbr` extension
  let isPkZip = false;
  try {
    const f = await Deno.open(cbrPath, { read: true });
    try {
      const head = new Uint8Array(4);
      const n = await f.read(head);
      isPkZip = Boolean(
        n && n >= 4 && head[0] === 0x50 && head[1] === 0x4b &&
          (head[2] === 0x03 || head[2] === 0x05),
      );
    } finally {
      f.close();
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (isPkZip) {
    const res = await extractZipArchiveDetailed(cbrPath, stagingDir, {
      signal,
    });
    if (res.status === "extracted") return { ok: true, tool: "pure-deno-zip" };
    return {
      ok: false,
      error: res.reason
        ? `ZIP extraction failed (${res.status}): ${res.reason}`
        : `ZIP extraction failed (${res.status})`,
    };
  }

  const candidates: Array<{ name: string; cmd: string; args: string[] }> = [
    {
      name: "7z",
      cmd: "7z",
      args: ["x", "-y", `-o${stagingDir}`, cbrPath],
    },
    {
      name: "7zz",
      cmd: "7zz",
      args: ["x", "-y", `-o${stagingDir}`, cbrPath],
    },
    {
      name: "unrar",
      cmd: "unrar",
      args: ["x", "-o+", "-idq", cbrPath, `${stagingDir}/`],
    },
    {
      name: "bsdtar",
      cmd: "bsdtar",
      args: ["-xf", cbrPath, "-C", stagingDir],
    },
  ];

  let foundAnyTool = false;
  let lastError = "";
  for (const c of candidates) {
    if (signal?.aborted) return { ok: false, error: "Aborted" };
    try {
      const out = await new Deno.Command(c.cmd, {
        args: c.args,
        stdin: "null",
        stdout: "null",
        stderr: "piped",
        signal,
      }).output();
      foundAnyTool = true;
      if (out.success) {
        return { ok: true, tool: c.name };
      }
      lastError = `${c.name} exited ${out.code}: ${
        new TextDecoder().decode(out.stderr).trim().slice(0, 200)
      }`;
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return {
    ok: false,
    error: foundAnyTool
      ? lastError || "RAR extraction failed"
      : "No RAR extractor found (install `7z`, `unrar`, or `bsdtar`)",
  };
}

export interface OptimizationFailure {
  fileName: string;
  filePath: string;
  reason: string;
}

export interface Cbr2CbzResult {
  scanned: number;
  converted: number;
  skippedExisting: number;
  skippedMissing: number;
  failed: number;
  failures: OptimizationFailure[];
  deletedOriginals: number;
  dryRun: boolean;
}

/**
 * Converts local `.cbr` comic archives into uncompressed Stored `.cbz` archives
 * (with optional embedded `ComicInfo.xml`), preserving `originalApiHash` in `checksums`
 * so subsequent syncs recognize the converted archive and never re-download the `.cbr`.
 */
export async function convertCbrToCbz(
  items: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<Cbr2CbzResult> {
  const cbrItems = items.filter((d) =>
    d.fileName.toLowerCase().endsWith(".cbr")
  );
  const statMap = await statFilesBatched(cbrItems.map((d) => d.filePath));
  const dryRun = Boolean(options.dryRun);
  const overwrite = Boolean(options.overwrite);
  const embedComicInfo = Boolean(options.embedComicInfo || options.comicInfo);
  const deleteOriginal = Boolean(options.deleteOriginal);
  const rawChecksums = unwrapChecksumsMap(checksums);
  const utf8Encoder = new TextEncoder();

  let converted = 0;
  let skippedExisting = 0;
  let skippedMissing = 0;
  let failed = 0;
  const failures: OptimizationFailure[] = [];
  let deletedOriginals = 0;

  const recordCbrFailure = (item: DownloadInfo, reason: string) => {
    failed++;
    failures.push({
      fileName: item.fileName,
      filePath: item.filePath,
      reason,
    });
    progressLog(
      progress,
      yellow(`Failed converting ${item.fileName}: ${reason}`),
    );
  };

  if (!options.json && cbrItems.length > 0) {
    progressLog(
      progress,
      `${
        dryRun ? "[Dry Run] Scanning" : "Converting"
      } ${cbrItems.length} .cbr archive(s) to .cbz...`,
    );
  }
  const cbrBar = progress && cbrItems.length > 0 && !options.json
    ? progress.create(cbrItems.length, 0, { file: "CBR -> CBZ" })
    : undefined;

  for (const item of cbrItems) {
    if (signal?.aborted) break;
    const cbzPath = resolve(replaceFileExtension(item.filePath, ".cbz"));
    if (!overwrite) {
      try {
        const existingCbz = await Deno.stat(cbzPath);
        if (existingCbz.isFile && existingCbz.size > 0) {
          skippedExisting++;
          cbrBar?.increment(1, { file: item.fileName });
          continue;
        }
      } catch {
        // Does not exist yet
      }
    }

    const st = statMap.get(item.filePath);
    if (!st || !st.isFile || st.size === 0) {
      skippedMissing++;
      cbrBar?.increment(1, { file: item.fileName });
      continue;
    }

    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would convert CBR -> CBZ: ${item.filePath} -> ${cbzPath}`,
      );
      converted++;
      cbrBar?.increment(1, { file: item.fileName });
      continue;
    }

    const stagingDir = await pickStagingDir(cbzPath, st.size, "cbr2cbz");
    registerActiveStagingDir(stagingDir);
    try {
      await Deno.mkdir(stagingDir, { recursive: true });
      const extracted = await extractRarOrZipToStaging(
        item.filePath,
        stagingDir,
        signal,
      );
      if (!extracted.ok) {
        if (signal?.aborted) break;
        recordCbrFailure(item, extracted.error || "archive extraction failed");
        continue;
      }

      const extractedFiles = (await collectFilesRecursive(stagingDir))
        .filter((f) => {
          const b = basename(f);
          return !b.startsWith("._") && b !== ".DS_Store" && b !== "Thumbs.db";
        })
        .sort((a, b) => numericCollator.compare(a, b));

      if (extractedFiles.length === 0) {
        recordCbrFailure(item, "archive contained no files");
        continue;
      }

      const entries: StoredZipSourceEntry[] = [];
      let hasComicInfo = false;
      let pageCount = 0;

      for (const f of extractedFiles) {
        const rel = relative(stagingDir, f).replaceAll("\\", "/");
        if (rel.toLowerCase() === "comicinfo.xml") hasComicInfo = true;
        if (COMIC_IMAGE_EXTS.has(extname(rel).toLowerCase())) pageCount++;
        entries.push({ name: rel, filePath: f });
      }

      if (embedComicInfo && !hasComicInfo) {
        const xml = buildComicInfoXml(
          { ...item, fileName: basename(cbzPath), filePath: cbzPath },
          { pageCount },
        );
        entries.push({
          name: "ComicInfo.xml",
          data: utf8Encoder.encode(xml),
        });
      }

      // Compute SHA-1 inline while streaming out the Stored CBZ (zero post-write disk read!)
      const wrote = await writeStoredZipDetailed(cbzPath, entries, {
        computeSha1: true,
        sync: deleteOriginal,
      });
      if (!wrote.ok) {
        recordCbrFailure(
          item,
          wrote.reason
            ? `failed to build CBZ archive: ${wrote.reason}`
            : "failed to build CBZ archive",
        );
        continue;
      }

      if (options.preserveMtime && !isNaN(item.date.getTime())) {
        await Deno.utime(cbzPath, item.date, item.date).catch(() => {});
      }

      const cbzStat = await Deno.stat(cbzPath);
      const cbzCacheKey = getChecksumCacheKey(
        cbzPath,
        basename(cbzPath),
        options.downloadFolder,
      );
      const originalFp = getExpectedApiHashFingerprint(item);
      checksums[cbzCacheKey] = {
        ...rawChecksums[cbzCacheKey],
        ...(wrote.sha1 ? { sha1: wrote.sha1 } : {}),
        verifiedSize: cbzStat.size,
        ...(cbzStat.mtime ? { verifiedMtime: cbzStat.mtime.getTime() } : {}),
        embeddedComicInfo: true,
        originalApiHash: originalFp,
        lastVerifiedAt: Date.now(),
      };

      if (deleteOriginal) {
        try {
          await Deno.remove(item.filePath);
          const oldCacheKey = getChecksumCacheKey(
            item.filePath,
            item.fileName,
            options.downloadFolder,
          );
          delete checksums[oldCacheKey];
          deletedOriginals++;
        } catch {
          // ignore remove error
        }
      }

      converted++;
      progressDebug(
        progress,
        `Converted CBR -> CBZ (${extracted.tool}): ${item.fileName} -> ${
          basename(cbzPath)
        } (${pageCount} pages)`,
      );
    } catch (err) {
      if (signal?.aborted) break;
      recordCbrFailure(
        item,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
      unregisterActiveStagingDir(stagingDir);
      cbrBar?.increment(1, { file: item.fileName });
    }
  }
  if (cbrBar && progress) progress.remove(cbrBar);
  progress?.stop();

  const result: Cbr2CbzResult = {
    scanned: cbrItems.length,
    converted,
    skippedExisting,
    skippedMissing,
    failed,
    failures,
    deletedOriginals,
    dryRun,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== CBR -> CBZ Conversion Summary ===")}`);
    console.log(`  CBR Items Scanned:   ${cbrItems.length}`);
    console.log(
      `  ${dryRun ? "Would Convert:" : "Converted:    "}      ${
        green(String(converted))
      }`,
    );
    console.log(`  Already CBZ:         ${skippedExisting}`);
    if (skippedMissing > 0) {
      console.log(`  Missing on Disk:     ${skippedMissing}`);
    }
    if (deletedOriginals > 0) {
      console.log(`  Originals Removed:   ${deletedOriginals}`);
    }
    if (failed > 0) {
      console.log(`  Failed:              ${yellow(String(failed))}`);
      for (const f of failures.slice(0, 40)) {
        console.log(`    - ${yellow(f.fileName)}: ${f.reason}`);
      }
      if (failures.length > 40) {
        console.log(
          `    ... and ${
            failures.length - 40
          } more failure(s) (use --json for full output).`,
        );
      }
    }
    console.log("");
  }

  return result;
}

export interface MediaAuditReport {
  scanned: number;
  healthy: number;
  errorCount: number;
  warningCount: number;
  findings: MediaAuditFinding[];
}

/**
 * Audits local ebooks & comics for structural corruption, DRM/encrypted PDFs,
 * broken EPUB spines, empty CBZs, corrupt comic page headers, and suspiciously tiny files.
 */
export async function auditMediaLibrary(
  items: DownloadInfo[],
  options: Options,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<MediaAuditReport> {
  const probePaths = new Set<string>();
  for (const d of items) {
    probePaths.add(d.filePath);
    if (d.fileName.toLowerCase().endsWith(".cbr")) {
      probePaths.add(resolve(replaceFileExtension(d.filePath, ".cbz")));
    }
  }
  const statMap = await statFilesBatched([...probePaths]);
  const present: DownloadInfo[] = [];
  const seenPaths = new Set<string>();
  for (const d of items) {
    const st = statMap.get(d.filePath);
    if (st && st.isFile && st.size > 0) {
      if (!seenPaths.has(d.filePath)) {
        seenPaths.add(d.filePath);
        present.push(d);
      }
      continue;
    }
    if (d.fileName.toLowerCase().endsWith(".cbr")) {
      const siblingCbz = resolve(replaceFileExtension(d.filePath, ".cbz"));
      const sibSt = statMap.get(siblingCbz);
      if (
        sibSt && sibSt.isFile && sibSt.size > 0 && !seenPaths.has(siblingCbz)
      ) {
        seenPaths.add(siblingCbz);
        present.push({
          ...d,
          filePath: siblingCbz,
          fileName: basename(siblingCbz),
        });
      }
    }
  }

  const concurrency = Math.max(1, Math.min(options.hashParallel || 4, 8));
  const pool = options.deep && present.length >= 2
    ? new CryptoWorkerPool(concurrency)
    : undefined;
  const findings: MediaAuditFinding[] = [];
  let healthy = 0;

  if (!options.json && present.length > 0) {
    progressLog(
      progress,
      `Auditing ${present.length} local media file(s)${
        options.deep ? " (deep)" : ""
      }...`,
    );
  }
  const auditBar = progress && present.length > 0 && !options.json
    ? progress.create(present.length, 0, { file: "Auditing Media" })
    : undefined;

  try {
    for (let i = 0; i < present.length; i += concurrency) {
      if (signal?.aborted) break;
      const batch = present.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (item) => {
          const itemFindings = await auditMediaFile(item.filePath, {
            deep: Boolean(options.deep),
            workerPool: pool,
          });
          auditBar?.increment(1, { file: item.fileName });
          return itemFindings;
        }),
      );
      for (const itemFindings of batchResults) {
        if (itemFindings.length === 0) {
          healthy++;
        } else {
          findings.push(...itemFindings);
        }
      }
    }
  } finally {
    pool?.close();
    if (auditBar && progress) progress.remove(auditBar);
    progress?.stop();
  }

  const errorCount = findings.filter((f) => f.severity === "error").length;
  const warningCount = findings.filter((f) => f.severity === "warn").length;
  const report: MediaAuditReport = {
    scanned: present.length,
    healthy,
    errorCount,
    warningCount,
    findings,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    progressLog(progress, `\n${cyan("=== Media Hygiene Audit Report ===")}`);
    console.log(`  Files scanned : ${present.length}`);
    console.log(`  Healthy       : ${green(String(healthy))}`);
    console.log(
      `  Errors        : ${errorCount > 0 ? red(String(errorCount)) : "0"}`,
    );
    console.log(
      `  Warnings      : ${
        warningCount > 0 ? yellow(String(warningCount)) : "0"
      }`,
    );
    for (const f of findings.slice(0, 40)) {
      const badge = f.severity === "error"
        ? red(`[${f.category}]`)
        : yellow(`[${f.category}]`);
      console.log(`  ${badge} ${f.filePath}: ${f.reason}`);
    }
    if (findings.length > 40) {
      console.log(
        `  ... and ${
          findings.length - 40
        } more finding(s) (use --json for full output).`,
      );
    }
    console.log("");
  }

  return report;
}

export interface OptimizeCbzResult {
  scanned: number;
  optimized: number;
  skippedCached: number;
  skippedNoPng: number;
  skippedLowSavings: number;
  skippedMissing: number;
  failed: number;
  failures: OptimizationFailure[];
  pagesDownscaled?: number;
  bytesBefore: number;
  bytesAfter: number;
  bytesSaved: number;
  encoder?: string;
  dryRun: boolean;
}

export type CbzTargetFormat = "webp" | "jpg" | "avif";
export type CbzImageEncoder = "cwebp" | "avifenc" | "magick" | "ffmpeg";

const LOSSLESS_SOURCE_EXTS = new Set([".png", ".bmp", ".tif", ".tiff"]);
const ALL_REENCODABLE_EXTS = new Set([
  ".png",
  ".bmp",
  ".tif",
  ".tiff",
  ".jpg",
  ".jpeg",
  ".webp",
  ".avif",
]);

/**
 * Parses pixel `{ width, height }` directly from PNG, JPEG, WebP, GIF, or BMP file
 * headers in pure Deno (~0.05 ms, zero external processes) so `--cbz-max-height`
 * strictly downscales oversized pages without ever upscaling smaller pages.
 */
export function parseImageDimensionsFromBytes(
  buf: Uint8Array,
): { width: number; height: number } | undefined {
  if (buf.byteLength < 12) return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16/20 (BE)
  if (
    buf.byteLength >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  // GIF: GIF87a / GIF89a, width/height at offsets 6/8 (LE)
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  // BMP: 'BM', width/height at offsets 18/22 (signed LE)
  if (buf.byteLength >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const width = Math.abs(view.getInt32(18, true));
    const height = Math.abs(view.getInt32(22, true));
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (
    buf.byteLength >= 30 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
    if (chunk === "VP8X") {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (
      chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 &&
      buf[25] === 0x2a
    ) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8L" && buf[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
  }

  // JPEG: FF D8 -> scan markers for SOF0..SOF15 (excluding DHT/JPG/DAC)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 <= buf.byteLength) {
      if (buf[pos] !== 0xff) {
        pos++;
        continue;
      }
      while (pos < buf.byteLength && buf[pos] === 0xff) pos++;
      if (pos >= buf.byteLength) break;
      const marker = buf[pos++];
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > buf.byteLength) break;
      const segLen = view.getUint16(pos, false);
      if (segLen < 2) break;
      const isSof = marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && pos + 7 <= buf.byteLength) {
        const height = view.getUint16(pos + 3, false);
        const width = view.getUint16(pos + 5, false);
        return width > 0 && height > 0 ? { width, height } : undefined;
      }
      pos += segLen;
    }
  }

  return undefined;
}

export async function readImageDimensions(
  filePath: string,
): Promise<{ width: number; height: number } | undefined> {
  let f: Deno.FsFile | undefined;
  try {
    f = await Deno.open(filePath, { read: true });
    const buf = new Uint8Array(65536);
    const n = await f.read(buf);
    if (!n || n <= 0) return undefined;
    return parseImageDimensionsFromBytes(buf.subarray(0, n));
  } catch {
    return undefined;
  } finally {
    try {
      f?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Determines whether a comic archive entry is eligible for transcoding under
 * `optimize-cbz`. By default only lossless images (`.png`, `.bmp`, `.tif`/`.tiff`)
 * are re-encoded; when `allPages` is true, already-lossy formats (`.jpg`, `.webp`,
 * `.avif`) are also eligible whenever they differ from `targetFormat` (or always
 * when `overwrite` is also set). When `hasMaxHeight` is true, any comic image
 * entry is eligible so oversized pages can be checked and downscaled.
 */
export function isEligibleCbzPage(
  entryName: string,
  targetFormat: CbzTargetFormat,
  allPages = false,
  overwrite = false,
  hasMaxHeight = false,
): boolean {
  const norm = entryName.replaceAll("\\", "/");
  if (norm.endsWith("/") || /(?:^|\/)__MACOSX\//i.test(norm)) return false;
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  if (base.startsWith(".")) return false;
  const ext = extname(base).toLowerCase();
  if (hasMaxHeight) {
    return ALL_REENCODABLE_EXTS.has(ext);
  }
  if (!allPages) {
    return LOSSLESS_SOURCE_EXTS.has(ext);
  }
  if (!ALL_REENCODABLE_EXTS.has(ext)) return false;
  const isAlreadyTarget = (targetFormat === "jpg" &&
    (ext === ".jpg" || ext === ".jpeg")) ||
    (targetFormat === "webp" && ext === ".webp") ||
    (targetFormat === "avif" && ext === ".avif");
  return overwrite || !isAlreadyTarget;
}

async function detectImageEncoder(
  targetFormat: CbzTargetFormat,
  requireResizeSupport = false,
): Promise<CbzImageEncoder | undefined> {
  const candidates: CbzImageEncoder[] = targetFormat === "webp"
    ? ["cwebp", "magick", "ffmpeg"]
    : targetFormat === "avif"
    ? (requireResizeSupport
      ? ["magick", "ffmpeg"]
      : ["avifenc", "magick", "ffmpeg"])
    : ["magick", "ffmpeg"];
  for (const cmd of candidates) {
    try {
      const args = cmd === "avifenc" ? ["--version"] : ["-version"];
      const res = await new Deno.Command(cmd, {
        args,
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      if (res.success || res.code === 0) return cmd;
    } catch {
      // Not installed
    }
  }
  return undefined;
}

async function transcodeComicImage(
  encoder: CbzImageEncoder,
  srcPath: string,
  dstPath: string,
  targetFormat: CbzTargetFormat,
  quality: number,
  downscaleHeight?: number,
  signal?: AbortSignal,
): Promise<boolean> {
  let args: string[];
  if (encoder === "cwebp") {
    args = [
      "-quiet",
      "-q",
      String(quality),
      ...(downscaleHeight ? ["-resize", "0", String(downscaleHeight)] : []),
      srcPath,
      "-o",
      dstPath,
    ];
  } else if (encoder === "avifenc") {
    // avifenc `--min` / `--max` quantizers (0=lossless .. 63=lowest); map quality 1..100 cleanly
    const cq = Math.max(0, Math.min(63, Math.round((100 - quality) * 0.63)));
    args = [
      "--min",
      String(Math.max(0, cq - 4)),
      "--max",
      String(Math.min(63, cq + 4)),
      "-s",
      "6",
      srcPath,
      dstPath,
    ];
  } else if (encoder === "magick") {
    args = [
      srcPath,
      ...(downscaleHeight ? ["-resize", `x${downscaleHeight}>`] : []),
      "-quality",
      String(quality),
      dstPath,
    ];
  } else if (targetFormat === "webp") {
    args = [
      "-y",
      "-loglevel",
      "error",
      "-i",
      srcPath,
      ...(downscaleHeight ? ["-vf", `scale=-2:${downscaleHeight}`] : []),
      "-quality",
      String(quality),
      dstPath,
    ];
  } else if (targetFormat === "avif") {
    const crf = Math.max(0, Math.min(63, Math.round((100 - quality) * 0.63)));
    args = [
      "-y",
      "-loglevel",
      "error",
      "-i",
      srcPath,
      ...(downscaleHeight ? ["-vf", `scale=-2:${downscaleHeight}`] : []),
      "-c:v",
      "libaom-av1",
      "-still-picture",
      "1",
      "-crf",
      String(crf),
      "-cpu-used",
      "6",
      dstPath,
    ];
  } else {
    args = [
      "-y",
      "-loglevel",
      "error",
      "-i",
      srcPath,
      ...(downscaleHeight ? ["-vf", `scale=-2:${downscaleHeight}`] : []),
      "-q:v",
      String(Math.max(2, Math.min(31, Math.round((100 - quality) / 3.2)))),
      dstPath,
    ];
  }
  try {
    const out = await new Deno.Command(encoder, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "null",
      signal,
    }).output();
    if (!out.success) return false;
    const st = await Deno.stat(dstPath);
    return st.isFile && st.size > 0;
  } catch {
    return false;
  }
}

interface CachedOptDecision {
  sig: string;
  size: number;
  mtimeMs: number;
  status: "optimized" | "no_eligible" | "low_savings";
}

function parseCachedOptDecision(
  raw: Record<string, unknown> | undefined,
): CachedOptDecision | undefined {
  if (!raw) return undefined;
  const sig = typeof raw.sig === "string" ? raw.sig : undefined;
  const size = typeof raw.size === "number" ? raw.size : undefined;
  const mtimeMs = typeof raw.mtimeMs === "number" ? raw.mtimeMs : undefined;
  const status = raw.status;
  if (
    !sig ||
    size === undefined ||
    mtimeMs === undefined ||
    (status !== "optimized" && status !== "no_eligible" &&
      status !== "low_savings")
  ) {
    return undefined;
  }
  return { sig, size, mtimeMs, status };
}

/**
 * Inspects a `.cbz` archive's Central Directory (and when `--cbz-max-height` is set on an
 * already-target-format Stored archive, peeks only 64-byte/64-KiB image headers directly
 * inside the ZIP without extracting a single file to disk) to determine if any page needs
 * transcoding or downscaling.
 */
async function inspectCbzEligibility(
  zipPath: string,
  targetFormat: CbzTargetFormat,
  allPages: boolean,
  overwrite: boolean,
  maxHeight?: number,
): Promise<{ valid: boolean; eligible: boolean; candidateCount: number }> {
  const res = await withZipArchive(zipPath, async (archive) => {
    let formatEligibleCount = 0;
    for (const entry of archive.entries) {
      if (
        isEligibleCbzPage(
          entry.fileName,
          targetFormat,
          allPages,
          overwrite,
          false,
        )
      ) {
        formatEligibleCount++;
      }
    }
    if (formatEligibleCount > 0) {
      return {
        valid: true,
        eligible: true,
        candidateCount: formatEligibleCount,
      };
    }
    if (!maxHeight) {
      return { valid: true, eligible: false, candidateCount: 0 };
    }

    // All pages are already in the target format — peek Stored image headers directly
    // inside the ZIP to skip archives whose pages are already <= maxHeight!
    const imageEntries = archive.entries.filter((e) =>
      isEligibleCbzPage(e.fileName, targetFormat, allPages, overwrite, true)
    );
    if (imageEntries.length === 0) {
      return { valid: true, eligible: false, candidateCount: 0 };
    }

    for (const entry of imageEntries) {
      if (entry.compressionMethod !== 0) {
        // Deflated entry: fall back to extraction to check dimensions
        return {
          valid: true,
          eligible: true,
          candidateCount: imageEntries.length,
        };
      }
      const ext = extname(entry.fileName).toLowerCase();
      const probeBytes = ext === ".jpg" || ext === ".jpeg" ? 65536 : 64;
      const prefix = await archive.readStoredEntryPrefix(entry, probeBytes);
      const dims = prefix ? parseImageDimensionsFromBytes(prefix) : undefined;
      if (!dims || dims.height > maxHeight) {
        return {
          valid: true,
          eligible: true,
          candidateCount: imageEntries.length,
        };
      }
    }

    return { valid: true, eligible: false, candidateCount: 0 };
  });

  if (!res) return { valid: false, eligible: false, candidateCount: 0 };
  return res;
}

/**
 * Re-encodes lossless `.png`/`.bmp`/`.tif` comic pages (or all image pages when
 * `--all-pages` is passed) inside local `.cbz` archives into high-quality WebP,
 * AVIF, or JPEG (using `cwebp`, `avifenc`, `magick`, or `ffmpeg`). Uses SQLite
 * `metadata_cache` (0 ms repeat skips) + in-ZIP Central Directory & Stored image
 * header peeks (~2 ms without extracting) to skip already-optimized archives,
 * keeps the smaller of original vs re-encoded per page, and preserves `originalApiHash`
 * so subsequent `sync`/`verify` runs never re-download the archive.
 */
export async function optimizeCbzLibrary(
  items: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
  stateStore?: LibraryStateStore,
): Promise<OptimizeCbzResult> {
  // Include both native .cbz items and converted .cbr -> .cbz siblings on disk
  const cbzCandidates: DownloadInfo[] = [];
  const seenCbzPaths = new Set<string>();
  const cbrSiblingPairs: Array<{ item: DownloadInfo; cbzPath: string }> = [];
  for (const d of items) {
    const lower = d.fileName.toLowerCase();
    if (lower.endsWith(".cbz")) {
      const resolved = resolve(d.filePath);
      if (!seenCbzPaths.has(resolved)) {
        seenCbzPaths.add(resolved);
        cbzCandidates.push(d);
      }
    } else if (lower.endsWith(".cbr")) {
      const cbzPath = resolve(replaceFileExtension(d.filePath, ".cbz"));
      if (!seenCbzPaths.has(cbzPath)) {
        cbrSiblingPairs.push({ item: d, cbzPath });
      }
    }
  }
  if (cbrSiblingPairs.length > 0) {
    const sibStats = await statFilesBatched(
      cbrSiblingPairs.map((p) => p.cbzPath),
    );
    for (const { item, cbzPath } of cbrSiblingPairs) {
      const st = sibStats.get(cbzPath);
      if (st && st.isFile && st.size > 0 && !seenCbzPaths.has(cbzPath)) {
        seenCbzPaths.add(cbzPath);
        cbzCandidates.push({
          ...item,
          filePath: cbzPath,
          fileName: basename(cbzPath),
        });
      }
    }
  }
  const cbzItems = cbzCandidates;
  const rawFmt = options.cbzFormat?.toLowerCase();
  const targetFormat: CbzTargetFormat = rawFmt === "jpg" || rawFmt === "jpeg"
    ? "jpg"
    : rawFmt === "avif"
    ? "avif"
    : "webp";
  const allPages = Boolean(options.allPages);
  const overwrite = Boolean(options.overwrite);
  const maxHeight = options.cbzMaxHeight && options.cbzMaxHeight >= 200
    ? Math.round(options.cbzMaxHeight)
    : undefined;
  const quality = Math.max(
    1,
    Math.min(100, Math.round(options.cbzQuality ?? 82)),
  );
  const minSavingsPct = Math.max(
    0,
    Math.min(95, options.cbzMinSavings ?? 10),
  );
  const dryRun = Boolean(options.dryRun);
  const defaultDryEncoder: CbzImageEncoder = targetFormat === "avif"
    ? (maxHeight ? "ffmpeg" : "avifenc")
    : targetFormat === "jpg"
    ? "magick"
    : "cwebp";
  const encoder = dryRun
    ? (await detectImageEncoder(targetFormat)) ?? defaultDryEncoder
    : await detectImageEncoder(targetFormat);
  // `avifenc` lacks built-in scaling; detect `magick`/`ffmpeg` for oversized AVIF pages
  const resizeEncoder: CbzImageEncoder | undefined = maxHeight
    ? (encoder === "avifenc"
      ? (dryRun
        ? (await detectImageEncoder("avif", true)) ?? "ffmpeg"
        : await detectImageEncoder("avif", true))
      : encoder)
    : encoder;

  if (!encoder) {
    const errMsg = targetFormat === "webp"
      ? "No WebP encoder found (install `cwebp` via `webp`, ImageMagick `magick`, or `ffmpeg`)"
      : targetFormat === "avif"
      ? "No AVIF encoder found (install `avifenc` via `libavif-bin`, ImageMagick `magick`, or `ffmpeg`)"
      : "No JPEG encoder found (install ImageMagick `magick` or `ffmpeg`)";
    progress?.stop();
    progressLog(progress, yellow(`optimize-cbz: ${errMsg}`));
    const empty: OptimizeCbzResult = {
      scanned: cbzItems.length,
      optimized: 0,
      skippedCached: 0,
      skippedNoPng: 0,
      skippedLowSavings: 0,
      skippedMissing: 0,
      failed: cbzItems.length > 0 ? 1 : 0,
      failures: cbzItems.length > 0
        ? [{ fileName: "(encoder)", filePath: "", reason: errMsg }]
        : [],
      pagesDownscaled: 0,
      bytesBefore: 0,
      bytesAfter: 0,
      bytesSaved: 0,
      dryRun,
    };
    if (options.json) writeRawStdout(`${JSON.stringify(empty, null, 2)}\n`);
    return empty;
  }

  if (maxHeight && !resizeEncoder && !dryRun) {
    progressLog(
      progress,
      yellow(
        `optimize-cbz: --cbz-max-height ${maxHeight} with AVIF requires \`magick\` or \`ffmpeg\` for downscaling (falling back to no resize).`,
      ),
    );
  }

  const statMap = await statFilesBatched(cbzItems.map((d) => d.filePath));
  const rawChecksums = unwrapChecksumsMap(checksums);
  const optSig = `${targetFormat}:q${quality}:h${maxHeight ?? 0}:all${
    allPages ? 1 : 0
  }:min${minSavingsPct}`;
  const cachedDecisions = !overwrite && stateStore
    ? stateStore.loadCachedMetadataBySource("optimize-cbz")
    : undefined;
  const pendingDecisionWrites: Array<{
    cacheKey: string;
    source: string;
    payload: Record<string, unknown>;
  }> = [];
  const flushDecisionCache = () => {
    if (!stateStore || pendingDecisionWrites.length === 0) return;
    try {
      stateStore.setCachedMetadataBatch(pendingDecisionWrites);
    } catch {
      // Non-fatal cache write error
    }
    pendingDecisionWrites.length = 0;
  };
  const recordDecision = (
    cacheKey: string,
    size: number,
    mtimeMs: number,
    status: CachedOptDecision["status"],
  ) => {
    if (dryRun || !stateStore) return;
    pendingDecisionWrites.push({
      cacheKey: `optimize-cbz:${cacheKey}`,
      source: "optimize-cbz",
      payload: { sig: optSig, size, mtimeMs, status },
    });
    if (pendingDecisionWrites.length >= 25) {
      flushDecisionCache();
    }
  };

  let optimized = 0;
  let skippedCached = 0;
  let skippedNoPng = 0;
  let skippedLowSavings = 0;
  let skippedMissing = 0;
  let failed = 0;
  const failures: OptimizationFailure[] = [];
  let pagesDownscaled = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;

  const recordCbzFailure = (item: DownloadInfo, reason: string) => {
    failed++;
    failures.push({
      fileName: item.fileName,
      filePath: item.filePath,
      reason,
    });
    progressLog(
      progress,
      yellow(`Failed optimizing ${item.fileName}: ${reason}`),
    );
  };

  if (!options.json && cbzItems.length > 0) {
    progressLog(
      progress,
      `${
        dryRun ? "[Dry Run] Scanning" : "Optimizing"
      } ${cbzItems.length} .cbz archive(s) -> .${targetFormat} (encoder=${encoder}, q=${quality}${
        maxHeight ? `, max-height=${maxHeight}px` : ""
      }${allPages ? ", all-pages" : ", lossless-only"})...`,
    );
  }

  interface CbzInspectItem {
    item: DownloadInfo;
    st: Deno.FileInfo;
    itemCacheKey: string;
    itemMtimeMs: number;
  }
  interface CbzWorkItem extends CbzInspectItem {
    candidateCount: number;
  }

  // Phase 1: 0 ms in-memory filter (missing files + SQLite optimization-decision cache)
  const needsInspect: CbzInspectItem[] = [];
  for (const item of cbzItems) {
    if (signal?.aborted) break;
    const st = statMap.get(item.filePath);
    if (!st || !st.isFile || st.size === 0) {
      skippedMissing++;
      continue;
    }
    const itemCacheKey = getChecksumCacheKey(
      item.filePath,
      item.fileName,
      options.downloadFolder,
    );
    const itemMtimeMs = st.mtime?.getTime() ?? 0;

    if (cachedDecisions) {
      const prevDecision = parseCachedOptDecision(
        cachedDecisions.get(`optimize-cbz:${itemCacheKey}`),
      );
      if (
        prevDecision &&
        prevDecision.sig === optSig &&
        prevDecision.size === st.size &&
        Math.abs(prevDecision.mtimeMs - itemMtimeMs) < 2000
      ) {
        skippedCached++;
        continue;
      }
    }
    needsInspect.push({ item, st, itemCacheKey, itemMtimeMs });
  }

  let optBar: ReturnType<MultiBarWrapper["create"]> | undefined;
  let scanBar: ReturnType<MultiBarWrapper["create"]> | undefined;

  try {
    // Phase 2: Parallel Central Directory + in-ZIP Stored image header pre-scan
    const orderedWork: Array<CbzWorkItem | undefined> = new Array(
      needsInspect.length,
    );
    if (needsInspect.length > 0 && !signal?.aborted) {
      scanBar = progress && !options.json
        ? progress.create(needsInspect.length, 0, {
          file: "Checking CBZ headers",
        })
        : undefined;
      const prescanConcurrency = Math.min(
        8,
        Math.max(4, options.hashParallel || 4),
      );
      let nextInspectIdx = 0;
      const runInspectWorker = async () => {
        while (nextInspectIdx < needsInspect.length && !signal?.aborted) {
          const idx = nextInspectIdx++;
          const entry = needsInspect[idx];
          try {
            const eligibility = await inspectCbzEligibility(
              entry.item.filePath,
              targetFormat,
              allPages,
              overwrite,
              maxHeight,
            );
            if (!eligibility.valid) {
              recordCbzFailure(
                entry.item,
                "Invalid or unreadable ZIP Central Directory",
              );
            } else if (!eligibility.eligible) {
              skippedNoPng++;
              recordDecision(
                entry.itemCacheKey,
                entry.st.size,
                entry.itemMtimeMs,
                "no_eligible",
              );
            } else {
              orderedWork[idx] = {
                ...entry,
                candidateCount: eligibility.candidateCount,
              };
            }
          } catch (err) {
            if (!signal?.aborted) {
              recordCbzFailure(
                entry.item,
                err instanceof Error ? err.message : String(err),
              );
            }
          } finally {
            scanBar?.increment(1, { file: `Checking: ${entry.item.fileName}` });
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(prescanConcurrency, needsInspect.length) },
          () => runInspectWorker(),
        ),
      );
      flushDecisionCache();
      if (scanBar && progress) {
        progress.remove(scanBar);
        scanBar = undefined;
      }
    }

    const toOptimize = orderedWork.filter(
      (x): x is CbzWorkItem => x !== undefined,
    );

    if (
      !options.json &&
      !dryRun &&
      cbzItems.length > 0 &&
      (skippedCached > 0 || skippedNoPng > 0)
    ) {
      progressLog(
        progress,
        `Pre-scan complete: ${toOptimize.length} to optimize, ${
          skippedCached + skippedNoPng
        } skipped (${skippedCached} cached, ${skippedNoPng} already optimal).`,
      );
    }

    optBar = progress && toOptimize.length > 0 && !options.json
      ? progress.create(toOptimize.length, 0, { file: "Optimizing CBZ" })
      : undefined;
    if (progress && toOptimize.length > 0 && !options.json && !dryRun) {
      progress.setSummaryProvider(() => {
        const saved = Math.max(0, bytesBefore - bytesAfter);
        const skipped = skippedCached + skippedNoPng + skippedLowSavings +
          skippedMissing;
        return `Optimized: ${optimized} | Skipped: ${skipped}${
          skippedCached > 0 ? ` (${skippedCached} cached)` : ""
        }${
          pagesDownscaled > 0 ? ` | Downscaled: ${pagesDownscaled} pgs` : ""
        } | Saved: ${formatBytes(saved)}${
          failed > 0 ? ` | Failed: ${failed}` : ""
        }`;
      });
    }

    // Phase 3: Extract, transcode, and repack only eligible archives
    for (const work of toOptimize) {
      if (signal?.aborted) break;
      const { item, st, itemCacheKey, itemMtimeMs, candidateCount } = work;

      if (dryRun) {
        progressLog(
          progress,
          `[Dry Run] Would optimize up to ${candidateCount} page(s) in ${item.fileName} -> .${targetFormat} (q=${quality}${
            maxHeight ? `, max-height=${maxHeight}px` : ""
          })`,
        );
        optimized++;
        optBar?.increment(1, { file: item.fileName });
        continue;
      }

      optBar?.update(optBar.getValue(), {
        file: `Extracting: ${item.fileName}`,
      });
      const stagingDir = await pickStagingDir(
        item.filePath,
        st.size,
        "cbr2cbz",
      );
      registerActiveStagingDir(stagingDir);
      let pageBar: ReturnType<MultiBarWrapper["create"]> | undefined;
      try {
        await Deno.mkdir(stagingDir, { recursive: true });
        const extRes = await extractZipArchiveDetailed(
          item.filePath,
          stagingDir,
          { signal },
        );
        if (signal?.aborted) break;
        if (extRes.status !== "extracted") {
          recordCbzFailure(
            item,
            extRes.reason
              ? `ZIP extraction failed (${extRes.status}): ${extRes.reason}`
              : `ZIP extraction failed (${extRes.status})`,
          );
          continue;
        }
        const extractedFiles = (await collectFilesRecursive(stagingDir))
          .sort((a, b) => numericCollator.compare(a, b));
        const targetPages = extractedFiles.filter((f) =>
          isEligibleCbzPage(
            relative(stagingDir, f),
            targetFormat,
            allPages,
            overwrite,
            Boolean(maxHeight),
          )
        );
        if (targetPages.length === 0) {
          skippedNoPng++;
          recordDecision(itemCacheKey, st.size, itemMtimeMs, "no_eligible");
          continue;
        }

        optBar?.update(optBar.getValue(), { file: item.fileName });
        pageBar = progress && !options.json
          ? progress.create(targetPages.length, 0, {
            file: `Encoding pages (${item.fileName})`,
          })
          : undefined;

        const newExt = `.${targetFormat}`;
        const entries: StoredZipSourceEntry[] = [];
        let transcodedCount = 0;
        let archiveDownscaled = 0;
        const encConcurrency = Math.max(
          1,
          Math.min(options.hashParallel || 4, 8),
        );
        const replacements = new Map<string, { rel: string; path: string }>();

        // Continuous pull-worker pool keeps all CPU cores busy without wave-barrier stalls
        let nextPageIdx = 0;
        const runPageWorker = async () => {
          while (nextPageIdx < targetPages.length && !signal?.aborted) {
            const srcPagePath = targetPages[nextPageIdx++];
            const pageLabel = basename(srcPagePath);
            try {
              const relPage = relative(stagingDir, srcPagePath);
              let downscaleHeight: number | undefined;
              if (maxHeight) {
                const dims = await readImageDimensions(srcPagePath);
                if (dims && dims.height > maxHeight) {
                  downscaleHeight = maxHeight;
                }
              }
              // If height is already <= maxHeight and page wouldn't otherwise be transcoded, skip!
              if (
                !downscaleHeight &&
                !isEligibleCbzPage(
                  relPage,
                  targetFormat,
                  allPages,
                  overwrite,
                  false,
                )
              ) {
                continue;
              }
              const pageEncoder = downscaleHeight && resizeEncoder
                ? resizeEncoder
                : encoder;
              const effectiveDownscale = pageEncoder === "avifenc"
                ? undefined
                : downscaleHeight;
              const sameExt = extname(srcPagePath).toLowerCase() === newExt;
              const dstPath = sameExt
                ? `${srcPagePath}.reenc${newExt}`
                : replaceFileExtension(srcPagePath, newExt);
              const finalRel = relative(
                stagingDir,
                replaceFileExtension(srcPagePath, newExt),
              ).replaceAll("\\", "/");
              const ok = await transcodeComicImage(
                pageEncoder,
                srcPagePath,
                dstPath,
                targetFormat,
                quality,
                effectiveDownscale,
                signal,
              );
              if (ok) {
                const [origSt, newSt] = await Promise.all([
                  Deno.stat(srcPagePath),
                  Deno.stat(dstPath),
                ]);
                if (newSt.size < origSt.size) {
                  replacements.set(srcPagePath, {
                    rel: finalRel,
                    path: dstPath,
                  });
                  transcodedCount++;
                  if (effectiveDownscale) archiveDownscaled++;
                } else {
                  await Deno.remove(dstPath).catch(() => {});
                }
              }
            } finally {
              pageBar?.increment(1, { file: `Page: ${pageLabel}` });
            }
          }
        };
        await Promise.all(
          Array.from(
            { length: Math.min(encConcurrency, targetPages.length) },
            () => runPageWorker(),
          ),
        );

        if (pageBar && progress) {
          progress.remove(pageBar);
          pageBar = undefined;
        }

        if (signal?.aborted) break;
        if (transcodedCount === 0) {
          skippedLowSavings++;
          recordDecision(itemCacheKey, st.size, itemMtimeMs, "low_savings");
          continue;
        }

        optBar?.update(optBar.getValue(), {
          file: `Repacking: ${item.fileName}`,
        });

        for (const f of extractedFiles) {
          const rep = replacements.get(f);
          if (rep) {
            entries.push({ name: rep.rel, filePath: rep.path });
          } else {
            entries.push({
              name: relative(stagingDir, f).replaceAll("\\", "/"),
              filePath: f,
            });
          }
        }

        const candidateCbz = `${item.filePath}.${
          crypto.randomUUID().slice(0, 8)
        }.opt.cbz`;
        const wrote = await writeStoredZipDetailed(candidateCbz, entries, {
          computeSha1: true,
          sync: true,
        });
        if (signal?.aborted || !wrote.ok || !wrote.size) {
          await Deno.remove(candidateCbz).catch(() => {});
          if (!signal?.aborted) {
            recordCbzFailure(
              item,
              wrote.reason
                ? `Failed writing optimized CBZ: ${wrote.reason}`
                : "Failed writing optimized CBZ (empty or incomplete output)",
            );
          }
          continue;
        }

        const savingsPct = ((st.size - wrote.size) / st.size) * 100;
        if (savingsPct < minSavingsPct) {
          await Deno.remove(candidateCbz).catch(() => {});
          skippedLowSavings++;
          recordDecision(itemCacheKey, st.size, itemMtimeMs, "low_savings");
          continue;
        }

        await renameWithWindowsRetry(candidateCbz, item.filePath);
        if (options.preserveMtime && !isNaN(item.date.getTime())) {
          await Deno.utime(item.filePath, item.date, item.date).catch(() => {});
        }
        const newStat = await Deno.stat(item.filePath);
        const cacheKey = itemCacheKey;
        const prev = rawChecksums[cacheKey];
        checksums[cacheKey] = {
          ...prev,
          ...(wrote.sha1 ? { sha1: wrote.sha1 } : {}),
          verifiedSize: newStat.size,
          ...(newStat.mtime ? { verifiedMtime: newStat.mtime.getTime() } : {}),
          embeddedComicInfo: true,
          originalApiHash: prev?.originalApiHash ??
            getExpectedApiHashFingerprint(item),
          lastVerifiedAt: Date.now(),
        };
        recordDecision(
          cacheKey,
          newStat.size,
          newStat.mtime?.getTime() ?? 0,
          "optimized",
        );

        bytesBefore += st.size;
        bytesAfter += newStat.size;
        pagesDownscaled += archiveDownscaled;
        optimized++;
        progressDebug(
          progress,
          `Optimized ${item.fileName}: ${formatBytes(st.size)} -> ${
            formatBytes(newStat.size)
          } (-${savingsPct.toFixed(1)}%)`,
        );
      } catch (err) {
        if (signal?.aborted) break;
        recordCbzFailure(
          item,
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        if (pageBar && progress) {
          progress.remove(pageBar);
          pageBar = undefined;
        }
        await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
        unregisterActiveStagingDir(stagingDir);
        optBar?.increment(1, { file: item.fileName });
      }
    }
  } finally {
    if (scanBar && progress) {
      progress.remove(scanBar);
      scanBar = undefined;
    }
    flushDecisionCache();
  }
  progress?.setSummaryProvider(undefined);
  if (optBar && progress) progress.remove(optBar);
  progress?.stop();

  const bytesSaved = Math.max(0, bytesBefore - bytesAfter);
  const result: OptimizeCbzResult = {
    scanned: cbzItems.length,
    optimized,
    skippedCached,
    skippedNoPng,
    skippedLowSavings,
    skippedMissing,
    failed,
    failures,
    pagesDownscaled,
    bytesBefore,
    bytesAfter,
    bytesSaved,
    encoder,
    dryRun,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== CBZ Image Optimization Summary ===")}`);
    console.log(
      `  Encoder         : ${encoder} (.${targetFormat}, q=${quality}${
        maxHeight ? `, max-height=${maxHeight}px` : ""
      }${allPages ? ", all-pages" : ", lossless-only"})`,
    );
    console.log(`  CBZ Scanned     : ${cbzItems.length}`);
    console.log(
      `  ${dryRun ? "Would Optimize  " : "Optimized       "}: ${
        green(String(optimized))
      }`,
    );
    if (pagesDownscaled > 0) {
      console.log(`  Pages Downscaled: ${green(String(pagesDownscaled))}`);
    }
    if (skippedCached > 0) {
      console.log(`  Cached Skip     : ${skippedCached}`);
    }
    console.log(`  No Eligible Pgs : ${skippedNoPng}`);
    console.log(`  Low Savings Skip: ${skippedLowSavings}`);
    if (bytesBefore > 0) {
      const pct = ((bytesSaved / bytesBefore) * 100).toFixed(1);
      console.log(
        `  Space Reclaimed : ${green(formatBytes(bytesSaved))} (${pct}% of ${
          formatBytes(bytesBefore)
        })`,
      );
    }
    if (failed > 0) {
      console.log(`  Failed          : ${yellow(String(failed))}`);
      for (const f of failures.slice(0, 40)) {
        console.log(`    - ${yellow(f.fileName)}: ${f.reason}`);
      }
      if (failures.length > 40) {
        console.log(
          `    ... and ${
            failures.length - 40
          } more failure(s) (use --json for full output).`,
        );
      }
    }
    console.log("");
  }

  return result;
}
