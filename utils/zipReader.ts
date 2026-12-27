import { inflateRawSync } from "node:zlib";
import { dirname, isAbsolute, relative, resolve } from "@std/path";
import { renameWithWindowsRetry, writeAll } from "./fsStore.ts";
import { crc32, crc32Update } from "./hasher.ts";
export { crc32, crc32Update };

/**
 * Pure-Deno ZIP Central Directory reader, CRC-32 verifier, ZIP64 parser,
 * streaming extractor, and non-recompressing entry updater (e.g. embedding `ComicInfo.xml` in `.cbz`).
 */

export interface ZipEntryInfo {
  fileName: string;
  generalPurposeFlags: number;
  compressionMethod: number;
  crc32: number;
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
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024;
const STREAM_CHUNK_SIZE = 256 * 1024;
const STORED_CHUNK_SIZE = 1024 * 1024;
const NATIVE_INFLATE_FAST_PATH_MAX_BYTES = 8 * 1024 * 1024;
const utf8Encoder = new TextEncoder();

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

async function readExactInto(
  file: Deno.FsFile,
  buf: Uint8Array<ArrayBuffer>,
  length: number,
): Promise<number> {
  let total = 0;
  while (total < length) {
    const n = await file.read(buf.subarray(total, length));
    if (n === null) break;
    total += n;
  }
  return total;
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

function readUint64Safe(view: DataView, offset: number): number | undefined {
  const big = view.getBigUint64(offset, true);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(big);
}

function parseZip64ExtraField(
  extra: Uint8Array,
  needUncompressed: boolean,
  needCompressed: boolean,
  needOffset: boolean,
): {
  uncompressedSize?: number;
  compressedSize?: number;
  localHeaderOffset?: number;
} | undefined {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let p = 0;
  while (p + 4 <= extra.byteLength) {
    const headerId = view.getUint16(p, true);
    const dataSize = view.getUint16(p + 2, true);
    p += 4;
    if (p + dataSize > extra.byteLength) break;
    if (headerId === 0x0001) {
      let cur = p;
      const end = p + dataSize;
      const res: {
        uncompressedSize?: number;
        compressedSize?: number;
        localHeaderOffset?: number;
      } = {};
      if (needUncompressed) {
        if (cur + 8 > end) return undefined;
        res.uncompressedSize = readUint64Safe(view, cur);
        if (res.uncompressedSize === undefined) return undefined;
        cur += 8;
      }
      if (needCompressed) {
        if (cur + 8 > end) return undefined;
        res.compressedSize = readUint64Safe(view, cur);
        if (res.compressedSize === undefined) return undefined;
        cur += 8;
      }
      if (needOffset) {
        if (cur + 8 > end) return undefined;
        res.localHeaderOffset = readUint64Safe(view, cur);
        if (res.localHeaderOffset === undefined) return undefined;
      }
      return res;
    }
    p += dataSize;
  }
  return undefined;
}

async function readCentralDirectory(
  file: Deno.FsFile,
  size: number,
): Promise<{
  entries?: ZipEntryInfo[];
  unsupported?: boolean;
  eocdOffset?: number;
  cdOffset?: number;
  cdSize?: number;
}> {
  if (size < 22) return {};

  // Fast path: 99%+ of ZIPs have no trailing comment -> check last 4 KB first
  let tailLen = Math.min(size, 4096);
  let tailOffset = size - tailLen;
  let tail = await readFileRange(file, tailOffset, tailLen);
  let eocd = findZipEocd(tail);
  if (!eocd && size > tailLen) {
    tailLen = Math.min(size, 65557);
    tailOffset = size - tailLen;
    tail = await readFileRange(file, tailOffset, tailLen);
    eocd = findZipEocd(tail);
  }
  if (!eocd) return {};

  const eocdAbsOffset = tailOffset + eocd.pos;
  let cdSize = eocd.cdSize;
  let cdOffset = eocd.cdOffset;
  let diskNumber = eocd.diskNumber;
  let cdDisk = eocd.cdDisk;

  const isZip64 = eocd.totalEntries === 0xffff ||
    eocd.cdSize === 0xffffffff ||
    eocd.cdOffset === 0xffffffff ||
    eocd.diskNumber === 0xffff ||
    eocd.cdDisk === 0xffff;

  if (isZip64) {
    if (eocdAbsOffset < 20) return { unsupported: true };
    const locatorBytes = await readFileRange(file, eocdAbsOffset - 20, 20);
    if (locatorBytes.byteLength < 20) return { unsupported: true };
    const locView = new DataView(
      locatorBytes.buffer,
      locatorBytes.byteOffset,
      locatorBytes.byteLength,
    );
    if (locView.getUint32(0, true) !== ZIP64_LOCATOR_SIG) {
      return { unsupported: true };
    }
    const zip64EocdOffset = readUint64Safe(locView, 8);
    if (
      zip64EocdOffset === undefined ||
      zip64EocdOffset + 56 > eocdAbsOffset
    ) {
      return { unsupported: true };
    }
    const z64Bytes = await readFileRange(file, zip64EocdOffset, 56);
    if (z64Bytes.byteLength < 56) return { unsupported: true };
    const z64View = new DataView(
      z64Bytes.buffer,
      z64Bytes.byteOffset,
      z64Bytes.byteLength,
    );
    if (z64View.getUint32(0, true) !== ZIP64_EOCD_SIG) {
      return { unsupported: true };
    }
    diskNumber = z64View.getUint32(16, true);
    cdDisk = z64View.getUint32(20, true);
    const z64CdSize = readUint64Safe(z64View, 40);
    const z64CdOffset = readUint64Safe(z64View, 48);
    if (z64CdSize === undefined || z64CdOffset === undefined) {
      return { unsupported: true };
    }
    cdSize = z64CdSize;
    cdOffset = z64CdOffset;
  }

  if (diskNumber !== 0 || cdDisk !== 0) {
    return { unsupported: true };
  }
  if (cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset + cdSize > size) {
    return {};
  }

  const cdBytes = await readFileRange(file, cdOffset, cdSize);
  if (cdBytes.byteLength < cdSize) return {};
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
    const entryCrc = cdView.getUint32(pos + 16, true);
    let compressedSize = cdView.getUint32(pos + 20, true);
    let uncompressedSize = cdView.getUint32(pos + 24, true);
    const nameLen = cdView.getUint16(pos + 28, true);
    const extraLen = cdView.getUint16(pos + 30, true);
    const commentLen = cdView.getUint16(pos + 32, true);
    const externalAttrs = cdView.getUint32(pos + 38, true);
    let localHeaderOffset = cdView.getUint32(pos + 42, true);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdBytes.byteLength) return {};

    const needUncompressed = uncompressedSize === 0xffffffff;
    const needCompressed = compressedSize === 0xffffffff;
    const needOffset = localHeaderOffset === 0xffffffff;
    if (needUncompressed || needCompressed || needOffset) {
      const extraSlice = cdBytes.subarray(
        pos + 46 + nameLen,
        pos + 46 + nameLen + extraLen,
      );
      const z64 = parseZip64ExtraField(
        extraSlice,
        needUncompressed,
        needCompressed,
        needOffset,
      );
      if (!z64) return { unsupported: true };
      if (z64.uncompressedSize !== undefined) {
        uncompressedSize = z64.uncompressedSize;
      }
      if (z64.compressedSize !== undefined) compressedSize = z64.compressedSize;
      if (z64.localHeaderOffset !== undefined) {
        localHeaderOffset = z64.localHeaderOffset;
      }
    }

    const fileName = decodeZipFilename(
      cdBytes.subarray(pos + 46, pos + 46 + nameLen),
      generalPurposeFlags,
    );
    const isEncrypted = (generalPurposeFlags & 0x0001) !== 0;
    const creatorOs = versionMadeBy >> 8;
    const isUnixAttrs = creatorOs === 3 || creatorOs === 19; // Unix or macOS/OSX
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    const isSymlink = isUnixAttrs && unixMode === 0o120000;

    entries.push({
      fileName,
      generalPurposeFlags,
      compressionMethod,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isEncrypted,
      isSymlink,
    });
    pos = recordEnd;
  }

  return { entries, eocdOffset: eocdAbsOffset, cdOffset, cdSize };
}

function isZlibMaxOutputError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  const msg = err instanceof Error ? err.message : String(err);
  return code === "ERR_BUFFER_TOO_LARGE" ||
    /Cannot create a Buffer larger than|maxOutputLength/i.test(msg);
}

function decompressDeflateRaw(
  compressed: Uint8Array<ArrayBuffer>,
  maxBytes: number,
): Uint8Array | undefined {
  try {
    const out = inflateRawSync(compressed, { maxOutputLength: maxBytes });
    if (out.byteLength > maxBytes) return undefined;
    return out;
  } catch {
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
    if (crc32(raw) !== entry.crc32) return undefined;
    return raw;
  }
  if (entry.compressionMethod === 8) {
    const out = decompressDeflateRaw(raw, maxBytes);
    if (!out || out.byteLength !== entry.uncompressedSize) return undefined;
    if (crc32(out) !== entry.crc32) return undefined;
    return out;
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
 * handle to `fn`. All `readEntry()` calls on the handle are serialized so concurrent
 * `Promise.all` reads never interleave the shared file seek offset.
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

    let ioChain: Promise<unknown> = Promise.resolve();
    const handle: ZipArchiveHandle = {
      entries,
      listEntries: () => entries.map((e) => e.fileName),
      hasEntry: (entryName: string, caseInsensitive = false) =>
        Boolean(findMatchingEntry(entries, entryName, caseInsensitive)),
      readEntry: (entryName: string, maxBytes = 25 * 1024 * 1024) => {
        const next = ioChain.catch(() => {}).then(async () => {
          const target = findMatchingEntry(entries, entryName, true);
          if (!target) return undefined;
          return await extractEntryFromFile(file, st.size, target, maxBytes);
        });
        ioChain = next;
        return next;
      },
    };
    return await fn(handle);
  } catch {
    return undefined;
  } finally {
    file.close();
  }
}

export async function listZipEntries(
  zipPath: string,
): Promise<string[] | undefined> {
  return await withZipArchive(
    zipPath,
    (archive) => Promise.resolve(archive.listEntries()),
  );
}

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

async function streamZipEntry(
  file: Deno.FsFile,
  fileSize: number,
  entry: ZipEntryInfo,
  reusableBuf: Uint8Array<ArrayBuffer>,
  maxEntryBytes: number,
  remainingTotalBudget: number,
  onChunk?: (chunk: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
): Promise<
  { status: "ok"; bytes: number } | { status: "unsafe" | "failed" }
> {
  if (signal?.aborted) return { status: "failed" };
  const dataOffset = await getEntryDataOffset(file, fileSize, entry);
  if (dataOffset === undefined) return { status: "failed" };

  let computedCrc = 0;
  let entryBytes = 0;

  if (entry.compressionMethod === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      return { status: "failed" };
    }
    await file.seek(dataOffset, Deno.SeekMode.Start);
    let remaining = entry.compressedSize;
    while (remaining > 0) {
      if (signal?.aborted) return { status: "failed" };
      const toRead = Math.min(remaining, reusableBuf.byteLength);
      const n = await readExactInto(file, reusableBuf, toRead);
      if (n === 0) return { status: "failed" };
      const slice = reusableBuf.subarray(0, n);
      entryBytes += n;
      if (entryBytes > maxEntryBytes || entryBytes > remainingTotalBudget) {
        return { status: "unsafe" };
      }
      computedCrc = crc32Update(computedCrc, slice);
      if (onChunk) await onChunk(slice);
      remaining -= n;
    }
  } else if (entry.compressionMethod === 8) {
    const budget = Math.min(maxEntryBytes, remainingTotalBudget);
    const fastCap = Math.min(budget, NATIVE_INFLATE_FAST_PATH_MAX_BYTES);
    if (
      entry.compressedSize <= NATIVE_INFLATE_FAST_PATH_MAX_BYTES &&
      entry.uncompressedSize <= fastCap
    ) {
      // Native node:zlib SIMD fast path with strict <= 8 MiB cap (blocks spoofed-header ZIP bombs)
      let raw: Uint8Array<ArrayBuffer>;
      if (entry.compressedSize <= reusableBuf.byteLength) {
        await file.seek(dataOffset, Deno.SeekMode.Start);
        const n = await readExactInto(file, reusableBuf, entry.compressedSize);
        if (n < entry.compressedSize) return { status: "failed" };
        raw = reusableBuf.subarray(0, n);
      } else {
        raw = await readFileRange(file, dataOffset, entry.compressedSize);
        if (raw.byteLength < entry.compressedSize) return { status: "failed" };
      }
      let out: Uint8Array;
      try {
        out = inflateRawSync(raw, { maxOutputLength: fastCap });
      } catch (err) {
        return { status: isZlibMaxOutputError(err) ? "unsafe" : "failed" };
      }
      entryBytes = out.byteLength;
      if (entryBytes > budget) return { status: "unsafe" };
      computedCrc = crc32Update(0, out);
      if (onChunk && out.byteLength > 0) await onChunk(out);
    } else {
      const ds = new DecompressionStream("deflate-raw");
      const writer = ds.writable.getWriter();
      const reader = ds.readable.getReader();

      await file.seek(dataOffset, Deno.SeekMode.Start);
      const feedPromise = (async () => {
        try {
          let remaining = entry.compressedSize;
          while (remaining > 0) {
            if (signal?.aborted) {
              throw new Error("Aborted");
            }
            const toRead = Math.min(remaining, STREAM_CHUNK_SIZE);
            const buf = new Uint8Array(new ArrayBuffer(toRead));
            const n = await readExactInto(file, buf, toRead);
            if (n === 0) {
              throw new Error("Truncated ZIP stream");
            }
            await writer.write(buf.subarray(0, n));
            remaining -= n;
          }
          await writer.close();
        } catch (err) {
          // Always abort writable side on read/write error so reader.read() never deadlocks
          await writer.abort(err).catch(() => {});
        }
      })();

      try {
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            await writer.abort().catch(() => {});
            await feedPromise;
            return { status: "failed" };
          }
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            entryBytes += value.byteLength;
            if (
              entryBytes > maxEntryBytes || entryBytes > remainingTotalBudget
            ) {
              await reader.cancel().catch(() => {});
              await writer.abort().catch(() => {});
              await feedPromise;
              return { status: "unsafe" };
            }
            computedCrc = crc32Update(computedCrc, value);
            if (onChunk) await onChunk(value);
          }
        }
        await feedPromise;
      } catch {
        await reader.cancel().catch(() => {});
        await writer.abort().catch(() => {});
        await feedPromise;
        return { status: "failed" };
      }
    }
  } else {
    return { status: "failed" };
  }

  if (entryBytes !== entry.uncompressedSize) {
    return { status: "failed" };
  }
  if (computedCrc !== entry.crc32) {
    return { status: "failed" };
  }
  return { status: "ok", bytes: entryBytes };
}

/**
 * Pure-Deno deep integrity verifier for `.zip` / `.epub` / `.cbz` archives:
 * decompresses every Stored/Deflate entry and verifies uncompressed size and IEEE CRC-32
 * without requiring an external `unzip` binary. Optionally asserts `requiredEntry` (e.g.
 * `"META-INF/container.xml"` for EPUBs) in the same single ZIP open.
 */
export async function verifyZipArchiveIntegrity(
  zipPath: string,
  limits?: {
    maxTotalBytes?: number;
    maxEntryBytes?: number;
    requiredEntry?: string;
  },
): Promise<{ valid: boolean; reason?: string; unsupported?: boolean }> {
  const maxTotalBytes = limits?.maxTotalBytes ?? 10 * 1024 * 1024 * 1024;
  const maxEntryBytes = limits?.maxEntryBytes ?? 4 * 1024 * 1024 * 1024;

  let file: Deno.FsFile;
  try {
    file = await Deno.open(zipPath, { read: true });
  } catch (err) {
    return {
      valid: false,
      reason: `Cannot open ZIP archive: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  try {
    const st = await file.stat();
    const { entries, unsupported } = await readCentralDirectory(file, st.size);
    if (unsupported) return { valid: true, unsupported: true };
    if (!entries) {
      return {
        valid: false,
        reason: "Invalid or corrupt ZIP Central Directory",
      };
    }

    if (
      limits?.requiredEntry &&
      !findMatchingEntry(entries, limits.requiredEntry, true)
    ) {
      return {
        valid: false,
        reason: `Archive missing required entry "${limits.requiredEntry}"`,
      };
    }

    const reusableBuf = new Uint8Array(new ArrayBuffer(STORED_CHUNK_SIZE));
    let totalBytes = 0;

    for (const entry of entries) {
      if (entry.isEncrypted) return { valid: true, unsupported: true };
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        return { valid: true, unsupported: true };
      }
      if (normalizeZipPath(entry.fileName).endsWith("/")) continue;

      const res = await streamZipEntry(
        file,
        st.size,
        entry,
        reusableBuf,
        maxEntryBytes,
        maxTotalBytes - totalBytes,
      );
      if (res.status === "unsafe") {
        return {
          valid: false,
          reason: `ZIP entry "${entry.fileName}" exceeds safety size limits`,
        };
      }
      if (res.status !== "ok") {
        return {
          valid: false,
          reason:
            `Corrupt ZIP entry "${entry.fileName}" (CRC-32 or stream length mismatch)`,
        };
      }
      totalBytes += res.bytes;
    }

    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    file.close();
  }
}

/**
 * Extracts a ZIP archive into `destDir` in pure Deno using streaming Stored/Deflate
 * extraction with built-in ZIP64, CRC-32, exact-length, zip-slip, symlink, encryption,
 * `AbortSignal`, and decompressed-size guards.
 */
export async function extractZipArchive(
  zipPath: string,
  destDir: string,
  limits?: {
    maxTotalBytes?: number;
    maxEntryBytes?: number;
    signal?: AbortSignal;
  },
): Promise<PureZipExtractResult> {
  const maxTotalBytes = limits?.maxTotalBytes ?? 10 * 1024 * 1024 * 1024;
  const maxEntryBytes = limits?.maxEntryBytes ?? 4 * 1024 * 1024 * 1024;
  const signal = limits?.signal;
  if (signal?.aborted) return "failed";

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
    const reusableBuf = new Uint8Array(new ArrayBuffer(STORED_CHUNK_SIZE));
    let actualTotalBytes = 0;

    for (const entry of entries) {
      if (signal?.aborted) return "failed";
      const normalized = normalizeZipPath(entry.fileName);
      const targetPath = resolve(resolvedDest, normalized);
      // Skip degenerate root entries like "." or "./"
      if (targetPath === resolvedDest) continue;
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

      const outFile = await Deno.open(targetPath, {
        write: true,
        create: true,
        truncate: true,
      });
      try {
        const res = await streamZipEntry(
          file,
          st.size,
          entry,
          reusableBuf,
          maxEntryBytes,
          maxTotalBytes - actualTotalBytes,
          (chunk) => writeAll(outFile, chunk),
          signal,
        );
        if (res.status !== "ok") {
          return res.status;
        }
        actualTotalBytes += res.bytes;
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

// Serialize rare full-file ZIP rewrites (replacing an existing entry) so we never
// thrash USB/QLC drives with multiple gigabyte-scale simultaneous copies.
let zipRewriteTail: Promise<void> = Promise.resolve();
async function withSerializedZipRewrite<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const prev = zipRewriteTail;
  zipRewriteTail = prev.then(() => next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function buildStoredEntryHeaders(
  normNewName: string,
  payload: Uint8Array,
  localOffset: number,
): { newLfh: Uint8Array; newCdRec: Uint8Array } {
  const newNameBytes = utf8Encoder.encode(normNewName);
  const newCrc = crc32(payload);

  const newLfh = new Uint8Array(30 + newNameBytes.byteLength);
  const newLfhView = new DataView(newLfh.buffer);
  newLfhView.setUint32(0, LFH_SIG, true);
  newLfhView.setUint16(4, 20, true);
  newLfhView.setUint16(6, 0x0800, true);
  newLfhView.setUint16(8, 0, true);
  newLfhView.setUint16(10, 0, true);
  newLfhView.setUint16(12, 0, true);
  newLfhView.setUint32(14, newCrc, true);
  newLfhView.setUint32(18, payload.byteLength, true);
  newLfhView.setUint32(22, payload.byteLength, true);
  newLfhView.setUint16(26, newNameBytes.byteLength, true);
  newLfhView.setUint16(28, 0, true);
  newLfh.set(newNameBytes, 30);

  const newCdRec = new Uint8Array(46 + newNameBytes.byteLength);
  const newCdView = new DataView(newCdRec.buffer);
  newCdView.setUint32(0, CD_SIG, true);
  newCdView.setUint16(4, 20, true);
  newCdView.setUint16(6, 20, true);
  newCdView.setUint16(8, 0x0800, true);
  newCdView.setUint16(10, 0, true);
  newCdView.setUint16(12, 0, true);
  newCdView.setUint16(14, 0, true);
  newCdView.setUint32(16, newCrc, true);
  newCdView.setUint32(20, payload.byteLength, true);
  newCdView.setUint32(24, payload.byteLength, true);
  newCdView.setUint16(28, newNameBytes.byteLength, true);
  newCdView.setUint16(30, 0, true);
  newCdView.setUint16(32, 0, true);
  newCdView.setUint16(34, 0, true);
  newCdView.setUint16(36, 0, true);
  newCdView.setUint32(38, 0, true);
  newCdView.setUint32(42, localOffset, true);
  newCdRec.set(newNameBytes, 46);

  return { newLfh, newCdRec };
}

function buildEocdRecord(
  totalEntries: number,
  cdSize: number,
  cdOffset: number,
): Uint8Array {
  const eocdBuf = new Uint8Array(22);
  const eocdView = new DataView(eocdBuf.buffer);
  eocdView.setUint32(0, EOCD_SIG, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, totalEntries, true);
  eocdView.setUint16(10, totalEntries, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdOffset, true);
  eocdView.setUint16(20, 0, true);
  return eocdBuf;
}

/**
 * Pure-Deno ZIP entry writer that embeds or replaces a single Stored entry (such as
 * `ComicInfo.xml` inside a `.cbz` archive) without recompressing existing entries.
 *
 * - **Append fast path (`!hasExistingTarget`)**: Seeks directly to `cdOffset` and
 *   rewrites ONLY the Central Directory tail (~30 KiB instead of copying multi-GB CBZs),
 *   saving a tiny `.tail.bak` rollback copy until `syncData()` completes.
 * - **Replace path (`hasExistingTarget`)**: Serialized full-file atomic rewrite via `.zip.tmp`.
 */
export async function appendOrReplaceZipEntry(
  zipPath: string,
  entryName: string,
  content: Uint8Array | string,
): Promise<boolean> {
  const payload = typeof content === "string"
    ? utf8Encoder.encode(content)
    : content;
  const normNewName = normalizeZipPath(entryName).replace(/^\/+/, "");
  const lowerNewName = normNewName.toLowerCase();
  if (!normNewName || normNewName.includes("..")) return false;

  const resolvedZip = resolve(zipPath);
  const tmpPath = `${resolvedZip}.${crypto.randomUUID().slice(0, 8)}.zip.tmp`;
  const tailBakPath = `${resolvedZip}.${
    crypto.randomUUID().slice(0, 8)
  }.tail.bak`;

  let srcFile: Deno.FsFile | undefined;
  let dstFile: Deno.FsFile | undefined;
  let rwFile: Deno.FsFile | undefined;
  try {
    srcFile = await Deno.open(resolvedZip, { read: true });
    const st = await srcFile.stat();
    const { entries, unsupported, cdOffset, cdSize } =
      await readCentralDirectory(srcFile, st.size);
    if (
      unsupported ||
      !entries ||
      cdOffset === undefined ||
      cdSize === undefined
    ) {
      return false;
    }

    // Only rewrite standard 32-bit ZIPs (bail early on >0xffff entries or >4 GiB)
    if (
      entries.length >= 0xffff ||
      st.size + payload.byteLength + 1024 > 0xffff_fffe
    ) {
      return false;
    }

    // Read original raw Central Directory + trailing EOCD (typically ~10-50 KiB)
    const origTailLen = st.size - cdOffset;
    if (origTailLen < cdSize + 22) return false;
    const origTail = await readFileRange(srcFile, cdOffset, origTailLen);
    if (origTail.byteLength < cdSize + 22) return false;
    const rawCd = origTail.subarray(0, cdSize);
    const rawCdView = new DataView(
      rawCd.buffer,
      rawCd.byteOffset,
      rawCd.byteLength,
    );

    // Bail out safely if any entry contains a ZIP64 extra field (tag 0x0001)
    let hasExistingTarget = false;
    const keptRecords: Array<{
      entry: ZipEntryInfo;
      cdRecord: Uint8Array;
    }> = [];
    let cdPos = 0;
    for (const entry of entries) {
      const nameLen = rawCdView.getUint16(cdPos + 28, true);
      const extraLen = rawCdView.getUint16(cdPos + 30, true);
      const commentLen = rawCdView.getUint16(cdPos + 32, true);
      let exPos = cdPos + 46 + nameLen;
      const exEnd = exPos + extraLen;
      while (exPos + 4 <= exEnd) {
        const tag = rawCdView.getUint16(exPos, true);
        const len = rawCdView.getUint16(exPos + 2, true);
        if (tag === 0x0001) return false;
        exPos += 4 + len;
      }

      const recLen = 46 + nameLen + extraLen + commentLen;
      const recSlice = rawCd.slice(cdPos, cdPos + recLen);
      cdPos += recLen;

      if (normalizeZipPath(entry.fileName).toLowerCase() === lowerNewName) {
        hasExistingTarget = true;
        continue;
      }
      keptRecords.push({ entry, cdRecord: recSlice });
    }

    const totalEntries = keptRecords.length + 1;
    if (totalEntries > 0xffff) return false;

    const canInPlaceAppend = !hasExistingTarget &&
      cdOffset >= 0 &&
      entries.every((e) => e.localHeaderOffset < cdOffset);

    if (canInPlaceAppend) {
      // Zero-copy in-place tail append: writes ONLY the new entry + Central Directory + EOCD
      // (~30 KiB total instead of copying gigabytes of unchanged CBZ images).
      const { newLfh, newCdRec } = buildStoredEntryHeaders(
        normNewName,
        payload,
        cdOffset,
      );
      const newCdStart = cdOffset + newLfh.byteLength + payload.byteLength;
      const newCdTotalSize = rawCd.byteLength + newCdRec.byteLength;
      const eocdBuf = buildEocdRecord(totalEntries, newCdTotalSize, newCdStart);

      const newTail = new Uint8Array(
        newLfh.byteLength + payload.byteLength + rawCd.byteLength +
          newCdRec.byteLength + eocdBuf.byteLength,
      );
      let off = 0;
      newTail.set(newLfh, off);
      off += newLfh.byteLength;
      newTail.set(payload, off);
      off += payload.byteLength;
      newTail.set(rawCd, off);
      off += rawCd.byteLength;
      newTail.set(newCdRec, off);
      off += newCdRec.byteLength;
      newTail.set(eocdBuf, off);

      // Close read handle before opening read+write (required on Windows)
      srcFile.close();
      srcFile = undefined;

      // Save tiny original tail backup so even a crash mid-write is recoverable
      await Deno.writeFile(tailBakPath, origTail);
      try {
        rwFile = await Deno.open(resolvedZip, { read: true, write: true });
        await rwFile.seek(cdOffset, Deno.SeekMode.Start);
        await writeAll(rwFile, newTail);
        await rwFile.truncate(cdOffset + newTail.byteLength);
        await rwFile.syncData();
        rwFile.close();
        rwFile = undefined;
      } catch (writeErr) {
        try {
          if (rwFile) {
            await rwFile.seek(cdOffset, Deno.SeekMode.Start);
            await writeAll(rwFile, origTail);
            await rwFile.truncate(st.size);
            await rwFile.syncData();
            rwFile.close();
            rwFile = undefined;
          }
        } catch {
          throw writeErr;
        }
        await Deno.remove(tailBakPath).catch(() => {});
        throw writeErr;
      }
      await Deno.remove(tailBakPath).catch(() => {});
      return true;
    }

    // Close initial probe handle before entering serialized full-file replace path
    srcFile.close();
    srcFile = undefined;

    return await withSerializedZipRewrite(async () => {
      srcFile = await Deno.open(resolvedZip, { read: true });
      dstFile = await Deno.open(tmpPath, {
        write: true,
        create: true,
        truncate: true,
      });
      const copyBuf = new Uint8Array(new ArrayBuffer(STORED_CHUNK_SIZE));
      const newCdChunks: Uint8Array[] = [];
      let outOffset = 0;

      for (const { entry, cdRecord } of keptRecords) {
        const lfhFixed = await readFileRange(
          srcFile,
          entry.localHeaderOffset,
          30,
        );
        if (lfhFixed.byteLength < 30) return false;
        const lfhView = new DataView(
          lfhFixed.buffer,
          lfhFixed.byteOffset,
          lfhFixed.byteLength,
        );
        if (lfhView.getUint32(0, true) !== LFH_SIG) return false;
        const lfhNameLen = lfhView.getUint16(26, true);
        const lfhExtraLen = lfhView.getUint16(28, true);
        const varLen = lfhNameLen + lfhExtraLen;
        const hasDataDescriptor = (entry.generalPurposeFlags & 0x0008) !== 0;

        const recView = new DataView(
          cdRecord.buffer,
          cdRecord.byteOffset,
          cdRecord.byteLength,
        );
        recView.setUint32(42, outOffset, true);

        const lfhVar = varLen > 0
          ? await readFileRange(srcFile, entry.localHeaderOffset + 30, varLen)
          : new Uint8Array(0);
        if (hasDataDescriptor) {
          lfhView.setUint16(6, entry.generalPurposeFlags & ~0x0008, true);
          lfhView.setUint32(14, entry.crc32, true);
          lfhView.setUint32(18, entry.compressedSize, true);
          lfhView.setUint32(22, entry.uncompressedSize, true);
          recView.setUint16(8, entry.generalPurposeFlags & ~0x0008, true);
        }

        await writeAll(dstFile, lfhFixed);
        if (lfhVar.byteLength > 0) await writeAll(dstFile, lfhVar);
        outOffset += 30 + lfhVar.byteLength;

        let remaining = entry.compressedSize;
        while (remaining > 0) {
          const toRead = Math.min(remaining, copyBuf.byteLength);
          const n = await readExactInto(srcFile, copyBuf, toRead);
          if (n === 0) return false;
          await writeAll(dstFile, copyBuf.subarray(0, n));
          outOffset += n;
          remaining -= n;
        }
        newCdChunks.push(cdRecord);
      }

      const { newLfh, newCdRec } = buildStoredEntryHeaders(
        normNewName,
        payload,
        outOffset,
      );
      await writeAll(dstFile, newLfh);
      outOffset += newLfh.byteLength;
      await writeAll(dstFile, payload);
      outOffset += payload.byteLength;
      newCdChunks.push(newCdRec);

      const newCdStart = outOffset;
      let newCdTotalSize = 0;
      for (const chunk of newCdChunks) {
        await writeAll(dstFile, chunk);
        newCdTotalSize += chunk.byteLength;
      }

      const eocdBuf = buildEocdRecord(totalEntries, newCdTotalSize, newCdStart);
      await writeAll(dstFile, eocdBuf);

      dstFile.close();
      dstFile = undefined;
      srcFile.close();
      srcFile = undefined;

      await renameWithWindowsRetry(tmpPath, resolvedZip);
      return true;
    });
  } catch {
    try {
      rwFile?.close();
    } catch {
      // ignore
    }
    try {
      dstFile?.close();
    } catch {
      // ignore
    }
    try {
      srcFile?.close();
    } catch {
      // ignore
    }
    await Deno.remove(tmpPath).catch(() => {});
    return false;
  }
}
