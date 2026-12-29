import { yellow } from "@std/fmt/colors";
import { resolve } from "@std/path";
import { MultiBarWrapper, progressDebug } from "./progressWrapper.ts";
import {
  buildCanonicalIdentityCandidate,
  CanonicalIdentityCandidate,
  collectDuplicateHumanTitlesInBundle,
  extractMachineSequenceTag,
  formatSubproductDisambiguator,
  isCanonicalDuplicateCandidate,
  normalizeCanonicalPublisher,
  normalizeCanonicalTitle,
} from "./canonicalDedup.ts";
import {
  deriveSiblingQualifier,
  getTargetExtension,
  isComedyAudioDownload,
  isComedyVideoDownload,
  isNonEbookBonusStruct,
  isVideoCompanionStruct,
  resolveEbookStructFormat,
  resolveUrlExtension,
  selectAudioStructs,
  selectBestDedupEbookStructs,
  selectVideoStructs,
} from "./mediaSelectors.ts";
import {
  compileBundleRules,
  compileItemFilters,
  detectAudioFormat,
  detectVideoQuality,
  expandFormatPreferences,
  extractLastPathSegment,
  formatHumanFilename,
  getVideoQualityScore,
  isMigratedPlatformKey,
  normalizeAudioFormat,
  normalizeFormat,
  normalizeVideoQuality,
  resolveOutputTemplate,
  sanitizeFilename,
  sortDownloads,
} from "./generic.ts";
import { DEFAULT_AUDIO_FORMATS } from "./constants.ts";
import {
  Bundle,
  Download as BundleDownload,
  DownloadStruct,
  Platform,
  SubProduct,
} from "../types/bundle.ts";
import {
  BundleRule,
  DownloadInfo,
  DownloadRuleOverrides,
  Options,
  Totals,
} from "../types/general.ts";

export {
  extractMachineSequenceTag,
  isCanonicalDuplicateCandidate,
  normalizeCanonicalPublisher,
  normalizeCanonicalTitle,
  resolveUrlExtension,
  selectAudioStructs,
  selectVideoStructs,
};
export type { CanonicalIdentityCandidate };

/**
 * Safely constructs a `URL` for either a full `https://` URL or a raw relative
 * migrated filename (preserving `#` and `?` characters like `Issue #1.cbz`).
 */
export function toSafePlaceholderUrl(rawTargetUrl: string): URL {
  if (/^https?:\/\//i.test(rawTargetUrl)) {
    return new URL(rawTargetUrl);
  }
  const encoded = rawTargetUrl
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return new URL(encoded, "https://www.humblebundle.com/");
}

export function extractRuleOverrides(
  rule?: BundleRule,
): DownloadRuleOverrides | undefined {
  if (!rule) return undefined;
  const overrides: DownloadRuleOverrides = {};
  let hasAny = false;
  if (rule.opf !== undefined) {
    overrides.opf = rule.opf;
    hasAny = true;
  }
  if (rule.nfo !== undefined) {
    overrides.nfo = rule.nfo;
    hasAny = true;
  }
  if (rule.comicInfo !== undefined) {
    overrides.comicInfo = rule.comicInfo;
    hasAny = true;
  }
  if (rule.embedComicInfo !== undefined) {
    overrides.embedComicInfo = rule.embedComicInfo;
    hasAny = true;
  }
  if (rule.seriesJson !== undefined) {
    overrides.seriesJson = rule.seriesJson;
    hasAny = true;
  }
  if (rule.covers !== undefined) {
    overrides.covers = rule.covers;
    hasAny = true;
  }
  if (rule.extract !== undefined) {
    overrides.extract = rule.extract;
    hasAny = true;
  }
  return hasAny ? overrides : undefined;
}

/**
 * Constructs a DownloadInfo object for a given bundle subproduct and download structure.
 */
function createDownloadInfo(
  bundle: Bundle,
  subProduct: SubProduct,
  struct: DownloadStruct,
  options: Options,
  date: Date,
  sanitizedBundleName?: string,
  sanitizedProductName?: string,
  downloadKey?: string,
  disambiguateHumanExt = false,
  downloadPlatform?: string,
  preferStemQualifier = false,
  rule?: BundleRule,
  resolvedDownloadFolder?: string,
  crossPlatformSuffix?: string,
  forceFullStem = false,
): DownloadInfo {
  if (!struct.url) {
    throw new Error(
      "DownloadStruct.url is undefined, cannot create DownloadInfo.",
    );
  }
  const useTorrent = Boolean(options.torrent && struct.url.bittorrent);
  const rawTargetUrl = useTorrent ? struct.url.bittorrent! : struct.url.web;
  const url = toSafePlaceholderUrl(rawTargetUrl);
  let rawBaseName = extractLastPathSegment(rawTargetUrl);
  if (useTorrent && !rawBaseName.toLowerCase().endsWith(".torrent")) {
    rawBaseName = `${rawBaseName}.torrent`;
  }
  let resolvedExt: string;
  if (useTorrent) {
    resolvedExt = `${
      resolveUrlExtension(
        extractLastPathSegment(struct.url.web),
        struct.name,
      )
    }.torrent`;
  } else {
    resolvedExt = resolveUrlExtension(rawBaseName, struct.name);
  }

  const baseFolder = resolvedDownloadFolder ?? resolve(options.downloadFolder);
  const siblingPart = disambiguateHumanExt
    ? deriveSiblingQualifier(
      struct,
      rawBaseName,
      preferStemQualifier,
      forceFullStem,
    )
    : "";
  const humanSuffix = crossPlatformSuffix && siblingPart
    ? ` (${crossPlatformSuffix} - ${siblingPart})`
    : crossPlatformSuffix
    ? ` (${crossPlatformSuffix})`
    : siblingPart
    ? ` (${siblingPart})`
    : "";

  let fileName: string;
  let downloadPath: string;
  let filePath: string;

  const effectiveOutputTemplate = rule?.outputTemplate !== undefined
    ? rule.outputTemplate
    : options.outputTemplate;

  if (effectiveOutputTemplate) {
    const isoDate = isNaN(date.getTime())
      ? "0000-01-01"
      : date.toISOString().split("T")[0];
    // Preserve disambiguator suffix when template omits `{filename}` (e.g. `{bundle}/{product}.{ext}`)
    const templateUsesFilename = /\{filename\}/i.test(effectiveOutputTemplate);
    const productVar = !templateUsesFilename && humanSuffix
      ? `${subProduct.human_name}${humanSuffix}`
      : subProduct.human_name;
    const resolved = resolveOutputTemplate(
      baseFolder,
      effectiveOutputTemplate,
      {
        bundle: bundle.product.human_name,
        publisher: subProduct.payee?.human_name,
        product: productVar,
        format: struct.name
          ? normalizeFormat(struct.name)
          : resolvedExt.replace(/^\./, ""),
        ext: resolvedExt,
        year: isoDate.slice(0, 4),
        month: isoDate.slice(5, 7),
        day: isoDate.slice(8, 10),
        date: isoDate,
        gamekey: bundle.gamekey,
        platform: downloadPlatform,
        filename: options.humanFileNames
          ? formatHumanFilename(
            subProduct.human_name,
            resolvedExt,
            humanSuffix,
            "Unknown Product",
          )
          : rawBaseName,
      },
    );
    fileName = resolved.fileName;
    downloadPath = resolved.downloadPath;
    filePath = resolved.filePath;
  } else {
    if (options.humanFileNames) {
      fileName = formatHumanFilename(
        subProduct.human_name,
        resolvedExt,
        humanSuffix,
        "Unknown Product",
      );
    } else {
      fileName = sanitizeFilename(rawBaseName) || `file${resolvedExt}`;
    }
    const bundleDir = options.bundleFolders
      ? (sanitizedBundleName ?? sanitizeFilename(bundle.product.human_name))
      : "";
    const productDir = options.productFolders
      ? (sanitizedProductName ?? sanitizeFilename(subProduct.human_name))
      : "";
    downloadPath = resolve(baseFolder, bundleDir, productDir);
    filePath = resolve(downloadPath, fileName);
  }

  const ruleOverrides = extractRuleOverrides(rule);
  return {
    bundle: bundle.product.human_name,
    gameKey: bundle.gamekey,
    name: subProduct.human_name,
    publisher: subProduct.payee?.human_name,
    icon: subProduct.icon,
    productUrl: subProduct.url,
    machineName: subProduct.machine_name,
    entitlementId: subProduct.entitlement_id,
    downloadKey,
    fileName,
    downloadPath,
    filePath,
    url,
    webFilename: rawTargetUrl,
    sha1: struct.sha1,
    md5: struct.md5,
    structName: struct.name ?? fileName,
    date,
    file_size: struct.file_size,
    ...(ruleOverrides ? { ruleOverrides } : {}),
  };
}

interface SubproductGroupEntry extends CanonicalIdentityCandidate {
  machineKey: string;
  rank: number;
  score: number;
  date: Date;
  migrated: boolean;
  items: DownloadInfo[];
}

function buildSelectedDownloadInfos(
  bundle: Bundle,
  subProduct: SubProduct,
  download: BundleDownload,
  selectedStructs: DownloadStruct[],
  bundleDate: Date,
  options: Options,
  filters: ReturnType<typeof compileItemFilters>,
  sanitizedBundleName: string | undefined,
  sanitizedProductName: string | undefined,
  totals: Totals,
  rule?: BundleRule,
  resolvedDownloadFolder?: string,
  crossPlatformSharedExts?: ReadonlySet<string>,
  subproductSuffix?: string,
): { items: DownloadInfo[]; keptStructs: DownloadStruct[]; maxDate: Date } {
  const structMeta = options.humanFileNames
    ? new Map<
      DownloadStruct,
      { ext: string; rawBase: string; nameKey: string; qualifier?: string }
    >()
    : undefined;
  let sharedExts: Set<string> | undefined;
  let nameExtCounts: Map<string, number> | undefined;
  let qualifierCollisionExts: Set<string> | undefined;

  if (options.humanFileNames && structMeta) {
    const extCounts = new Map<string, number>();
    for (const s of selectedStructs) {
      if (!s.url?.web) continue;
      const useTorrent = Boolean(options.torrent && s.url.bittorrent);
      const ext = getTargetExtension(s, useTorrent);
      const rawTarget = useTorrent ? s.url.bittorrent! : s.url.web;
      const rawBase = extractLastPathSegment(rawTarget);
      const nameKey = `${ext}|${(s.name ?? "").trim().toLowerCase()}`;
      structMeta.set(s, { ext, rawBase, nameKey });
      extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
    }
    if (selectedStructs.length > 1) {
      sharedExts = new Set<string>();
      for (const [ext, count] of extCounts) {
        if (count > 1) sharedExts.add(ext);
      }
      if (sharedExts.size > 0) {
        nameExtCounts = new Map<string, number>();
        for (const meta of structMeta.values()) {
          if (!sharedExts.has(meta.ext)) continue;
          nameExtCounts.set(
            meta.nameKey,
            (nameExtCounts.get(meta.nameKey) ?? 0) + 1,
          );
        }
        const qCounts = new Map<string, number>();
        for (const [s, meta] of structMeta) {
          if (!sharedExts.has(meta.ext)) continue;
          const prefStem = (nameExtCounts.get(meta.nameKey) ?? 0) > 1;
          const q = deriveSiblingQualifier(s, meta.rawBase, prefStem)
            .toLowerCase();
          meta.qualifier = q;
          const qk = `${meta.ext}|${q}`;
          qCounts.set(qk, (qCounts.get(qk) ?? 0) + 1);
        }
        qualifierCollisionExts = new Set<string>();
        for (const [qk, c] of qCounts) {
          if (c > 1) qualifierCollisionExts.add(qk);
        }
      }
    }
  }

  const items: DownloadInfo[] = [];
  const keptStructs: DownloadStruct[] = [];
  let maxDate = bundleDate;

  for (const struct of selectedStructs) {
    if (!struct.url?.web) continue;
    if (!filters.matchesSize(struct.file_size)) continue;
    const parsedUpload = struct.uploaded_at
      ? new Date(struct.uploaded_at)
      : bundleDate;
    const uploadedAt = isNaN(parsedUpload.getTime())
      ? bundleDate
      : parsedUpload;
    const itemDate = isNaN(bundleDate.getTime()) || uploadedAt > bundleDate
      ? uploadedAt
      : bundleDate;
    if (!filters.matchesDate(itemDate)) continue;
    if (isNaN(maxDate.getTime()) || itemDate > maxDate) maxDate = itemDate;

    let disambiguate = false;
    let preferStem = false;
    let forceFullStem = false;
    let crossPlatformSuffix: string | undefined;
    if (options.humanFileNames && structMeta) {
      const meta = structMeta.get(struct);
      if (meta) {
        if (crossPlatformSharedExts?.has(meta.ext)) {
          crossPlatformSuffix = subproductSuffix
            ? `${subproductSuffix} - ${download.platform}`
            : download.platform;
        } else if (subproductSuffix) {
          crossPlatformSuffix = subproductSuffix;
        }
        if (sharedExts && sharedExts.has(meta.ext)) {
          disambiguate = true;
          if (nameExtCounts) {
            preferStem = (nameExtCounts.get(meta.nameKey) ?? 0) > 1;
          }
          if (
            qualifierCollisionExts &&
            qualifierCollisionExts.size > 0 &&
            meta.qualifier !== undefined
          ) {
            forceFullStem = qualifierCollisionExts.has(
              `${meta.ext}|${meta.qualifier}`,
            );
          }
        }
      }
    }

    totals.preFilteredDownloads++;
    keptStructs.push(struct);
    items.push(
      createDownloadInfo(
        bundle,
        subProduct,
        struct,
        options,
        itemDate,
        sanitizedBundleName,
        sanitizedProductName,
        download.machine_name,
        disambiguate,
        download.platform,
        preferStem,
        rule,
        resolvedDownloadFolder,
        crossPlatformSuffix,
        forceFullStem,
      ),
    );
  }

  return { items, keptStructs, maxDate };
}

function shouldReplaceDedupEntry(
  existing: SubproductGroupEntry | undefined,
  sameBundleSameRank: boolean,
  rank: number,
  score: number,
  maxDate: Date,
  candidateMigrated: boolean,
): boolean {
  if (!existing || sameBundleSameRank) return true;
  if (rank < existing.rank) return true;
  if (rank > existing.rank) return false;
  const isBetterMigration = candidateMigrated && !existing.migrated;
  const isWorseMigration = !candidateMigrated && existing.migrated;
  if (isBetterMigration) return true;
  if (isWorseMigration) return false;
  const maxMs = maxDate.getTime();
  const existingMs = existing.date.getTime();
  const datesEqual = maxMs === existingMs ||
    (isNaN(maxMs) && isNaN(existingMs));
  const isNewerDate = !isNaN(maxMs) &&
    (isNaN(existingMs) || maxMs > existingMs);
  if (isNewerDate) return true;
  return datesEqual && score > existing.score;
}

/**
 * Filters all downloadable items from bundles matching the chosen platforms and formats.
 * Applies cross-bundle filename, hash, and canonical-identity deduplication when enabled.
 */
export function filterBundles(
  bundles: Bundle[],
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
): DownloadInfo[] {
  progress.log(
    `${
      yellow(bundles.length.toString())
    } bundles containing downloadable items`,
  );
  const activeDownloads = new Set<DownloadInfo>();
  const byFilePath = new Map<string, DownloadInfo>();
  const byFileName = new Map<string, DownloadInfo>();
  const byHash = new Map<string, DownloadInfo>();
  const byCanonicalMedia = new Map<string, SubproductGroupEntry[]>();

  const formats = expandFormatPreferences(options.format ?? []);
  const defaultFormatRankMap = new Map<string, number>();
  formats.forEach((f, idx) => defaultFormatRankMap.set(f, idx));
  const platforms = options.platform ?? [];
  const platformRank = new Map<string, number>();
  platforms.forEach((p, idx) => platformRank.set(p, idx));
  const filters = compileItemFilters(options);
  const resolveRule = compileBundleRules(options.rules);
  const ruleFormatsCache = new Map<
    BundleRule,
    { formats: string[]; rankMap: Map<string, number> }
  >();
  const resolvedDownloadFolder = resolve(options.downloadFolder);

  for (const bundle of bundles) {
    if (!filters.matchesBundleKey(bundle.gamekey ?? "")) continue;
    const bundleDate = new Date(bundle.created);
    const sanitizedBundleName = !options.outputTemplate && options.bundleFolders
      ? sanitizeFilename(bundle.product.human_name)
      : undefined;
    const dupHumanTitlesInBundle = options.humanFileNames
      ? collectDuplicateHumanTitlesInBundle(bundle.subproducts)
      : undefined;

    for (const subProduct of bundle.subproducts) {
      if (
        !filters.matchesText(
          bundle.product.human_name,
          subProduct.human_name,
          subProduct.machine_name,
        ) ||
        !filters.matchesPublisher(subProduct.payee?.human_name)
      ) {
        continue;
      }
      const rule = resolveRule(
        bundle.product.human_name,
        subProduct.payee?.human_name,
        subProduct.human_name,
      );
      const effectiveDedup = rule?.dedup ?? options.dedup;
      let effectiveFormatRankMap = defaultFormatRankMap;
      if (rule?.format) {
        let cached = ruleFormatsCache.get(rule);
        if (!cached) {
          const fmts = expandFormatPreferences(rule.format);
          const rankMap = new Map<string, number>();
          fmts.forEach((f, idx) => rankMap.set(f, idx));
          cached = { formats: fmts, rankMap };
          ruleFormatsCache.set(rule, cached);
        }
        effectiveFormatRankMap = cached.rankMap;
      }
      const effectiveAudioFormats = rule?.audioFormat ??
        options.audioFormat ??
        DEFAULT_AUDIO_FORMATS;
      const effectiveVideoQuality = rule?.videoQuality ??
        options.videoQuality ??
        ["best"];

      const sanitizedProductTitle = sanitizeFilename(
        subProduct.human_name || "",
      );
      const sanitizedProductName =
        !options.outputTemplate && options.productFolders
          ? sanitizedProductTitle
          : undefined;
      const activeDownloadsList = subProduct.downloads.length <= 1
        ? subProduct.downloads.filter((d) => platformRank.has(d.platform))
        : subProduct.downloads
          .filter((d) => platformRank.has(d.platform))
          .sort((a, b) =>
            (platformRank.get(a.platform) ?? Infinity) -
            (platformRank.get(b.platform) ?? Infinity)
          );

      const crossPlatformSharedExts = new Set<string>();
      if (options.humanFileNames && activeDownloadsList.length > 1) {
        const extPlatforms = new Map<string, Set<string>>();
        for (const d of activeDownloadsList) {
          for (const s of d.download_struct) {
            if (!s.url?.web) continue;
            const ext = getTargetExtension(
              s,
              Boolean(options.torrent && s.url.bittorrent),
            );
            let pSet = extPlatforms.get(ext);
            if (!pSet) {
              pSet = new Set<string>();
              extPlatforms.set(ext, pSet);
            }
            pSet.add(d.platform);
          }
        }
        for (const [ext, pSet] of extPlatforms) {
          if (pSet.size > 1) crossPlatformSharedExts.add(ext);
        }
      }

      const subproductSuffix = dupHumanTitlesInBundle?.has(
          sanitizedProductTitle.toLowerCase(),
        )
        ? formatSubproductDisambiguator(subProduct.machine_name)
        : undefined;

      for (const download of activeDownloadsList) {
        const sizeFilteredStructs = download.download_struct.filter(
          (s) => s.url?.web && filters.matchesSize(s.file_size),
        );
        if (sizeFilteredStructs.length === 0) continue;
        let structsToAdd: DownloadStruct[] = [];
        let candidateRank = 0;

        if (download.platform === Platform.Ebook) {
          if (effectiveDedup) {
            structsToAdd = selectBestDedupEbookStructs(
              sizeFilteredStructs,
              (s) => {
                const fmt = resolveEbookStructFormat(s);
                return fmt
                  ? (effectiveFormatRankMap.get(fmt) ?? Infinity)
                  : Infinity;
              },
            );
          } else {
            const matched: Array<{ struct: DownloadStruct; rank: number }> = [];
            for (const s of sizeFilteredStructs) {
              const fmt = resolveEbookStructFormat(s);
              if (!fmt) continue;
              const rank = effectiveFormatRankMap.get(fmt);
              if (rank !== undefined) {
                matched.push({ struct: s, rank });
              }
            }
            if (matched.length > 0) {
              matched.sort((a, b) => a.rank - b.rank);
              structsToAdd = matched.map((m) => m.struct);
            }
          }
          // In `all` mode, only pass through genuinely non-ebook bonus attachments (e.g. code `.zip`/`.mp4`)
          // — NEVER dump rejected ebook formats (like PDF/MOBI when the user explicitly passed `-f epub`)!
          if (
            structsToAdd.length === 0 &&
            platforms.some((p) => p !== Platform.Ebook)
          ) {
            structsToAdd = sizeFilteredStructs.filter(isNonEbookBonusStruct);
          }
          if (structsToAdd.length > 0) {
            const fmt = resolveEbookStructFormat(structsToAdd[0]);
            candidateRank = fmt
              ? (effectiveFormatRankMap.get(fmt) ?? Infinity)
              : Infinity;
          }
        } else if (
          download.platform === Platform.Video ||
          isComedyVideoDownload(download)
        ) {
          structsToAdd = selectVideoStructs(
            sizeFilteredStructs,
            effectiveVideoQuality,
            effectiveDedup,
          );
        } else if (
          download.platform === Platform.Audio ||
          (download.platform === Platform.Comedy &&
            isComedyAudioDownload(download, true))
        ) {
          structsToAdd = selectAudioStructs(
            sizeFilteredStructs,
            effectiveAudioFormats,
            effectiveDedup,
          );
        } else {
          structsToAdd = sizeFilteredStructs;
        }

        if (structsToAdd.length === 0) continue;

        const { items: builtItems, maxDate } = buildSelectedDownloadInfos(
          bundle,
          subProduct,
          download,
          structsToAdd,
          bundleDate,
          options,
          filters,
          sanitizedBundleName,
          sanitizedProductName,
          totals,
          rule,
          resolvedDownloadFolder,
          crossPlatformSharedExts.size > 0
            ? crossPlatformSharedExts
            : undefined,
          subproductSuffix,
        );
        if (builtItems.length === 0) continue;

        const isCanonicalMediaPlatform = download.platform === Platform.Ebook ||
          download.platform === Platform.Audio ||
          download.platform === Platform.Video ||
          download.platform === Platform.Comedy;
        const canonicalCandidate = effectiveDedup && isCanonicalMediaPlatform
          ? buildCanonicalIdentityCandidate({
            gameKey: bundle.gamekey,
            bundleTitle: bundle.product.human_name,
            machineName: subProduct.machine_name || "",
            rawPublisher: subProduct.payee?.human_name || "",
            humanName: subProduct.human_name || "",
            platform: download.platform,
          })
          : undefined;

        let canonicalMatch: SubproductGroupEntry | undefined;
        if (canonicalCandidate?.canonicalTitle) {
          const bucket = byCanonicalMedia.get(
            canonicalCandidate.canonicalTitle,
          );
          if (bucket) {
            canonicalMatch = bucket.find((entry) =>
              isCanonicalDuplicateCandidate(entry, canonicalCandidate)
            );
          }
        }

        if (canonicalMatch && canonicalCandidate) {
          const wins = shouldReplaceDedupEntry(
            canonicalMatch,
            false,
            candidateRank,
            0,
            maxDate,
            Boolean(canonicalCandidate.migrated),
          );
          if (!wins) {
            progressDebug(
              progress,
              `Deduplicated re-issued edition "${subProduct.human_name}" (${bundle.product.human_name}) against "${
                canonicalMatch.items[0]?.name ?? subProduct.human_name
              }" (${canonicalMatch.bundleTitle})`,
            );
            continue;
          }
          // Evict losing lower-rank / legacy / older edition cleanly
          for (const oldItem of canonicalMatch.items) {
            activeDownloads.delete(oldItem);
            byFilePath.delete(oldItem.filePath.toLowerCase());
            if (!options.humanFileNames) {
              byFileName.delete(oldItem.fileName.toLowerCase());
            }
            if (oldItem.sha1) {
              byHash.delete(`sha1:${oldItem.sha1.toLowerCase()}`);
            }
            if (oldItem.md5) {
              byHash.delete(`md5:${oldItem.md5.toLowerCase()}`);
            }
          }
          const oldBucket = byCanonicalMedia.get(canonicalMatch.canonicalTitle);
          if (oldBucket) {
            const idx = oldBucket.indexOf(canonicalMatch);
            if (idx !== -1) oldBucket.splice(idx, 1);
            if (oldBucket.length === 0) {
              byCanonicalMedia.delete(canonicalMatch.canonicalTitle);
            }
          }
        }

        const keptItems: DownloadInfo[] = [];
        for (const downloadInfo of builtItems) {
          let duplicateSource: DownloadInfo | undefined;
          if (effectiveDedup) {
            if (!options.humanFileNames) {
              duplicateSource = byFileName.get(
                downloadInfo.fileName.toLowerCase(),
              );
            }
            if (!duplicateSource && downloadInfo.sha1) {
              duplicateSource = byHash.get(
                `sha1:${downloadInfo.sha1.toLowerCase()}`,
              );
            }
            if (!duplicateSource && downloadInfo.md5) {
              duplicateSource = byHash.get(
                `md5:${downloadInfo.md5.toLowerCase()}`,
              );
            }
          }

          if (!duplicateSource) {
            const existingPath = byFilePath.get(
              downloadInfo.filePath.toLowerCase(),
            );
            if (!existingPath) {
              activeDownloads.add(downloadInfo);
              keptItems.push(downloadInfo);
              byFilePath.set(
                downloadInfo.filePath.toLowerCase(),
                downloadInfo,
              );
              if (effectiveDedup) {
                if (!options.humanFileNames) {
                  byFileName.set(
                    downloadInfo.fileName.toLowerCase(),
                    downloadInfo,
                  );
                }
                if (downloadInfo.sha1) {
                  byHash.set(
                    `sha1:${downloadInfo.sha1.toLowerCase()}`,
                    downloadInfo,
                  );
                }
                if (downloadInfo.md5) {
                  byHash.set(
                    `md5:${downloadInfo.md5.toLowerCase()}`,
                    downloadInfo,
                  );
                }
              }
            } else {
              progressDebug(
                progress,
                `Potential duplicate purchase ${downloadInfo.fileName}, ${bundle.product.human_name}, ${existingPath.bundle}, ${existingPath.fileName}`,
              );
            }
          } else {
            progressDebug(
              progress,
              `Potential duplicate purchase ${downloadInfo.fileName}, ${bundle.product.human_name}, ${duplicateSource.bundle}, ${duplicateSource.fileName}`,
            );
          }
        }

        if (
          effectiveDedup &&
          canonicalCandidate?.canonicalTitle &&
          keptItems.length > 0
        ) {
          let bucket = byCanonicalMedia.get(canonicalCandidate.canonicalTitle);
          if (!bucket) {
            bucket = [];
            byCanonicalMedia.set(canonicalCandidate.canonicalTitle, bucket);
          }
          bucket.push({
            ...canonicalCandidate,
            machineKey: (subProduct.machine_name || "").toLowerCase(),
            rank: candidateRank,
            score: 0,
            date: maxDate,
            migrated: Boolean(canonicalCandidate.migrated),
            items: keptItems,
          });
        }
      }
    }
  }

  const downloads = Array.from(activeDownloads);
  totals.filteredDownloads = downloads.length;
  return sortDownloads(downloads, options.sort);
}

interface MediaFilterConfig {
  mediaLabel: string;
  isMatchingDownload: (download: BundleDownload) => boolean;
  selectStructs: (
    structs: DownloadStruct[],
    dedup?: boolean,
    rule?: BundleRule,
  ) => DownloadStruct[];
  rankAndScore: (
    selectedStructs: DownloadStruct[],
    rule?: BundleRule,
  ) => {
    rank: number;
    score: number;
  };
}

function filterMediaByPriority(
  bundles: Bundle[],
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
  config: MediaFilterConfig,
): DownloadInfo[] {
  const activeDownloads = new Set<DownloadInfo>();
  const byMachineName = new Map<string, SubproductGroupEntry>();
  const byCanonicalTitle = new Map<string, SubproductGroupEntry[]>();
  const byFilePath = new Map<string, DownloadInfo>();
  const byContentHash = new Map<string, DownloadInfo>();
  const filters = compileItemFilters(options);
  const resolveRule = compileBundleRules(options.rules);
  const resolvedDownloadFolder = resolve(options.downloadFolder);
  let matchingBundleCount = 0;

  for (const bundle of bundles) {
    let bundleHasMatch = false;
    if (!filters.matchesBundleKey(bundle.gamekey ?? "")) continue;
    const bundleDate = new Date(bundle.created);
    const sanitizedBundleName = !options.outputTemplate && options.bundleFolders
      ? sanitizeFilename(bundle.product.human_name)
      : undefined;
    const dupHumanTitlesInBundle = options.humanFileNames
      ? collectDuplicateHumanTitlesInBundle(
        bundle.subproducts.filter((sp) =>
          sp.downloads.some(config.isMatchingDownload)
        ),
      )
      : undefined;

    for (const subProduct of bundle.subproducts) {
      const matchingDownloads = subProduct.downloads.filter(
        config.isMatchingDownload,
      );
      if (matchingDownloads.length === 0) continue;
      if (
        !filters.matchesText(
          bundle.product.human_name,
          subProduct.human_name,
          subProduct.machine_name,
        ) ||
        !filters.matchesPublisher(subProduct.payee?.human_name)
      ) {
        continue;
      }
      const rule = resolveRule(
        bundle.product.human_name,
        subProduct.payee?.human_name,
        subProduct.human_name,
      );
      const effectiveDedup = rule?.dedup ?? options.dedup;
      const sanitizedProductTitle = sanitizeFilename(
        subProduct.human_name || "",
      );
      const sanitizedProductName =
        !options.outputTemplate && options.productFolders
          ? sanitizedProductTitle
          : undefined;
      const subproductSuffix = dupHumanTitlesInBundle?.has(
          sanitizedProductTitle.toLowerCase(),
        )
        ? formatSubproductDisambiguator(subProduct.machine_name)
        : undefined;

      for (const download of matchingDownloads) {
        const sizeFilteredStructs = download.download_struct.filter(
          (s) => s.url?.web && filters.matchesSize(s.file_size),
        );
        if (sizeFilteredStructs.length === 0) continue;
        const selectedStructs = config.selectStructs(
          sizeFilteredStructs,
          effectiveDedup,
          rule,
        );
        if (selectedStructs.length === 0) continue;

        const { items, keptStructs, maxDate } = buildSelectedDownloadInfos(
          bundle,
          subProduct,
          download,
          selectedStructs,
          bundleDate,
          options,
          filters,
          sanitizedBundleName,
          sanitizedProductName,
          totals,
          rule,
          resolvedDownloadFolder,
          undefined,
          subproductSuffix,
        );
        if (items.length === 0) continue;

        if (!bundleHasMatch) {
          bundleHasMatch = true;
          matchingBundleCount++;
        }

        const { rank, score } = config.rankAndScore(keptStructs, rule);
        const machineKey = (
          subProduct.machine_name ||
          subProduct.entitlement_id ||
          subProduct.human_name ||
          ""
        ).toLowerCase();
        const candidateIdentity = buildCanonicalIdentityCandidate({
          gameKey: bundle.gamekey,
          bundleTitle: bundle.product.human_name,
          machineName: subProduct.machine_name || "",
          rawPublisher: subProduct.payee?.human_name || "",
          humanName: subProduct.human_name || "",
        });
        const candidateMigrated = isMigratedPlatformKey(bundle.gamekey);

        let existing = effectiveDedup
          ? byMachineName.get(machineKey)
          : undefined;
        let matchedViaCanonical = false;
        if (effectiveDedup && !existing && candidateIdentity.canonicalTitle) {
          const bucket = byCanonicalTitle.get(candidateIdentity.canonicalTitle);
          if (bucket) {
            const match = bucket.find((entry) =>
              isCanonicalDuplicateCandidate(entry, candidateIdentity)
            );
            if (match) {
              existing = match;
              matchedViaCanonical = true;
            }
          }
        }

        const sameBundleSameRank = Boolean(
          existing &&
            !matchedViaCanonical &&
            existing.gameKey === bundle.gamekey &&
            rank === existing.rank,
        );
        const shouldUse = shouldReplaceDedupEntry(
          existing,
          sameBundleSameRank,
          rank,
          score,
          maxDate,
          candidateMigrated,
        );

        if (!shouldUse) {
          if (matchedViaCanonical && existing) {
            progressDebug(
              progress,
              `Deduplicated re-issued edition "${subProduct.human_name}" (${bundle.product.human_name}) against "${
                existing.items[0]?.name ?? subProduct.human_name
              }" (${existing.bundleTitle})`,
            );
          }
          continue;
        }

        if (existing && !sameBundleSameRank) {
          const existingPaths = new Set(
            existing.items.map((o) => o.filePath.toLowerCase()),
          );
          const existingHashes = new Set<string>();
          for (const o of existing.items) {
            if (o.sha1) existingHashes.add(`sha1:${o.sha1.toLowerCase()}`);
            if (o.md5) existingHashes.add(`md5:${o.md5.toLowerCase()}`);
          }
          const hasNonCollidingReplacement = items.some((item) => {
            const p = item.filePath.toLowerCase();
            if (!existingPaths.has(p) && byFilePath.has(p)) return false;
            if (effectiveDedup) {
              const s1 = item.sha1 ? `sha1:${item.sha1.toLowerCase()}` : "";
              const m5 = item.md5 ? `md5:${item.md5.toLowerCase()}` : "";
              if (s1 && !existingHashes.has(s1) && byContentHash.has(s1)) {
                return false;
              }
              if (m5 && !existingHashes.has(m5) && byContentHash.has(m5)) {
                return false;
              }
            }
            return true;
          });
          if (!hasNonCollidingReplacement) continue;
          for (const oldItem of existing.items) {
            activeDownloads.delete(oldItem);
            byFilePath.delete(oldItem.filePath.toLowerCase());
            if (oldItem.sha1) {
              byContentHash.delete(`sha1:${oldItem.sha1.toLowerCase()}`);
            }
            if (oldItem.md5) {
              byContentHash.delete(`md5:${oldItem.md5.toLowerCase()}`);
            }
          }
          byMachineName.delete(existing.machineKey);
          if (existing.canonicalTitle) {
            const oldBucket = byCanonicalTitle.get(existing.canonicalTitle);
            if (oldBucket) {
              const idx = oldBucket.indexOf(existing);
              if (idx !== -1) oldBucket.splice(idx, 1);
              if (oldBucket.length === 0) {
                byCanonicalTitle.delete(existing.canonicalTitle);
              }
            }
          }
          if (matchedViaCanonical) {
            progressDebug(
              progress,
              `Replaced earlier/lower-priority edition "${
                existing.items[0]?.name ?? subProduct.human_name
              }" (${existing.bundleTitle}) with "${subProduct.human_name}" (${bundle.product.human_name})`,
            );
          }
        }

        const keptItems: DownloadInfo[] = [];
        for (const item of items) {
          const pathKey = item.filePath.toLowerCase();
          const sha1Key = item.sha1 ? `sha1:${item.sha1.toLowerCase()}` : "";
          const md5Key = item.md5 ? `md5:${item.md5.toLowerCase()}` : "";
          const hashDup = effectiveDedup
            ? ((sha1Key ? byContentHash.get(sha1Key) : undefined) ??
              (md5Key ? byContentHash.get(md5Key) : undefined))
            : undefined;
          if (!byFilePath.has(pathKey) && !hashDup) {
            activeDownloads.add(item);
            byFilePath.set(pathKey, item);
            if (effectiveDedup) {
              if (sha1Key) byContentHash.set(sha1Key, item);
              if (md5Key) byContentHash.set(md5Key, item);
            }
            keptItems.push(item);
          } else {
            const duplicate = hashDup ?? byFilePath.get(pathKey);
            progressDebug(
              progress,
              `Potential duplicate purchase ${item.fileName}, ${bundle.product.human_name}, ${duplicate?.bundle}, ${duplicate?.fileName}`,
            );
          }
        }

        if (effectiveDedup && keptItems.length > 0) {
          if (sameBundleSameRank && existing) {
            existing.items.push(...keptItems);
            if (maxDate > existing.date) existing.date = maxDate;
            if (score > existing.score) existing.score = score;
          } else {
            const newEntry: SubproductGroupEntry = {
              ...candidateIdentity,
              machineKey,
              rank,
              score,
              date: maxDate,
              migrated: candidateMigrated,
              items: keptItems,
            };
            byMachineName.set(machineKey, newEntry);
            if (candidateIdentity.canonicalTitle) {
              let bucket = byCanonicalTitle.get(
                candidateIdentity.canonicalTitle,
              );
              if (!bucket) {
                bucket = [];
                byCanonicalTitle.set(candidateIdentity.canonicalTitle, bucket);
              }
              bucket.push(newEntry);
            }
          }
        }
      }
    }
  }

  progress.log(
    `${
      yellow(matchingBundleCount.toString())
    } bundles containing ${config.mediaLabel}`,
  );
  const downloads = Array.from(activeDownloads);
  totals.filteredDownloads = downloads.length;
  return sortDownloads(downloads, options.sort);
}

export function filterEbooks(
  bundles: Bundle[],
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
): DownloadInfo[] {
  const defaultFormats = expandFormatPreferences(options.format ?? []);
  const defaultRankMap = new Map<string, number>();
  defaultFormats.forEach((f, idx) => defaultRankMap.set(f, idx));
  const ruleFormatCache = new Map<
    BundleRule,
    { formats: string[]; rankMap: Map<string, number> }
  >();

  const getRuleFormats = (rule?: BundleRule) => {
    if (!rule?.format) {
      return { formats: defaultFormats, rankMap: defaultRankMap };
    }
    let cached = ruleFormatCache.get(rule);
    if (!cached) {
      const fmts = expandFormatPreferences(rule.format);
      const rankMap = new Map<string, number>();
      fmts.forEach((f, idx) => rankMap.set(f, idx));
      cached = { formats: fmts, rankMap };
      ruleFormatCache.set(rule, cached);
    }
    return cached;
  };

  const getStructRank = (s: DownloadStruct, rule?: BundleRule): number => {
    const fmt = resolveEbookStructFormat(s);
    if (!fmt) return Infinity;
    const { rankMap } = getRuleFormats(rule);
    return rankMap.get(fmt) ?? Infinity;
  };

  return filterMediaByPriority(bundles, options, totals, progress, {
    mediaLabel: "ebooks",
    isMatchingDownload: (d) => d.platform === Platform.Ebook,
    selectStructs: (structs, dedup, rule) => {
      if (dedup) {
        return selectBestDedupEbookStructs(
          structs,
          (s) => getStructRank(s, rule),
        );
      }
      const matched: { struct: DownloadStruct; rank: number }[] = [];
      for (const s of structs) {
        const rank = getStructRank(s, rule);
        if (rank !== Infinity) matched.push({ struct: s, rank });
      }
      if (matched.length === 0) return [];
      matched.sort((a, b) => a.rank - b.rank);
      return matched.map((m) => m.struct);
    },
    rankAndScore: (selectedStructs, rule) => ({
      rank: getStructRank(selectedStructs[0], rule),
      score: 0,
    }),
  });
}

export function filterAudio(
  bundles: Bundle[],
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
): DownloadInfo[] {
  const defaultAudioPrefs =
    (options.audioFormat && options.audioFormat.length > 0
      ? options.audioFormat
      : DEFAULT_AUDIO_FORMATS).map(normalizeAudioFormat);
  const ruleAudioCache = new Map<BundleRule, string[]>();
  const getAudioPrefs = (rule?: BundleRule): string[] => {
    if (!rule?.audioFormat) return defaultAudioPrefs;
    let cached = ruleAudioCache.get(rule);
    if (!cached) {
      cached = rule.audioFormat.map(normalizeAudioFormat);
      ruleAudioCache.set(rule, cached);
    }
    return cached;
  };

  return filterMediaByPriority(bundles, options, totals, progress, {
    mediaLabel: "audio",
    isMatchingDownload: (d) =>
      d.platform === Platform.Audio || isComedyAudioDownload(d),
    selectStructs: (structs, dedup, rule) =>
      selectAudioStructs(structs, getAudioPrefs(rule), dedup),
    rankAndScore: (selectedStructs, rule) => {
      const audioPrefs = getAudioPrefs(rule);
      let rank = Infinity;
      const untaggedFallbackRank = (() => {
        const mp3Idx = audioPrefs.indexOf("mp3");
        if (mp3Idx !== -1) return mp3Idx;
        const zipIdx = audioPrefs.indexOf("zip");
        return zipIdx !== -1 ? zipIdx : Infinity;
      })();
      for (const s of selectedStructs) {
        const det = detectAudioFormat(s.name, s.url?.web);
        const idx = det ? audioPrefs.indexOf(det) : untaggedFallbackRank;
        if (idx !== -1 && idx < rank) rank = idx;
      }
      return { rank, score: 0 };
    },
  });
}

export function filterVideos(
  bundles: Bundle[],
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
): DownloadInfo[] {
  const defaultVideoPrefs =
    (options.videoQuality && options.videoQuality.length > 0
      ? options.videoQuality
      : ["best"]).map(normalizeVideoQuality);
  const ruleVideoCache = new Map<BundleRule, string[]>();
  const getVideoPrefs = (rule?: BundleRule): string[] => {
    if (!rule?.videoQuality) return defaultVideoPrefs;
    let cached = ruleVideoCache.get(rule);
    if (!cached) {
      cached = rule.videoQuality.map(normalizeVideoQuality);
      ruleVideoCache.set(rule, cached);
    }
    return cached;
  };

  return filterMediaByPriority(bundles, options, totals, progress, {
    mediaLabel: "videos",
    isMatchingDownload: (d) =>
      d.platform === Platform.Video || isComedyVideoDownload(d),
    selectStructs: (structs, dedup, rule) =>
      selectVideoStructs(structs, getVideoPrefs(rule), dedup),
    rankAndScore: (selectedStructs, rule) => {
      const videoPrefs = getVideoPrefs(rule);
      const primarySelected = selectedStructs.find(
        (s) => !isVideoCompanionStruct(s),
      ) ?? selectedStructs[0];
      const fileBase = primarySelected.url?.web
        ? extractLastPathSegment(primarySelected.url.web)
        : "";
      const detectedQ = detectVideoQuality(
        `${primarySelected.name ?? ""} ${fileBase}`,
      );
      let rank = Infinity;
      for (let i = 0; i < videoPrefs.length; i++) {
        const pref = videoPrefs[i];
        if (
          pref === "best" ||
          pref === "worst" ||
          detectedQ === pref ||
          (pref === "hd" && (detectedQ === "1080p" || detectedQ === "720p")) ||
          (pref === "sd" && (detectedQ === "480p" || detectedQ === "360p"))
        ) {
          rank = i;
          break;
        }
      }
      const rawScore = getVideoQualityScore(
        primarySelected.file_size,
        undefined,
        undefined,
        detectedQ,
      );
      const score = videoPrefs[rank] === "worst" ? -rawScore : rawScore;
      return { rank, score };
    },
  });
}
