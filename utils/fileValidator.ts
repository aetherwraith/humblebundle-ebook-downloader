import {
  findZipEocd,
  listZipImageEntries,
  readFileRange,
  verifyZipArchiveIntegrity,
  withZipArchive,
} from "./zipReader.ts";
import type { CryptoWorkerPool } from "./workerPool.ts";

const latin1Decoder = new TextDecoder("latin1");

async function testArchiveIntegrity(
  command: "unzip" | "tar",
  args: string[],
): Promise<{ valid: boolean; reason?: string }> {
  try {
    const { success, code } = await new Deno.Command(command, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    // Info-ZIP `unzip -tq` returns exit code 1 for benign warnings (e.g., extra SFX bytes)
    const ok = command === "unzip" ? (code === 0 || code === 1) : success;
    return ok ? { valid: true } : {
      valid: false,
      reason: `Archive CRC/integrity test failed (${command})`,
    };
  } catch {
    // External tool unavailable; fall back to structural header/trailer result
    return { valid: true };
  }
}

/**
 * Validates the binary header and trailer structure of common ebook, comic, audio, video,
 * and archive formats (`.pdf`, `.epub`, `.cbz`, `.cbr`, `.zip`, `.gz`, `.tgz`, `.bz2`,
 * `.xz`, `.tar`, `.mobi`, `.flac`, `.ogg`, `.mp3`, `.mp4`, `.wav`, `.aiff`, `.mkv`, `.avi`, `.mov`, `.aac`).
 * When `deepArchiveCheck` is enabled on `.zip`/`.epub`/`.cbz`, verifies all entries with
 * pure-Deno Deflate + IEEE CRC-32 (single-open for EPUB `META-INF/container.xml`).
 */
export async function validateFileStructure(
  filePath: string,
  deepArchiveCheck = false,
  workerPool?: CryptoWorkerPool,
): Promise<{ valid: boolean; reason?: string }> {
  let size: number;
  try {
    const stat = await Deno.stat(filePath);
    if (!stat.isFile) return { valid: false, reason: "Not a regular file" };
    size = stat.size;
    if (size === 0) return { valid: false, reason: "Empty 0-byte file" };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Cannot open file",
    };
  }

  const lower = filePath.toLowerCase();
  // Short-circuit deep ZIP/EPUB/CBZ verification BEFORE opening the file descriptor twice
  if (
    deepArchiveCheck &&
    (lower.endsWith(".zip") || lower.endsWith(".epub") ||
      lower.endsWith(".cbz"))
  ) {
    if (size < 22) {
      return { valid: false, reason: "ZIP/EPUB/CBZ archive too small" };
    }
    const limits = lower.endsWith(".epub")
      ? { requiredEntry: "META-INF/container.xml" }
      : undefined;
    const pureZip = workerPool
      ? await workerPool.verifyZip(filePath, limits, size)
      : await verifyZipArchiveIntegrity(filePath, limits);
    if (!pureZip.unsupported) {
      return { valid: pureZip.valid, reason: pureZip.reason };
    }
    return await testArchiveIntegrity("unzip", ["-tq", filePath]);
  }

  let file: Deno.FsFile;
  try {
    file = await Deno.open(filePath, { read: true });
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Cannot open file",
    };
  }

  let pendingDeepCheck: { kind: "tar"; flag: string } | undefined;

  try {
    const readChunk = (offset: number, length: number) =>
      readFileRange(file, offset, length);

    if (lower.endsWith(".pdf")) {
      if (size < 16) return { valid: false, reason: "PDF file too small" };
      const head = latin1Decoder.decode(
        await readChunk(0, Math.min(size, 1024)),
      );
      if (!head.includes("%PDF-")) {
        return { valid: false, reason: "Missing %PDF- header" };
      }
      const tailLen = Math.min(size, 2048);
      const tail = latin1Decoder.decode(
        await readChunk(size - tailLen, tailLen),
      );
      if (!tail.includes("%%EOF")) {
        return {
          valid: false,
          reason: "Missing %%EOF trailer (truncated PDF)",
        };
      }
      return { valid: true };
    }

    if (
      lower.endsWith(".zip") ||
      lower.endsWith(".epub") ||
      lower.endsWith(".cbz")
    ) {
      if (size < 22) {
        return { valid: false, reason: "ZIP/EPUB/CBZ archive too small" };
      }
      const head = await readChunk(0, 4);
      const isLocalHeader = head[0] === 0x50 && head[1] === 0x4b &&
        head[2] === 0x03 && head[3] === 0x04;
      const isEmptyArchive = head[0] === 0x50 && head[1] === 0x4b &&
        head[2] === 0x05 && head[3] === 0x06;
      if (!isLocalHeader && !isEmptyArchive) {
        return { valid: false, reason: "Missing PKZIP magic header" };
      }
      // Fast 4 KiB tail probe first (99%+ of ZIPs have no comment), falling back to 64 KiB
      const quickLen = Math.min(size, 4096);
      let eocd = findZipEocd(await readChunk(size - quickLen, quickLen));
      if (!eocd && size > quickLen) {
        const tailLen = Math.min(size, 65558);
        eocd = findZipEocd(await readChunk(size - tailLen, tailLen));
      }
      if (!eocd) {
        return {
          valid: false,
          reason:
            "Missing ZIP End of Central Directory record (truncated archive)",
        };
      }
      if (!isEmptyArchive) {
        if (
          eocd.cdSize !== 0xffffffff &&
          eocd.cdOffset !== 0xffffffff &&
          eocd.cdSize > 0
        ) {
          if (eocd.cdOffset + eocd.cdSize > size) {
            return {
              valid: false,
              reason: "ZIP Central Directory offset out of bounds",
            };
          }
          const cdHead = await readChunk(eocd.cdOffset, 4);
          if (
            cdHead.length < 4 ||
            cdHead[0] !== 0x50 ||
            cdHead[1] !== 0x4b ||
            cdHead[2] !== 0x01 ||
            cdHead[3] !== 0x02
          ) {
            return {
              valid: false,
              reason: "Corrupt ZIP Central Directory header",
            };
          }
        }
      }
      return { valid: true };
    } else if (lower.endsWith(".cbr")) {
      if (size < 20) return { valid: false, reason: "CBR archive too small" };
      const head = await readChunk(0, 7);
      const isRar = head[0] === 0x52 &&
        head[1] === 0x61 &&
        head[2] === 0x72 &&
        head[3] === 0x21 &&
        head[4] === 0x1a &&
        head[5] === 0x07;
      // Publishers on Humble occasionally upload PKZIP archives with a .cbr extension
      const isPkZip = head[0] === 0x50 &&
        head[1] === 0x4b &&
        ((head[2] === 0x03 && head[3] === 0x04) ||
          (head[2] === 0x05 && head[3] === 0x06));
      if (!isRar && !isPkZip) {
        return { valid: false, reason: "Missing RAR/ZIP magic header on CBR" };
      }
      return { valid: true };
    } else if (lower.endsWith(".gz") || lower.endsWith(".tgz")) {
      if (size < 18) return { valid: false, reason: "Gzip archive too small" };
      const head = await readChunk(0, 2);
      if (head[0] !== 0x1f || head[1] !== 0x8b) {
        return { valid: false, reason: "Missing gzip magic header" };
      }
      if (
        deepArchiveCheck &&
        (lower.endsWith(".tar.gz") || lower.endsWith(".tgz"))
      ) {
        pendingDeepCheck = { kind: "tar", flag: "-tzf" };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".bz2") || lower.endsWith(".tbz2")) {
      if (size < 14) return { valid: false, reason: "Bzip2 archive too small" };
      const head = await readChunk(0, 3);
      if (head[0] !== 0x42 || head[1] !== 0x5a || head[2] !== 0x68) {
        return { valid: false, reason: "Missing BZh header" };
      }
      if (
        deepArchiveCheck &&
        (lower.endsWith(".tar.bz2") || lower.endsWith(".tbz2"))
      ) {
        pendingDeepCheck = { kind: "tar", flag: "-tjf" };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".xz") || lower.endsWith(".txz")) {
      if (size < 32) return { valid: false, reason: "XZ archive too small" };
      const head = await readChunk(0, 6);
      if (
        head[0] !== 0xfd ||
        head[1] !== 0x37 ||
        head[2] !== 0x7a ||
        head[3] !== 0x58 ||
        head[4] !== 0x5a ||
        head[5] !== 0x00
      ) {
        return { valid: false, reason: "Missing XZ magic header" };
      }
      const tail = await readChunk(size - 2, 2);
      if (tail[0] !== 0x59 || tail[1] !== 0x5a) {
        return { valid: false, reason: "Missing XZ YZ stream footer" };
      }
      if (
        deepArchiveCheck &&
        (lower.endsWith(".tar.xz") || lower.endsWith(".txz"))
      ) {
        pendingDeepCheck = { kind: "tar", flag: "-tJf" };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".tar")) {
      if (size < 512) return { valid: false, reason: "TAR archive too small" };
      if (deepArchiveCheck) {
        pendingDeepCheck = { kind: "tar", flag: "-tf" };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".mobi") || lower.endsWith(".prc")) {
      if (size < 68) return { valid: false, reason: "MOBI file too small" };
      const ident = latin1Decoder.decode(await readChunk(60, 8));
      if (ident !== "BOOKMOBI" && ident !== "TEXtREAd") {
        return { valid: false, reason: "Missing BOOKMOBI/PalmDOC header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".flac")) {
      if (size < 16) return { valid: false, reason: "FLAC file too small" };
      const head = latin1Decoder.decode(await readChunk(0, 4));
      if (head !== "fLaC") {
        return { valid: false, reason: "Missing fLaC magic header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".ogg") || lower.endsWith(".opus")) {
      if (size < 28) return { valid: false, reason: "Ogg/Opus file too small" };
      const head = latin1Decoder.decode(await readChunk(0, 4));
      if (head !== "OggS") {
        return { valid: false, reason: "Missing OggS magic header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".mp3")) {
      if (size < 16) return { valid: false, reason: "MP3 file too small" };
      const head = await readChunk(0, 3);
      const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
      const isSync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
      if (!isId3 && !isSync) {
        return { valid: false, reason: "Missing ID3 or MP3 frame sync header" };
      }
      return { valid: true };
    } else if (
      lower.endsWith(".mp4") ||
      lower.endsWith(".m4a") ||
      lower.endsWith(".m4b") ||
      lower.endsWith(".m4v") ||
      lower.endsWith(".mov")
    ) {
      if (size < 16) return { valid: false, reason: "MP4/MOV file too small" };
      const ident = latin1Decoder.decode(await readChunk(4, 4));
      if (
        ident !== "ftyp" &&
        ident !== "moov" &&
        ident !== "mdat" &&
        ident !== "wide" &&
        ident !== "free"
      ) {
        return {
          valid: false,
          reason: "Missing ISO BMFF/QuickTime atom header",
        };
      }
      return { valid: true };
    } else if (lower.endsWith(".wav")) {
      if (size < 16) return { valid: false, reason: "WAV file too small" };
      const head = await readChunk(0, 12);
      const riff = latin1Decoder.decode(head.subarray(0, 4));
      const wave = latin1Decoder.decode(head.subarray(8, 12));
      if (riff !== "RIFF" || wave !== "WAVE") {
        return { valid: false, reason: "Missing RIFF/WAVE header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".aiff") || lower.endsWith(".aif")) {
      if (size < 16) return { valid: false, reason: "AIFF file too small" };
      const head = await readChunk(0, 12);
      const form = latin1Decoder.decode(head.subarray(0, 4));
      const aiff = latin1Decoder.decode(head.subarray(8, 12));
      if (form !== "FORM" || (aiff !== "AIFF" && aiff !== "AIFC")) {
        return { valid: false, reason: "Missing FORM/AIFF header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".mkv") || lower.endsWith(".webm")) {
      if (size < 16) return { valid: false, reason: "MKV/WebM file too small" };
      const head = await readChunk(0, 4);
      if (
        head[0] !== 0x1a ||
        head[1] !== 0x45 ||
        head[2] !== 0xdf ||
        head[3] !== 0xa3
      ) {
        return { valid: false, reason: "Missing EBML magic header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".avi")) {
      if (size < 16) return { valid: false, reason: "AVI file too small" };
      const head = await readChunk(0, 12);
      const riff = latin1Decoder.decode(head.subarray(0, 4));
      const avi = latin1Decoder.decode(head.subarray(8, 12));
      if (riff !== "RIFF" || avi !== "AVI ") {
        return { valid: false, reason: "Missing RIFF/AVI header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".aac")) {
      if (size < 16) return { valid: false, reason: "AAC file too small" };
      const head = await readChunk(0, 3);
      const isAdts = head[0] === 0xff && (head[1] & 0xf0) === 0xf0;
      const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
      if (!isAdts && !isId3) {
        return { valid: false, reason: "Missing ADTS/ID3 header on AAC" };
      }
      return { valid: true };
    } else {
      return { valid: true };
    }
  } finally {
    file.close();
  }

  if (pendingDeepCheck?.kind === "tar") {
    return await testArchiveIntegrity("tar", [pendingDeepCheck.flag, filePath]);
  }
  return { valid: true };
}

export interface MediaAuditFinding {
  filePath: string;
  size: number;
  severity: "error" | "warn";
  category:
    | "corrupt"
    | "drm_pdf"
    | "invalid_epub"
    | "corrupt_cbz_image"
    | "empty_cbz"
    | "suspiciously_small";
  reason: string;
}

function hasValidImageMagic(bytes: Uint8Array, name: string): boolean {
  if (bytes.byteLength < 8) return false;
  const lower = name.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (lower.endsWith(".png")) {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e &&
      bytes[3] === 0x47;
  }
  if (lower.endsWith(".webp")) {
    return bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 &&
      bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 &&
      bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  if (lower.endsWith(".gif")) {
    return bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
  }
  if (lower.endsWith(".bmp")) {
    return bytes[0] === 0x42 && bytes[1] === 0x4d;
  }
  if (lower.endsWith(".avif")) {
    return bytes.byteLength >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 &&
      bytes[6] === 0x79 && bytes[7] === 0x70;
  }
  return true;
}

/**
 * Performs deep media hygiene inspection on a single local ebook/comic file:
 * - Structural & CRC-32 validation
 * - DRM / password-protected PDF detection (`/Encrypt` dictionary)
 * - EPUB `META-INF/container.xml` -> OPF `<spine>` validation
 * - CBZ image presence & first/last page image magic validation
 * - Suspiciously tiny/truncated media file warnings
 */
export async function auditMediaFile(
  filePath: string,
  options?: { deep?: boolean; workerPool?: CryptoWorkerPool },
): Promise<MediaAuditFinding[]> {
  const findings: MediaAuditFinding[] = [];
  let size = 0;
  try {
    const st = await Deno.stat(filePath);
    if (!st.isFile) return findings;
    size = st.size;
  } catch {
    return findings;
  }

  const lower = filePath.toLowerCase();
  const struct = await validateFileStructure(
    filePath,
    Boolean(options?.deep),
    options?.workerPool,
  );
  if (!struct.valid) {
    findings.push({
      filePath,
      size,
      severity: "error",
      category: "corrupt",
      reason: struct.reason ?? "Structural validation failed",
    });
    return findings;
  }

  if (size < 1024 && /\.(?:pdf|epub|cbz|cbr|mobi)$/i.test(lower)) {
    findings.push({
      filePath,
      size,
      severity: "warn",
      category: "suspiciously_small",
      reason: `Suspiciously small ebook/comic file (${size} bytes)`,
    });
  }

  if (lower.endsWith(".pdf")) {
    let f: Deno.FsFile | undefined;
    try {
      f = await Deno.open(filePath, { read: true });
      const tailLen = Math.min(size, 65536);
      const tail = latin1Decoder.decode(
        await readFileRange(f, size - tailLen, tailLen),
      );
      if (/\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(tail)) {
        findings.push({
          filePath,
          size,
          severity: "warn",
          category: "drm_pdf",
          reason: "PDF declares an /Encrypt dictionary (password or DRM lock)",
        });
      }
    } catch {
      // ignore
    } finally {
      f?.close();
    }
  } else if (lower.endsWith(".epub")) {
    const epubIssue = await withZipArchive(filePath, async (archive) => {
      const containerBytes = await archive.readEntry(
        "META-INF/container.xml",
        256 * 1024,
      );
      if (!containerBytes) return "Missing META-INF/container.xml";
      const containerXml = new TextDecoder().decode(containerBytes);
      const rfMatch = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
      if (!rfMatch?.[1]) return "container.xml missing OPF full-path";
      const opfPath = rfMatch[1].replace(/^\/+/, "");
      const opfBytes = await archive.readEntry(opfPath, 2 * 1024 * 1024);
      if (!opfBytes) return `Missing OPF rootfile "${opfPath}"`;
      const opfXml = new TextDecoder().decode(opfBytes);
      if (
        !/<(?:\w+:)?spine\b/i.test(opfXml) ||
        !/<(?:\w+:)?itemref\b/i.test(opfXml)
      ) {
        return "EPUB OPF has no valid <spine>/<itemref> reading entries";
      }
      return undefined;
    });
    if (epubIssue) {
      findings.push({
        filePath,
        size,
        severity: "error",
        category: "invalid_epub",
        reason: epubIssue,
      });
    }
  } else if (lower.endsWith(".cbz")) {
    const cbzIssue = await withZipArchive(filePath, async (archive) => {
      const pages = listZipImageEntries(archive.entries);
      if (pages.length === 0) {
        return {
          category: "empty_cbz" as const,
          reason: "CBZ contains 0 readable image pages",
        };
      }
      const sampleIndices = [0];
      if (pages.length > 2) sampleIndices.push(Math.floor(pages.length / 2));
      if (pages.length > 1) sampleIndices.push(pages.length - 1);
      for (const idx of sampleIndices) {
        const name = pages[idx];
        const img = await archive.readEntry(name, 25 * 1024 * 1024);
        if (!img || !hasValidImageMagic(img, name)) {
          return {
            category: "corrupt_cbz_image" as const,
            reason: `Corrupt or unreadable comic image page "${name}"`,
          };
        }
      }
      return undefined;
    });
    if (cbzIssue) {
      findings.push({
        filePath,
        size,
        severity: "error",
        category: cbzIssue.category,
        reason: cbzIssue.reason,
      });
    }
  }

  return findings;
}
