import { isMigratedPlatformKey, sanitizeFilename } from "./generic.ts";
import { SubProduct } from "../types/bundle.ts";

const GENERIC_NON_DEDUP_TITLE_RE =
  /\b(sampler|preview|catalog(?:ue)?|teaser|excerpt|bonus\s+content|extras?)\b/i;

const PUBLISHER_ALIASES: Record<string, string> = {
  "black library": "games workshop",
  "top cow": "image",
  "skybound": "image",
  "vertigo": "dc",
  "o reilly": "oreilly",
  "tordotcom": "tor",
};

const PUBLISHER_SUFFIX_RE =
  /\s+(?:entertainment|comics|publishing|publications|publishers|publisher|books|book|press|media|group|encore|productions|inc|llc|ltd|corp|co)$/;

/**
 * Normalizes a book/comic/media display title for cross-bundle deduplication while
 * preserving meaningful programming symbols (`C#`, `C++`, `F#`, `.NET`) and
 * unifying volume/issue/part numbering (`Vol. 01` == `Volume 1`, `#1` == `Issue 1`).
 */
export function normalizeCanonicalTitle(title?: string | null): string {
  if (!title) return "";
  let s = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  s = s.replace(/[\u2018\u2019'`]/g, "");
  // Preserve programming language symbols before stripping punctuation
  s = s.replace(/\bc\+\+(?=\W|$)/g, "cplusplus");
  s = s.replace(/\bc#(?=\W|$)/g, "csharp");
  s = s.replace(/\bf#(?=\W|$)/g, "fsharp");
  s = s.replace(/(?:^|\W)\.net(?=\W|$)/g, " dotnet ");
  s = s.replace(/\ba\+(?=\W|$)/g, "aplus");
  s = s.replace(/&/g, " and ");
  // Unify volume/issue/part/book numbering (always keeping a leading space for `#12` without space!)
  s = s.replace(/\bvol(?:ume)?\.?\s*0*(\d+)\b/g, " vol $1");
  s = s.replace(/(?:\bissue\s*|\bno\.?\s*|#)0*(\d+)\b/g, " issue $1");
  s = s.replace(/\bpart\.?\s*0*(\d+)\b/g, " part $1");
  s = s.replace(/\bbook\.?\s*0*(\d+)\b/g, " book $1");
  return s.replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Normalizes a publisher name for cross-bundle deduplication by stripping
 * bundle-inferred prefixes (`... by Dark Horse` / `... from Dark Horse`),
 * corporate/imprint suffixes (`Image Comics` -> `image`, `Titan Publishing Group` -> `titan`),
 * and mapping known Humble imprint aliases (`Black Library` -> `games workshop`, `Top Cow` -> `image`).
 */
export function normalizeCanonicalPublisher(publisher?: string | null): string {
  if (!publisher) return "";
  let s = publisher
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const byFromMatch = s.match(/\b(?:by|from)\s+(.+)$/);
  if (byFromMatch?.[1]) {
    s = byFromMatch[1];
  }
  s = s.replace(/[\u2018\u2019'`]/g, "");
  s = s.replace(/[^a-z0-9]+/g, " ").trim();
  s = s.replace(/^the\s+/, "");
  while (PUBLISHER_SUFFIX_RE.test(s)) {
    s = s.replace(PUBLISHER_SUFFIX_RE, "").trim();
  }
  return PUBLISHER_ALIASES[s] ?? s;
}

const MACHINE_SEQ_GLOBAL_RE =
  /(?:^|[_-])(vol(?:ume)?|issues?|part|book|disc|disk|ch(?:apter)?)[_-]?0*(\d+)(?=$|[_-])/g;

/**
 * Extracts all explicit volume/issue/part/book/chapter sequence tags from a `machine_name`
 * (e.g. `judgeanderson_thepsifiles_vol4` -> `vol:4`, `series_book1_vol2` -> `book:1|vol:2`)
 * so multi-volume subproducts sharing an omnibus display title are never merged.
 */
export function extractMachineSequenceTag(
  machineName?: string,
): string | undefined {
  if (!machineName) return undefined;
  const lower = machineName.toLowerCase();
  const tags: string[] = [];
  for (const m of lower.matchAll(MACHINE_SEQ_GLOBAL_RE)) {
    const kind = m[1].startsWith("vol")
      ? "vol"
      : m[1].startsWith("issue")
      ? "issue"
      : m[1].startsWith("ch")
      ? "ch"
      : m[1];
    tags.push(`${kind}:${m[2]}`);
  }
  return tags.length > 0 ? tags.join("|") : undefined;
}

export function extractMachineYearTag(
  machineName?: string,
): string | undefined {
  if (!machineName) return undefined;
  const m = machineName.match(/(?:^|[_-])((?:19|20)\d{2})(?:$|[_-])/);
  return m?.[1];
}

export function formatSubproductDisambiguator(machineName?: string): string {
  const seq = extractMachineSequenceTag(machineName);
  if (seq) {
    const first = seq.split("|")[0];
    const [kind, num] = first.split(":");
    const label = kind === "vol"
      ? "Vol"
      : kind === "issue"
      ? "Issue"
      : kind === "part"
      ? "Part"
      : kind === "book"
      ? "Book"
      : kind === "disc"
      ? "Disc"
      : kind === "disk"
      ? "Disk"
      : kind === "ch"
      ? "Ch"
      : kind;
    return `${label} ${num}`;
  }
  return sanitizeFilename(machineName || "") || "variant";
}

export function collectDuplicateHumanTitlesInBundle(
  subproducts: SubProduct[],
): Set<string> {
  const machinesByTitle = new Map<string, Set<string>>();
  for (const sp of subproducts) {
    const titleKey = sanitizeFilename(sp.human_name || "").toLowerCase();
    const machKey = (sp.machine_name || "").toLowerCase();
    if (!titleKey || !machKey) continue;
    let set = machinesByTitle.get(titleKey);
    if (!set) {
      set = new Set<string>();
      machinesByTitle.set(titleKey, set);
    }
    set.add(machKey);
  }
  const dupTitles = new Set<string>();
  for (const [titleKey, set] of machinesByTitle) {
    if (set.size > 1) dupTitles.add(titleKey);
  }
  return dupTitles;
}

function stripNonAlnumLower(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export interface CanonicalIdentityCandidate {
  gameKey: string;
  bundleTitle: string;
  machineName: string;
  rawPublisher: string;
  canonicalPublisher: string;
  canonicalTitle: string;
  machineSeq?: string;
  machineYear?: string;
  platform?: string;
  // Precomputed normalized fields to avoid repeated regex work on hot pair comparisons
  machAlnum?: string;
  pubWords?: string;
  pubWordsAlnum?: string;
  ctxWords?: string;
  migrated?: boolean;
}

export function buildCanonicalIdentityCandidate(params: {
  gameKey: string;
  bundleTitle: string;
  machineName: string;
  rawPublisher: string;
  humanName: string;
  platform?: string;
}): CanonicalIdentityCandidate {
  const pubWords = params.rawPublisher
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return {
    gameKey: params.gameKey,
    bundleTitle: params.bundleTitle,
    machineName: params.machineName,
    rawPublisher: params.rawPublisher,
    canonicalPublisher: normalizeCanonicalPublisher(params.rawPublisher),
    canonicalTitle: normalizeCanonicalTitle(params.humanName),
    machineSeq: extractMachineSequenceTag(params.machineName),
    machineYear: extractMachineYearTag(params.machineName),
    platform: params.platform,
    machAlnum: stripNonAlnumLower(params.machineName),
    pubWords,
    pubWordsAlnum: stripNonAlnumLower(pubWords),
    ctxWords: `${params.bundleTitle} ${params.machineName}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " "),
    migrated: isMigratedPlatformKey(params.gameKey),
  };
}

/**
 * Determines whether two items from different bundles with different `machine_name`s
 * represent the same canonical work while guarding against unrelated books sharing a title,
 * programming language variants (`C` vs `C#`), generic samplers, and multi-volume subproducts
 * sharing an omnibus display title.
 */
export function isCanonicalDuplicateCandidate(
  a: CanonicalIdentityCandidate,
  b: CanonicalIdentityCandidate,
): boolean {
  if (a.gameKey === b.gameKey) return false;
  if (a.platform && b.platform && a.platform !== b.platform) return false;
  if (!a.canonicalTitle || a.canonicalTitle.length < 3) return false;
  if (a.canonicalTitle !== b.canonicalTitle) return false;
  if (GENERIC_NON_DEDUP_TITLE_RE.test(a.canonicalTitle)) return false;

  if (a.machineSeq && b.machineSeq && a.machineSeq !== b.machineSeq) {
    return false;
  }
  // Also guard untagged base + tagged volume > 1 (e.g. `series` vs `series_vol2` sharing an omnibus title)
  if (Boolean(a.machineSeq) !== Boolean(b.machineSeq)) {
    const seqOnly = (a.machineSeq ?? b.machineSeq)!;
    const firstNum = Number(seqOnly.split("|")[0].split(":")[1]);
    if (Number.isFinite(firstNum) && firstNum > 1) {
      const strippedA = a.machineName.toLowerCase().replace(
        MACHINE_SEQ_GLOBAL_RE,
        "",
      );
      const strippedB = b.machineName.toLowerCase().replace(
        MACHINE_SEQ_GLOBAL_RE,
        "",
      );
      if (strippedA && strippedA === strippedB) {
        return false;
      }
    }
  }
  if (a.machineYear && b.machineYear && a.machineYear !== b.machineYear) {
    return false;
  }

  // Signal 1: Same normalized publisher / known imprint alias
  if (
    a.canonicalPublisher &&
    b.canonicalPublisher &&
    a.canonicalPublisher === b.canonicalPublisher
  ) {
    return true;
  }

  // Signal 2: Author-as-publisher cross-reference (common in 2012-2013 legacy orders)
  const machA = a.machAlnum ?? stripNonAlnumLower(a.machineName);
  const machB = b.machAlnum ?? stripNonAlnumLower(b.machineName);
  const machOverlap = machA.length >= 4 &&
    machB.length >= 4 &&
    (machA.includes(machB) || machB.includes(machA));
  if (machOverlap) {
    const pubWordsA = a.pubWords ??
      a.rawPublisher.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const pubWordsB = b.pubWords ??
      b.rawPublisher.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const ctxB = b.ctxWords ??
      `${b.bundleTitle} ${b.machineName}`.toLowerCase().replace(
        /[^a-z0-9]+/g,
        " ",
      );
    const ctxA = a.ctxWords ??
      `${a.bundleTitle} ${a.machineName}`.toLowerCase().replace(
        /[^a-z0-9]+/g,
        " ",
      );
    if (
      pubWordsA.length >= 6 &&
      pubWordsA.includes(" ") &&
      (ctxB.includes(pubWordsA) ||
        machB.includes(a.pubWordsAlnum ?? stripNonAlnumLower(pubWordsA)))
    ) {
      return true;
    }
    if (
      pubWordsB.length >= 6 &&
      pubWordsB.includes(" ") &&
      (ctxA.includes(pubWordsB) ||
        machA.includes(b.pubWordsAlnum ?? stripNonAlnumLower(pubWordsB)))
    ) {
      return true;
    }
  }

  return false;
}
