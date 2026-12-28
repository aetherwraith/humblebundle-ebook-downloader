import { yellow } from "@std/fmt/colors";
import { extname, resolve } from "@std/path";
import { MultiBarWrapper, progressDebug } from "./progressWrapper.ts";
import {
  compileBundleRules,
  compileItemFilters,
  COMPOUND_EXTENSIONS,
  detectAudioFormat,
  detectVideoQuality,
  expandFormatPreferences,
  extractLastPathSegment,
  formatHumanFilename,
  getVideoQualityScore,
  normalizeAudioFormat,
  normalizeFormat,
  normalizeVideoQuality,
  resolveOutputTemplate,
  sanitizeFilename,
  sortDownloads,
  stripFileExtension,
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

const VIDEO_COMPANION_RE =
  /\b(subtitles?|supplement|captions?)\b|[_-](subtitles?|supplement|captions?)(?:[_.-]|$)|\.(srt|vtt|ass|sub)$/i;
const VIDEO_MULTIPART_RE =
  /(?:^|[_.\s-])(part|disc|disk|vol(?:ume)?)\s*0*\d+(?:[_.\s-]|$)/i;
const VIDEO_FILE_EXT_RE = /\.(mp4|mkv|avi|mov|webm|m4v|mpg|mpeg|wmv|flv)$/i;

function isVideoCompanionStruct(s: DownloadStruct): boolean {
  const fileBase = s.url?.web ? extractLastPathSegment(s.url.web) : "";
  return VIDEO_COMPANION_RE.test(`${s.name ?? ""} ${fileBase}`);
}

/**
 * Filters a list of video `DownloadStruct`s according to the user's `videoQuality` preferences
 * (e.g. `["1080p", "best"]` -> picks 1080p if available, otherwise highest quality/largest file_size),
 * while preserving companion subtitle/supplement archives and multi-part course archives.
 *
 * @param structs DownloadStruct candidates on a video download
 * @param videoQualities Ordered array of quality preferences
 * @param dedup Whether to stop at the first matched preference tier (default true)
 * @returns Selected DownloadStruct array
 */
export function selectVideoStructs(
  structs: DownloadStruct[],
  videoQualities: string[],
  dedup = true,
): DownloadStruct[] {
  const validStructs = structs.filter((s) => Boolean(s.url?.web));
  if (validStructs.length === 0) return [];

  const preferences = videoQualities.length > 0
    ? videoQualities.map(normalizeVideoQuality)
    : ["best"];

  if (!dedup && preferences.length === 1 && preferences[0] === "best") {
    // When --no-dedup is used without specific quality filters, return all video structs
    return validStructs;
  }

  // Separate subtitle/course-supplement companion files in a single pass
  const companions: DownloadStruct[] = [];
  const primaryList: DownloadStruct[] = [];
  if (validStructs.length > 1) {
    for (const s of validStructs) {
      if (isVideoCompanionStruct(s)) {
        companions.push(s);
      } else {
        primaryList.push(s);
      }
    }
  }
  const primaryStructs = companions.length > 0 && primaryList.length > 0
    ? primaryList
    : validStructs;
  const activeCompanions = companions.length > 0 && primaryList.length > 0
    ? companions
    : [];

  // Pre-compute label, detected quality, and quality score once per primary struct
  const annotated = primaryStructs.map((struct) => {
    const fileBase = struct.url?.web
      ? extractLastPathSegment(struct.url.web)
      : "";
    const label = `${struct.name ?? ""} ${fileBase}`;
    const detected = detectVideoQuality(label);
    const score = getVideoQualityScore(
      struct.file_size,
      undefined,
      undefined,
      detected,
    );
    return { struct, label, detected, score };
  });

  // Preserve multi-part untagged archives (e.g. `course_part1.zip` + `course_part2.zip`)
  const anyHasResolution = annotated.some((a) => Boolean(a.detected));
  if (
    dedup &&
    !anyHasResolution &&
    annotated.length > 1 &&
    annotated.every((a) => VIDEO_MULTIPART_RE.test(a.label))
  ) {
    return [...primaryStructs, ...activeCompanions];
  }

  const matchesQuality = (
    detected: string | undefined,
    target: string,
  ): boolean => {
    if (detected === target) return true;
    if (target === "hd" && (detected === "1080p" || detected === "720p")) {
      return true;
    }
    if (target === "sd" && (detected === "480p" || detected === "360p")) {
      return true;
    }
    return false;
  };

  const getExtremeStructs = (mode: "best" | "worst"): DownloadStruct[] => {
    let best = annotated[0];
    for (let i = 1; i < annotated.length; i++) {
      const candidate = annotated[i];
      if (
        mode === "best"
          ? candidate.score > best.score
          : candidate.score < best.score
      ) {
        best = candidate;
      }
    }
    // Preserve multi-part courses sharing the winning resolution tier (e.g. Part1_1080p + Part2_1080p)
    const sameTier = annotated.filter((a) => a.detected === best.detected);
    if (
      sameTier.length > 1 &&
      sameTier.every((a) => VIDEO_MULTIPART_RE.test(a.label))
    ) {
      return sameTier.map((a) => a.struct);
    }
    return [best.struct];
  };

  const selected: DownloadStruct[] = [];
  const addedSet = new Set<DownloadStruct>();

  for (const pref of preferences) {
    let matched: DownloadStruct[] = [];
    if (pref === "best" || pref === "worst") {
      matched = getExtremeStructs(pref);
    } else {
      const candidates = annotated.filter((a) =>
        matchesQuality(a.detected, pref)
      );
      if (dedup && candidates.length > 1) {
        // Preserve multi-part courses sharing a resolution tag (e.g. Part1_1080p + Part2_1080p)
        if (candidates.every((c) => VIDEO_MULTIPART_RE.test(c.label))) {
          matched = candidates.map((c) => c.struct);
        } else {
          let best = candidates[0];
          for (let i = 1; i < candidates.length; i++) {
            if (candidates[i].score > best.score) best = candidates[i];
          }
          matched = [best.struct];
        }
      } else {
        matched = candidates.map((a) => a.struct);
      }
    }

    if (matched.length > 0) {
      for (const m of matched) {
        if (!addedSet.has(m)) {
          addedSet.add(m);
          selected.push(m);
        }
      }
      if (dedup) break;
    }
  }

  if (selected.length > 0) {
    for (const comp of activeCompanions) {
      if (!addedSet.has(comp)) {
        addedSet.add(comp);
        selected.push(comp);
      }
    }
  }

  return selected;
}

/**
 * Filters a list of audio `DownloadStruct`s according to the user's `audioFormat` preferences
 * (e.g. `["flac", "alac", "wav", "aiff", "m4b", "m4a", "aac", "ogg", "opus", "mp3"]`).
 * Recognizes codec tags in both `struct.name` (e.g. `"FLAC"`, `"MP3"`) and archive filenames
 * (e.g. `ost-flac.zip` vs `ost-mp3.zip`), while preserving single untagged soundtrack `.zip`s
 * and multi-album sibling files sharing the winning format (e.g. `Bound (MP3)` + `Rebound (MP3)`).
 */
export function selectAudioStructs(
  structs: DownloadStruct[],
  audioFormats: string[],
  dedup = true,
): DownloadStruct[] {
  const validStructs = structs.filter((s) => Boolean(s.url?.web));
  if (validStructs.length === 0) return [];

  const preferences =
    (audioFormats.length > 0 ? audioFormats : DEFAULT_AUDIO_FORMATS).map(
      normalizeAudioFormat,
    );

  if (!dedup) {
    const isDefaultList = preferences.length === DEFAULT_AUDIO_FORMATS.length &&
      preferences.every((p, i) => p === DEFAULT_AUDIO_FORMATS[i]);
    if (isDefaultList) return validStructs;
  }

  const detectedByStruct = new Map<DownloadStruct, string | undefined>();
  let anyTagged = false;
  let hasExplicitMp3 = false;
  for (const s of validStructs) {
    const det = detectAudioFormat(s.name, s.url?.web);
    detectedByStruct.set(s, det);
    if (det) {
      anyTagged = true;
      if (det === "mp3") hasExplicitMp3 = true;
    }
  }

  // If none of the structs carry codec tags (e.g. a single `ZIP:bastion_ost.zip`), keep all valid structs
  if (!anyTagged) {
    return validStructs;
  }

  const untagged = validStructs.filter((s) => !detectedByStruct.get(s));
  const selected: DownloadStruct[] = [];
  const added = new Set<DownloadStruct>();

  for (const pref of preferences) {
    let matched = validStructs.filter((s) => detectedByStruct.get(s) === pref);
    // On Humble, pairs like `[ost_flac.zip, ost.zip]` leave the standard MP3 archive untagged
    if (
      matched.length === 0 &&
      pref === "mp3" &&
      !hasExplicitMp3 &&
      untagged.length > 0
    ) {
      matched = untagged;
    }
    if (matched.length === 0 && pref === "zip" && untagged.length > 0) {
      matched = untagged;
    }

    if (matched.length > 0) {
      for (const m of matched) {
        if (!added.has(m)) {
          added.add(m);
          selected.push(m);
        }
      }
      if (dedup) break;
    }
  }

  if (selected.length === 0) {
    // Fallback if an item only offers formats outside the requested list (e.g. untagged .zip or only OGG when asking for FLAC)
    return untagged.length > 0 ? untagged : [validStructs[0]];
  }

  return selected;
}

function isComedyVideoDownload(download: BundleDownload): boolean {
  if (download.platform !== Platform.Comedy) return false;
  return download.download_struct.some((s) => {
    if (!s.url?.web) return false;
    const fileBase = extractLastPathSegment(s.url.web);
    if (VIDEO_FILE_EXT_RE.test(fileBase)) return true;
    return Boolean(detectVideoQuality(`${s.name ?? ""} ${fileBase}`));
  });
}

function isComedyAudioDownload(
  download: BundleDownload,
  knownNotVideo = false,
): boolean {
  if (download.platform !== Platform.Comedy) return false;
  if (!knownNotVideo && isComedyVideoDownload(download)) return false;
  return download.download_struct.some((s) => {
    if (!s.url?.web) return false;
    return Boolean(detectAudioFormat(s.name, s.url.web));
  });
}

const EBOOK_EXTENSIONS = new Set([
  ".cbz",
  ".cbr",
  ".cb7",
  ".cbt",
  ".cba",
  ".epub",
  ".pdf",
  ".mobi",
  ".prc",
  ".azw3",
]);

const EBOOK_MULTIPART_RE =
  /(?:^|[_.\s-])(part|disc|disk|book|chapter|vol(?:ume)?)\s*0*\d+(?:[_.\s.-]|$)/i;

function selectBestDedupEbookStructs(
  structs: DownloadStruct[],
  getRank: (s: DownloadStruct) => number,
): DownloadStruct[] {
  let bestStructs: DownloadStruct[] = [];
  let minRank = Infinity;
  for (const s of structs) {
    const rank = getRank(s);
    if (rank < minRank) {
      minRank = rank;
      bestStructs = [s];
    } else if (rank === minRank && minRank !== Infinity) {
      bestStructs.push(s);
    }
  }
  if (bestStructs.length <= 1) return bestStructs;
  // Keep all siblings only when every struct is explicitly a multi-part volume/part/book;
  // duplicate mirror structs (e.g. `.cbz` + `CBZ` of the same issue) collapse to one.
  const allMultipart = bestStructs.every((s) => {
    const fileBase = s.url?.web ? extractLastPathSegment(s.url.web) : "";
    return EBOOK_MULTIPART_RE.test(`${s.name ?? ""} ${fileBase}`);
  });
  return allMultipart ? bestStructs : [bestStructs[0]];
}

function resolveEbookStructFormat(struct: DownloadStruct): string | undefined {
  if (!struct.name || !struct.url?.web) return undefined;
  if (struct.name.trim().toLowerCase() === "download") {
    const fileBase = extractLastPathSegment(struct.url.web);
    const lowerBase = fileBase.toLowerCase();
    if (lowerBase.endsWith(".hd.pdf") || lowerBase.endsWith(".hq.pdf")) {
      return "pdf_hd";
    }
    const ext = extname(fileBase).toLowerCase();
    if (ext && !EBOOK_EXTENSIONS.has(ext)) {
      return undefined;
    }
    if (ext && EBOOK_EXTENSIONS.has(ext)) {
      return ext === ".prc" ? "mobi" : ext.slice(1);
    }
  }
  return normalizeFormat(struct.name);
}

/**
 * Extracts the true file extension from the download URL pathname,
 * preserving compound extensions (e.g. `.hd.pdf`, `.tar.gz`) and distinguishing
 * `PDF (HD)` (`pdf_hd`) from standard `.pdf` so they never collide under `--human-file-names`.
 */
export function resolveUrlExtension(
  rawBaseName: string,
  structName?: string,
): string {
  const lower = rawBaseName.toLowerCase();
  for (const compound of COMPOUND_EXTENSIONS) {
    if (lower.endsWith(compound)) {
      return rawBaseName.slice(-compound.length);
    }
  }

  const ext = extname(rawBaseName);
  if (
    ext.toLowerCase() === ".pdf" &&
    structName &&
    normalizeFormat(structName) === "pdf_hd"
  ) {
    return ".hd.pdf";
  }

  return ext;
}

function deriveSiblingQualifier(
  struct: DownloadStruct,
  rawBaseName: string,
  preferStem = false,
  forceFullStem = false,
): string {
  const stem = stripFileExtension(rawBaseName);
  if (forceFullStem) {
    return stem || (struct.name ?? "").trim();
  }
  const name = (struct.name ?? "").trim();
  if (
    !preferStem &&
    name &&
    !/^(zip|mp4|mkv|avi|mov|mp3|flac|wav|ogg|aac|download|other|\.?pdf|\.?epub|\.?cbz|\.?cbr|\.?cb7|\.?cbt|\.?cba|\.?mobi|\.?azw3)$/i
      .test(name)
  ) {
    return name;
  }
  const compMatch = stem.match(
    /(?:[_.\s-])((?:subtitles?|supplement|captions?|part\s*0*\d+|disc\s*0*\d+|disk\s*0*\d+|vol(?:ume)?\s*0*\d+|flac|alac|wav|aiff?|m4b|m4a|aac|ogg|opus|mp3|de|fr|es|jp)(?:[_.\s-]\d+)?)$/i,
  );
  if (compMatch?.[1]) return compMatch[1];
  return stem;
}

function getTargetExtension(
  struct: DownloadStruct,
  useTorrent: boolean,
): string {
  if (!struct.url?.web) return "";
  const baseExt = resolveUrlExtension(
    extractLastPathSegment(struct.url.web),
    struct.name,
  );
  return (useTorrent ? `${baseExt}.torrent` : baseExt).toLowerCase();
}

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
    const resolved = resolveOutputTemplate(
      baseFolder,
      effectiveOutputTemplate,
      {
        bundle: bundle.product.human_name,
        publisher: subProduct.payee?.human_name,
        product: subProduct.human_name,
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
      fileName = sanitizeFilename(rawBaseName) ||
        `file${resolvedExt}`;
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

/**
 * Filters all downloadable items from bundles matching the chosen platforms and formats.
 * Applies deduplication (by filename or hashes) when enabled.
 *
 * @param bundles Array of Humble Bundles
 * @param options Runtime options (platforms, formats, folders, dedup)
 * @param totals Statistics tracker
 * @param progress MultiBarWrapper progress logger
 * @returns Sorted array of DownloadInfo items
 */
export function filterBundles(
  bundles: Bundle[],
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
): DownloadInfo[] {
  progress.log(
    `${
      yellow(
        bundles.length.toString(),
      )
    } bundles containing downloadable items`,
  );
  const downloads: DownloadInfo[] = [];
  const byFilePath = new Map<string, DownloadInfo>();
  const byFileName = new Map<string, DownloadInfo>();
  const byHash = new Map<string, DownloadInfo>();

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

      const sanitizedProductName =
        !options.outputTemplate && options.productFolders
          ? sanitizeFilename(subProduct.human_name)
          : undefined;
      const activeDownloads = subProduct.downloads.length <= 1
        ? subProduct.downloads.filter((d) => platformRank.has(d.platform))
        : subProduct.downloads
          .filter((d) => platformRank.has(d.platform))
          .sort((a, b) =>
            (platformRank.get(a.platform) ?? Infinity) -
            (platformRank.get(b.platform) ?? Infinity)
          );
      // Only disambiguate cross-platform humanFileNames when 2+ platforms share an extension
      // (e.g. windows `.zip` and linux `.zip`, NOT `.mkv` + `.zip`).
      const crossPlatformSharedExts = new Set<string>();
      if (options.humanFileNames && activeDownloads.length > 1) {
        const extPlatforms = new Map<string, Set<string>>();
        for (const d of activeDownloads) {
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

      for (const download of activeDownloads) {
        const sizeFilteredStructs = download.download_struct.filter(
          (s) => s.url?.web && filters.matchesSize(s.file_size),
        );
        if (sizeFilteredStructs.length === 0) continue;
        let structsToAdd: DownloadStruct[] = [];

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
          // In `all` mode, if an item in `platform: "ebook"` had no ebook format match
          // (e.g., bonus .zip or .mp4 video attached to an ebook bundle), include it only if non-ebook platforms are also selected
          if (
            structsToAdd.length === 0 &&
            platforms.some((p) => p !== Platform.Ebook)
          ) {
            structsToAdd = sizeFilteredStructs;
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
          // Non-ebook/non-video/non-audio platforms (games, etc.) are added directly
          structsToAdd = sizeFilteredStructs;
        }

        const { items: builtItems } = buildSelectedDownloadInfos(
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
        );

        for (const downloadInfo of builtItems) {
          // Check for duplicates using Maps (supports single-hash items as well as dual-hash)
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
              downloads.push(downloadInfo);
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
      }
    }
  }

  totals.filteredDownloads = downloads.length;
  return sortDownloads(downloads, options.sort);
}

/**
 * Filters and prioritizes ebooks specifically (e.g. cbz -> epub -> pdf_hd -> pdf -> mobi).
 * Keeps the latest or highest-priority format per product.
 *
 * @param bundles Array of Humble Bundles
 * @param options Runtime options (formats, folders, dedup)
 * @param totals Statistics tracker
 * @param progress MultiBarWrapper progress logger
 * @returns Sorted array of DownloadInfo items
 */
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

interface SubproductGroupEntry {
  gameKey: string;
  rank: number;
  score: number;
  date: Date;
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
): { items: DownloadInfo[]; keptStructs: DownloadStruct[]; maxDate: Date } {
  // Pre-compute extension & filename segment once per struct when --human-file-names is enabled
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
          crossPlatformSuffix = download.platform;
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

/**
 * Shared implementation for filtering and deduplicating audio/video downloads
 * across bundles by preference rank, upload/purchase date, and quality score.
 */
function filterMediaByPriority(
  bundles: Bundle[],
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
  config: MediaFilterConfig,
): DownloadInfo[] {
  const activeDownloads = new Set<DownloadInfo>();
  const byMachineName = new Map<string, SubproductGroupEntry>();
  const byFilePath = new Map<string, DownloadInfo>();
  const byContentHash = new Map<string, DownloadInfo>();
  const filters = compileItemFilters(options);
  const resolveRule = compileBundleRules(options.rules);
  const resolvedDownloadFolder = resolve(options.downloadFolder);
  let matchingBundleCount = 0;

  for (const bundle of bundles) {
    let bundleHasMatch = false;
    const bundleMatchesKey = filters.matchesBundleKey(bundle.gamekey ?? "");
    if (!bundleMatchesKey) continue;
    const bundleDate = new Date(bundle.created);
    const sanitizedBundleName = !options.outputTemplate && options.bundleFolders
      ? sanitizeFilename(bundle.product.human_name)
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
      const sanitizedProductName =
        !options.outputTemplate && options.productFolders
          ? sanitizeFilename(subProduct.human_name)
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
        const existing = effectiveDedup
          ? byMachineName.get(machineKey)
          : undefined;
        const sameBundleSameRank = Boolean(
          existing &&
            existing.gameKey === bundle.gamekey &&
            rank === existing.rank,
        );
        const maxMs = maxDate.getTime();
        const existingMs = existing?.date.getTime() ?? NaN;
        const datesEqual = maxMs === existingMs ||
          (isNaN(maxMs) && isNaN(existingMs));
        const isNewerDate = !isNaN(maxMs) &&
          (isNaN(existingMs) || maxMs > existingMs);
        const shouldUse = !existing ||
          sameBundleSameRank ||
          rank < existing.rank ||
          (rank === existing.rank && isNewerDate) ||
          (rank === existing.rank && datesEqual && score > existing.score);

        if (!shouldUse) continue;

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
          byMachineName.delete(machineKey);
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
            byMachineName.set(machineKey, {
              gameKey: bundle.gamekey,
              rank,
              score,
              date: maxDate,
              items: keptItems,
            });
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

/**
 * Filters and prioritizes soundtracks, audiobooks, and comedy audio albums
 * according to `options.audioFormat` (defaulting to lossless `flac` -> `alac` -> `wav` -> ... -> `mp3`).
 */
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

/**
 * Filters and prioritizes videos (including video courses and stand-up comedy specials)
 * according to `options.videoQuality` (e.g. `["best"]` or `["1080p", "best"]`).
 */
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
