/**
 * Lightweight pure-Deno ZIP Central Directory reader for EPUB and CBZ inspection.
 * Avoids spawning `unzip` subprocesses for metadata, cover extraction, and container checks.
 */

export interface ZipEntryInfo {
  fileName: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const utf8Decoder = new TextDecoder("utf-8");

async function readRange(
  file: Deno.FsFile,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  await file.seek(offset, Deno.SeekMode.Start);
  const buf = new Uint8Array(length);
  let total = 0;
  while (total < length) {
    const n = await file.read(buf.subarray(total));
    if (n === null) break;
    total += n;
  }
  return buf.subarray(0, total);
}

async function readCentralDirectory(
  file: Deno.FsFile,
  size: number,
): Promise<ZipEntryInfo[] | undefined> {
  if (size < 22) return undefined;
  const tailLen = Math.min(size, 65557);
  const tailOffset = size - tailLen;
  const tail = await readRange(file, tailOffset, tailLen);
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  let eocdPos = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) return undefined;

  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  // ZIP64 sentinel values — fall back to external unzip when needed
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) return undefined;
  if (cdOffset + cdSize > size) return undefined;

  const cdBytes = await readRange(file, cdOffset, cdSize);
  const cdView = new DataView(
    cdBytes.buffer,
    cdBytes.byteOffset,
    cdBytes.byteLength,
  );

  const entries: ZipEntryInfo[] = [];
  let pos = 0;
  while (pos + 46 <= cdBytes.byteLength) {
    if (cdView.getUint32(pos, true) !== CD_SIG) break;
    const compressionMethod = cdView.getUint16(pos + 10, true);
    const compressedSize = cdView.getUint32(pos + 20, true);
    const uncompressedSize = cdView.getUint32(pos + 24, true);
    const nameLen = cdView.getUint16(pos + 28, true);
    const extraLen = cdView.getUint16(pos + 30, true);
    const commentLen = cdView.getUint16(pos + 32, true);
    const localHeaderOffset = cdView.getUint32(pos + 42, true);
    if (pos + 46 + nameLen > cdBytes.byteLength) break;

    const fileName = utf8Decoder.decode(
      cdBytes.subarray(pos + 46, pos + 46 + nameLen),
    );
    if (
      compressedSize !== 0xffffffff &&
      uncompressedSize !== 0xffffffff &&
      localHeaderOffset !== 0xffffffff
    ) {
      entries.push({
        fileName,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function decompressDeflateRaw(
  compressed: Uint8Array,
): Promise<Uint8Array | undefined> {
  try {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    const writePromise = writer.write(copy).then(() => writer.close());
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        totalLen += value.byteLength;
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
    return undefined;
  }
}

async function extractEntryFromFile(
  file: Deno.FsFile,
  entry: ZipEntryInfo,
  maxBytes = 25 * 1024 * 1024,
): Promise<Uint8Array | undefined> {
  if (entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes) {
    return undefined;
  }
  const lfh = await readRange(file, entry.localHeaderOffset, 30);
  if (lfh.byteLength < 30) return undefined;
  const lfhView = new DataView(lfh.buffer, lfh.byteOffset, lfh.byteLength);
  if (lfhView.getUint32(0, true) !== LFH_SIG) return undefined;

  const nameLen = lfhView.getUint16(26, true);
  const extraLen = lfhView.getUint16(28, true);
  const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen;
  const raw = await readRange(file, dataOffset, entry.compressedSize);
  if (raw.byteLength < entry.compressedSize) return undefined;

  if (entry.compressionMethod === 0) {
    return raw;
  }
  if (entry.compressionMethod === 8) {
    return await decompressDeflateRaw(raw);
  }
  return undefined;
}

/**
 * Lists all entry filenames in a ZIP archive using pure-Deno Central Directory parsing.
 * Returns `undefined` if the file cannot be read or is ZIP64/corrupt.
 */
export async function listZipEntries(
  zipPath: string,
): Promise<string[] | undefined> {
  try {
    const file = await Deno.open(zipPath, { read: true });
    try {
      const st = await file.stat();
      const entries = await readCentralDirectory(file, st.size);
      return entries?.map((e) => e.fileName);
    } finally {
      file.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Checks whether a ZIP archive contains the specified entry path (case-sensitive,
 * with a fallback case-insensitive check if `caseInsensitive` is true).
 */
export async function hasZipEntry(
  zipPath: string,
  entryName: string,
  caseInsensitive = false,
): Promise<boolean | undefined> {
  const entries = await listZipEntries(zipPath);
  if (!entries) return undefined;
  if (!caseInsensitive) return entries.includes(entryName);
  const lower = entryName.toLowerCase();
  return entries.some((e) => e.toLowerCase() === lower);
}

/**
 * Reads a single entry from a ZIP archive in pure Deno (supports Stored and Deflate).
 * Returns `undefined` if the entry is missing or cannot be decompressed.
 */
export async function readZipEntry(
  zipPath: string,
  entryName: string,
  maxBytes = 25 * 1024 * 1024,
): Promise<Uint8Array | undefined> {
  try {
    const file = await Deno.open(zipPath, { read: true });
    try {
      const st = await file.stat();
      const entries = await readCentralDirectory(file, st.size);
      if (!entries) return undefined;
      const target = entries.find((e) => e.fileName === entryName) ??
        entries.find(
          (e) => e.fileName.toLowerCase() === entryName.toLowerCase(),
        );
      if (!target) return undefined;
      return await extractEntryFromFile(file, target, maxBytes);
    } finally {
      file.close();
    }
  } catch {
    return undefined;
  }
}
