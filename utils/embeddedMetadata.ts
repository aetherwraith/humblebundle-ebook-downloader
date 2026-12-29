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

const utf8Decoder = new TextDecoder("utf-8");
const latin1Decoder = new TextDecoder("latin1");
const utf16BeDecoder = new TextDecoder("utf-16be");
const utf16LeDecoder = new TextDecoder("utf-16le");
const numericCollator = new Intl.Collator(undefined, { numeric: true });

// PDFDocEncoding 0x80..0x9F character map (PDF Reference Appendix D.2)
const PDF_DOC_EXT_CHARS: Record<number, string> = {
  0x80: "\u2022",
  0x81: "\u2020",
  0x82: "\u2021",
  0x83: "\u2026",
  0x84: "\u2014",
  0x85: "\u2013",
  0x86: "\u0192",
  0x87: "\u2044",
  0x88: "\u2039",
  0x89: "\u203a",
  0x8a: "\u2212",
  0x8b: "\u2030",
  0x8c: "\u201e",
  0x8d: "\u201c",
  0x8e: "\u201d",
  0x8f: "\u2018",
  0x90: "\u2019",
  0x91: "\u201a",
  0x92: "\u2122",
  0x93: "\ufb01",
  0x94: "\ufb02",
  0x95: "\u0141",
  0x96: "\u0152",
  0x97: "\u0160",
  0x98: "\u0178",
  0x99: "\u017d",
  0x9a: "\u0131",
  0x9b: "\u0142",
  0x9c: "\u0153",
  0x9d: "\u0161",
  0x9e: "\u017e",
  0xa0: "\u20ac",
};

// Precompiled ComicInfo.xml tag extractors (avoids allocating RegExp per file x tag)
const COMIC_INFO_TAG_RES: Record<string, RegExp> = Object.fromEntries(
  [
    "Title",
    "Series",
    "Number",
    "Volume",
    "Summary",
    "Publisher",
    "Writer",
    "Penciller",
    "Year",
    "Month",
    "Day",
    "LanguageISO",
    "Genre",
  ].map((tag) => [
    tag,
    new RegExp(`<${tag}\\b(?![^>]*\\/>)[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"),
  ]),
);

/**
 * Validates a normalized ISBN-10 (9 digits + digit or trailing 'X' with mod-11 check digit)
 * or ISBN-13 (13 digits starting with 978/979 with mod-10 check digit).
 */
export function isValidIsbn(raw: string): string | undefined {
  const clean = raw.replace(/[^0-9Xx]/g, "").toUpperCase();
  if (clean.length === 13) {
    if (!/^(?:978|979)\d{10}$/.test(clean)) return undefined;
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      sum += (clean.charCodeAt(i) - 48) * (i % 2 === 0 ? 1 : 3);
    }
    const check = (10 - (sum % 10)) % 10;
    return check === clean.charCodeAt(12) - 48 ? clean : undefined;
  }
  if (clean.length === 10) {
    if (!/^\d{9}[\dX]$/.test(clean)) return undefined;
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const val = i === 9 && clean[9] === "X" ? 10 : clean.charCodeAt(i) - 48;
      sum += val * (10 - i);
    }
    return sum % 11 === 0 ? clean : undefined;
  }
  return undefined;
}

export function decodeXmlEntities(str: string): string {
  const withoutCdata = str.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
  return withoutCdata
    .replace(XML_ENTITY_RE, (full, hex, dec, named) => {
      if (hex) {
        const code = parseInt(hex, 16);
        return code >= 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : "";
      }
      if (dec) {
        const code = parseInt(dec, 10);
        return code >= 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : "";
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

export interface CbzComicInfo {
  title?: string;
  series?: string;
  number?: string;
  volume?: string;
  summary?: string;
  publisher?: string;
  writer?: string;
  penciller?: string;
  creators?: string[];
  date?: string;
  language?: string;
  genre?: string;
}

export interface AudioEmbeddedTags {
  title?: string;
  artist?: string;
  albumArtist?: string;
  album?: string;
  track?: number;
  year?: string;
}

export interface CbzArchiveSummary {
  hasComicInfo: boolean;
  comicInfoXml?: string;
  pageCount: number;
  coverEntryPath?: string;
  coverExt?: string;
}

const MAX_METADATA_CACHE_SIZE = 2000;
const epubInfoCache = new Map<
  string,
  Promise<EpubEmbeddedInfo | undefined>
>();
const pdfInfoCache = new Map<
  string,
  Promise<PdfEmbeddedInfo | undefined>
>();
const cbzInfoCache = new Map<
  string,
  Promise<CbzComicInfo | undefined>
>();
const cbzSummaryCache = new Map<
  string,
  Promise<CbzArchiveSummary | undefined>
>();
const audioTagsCache = new Map<
  string,
  Promise<AudioEmbeddedTags | undefined>
>();

function setBoundedCache<V>(map: Map<string, V>, key: string, val: V): void {
  if (map.size >= MAX_METADATA_CACHE_SIZE) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
  map.set(key, val);
}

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
  const opfXml = utf8Decoder.decode(opfBytes);

  // Match both `dc:creator` and default-namespace `<creator>` tags, collecting all co-authors
  const creators: string[] = [];
  for (
    const m of opfXml.matchAll(
      /<(?:dc:)?creator\b(?![^>]*\/>)[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/gi,
    )
  ) {
    const val = decodeXmlEntities(m[1]);
    if (val && !creators.includes(val)) creators.push(val);
  }

  const publisherMatch = opfXml.match(
    /<(?:dc:)?publisher\b(?![^>]*\/>)[^>]*>([\s\S]*?)<\/(?:dc:)?publisher>/i,
  );
  const descriptionMatch = opfXml.match(
    /<(?:dc:)?description\b(?![^>]*\/>)[^>]*>([\s\S]*?)<\/(?:dc:)?description>/i,
  );
  const dateMatch = opfXml.match(
    /<(?:dc:)?date\b(?![^>]*\/>)[^>]*>([\s\S]*?)<\/(?:dc:)?date>/i,
  );
  const languageMatch = opfXml.match(
    /<(?:dc:)?language\b(?![^>]*\/>)[^>]*>([\s\S]*?)<\/(?:dc:)?language>/i,
  );

  // Extract strictly validated ISBN-10 / ISBN-13 from `<dc:identifier>`
  let isbn: string | undefined;
  for (
    const m of opfXml.matchAll(
      /<(?:dc:)?identifier\b(?![^>]*\/>)([^>]*)>([\s\S]*?)<\/(?:dc:)?identifier>/gi,
    )
  ) {
    const attrs = m[1] ?? "";
    const text = decodeXmlEntities(m[2]).replace(/^urn:isbn:/i, "").trim();
    const isExplicitIsbn = /isbn/i.test(attrs) || /isbn/i.test(m[2]);
    const valid = isValidIsbn(text);
    if (valid && (isExplicitIsbn || valid.length === 13)) {
      isbn = valid;
      break;
    }
    if (valid && !isbn) {
      isbn = valid;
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
    const rawCoverContent = metaCoverMatch[1];
    const coverId = rawCoverContent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
    // Some EPUBs put a direct image path in `<meta name="cover" content="images/cover.jpg"/>`
    if (
      !coverHref &&
      COVER_EXTENSIONS.includes(extname(rawCoverContent).toLowerCase())
    ) {
      coverHref = rawCoverContent;
    }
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
    const containerXml = utf8Decoder.decode(containerBytes);
    const rootPathMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
    const rawOpfPath = rootPathMatch?.[1];
    if (!rawOpfPath) return undefined;
    const opfEntryPath = safeDecodeURIComponent(decodeXmlEntities(rawOpfPath))
      .replace(/^\/+/, "");
    const opfBytes = await archive.readEntry(opfEntryPath);
    if (!opfBytes) return undefined;
    return parseOpfXml(opfEntryPath, opfBytes);
  }).then((info) => {
    if (!info && epubInfoCache.get(cacheKey) === promise) {
      epubInfoCache.delete(cacheKey);
    }
    return info;
  });

  setBoundedCache(epubInfoCache, cacheKey, promise);
  return await promise;
}

/**
 * Reads a CBZ archive's Central Directory once to collect page count, first cover entry,
 * and optional `ComicInfo.xml` content, cached by `(path, size, mtime)`.
 */
export async function readCbzArchiveSummary(
  cbzPath: string,
): Promise<CbzArchiveSummary | undefined> {
  if (!cbzPath.toLowerCase().endsWith(".cbz")) return undefined;
  const cacheKey = await getStatFingerprint(cbzPath);
  const cached = cbzSummaryCache.get(cacheKey);
  if (cached) return await cached;

  const promise = withZipArchive(cbzPath, async (archive) => {
    const hasComicInfo = archive.hasEntry("ComicInfo.xml", true);
    let comicInfoXml: string | undefined;
    if (hasComicInfo) {
      const bytes = await archive.readEntry("ComicInfo.xml");
      if (bytes && bytes.byteLength > 0) {
        comicInfoXml = utf8Decoder.decode(bytes);
      }
    }
    const imageEntries = archive.listEntries()
      .filter((name) => {
        if (!name || name.endsWith("/") || name.startsWith("__MACOSX/")) {
          return false;
        }
        const base = name.slice(name.lastIndexOf("/") + 1);
        if (base.startsWith("._")) return false;
        return COVER_EXTENSIONS.includes(extname(base).toLowerCase());
      })
      .sort((a, b) => numericCollator.compare(a, b));
    return {
      hasComicInfo,
      comicInfoXml,
      pageCount: imageEntries.length,
      coverEntryPath: imageEntries[0],
      coverExt: imageEntries[0]
        ? extname(imageEntries[0]).toLowerCase()
        : undefined,
    };
  }).then((summary) => {
    if (!summary && cbzSummaryCache.get(cacheKey) === promise) {
      cbzSummaryCache.delete(cacheKey);
    }
    return summary;
  });

  setBoundedCache(cbzSummaryCache, cacheKey, promise);
  return await promise;
}

/**
 * Extracts embedded `ComicInfo.xml` metadata from a `.cbz` archive, cached by `(path, size, mtime)`.
 */
export async function readCbzComicInfo(
  cbzPath: string,
): Promise<CbzComicInfo | undefined> {
  if (!cbzPath.toLowerCase().endsWith(".cbz")) return undefined;
  const cacheKey = await getStatFingerprint(cbzPath);
  const cached = cbzInfoCache.get(cacheKey);
  if (cached) return await cached;

  const promise = (async (): Promise<CbzComicInfo | undefined> => {
    const summary = await readCbzArchiveSummary(cbzPath);
    const xml = summary?.comicInfoXml;
    if (!xml) return undefined;
    const getTag = (tag: string): string | undefined => {
      const re = COMIC_INFO_TAG_RES[tag];
      const m = re ? xml.match(re) : null;
      const val = m?.[1] ? decodeXmlEntities(m[1]) : "";
      return val || undefined;
    };
    const writer = getTag("Writer");
    const penciller = getTag("Penciller");
    const creators: string[] = [];
    for (const raw of [writer, penciller]) {
      if (!raw) continue;
      for (const part of raw.split(/[,;]/)) {
        const clean = part.trim();
        if (clean && !creators.includes(clean)) creators.push(clean);
      }
    }
    const year = getTag("Year");
    const month = getTag("Month");
    const day = getTag("Day");
    let date: string | undefined;
    if (year && /^\d{4}$/.test(year)) {
      if (month && day) {
        date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
      } else if (month) {
        date = `${year}-${month.padStart(2, "0")}`;
      } else {
        date = year;
      }
    }
    const info: CbzComicInfo = {
      title: getTag("Title"),
      series: getTag("Series"),
      number: getTag("Number"),
      volume: getTag("Volume"),
      summary: getTag("Summary"),
      publisher: getTag("Publisher"),
      writer,
      penciller,
      creators: creators.length > 0 ? creators : undefined,
      date,
      language: getTag("LanguageISO"),
      genre: getTag("Genre"),
    };
    return Object.values(info).some((v) => v !== undefined) ? info : undefined;
  })().then((info) => {
    if (!info && cbzInfoCache.get(cacheKey) === promise) {
      cbzInfoCache.delete(cacheKey);
    }
    return info;
  });

  setBoundedCache(cbzInfoCache, cacheKey, promise);
  return await promise;
}

/**
 * Extracts embedded cover image bytes + extension from an `.epub` or `.cbz` in a
 * single `withZipArchive` open, populating `epubInfoCache` so a follow-up `writeOpfSidecar`
 * never needs to re-open the `.epub`.
 */
export async function extractEmbeddedCoverFromArchive(
  filePath: string,
): Promise<{ bytes: Uint8Array; ext: string } | undefined> {
  const lower = filePath.toLowerCase();
  if (!lower.endsWith(".epub") && !lower.endsWith(".cbz")) {
    return undefined;
  }

  const statKey = lower.endsWith(".epub")
    ? await getStatFingerprint(filePath)
    : undefined;

  return await withZipArchive(filePath, async (archive) => {
    let coverEntryPath: string | undefined;
    let coverExt: string | undefined;

    if (lower.endsWith(".epub")) {
      const containerBytes = await archive.readEntry("META-INF/container.xml");
      if (!containerBytes) return undefined;
      const containerXml = utf8Decoder.decode(containerBytes);
      const rootPathMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
      if (!rootPathMatch?.[1]) return undefined;
      const opfEntryPath = safeDecodeURIComponent(
        decodeXmlEntities(rootPathMatch[1]),
      ).replace(/^\/+/, "");
      const opfBytes = await archive.readEntry(opfEntryPath);
      if (!opfBytes) return undefined;
      const info = parseOpfXml(opfEntryPath, opfBytes);
      if (statKey && !epubInfoCache.has(statKey)) {
        setBoundedCache(epubInfoCache, statKey, Promise.resolve(info));
      }
      coverEntryPath = info.coverEntryPath;
      coverExt = info.coverExt;
    } else {
      const entries = archive.listEntries()
        .filter((l) => {
          if (!l || l.endsWith("/") || l.startsWith("__MACOSX/")) return false;
          const base = l.slice(l.lastIndexOf("/") + 1);
          if (base.startsWith("._")) return false;
          return COVER_EXTENSIONS.includes(extname(base).toLowerCase());
        })
        .sort((a, b) => numericCollator.compare(a, b));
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
    return utf8Decoder.decode(bytes.subarray(3)).replace(
      /\0/g,
      "",
    ).trim();
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return utf16BeDecoder
        .decode(bytes.subarray(2))
        .replace(/\0/g, "")
        .trim();
    } catch {
      // fall through
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      return utf16LeDecoder
        .decode(bytes.subarray(2))
        .replace(/\0/g, "")
        .trim();
    } catch {
      // fall through
    }
  }
  // PDFDocEncoding: map 0x80-0x9F & 0xA0 special bytes when present
  let hasPdfDocExt = false;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if ((b >= 0x80 && b <= 0x9f) || b === 0xa0) {
      hasPdfDocExt = true;
      break;
    }
  }
  if (!hasPdfDocExt) {
    return latin1Decoder.decode(bytes).replace(/\0/g, "").trim();
  }
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0) continue;
    out += PDF_DOC_EXT_CHARS[b] ?? String.fromCharCode(b);
  }
  return out.trim();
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
 * Extracts a PDF literal or hex string value after a dictionary key (e.g. `/Author`),
 * taking the LAST valid match in the chunk so incremental PDF updates override earlier values,
 * skipping indirect references (`/Author 42 0 R`) or empty strings, and handling
 * balanced nested parentheses such as `/Author (Jane Doe (Ed.))`.
 */
function extractPdfBalancedLiteral(
  text: string,
  keyPattern: RegExp,
): string | undefined {
  const globalRe = new RegExp(
    keyPattern.source,
    keyPattern.flags.includes("g") ? keyPattern.flags : `${keyPattern.flags}g`,
  );
  let lastDecoded: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = globalRe.exec(text)) !== null) {
    let pos = match.index + match[0].length;
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (text[pos] === "(") {
      pos++;
      let depth = 1;
      let raw = "";
      const limit = Math.min(text.length, pos + 2048);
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
        const decoded = unescapePdfString(raw);
        if (decoded) lastDecoded = decoded;
      }
    } else if (text[pos] === "<" && text[pos + 1] !== "<") {
      const closeIdx = text.indexOf(">", pos + 1);
      if (closeIdx > pos + 1 && closeIdx - pos < 2048) {
        const hex = text.slice(pos + 1, closeIdx);
        if (/^[0-9a-fA-F\s]+$/.test(hex)) {
          const decoded = decodePdfHexString(hex);
          if (decoded) lastDecoded = decoded;
        }
      }
    }
  }
  return lastDecoded;
}

/**
 * Extracts author(s), creation date, and XMP description from a PDF's trailer/header Info dictionary & XMP packet.
 * Scans trailer first so incremental PDF updates take precedence over stale header values, and caches by `(path, size, mtime)`.
 */
export async function readPdfEmbeddedInfo(
  pdfPath: string,
): Promise<PdfEmbeddedInfo | undefined> {
  if (!pdfPath.toLowerCase().endsWith(".pdf")) return undefined;
  const cacheKey = await getStatFingerprint(pdfPath);
  const cached = pdfInfoCache.get(cacheKey);
  if (cached) return await cached;

  const promise = (async (): Promise<PdfEmbeddedInfo | undefined> => {
    try {
      const f = await Deno.open(pdfPath, { read: true });
      try {
        const st = await f.stat();
        const chunkSize = Math.min(st.size, 65536);
        const rawChunks: Uint8Array[] = [];
        if (st.size > 65536) {
          rawChunks.push(
            await readFileRange(f, Math.max(0, st.size - 65536), 65536),
          );
        }
        rawChunks.push(await readFileRange(f, 0, chunkSize));

        let author: string | undefined;
        let date: string | undefined;
        let description: string | undefined;

        for (const rawBuf of rawChunks) {
          const text = latin1Decoder.decode(rawBuf);
          // Decode any embedded XMP XML packet as UTF-8 (even if closing tag overflows chunk)
          const xmpStart = text.indexOf("<x:xmpmeta");
          const xmpEnd = xmpStart !== -1
            ? text.indexOf("</x:xmpmeta>", xmpStart)
            : -1;
          const xmpText = xmpStart !== -1
            ? utf8Decoder.decode(
              xmpEnd !== -1
                ? rawBuf.subarray(xmpStart, xmpEnd + "</x:xmpmeta>".length)
                : rawBuf.subarray(xmpStart),
            )
            : text;

          if (!author) {
            author = extractPdfBalancedLiteral(text, /\/Author\b/);
          }
          if (!author) {
            const xmpBlock = xmpText.match(
              /<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i,
            );
            if (xmpBlock?.[1]) {
              const items: string[] = [];
              for (
                const li of xmpBlock[1].matchAll(
                  /<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/gi,
                )
              ) {
                const v = decodeXmlEntities(li[1]);
                if (v && !items.includes(v)) items.push(v);
              }
              if (items.length > 0) author = items.join(", ");
            }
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
            const xmpDesc = xmpText.match(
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
  })().then((info) => {
    if (!info && pdfInfoCache.get(cacheKey) === promise) {
      pdfInfoCache.delete(cacheKey);
    }
    return info;
  });

  setBoundedCache(pdfInfoCache, cacheKey, promise);
  return await promise;
}

function undoId3Unsync(bytes: Uint8Array): Uint8Array {
  let hasUnsync = false;
  for (let i = 0; i + 1 < bytes.byteLength; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0x00) {
      hasUnsync = true;
      break;
    }
  }
  if (!hasUnsync) return bytes;
  const out = new Uint8Array(bytes.byteLength);
  let w = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    out[w++] = bytes[i];
    if (
      bytes[i] === 0xff && i + 1 < bytes.byteLength && bytes[i + 1] === 0x00
    ) {
      i++;
    }
  }
  return out.subarray(0, w);
}

function decodeId3Text(frameData: Uint8Array): string {
  if (frameData.byteLength < 2) return "";
  const encoding = frameData[0];
  const payload = frameData.subarray(1);
  let text: string;
  if (encoding === 0) {
    text = latin1Decoder.decode(payload);
  } else if (encoding === 1) {
    if (
      payload.byteLength >= 2 &&
      payload[0] === 0xff &&
      payload[1] === 0xfe
    ) {
      text = utf16LeDecoder.decode(payload.subarray(2));
    } else if (
      payload.byteLength >= 2 &&
      payload[0] === 0xfe &&
      payload[1] === 0xff
    ) {
      text = utf16BeDecoder.decode(payload.subarray(2));
    } else {
      text = utf16LeDecoder.decode(payload);
    }
  } else if (encoding === 2) {
    text = utf16BeDecoder.decode(payload);
  } else {
    text = utf8Decoder.decode(payload);
  }
  return text.replace(/\0+$/g, "").replace(/\0+/g, ", ").trim();
}

const WANTED_ID3_FRAMES = new Set([
  "TIT2",
  "TPE1",
  "TPE2",
  "TALB",
  "TYER",
  "TDRC",
  "TRCK",
]);

/**
 * Pure-Deno audio tag parser supporting MP3 (ID3v2.3/v2.4) and FLAC (Vorbis Comments).
 * Seeks directly past large embedded `APIC`/`PICTURE` blocks (> 64 KiB) instead of truncating,
 * handles ID3v2 extended headers & Data Length Indicators, and caches by `(path, size, mtime)`.
 */
export async function readAudioEmbeddedTags(
  audioPath: string,
): Promise<AudioEmbeddedTags | undefined> {
  const lower = audioPath.toLowerCase();
  if (!lower.endsWith(".mp3") && !lower.endsWith(".flac")) return undefined;

  const cacheKey = await getStatFingerprint(audioPath);
  const cached = audioTagsCache.get(cacheKey);
  if (cached) return await cached;

  const promise = (async (): Promise<AudioEmbeddedTags | undefined> => {
    let f: Deno.FsFile;
    try {
      f = await Deno.open(resolve(audioPath), { read: true });
    } catch {
      return undefined;
    }
    try {
      const st = await f.stat();
      const tags: AudioEmbeddedTags = {};

      if (lower.endsWith(".mp3") && st.size >= 10) {
        const hdr = await readFileRange(f, 0, 10);
        if (
          hdr.byteLength >= 10 &&
          hdr[0] === 0x49 &&
          hdr[1] === 0x44 &&
          hdr[2] === 0x33
        ) {
          const majorVer = hdr[3];
          const flags = hdr[5];
          const tagUnsync = (flags & 0x80) !== 0;
          const hasExtendedHeader = (flags & 0x40) !== 0;
          const tagSize = ((hdr[6] & 0x7f) << 21) |
            ((hdr[7] & 0x7f) << 14) |
            ((hdr[8] & 0x7f) << 7) |
            (hdr[9] & 0x7f);
          const tagEnd = Math.min(st.size, 10 + tagSize);

          if (majorVer === 3 || majorVer === 4) {
            // Single-read fast path when entire ID3v2 header fits in <= 64 KiB
            const inlineBuf = tagEnd <= 65536
              ? await readFileRange(f, 0, tagEnd)
              : undefined;
            const readSlice = async (
              offset: number,
              len: number,
            ): Promise<Uint8Array> =>
              inlineBuf
                ? inlineBuf.subarray(
                  offset,
                  Math.min(inlineBuf.byteLength, offset + len),
                )
                : await readFileRange(f, offset, len);

            let pos = 10;
            if (hasExtendedHeader && pos + 4 <= tagEnd) {
              const extHdr = await readSlice(pos, 4);
              const extView = new DataView(
                extHdr.buffer,
                extHdr.byteOffset,
                extHdr.byteLength,
              );
              const extSize = majorVer === 4
                ? ((extHdr[0] & 0x7f) << 21) |
                  ((extHdr[1] & 0x7f) << 14) |
                  ((extHdr[2] & 0x7f) << 7) |
                  (extHdr[3] & 0x7f)
                : extView.getUint32(0, false) + 4;
              if (extSize > 0 && pos + extSize <= tagEnd) {
                pos += extSize;
              }
            }

            let framesVisited = 0;
            while (pos + 10 <= tagEnd && framesVisited < 256) {
              framesVisited++;
              const fh = await readSlice(pos, 10);
              if (fh.byteLength < 10 || fh[0] === 0) break;
              const frameId = latin1Decoder.decode(
                fh.subarray(0, 4),
              );
              const fhView = new DataView(fh.buffer, fh.byteOffset, 10);
              const frameSize = majorVer === 4
                ? ((fh[4] & 0x7f) << 21) |
                  ((fh[5] & 0x7f) << 14) |
                  ((fh[6] & 0x7f) << 7) |
                  (fh[7] & 0x7f)
                : fhView.getUint32(4, false);
              const frameFlagsLo = fh[9];
              pos += 10;
              if (frameSize <= 0 || pos + frameSize > tagEnd) break;

              if (WANTED_ID3_FRAMES.has(frameId) && frameSize <= 65536) {
                const isCompressed = majorVer === 4
                  ? (frameFlagsLo & 0x08) !== 0
                  : (frameFlagsLo & 0x80) !== 0;
                const isEncrypted = majorVer === 4
                  ? (frameFlagsLo & 0x04) !== 0
                  : (frameFlagsLo & 0x40) !== 0;
                if (!isCompressed && !isEncrypted) {
                  let payloadOffset = pos;
                  let payloadLen = frameSize;
                  const hasGroupId = majorVer === 4
                    ? (frameFlagsLo & 0x40) !== 0
                    : (frameFlagsLo & 0x20) !== 0;
                  if (hasGroupId && payloadLen > 1) {
                    payloadOffset += 1;
                    payloadLen -= 1;
                  }
                  if (
                    majorVer === 4 && (frameFlagsLo & 0x01) !== 0 &&
                    payloadLen > 4
                  ) {
                    payloadOffset += 4;
                    payloadLen -= 4;
                  }
                  let frameBytes = await readSlice(
                    payloadOffset,
                    payloadLen,
                  );
                  if (
                    tagUnsync ||
                    (majorVer === 4 && (frameFlagsLo & 0x02) !== 0)
                  ) {
                    frameBytes = undoId3Unsync(frameBytes);
                  }
                  const val = decodeId3Text(frameBytes);
                  if (frameId === "TIT2" && val) tags.title = val;
                  else if (frameId === "TPE1" && val) tags.artist = val;
                  else if (frameId === "TPE2" && val) tags.albumArtist = val;
                  else if (frameId === "TALB" && val) tags.album = val;
                  else if ((frameId === "TYER" || frameId === "TDRC") && val) {
                    tags.year = val.slice(0, 4);
                  } else if (frameId === "TRCK" && val) {
                    const n = parseInt(val.split("/")[0], 10);
                    if (Number.isFinite(n)) tags.track = n;
                  }
                }
              }
              pos += frameSize;
            }
          }
        }
      } else if (lower.endsWith(".flac") && st.size >= 8) {
        const magic = await readFileRange(f, 0, 4);
        if (
          magic.byteLength === 4 &&
          magic[0] === 0x66 &&
          magic[1] === 0x4c &&
          magic[2] === 0x61 &&
          magic[3] === 0x43
        ) {
          let pos = 4;
          let blocksVisited = 0;
          while (pos + 4 <= st.size && blocksVisited < 64) {
            blocksVisited++;
            const bh = await readFileRange(f, pos, 4);
            if (bh.byteLength < 4) break;
            const isLast = (bh[0] & 0x80) !== 0;
            const blockType = bh[0] & 0x7f;
            const blockLen = (bh[1] << 16) | (bh[2] << 8) | bh[3];
            pos += 4;
            if (pos + blockLen > st.size) break;

            if (blockType === 4 && blockLen <= 1024 * 1024) {
              const vcBytes = await readFileRange(f, pos, blockLen);
              const vView = new DataView(
                vcBytes.buffer,
                vcBytes.byteOffset,
                vcBytes.byteLength,
              );
              let cPos = 0;
              if (cPos + 4 <= vcBytes.byteLength) {
                const vendorLen = vView.getUint32(cPos, true);
                cPos += 4 + vendorLen;
              }
              if (cPos + 4 <= vcBytes.byteLength) {
                const count = vView.getUint32(cPos, true);
                cPos += 4;
                for (
                  let i = 0;
                  i < count && cPos + 4 <= vcBytes.byteLength;
                  i++
                ) {
                  const len = vView.getUint32(cPos, true);
                  cPos += 4;
                  if (cPos + len > vcBytes.byteLength) break;
                  const comment = utf8Decoder.decode(
                    vcBytes.subarray(cPos, cPos + len),
                  );
                  cPos += len;
                  const eq = comment.indexOf("=");
                  if (eq <= 0) continue;
                  const k = comment.slice(0, eq).toUpperCase();
                  const v = comment.slice(eq + 1).trim();
                  if (k === "TITLE" && v) tags.title = v;
                  else if (k === "ARTIST" && v) tags.artist = v;
                  else if (k === "ALBUMARTIST" && v) tags.albumArtist = v;
                  else if (k === "ALBUM" && v) tags.album = v;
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
      }

      if (!tags.artist && tags.albumArtist) {
        tags.artist = tags.albumArtist;
      }
      return Object.keys(tags).length > 0 ? tags : undefined;
    } catch {
      return undefined;
    } finally {
      f.close();
    }
  })().then((info) => {
    if (!info && audioTagsCache.get(cacheKey) === promise) {
      audioTagsCache.delete(cacheKey);
    }
    return info;
  });

  setBoundedCache(audioTagsCache, cacheKey, promise);
  return await promise;
}
