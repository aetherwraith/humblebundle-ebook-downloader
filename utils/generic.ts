import { resolve } from "@std/path";
import { BundleRule, DownloadInfo, Options } from "../types/general.ts";

export const COMPOUND_EXTENSIONS = [
  ".hd.pdf",
  ".hq.pdf",
  ".tar.gz",
  ".tar.bz2",
  ".tar.xz",
];

/**
 * Strips the file extension (including compound extensions like `.hd.pdf` or `.tar.gz`,
 * and `.torrent` suffixes) from a file path or filename.
 */
const EXT_STRIP_RE = /\.[^./\\]+$/;

export function stripFileExtension(filePath: string): string {
  const lower = filePath.toLowerCase();
  const isTorrent = lower.endsWith(".torrent");
  const working = isTorrent ? filePath.slice(0, -".torrent".length) : filePath;
  const workingLower = isTorrent ? lower.slice(0, -".torrent".length) : lower;
  for (const compound of COMPOUND_EXTENSIONS) {
    if (workingLower.endsWith(compound)) {
      return working.slice(0, -compound.length);
    }
  }
  return working.replace(EXT_STRIP_RE, "");
}

/**
 * Replaces a file's extension (aware of compound extensions like `.hd.pdf` or `.tar.gz`)
 * with `newExt` (e.g. `".opf"` or `".jpg"`).
 */
const utf8ByteEncoder = new TextEncoder();

/**
 * Truncates a filename (preserving its extension) so its UTF-8 encoding fits within
 * `maxBytes` (default 255 bytes — the ext4/exFAT/NTFS single-component limit).
 */
export function truncateUtf8Filename(fileName: string, maxBytes = 255): string {
  if (utf8ByteEncoder.encode(fileName).byteLength <= maxBytes) return fileName;
  const stem = stripFileExtension(fileName);
  const ext = fileName.slice(stem.length);
  const extBytes = utf8ByteEncoder.encode(ext).byteLength;
  const budget = Math.max(1, maxBytes - extBytes);
  let out = "";
  let used = 0;
  for (const ch of stem) {
    const chBytes = utf8ByteEncoder.encode(ch).byteLength;
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return `${out.replace(/[. ]+$/, "") || "file"}${ext}`;
}

export function replaceFileExtension(filePath: string, newExt: string): string {
  const prefixExt = newExt.startsWith(".") ? newExt : `.${newExt}`;
  return `${stripFileExtension(filePath)}${prefixExt}`;
}

/**
 * Normalizes a bundle identifier, UUID, legacy gamekey, or Humble Bundle URL
 * (e.g. `https://www.humblebundle.com/home/library/<uuid>` or `https://www.humblebundle.com/downloads?key=XYZ`)
 * into a clean key string.
 */
export function normalizeBundleKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (
    trimmed.includes("://") || trimmed.includes("key=") ||
    trimmed.includes("/home/library/")
  ) {
    try {
      const parsed = new URL(
        trimmed.includes("://")
          ? trimmed
          : trimmed.startsWith("/")
          ? `https://www.humblebundle.com${trimmed}`
          : /^([a-z0-9-]+\.)*humblebundle\.com\//i.test(trimmed)
          ? `https://${trimmed}`
          : `https://www.humblebundle.com/?${trimmed}`,
      );
      const keyParam = parsed.searchParams.get("key");
      if (keyParam) return keyParam.trim();
      const libMatch = parsed.pathname.match(
        /\/home\/library\/((?:group\/)?[^/?#]+)/i,
      );
      if (libMatch?.[1]) return libMatch[1].trim();
    } catch {
      const m = trimmed.match(/[?&]key=([^&#\s]+)/i);
      if (m?.[1]) return m[1].trim();
    }
  }
  return trimmed;
}

/**
 * Parses a cookie input (Netscape `cookies.txt` content, raw `Cookie:` header string,
 * `name=value` cookie pairs, or a legacy bare `_simpleauth_sess` token) into a valid `Cookie` header string.
 */
const MIGRATED_UUID_KEY_RE =
  /^(?:group\/)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Returns true if a bundle gamekey belongs to Humble Bundle's migrated Next.js
 * platform (UUID or `group/<uuid>` for Humble Choice groups).
 */
export function isMigratedPlatformKey(gamekey?: string): boolean {
  return Boolean(gamekey && MIGRATED_UUID_KEY_RE.test(gamekey));
}

export interface CookieExpiryInfo {
  earliestExpiresAt?: Date;
  earliestAuthExpiresAt?: Date;
  hasExpiredAuthCookie: boolean;
}

interface NetscapeCookieRecord {
  domain: string;
  expires: number;
  name: string;
  value: string;
}

export const MAX_VALID_EPOCH_SECONDS = 8_640_000_000_000;

export function isHumbleDomain(host: string): boolean {
  const raw = host.trim().toLowerCase();
  const normalized = raw.replace(/^\.+/, "");
  return normalized === "humblebundle.com" ||
    normalized === "www.humblebundle.com";
}

export function isAuthCookieName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("ory_session_") || lower === "_simpleauth_sess";
}

export interface CookieRecordInput {
  host: string;
  name: string;
  value: string;
  expiresSec?: number;
}

/**
 * Shared cookie header builder & expiry aggregator used by both Netscape `cookies.txt`
 * parsing and local browser SQLite imports. Deduplicates cookie names by domain specificity
 * and expiry, and detects whether an active auth cookie (`ory_session_*` / `_simpleauth_sess`)
 * is present.
 */
export function aggregateHumbleCookies(
  records: CookieRecordInput[],
  nowSec = Math.floor(Date.now() / 1000),
): {
  cookieHeader: string;
  expiry: CookieExpiryInfo;
  cookieCount: number;
  hasActiveAuthCookie: boolean;
} {
  let earliestSec: number | undefined;
  let earliestAuthSec: number | undefined;
  let hasExpiredAuthCookie = false;
  let hasActiveAuthCookie = false;

  const chosen = new Map<
    string,
    { value: string; specificity: number; expiresSec: number; isAuth: boolean }
  >();

  for (const row of records) {
    if (!isHumbleDomain(row.host) || !row.name) continue;
    const isAuth = isAuthCookieName(row.name);
    const exp = row.expiresSec;
    if (
      exp !== undefined &&
      Number.isFinite(exp) &&
      exp !== 0 &&
      exp <= MAX_VALID_EPOCH_SECONDS
    ) {
      if (exp < nowSec) {
        if (isAuth) hasExpiredAuthCookie = true;
        continue;
      }
    }

    if (isAuth) hasActiveAuthCookie = true;
    const cleanHost = row.host.trim().toLowerCase().replace(/^\.+/, "");
    const specificity = cleanHost === "www.humblebundle.com"
      ? 3
      : cleanHost === "humblebundle.com"
      ? 2
      : 1;
    // Session cookies (exp === undefined or exp === 0) get MAX_SAFE_INTEGER uniformly across browsers
    const effectiveExp = exp && exp > 0 ? exp : Number.MAX_SAFE_INTEGER;
    const prev = chosen.get(row.name);
    if (
      !prev ||
      specificity > prev.specificity ||
      (specificity === prev.specificity && effectiveExp > prev.expiresSec)
    ) {
      chosen.set(row.name, {
        value: row.value,
        specificity,
        expiresSec: effectiveExp,
        isAuth,
      });
    }
  }

  // Compute earliest expiry ONLY across the winning deduplicated cookies
  for (const info of chosen.values()) {
    if (
      info.expiresSec > 0 &&
      info.expiresSec < Number.MAX_SAFE_INTEGER &&
      info.expiresSec <= MAX_VALID_EPOCH_SECONDS
    ) {
      if (earliestSec === undefined || info.expiresSec < earliestSec) {
        earliestSec = info.expiresSec;
      }
      if (
        info.isAuth &&
        (earliestAuthSec === undefined || info.expiresSec < earliestAuthSec)
      ) {
        earliestAuthSec = info.expiresSec;
      }
    }
  }

  const pairs = [...chosen.entries()].map(([name, info]) =>
    `${name}=${info.value}`
  );
  return {
    cookieHeader: pairs.join("; "),
    expiry: {
      earliestExpiresAt: earliestSec !== undefined
        ? new Date(earliestSec * 1000)
        : undefined,
      earliestAuthExpiresAt: earliestAuthSec !== undefined
        ? new Date(earliestAuthSec * 1000)
        : undefined,
      hasExpiredAuthCookie,
    },
    cookieCount: pairs.length,
    hasActiveAuthCookie,
  };
}

function parseNetscapeCookieLines(
  trimmed: string,
): { records: NetscapeCookieRecord[]; fallbackPairs: string[] } {
  const records: NetscapeCookieRecord[] = [];
  const fallbackPairs: string[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || (l.startsWith("#") && !l.startsWith("#HttpOnly_"))) continue;
    const clean = l.replace(/^#HttpOnly_/, "");
    const parts = clean.split("\t");
    if (parts.length >= 7) {
      const domain = parts[0].toLowerCase();
      const name = parts[5].trim();
      if (isHumbleDomain(domain) && name) {
        const expires = Number(parts[4]);
        records.push({
          domain,
          expires,
          name,
          value: parts[6].trim(),
        });
      }
    } else if (l.includes("_simpleauth_sess")) {
      const wsParts = l.split(/[ \t]+/);
      const val = wsParts[wsParts.length - 1]?.trim();
      if (val) {
        fallbackPairs.push(`_simpleauth_sess="${val.replace(/^"|"$/g, "")}"`);
      }
    }
  }
  return { records, fallbackPairs };
}

/**
 * Inspects Netscape `cookies.txt` content for Humble Bundle auth cookie expiry timestamps.
 */
export function parseCookieExpiry(input: string): CookieExpiryInfo {
  const trimmed = input.trim();
  if (!trimmed || (!trimmed.includes("\t") && !trimmed.startsWith("#"))) {
    return { hasExpiredAuthCookie: false };
  }
  const { records } = parseNetscapeCookieLines(trimmed);
  return aggregateHumbleCookies(
    records.map((r) => ({
      host: r.domain,
      name: r.name,
      value: r.value,
      expiresSec: r.expires,
    })),
  ).expiry;
}

export function parseCookieInput(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";

  // 1. Netscape cookies.txt format (tab-separated or starting with `#`)
  if (trimmed.includes("\t") || trimmed.startsWith("#")) {
    const { records, fallbackPairs } = parseNetscapeCookieLines(trimmed);
    const { cookieHeader } = aggregateHumbleCookies(
      records.map((r) => ({
        host: r.domain,
        name: r.name,
        value: r.value,
        expiresSec: r.expires,
      })),
    );
    const combined = [cookieHeader, ...fallbackPairs].filter(Boolean);
    return combined.join("; ");
  }

  // 2. Raw Cookie header or semicolon/newline-separated `key=value` pairs
  const singleLine = trimmed
    .replace(/\r?\n/g, "; ")
    .replace(/^cookie:\s*/i, "")
    .trim();
  if (
    singleLine.includes(";") ||
    /^(ory_session_|_simpleauth_sess|csrf_)/i.test(singleLine)
  ) {
    return singleLine;
  }
  // Check if `key=value` where key is a valid cookie identifier (not base64 padding `=`, `==`, or `=|...`)
  const eqIdx = singleLine.indexOf("=");
  if (
    eqIdx > 0 &&
    eqIdx < singleLine.length - 1 &&
    singleLine[eqIdx + 1] !== "=" &&
    singleLine[eqIdx + 1] !== "|" &&
    /^[a-zA-Z_][a-zA-Z0-9_$-]*$/.test(singleLine.slice(0, eqIdx))
  ) {
    return singleLine;
  }

  // 3. Legacy bare `_simpleauth_sess` value
  return `_simpleauth_sess="${singleLine.replace(/^"|"$/g, "")}";`;
}

/**
 * Parses an array of `--bundle-key` values (supporting comma-separated strings and URLs)
 * into a lowercase Set of gamekeys, or undefined if none are provided.
 */
export function parseBundleKeys(keys?: string[]): Set<string> | undefined {
  if (!keys || keys.length === 0) return undefined;
  const set = new Set<string>();
  for (const entry of keys) {
    for (const part of entry.split(",")) {
      const norm = normalizeBundleKey(part).toLowerCase();
      if (norm) {
        set.add(norm);
        if (norm.startsWith("group/")) {
          set.add(norm.slice(6));
        } else if (isMigratedPlatformKey(norm)) {
          set.add(`group/${norm}`);
        }
      }
    }
  }
  return set.size > 0 ? set : undefined;
}

const ILLEGAL_RE = /[/?<>\\:*|"]/g;
// deno-lint-ignore no-control-regex
const CONTROL_RE = /[\x00-\x1f\x80-\x9f]/g;
const RESERVED_RE = /^\.+$/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const WINDOWS_TRAILING_RE = /[. ]+$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Truncates a string so its UTF-8 byte length does not exceed `byteLength`.
 */
function truncateUtf8Bytes(str: string, byteLength: number): string {
  // Fast path: each UTF-16 code unit encodes to at most 3 UTF-8 bytes (or 4 for surrogate pairs).
  // If str.length * 4 <= byteLength, UTF-8 byte length is guaranteed <= byteLength.
  if (str.length * 4 <= byteLength) return str;
  const bytes = textEncoder.encode(str);
  if (bytes.byteLength <= byteLength) return str;
  // Walk backwards from byteLength to avoid splitting a multi-byte UTF-8 sequence
  let end = byteLength;
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) {
    end--;
  }
  return textDecoder.decode(bytes.subarray(0, end));
}

/**
 * Sanitizes a string to be safe for use as a file or directory name across
 * Windows, macOS, and Linux, stripping illegal/control characters and truncating to 255 UTF-8 bytes.
 *
 * @param input Raw filename string
 * @param replacement Replacement string for illegal characters (default "")
 * @returns Safe filename string
 */
export function sanitizeFilename(input: string, replacement = ""): string {
  const sanitized = input
    .replace(ILLEGAL_RE, replacement)
    .replace(CONTROL_RE, replacement)
    .replace(WINDOWS_TRAILING_RE, replacement)
    .replace(RESERVED_RE, replacement)
    .replace(WINDOWS_RESERVED_RE, replacement);
  const truncated = truncateUtf8Bytes(sanitized, 255);
  return truncated.length < sanitized.length
    ? truncated.replace(WINDOWS_TRAILING_RE, replacement)
    : truncated;
}

export const COMIC_BOOK_FORMATS = ["cbz", "cbr", "cb7", "cbt", "cba"];

/**
 * Expands format preference tokens such as `"cb?"` into ordered concrete comic archive
 * formats (`cbz` -> `cbr` -> `cb7` -> `cbt` -> `cba`), preserving user priority order
 * and deduplicating tokens.
 */
export function expandFormatPreferences(formats: string[]): string[] {
  const expanded: string[] = [];
  const seen = new Set<string>();
  const add = (fmt: string) => {
    const norm = fmt.trim().toLowerCase();
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      expanded.push(norm);
    }
  };
  for (const raw of formats) {
    const lower = raw.trim().toLowerCase();
    if (lower === "cb?") {
      for (const cb of COMIC_BOOK_FORMATS) add(cb);
    } else {
      add(normalizeFormat(lower));
    }
  }
  return expanded;
}

/**
 * Normalizes format names found in Humble Bundle struct names to canonical internal formats.
 * e.g., 'PDF (HD)' or 'PDF (HQ)' -> 'pdf_hd', 'Download' -> 'pdf', '.cbz' -> 'cbz', '.cbr' -> 'cbr'.
 *
 * @param format Raw format string
 * @returns Canonical format string
 */
const FORMAT_PARENS_RE =
  /^\.?(cbz|cbr|cb7|cbt|cba|epub|pdf|mobi|azw3)\s*\(([^)]+)\)$/;

export function normalizeFormat(format: string): string {
  const lower = format.trim().toLowerCase();
  switch (lower) {
    case ".cbz":
    case ".cbr":
    case ".cb7":
    case ".cbt":
    case ".cba":
    case ".epub":
    case ".pdf":
    case ".mobi":
    case ".azw3":
      return lower.slice(1);
    case "pdf (hq)":
    case "pdf (hd)":
      return "pdf_hd";
    case "download":
      return "pdf";
    default: {
      const m = FORMAT_PARENS_RE.exec(lower);
      if (m) {
        const base = m[1];
        const qual = m[2].trim();
        if (base === "pdf" && (qual === "hd" || qual === "hq")) {
          return "pdf_hd";
        }
        return base;
      }
      return lower;
    }
  }
}

/**
 * Returns the file extension corresponding to a canonical format.
 *
 * @param format Canonical format name
 * @returns Extension with leading period (e.g. '.epub', '.hd.pdf')
 */
export function getExtension(format: string): string {
  switch (format.toLowerCase()) {
    case "pdf_hd":
      return ".hd.pdf";
    default:
      return `.${format}`;
  }
}

/**
 * Detects a canonical audio codec/format (`flac`, `alac`, `wav`, `aiff`, `m4b`, `m4a`,
 * `aac`, `opus`, `ogg`, `mp3`, `rex`) from a Humble struct name and/or download URL filename.
 * Returns `undefined` when the struct is an untagged archive (e.g. generic `ZIP:ost.zip`).
 */
const AUDIO_FORMAT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bflac\d*\b|[_.-]flac\d*(?:[_.-]|\b|$)|\.flac$/i, "flac"],
  [/\balac\d*\b|[_.-]alac\d*(?:[_.-]|\b|$)|\.alac$/i, "alac"],
  [
    /\bwav(?:24bit)?\b|[_.-]wav(?:24bit)?(?:[_.-]|\b|$)|\.wav$/i,
    "wav",
  ],
  [/\baiff?\b|[_.-]aiff?(?:[_.-]|\b|$)|\.aiff?$/i, "aiff"],
  [/\bm4b\b|[_.-]m4b(?:[_.-]|\b|$)|\.m4b$/i, "m4b"],
  [/\bm4a\b|[_.-]m4a(?:[_.-]|\b|$)|\.m4a$/i, "m4a"],
  [/\baac\d*\b|[_.-]aac\d*(?:[_.-]|\b|$)|\.aac$/i, "aac"],
  [
    /\bmp3\d*\b|[_.-]mp3\d*(?:[_.-]|\b|$)|\b320cbr\b|[_.-]320cbr(?:[_.-]|\b|$)|\.mp3$/i,
    "mp3",
  ],
  [/\bopus\b|[_.-]opus(?:[_.-]|\b|$)|\.opus$/i, "opus"],
  [/\bogg\b|[_.-]ogg(?:[_.-]|\b|$)|\.ogg$/i, "ogg"],
  [/[_-](?:rex|rmx|rx2)(?:[_.-]|$)|\.(?:rex|rmx|rx2)$/i, "rex"],
];

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function extractLastPathSegment(urlPath: string): string {
  const isFullUrl = /^https?:\/\//i.test(urlPath);
  let cleanPath = urlPath;
  if (isFullUrl) {
    const qIdx = urlPath.indexOf("?");
    const hIdx = urlPath.indexOf("#");
    let end = urlPath.length;
    if (qIdx !== -1 && qIdx < end) end = qIdx;
    if (hIdx !== -1 && hIdx < end) end = hIdx;
    cleanPath = urlPath.slice(0, end);
  } else {
    // Migrated Humble API relative filenames may legitimately contain `#` or `?`
    // (e.g. `Issue #1.cbz`, `C# in Depth.pdf`). Only strip a real query string (`?k=v`).
    const qIdx = urlPath.indexOf("?");
    if (qIdx !== -1 && urlPath.indexOf("=", qIdx) !== -1) {
      cleanPath = urlPath.slice(0, qIdx);
    }
  }
  const slashIdx = cleanPath.lastIndexOf("/");
  const rawSeg = slashIdx === -1 ? cleanPath : cleanPath.slice(slashIdx + 1);
  return isFullUrl ? safeDecodeURIComponent(rawSeg) : rawSeg;
}

export function detectAudioFormat(
  structName?: string,
  urlPath?: string,
): string | undefined {
  if (structName) {
    for (const [re, fmt] of AUDIO_FORMAT_RULES) {
      if (re.test(structName)) return fmt;
    }
  }
  const fileBase = urlPath ? extractLastPathSegment(urlPath) : "";
  if (fileBase) {
    for (const [re, fmt] of AUDIO_FORMAT_RULES) {
      if (re.test(fileBase)) return fmt;
    }
  }
  return undefined;
}

/**
 * Normalizes a user-specified audio format preference token.
 */
export function normalizeAudioFormat(format: string): string {
  const lower = format.trim().toLowerCase().replace(/^\./, "");
  if (lower === "aif") return "aiff";
  if (lower === "vorbis") return "ogg";
  if (lower === "rmx" || lower === "rx2") return "rex";
  return lower;
}

const VIDEO_QUALITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?:^|[\W_])(4k|uhd)(?:$|[\W_])|2160p|(?:^|[a-z_-])2160(?:[_.-]|$)/i,
    "2160p",
  ],
  [
    /(?:^|[\W_])(2k|qhd)(?:$|[\W_])|1440p|(?:^|[a-z_-])1440(?:[_.-]|$)/i,
    "1440p",
  ],
  [
    /(?:^|[\W_])(fhd|full\s*hd)(?:$|[\W_])|1080p|(?:^|[a-z_-])1080(?:[_.-]|$)/i,
    "1080p",
  ],
  [/720p|(?:^|[a-z_-])720(?:[_.-]|$)/i, "720p"],
  [/480p|(?:^|[a-z_-])480(?:[_.-]|$)/i, "480p"],
  [/360p/i, "360p"],
  [/(?:^|[\W_])hd(?:$|[\W_])/i, "hd"],
  [/(?:^|[\W_])sd(?:\s*video)?(?:$|[\W_])(?![a-z])/i, "sd"],
];

/**
 * Normalizes a video quality string or struct label/filename to a canonical resolution tier.
 * Recognizes: '2160p' (or '4k', 'uhd'), '1440p' ('2k', 'qhd'), '1080p' ('full hd', 'fhd'),
 * '720p', '480p', '360p', 'hd', 'sd' (including filenames like `Show1080.mp4` or `Show-720_123.zip`).
 *
 * @param label Struct name or filename
 * @returns Canonical quality string or undefined if none detected
 */
export function detectVideoQuality(label: string): string | undefined {
  for (const [re, tier] of VIDEO_QUALITY_RULES) {
    if (re.test(label)) return tier;
  }
  return undefined;
}

/**
 * Normalizes a user-specified video quality preference token.
 * Maps '4k' -> '2160p', preserves 'best', 'worst', '1080p', etc.
 */
export function normalizeVideoQuality(quality: string): string {
  const lower = quality.trim().toLowerCase();
  if (lower === "4k" || lower === "uhd") return "2160p";
  if (lower === "2k" || lower === "qhd") return "1440p";
  if (lower === "fhd") return "1080p";
  return lower;
}

const QUALITY_RANK: Record<string, number> = {
  "2160p": 600,
  "1440p": 500,
  "1080p": 400,
  "720p": 300,
  "hd": 250,
  "480p": 200,
  "sd": 150,
  "360p": 100,
};

/**
 * Numeric rank for a video struct used when sorting by quality ("best" or "worst").
 * Primarily uses file_size when present, falling back to resolution rank.
 */
export function getVideoQualityScore(
  fileSize?: number,
  structName?: string,
  urlPath?: string,
  preDetectedQuality?: string,
): number {
  const detected = preDetectedQuality !== undefined
    ? preDetectedQuality
    : detectVideoQuality(
      `${structName ?? ""} ${urlPath ? extractLastPathSegment(urlPath) : ""}`,
    );
  const rank = detected ? (QUALITY_RANK[detected] ?? 0) : 0;
  return rank * 1e12 + (fileSize && fileSize > 0 ? fileSize : 0);
}

/**
 * Parses a human-readable size string (e.g. "500MB", "2.5 GB", "1024KB", "1048576")
 * into bytes. Returns undefined if the input is empty or invalid.
 */
const SIZE_RE = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)?$/i;
const SIZE_MULTIPLIERS: Record<string, number> = {
  b: 1,
  kb: 1000,
  kib: 1024,
  mb: 1000 ** 2,
  mib: 1024 ** 2,
  gb: 1000 ** 3,
  gib: 1024 ** 3,
  tb: 1000 ** 4,
  tib: 1024 ** 4,
};

export function parseSize(sizeStr?: string): number | undefined {
  if (!sizeStr) return undefined;
  const match = sizeStr.trim().match(SIZE_RE);
  if (!match) return undefined;
  const value = parseFloat(match[1]);
  if (isNaN(value) || value < 0) return undefined;

  const unit = (match[2] ?? "b").toLowerCase();
  const bytes = Math.floor(value * (SIZE_MULTIPLIERS[unit] ?? 1));
  return Number.isFinite(bytes) ? bytes : undefined;
}

const DURATION_TOKEN_RE =
  /(\d+(?:\.\d+)?)\s*(w|wk|wks|week|weeks|d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)(?![a-zA-Z])/gi;
const DURATION_UNIT_MS: Record<string, number> = {
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  wk: 604_800_000,
  wks: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};

/**
 * Parses a human-readable duration string (e.g. `"30m"`, `"6h"`, `"1d"`, `"1h30m"`, `"90s"`)
 * into milliseconds. Returns `undefined` if empty, zero, or invalid.
 */
export function parseDurationMs(input?: string): number | undefined {
  if (!input) return undefined;
  const trimmed = input.trim();
  if (!trimmed) return undefined;

  let totalMs = 0;
  let lastIndex = 0;
  let matchedAny = false;
  DURATION_TOKEN_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = DURATION_TOKEN_RE.exec(trimmed)) !== null) {
    // Only allow whitespace between tokens
    if (trimmed.slice(lastIndex, m.index).trim().length > 0) {
      return undefined;
    }
    const value = parseFloat(m[1]);
    const unitMs = DURATION_UNIT_MS[m[2].toLowerCase()];
    if (!Number.isFinite(value) || value < 0 || !unitMs) {
      return undefined;
    }
    totalMs += value * unitMs;
    lastIndex = DURATION_TOKEN_RE.lastIndex;
    matchedAny = true;
  }

  if (!matchedAny || trimmed.slice(lastIndex).trim().length > 0) {
    return undefined;
  }
  const result = Math.floor(totalMs);
  return Number.isFinite(result) && result > 0 ? result : undefined;
}

/**
 * Pre-compiles `.humblerc.json` per-bundle `rules` into a fast matcher function.
 * Returns the first matching `BundleRule` for the given candidate names (bundle, publisher, subproduct).
 */
export function compileBundleRules(
  rules?: BundleRule[],
): (...candidates: (string | undefined)[]) => BundleRule | undefined {
  if (!rules || rules.length === 0) return () => undefined;
  const compiled = rules
    .filter((r) => Boolean(r && typeof r.match === "string" && r.match.trim()))
    .map((rule) => ({
      rule,
      matches: createFilterMatcher(rule.match),
    }));
  if (compiled.length === 0) return () => undefined;

  return (...candidates: (string | undefined)[]): BundleRule | undefined => {
    for (const entry of compiled) {
      if (entry.matches(...candidates)) {
        return entry.rule;
      }
    }
    return undefined;
  };
}

/**
 * Compiles a filter pattern once into a reusable predicate function
 * (supports case-insensitive substring or regex).
 */
export function createFilterMatcher(
  filterPattern?: string,
): (...candidates: (string | undefined)[]) => boolean {
  if (!filterPattern) return () => true;
  const trimmed = filterPattern.trim();
  if (!trimmed) return () => true;

  let regex: RegExp | undefined;
  try {
    regex = new RegExp(trimmed, "i");
  } catch {
    // Fallback to plain substring match if regex syntax is invalid
  }

  const lowerPattern = trimmed.toLowerCase();
  return (...candidates: (string | undefined)[]): boolean => {
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (
        regex
          ? regex.test(candidate)
          : candidate.toLowerCase().includes(lowerPattern)
      ) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Checks if a bundle or item name matches the user's `--filter` pattern
 * (supports case-insensitive substring or regex).
 */
export function matchesFilter(
  filterPattern: string | undefined,
  ...candidates: (string | undefined)[]
): boolean {
  return createFilterMatcher(filterPattern)(...candidates);
}

/**
 * Compiles an `--exclude` pattern once into a reusable predicate function
 * that returns true if any candidate matches the excluded substring or regex.
 */
export function createExcludeMatcher(
  excludePattern?: string,
): (...candidates: (string | undefined)[]) => boolean {
  if (!excludePattern || !excludePattern.trim()) return () => false;
  return createFilterMatcher(excludePattern);
}

/**
 * Parses a date string (e.g. "2025-01-01" or ISO timestamp) into a Date object.
 * When `endOfDay` is true and a date-only string ("YYYY-MM-DD") is provided,
 * sets the time to 23:59:59.999 UTC so the entire day is included.
 */
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseDateOption(
  dateStr?: string,
  endOfDay = false,
): Date | undefined {
  if (!dateStr || !dateStr.trim()) return undefined;
  const trimmed = dateStr.trim();
  const isDateOnly = ISO_DATE_ONLY_RE.test(trimmed);
  const parsed = new Date(
    isDateOnly
      ? `${trimmed}T${endOfDay ? "23:59:59.999Z" : "00:00:00.000Z"}`
      : trimmed,
  );
  if (isNaN(parsed.getTime())) return undefined;
  if (isDateOnly && parsed.toISOString().slice(0, 10) !== trimmed) {
    return undefined;
  }
  return parsed;
}

// deno-lint-ignore no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

/**
 * Strips ANSI terminal escape sequences from a string for clean plain-text file logging.
 */
export function stripAnsi(str: string): string {
  return str.replace(ANSI_RE, "");
}

export interface OutputTemplateVars {
  bundle: string;
  publisher?: string;
  author?: string;
  series?: string;
  isbn?: string;
  product: string;
  format: string;
  ext: string;
  year: string;
  month?: string;
  day?: string;
  date?: string;
  gamekey?: string;
  platform?: string;
  filename: string;
}

const TEMPLATE_TOKEN_RE =
  /\{(bundle|publisher|author|series|isbn|product|title|format|ext|year|month|day|date|gamekey|platform|filename)\}/gi;
const PATH_SPLIT_RE = /[/\\]+/;

/**
 * Resolves a custom `--output-template` string into `{ downloadPath, fileName, filePath }`.
 * Supported placeholders: `{bundle}`, `{publisher}`, `{author}`, `{series}`, `{isbn}`, `{product}` (or `{title}`), `{format}`, `{ext}`, `{year}`, `{month}`, `{day}`, `{date}`, `{gamekey}`, `{platform}`, `{filename}`.
 */
export function resolveOutputTemplate(
  downloadFolder: string,
  template: string,
  vars: OutputTemplateVars,
): { downloadPath: string; fileName: string; filePath: string } {
  const cleanExt = vars.ext.replace(/^\./, "");
  const dotExt = cleanExt ? `.${cleanExt}` : "";
  const cache: Record<string, string> = {};

  const getToken = (rawKey: string): string => {
    const key = rawKey.toLowerCase();
    if (key in cache) return cache[key];
    let val = "";
    switch (key) {
      case "bundle":
        val = sanitizeFilename(vars.bundle) || "Unknown Bundle";
        break;
      case "publisher":
        val = sanitizeFilename(vars.publisher || "Unknown Publisher") ||
          "Unknown Publisher";
        break;
      case "author":
        val = sanitizeFilename(
          vars.author || vars.publisher || "Unknown Author",
        ) || "Unknown Author";
        break;
      case "series":
        val = sanitizeFilename(vars.series || vars.bundle) || "Unknown Series";
        break;
      case "isbn":
        val = sanitizeFilename(vars.isbn || "") || "unknown-isbn";
        break;
      case "product":
      case "title":
        val = sanitizeFilename(vars.product) || "Unknown Product";
        break;
      case "format":
        val = sanitizeFilename(vars.format.toLowerCase()) || "file";
        break;
      case "ext":
        val = sanitizeFilename(cleanExt);
        break;
      case "year":
        val = sanitizeFilename(vars.year) || "0000";
        break;
      case "month":
        val = sanitizeFilename(vars.month ?? "01") || "01";
        break;
      case "day":
        val = sanitizeFilename(vars.day ?? "01") || "01";
        break;
      case "date":
        val = sanitizeFilename(vars.date ?? `${vars.year || "0000"}-01-01`);
        break;
      case "gamekey":
        val = sanitizeFilename(vars.gamekey ?? "") || "unknown";
        break;
      case "platform":
        val = sanitizeFilename((vars.platform ?? vars.format).toLowerCase()) ||
          "file";
        break;
      case "filename":
        val = sanitizeFilename(vars.filename) || `file${dotExt}`;
        break;
    }
    cache[key] = val;
    return val;
  };

  const rendered = template.replace(
    TEMPLATE_TOKEN_RE,
    (_match, key: string) => getToken(key),
  );

  const rawSegments = rendered
    .split(PATH_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean);

  if (rawSegments.length === 0) {
    const fallbackName = sanitizeFilename(vars.filename) || `file${dotExt}`;
    const downloadPath = resolve(downloadFolder);
    return {
      downloadPath,
      fileName: fallbackName,
      filePath: resolve(downloadPath, fallbackName),
    };
  }

  const rawFileSegment = rawSegments.pop()!;
  const dirSegments = rawSegments
    .map((s) => sanitizeFilename(s))
    .filter(Boolean);

  let fileName: string;
  if (dotExt) {
    const lowerSegment = rawFileSegment.toLowerCase();
    const lowerExt = dotExt.toLowerCase();
    const templateUsedFilename = /\{filename\}\s*$/i.test(template.trim());
    const alreadyHasAnyExt = /\.[a-z0-9]{1,8}$/i.test(lowerSegment);
    const isHdPdfUpgrade =
      (lowerExt === ".hd.pdf" && lowerSegment.endsWith(".pdf")) ||
      (lowerExt === ".hd.pdf.torrent" &&
        lowerSegment.endsWith(".pdf.torrent"));
    if (templateUsedFilename && alreadyHasAnyExt && !isHdPdfUpgrade) {
      fileName = sanitizeFilename(rawFileSegment) || `file${dotExt}`;
    } else {
      let rawBase: string;
      if (lowerSegment.endsWith(lowerExt)) {
        rawBase = rawFileSegment.slice(
          0,
          rawFileSegment.length - dotExt.length,
        );
      } else if (lowerExt === ".hd.pdf" && lowerSegment.endsWith(".pdf")) {
        rawBase = rawFileSegment.slice(0, rawFileSegment.length - 4);
      } else if (
        lowerExt === ".hd.pdf.torrent" && lowerSegment.endsWith(".pdf.torrent")
      ) {
        rawBase = rawFileSegment.slice(0, rawFileSegment.length - 12);
      } else {
        rawBase = rawFileSegment;
      }
      const extBytes = textEncoder.encode(dotExt).length;
      const maxBaseBytes = Math.max(1, 255 - extBytes);
      // Sanitize BEFORE truncating so illegal characters don't eat into the 255-byte budget
      const sanitizedBase = sanitizeFilename(rawBase);
      const basePart =
        sanitizeFilename(truncateUtf8Bytes(sanitizedBase, maxBaseBytes)) ||
        "file";
      fileName = sanitizeFilename(`${basePart}${dotExt}`) || `file${dotExt}`;
    }
  } else {
    fileName = sanitizeFilename(rawFileSegment) || "file";
  }
  const downloadPath = resolve(downloadFolder, ...dirSegments);
  const filePath = resolve(downloadPath, fileName);
  return { downloadPath, fileName, filePath };
}

export interface CompiledItemFilters {
  hasSubsetFilter: boolean;
  hasPublisherFilter: boolean;
  matchesBundleKey: (gameKey: string) => boolean;
  matchesText: (...candidates: (string | undefined)[]) => boolean;
  matchesExclude: (...candidates: (string | undefined)[]) => boolean;
  matchesPublisher: (publisher?: string) => boolean;
  matchesSize: (fileSize?: number) => boolean;
  matchesDate: (date: Date) => boolean;
}

/**
 * Lightweight check for whether any subset filter is active (without compiling regexes).
 */
export function hasSubsetFilter(options: Partial<Options>): boolean {
  const hasItemRanges = Boolean(
    options.items &&
      (Array.isArray(options.items)
        ? options.items.some((v) => String(v).trim().length > 0)
        : String(options.items).trim().length > 0),
  );
  const hasBundleKey = Boolean(
    options.bundleKey && options.bundleKey.some((k) => k.trim().length > 0),
  );
  return Boolean(
    hasBundleKey ||
      options.filter?.trim() ||
      options.exclude?.trim() ||
      options.publisher?.trim() ||
      options.since?.trim() ||
      options.before?.trim() ||
      options.maxSize?.trim() ||
      options.minSize?.trim() ||
      options.retryFailed ||
      hasItemRanges,
  );
}

/**
 * Pre-compiles bundle key, text include/exclude, byte size, and date range filters
 * from CLI `options` for fast reuse across thousands of catalog entries.
 */
/**
 * Parses 1-based item index ranges such as `"1,3,5-10"` (or repeated string[] values)
 * into a `Set<number>` of selected 1-based item positions.
 */
export function parseItemIndexRanges(
  input?: string | string[],
): { indices?: Set<number>; error?: string } {
  const parts = (Array.isArray(input) ? input : input ? [input] : [])
    .flatMap((v) => String(v).split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return {};

  const indices = new Set<number>();
  for (const part of parts) {
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 1 || end < start
      ) {
        return {
          error: `Invalid item range "${part}" (expected e.g. 1,3,5-10)`,
        };
      }
      if (end - start > 10_000) {
        return { error: `Item range "${part}" is too large (max span 10000)` };
      }
      for (let i = start; i <= end; i++) {
        indices.add(i);
      }
    } else if (/^\d+$/.test(part)) {
      const idx = Number(part);
      if (!Number.isSafeInteger(idx) || idx < 1) {
        return { error: `Invalid item index "${part}" (must be >= 1)` };
      }
      indices.add(idx);
    } else {
      return {
        error: `Invalid item index/range "${part}" (expected e.g. 1,3,5-10)`,
      };
    }
  }
  return { indices };
}

export function compileItemFilters(
  options: Partial<Options>,
): CompiledItemFilters {
  const bundleKeySet = parseBundleKeys(options.bundleKey);
  const hasFilter = Boolean(options.filter?.trim());
  const hasExclude = Boolean(options.exclude?.trim());
  const hasPublisher = Boolean(options.publisher?.trim());
  const filterMatch = hasFilter ? createFilterMatcher(options.filter) : null;
  const excludeMatch = hasExclude
    ? createExcludeMatcher(options.exclude)
    : null;
  const publisherMatch = hasPublisher
    ? createFilterMatcher(options.publisher)
    : null;
  const maxBytes = parseSize(options.maxSize);
  const minBytes = parseSize(options.minSize);
  const sinceDate = parseDateOption(options.since, false);
  const beforeDate = parseDateOption(options.before, true);

  return {
    hasSubsetFilter: hasSubsetFilter(options),
    hasPublisherFilter: hasPublisher,
    matchesBundleKey: bundleKeySet
      ? (gameKey: string) => bundleKeySet.has(gameKey.toLowerCase())
      : () => true,
    matchesText: (!filterMatch && !excludeMatch)
      ? () => true
      : (...candidates: (string | undefined)[]) =>
        (!filterMatch || filterMatch(...candidates)) &&
        (!excludeMatch || !excludeMatch(...candidates)),
    matchesExclude: excludeMatch
      ? (...candidates: (string | undefined)[]) => excludeMatch(...candidates)
      : () => false,
    matchesPublisher: publisherMatch
      ? (publisher?: string) => publisherMatch(publisher)
      : () => true,
    matchesSize: (maxBytes === undefined && minBytes === undefined)
      ? () => true
      : (fileSize?: number) => {
        if (fileSize === undefined) return true;
        if (maxBytes !== undefined && fileSize > maxBytes) return false;
        if (minBytes !== undefined && fileSize < minBytes) return false;
        return true;
      },
    matchesDate: (!sinceDate && !beforeDate) ? () => true : (date: Date) => {
      if (sinceDate && date < sinceDate) return false;
      if (beforeDate && date > beforeDate) return false;
      return true;
    },
  };
}

const DOWNLOAD_NAME_COLLATOR = new Intl.Collator();

export function formatHumanFilename(
  baseTitle: string,
  ext: string,
  suffix = "",
  fallback = "file",
): string {
  const safeBase = sanitizeFilename(baseTitle) || fallback;
  const extBytes = textEncoder.encode(ext).length;
  // Cap suffix length so extreme suffixes can never push the file extension past 255 bytes
  const maxSuffixBytes = Math.max(0, 255 - extBytes - 32);
  let safeSuffix = suffix ? sanitizeFilename(suffix) : "";
  if (safeSuffix && textEncoder.encode(safeSuffix).length > maxSuffixBytes) {
    const closingParen = safeSuffix.endsWith(")") ? ")" : "";
    const budget = Math.max(0, maxSuffixBytes - closingParen.length);
    safeSuffix = budget > 0
      ? `${
        sanitizeFilename(truncateUtf8Bytes(safeSuffix, budget))
      }${closingParen}`
      : "";
  }
  const suffixAndExt = `${safeSuffix}${ext}`;
  const tailBytes = textEncoder.encode(suffixAndExt).length;
  const maxBaseBytes = Math.max(1, 255 - tailBytes);
  const truncatedBase =
    sanitizeFilename(truncateUtf8Bytes(safeBase, maxBaseBytes)) || fallback;
  return sanitizeFilename(`${truncatedBase}${suffixAndExt}`) ||
    `${fallback}${ext}`;
}

/**
 * Sorts resolved DownloadInfo items descending by file_size (default), newest-first date,
 * or alphabetically by name.
 */
export function sortDownloads(
  downloads: DownloadInfo[],
  sortBy: "size" | "date" | "name" = "size",
): DownloadInfo[] {
  if (sortBy === "date") {
    return downloads.sort((a, b) =>
      (b.date.getTime() || 0) - (a.date.getTime() || 0) ||
      DOWNLOAD_NAME_COLLATOR.compare(a.name, b.name)
    );
  }
  if (sortBy === "name") {
    return downloads.sort((a, b) =>
      DOWNLOAD_NAME_COLLATOR.compare(a.name, b.name) ||
      (b.file_size || 0) - (a.file_size || 0)
    );
  }
  return downloads.sort((a, b) =>
    (b.file_size || 0) - (a.file_size || 0) ||
    DOWNLOAD_NAME_COLLATOR.compare(a.name, b.name)
  );
}
