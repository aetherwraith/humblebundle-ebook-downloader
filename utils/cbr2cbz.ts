import { basename, extname, relative, resolve } from "@std/path";
import { cyan, green, yellow } from "@std/fmt/colors";
import {
  getChecksumCacheKey,
  getExpectedApiHashFingerprint,
} from "./checksums.ts";
import { collectFilesRecursive, statFilesBatched } from "./fsWalk.ts";
import { replaceFileExtension } from "./generic.ts";
import { hashFileDirect } from "./hasher.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import { buildComicInfoXml } from "./sidecars.ts";
import { unwrapChecksumsMap } from "./sqliteCatalog.ts";
import {
  extractZipArchive,
  StoredZipSourceEntry,
  writeStoredZip,
} from "./zipReader.ts";
import { Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";

const numericCollator = new Intl.Collator(undefined, { numeric: true });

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
    const res = await extractZipArchive(cbrPath, stagingDir, { signal });
    if (res === "extracted") return { ok: true, tool: "pure-deno-zip" };
    return { ok: false, error: `ZIP extraction failed (${res})` };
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

export interface Cbr2CbzResult {
  scanned: number;
  converted: number;
  skippedExisting: number;
  skippedMissing: number;
  failed: number;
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
  let deletedOriginals = 0;

  for (const item of cbrItems) {
    if (signal?.aborted) break;
    const st = statMap.get(item.filePath);
    if (!st || !st.isFile || st.size === 0) {
      skippedMissing++;
      continue;
    }

    const cbzPath = resolve(replaceFileExtension(item.filePath, ".cbz"));
    if (!overwrite) {
      try {
        const existingCbz = await Deno.stat(cbzPath);
        if (existingCbz.isFile && existingCbz.size > 0) {
          skippedExisting++;
          continue;
        }
      } catch {
        // Does not exist yet
      }
    }

    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would convert CBR -> CBZ: ${item.filePath} -> ${cbzPath}`,
      );
      converted++;
      continue;
    }

    const stagingDir = `${cbzPath}.${
      crypto.randomUUID().slice(0, 8)
    }.cbr2cbz.tmp`;
    try {
      await Deno.mkdir(stagingDir, { recursive: true });
      const extracted = await extractRarOrZipToStaging(
        item.filePath,
        stagingDir,
        signal,
      );
      if (!extracted.ok) {
        failed++;
        progressLog(
          progress,
          yellow(
            `Failed to extract ${item.fileName}: ${extracted.error}`,
          ),
        );
        continue;
      }

      const extractedFiles = (await collectFilesRecursive(stagingDir))
        .filter((f) => {
          const b = basename(f);
          return !b.startsWith("._") && b !== ".DS_Store" && b !== "Thumbs.db";
        })
        .sort((a, b) => numericCollator.compare(a, b));

      if (extractedFiles.length === 0) {
        failed++;
        progressLog(
          progress,
          yellow(`Skipping ${item.fileName}: archive contained no files`),
        );
        continue;
      }

      const entries: StoredZipSourceEntry[] = [];
      let hasComicInfo = false;
      let pageCount = 0;
      const IMAGE_EXTS = new Set([
        ".jpg",
        ".jpeg",
        ".png",
        ".webp",
        ".gif",
        ".avif",
      ]);

      for (const f of extractedFiles) {
        const rel = relative(stagingDir, f).replaceAll("\\", "/");
        if (rel.toLowerCase() === "comicinfo.xml") hasComicInfo = true;
        if (IMAGE_EXTS.has(extname(rel).toLowerCase())) pageCount++;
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

      const wrote = await writeStoredZip(cbzPath, entries);
      if (!wrote) {
        failed++;
        progressLog(
          progress,
          yellow(`Failed to build CBZ archive for ${item.fileName}`),
        );
        continue;
      }

      if (options.preserveMtime && !isNaN(item.date.getTime())) {
        await Deno.utime(cbzPath, item.date, item.date).catch(() => {});
      }

      const cbzStat = await Deno.stat(cbzPath);
      const digest = await hashFileDirect(cbzPath, cbzStat.size, {
        sha1: true,
        md5: false,
      });
      const cbzCacheKey = getChecksumCacheKey(
        cbzPath,
        basename(cbzPath),
        options.downloadFolder,
      );
      const originalFp = getExpectedApiHashFingerprint(item);
      checksums[cbzCacheKey] = {
        ...rawChecksums[cbzCacheKey],
        sha1: digest.sha1,
        verifiedSize: cbzStat.size,
        ...(cbzStat.mtime ? { verifiedMtime: cbzStat.mtime.getTime() } : {}),
        embeddedComicInfo: embedComicInfo || hasComicInfo || true,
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
      failed++;
      progressLog(
        progress,
        yellow(
          `Failed converting ${item.fileName}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
      );
    } finally {
      await Deno.remove(stagingDir, { recursive: true }).catch(() => {});
    }
  }

  const result: Cbr2CbzResult = {
    scanned: cbrItems.length,
    converted,
    skippedExisting,
    skippedMissing,
    failed,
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
    }
    console.log("");
  }

  return result;
}
