import { RetryOptions } from "@std/async/retry";
import { ParseOptions } from "@std/cli/parse-args";
import packageInfo from "../deno.json" with { type: "json" };
import { Platform } from "../types/bundle.ts";

export const DEFAULT_FORMATS = ["cb?", "epub", "pdf_hd", "pdf", "mobi"];
export const SUPPORTED_FORMATS = [
  "cb?",
  "cbz",
  "cbr",
  "cb7",
  "cbt",
  "cba",
  "epub",
  "pdf_hd",
  "pdf",
  "mobi",
];
export const DEFAULT_AUDIO_FORMATS = [
  "flac",
  "alac",
  "wav",
  "aiff",
  "m4b",
  "m4a",
  "aac",
  "ogg",
  "opus",
  "mp3",
];
export const SUPPORTED_AUDIO_FORMATS = [
  ...DEFAULT_AUDIO_FORMATS,
  "rex",
  "zip",
];
export const SUPPORTED_VIDEO_QUALITIES = [
  "best",
  "worst",
  "4k",
  "2160p",
  "1440p",
  "1080p",
  "720p",
  "480p",
  "360p",
  "hd",
  "sd",
];
export const SUPPORTED_WEBHOOK_FORMATS = [
  "generic",
  "discord",
  "slack",
  "ntfy",
  "gotify",
] as const;
export const SUPPORTED_BUNDLE_FIELDS = [
  "key",
  "name",
  "date",
  "size",
  "downloaded",
  "total",
  "claimed",
  "legacy",
] as const;
export const SUPPORTED_EXPORT_SUMS = ["sha1", "md5", "both"] as const;
export const SUPPORTED_BROWSERS = [
  "firefox",
  "librewolf",
  "waterfox",
  "floorp",
  "zen",
  "chrome",
  "chromium",
  "brave",
  "edge",
  "vivaldi",
  "opera",
] as const;

export const optionsFileName = "options.json";
export const cacheFileName = "checksums.json";
export const logFileName = "humblebundle.log";

export const version = packageInfo.version;
export const userAgent = `HumbleBundle-Ebook-Downloader/${version}`;

/**
 * Typed authentication/session error so top-level error handling exits with
 * `EXIT_CODES.AUTH_ERROR` without brittle message regex heuristics.
 */
export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

/**
 * Valid CLI command identifiers.
 */
export const COMMANDS = {
  all: "all",
  audio: "audio",
  bundles: "bundles",
  checksums: "checksums",
  choices: "choices",
  cleanup: "cleanup",
  cleanupAudio: "cleanupaudio",
  cleanupEbooks: "cleanupebooks",
  cleanupTrash: "cleanuptrash",
  cleanupTrove: "cleanuptrove",
  cleanupVideos: "cleanupvideos",
  completions: "completions",
  details: "details",
  doctor: "doctor",
  duplicates: "duplicates",
  ebooks: "ebooks",
  export: "export",
  list: "list",
  repair: "repair",
  search: "search",
  stats: "stats",
  trove: "trove",
  unclaimed: "unclaimed",
  verify: "verify",
  videos: "videos",
} as const;

export const EXIT_CODES = {
  OK: 0,
  PARTIAL_FAILURE: 1,
  AUTH_ERROR: 2,
  CLI_ERROR: 3,
  SIGINT: 130,
  SIGTERM: 143,
} as const;

export interface CommandSchemaEntry {
  description: string;
  readOnly?: boolean;
  cleanupOnly?: boolean;
  skipChecksumSave?: boolean;
  skipChecksumLoad?: boolean;
  printsJsonDirectly?: boolean;
  offlineCacheable?: boolean;
  allowWithoutTokenAlways?: boolean;
  allowWithoutTokenWithCache?: boolean;
}

export const COMMAND_ALIASES: Record<string, string> = {
  ebook: COMMANDS.ebooks,
  book: COMMANDS.ebooks,
  books: COMMANDS.ebooks,
  comic: COMMANDS.ebooks,
  comics: COMMANDS.ebooks,
  soundtrack: COMMANDS.audio,
  soundtracks: COMMANDS.audio,
  audiobook: COMMANDS.audio,
  audiobooks: COMMANDS.audio,
  music: COMMANDS.audio,
  video: COMMANDS.videos,
  movies: COMMANDS.videos,
  courses: COMMANDS.videos,
  vault: COMMANDS.trove,
  completion: COMMANDS.completions,
  choice: COMMANDS.choices,
  "list-choices": COMMANDS.choices,
  listchoices: COMMANDS.choices,
  detail: COMMANDS.details,
  info: COMMANDS.details,
  find: COMMANDS.search,
  diag: COMMANDS.doctor,
  diagnose: COMMANDS.doctor,
  dupes: COMMANDS.duplicates,
  dedup: COMMANDS.duplicates,
  "cleanup-audio": COMMANDS.cleanupAudio,
  "cleanup-ebooks": COMMANDS.cleanupEbooks,
  "cleanup-trash": COMMANDS.cleanupTrash,
  "cleanup-trove": COMMANDS.cleanupTrove,
  "cleanup-videos": COMMANDS.cleanupVideos,
};

export const COMMAND_SCHEMA: Record<string, CommandSchemaEntry> = {
  [COMMANDS.ebooks]: {
    description: "Download ebooks with format prioritization (Default)",
  },
  [COMMANDS.audio]: {
    description:
      "Download soundtracks and audiobooks with audio format prioritization",
  },
  [COMMANDS.videos]: {
    description:
      "Download videos and comedy specials with quality prioritization",
  },
  [COMMANDS.all]: {
    description: "Download all items matching selected platforms",
  },
  [COMMANDS.trove]: {
    description: "Download Humble Trove catalog items",
  },
  [COMMANDS.verify]: {
    description:
      "Re-hash local files from disk to verify integrity against Humble Bundle",
    readOnly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.repair]: {
    description:
      "Verify local files and automatically re-download missing/corrupted files",
    readOnly: true,
  },
  [COMMANDS.bundles]: {
    description:
      "List purchased bundles with date, gamekey, completion status, and size",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.details]: {
    description:
      "Inspect a bundle's numbered items, formats, sizes, download status, and keys",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.search]: {
    description:
      "Search across all purchased bundles, downloadable items, and game keys",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.choices]: {
    description:
      "List Humble Choice titles for the current month or a specified month slug",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
  },
  [COMMANDS.unclaimed]: {
    description:
      "List unclaimed Humble Choice picks, unredeemed keys, and external links",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.stats]: {
    description:
      "Display library breakdown, format statistics, and top publishers",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.list]: {
    description: "Alias for stats",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.export]: {
    description:
      "Export searchable catalog.json, catalog.csv, and optional OPDS 1.2 feed (--opds)",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.doctor]: {
    description:
      "Run local health checks on config, cookies, folder permissions, caches, and free disk space",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    allowWithoutTokenAlways: true,
  },
  [COMMANDS.duplicates]: {
    description:
      "Find identical files across bundles and optionally replace duplicates with hardlinks (--dedup-disk)",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    allowWithoutTokenAlways: true,
  },
  [COMMANDS.checksums]: {
    description:
      "Calculate and cache checksums of all existing files in download folder",
    readOnly: true,
    allowWithoutTokenAlways: true,
  },
  [COMMANDS.cleanup]: {
    description:
      "Organize files and delete items no longer part of your bundles",
    cleanupOnly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.cleanupAudio]: {
    description: "Clean up audio downloads specifically",
    cleanupOnly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.cleanupEbooks]: {
    description: "Clean up ebook downloads specifically",
    cleanupOnly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.cleanupTrash]: {
    description: "Prune or empty files in <downloadFolder>/.trash/",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    allowWithoutTokenAlways: true,
  },
  [COMMANDS.cleanupTrove]: {
    description: "Clean up Trove downloads",
    cleanupOnly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.cleanupVideos]: {
    description: "Clean up video downloads specifically",
    cleanupOnly: true,
    offlineCacheable: true,
    allowWithoutTokenWithCache: true,
  },
  [COMMANDS.completions]: {
    description: "Generate shell tab-completions (bash, zsh, fish)",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    allowWithoutTokenAlways: true,
  },
};

export const COMMAND_DESCRIPTIONS: Record<string, string> = Object.fromEntries(
  Object.entries(COMMAND_SCHEMA).map(([cmd, schema]) => [
    cmd,
    schema.description,
  ]),
);

export type OptionType = "boolean" | "string" | "number" | "string[]";

export interface OptionSchemaEntry {
  type: OptionType;
  default?: unknown;
  alias?: string | string[];
  description: string;
  required?: boolean;
  noSave?: boolean;
  env?: string;
}

/**
 * Single source of truth for all CLI options, defaults, aliases, env vars, and descriptions.
 * Kebab-case aliases for camelCase keys are derived automatically below.
 */
export const OPTION_SCHEMA: Record<string, OptionSchemaEntry> = {
  dedup: {
    type: "boolean",
    default: true,
    description: "Dedup the downloads",
  },
  bundleFolders: {
    type: "boolean",
    default: true,
    alias: "b",
    description: "Arrange downloads in bundle folders",
  },
  productFolders: {
    type: "boolean",
    default: true,
    description: "Individual product folders",
  },
  humanFileNames: {
    type: "boolean",
    default: false,
    description: "Use human readable file names",
  },
  update: {
    type: "boolean",
    default: false,
    alias: "u",
    noSave: true,
    description:
      "Fetch newly added bundle details from the API (incremental update)",
  },
  forceUpdate: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Discard local bundles.json cache and re-fetch all bundle details from the API",
  },
  dryRun: {
    type: "boolean",
    default: false,
    alias: "n",
    noSave: true,
    description:
      "Preview downloads and cleanups without modifying files on disk",
  },
  yes: {
    type: "boolean",
    default: false,
    alias: "y",
    noSave: true,
    description:
      "Non-interactive mode: accept CLI flag overrides over saved options.json without prompting",
  },
  showConfig: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Print the effective merged configuration (with authToken redacted) and exit",
  },
  version: {
    type: "boolean",
    default: false,
    alias: "V",
    noSave: true,
    description: "Print the application version and exit",
  },
  diff: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Show a summary of new bundles, migrated orders, changed hashes, and files to be removed",
  },
  backupReplaced: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Move files removed during cleanup into <downloadFolder>/.trash/ instead of deleting them",
  },
  trashMaxAge: {
    type: "number",
    default: 30,
    noSave: true,
    description:
      "Maximum age in days for files in <downloadFolder>/.trash/ when running cleanuptrash (default 30; 0 purges all)",
  },
  prune: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Remove stale checksums.json entries whose files no longer exist on disk (during checksums)",
  },
  opf: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Generate Calibre/Komga/Kavita .opf metadata sidecar files alongside downloads",
  },
  nfo: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Generate Kodi/Jellyfin/Plex .nfo metadata sidecar files alongside audio and video downloads",
  },
  covers: {
    type: "boolean",
    default: false,
    noSave: true,
    description: "Download cover art images (.jpg/.png) alongside items",
  },
  externalLinks: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Write .url / .desktop bookmark sidecars for external-link-only items",
  },
  torrent: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Download .torrent files instead of direct web downloads when available",
  },
  extract: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Automatically extract .zip and .tar.* archives into a subfolder after download",
  },
  extractClean: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Delete archive files after successful extraction (implies --extract)",
  },
  playlists: {
    type: "boolean",
    default: false,
    noSave: true,
    description: "Generate .m3u8 playlists for audio downloads in each folder",
  },
  preserveMtime: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Set downloaded file modification timestamps to their Humble Bundle publication/upload date",
  },
  linkDuplicates: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Hardlink (or copy) already-downloaded identical files instead of re-downloading when --no-dedup is used",
  },
  deep: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Perform deep structural archive/ebook validation (PDF/ZIP/EPUB/CBZ/CBR headers & trailers) during verify/repair",
  },
  strictChecksums: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Fail and quarantine downloads whose SHA-1/MD5 does not match Humble Bundle API metadata",
  },
  webhook: {
    type: "string",
    noSave: true,
    description:
      "POST run summary JSON to this URL when a sync/repair run completes",
  },
  webhookFormat: {
    type: "string",
    default: "generic",
    noSave: true,
    description:
      "Webhook payload format: generic, discord, slack, ntfy, or gotify (default generic)",
  },
  rateLimit: {
    type: "string",
    alias: "r",
    noSave: true,
    description:
      "Maximum total download bandwidth speed across workers (e.g. 5MB, 500KB)",
  },
  httpTimeout: {
    type: "number",
    default: 30,
    noSave: true,
    description:
      "HTTP request timeout in seconds for API metadata calls (0 disables)",
  },
  retries: {
    type: "number",
    noSave: true,
    description: "Maximum retry attempts for failed downloads and API calls",
  },
  sort: {
    type: "string",
    default: "size",
    noSave: true,
    description: "Sort order for downloads (size, date, name)",
  },
  limit: {
    type: "number",
    noSave: true,
    description: "Maximum number of files to download in a single run",
  },
  maxBytes: {
    type: "string",
    noSave: true,
    description:
      "Maximum total bytes to download in a single run (e.g. 500MB, 5GB)",
  },
  minFreeSpace: {
    type: "string",
    noSave: true,
    description:
      "Abort downloads if free disk space falls below this threshold (e.g. 5GB, 500MB)",
  },
  opds: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Also generate a static OPDS 1.2 XML feed (opds.xml) during export",
  },
  config: {
    type: "string",
    alias: "c",
    noSave: true,
    description: "Path to a JSON config file (overrides .humblerc.json)",
  },
  checkAuth: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Verify Humble Bundle session/cookie validity and exit (0=valid, 2=invalid)",
  },
  outputTemplate: {
    type: "string",
    description:
      "Custom path template using {bundle}, {publisher}, {product}, {title}, {platform}, {format}, {ext}, {year}, {month}, {day}, {date}, {gamekey}, {filename}",
  },
  json: {
    type: "boolean",
    default: false,
    alias: "j",
    noSave: true,
    description:
      "Output machine-readable JSON to stdout (for stats, list, bundles, unclaimed, verify, doctor, diff)",
  },
  verbose: {
    type: "boolean",
    default: false,
    alias: "v",
    noSave: true,
    description: "Show detailed debug and diagnostic logs in the terminal",
  },
  logFile: {
    type: "string",
    noSave: true,
    description:
      "Custom file path for detailed logs (defaults to <downloadFolder>/humblebundle.log)",
  },
  bundleKey: {
    type: "string[]",
    default: [] as string[],
    alias: "k",
    noSave: true,
    description:
      "Target specific bundle gamekey(s) or Humble download URL(s) (repeatable)",
  },
  filter: {
    type: "string",
    alias: "s",
    noSave: true,
    description:
      "Case-insensitive substring or regex to filter bundle or item names",
  },
  exclude: {
    type: "string",
    alias: "x",
    noSave: true,
    description:
      "Case-insensitive substring or regex to exclude bundle or item names",
  },
  since: {
    type: "string",
    noSave: true,
    description:
      "Only include bundles/items created or updated on or after this date (e.g. 2025-01-01)",
  },
  before: {
    type: "string",
    noSave: true,
    description:
      "Only include bundles/items created or updated on or before this date (e.g. 2025-12-31)",
  },
  maxSize: {
    type: "string",
    alias: "m",
    noSave: true,
    description: "Maximum file size to download (e.g. 500MB, 2GB)",
  },
  minSize: {
    type: "string",
    noSave: true,
    description: "Minimum file size to download (e.g. 1MB, 50KB)",
  },
  downloadFolder: {
    type: "string",
    alias: "d",
    required: true,
    noSave: true,
    description: "Download folder",
  },
  parallel: {
    type: "number",
    default: 5,
    alias: "l",
    description: "Parallel limit",
  },
  authToken: {
    type: "string",
    alias: "t",
    noSave: true,
    description:
      "Authentication cookie string or Netscape cookies.txt path (ory_session_* / _simpleauth_sess)",
  },
  format: {
    type: "string[]",
    default: DEFAULT_FORMATS,
    alias: "f",
    description:
      'Format(s) to download (e.g. "cb?" for any comic archive cbz/cbr, or explicit cbz, cbr, epub, pdf_hd, pdf, mobi). Can be specified multiple times or comma-separated in priority order, e.g. "-f cb?,pdf", unless --no-dedup is specified.',
  },
  audioFormat: {
    type: "string[]",
    default: DEFAULT_AUDIO_FORMATS,
    alias: "a",
    description:
      'Audio format(s) to download (flac, alac, wav, aiff, m4b, m4a, aac, ogg, opus, mp3). Can be specified multiple times or comma-separated in priority order, e.g. "-a flac,mp3", unless --no-dedup is specified.',
  },
  platform: {
    type: "string[]",
    default: Object.values(Platform),
    alias: "p",
    description:
      'Platform(s) to download (ebook, audio, video, comedy, windows, mac, linux, android, asmjs, other). Can be specified multiple times or comma-separated, e.g. "-p linux,windows".',
  },
  videoQuality: {
    type: "string[]",
    default: ["best"],
    alias: "q",
    description:
      'Video quality preference(s) (best, worst, 4k/2160p, 1440p, 1080p, 720p, 480p, 360p, hd, sd). Can be specified multiple times or comma-separated, e.g. "-q 1080p,best".',
  },
  help: {
    type: "boolean",
    default: false,
    alias: "h",
    noSave: true,
    description: "Display usage help and exit",
  },
  profile: {
    type: "string",
    noSave: true,
    description:
      'Named configuration profile from "profiles" in .humblerc.json (e.g. --profile comics)',
  },
  stallTimeout: {
    type: "number",
    default: 60,
    noSave: true,
    description:
      "Abort and retry a download stream if no bytes arrive for this many seconds (default 60; 0 disables)",
  },
  webhookHeader: {
    type: "string[]",
    noSave: true,
    description:
      'Custom HTTP header for --webhook in "Name: Value" format (repeatable, e.g. --webhook-header "X-API-Key: secret")',
  },
  onDownload: {
    type: "string",
    noSave: true,
    description:
      "Shell command executed after each completed download (supports {file}, {dir}, {bundle}, {product}, {format})",
  },
  postSync: {
    type: "string",
    noSave: true,
    description:
      "Shell command executed after sync/repair completes (supports {folder}, {downloaded}, {failed}, {command})",
  },
  retryFailed: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Only process items recorded in <downloadFolder>/failed.json from a previous failed run",
  },
  comicInfo: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Generate ComicInfo.xml metadata sidecars alongside .cbz/.cbr comic downloads (for Komga, Kavita, Mylar)",
  },
  field: {
    type: "string[]",
    default: [] as string[],
    noSave: true,
    description:
      "Select specific output columns for `bundles` as CSV/lines or projected JSON (key, name, date, size, downloaded, total, claimed, legacy)",
  },
  items: {
    type: "string[]",
    default: [] as string[],
    alias: "i",
    noSave: true,
    description:
      "Select specific 1-based item indices or ranges to download (e.g. -i 1,3,5-10; matches `details` numbering when used with -k)",
  },
  watch: {
    type: "string",
    noSave: true,
    description:
      "Run continuously in watch/daemon mode at this interval (e.g. 6h, 30m, 1d; minimum 1m)",
  },
  dedupDisk: {
    type: "boolean",
    default: false,
    noSave: true,
    description:
      "Replace duplicate files on disk with hardlinks to save space (for the `duplicates` command)",
  },
  exportSums: {
    type: "string",
    noSave: true,
    description:
      "Export GNU coreutils checksum manifests (SHA1SUMS / MD5SUMS): sha1, md5, or both (for `checksums` or `export`)",
  },
  cookiesFromBrowser: {
    type: "string",
    noSave: true,
    description:
      "Import Humble Bundle cookies directly from a local browser profile (e.g. firefox, firefox:default-release, chrome, chromium, brave, edge, vivaldi, opera, librewolf, zen)",
  },
};

const CAMEL_TO_KEBAB_CONST_RE = /([A-Z])/g;

export const argBooleans: string[] = [];
export const argDefaults: Record<string, unknown> = {};
const argStrings: string[] = [];
export const argAlias: Record<string, string | string[]> = {};
const argCollect: string[] = [];
export const argDescriptions: Record<string, string> = {};
export const argRequired: string[] = [];
export const argNoSave: string[] = [];

for (const [key, schema] of Object.entries(OPTION_SCHEMA)) {
  if (schema.type === "boolean") argBooleans.push(key);
  if (schema.default !== undefined) argDefaults[key] = schema.default;
  if (schema.type === "string" || schema.type === "string[]") {
    argStrings.push(key);
  }
  if (schema.type === "string[]") argCollect.push(key);
  argDescriptions[key] = schema.description;
  if (schema.required) argRequired.push(key);
  if (schema.noSave) argNoSave.push(key);

  const kebab = key.replace(CAMEL_TO_KEBAB_CONST_RE, "-$1").toLowerCase();
  const aliases = new Set<string>(
    Array.isArray(schema.alias)
      ? schema.alias
      : schema.alias
      ? [schema.alias]
      : [],
  );
  if (kebab !== key) aliases.add(kebab);
  if (aliases.size > 0) {
    argAlias[key] = aliases.size === 1 ? [...aliases][0] : [...aliases];
  }
}

export const parseOptions: ParseOptions = {
  boolean: argBooleans,
  negatable: argBooleans,
  default: argDefaults,
  string: argStrings,
  alias: argAlias,
  collect: argCollect,
};

export const INVALID_COMMAND_ERROR = "No or invalid command!";
export const MISSING_DOWNLOAD_FOLDER_ERROR =
  "Please specify download folder (--download-folder or -d)";
export const MISSING_AUTH_TOKEN_ERROR =
  "Please specify auth token (--auth-token or -t)";

export function createRetryOptions(maxAttempts = 3): RetryOptions {
  return {
    maxAttempts: Math.max(1, maxAttempts),
    minTimeout: 500,
    multiplier: 2,
    jitter: 0.25,
  };
}

export const retryOptions: RetryOptions = createRetryOptions(3);
