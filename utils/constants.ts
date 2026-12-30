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
export const SUPPORTED_CBZ_FORMATS = ["webp", "jpeg", "avif"] as const;
export const SUPPORTED_PDF_PRESETS = [
  "screen",
  "ebook",
  "printer",
  "prepress",
  "lossless",
] as const;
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
 * Typed permanent error for pre-migration legacy Humble Bundle orders whose
 * expired CDN URLs cannot be refreshed until Humble migrates them to `/home/library`.
 */
export class LegacyUnmigratedError extends Error {
  readonly gameKey: string;
  constructor(bundleName: string, gameKey: string) {
    super(
      `Legacy bundle "${bundleName}" (${gameKey}) has not been migrated to Humble's new library yet`,
    );
    this.name = "LegacyUnmigratedError";
    this.gameKey = gameKey;
  }
}

/**
 * Typed CLI/config validation error so `options.ts` can be tested and invoked
 * programmatically (e.g. from a future GUI) without calling `Deno.exit()` directly.
 */
export class CliOptionError extends Error {
  readonly exitCode: number;
  readonly showUsage: boolean;
  constructor(message: string, exitCode = 3, showUsage = true) {
    super(message);
    this.name = "CliOptionError";
    this.exitCode = exitCode;
    this.showUsage = showUsage;
  }
}

/**
 * Valid CLI command identifiers.
 */
export const COMMANDS = {
  all: "all",
  audio: "audio",
  auditMedia: "auditmedia",
  bundles: "bundles",
  calibreImport: "calibreimport",
  cbr2cbz: "cbr2cbz",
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
  enrich: "enrich",
  export: "export",
  history: "history",
  mirror: "mirror",
  optimizeCbz: "optimizecbz",
  optimizePdf: "optimizepdf",
  repair: "repair",
  restoreTrash: "restoretrash",
  search: "search",
  serve: "serve",
  sidecars: "sidecars",
  stats: "stats",
  trove: "trove",
  unclaimed: "unclaimed",
  upgrades: "upgrades",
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
  /** Whether the command writes library state and should acquire `.humble-dl.lock`. */
  requiresLock?: boolean;
  /** Whether the command supports `--watch <interval>` daemon mode (default true). */
  supportsWatch?: boolean;
  /** Whether `--export-sums` runs automatically at the end of this command. */
  supportsExportSums?: boolean;
  /** Authentication requirement level. */
  authMode?: "always" | "withoutCache" | "optional" | "never";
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
  list: COMMANDS.stats,
  diag: COMMANDS.doctor,
  diagnose: COMMANDS.doctor,
  dupes: COMMANDS.duplicates,
  dedup: COMMANDS.duplicates,
  "calibre-import": COMMANDS.calibreImport,
  calibre: COMMANDS.calibreImport,
  "cbr-to-cbz": COMMANDS.cbr2cbz,
  "convert-cbr": COMMANDS.cbr2cbz,
  "audit-media": COMMANDS.auditMedia,
  audit: COMMANDS.auditMedia,
  "enrich-metadata": COMMANDS.enrich,
  backup: COMMANDS.mirror,
  "optimize-cbz": COMMANDS.optimizeCbz,
  "shrink-cbz": COMMANDS.optimizeCbz,
  "optimize-pdf": COMMANDS.optimizePdf,
  "shrink-pdf": COMMANDS.optimizePdf,
  revisions: COMMANDS.upgrades,
  runs: COMMANDS.history,
  "restore-trash": COMMANDS.restoreTrash,
  untrash: COMMANDS.restoreTrash,
  opds: COMMANDS.serve,
  server: COMMANDS.serve,
  "cleanup-audio": COMMANDS.cleanupAudio,
  "cleanup-ebooks": COMMANDS.cleanupEbooks,
  "cleanup-trash": COMMANDS.cleanupTrash,
  "cleanup-trove": COMMANDS.cleanupTrove,
  "cleanup-videos": COMMANDS.cleanupVideos,
};

export const COMMAND_SCHEMA: Record<string, CommandSchemaEntry> = {
  [COMMANDS.ebooks]: {
    description: "Download ebooks with format prioritization (Default)",
    requiresLock: true,
    supportsWatch: true,
    supportsExportSums: true,
    authMode: "always",
  },
  [COMMANDS.audio]: {
    description:
      "Download soundtracks and audiobooks with audio format prioritization",
    requiresLock: true,
    supportsWatch: true,
    supportsExportSums: true,
    authMode: "always",
  },
  [COMMANDS.videos]: {
    description:
      "Download videos and comedy specials with quality prioritization",
    requiresLock: true,
    supportsWatch: true,
    supportsExportSums: true,
    authMode: "always",
  },
  [COMMANDS.all]: {
    description: "Download all items matching selected platforms",
    requiresLock: true,
    supportsWatch: true,
    supportsExportSums: true,
    authMode: "always",
  },
  [COMMANDS.trove]: {
    description: "Download Humble Vault (formerly Trove) catalog items",
    requiresLock: true,
    supportsWatch: true,
    supportsExportSums: true,
    authMode: "always",
  },
  [COMMANDS.verify]: {
    description:
      "Re-hash local files from disk to verify integrity (--older-than, --sample, --deep)",
    readOnly: true,
    requiresLock: true,
    supportsWatch: true,
    offlineCacheable: true,
    authMode: "withoutCache",
  },
  [COMMANDS.repair]: {
    description:
      "Verify local files and automatically re-download missing/corrupted files",
    readOnly: true,
    requiresLock: true,
    supportsWatch: true,
    supportsExportSums: true,
    authMode: "always",
  },
  [COMMANDS.bundles]: {
    description:
      "List purchased bundles with date, gamekey, completion status, and size (--not-in-calibre)",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.details]: {
    description:
      "Inspect a bundle's numbered items, formats, sizes, download status, and keys",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.search]: {
    description:
      "Search across all purchased bundles, downloadable items, and game keys (SQLite FTS5)",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.choices]: {
    description:
      "List Humble Choice titles for the current month or a specified month slug",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    supportsWatch: false,
    authMode: "always",
  },
  [COMMANDS.unclaimed]: {
    description:
      "List unclaimed Humble Choice picks, unredeemed keys, and external links",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.stats]: {
    description:
      "Display library breakdown, format statistics, top publishers (--storage, --calibre)",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.export]: {
    description:
      "Export catalog.json, catalog.csv, optional OPDS 1.2 feed (--opds), or SQLite snapshot (--db-snapshot)",
    readOnly: true,
    requiresLock: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    offlineCacheable: true,
    supportsWatch: true,
    supportsExportSums: true,
    authMode: "withoutCache",
  },
  [COMMANDS.serve]: {
    description:
      "Serve local OPDS 1.2 catalog feed, navigation facets, OpenSearch, and optional web control UI (--port, --host, --ui, --serve-auth)",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.sidecars]: {
    description:
      "Backfill or refresh metadata sidecars (.opf, .nfo, ComicInfo.xml, --embed-comic-info, series.json, covers, playlists) offline across existing local files",
    readOnly: true,
    requiresLock: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.calibreImport]: {
    description:
      "Incrementally import downloaded ebooks/comics into Calibre (--calibre or --calibre-autoadd)",
    readOnly: true,
    requiresLock: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.cbr2cbz]: {
    description:
      "Convert local .cbr archives to Stored .cbz (optionally embedding ComicInfo.xml & preserving API hash)",
    readOnly: true,
    requiresLock: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.auditMedia]: {
    description:
      "Audit local PDFs/EPUBs/CBZs for DRM encryption, broken spines, corrupt images, and truncated files",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.optimizeCbz]: {
    description:
      "Re-encode oversized PNG/JPEG comic pages inside .cbz archives to WebP/AVIF/JPEG (--cbz-format, --cbz-quality, --cbz-min-savings, --cbz-max-height, --all-pages)",
    readOnly: true,
    requiresLock: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.optimizePdf]: {
    description:
      "Downsample/recompress large local .pdf files via Ghostscript or lossless qpdf while preserving vector text & originalApiHash (--pdf-preset, --pdf-dpi, --pdf-min-size, --pdf-min-savings)",
    readOnly: true,
    requiresLock: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.enrich]: {
    description:
      "Enrich ebook .opf sidecars with OpenLibrary metadata (authors, subjects, blurbs, publish dates) cached in library.db",
    readOnly: true,
    requiresLock: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.mirror]: {
    description:
      "Incrementally mirror local library files, sidecars, and a consistent VACUUM INTO library.db snapshot to <destDir> (--clean)",
    readOnly: true,
    skipChecksumSave: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.upgrades]: {
    description:
      "Report cross-bundle edition/format upgrades and recorded file revision history from library.db",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    offlineCacheable: true,
    supportsWatch: false,
    authMode: "withoutCache",
  },
  [COMMANDS.history]: {
    description: "Display recent command run history stored in library.db",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    supportsWatch: false,
    authMode: "never",
  },
  [COMMANDS.doctor]: {
    description:
      "Run local health checks on config, cookies, folder permissions, caches, and free disk space (--fix to auto-repair)",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    printsJsonDirectly: true,
    supportsWatch: false,
    authMode: "optional",
  },
  [COMMANDS.duplicates]: {
    description:
      "Find identical files across bundles and optionally replace duplicates with hardlinks (--dedup-disk)",
    readOnly: true,
    printsJsonDirectly: true,
    supportsWatch: false,
    authMode: "never",
  },
  [COMMANDS.checksums]: {
    description:
      "Calculate and cache checksums of all existing files in download folder",
    readOnly: true,
    requiresLock: true,
    supportsWatch: true,
    supportsExportSums: true,
    authMode: "never",
  },
  [COMMANDS.cleanup]: {
    description:
      "Organize files and delete items no longer part of your bundles",
    cleanupOnly: true,
    requiresLock: true,
    offlineCacheable: true,
    supportsWatch: true,
    authMode: "withoutCache",
  },
  [COMMANDS.cleanupAudio]: {
    description: "Clean up audio downloads specifically",
    cleanupOnly: true,
    requiresLock: true,
    offlineCacheable: true,
    supportsWatch: true,
    authMode: "withoutCache",
  },
  [COMMANDS.cleanupEbooks]: {
    description: "Clean up ebook downloads specifically",
    cleanupOnly: true,
    requiresLock: true,
    offlineCacheable: true,
    supportsWatch: true,
    authMode: "withoutCache",
  },
  [COMMANDS.cleanupTrash]: {
    description: "Prune or empty files in <downloadFolder>/.trash/",
    readOnly: true,
    requiresLock: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    supportsWatch: false,
    authMode: "never",
  },
  [COMMANDS.restoreTrash]: {
    description:
      "Restore files moved to <downloadFolder>/.trash/ back to their original paths",
    readOnly: true,
    requiresLock: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    supportsWatch: false,
    authMode: "never",
  },
  [COMMANDS.cleanupTrove]: {
    description: "Clean up Vault/Trove downloads",
    cleanupOnly: true,
    requiresLock: true,
    offlineCacheable: true,
    supportsWatch: true,
    authMode: "withoutCache",
  },
  [COMMANDS.cleanupVideos]: {
    description: "Clean up video downloads specifically",
    cleanupOnly: true,
    requiresLock: true,
    offlineCacheable: true,
    supportsWatch: true,
    authMode: "withoutCache",
  },
  [COMMANDS.completions]: {
    description: "Generate shell tab-completions (bash, zsh, fish)",
    readOnly: true,
    skipChecksumSave: true,
    skipChecksumLoad: true,
    supportsWatch: false,
    authMode: "never",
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
    description:
      "Fetch newly added bundle details from the API (incremental update)",
  },
  forceUpdate: {
    type: "boolean",
    default: false,
    description:
      "Discard cached bundle details in library.db and re-fetch all bundle details from the API",
  },
  dryRun: {
    type: "boolean",
    default: false,
    alias: "n",
    description:
      "Preview downloads and cleanups without modifying files on disk",
  },
  showConfig: {
    type: "boolean",
    default: false,
    description:
      "Print the effective merged configuration (with authToken redacted) and exit",
  },
  version: {
    type: "boolean",
    default: false,
    alias: "V",
    description: "Print the application version and exit",
  },
  diff: {
    type: "boolean",
    default: false,
    description:
      "Show a summary of new bundles, migrated orders, changed hashes, and files to be removed",
  },
  backupReplaced: {
    type: "boolean",
    default: false,
    description:
      "Move files removed during cleanup into <downloadFolder>/.trash/ instead of deleting them",
  },
  trashMaxAge: {
    type: "number",
    default: 30,
    description:
      "Maximum age in days for files in <downloadFolder>/.trash/ when running cleanuptrash (default 30; 0 purges all)",
  },
  prune: {
    type: "boolean",
    default: false,
    description:
      "Remove stale checksum entries from library.db whose files no longer exist on disk (during checksums)",
  },
  opf: {
    type: "boolean",
    default: false,
    description:
      "Generate Calibre/Komga/Kavita .opf metadata sidecar files alongside downloads",
  },
  nfo: {
    type: "boolean",
    default: false,
    description:
      "Generate Kodi/Jellyfin/Plex .nfo metadata sidecar files alongside audio and video downloads",
  },
  covers: {
    type: "boolean",
    default: false,
    description: "Download cover art images (.jpg/.png) alongside items",
  },
  externalLinks: {
    type: "boolean",
    default: false,
    description:
      "Write .url / .desktop bookmark sidecars for external-link-only items",
  },
  torrent: {
    type: "boolean",
    default: false,
    description:
      "Download .torrent files instead of direct web downloads when available",
  },
  extract: {
    type: "boolean",
    default: false,
    description:
      "Automatically extract .zip and .tar.* archives into a subfolder after download",
  },
  extractClean: {
    type: "boolean",
    default: false,
    description:
      "Delete archive files after successful extraction (implies --extract)",
  },
  playlists: {
    type: "boolean",
    default: false,
    description: "Generate .m3u8 playlists for audio downloads in each folder",
  },
  preserveMtime: {
    type: "boolean",
    default: false,
    description:
      "Set downloaded file modification timestamps to their Humble Bundle publication/upload date",
  },
  linkDuplicates: {
    type: "boolean",
    default: false,
    description:
      "Hardlink (or copy) already-downloaded identical files instead of re-downloading when --no-dedup is used",
  },
  deep: {
    type: "boolean",
    default: false,
    description:
      "Perform deep structural archive/ebook validation (PDF/ZIP/EPUB/CBZ/CBR headers & trailers) during verify/repair",
  },
  strictChecksums: {
    type: "boolean",
    default: false,
    description:
      "Fail and quarantine downloads whose SHA-1/MD5 does not match Humble Bundle API metadata",
  },
  webhook: {
    type: "string",
    description:
      "POST run summary JSON to this URL when a sync/repair run completes",
  },
  webhookFormat: {
    type: "string",
    default: "generic",
    description:
      "Webhook payload format: generic, discord, slack, ntfy, or gotify (default generic)",
  },
  rateLimit: {
    type: "string",
    alias: "r",
    description:
      "Maximum total download bandwidth speed across workers (e.g. 5MB, 500KB)",
  },
  httpTimeout: {
    type: "number",
    default: 30,
    description:
      "HTTP request timeout in seconds for API metadata calls (0 disables)",
  },
  retries: {
    type: "number",
    description: "Maximum retry attempts for failed downloads and API calls",
  },
  sort: {
    type: "string",
    default: "size",
    description: "Sort order for downloads (size, date, name)",
  },
  limit: {
    type: "number",
    description: "Maximum number of files to download in a single run",
  },
  maxBytes: {
    type: "string",
    description:
      "Maximum total bytes to download in a single run (e.g. 500MB, 5GB)",
  },
  minFreeSpace: {
    type: "string",
    description:
      "Abort downloads if free disk space falls below this threshold (e.g. 5GB, 500MB)",
  },
  opds: {
    type: "boolean",
    default: false,
    description:
      "Also generate a static OPDS 1.2 XML feed (opds.xml) during export",
  },
  config: {
    type: "string",
    alias: "c",
    description: "Path to a JSON config file (overrides .humblerc.json)",
  },
  checkAuth: {
    type: "boolean",
    default: false,
    description:
      "Verify Humble Bundle session/cookie validity and exit (0=valid, 2=invalid)",
  },
  outputTemplate: {
    type: "string",
    description:
      "Custom path template using {bundle}, {publisher}, {author}, {series}, {isbn}, {product}, {title}, {platform}, {format}, {ext}, {year}, {month}, {day}, {date}, {gamekey}, {filename}",
  },
  json: {
    type: "boolean",
    default: false,
    alias: "j",
    description:
      "Output machine-readable JSON to stdout (stats, list, bundles, details, search, choices, unclaimed, duplicates, verify, doctor, diff, show-config, check-auth, version)",
  },
  verbose: {
    type: "boolean",
    default: false,
    alias: "v",
    description: "Show detailed debug and diagnostic logs in the terminal",
  },
  logFile: {
    type: "string",
    description:
      "Custom file path for detailed logs (defaults to <downloadFolder>/humblebundle.log)",
  },
  bundleKey: {
    type: "string[]",
    default: [] as string[],
    alias: "k",
    description:
      "Target specific bundle gamekey(s) or Humble download URL(s) (repeatable)",
  },
  filter: {
    type: "string",
    alias: "s",
    description:
      "Case-insensitive substring or regex to filter bundle or item names",
  },
  exclude: {
    type: "string",
    alias: "x",
    description:
      "Case-insensitive substring or regex to exclude bundle or item names",
  },
  since: {
    type: "string",
    description:
      "Only include bundles/items created or updated on or after this date (e.g. 2025-01-01)",
  },
  before: {
    type: "string",
    description:
      "Only include bundles/items created or updated on or before this date (e.g. 2025-12-31)",
  },
  maxSize: {
    type: "string",
    alias: "m",
    description: "Maximum file size to download (e.g. 500MB, 2GB)",
  },
  minSize: {
    type: "string",
    description: "Minimum file size to download (e.g. 1MB, 50KB)",
  },
  downloadFolder: {
    type: "string",
    alias: "d",
    required: true,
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
    description: "Display usage help and exit",
  },
  profile: {
    type: "string",
    description:
      'Named configuration profile from "profiles" in .humblerc.json (e.g. --profile comics)',
  },
  stallTimeout: {
    type: "number",
    default: 60,
    description:
      "Abort and retry a download stream if no bytes arrive for this many seconds (default 60; 0 disables)",
  },
  webhookHeader: {
    type: "string[]",
    description:
      'Custom HTTP header for --webhook in "Name: Value" format (repeatable, e.g. --webhook-header "X-API-Key: secret")',
  },
  onDownload: {
    type: "string",
    description:
      "Shell command executed after each completed download (supports {file}, {dir}, {bundle}, {product}, {format})",
  },
  postSync: {
    type: "string",
    description:
      "Shell command executed after sync/repair completes (supports {folder}, {downloaded}, {failed}, {command})",
  },
  retryFailed: {
    type: "boolean",
    default: false,
    description:
      "Only process failed items recorded in library.db from a previous failed run",
  },
  comicInfo: {
    type: "boolean",
    default: false,
    description:
      "Generate ComicInfo.xml metadata sidecars alongside .cbz/.cbr comic downloads (for Komga, Kavita, Mylar)",
  },
  field: {
    type: "string[]",
    default: [] as string[],
    description:
      "Select specific output columns for `bundles` as CSV/lines or projected JSON (key, name, date, size, downloaded, total, claimed, legacy)",
  },
  items: {
    type: "string[]",
    default: [] as string[],
    alias: "i",
    description:
      "Select specific 1-based item indices or ranges to download (e.g. -i 1,3,5-10; matches `details` numbering when used with -k)",
  },
  watch: {
    type: "string",
    description:
      "Run continuously in watch/daemon mode at this interval (e.g. 6h, 30m, 1d; minimum 1m)",
  },
  dedupDisk: {
    type: "boolean",
    default: false,
    description:
      "Replace duplicate files on disk with hardlinks to save space (for the `duplicates` command)",
  },
  exportSums: {
    type: "string",
    description:
      "Export GNU coreutils checksum manifests (SHA1SUMS / MD5SUMS): sha1, md5, or both (for `checksums` or `export`)",
  },
  cookiesFromBrowser: {
    type: "string",
    description:
      "Import Humble Bundle cookies directly from a local browser profile (firefox, librewolf, waterfox, floorp, zen, chrome, chromium, brave, edge, vivaldi, opera; optional :profile or :path)",
  },
  publisher: {
    type: "string",
    description:
      'Case-insensitive substring or regex to filter items by publisher/payee name (e.g. "O\'Reilly|No Starch")',
  },
  fix: {
    type: "boolean",
    default: false,
    description:
      "Auto-repair stale lockfiles, orphaned .part files, and corrupt cache backups during `doctor`",
  },
  embedComicInfo: {
    type: "boolean",
    default: false,
    description:
      "Embed ComicInfo.xml directly inside downloaded .cbz comic archives (pure Deno, no recompression)",
  },
  seriesJson: {
    type: "boolean",
    default: false,
    description:
      "Generate Komga/Kavita folder-level series.json metadata alongside bundle folders",
  },
  port: {
    type: "number",
    default: 8080,
    description: "Port for the built-in OPDS/library HTTP server (`serve`)",
  },
  host: {
    type: "string",
    default: "127.0.0.1",
    description:
      "Bind address for the built-in OPDS/library HTTP server (`serve`, default 127.0.0.1)",
  },
  hashParallel: {
    type: "number",
    description:
      "Maximum concurrent disk hashing / deep-verify worker threads (decoupled from network --parallel)",
  },
  requireExistingCache: {
    type: "boolean",
    default: false,
    description:
      "USB/NAS mount guard: abort if downloadFolder lacks an existing library.db / .humble-dl.mount-id sentinel",
  },
  serveAuth: {
    type: "string",
    description:
      "Require HTTP Basic or Bearer auth for `serve` (format: user:pass or bearer token)",
  },
  ui: {
    type: "boolean",
    default: false,
    description:
      "Enable interactive web control UI (SSE live events, cover browser, cookie upload, action triggers) in `serve`",
  },
  webhookOnChange: {
    type: "boolean",
    default: false,
    description:
      "Only send --webhook when files were downloaded, repaired, or failed (quiet idle watch cycles)",
  },
  rateLimitSchedule: {
    type: "string",
    description:
      'Time-of-day bandwidth schedule, e.g. "08:00-23:00=2MB,23:00-08:00=0"',
  },
  watchRetryFailed: {
    type: "boolean",
    default: false,
    description:
      "In --watch mode, automatically retry transient failed items once their exponential cooldown expires",
  },
  notifyKomga: {
    type: "string",
    description:
      "Trigger a Komga library scan on new downloads (format: url|libraryId|apiKey or url:libraryId)",
  },
  notifyKavita: {
    type: "string",
    description:
      "Trigger a Kavita library scan on new downloads (format: url|libraryId|apiKey or url:libraryId)",
  },
  notifyAbs: {
    type: "string",
    description:
      "Trigger an Audiobookshelf library scan on new downloads (format: url|libraryId|token or url:libraryId)",
  },
  calibre: {
    type: "string",
    description:
      "Path to a Calibre library folder (reads metadata.db read-only for `stats --calibre` or imports via `calibre-import`)",
  },
  notInCalibre: {
    type: "string",
    description:
      "Filter `bundles` output to bundles with items missing from this Calibre library folder",
  },
  calibreAutoadd: {
    type: "string",
    description:
      "Stage newly downloaded/updated books into this Calibre Auto-Add watched folder (`calibre-import` or post-sync)",
  },
  storage: {
    type: "boolean",
    default: false,
    description:
      "Show detailed disk footprint & overlap breakdown by bundle, publisher, and format (`stats --storage`)",
  },
  olderThan: {
    type: "string",
    description:
      "Only re-verify files not verified within this duration (e.g. 30d, 12h; for incremental `verify` bitrot scrubbing)",
  },
  sample: {
    type: "number",
    description:
      "Verify a percentage (1-100) of least-recently-verified files (`verify --sample 10`)",
  },
  dbSnapshot: {
    type: "string",
    description:
      "Write a compact, single-file offline SQLite snapshot via VACUUM INTO (`export --db-snapshot <path>`)",
  },
  overwrite: {
    type: "boolean",
    default: false,
    description:
      "Overwrite existing outputs (`sidecars --overwrite`, `cbr2cbz --overwrite`, `calibre-import --overwrite`)",
  },
  deleteOriginal: {
    type: "boolean",
    default: false,
    description:
      "Delete source `.cbr` file after successful verified conversion (`cbr2cbz --delete-original`)",
  },
  html: {
    type: "boolean",
    default: false,
    description:
      "Also generate a zero-server self-contained offline HTML catalog (`catalog.html`) during `export`",
  },
  readingList: {
    type: "boolean",
    default: false,
    description:
      "Generate ComicBookLover `.cbl` comic reading lists per bundle (for Komga, Kavita, Mylar, YACReader)",
  },
  calibreSyncMetadata: {
    type: "boolean",
    default: false,
    description:
      "Push `.opf` sidecars / Humble identifiers / tags into Calibre via `calibredb set_metadata` during `calibre-import`",
  },
  calibreAddFormats: {
    type: "boolean",
    default: false,
    description:
      "Merge missing ebook formats onto existing Calibre books via `calibredb add_format` during `calibre-import`",
  },
  calibreUser: {
    type: "string",
    description:
      "Username for Calibre Content Server (`--calibre http://host:8080/#Library`)",
  },
  calibrePassword: {
    type: "string",
    description:
      "Password for Calibre Content Server (`--calibre http://host:8080/#Library`)",
  },
  cbzFormat: {
    type: "string",
    default: "webp",
    description:
      "Target image codec for `optimize-cbz`: webp, jpeg, or avif (default webp)",
  },
  cbzQuality: {
    type: "number",
    default: 82,
    description: "Target image quality (1-100) for `optimize-cbz` (default 82)",
  },
  cbzMinSavings: {
    type: "number",
    default: 10,
    description:
      "Minimum percentage size reduction required before replacing a `.cbz` in `optimize-cbz` (default 10)",
  },
  cbzMaxHeight: {
    type: "number",
    description:
      "Downscale comic pages taller than this pixel height (preserving aspect ratio, never upscaling; e.g. 2000 or 2400) during `optimize-cbz`",
  },
  allPages: {
    type: "boolean",
    default: false,
    description:
      "Also re-encode already-lossy comic pages (e.g. `.jpg` -> `.webp`/`.avif`) during `optimize-cbz` (default only converts lossless PNG/BMP/TIFF)",
  },
  pdfPreset: {
    type: "string",
    default: "ebook",
    description:
      "Optimization preset for `optimize-pdf`: screen, ebook (150 DPI default), printer (300 DPI), prepress, or lossless (qpdf)",
  },
  pdfDpi: {
    type: "number",
    description:
      "Override embedded image target DPI (72-600, e.g. 200 for high-DPI tablets) during `optimize-pdf`",
  },
  pdfMinSize: {
    type: "string",
    default: "20MB",
    description:
      "Minimum `.pdf` file size to consider during `optimize-pdf` (default 20MB; skips small text PDFs)",
  },
  pdfMinSavings: {
    type: "number",
    default: 15,
    description:
      "Minimum percentage size reduction required before replacing a `.pdf` in `optimize-pdf` (default 15)",
  },
  clean: {
    type: "boolean",
    default: false,
    description:
      "Remove orphaned files in destination directory no longer in the source library (`mirror --clean`)",
  },
};

const CAMEL_TO_KEBAB_CONST_RE = /([A-Z])/g;

export function toKebabCase(key: string): string {
  return key.replace(CAMEL_TO_KEBAB_CONST_RE, "-$1").toLowerCase();
}

export const argBooleans: string[] = [];
export const argDefaults: Record<string, unknown> = {};
const argStrings: string[] = [];
export const argAlias: Record<string, string | string[]> = {};
const argCollect: string[] = [];
export const argDescriptions: Record<string, string> = {};
export const argRequired: string[] = [];

export function getAliasList(key: string): string[] {
  const alias = argAlias[key];
  return Array.isArray(alias) ? alias : alias ? [alias] : [];
}

export function getShortAlias(key: string): string | undefined {
  return getAliasList(key).find((a) => a.length === 1);
}

for (const [key, schema] of Object.entries(OPTION_SCHEMA)) {
  if (schema.type === "boolean") argBooleans.push(key);
  if (schema.default !== undefined) argDefaults[key] = schema.default;
  if (schema.type === "string" || schema.type === "string[]") {
    argStrings.push(key);
  }
  if (schema.type === "string[]") argCollect.push(key);
  argDescriptions[key] = schema.description;
  if (schema.required) argRequired.push(key);

  const kebab = toKebabCase(key);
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
