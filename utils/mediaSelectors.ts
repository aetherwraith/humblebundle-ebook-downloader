import { extname } from "@std/path";
import { DEFAULT_AUDIO_FORMATS } from "./constants.ts";
import {
  COMPOUND_EXTENSIONS,
  detectAudioFormat,
  detectVideoQuality,
  extractLastPathSegment,
  getVideoQualityScore,
  normalizeAudioFormat,
  normalizeFormat,
  normalizeVideoQuality,
  stripFileExtension,
} from "./generic.ts";
import {
  Download as BundleDownload,
  DownloadStruct,
  Platform,
} from "../types/bundle.ts";

const VIDEO_COMPANION_RE =
  /\b(subtitles?|supplement|captions?)\b|[_-](subtitles?|supplement|captions?)(?:[_.-]|$)|\.(srt|vtt|ass|sub)$/i;
const VIDEO_MULTIPART_RE =
  /(?:^|[_.\s-])(part|disc|disk|vol(?:ume)?)\s*0*\d+(?:[_.\s-]|$)/i;
const VIDEO_FILE_EXT_RE = /\.(mp4|mkv|avi|mov|webm|m4v|mpg|mpeg|wmv|flv)$/i;

export const EBOOK_EXTENSIONS = new Set([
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

export const KNOWN_EBOOK_FORMATS = new Set([
  "cbz",
  "cbr",
  "cb7",
  "cbt",
  "cba",
  "epub",
  "pdf",
  "pdf_hd",
  "mobi",
  "prc",
  "azw3",
]);

const EBOOK_MULTIPART_RE =
  /(?:^|[_.\s-])(part|disc|disk|book|chapter|vol(?:ume)?)\s*0*\d+(?:[_.\s.-]|$)/i;

export function isVideoCompanionStruct(s: DownloadStruct): boolean {
  const fileBase = s.url?.web ? extractLastPathSegment(s.url.web) : "";
  return VIDEO_COMPANION_RE.test(`${s.name ?? ""} ${fileBase}`);
}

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
    return validStructs;
  }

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

  if (!anyTagged) {
    return validStructs;
  }

  const untagged = validStructs.filter((s) => !detectedByStruct.get(s));
  const selected: DownloadStruct[] = [];
  const added = new Set<DownloadStruct>();

  for (const pref of preferences) {
    let matched = validStructs.filter((s) => detectedByStruct.get(s) === pref);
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
    return untagged.length > 0 ? untagged : [validStructs[0]];
  }

  return selected;
}

export function isComedyVideoDownload(download: BundleDownload): boolean {
  if (download.platform !== Platform.Comedy) return false;
  return download.download_struct.some((s) => {
    if (!s.url?.web) return false;
    const fileBase = extractLastPathSegment(s.url.web);
    if (VIDEO_FILE_EXT_RE.test(fileBase)) return true;
    return Boolean(detectVideoQuality(`${s.name ?? ""} ${fileBase}`));
  });
}

export function isComedyAudioDownload(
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

export function selectBestDedupEbookStructs(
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
  const allMultipart = bestStructs.every((s) => {
    const fileBase = s.url?.web ? extractLastPathSegment(s.url.web) : "";
    return EBOOK_MULTIPART_RE.test(`${s.name ?? ""} ${fileBase}`);
  });
  return allMultipart ? bestStructs : [bestStructs[0]];
}

export function resolveEbookStructFormat(
  struct: DownloadStruct,
): string | undefined {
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
 * Returns true if a download struct is a non-ebook bonus attachment (e.g. `.zip` code archive
 * or `.mp4` bonus video) sitting inside a `platform: "ebook"` entry.
 */
export function isNonEbookBonusStruct(struct: DownloadStruct): boolean {
  const fmt = resolveEbookStructFormat(struct);
  if (fmt && KNOWN_EBOOK_FORMATS.has(fmt)) return false;
  if (struct.url?.web) {
    const ext = extname(extractLastPathSegment(struct.url.web)).toLowerCase();
    if (EBOOK_EXTENSIONS.has(ext)) return false;
  }
  return true;
}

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

export function deriveSiblingQualifier(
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

export function getTargetExtension(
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
