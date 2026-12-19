import { dirname, isAbsolute, relative, resolve } from "@std/path";

/**
 * Lightweight pure-Deno ZIP Central Directory reader & streaming extractor.
 * Avoids spawning `unzip` subprocesses for EPUB/CBZ metadata, cover extraction,
 * container validation, and `.zip` archive extraction.
 */

export interface ZipEntryInfo {
  fileName: string;
  generalPurposeFlags: number;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isEncrypted: boolean;
  isSymlink: boolean;
}

export interface ZipEocdInfo {
  pos: number;
  diskNumber: number;
  cdDisk: number;
  totalEntries: number;
  cdSize: number;
  cdOffset: number;
}

export interface ZipArchiveHandle {
  entries: ZipEntryInfo[];
  listEntries(): string[];
  hasEntry(entryName: string, caseInsensitive?: boolean): boolean;
  readEntry(
    entryName: string,
    maxBytes?: number,
  ): Promise<Uint8Array | undefined>;
}

export type PureZipExtractResult =
  | "extracted"
  | "unsafe"
  | "unsupported"
  | "failed";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024;
const STREAM_CHUNK_SIZE = 64 * 1024;

const utf8Decoder = new TextDecoder("utf-8");
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const latin1Decoder = new TextDecoder("iso-8859-1");

/**
 * Reads up to `length` bytes from `file` starting at `offset`.
 */
export async function readFileRange(
  file: Deno.FsFile,
  offset: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (length <= 0) return new Uint8Array(new ArrayBuffer(0));
  await file.seek(offset, Deno.SeekMode.Start);
  const buf = new Uint8Array(new ArrayBuffer(length));
  let total = 0;
  while (total < length) {
    const n = await file.read(buf.subarray(total));
    if (n === null) break;
    total += n;
  }
  return buf.subarray(0, total);
}

/**
 * Scans a tail buffer backwards for a valid ZIP End of Central Directory (EOCD)
 * record whose trailing comment length matches the exact buffer end.
 */
export function findZipEocd(tail: Uint8Array): ZipEocdInfo | undefined {
  if (tail.byteLength < 22) return undefined;
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen !== tail.byteLength) continue;
      return {
        pos: i,
        diskNumber: view.getUint16(i + 4, true),
        cdDisk: view.getUint16(i + 6, true),
        totalEntries: view.getUint16(i + 10, true),
        cdSize: view.getUint32(i + 12, true),
        cdOffset: view.getUint32(i + 16, true),
      };
    }
  }
  return undefined;
}

function normalizeZipPath(name: string): string {
  return name.replaceAll("\\", "/");
}

function decodeZipFilename(bytes: Uint8Array, flags: number): string {
  if ((flags & 0x0800) !== 0) {
    return utf8Decoder.decode(bytes);
  }
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    return latin1Decoder.decode(bytes);
  }
}

/**
 * Validates that an archive entry path cannot escape `destDir` via path traversal,
 * absolute paths, Windows drive letters, or null bytes.
 */
export function isSafeArchiveEntryPath(
  entryPath: string,
  destDir: string,
): boolean {
  if (!entryPath || entryPath.includes("\0")) return false;
  const normalized = normalizeZipPath(entryPath);
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    return false;
  }
  const segments = normalized.split("/");
  if (segments.some((s) => s === "..")) return false;

  const resolvedDest = resolve(destDir);
  const resolvedTarget = resolve(resolvedDest, normalized);
  const rel = relative(resolvedDest, resolvedTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  return true;
}

async function readCentralDirectory(
  file: Deno.FsFile,
  size: number,
): Promise<{ entries?: ZipEntryInfo[]; unsupported?: boolean }> {
  if (size < 22) return {};
  const tailLen = Math.min(size, 65557);
  const tailOffset = size - tailLen;
  const tail = await readFileRange(file, tailOffset, tailLen);
  const eocd = findZipEocd(tail);
  if (!eocd) return {};

  // Multi-disk or ZIP64 sentinel values — signal unsupported so callers may fall back
  if (
    eocd.diskNumber !== 0 ||
    eocd.cdDisk !== 0 ||
    eocd.totalEntries === 0xffff ||
    eocd.cdSize === 0xffffffff ||
    eocd.cdOffset === 0xffffffff
  ) {
    return { unsupported: true };
  }
  if (
    eocd.cdSize > MAX_CENTRAL_DIR_BYTES ||
    eocd.cdOffset + eocd.cdSize > size
  ) {
    return {};
  }

  const cdBytes = await readFileRange(file, eocd.cdOffset, eocd.cdSize);
  if (cdBytes.byteLength < eocd.cdSize) return {};
  const cdView = new DataView(
    cdBytes.buffer,
    cdBytes.byteOffset,
    cdBytes.byteLength,
  );

  const entries: ZipEntryInfo[] = [];
  let pos = 0;
  while (pos < cdBytes.byteLength) {
    if (pos + 46 > cdBytes.byteLength) return {};
    if (cdView.getUint32(pos, true) !== CD_SIG) return {};

    const versionMadeBy = cdView.getUint16(pos + 4, true);
    const generalPurposeFlags = cdView.getUint16(pos + 8, true);
    const compressionMethod = cdView.getUint16(pos + 10, true);
    const compressedSize = cdView.getUint32(pos + 20, true);
    const uncompressedSize = cdView.getUint32(pos + 24, true);
    const nameLen = cdView.getUint16(pos + 28, true);
    const extraLen = cdView.getUint16(pos + 30, true);
    const commentLen = cdView.getUint16(pos + 32, true);
    const externalAttrs = cdView.getUint32(pos + 38, true);
    const localHeaderOffset = cdView.getUint32(pos + 42, true);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdBytes.byteLength) return {};

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      return { unsupported: true };
    }

    const fileName = decodeZipFilename(
      cdBytes.subarray(pos + 46, pos + 46 + nameLen),
      generalPurposeFlags,
    );
    const isEncrypted = (generalPurposeFlags & 0x0001) !== 0;
    const isUnixAttrs = (versionMadeBy >> 8) === 3;
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    const isSymlink = isUnixAttrs && unixMode === 0o120000;

    entries.push({
      fileName,
      generalPurposeFlags,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isEncrypted,
      isSymlink,
    });
    pos = recordEnd;
  }

  return { entries };
}

async function decompressDeflateRaw(
  compressed: Uint8Array<ArrayBuffer>,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  // Attach a rejection handler immediately so corrupt streams never leak an
  // unhandled rejection if `reader.read()` fails first.
  const writePromise = writer.write(compressed)
    .then(() => writer.close())
    .catch(() => {});

  try {
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        totalLen += value.byteLength;
        if (totalLen > maxBytes) {
          await reader.cancel().catch(() => {});
          await writer.abort().catch(() => {});
          await writePromise;
          return undefined;
        }
        chunks.push(value);
      }
    }
    await writePromise;
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  } catch {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    await writePromise;
    return undefined;
  }
}

async function getEntryDataOffset(
  file: Deno.FsFile,
  fileSize: number,
  entry: ZipEntryInfo,
): Promise<number | undefined> {
  if (entry.localHeaderOffset + 30 > fileSize) return undefined;
  const lfh = await readFileRange(file, entry.localHeaderOffset, 30);
  if (lfh.byteLength < 30) return undefined;
  const lfhView = new DataView(lfh.buffer, lfh.byteOffset, lfh.byteLength);
  if (lfhView.getUint32(0, true) !== LFH_SIG) return undefined;

  const nameLen = lfhView.getUint16(26, true);
  const extraLen = lfhView.getUint16(28, true);
  const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen;
  if (dataOffset + entry.compressedSize > fileSize) return undefined;
  return dataOffset;
}

async function extractEntryFromFile(
  file: Deno.FsFile,
  fileSize: number,
  entry: ZipEntryInfo,
  maxBytes = 25 * 1024 * 1024,
): Promise<Uint8Array | undefined> {
  if (entry.isEncrypted || entry.isSymlink) return undefined;
  if (entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes) {
    return undefined;
  }
  const dataOffset = await getEntryDataOffset(file, fileSize, entry);
  if (dataOffset === undefined) return undefined;

  const raw = await readFileRange(file, dataOffset, entry.compressedSize);
  if (raw.byteLength < entry.compressedSize) return undefined;

  if (entry.compressionMethod === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) return undefined;
    return raw;
  }
  if (entry.compressionMethod === 8) {
    return await decompressDeflateRaw(raw, maxBytes);
  }
  return undefined;
}

function findMatchingEntry(
  entries: ZipEntryInfo[],
  entryName: string,
  caseInsensitive = false,
): ZipEntryInfo | undefined {
  const normTarget = normalizeZipPath(entryName);
  const exact = entries.find((e) =>
    normalizeZipPath(e.fileName) === normTarget
  );
  if (exact || !caseInsensitive) return exact;
  const lowerTarget = normTarget.toLowerCase();
  return entries.find((e) =>
    normalizeZipPath(e.fileName).toLowerCase() === lowerTarget
  );
}

/**
 * Opens a ZIP archive once, parses its Central Directory once, and passes a reusable
 * handle to `fn` so callers (such as EPUB metadata + cover extraction) avoid re-opening
 * and re-parsing the archive multiple times.
 */
export async function withZipArchive<T>(
  zipPath: string,
  fn: (archive: ZipArchiveHandle) => Promise<T>,
): Promise<T | undefined> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(zipPath, { read: true });
  } catch {
    return undefined;
  }
  try {
    const st = await file.stat();
    const { entries } = await readCentralDirectory(file, st.size);
    if (!entries) return undefined;

    const handle: ZipArchiveHandle = {
      entries,
      listEntries: () => entries.map((e) => e.fileName),
      hasEntry: (entryName: string, caseInsensitive = false) =>
        Boolean(findMatchingEntry(entries, entryName, caseInsensitive)),
      readEntry: async (entryName: string, maxBytes = 25 * 1024 * 1024) => {
        const target = findMatchingEntry(entries, entryName, true);
        if (!target) return undefined;
        return await extractEntryFromFile(file, st.size, target, maxBytes);
      },
    };
    return await fn(handle);
  } catch {
    return undefined;
  } finally {
    file.close();
  }
}

/**
 * Lists all entry filenames in a ZIP archive using pure-Deno Central Directory parsing.
 * Returns `undefined` if the file cannot be read or is ZIP64/corrupt.
 */
export async function listZipEntries(
  zipPath: string,
): Promise<string[] | undefined> {
  return await withZipArchive(
    zipPath,
    (archive) => Promise.resolve(archive.listEntries()),
  );
}

/**
 * Checks whether a ZIP archive contains the specified entry path (normalizing `\` -> `/`,
 * with an optional case-insensitive check).
 */
export async function hasZipEntry(
  zipPath: string,
  entryName: string,
  caseInsensitive = false,
): Promise<boolean | undefined> {
  return await withZipArchive(
    zipPath,
    (archive) => Promise.resolve(archive.hasEntry(entryName, caseInsensitive)),
  );
}

/**
 * Reads a single entry from a ZIP archive in pure Deno (supports Stored and Deflate).
 * Returns `undefined` if the entry is missing, encrypted, too large, or cannot be decompressed.
 */
export async function readZipEntry(
  zipPath: string,
  entryName: string,
  maxBytes = 25 * 1024 * 1024,
): Promise<Uint8Array | undefined> {
  return await withZipArchive(
    zipPath,
    (archive) => archive.readEntry(entryName, maxBytes),
  );
}

async function writeAllToFile(
  outFile: Deno.FsFile,
  data: Uint8Array,
): Promise<void> {
  let written = 0;
  while (written < data.byteLength) {
    written += await outFile.write(data.subarray(written));
  }
}

/**
 * Extracts a ZIP archive into `destDir` in pure Deno using streaming Stored/Deflate
 * extraction with built-in zip-slip, symlink, encryption, and decompressed-size guards.
 */
export async function extractZipArchive(
  zipPath: string,
  destDir: string,
  limits?: { maxTotalBytes?: number; maxEntryBytes?: number },
): Promise<PureZipExtractResult> {
  const maxTotalBytes = limits?.maxTotalBytes ?? 10 * 1024 * 1024 * 1024;
  const maxEntryBytes = limits?.maxEntryBytes ?? 4 * 1024 * 1024 * 1024;

  let file: Deno.FsFile;
  try {
    file = await Deno.open(zipPath, { read: true });
  } catch {
    return "failed";
  }

  try {
    const st = await file.stat();
    const { entries, unsupported } = await readCentralDirectory(file, st.size);
    if (unsupported) return "unsupported";
    if (!entries) return "failed";

    // Pre-validate every entry before writing a single file to disk
    let declaredTotal = 0;
    for (const entry of entries) {
      if (entry.isSymlink) return "unsafe";
      if (!isSafeArchiveEntryPath(entry.fileName, destDir)) return "unsafe";
      if (entry.isEncrypted) return "unsupported";
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        return "unsupported";
      }
      if (entry.uncompressedSize > maxEntryBytes) return "unsafe";
      declaredTotal += entry.uncompressedSize;
      if (declaredTotal > maxTotalBytes) return "unsafe";
    }

    const resolvedDest = resolve(destDir);
    await Deno.mkdir(resolvedDest, { recursive: true });
    const createdDirs = new Set<string>([resolvedDest]);
    let actualTotalBytes = 0;

    for (const entry of entries) {
      const normalized = normalizeZipPath(entry.fileName);
      const targetPath = resolve(resolvedDest, normalized);
      if (normalized.endsWith("/")) {
        if (!createdDirs.has(targetPath)) {
          await Deno.mkdir(targetPath, { recursive: true });
          createdDirs.add(targetPath);
        }
        continue;
      }

      const parentDir = dirname(targetPath);
      if (!createdDirs.has(parentDir)) {
        await Deno.mkdir(parentDir, { recursive: true });
        createdDirs.add(parentDir);
      }

      const dataOffset = await getEntryDataOffset(file, st.size, entry);
      if (dataOffset === undefined) return "failed";

      const outFile = await Deno.open(targetPath, {
        write: true,
        create: true,
        truncate: true,
      });
      try {
        if (entry.compressionMethod === 0) {
          if (entry.compressedSize !== entry.uncompressedSize) return "failed";
          let remaining = entry.compressedSize;
          let cursor = dataOffset;
          let entryBytes = 0;
          while (remaining > 0) {
            const toRead = Math.min(remaining, STREAM_CHUNK_SIZE);
            const chunk = await readFileRange(file, cursor, toRead);
            if (chunk.byteLength === 0) return "failed";
            entryBytes += chunk.byteLength;
            actualTotalBytes += chunk.byteLength;
            if (
              entryBytes > maxEntryBytes || actualTotalBytes > maxTotalBytes
            ) {
              return "unsafe";
            }
            await writeAllToFile(outFile, chunk);
            cursor += chunk.byteLength;
            remaining -= chunk.byteLength;
          }
        } else {
          const ds = new DecompressionStream("deflate-raw");
          const writer = ds.writable.getWriter();
          const reader = ds.readable.getReader();

          const feedPromise = (async () => {
            let remaining = entry.compressedSize;
            let cursor = dataOffset;
            while (remaining > 0) {
              const toRead = Math.min(remaining, STREAM_CHUNK_SIZE);
              const chunk = await readFileRange(file, cursor, toRead);
              if (chunk.byteLength === 0) {
                throw new Error("Truncated ZIP stream");
              }
              await writer.write(chunk);
              cursor += chunk.byteLength;
              remaining -= chunk.byteLength;
            }
            await writer.close();
          })().catch(() => {});

          let entryBytes = 0;
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value) {
                entryBytes += value.byteLength;
                actualTotalBytes += value.byteLength;
                if (
                  entryBytes > maxEntryBytes ||
                  actualTotalBytes > maxTotalBytes
                ) {
                  await reader.cancel().catch(() => {});
                  await writer.abort().catch(() => {});
                  await feedPromise;
                  return "unsafe";
                }
                await writeAllToFile(outFile, value);
              }
            }
            await feedPromise;
          } catch {
            await reader.cancel().catch(() => {});
            await writer.abort().catch(() => {});
            await feedPromise;
            return "failed";
          }
        }
      } finally {
        outFile.close();
      }
    }

    return "extracted";
  } catch {
    return "failed";
  } finally {
    file.close();
  }
}
