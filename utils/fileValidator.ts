import {
  findZipEocd,
  readFileRange,
  verifyZipArchiveIntegrity,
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
  let file: Deno.FsFile;
  let size: number;
  try {
    const stat = await Deno.stat(filePath);
    if (!stat.isFile) return { valid: false, reason: "Not a regular file" };
    size = stat.size;
    if (size === 0) return { valid: false, reason: "Empty 0-byte file" };
    file = await Deno.open(filePath, { read: true });
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Cannot open file",
    };
  }

  let pendingDeepCheck:
    | { kind: "zip"; isEpub: boolean; isEmptyArchive: boolean }
    | { kind: "tar"; flag: string }
    | undefined;

  try {
    const lower = filePath.toLowerCase();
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
      if (deepArchiveCheck) {
        // Defer directly to single-open pure-Deno / worker-pool verifier instead of double-opening
        pendingDeepCheck = {
          kind: "zip",
          isEpub: lower.endsWith(".epub"),
          isEmptyArchive: false,
        };
      } else {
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
      }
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
      lower.endsWith(".m4v")
    ) {
      if (size < 16) return { valid: false, reason: "MP4/M4A file too small" };
      const ident = latin1Decoder.decode(await readChunk(4, 4));
      if (
        ident !== "ftyp" &&
        ident !== "moov" &&
        ident !== "mdat" &&
        ident !== "wide" &&
        ident !== "free"
      ) {
        return { valid: false, reason: "Missing ISO BMFF atom header" };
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
    } else if (lower.endsWith(".mov")) {
      if (size < 16) return { valid: false, reason: "MOV file too small" };
      const ident = latin1Decoder.decode(await readChunk(4, 4));
      if (
        ident !== "ftyp" &&
        ident !== "moov" &&
        ident !== "mdat" &&
        ident !== "wide" &&
        ident !== "free"
      ) {
        return { valid: false, reason: "Missing QuickTime atom header" };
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

  // Run pure-Deno single-open / worker-offloaded deep checks after releasing `file`
  if (pendingDeepCheck?.kind === "zip") {
    if (pendingDeepCheck.isEpub && pendingDeepCheck.isEmptyArchive) {
      return { valid: false, reason: "EPUB missing META-INF/container.xml" };
    }
    if (!pendingDeepCheck.isEmptyArchive) {
      const limits = pendingDeepCheck.isEpub
        ? { requiredEntry: "META-INF/container.xml" }
        : undefined;
      const pureZip = workerPool
        ? await workerPool.verifyZip(filePath, limits)
        : await verifyZipArchiveIntegrity(filePath, limits);
      if (!pureZip.unsupported) {
        return { valid: pureZip.valid, reason: pureZip.reason };
      }
      return await testArchiveIntegrity("unzip", ["-tq", filePath]);
    }
    return { valid: true };
  }
  if (pendingDeepCheck?.kind === "tar") {
    return await testArchiveIntegrity("tar", [pendingDeepCheck.flag, filePath]);
  }
  return { valid: true };
}
