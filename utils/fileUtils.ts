// Barrel module re-exporting modularized filesystem, metadata, sidecar,
// catalog reporting, OPDS server, deduplication, trash, and doctor utilities
// so existing imports continue working seamlessly.

export { getExtractedDirPath, isExtractableArchive } from "./archives.ts";
export {
  isChecksumCacheDirty,
  loadChecksumCache,
  readJsonFile,
  writeJsonFile,
  writeJsonFileSync,
} from "./fsStore.ts";
export {
  CHECKSUM_MANIFEST_FILES,
  collectFilesRecursive,
  deleteEmptyFolders,
  getAvailableDiskSpaceBytes,
  statFilesBatched,
  walkExistingFiles,
} from "./fsWalk.ts";
export { exportChecksumManifests, findAndDedupDuplicates } from "./dedup.ts";
export type {
  DuplicateFileEntry,
  DuplicateGroup,
  DuplicatesReport,
  ExportSumsResult,
} from "./dedup.ts";
export {
  extractEmbeddedCoverFromArchive,
  readAudioEmbeddedTags,
  readEpubEmbeddedInfo,
  readPdfEmbeddedInfo,
} from "./embeddedMetadata.ts";
export type {
  AudioEmbeddedTags,
  EpubEmbeddedInfo,
  PdfEmbeddedInfo,
} from "./embeddedMetadata.ts";
export {
  buildComicInfoXml,
  downloadCoverArt,
  generateAudioPlaylists,
  getCoverSidecarPath,
  writeComicInfoSidecar,
  writeExternalLinkSidecars,
  writeNfoSidecar,
  writeOpfSidecar,
  writeSeriesJsonSidecar,
} from "./sidecars.ts";
export { clean, pruneTrash, restoreTrash } from "./trashAndClean.ts";
export type { TrashManifestEntry } from "./trashAndClean.ts";
export {
  buildOpdsFeedXml,
  createOpdsHttpHandler,
  exportCatalog,
  getMimeTypeForFile,
  serveOpdsCatalog,
} from "./opdsServer.ts";
export type { OpdsServerControlOptions } from "./opdsServer.ts";
export {
  buildSearchResults,
  buildUnclaimedReport,
  bundleMatchesFilters,
  computeAndPrintDiff,
  extractUnredeemedKeyNames,
  isUnmigratedLegacyBundle,
  printBundleDetails,
  printBundlesList,
  printHumbleChoices,
  printLibraryStats,
  printRunSummary,
  printSearchResults,
  printUnclaimedReport,
} from "./reports.ts";
export type {
  BundleDetailItem,
  BundleDetailsReport,
  DiffReport,
  SearchResultEntry,
  UnclaimedReport,
} from "./reports.ts";
export { MOUNT_SENTINEL_FILE, runDoctorDiagnostics } from "./doctor.ts";
export type { DoctorCheckItem, DoctorReport } from "./doctor.ts";
