import { extname, resolve } from "@std/path";
import { normalize as posixNormalize } from "@std/path/posix/normalize";
import { COVER_EXTENSIONS } from "./checksums.ts";
import { normalizeFsKey } from "./fsStore.ts";
import { safeDecodeURIComponent } from "./generic.ts";
import { readFileRange, withZipArchive } from "./zipReader.ts";

const XML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g;
const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function decodeXmlEntities(str: string): string {
  const trimmed = str.trim();
  const cdataMatch = trimmed.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdataMatch) {
    return cdataMatch[1].trim();
  }
  return trimmed
    .replace(XML_ENTITY_RE, (full, hex, dec, named) => {
      if (hex) {
        const code = parseInt(hex, 16);
        return code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : full;
      }
      if (dec) {
        const code = parseInt(dec, 10);
        return code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : full;
      }
      return NAMED_XML_ENTITIES[named] ?? full;
    })
    .trim();
}

export interface EpubEmbeddedInfo {
  creator?: string;
  creators?: string[];
  publisher?: string;
  isbn?: string;
  description?: string;
  date?: string;
  language?: string;
  coverEntryPath?: string;
  coverExt?: string;
}

export interface PdfEmbeddedInfo {
  author?: string;
  date?: string;
  description?: string;
}

export interface AudioEmbeddedTags {
  title?: string;
  artist?: string;
  album?: string;
  track?: number;
  year?: string;
}

const MAX_EPUB_INFO_CACHE_SIZE = 2000;
const epubInfoCache = new Map<
  string,
  Promise<EpubEmbeddedInfo | undefined>
>();

async function getStatFingerprint(filePath: string): Promise<string> {
  try {
    const st = await Deno.stat(filePath);
    return `${normalizeFsKey(filePath)}|${st.size}|${st.mtime?.getTime() ?? 0}`;
  } catch {
    return normalizeFsKey(filePath);
  }
}

function parseOpfXml(
  opfEntryPath: string,
  opfBytes: Uint8Array,
): EpubEmbeddedInfo {
  const opfXml = new TextDecoder().decode(opfBytes);

  // Match both `dc:creator` and default-namespace `<creator>` tags, collecting all co-authors
  const creators: string[] = [];
  for (
    const m of opfXml.matchAll(
      /<(?:dc:)?creator\b[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/gi,
    )
  ) {
    const val = decodeXmlEntities(m[1]);
    if (val && !creators.includes(val)) creators.push(val);
  }

  const publisherMatch = opfXml.match(
    /<(?:dc:)?publisher\b[^>]*>([\s\S]*?)<\/(?:dc:)?publisher>/i,
  );
  const descriptionMatch = opfXml.match(
    /<(?:dc:)?description\b[^>]*>([\s\S]*?)<\/(?:dc:)?description>/i,
  );
  const dateMatch = opfXml.match(
    /<(?:dc:)?date\b[^>]*>([\s\S]*?)<\/(?:dc:)?date>/i,
  );
  const languageMatch = opfXml.match(
    /<(?:dc:)?language\b[^>]*>([\s\S]*?)<\/(?:dc:)?language>/i,
  );

  // Extract ISBN from `<dc:identifier>`
  let isbn: string | undefined;
  for (
    const m of opfXml.matchAll(
      /<(?:dc:)?identifier\b([^>]*)>([\s\S]*?)<\/(?:dc:)?identifier>/gi,
    )
  ) {
    const attrs = m[1] ?? "";
    const text = decodeXmlEntities(m[2]).replace(/^urn:isbn:/i, "").trim();
    const digits = text.replace(/[^0-9Xx]/g, "");
    if (
      /isbn/i.test(attrs) ||
      /isbn/i.test(m[2]) ||
      digits.length === 13 ||
      digits.length === 10
    ) {
      if (digits.length === 13 || digits.length === 10) {
        isbn = digits;
        break;
      }
    }
  }

  let coverHref: string | undefined;
  const metaCoverMatch = opfXml.match(
    /<meta\b[^>]*name=["']cover["'][^>]*content=["']([^"']+)["'][^>]*\/?>/i,
  ) ??
    opfXml.match(
      /<meta\b[^>]*content=["']([^"']+)["'][^>]*name=["']cover["'][^>]*\/?>/i,
    );
  if (metaCoverMatch?.[1]) {
    const coverId = metaCoverMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const itemById = opfXml.match(
      new RegExp(
        `<item\\b[^>]*id=["']${coverId}["'][^>]*href=["']([^"']+)["']`,
        "i",
      ),
    ) ??
      opfXml.match(
        new RegExp(
          `<item\\b[^>]*href=["']([^"']+)["'][^>]*id=["']${coverId}["']`,
          "i",
        ),
      );
    coverHref = itemById?.[1];
  }
  if (!coverHref) {
    const propMatch = opfXml.match(
      /<item\b[^>]*properties=["'][^"']*cover-image[^"']*["'][^>]*href=["']([^"']+)["']/i,
    ) ??
      opfXml.match(
        /<item\b[^>]*href=["']([^"']+)["'][^>]*properties=["'][^"']*cover-image[^"']*["']/i,
      );
    coverHref = propMatch?.[1];
  }

  let coverEntryPath: string | undefined;
  let coverExt: string | undefined;
  if (coverHref) {
    const cleanHref = safeDecodeURIComponent(
      decodeXmlEntities(coverHref).split("#")[0].split("?")[0],
    );
    const parsedExt = extname(cleanHref).toLowerCase();
    if (COVER_EXTENSIONS.includes(parsedExt)) {
      const slashIdx = opfEntryPath.lastIndexOf("/");
      const opfDir = slashIdx === -1 ? "" : opfEntryPath.slice(0, slashIdx + 1);
      const normalized = posixNormalize(`${opfDir}${cleanHref}`).replace(
        /^\/+/,
        "",
      );
      if (!normalized.startsWith("../")) {
        coverEntryPath = normalized;
        coverExt = parsedExt;
      }
    }
  }

  const rawDate = dateMatch?.[1] ? decodeXmlEntities(dateMatch[1]) : undefined;
  const isoDateMatch = rawDate?.match(/(\d{4}(?:-\d{2}(?:-\d{2})?)?)/);

  return {
    creator: creators.length > 0 ? creators.join(", ") : undefined,
    creators: creators.length > 0 ? creators : undefined,
    publisher: publisherMatch?.[1]
      ? decodeXmlEntities(publisherMatch[1])
      : undefined,
    isbn,
    description: descriptionMatch?.[1]
      ? decodeXmlEntities(descriptionMatch[1]).replace(/<[^>]+>/g, " ").replace(
        /\s+/g,
        " ",
      ).trim()
      : undefined,
    date: isoDateMatch?.[1],
    language: languageMatch?.[1]
      ? decodeXmlEntities(languageMatch[1])
      : undefined,
    coverEntryPath,
    coverExt,
  };
}

/**
 * Extracts embedded OPF metadata and cover entry location from an `.epub` in a single
 * pure-Deno ZIP Central Directory session, keyed by `(path, size, mtime)`.
 */
export async function readEpubEmbeddedInfo(
  epubPath: string,
): Promise<EpubEmbeddedInfo | undefined> {
  if (!epubPath.toLowerCase().endsWith(".epub")) {
    return undefined;
  }
  const cacheKey = await getStatFingerprint(epubPath);
  const cached = epubInfoCache.get(cacheKey);
  if (cached) return await cached;

  const promise = withZipArchive(epubPath, async (archive) => {
    const containerBytes = await archive.readEntry("META-INF/container.xml");
    if (!containerBytes) return undefined;
    const containerXml = new TextDecoder().decode(containerBytes);
    const rootPathMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
    const rawOpfPath = rootPathMatch?.[1];
    if (!rawOpfPath) return undefined;
    const opfEntryPath = safeDecodeURIComponent(decodeXmlEntities(rawOpfPath));
    const opfBytes = await archive.readEntry(opfEntryPath);
    if (!opfBytes) return undefined;
    return parseOpfXml(opfEntryPath, opfBytes);
  }).then((info) => {
    if (!info && epubInfoCache.get(cacheKey) === promise) {
      epubInfoCache.delete(cacheKey);
    }
    return info;
  });

  if (epubInfoCache.size >= MAX_EPUB_INFO_CACHE_SIZE) {
    const oldest = epubInfoCache.keys().next().value;
    if (oldest) epubInfoCache.delete(oldest);
  }
  epubInfoCache.set(cacheKey, promise);
  return await promise;
}

/**
 * Extracts embedded cover image bytes + extension from an `.epub` or `.cbz` in a
 * single `withZipArchive` open (no double ZIP Central Directory parse).
 */
export async function extractEmbeddedCoverFromArchive(
  filePath: string,
): Promise<{ bytes: Uint8Array; ext: string } | undefined> {
  const lower = filePath.toLowerCase();
  if (!lower.endsWith(".epub") && !lower.endsWith(".cbz")) {
    return undefined;
  }

  return await withZipArchive(filePath, async (archive) => {
    let coverEntryPath: string | undefined;
    let coverExt: string | undefined;

    if (lower.endsWith(".epub")) {
      const containerBytes = await archive.readEntry("META-INF/container.xml");
      if (!containerBytes) return undefined;
      const containerXml = new TextDecoder().decode(containerBytes);
      const rootPathMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
      if (!rootPathMatch?.[1]) return undefined;
      const opfEntryPath = safeDecodeURIComponent(
        decodeXmlEntities(rootPathMatch[1]),
      );
      const opfBytes = await archive.readEntry(opfEntryPath);
      if (!opfBytes) return undefined;
      const info = parseOpfXml(opfEntryPath, opfBytes);
      coverEntryPath = info.coverEntryPath;
      coverExt = info.coverExt;
    } else {
      const entries = archive.listEntries()
        .map((l) => l.trim())
        .filter((l) => l && !l.endsWith("/") && !l.startsWith("__MACOSX/"))
        .filter((l) => COVER_EXTENSIONS.includes(extname(l).toLowerCase()))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (entries.length > 0) {
        coverEntryPath = entries[0];
        coverExt = extname(entries[0]).toLowerCase();
      }
    }

    if (!coverEntryPath || !coverExt) return undefined;
    const bytes = await archive.readEntry(coverEntryPath);
    if (!bytes || bytes.byteLength === 0) return undefined;
    return { bytes, ext: coverExt };
  });
}

function decodePdfBytes(bytes: Uint8Array): string {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3)).replace(
      /\0/g,
      "",
    ).trim();
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder("utf-16be")
        .decode(bytes.subarray(2))
        .replace(/\0/g, "")
        .trim();
    } catch {
      // fall through
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      return new TextDecoder("utf-16le")
        .decode(bytes.subarray(2))
        .replace(/\0/g, "")
        .trim();
    } catch {
      // fall through
    }
  }
  return new TextDecoder("latin1").decode(bytes).replace(/\0/g, "").trim();
}

function unescapePdfString(raw: string): string {
  const byteList: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= "0" && next <= "7") {
        let octal = next;
        let step = 1;
        while (
          step < 3 &&
          i + 1 + step < raw.length &&
          raw[i + 1 + step] >= "0" &&
          raw[i + 1 + step] <= "7"
        ) {
          octal += raw[i + 1 + step];
          step++;
        }
        byteList.push(parseInt(octal, 8) & 0xff);
        i += step;
        continue;
      }
      i++;
      switch (next) {
        case "n":
          byteList.push(0x0a);
          break;
        case "r":
          byteList.push(0x0d);
          break;
        case "t":
          byteList.push(0x09);
          break;
        case "b":
          byteList.push(0x08);
          break;
        case "f":
          byteList.push(0x0c);
          break;
        case "\r":
          if (raw[i + 1] === "\n") i++;
          break;
        case "\n":
          break;
        default:
          byteList.push(next.charCodeAt(0) & 0xff);
          break;
      }
    } else {
      byteList.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return decodePdfBytes(new Uint8Array(byteList));
}

function decodePdfHexString(hexRaw: string): string {
  const clean = hexRaw.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    bytes[i / 2] = parseInt(padded.slice(i, i + 2), 16) & 0xff;
  }
  return decodePdfBytes(bytes);
}

/**
 * Extracts a PDF literal string value after a dictionary key (e.g. `/Author`),
 * properly handling balanced nested parentheses such as `/Author (Jane Doe (Ed.))`.
 */
function extractPdfBalancedLiteral(
  text: string,
  keyPattern: RegExp,
): string | undefined {
  const match = keyPattern.exec(text);
  if (!match) return undefined;
  let pos = match.index + match[0].length;
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  if (text[pos] === "(") {
    pos++;
    let depth = 1;
    let raw = "";
    const limit = Math.min(text.length, pos + 512);
    while (pos < limit && depth > 0) {
      const ch = text[pos];
      if (ch === "\\" && pos + 1 < limit) {
        raw += ch + text[pos + 1];
        pos += 2;
        continue;
      }
      if (ch === "(") {
        depth++;
        raw += ch;
      } else if (ch === ")") {
        depth--;
        if (depth > 0) raw += ch;
      } else {
        raw += ch;
      }
      pos++;
    }
    if (depth === 0 && raw) {
      return unescapePdfString(raw);
    }
  } else if (text[pos] === "<") {
    const closeIdx = text.indexOf(">", pos + 1);
    if (closeIdx > pos + 1 && closeIdx - pos < 512) {
      const hex = text.slice(pos + 1, closeIdx);
      if (/^[0-9a-fA-F\s]+$/.test(hex)) {
        return decodePdfHexString(hex);
      }
    }
  }
  return undefined;
}

/**
 * Extracts author, creation date, and XMP description from a PDF's header/trailer Info dictionary & XMP packet.
 */
export async function readPdfEmbeddedInfo(
  pdfPath: string,
): Promise<PdfEmbeddedInfo | undefined> {
  if (!pdfPath.toLowerCase().endsWith(".pdf")) return undefined;
  try {
    const f = await Deno.open(pdfPath, { read: true });
    try {
      const st = await f.stat();
      const latin1 = new TextDecoder("latin1");
      const chunkSize = Math.min(st.size, 65536);
      const chunks = [latin1.decode(await readFileRange(f, 0, chunkSize))];
      if (st.size > 65536) {
        chunks.push(
          latin1.decode(
            await readFileRange(f, Math.max(0, st.size - 65536), 65536),
          ),
        );
      }

      let author: string | undefined;
      let date: string | undefined;
      let description: string | undefined;

      for (const text of chunks) {
        if (!author) {
          author = extractPdfBalancedLiteral(text, /\/Author\b/);
        }
        if (!author) {
          const xmpCreator = text.match(
            /<dc:creator\b[^>]*>[\s\S]*?<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/i,
          );
          if (xmpCreator?.[1]) author = decodeXmlEntities(xmpCreator[1]);
        }
        if (!date) {
          const rawDate = extractPdfBalancedLiteral(text, /\/CreationDate\b/);
          const pdfDateM = rawDate?.match(/D:(\d{4})(\d{2})?(\d{2})?/);
          if (pdfDateM?.[1]) {
            date = pdfDateM[2] && pdfDateM[3]
              ? `${pdfDateM[1]}-${pdfDateM[2]}-${pdfDateM[3]}`
              : pdfDateM[1];
          }
        }
        if (!description) {
          const xmpDesc = text.match(
            /<dc:description\b[^>]*>[\s\S]*?<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/i,
          );
          if (xmpDesc?.[1]) description = decodeXmlEntities(xmpDesc[1]);
        }
      }

      if (!author && !date && !description) return undefined;
      return { author, date, description };
    } finally {
      f.close();
    }
  } catch {
    return undefined;
  }
}

export async function readPdfEmbeddedAuthor(
  pdfPath: string,
): Promise<string | undefined> {
  return (await readPdfEmbeddedInfo(pdfPath))?.author;
}

function decodeId3Text(frameData: Uint8Array): string {
  if (frameData.byteLength < 2) return "";
  const encoding = frameData[0];
  const payload = frameData.subarray(1);
  let text: string;
  if (encoding === 0) {
    text = new TextDecoder("latin1").decode(payload);
  } else if (encoding === 1) {
    if (
      payload.byteLength >= 2 &&
      payload[0] === 0xff &&
      payload[1] === 0xfe
    ) {
      text = new TextDecoder("utf-16le").decode(payload.subarray(2));
    } else if (
      payload.byteLength >= 2 &&
      payload[0] === 0xfe &&
      payload[1] === 0xff
    ) {
      text = new TextDecoder("utf-16be").decode(payload.subarray(2));
    } else {
      text = new TextDecoder("utf-16le").decode(payload);
    }
  } else if (encoding === 2) {
    text = new TextDecoder("utf-16be").decode(payload);
  } else {
    text = new TextDecoder("utf-8").decode(payload);
  }
  return text.replace(/\0+$/g, "").trim();
}

/**
 * Pure-Deno lightweight audio tag parser supporting MP3 (ID3v2.3/v2.4) and FLAC (Vorbis Comments).
 */
export async function readAudioEmbeddedTags(
  audioPath: string,
): Promise<AudioEmbeddedTags | undefined> {
  const lower = audioPath.toLowerCase();
  if (!lower.endsWith(".mp3") && !lower.endsWith(".flac")) return undefined;

  let f: Deno.FsFile;
  try {
    f = await Deno.open(resolve(audioPath), { read: true });
  } catch {
    return undefined;
  }
  try {
    const st = await f.stat();
    const head = await readFileRange(f, 0, Math.min(st.size, 65536));
    const tags: AudioEmbeddedTags = {};

    if (
      lower.endsWith(".mp3") &&
      head.byteLength >= 10 &&
      head[0] === 0x49 &&
      head[1] === 0x44 &&
      head[2] === 0x33
    ) {
      const majorVer = head[3];
      const tagSize = ((head[6] & 0x7f) << 21) |
        ((head[7] & 0x7f) << 14) |
        ((head[8] & 0x7f) << 7) |
        (head[9] & 0x7f);
      const end = Math.min(head.byteLength, 10 + tagSize);
      const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
      let pos = 10;
      while (pos + 10 <= end) {
        if (head[pos] === 0) break;
        const frameId = new TextDecoder("latin1").decode(
          head.subarray(pos, pos + 4),
        );
        const frameSize = majorVer === 4
          ? ((head[pos + 4] & 0x7f) << 21) |
            ((head[pos + 5] & 0x7f) << 14) |
            ((head[pos + 6] & 0x7f) << 7) |
            (head[pos + 7] & 0x7f)
          : view.getUint32(pos + 4, false);
        pos += 10;
        if (frameSize <= 0 || pos + frameSize > end) break;
        const val = decodeId3Text(head.subarray(pos, pos + frameSize));
        if (frameId === "TIT2" && val) tags.title = val;
        else if (frameId === "TPE1" && val) tags.artist = val;
        else if (frameId === "TALB" && val) tags.album = val;
        else if ((frameId === "TYER" || frameId === "TDRC") && val) {
          tags.year = val.slice(0, 4);
        } else if (frameId === "TRCK" && val) {
          const n = parseInt(val.split("/")[0], 10);
          if (Number.isFinite(n)) tags.track = n;
        }
        pos += frameSize;
      }
    } else if (
      lower.endsWith(".flac") &&
      head.byteLength >= 8 &&
      head[0] === 0x66 &&
      head[1] === 0x4c &&
      head[2] === 0x61 &&
      head[3] === 0x43
    ) {
      let pos = 4;
      while (pos + 4 <= head.byteLength) {
        const blockHeader = head[pos];
        const isLast = (blockHeader & 0x80) !== 0;
        const blockType = blockHeader & 0x7f;
        const blockLen = (head[pos + 1] << 16) |
          (head[pos + 2] << 8) |
          head[pos + 3];
        pos += 4;
        if (pos + blockLen > head.byteLength) break;
        if (blockType === 4) {
          // VORBIS_COMMENT block (little-endian lengths)
          const vView = new DataView(
            head.buffer,
            head.byteOffset + pos,
            blockLen,
          );
          let cPos = 0;
          if (cPos + 4 <= blockLen) {
            const vendorLen = vView.getUint32(cPos, true);
            cPos += 4 + vendorLen;
          }
          if (cPos + 4 <= blockLen) {
            const count = vView.getUint32(cPos, true);
            cPos += 4;
            for (let i = 0; i < count && cPos + 4 <= blockLen; i++) {
              const len = vView.getUint32(cPos, true);
              cPos += 4;
              if (cPos + len > blockLen) break;
              const comment = new TextDecoder("utf-8").decode(
                head.subarray(pos + cPos, pos + cPos + len),
              );
              cPos += len;
              const eq = comment.indexOf("=");
              if (eq <= 0) continue;
              const k = comment.slice(0, eq).toUpperCase();
              const v = comment.slice(eq + 1).trim();
              if (k === "TITLE" && v) tags.title = v;
              else if (
                (k === "ARTIST" || k === "ALBUMARTIST") && v && !tags.artist
              ) {
                tags.artist = v;
              } else if (k === "ALBUM" && v) tags.album = v;
              else if (k === "DATE" && v) tags.year = v.slice(0, 4);
              else if (k === "TRACKNUMBER" && v) {
                const n = parseInt(v.split("/")[0], 10);
                if (Number.isFinite(n)) tags.track = n;
              }
            }
          }
          break;
        }
        pos += blockLen;
        if (isLast) break;
      }
    }

    return Object.keys(tags).length > 0 ? tags : undefined;
  } catch {
    return undefined;
  } finally {
    f.close();
  }
}
