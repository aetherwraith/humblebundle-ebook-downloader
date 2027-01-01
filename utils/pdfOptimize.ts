import { dirname, resolve } from "@std/path";
import { cyan, green, yellow } from "@std/fmt/colors";
import { OptimizationFailure } from "./cbr2cbz.ts";
import {
  getChecksumCacheKey,
  getExpectedApiHashFingerprint,
  moveFileCrossDevice,
} from "./checksums.ts";
import { validateFileStructure } from "./fileValidator.ts";
import { formatBytes } from "./formatNumbers.ts";
import { getAvailableDiskSpaceBytes, statFilesBatched } from "./fsWalk.ts";
import { parseSize } from "./generic.ts";
import { hashFileDirect } from "./hasher.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import { LibraryStateStore, unwrapChecksumsMap } from "./sqliteCatalog.ts";
import { readFileRange } from "./zipReader.ts";
import { Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";

export type PdfOptimizePreset =
  | "screen"
  | "ebook"
  | "printer"
  | "prepress"
  | "lossless";

export interface OptimizePdfResult {
  scanned: number;
  optimized: number;
  skippedTooSmall: number;
  skippedAlreadyOptimized: number;
  skippedEncrypted: number;
  skippedLowSavings: number;
  skippedMissing: number;
  failed: number;
  failures: OptimizationFailure[];
  bytesBefore: number;
  bytesAfter: number;
  bytesSaved: number;
  tool?: string;
  preset: PdfOptimizePreset;
  dpi?: number;
  dryRun: boolean;
}

const latin1Decoder = new TextDecoder("latin1");
const utf8Decoder = new TextDecoder();

/**
 * Checks whether a PDF declares an `/Encrypt` dictionary in its trailer (DRM / password lock).
 */
export async function isPdfEncrypted(
  filePath: string,
  fileSize: number,
): Promise<boolean> {
  let f: Deno.FsFile | undefined;
  try {
    f = await Deno.open(filePath, { read: true });
    const tailLen = Math.min(fileSize, 65536);
    const tail = latin1Decoder.decode(
      await readFileRange(f, Math.max(0, fileSize - tailLen), tailLen),
    );
    return /\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(tail);
  } catch {
    return false;
  } finally {
    try {
      f?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Builds Ghostscript `pdfwrite` CLI arguments for a given preset and optional custom DPI.
 */
export function buildGhostscriptArgs(
  srcPath: string,
  outPath: string,
  preset: Exclude<PdfOptimizePreset, "lossless">,
  dpi?: number,
): string[] {
  const args = [
    "-sDEVICE=pdfwrite",
    "-dCompatibilityLevel=1.5",
    `-dPDFSETTINGS=/${preset}`,
    "-dNOPAUSE",
    "-dQUIET",
    "-dBATCH",
    "-dSAFER",
    "-dAutoRotatePages=/None",
    "-dDetectDuplicateImages=true",
    "-dCompressFonts=true",
    "-dSubsetFonts=true",
  ];
  if (dpi && Number.isFinite(dpi) && dpi >= 72) {
    const rounded = Math.round(dpi);
    args.push(
      "-dDownsampleColorImages=true",
      "-dColorImageDownsampleType=/Bicubic",
      `-dColorImageResolution=${rounded}`,
      "-dColorImageDownsampleThreshold=1.1",
      "-dDownsampleGrayImages=true",
      "-dGrayImageDownsampleType=/Bicubic",
      `-dGrayImageResolution=${rounded}`,
      "-dGrayImageDownsampleThreshold=1.1",
      "-dDownsampleMonoImages=true",
      `-dMonoImageResolution=${Math.max(rounded, 300)}`,
    );
  }
  args.push(`-sOutputFile=${outPath}`, srcPath);
  return args;
}

async function detectCommand(
  candidates: string[],
): Promise<string | undefined> {
  for (const cmd of candidates) {
    try {
      const res = await new Deno.Command(cmd, {
        args: ["--version"],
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

export function parsePdfInfoPageCount(stdout: string): number | undefined {
  const m = stdout.match(/^Pages:\s*(\d+)\s*$/m);
  if (!m?.[1]) return undefined;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

async function getPdfPageCount(
  pdfInfoBin: string | undefined,
  filePath: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (!pdfInfoBin) return undefined;
  try {
    const res = await new Deno.Command(pdfInfoBin, {
      args: [filePath],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
      signal,
    }).output();
    if (!res.success) return undefined;
    return parsePdfInfoPageCount(utf8Decoder.decode(res.stdout));
  } catch {
    return undefined;
  }
}

async function pickPdfTempOutputPath(
  targetFile: string,
  estimatedSizeBytes: number,
): Promise<string> {
  const suffix = `humble-optpdf-${crypto.randomUUID().slice(0, 8)}.pdf.tmp`;
  if (Deno.build.os !== "windows") {
    const tmpRoot = "/tmp";
    const avail = await getAvailableDiskSpaceBytes(tmpRoot);
    const needed = estimatedSizeBytes + 128 * 1024 * 1024;
    if (avail !== undefined && avail >= needed) {
      return resolve(tmpRoot, suffix);
    }
  }
  return resolve(dirname(targetFile), `.${suffix}`);
}

/**
 * Optimizes large local `.pdf` files via Ghostscript (`gs`, preserving vector text,
 * TOC bookmarks, and links while downsampling oversized embedded print images) or
 * lossless `qpdf` (`--pdf-preset lossless`). Verifies structure & page-count parity
 * before replacing, and preserves `originalApiHash` in `checksums` so future
 * `sync` / `verify` runs never re-download optimized PDFs.
 */
export async function optimizePdfLibrary(
  items: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
  stateStore?: LibraryStateStore,
): Promise<OptimizePdfResult> {
  const pdfItems = items.filter((d) =>
    d.fileName.toLowerCase().endsWith(".pdf")
  );
  const rawPreset = (options.pdfPreset ?? "ebook").toLowerCase();
  const preset: PdfOptimizePreset = rawPreset === "screen" ||
      rawPreset === "ebook" ||
      rawPreset === "printer" ||
      rawPreset === "prepress" ||
      rawPreset === "lossless"
    ? rawPreset
    : "ebook";
  const dpi = options.pdfDpi && options.pdfDpi >= 72
    ? Math.round(options.pdfDpi)
    : undefined;
  const minSizeBytes = parseSize(options.pdfMinSize ?? "20MB") ??
    20 * 1024 * 1024;
  const minSavingsPct = Math.max(
    0,
    Math.min(95, options.pdfMinSavings ?? 15),
  );
  const overwrite = Boolean(options.overwrite);
  const dryRun = Boolean(options.dryRun);

  const gsCandidates = Deno.build.os === "windows"
    ? ["gswin64c", "gswin32c", "gs"]
    : ["gs"];
  const toolCandidates = preset === "lossless" ? ["qpdf"] : gsCandidates;
  const detectedTool = await detectCommand(toolCandidates);
  const tool = dryRun ? (detectedTool ?? toolCandidates[0]) : detectedTool;

  if (!tool) {
    const hint = preset === "lossless"
      ? "No `qpdf` binary found (install `qpdf`)"
      : "No Ghostscript binary found (install `ghostscript` for `gs`)";
    progress?.stop();
    progressLog(progress, yellow(`optimize-pdf: ${hint}`));
    const empty: OptimizePdfResult = {
      scanned: pdfItems.length,
      optimized: 0,
      skippedTooSmall: 0,
      skippedAlreadyOptimized: 0,
      skippedEncrypted: 0,
      skippedLowSavings: 0,
      skippedMissing: 0,
      failed: pdfItems.length > 0 ? 1 : 0,
      failures: pdfItems.length > 0
        ? [{ fileName: "(tool)", filePath: "", reason: hint }]
        : [],
      bytesBefore: 0,
      bytesAfter: 0,
      bytesSaved: 0,
      preset,
      dpi,
      dryRun,
    };
    if (options.json) writeRawStdout(`${JSON.stringify(empty, null, 2)}\n`);
    return empty;
  }

  const pdfInfoBin = dryRun ? undefined : await detectCommand(["pdfinfo"]);
  const statMap = await statFilesBatched(pdfItems.map((d) => d.filePath));
  const rawChecksums = unwrapChecksumsMap(checksums);
  const pdfOptSig = `${preset}:dpi${dpi ?? 0}:min${minSavingsPct}`;
  const cachedPdfSkips = !overwrite && stateStore
    ? stateStore.loadCachedMetadataBySource("optimize-pdf")
    : undefined;
  const pendingPdfDecisions: Array<{
    cacheKey: string;
    source: string;
    payload: Record<string, unknown>;
  }> = [];
  const flushPdfDecisionCache = () => {
    if (!stateStore || pendingPdfDecisions.length === 0) return;
    try {
      stateStore.setCachedMetadataBatch(pendingPdfDecisions);
    } catch {
      // Non-fatal cache write error
    }
    pendingPdfDecisions.length = 0;
  };
  const recordPdfSkip = (cacheKey: string, size: number, mtimeMs: number) => {
    if (dryRun || !stateStore) return;
    pendingPdfDecisions.push({
      cacheKey: `optimize-pdf:${cacheKey}`,
      source: "optimize-pdf",
      payload: { sig: pdfOptSig, size, mtimeMs, status: "low_savings" },
    });
    if (pendingPdfDecisions.length >= 25) {
      flushPdfDecisionCache();
    }
  };

  let optimized = 0;
  let skippedTooSmall = 0;
  let skippedAlreadyOptimized = 0;
  let skippedEncrypted = 0;
  let skippedLowSavings = 0;
  let skippedMissing = 0;
  let failed = 0;
  const failures: OptimizationFailure[] = [];
  let bytesBefore = 0;
  let bytesAfter = 0;

  const recordPdfFailure = (item: DownloadInfo, reason: string) => {
    failed++;
    failures.push({
      fileName: item.fileName,
      filePath: item.filePath,
      reason,
    });
    progressLog(
      progress,
      yellow(`Failed optimizing PDF ${item.fileName}: ${reason}`),
    );
  };

  if (!options.json && pdfItems.length > 0) {
    progressLog(
      progress,
      `${
        dryRun ? "[Dry Run] Scanning" : "Optimizing"
      } ${pdfItems.length} .pdf file(s) (tool=${tool}, preset=${preset}${
        dpi ? `, dpi=${dpi}` : ""
      }, min-size=${
        formatBytes(minSizeBytes)
      }, min-savings=${minSavingsPct}%)...`,
    );
  }

  const pdfBar = progress && pdfItems.length > 0 && !options.json
    ? progress.create(pdfItems.length, 0, { file: "Optimizing PDF" })
    : undefined;
  if (progress && pdfItems.length > 0 && !options.json && !dryRun) {
    progress.setSummaryProvider(() => {
      const saved = Math.max(0, bytesBefore - bytesAfter);
      const skipped = skippedTooSmall + skippedAlreadyOptimized +
        skippedEncrypted + skippedLowSavings + skippedMissing;
      return `Optimized: ${optimized} | Skipped: ${skipped} | Saved: ${
        formatBytes(saved)
      }${failed > 0 ? ` | Failed: ${failed}` : ""}`;
    });
  }

  const concurrency = Math.max(1, Math.min(options.hashParallel || 2, 8));
  let nextIdx = 0;

  const runWorker = async () => {
    while (nextIdx < pdfItems.length && !signal?.aborted) {
      const item = pdfItems[nextIdx++];
      const st = statMap.get(item.filePath);
      if (!st || !st.isFile || st.size === 0) {
        skippedMissing++;
        pdfBar?.increment(1, { file: item.fileName });
        continue;
      }

      if (st.size < minSizeBytes) {
        skippedTooSmall++;
        pdfBar?.increment(1, { file: item.fileName });
        continue;
      }

      const cacheKey = getChecksumCacheKey(
        item.filePath,
        item.fileName,
        options.downloadFolder,
      );
      const prev = rawChecksums[cacheKey];
      const itemMtimeMs = st.mtime?.getTime() ?? 0;
      if (
        !overwrite &&
        prev?.embeddedComicInfo === true &&
        prev.verifiedSize === st.size
      ) {
        skippedAlreadyOptimized++;
        pdfBar?.increment(1, { file: item.fileName });
        continue;
      }
      if (cachedPdfSkips) {
        const cached = cachedPdfSkips.get(`optimize-pdf:${cacheKey}`);
        if (
          cached &&
          cached.sig === pdfOptSig &&
          cached.size === st.size &&
          typeof cached.mtimeMs === "number" &&
          Math.abs(cached.mtimeMs - itemMtimeMs) < 2000
        ) {
          skippedLowSavings++;
          pdfBar?.increment(1, { file: item.fileName });
          continue;
        }
      }

      if (await isPdfEncrypted(item.filePath, st.size)) {
        skippedEncrypted++;
        progressDebug(
          progress,
          `Skipping encrypted/DRM PDF: ${item.fileName}`,
        );
        pdfBar?.increment(1, { file: item.fileName });
        continue;
      }

      if (dryRun) {
        progressLog(
          progress,
          `[Dry Run] Would optimize PDF (${
            formatBytes(st.size)
          }): ${item.fileName} (preset=${preset}${dpi ? `, dpi=${dpi}` : ""})`,
        );
        optimized++;
        pdfBar?.increment(1, { file: item.fileName });
        continue;
      }

      const tmpOut = await pickPdfTempOutputPath(item.filePath, st.size);
      try {
        const origPages = await getPdfPageCount(
          pdfInfoBin,
          item.filePath,
          signal,
        );
        const args = preset === "lossless"
          ? [
            "--object-streams=generate",
            "--recompress-flate",
            "--linearize",
            item.filePath,
            tmpOut,
          ]
          : buildGhostscriptArgs(item.filePath, tmpOut, preset, dpi);

        const out = await new Deno.Command(tool, {
          args,
          stdin: "null",
          stdout: "null",
          stderr: "piped",
          signal,
        }).output();

        if (signal?.aborted) {
          await Deno.remove(tmpOut).catch(() => {});
          break;
        }
        // qpdf returns exit code 3 for warnings when output was still written cleanly
        const okExit = out.success || (preset === "lossless" && out.code === 3);
        if (!okExit) {
          await Deno.remove(tmpOut).catch(() => {});
          const errText = utf8Decoder.decode(out.stderr).trim().slice(0, 200);
          recordPdfFailure(
            item,
            `${tool} failed: ${errText || `exit ${out.code}`}`,
          );
          continue;
        }

        const outStat = await Deno.stat(tmpOut).catch(() => undefined);
        if (!outStat || !outStat.isFile || outStat.size === 0) {
          await Deno.remove(tmpOut).catch(() => {});
          recordPdfFailure(item, `${tool} produced an empty or missing output`);
          continue;
        }

        const savingsPct = ((st.size - outStat.size) / st.size) * 100;
        if (savingsPct < minSavingsPct) {
          await Deno.remove(tmpOut).catch(() => {});
          skippedLowSavings++;
          recordPdfSkip(cacheKey, st.size, itemMtimeMs);
          progressDebug(
            progress,
            `Skipping ${item.fileName}: only ${
              savingsPct.toFixed(1)
            }% smaller (< ${minSavingsPct}%)`,
          );
          continue;
        }

        // Validate output PDF structure and page-count parity before replacing original
        const struct = await validateFileStructure(tmpOut, false);
        if (!struct.valid) {
          await Deno.remove(tmpOut).catch(() => {});
          recordPdfFailure(
            item,
            `discarded invalid optimized PDF (${struct.reason})`,
          );
          continue;
        }
        if (origPages !== undefined) {
          const newPages = await getPdfPageCount(pdfInfoBin, tmpOut, signal);
          if (newPages !== undefined && newPages !== origPages) {
            await Deno.remove(tmpOut).catch(() => {});
            recordPdfFailure(
              item,
              `page count mismatch (${origPages} -> ${newPages})`,
            );
            continue;
          }
        }

        const newHash = await hashFileDirect(tmpOut, outStat.size, {
          sha1: true,
          md5: false,
        });
        await moveFileCrossDevice(tmpOut, item.filePath);
        if (options.preserveMtime && !isNaN(item.date.getTime())) {
          await Deno.utime(item.filePath, item.date, item.date).catch(() => {});
        }
        const finalStat = await Deno.stat(item.filePath);

        checksums[cacheKey] = {
          ...prev,
          ...(newHash.sha1 ? { sha1: newHash.sha1 } : {}),
          md5: undefined,
          verifiedSize: finalStat.size,
          ...(finalStat.mtime
            ? { verifiedMtime: finalStat.mtime.getTime() }
            : {}),
          embeddedComicInfo: true,
          originalApiHash: prev?.originalApiHash ??
            getExpectedApiHashFingerprint(item),
          lastVerifiedAt: Date.now(),
        };

        bytesBefore += st.size;
        bytesAfter += finalStat.size;
        optimized++;
        progressDebug(
          progress,
          `Optimized PDF ${item.fileName}: ${formatBytes(st.size)} -> ${
            formatBytes(finalStat.size)
          } (-${savingsPct.toFixed(1)}%)`,
        );
      } catch (err) {
        await Deno.remove(tmpOut).catch(() => {});
        if (signal?.aborted) break;
        recordPdfFailure(
          item,
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        pdfBar?.increment(1, { file: item.fileName });
      }
    }
  };

  try {
    await Promise.all(
      Array.from(
        { length: Math.min(concurrency, pdfItems.length) },
        () => runWorker(),
      ),
    );
  } finally {
    flushPdfDecisionCache();
  }

  progress?.setSummaryProvider(undefined);
  if (pdfBar && progress) progress.remove(pdfBar);
  progress?.stop();

  const bytesSaved = Math.max(0, bytesBefore - bytesAfter);
  const result: OptimizePdfResult = {
    scanned: pdfItems.length,
    optimized,
    skippedTooSmall,
    skippedAlreadyOptimized,
    skippedEncrypted,
    skippedLowSavings,
    skippedMissing,
    failed,
    failures,
    bytesBefore,
    bytesAfter,
    bytesSaved,
    tool,
    preset,
    dpi,
    dryRun,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== PDF Optimization Summary ===")}`);
    console.log(
      `  Tool / Preset   : ${tool} (${preset}${
        dpi ? `, ${dpi} DPI` : ""
      }, min-size=${formatBytes(minSizeBytes)})`,
    );
    console.log(`  PDFs Scanned    : ${pdfItems.length}`);
    console.log(
      `  ${dryRun ? "Would Optimize  " : "Optimized       "}: ${
        green(String(optimized))
      }`,
    );
    if (skippedTooSmall > 0) {
      console.log(`  Below Min Size  : ${skippedTooSmall}`);
    }
    if (skippedAlreadyOptimized > 0) {
      console.log(`  Already Opt.    : ${skippedAlreadyOptimized}`);
    }
    if (skippedEncrypted > 0) {
      console.log(`  Encrypted/DRM   : ${skippedEncrypted}`);
    }
    if (skippedLowSavings > 0) {
      console.log(`  Low Savings Skip: ${skippedLowSavings}`);
    }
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
