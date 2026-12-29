import { cyan, green, yellow } from "@std/fmt/colors";
import { delay } from "@std/async/delay";
import { userAgent } from "./constants.ts";
import { readEpubEmbeddedInfo } from "./embeddedMetadata.ts";
import { statFilesBatched } from "./fsWalk.ts";
import { fetchWithRetry } from "./httpClient.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import { writeOpfSidecar } from "./sidecars.ts";
import type { LibraryStateStore } from "./sqliteCatalog.ts";
import { DownloadInfo, Options } from "../types/general.ts";

export interface EnrichedBookMetadata {
  isbn?: string;
  title?: string;
  authors?: string[];
  publishers?: string[];
  publishDate?: string;
  description?: string;
  subjects?: string[];
}

export interface EnrichLibraryResult {
  scanned: number;
  withIsbn: number;
  cacheHits: number;
  fetchedFromOpenLibrary: number;
  opfUpdated: number;
  notFound: number;
  failed: number;
  dryRun: boolean;
}

/**
 * Fetches book metadata by ISBN from OpenLibrary's public JSON API (`bibkeys=ISBN:<isbn>`),
 * caching results permanently in `library.db`'s `metadata_cache` table.
 */
export async function fetchOpenLibraryMetadata(
  isbn: string,
  stateStore?: LibraryStateStore,
  signal?: AbortSignal,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => fetchWithRetry(url, init, 2),
): Promise<{ data?: EnrichedBookMetadata; fromCache: boolean }> {
  const cleanIsbn = isbn.replace(/[^0-9Xx]/g, "").toUpperCase();
  if (!cleanIsbn) return { fromCache: false };
  const cacheKey = `openlibrary:isbn:${cleanIsbn}`;

  if (stateStore) {
    const cached = stateStore.getCachedMetadata(cacheKey);
    if (cached) {
      const payload = cached.payload as EnrichedBookMetadata & {
        notFound?: boolean;
      };
      return {
        data: payload.notFound ? undefined : payload,
        fromCache: true,
      };
    }
  }

  const url =
    `https://openlibrary.org/api/books?bibkeys=ISBN:${cleanIsbn}&jscmd=data&format=json`;
  const resp = await fetchFn(url, {
    headers: { "User-Agent": userAgent, Accept: "application/json" },
    signal,
  });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`OpenLibrary HTTP ${resp.status}`);
  }
  const json = await resp.json() as Record<string, Record<string, unknown>>;
  const book = json[`ISBN:${cleanIsbn}`];
  if (!book || typeof book !== "object") {
    stateStore?.setCachedMetadata(cacheKey, "openlibrary", { notFound: true });
    return { fromCache: false };
  }

  const extractNames = (arr: unknown): string[] => {
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const entry of arr) {
      const name = typeof entry === "string"
        ? entry.trim()
        : typeof (entry as { name?: unknown })?.name === "string"
        ? (entry as { name: string }).name.trim()
        : "";
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  };

  const rawDesc = book.notes ?? book.subtitle ??
    (Array.isArray(book.excerpts)
      ? (book.excerpts[0] as { text?: string })?.text
      : undefined);
  const description = typeof rawDesc === "string"
    ? rawDesc.trim()
    : typeof (rawDesc as { value?: string })?.value === "string"
    ? (rawDesc as { value: string }).value.trim()
    : undefined;

  const enriched: EnrichedBookMetadata = {
    isbn: cleanIsbn,
    title: typeof book.title === "string" ? book.title.trim() : undefined,
    authors: extractNames(book.authors),
    publishers: extractNames(book.publishers),
    publishDate: typeof book.publish_date === "string"
      ? book.publish_date.trim()
      : undefined,
    description,
    subjects: extractNames(book.subjects).slice(0, 8),
  };

  stateStore?.setCachedMetadata(
    cacheKey,
    "openlibrary",
    enriched as unknown as Record<string, unknown>,
  );
  return { data: enriched, fromCache: false };
}

/**
 * Enriches local `.epub` books by extracting embedded ISBNs, querying OpenLibrary
 * (rate-limited, cached permanently in SQLite `metadata_cache`), and updating `.opf` sidecars
 * with real authors, publishers, publication dates, descriptions, and genre tags.
 */
export async function enrichLibraryMetadata(
  items: DownloadInfo[],
  options: Options,
  stateStore?: LibraryStateStore,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<EnrichLibraryResult> {
  const epubItems = items.filter((d) =>
    d.fileName.toLowerCase().endsWith(".epub")
  );
  const statMap = await statFilesBatched(epubItems.map((d) => d.filePath));
  const dryRun = Boolean(options.dryRun);

  let withIsbn = 0;
  let cacheHits = 0;
  let fetchedFromOpenLibrary = 0;
  let opfUpdated = 0;
  let notFound = 0;
  let failed = 0;

  for (const item of epubItems) {
    if (signal?.aborted) break;
    const st = statMap.get(item.filePath);
    if (!st || !st.isFile || st.size === 0) continue;

    const epubInfo = await readEpubEmbeddedInfo(item.filePath);
    if (!epubInfo?.isbn) continue;
    withIsbn++;

    try {
      const { data, fromCache } = await fetchOpenLibraryMetadata(
        epubInfo.isbn,
        stateStore,
        signal,
        fetchFn,
      );
      if (fromCache) {
        cacheHits++;
      } else {
        fetchedFromOpenLibrary++;
        // Be polite to OpenLibrary's public API (~3 req/sec)
        if (!fetchFn) {
          await delay(350, { signal }).catch(() => {});
        }
      }
      if (!data) {
        notFound++;
        continue;
      }

      if (dryRun) {
        progressLog(
          progress,
          `[Dry Run] Would enrich OPF for ${item.fileName} (ISBN ${epubInfo.isbn}: ${
            data.authors?.join(", ") || "unknown author"
          })`,
        );
        opfUpdated++;
        continue;
      }

      await writeOpfSidecar(item, true, undefined, data);
      opfUpdated++;
      progressDebug(
        progress,
        `Enriched OPF metadata for ${item.fileName} via OpenLibrary (ISBN ${epubInfo.isbn})`,
      );
    } catch (err) {
      if (signal?.aborted) break;
      failed++;
      progressDebug(
        progress,
        `Failed OpenLibrary lookup for ${item.fileName} (ISBN ${epubInfo.isbn}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  const result: EnrichLibraryResult = {
    scanned: epubItems.length,
    withIsbn,
    cacheHits,
    fetchedFromOpenLibrary,
    opfUpdated,
    notFound,
    failed,
    dryRun,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(
      `\n${cyan("=== Metadata Enrichment Summary (OpenLibrary) ===")}`,
    );
    console.log(`  EPUBs Scanned       : ${epubItems.length}`);
    console.log(`  With Valid ISBN     : ${withIsbn}`);
    console.log(`  SQLite Cache Hits   : ${cacheHits}`);
    console.log(`  OpenLibrary Fetches : ${fetchedFromOpenLibrary}`);
    console.log(
      `  ${dryRun ? "Would Update OPF    " : "OPF Sidecars Updated"}: ${
        green(String(opfUpdated))
      }`,
    );
    if (notFound > 0) console.log(`  Not Found           : ${notFound}`);
    if (failed > 0) {
      console.log(`  Failed              : ${yellow(String(failed))}`);
    }
    console.log("");
  }

  return result;
}
