import { Queue } from "@henrygd/queue";

export interface FailedDownload {
  fileName: string;
  bundle: string;
  error: string;
  gameKey?: string;
  machineName?: string;
  filePath?: string;
  statusCode?: number;
  lastFailedAt?: string;
  attempts?: number;
  permanent?: boolean;
  nextRetryAfter?: string;
}

/**
 * Statistics and summary counts for a download run.
 */
export interface Totals {
  bundles: number;
  checksums: number;
  checksumsLoaded: number;
  hashErrors: number;
  movedFiles?: number;
  linkedFiles?: number;
  preFilteredDownloads: number;
  filteredDownloads: number;
  removedFiles: number;
  removedChecksums: number;
  downloads: number;
  doneDownloads: number;
  skippedDownloads?: number;
  skippedFresh?: number;
  queuedBytes?: number;
  downloadedBytes?: number;
  extractedArchives?: number;
  verifyBreakdown?: {
    missing: number;
    checksum: number;
    corrupt: number;
  };
  failedDownloads?: FailedDownload[];
}

/**
 * Per-bundle format, organization, and sidecar override rule configured via `.humblerc.json`.
 */
export interface BundleRule {
  match: string;
  format?: string[];
  audioFormat?: string[];
  videoQuality?: string[];
  dedup?: boolean;
  opf?: boolean;
  nfo?: boolean;
  comicInfo?: boolean;
  embedComicInfo?: boolean;
  seriesJson?: boolean;
  covers?: boolean;
  extract?: boolean;
  outputTemplate?: string;
}

/**
 * Per-item sidecar/post-processing overrides derived from a matching `BundleRule`.
 */
export interface DownloadRuleOverrides {
  opf?: boolean;
  nfo?: boolean;
  comicInfo?: boolean;
  embedComicInfo?: boolean;
  seriesJson?: boolean;
  covers?: boolean;
  extract?: boolean;
}

/**
 * Configuration options controlling downloader behavior and CLI parameters.
 */
export interface Options extends Record<string, unknown> {
  _?: (string | number)[];
  dedup: boolean;
  bundleFolders: boolean;
  productFolders: boolean;
  humanFileNames: boolean;
  parallel: number;
  format: string[];
  audioFormat?: string[];
  platform: string[];
  videoQuality: string[];
  bundleKey?: string[];
  filter?: string;
  exclude?: string;
  since?: string;
  before?: string;
  maxSize?: string;
  minSize?: string;
  rateLimit?: string;
  outputTemplate?: string;
  preserveMtime?: boolean;
  linkDuplicates?: boolean;
  deep?: boolean;
  webhook?: string;
  opf?: boolean;
  nfo?: boolean;
  covers?: boolean;
  diff?: boolean;
  backupReplaced?: boolean;
  torrent?: boolean;
  extract?: boolean;
  playlists?: boolean;
  json?: boolean;
  verbose?: boolean;
  logFile?: string;
  command?: string;
  authToken: string;
  downloadFolder: string;
  update?: boolean;
  forceUpdate?: boolean;
  dryRun?: boolean;
  showConfig?: boolean;
  version?: boolean;
  strictChecksums?: boolean;
  extractClean?: boolean;
  trashMaxAge?: number;
  prune?: boolean;
  externalLinks?: boolean;
  httpTimeout?: number;
  config?: string;
  limit?: number;
  maxBytes?: string;
  retries?: number;
  checkAuth?: boolean;
  sort?: "size" | "date" | "name";
  help?: boolean;
  profile?: string;
  stallTimeout?: number;
  webhookHeader?: string[];
  onDownload?: string;
  postSync?: string;
  retryFailed?: boolean;
  comicInfo?: boolean;
  minFreeSpace?: string;
  opds?: boolean;
  webhookFormat?: "generic" | "discord" | "slack" | "ntfy" | "gotify";
  field?: string[];
  items?: string[];
  watch?: string;
  rules?: BundleRule[];
  dedupDisk?: boolean;
  exportSums?: "sha1" | "md5" | "both";
  cookiesFromBrowser?: string;
  publisher?: string;
  fix?: boolean;
  embedComicInfo?: boolean;
  seriesJson?: boolean;
  port?: number;
  host?: string;
  hashParallel?: number;
  requireExistingCache?: boolean;
  serveAuth?: string;
  ui?: boolean;
  webhookOnChange?: boolean;
  rateLimitSchedule?: string;
  watchRetryFailed?: boolean;
  notifyKomga?: string;
  notifyKavita?: string;
  notifyAbs?: string;
  calibre?: string;
  notInCalibre?: string;
  calibreAutoadd?: string;
  storage?: boolean;
  olderThan?: string;
  sample?: number;
  dbSnapshot?: string;
  overwrite?: boolean;
  deleteOriginal?: boolean;
  html?: boolean;
  readingList?: boolean;
  calibreSyncMetadata?: boolean;
  calibreAddFormats?: boolean;
  calibreUser?: string;
  calibrePassword?: string;
  cbzFormat?: "webp" | "jpeg" | "avif";
  cbzQuality?: number;
  cbzMinSavings?: number;
  cbzMaxHeight?: number;
  allPages?: boolean;
  pdfPreset?: "screen" | "ebook" | "printer" | "prepress" | "lossless";
  pdfDpi?: number;
  pdfMinSize?: string;
  pdfMinSavings?: number;
  clean?: boolean;
}

/**
 * Concurrency queues used for parallel file inspection, order querying, and downloading.
 */
export interface Queues {
  fileCheck: Queue;
  orderInfo: Queue;
  downloads: Queue;
}

/**
 * Metadata for a resolved downloadable item.
 */
export interface DownloadInfo {
  date: Date;
  bundle: string;
  gameKey: string;
  name: string;
  publisher?: string;
  icon?: string | null;
  productUrl?: string;
  fileName: string;
  downloadPath: string;
  filePath: string;
  url: URL;
  webFilename?: string;
  subProductId?: string;
  entitlementId?: string;
  downloadKey?: string;
  sha1?: string;
  md5?: string;
  machineName: string;
  structName: string;
  file_size?: number;
  ruleOverrides?: DownloadRuleOverrides;
}
