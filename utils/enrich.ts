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

const OPENLIBRARY_BATCH_SIZE = 25;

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

function parseOpenLibraryBookRecord(
  cleanIsbn: string,
  book: Record<string, unknown>,
): EnrichedBookMetadata {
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

  return {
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
}

/**
 * Fetches book metadata for a batch of ISBNs in a single OpenLibrary API request
 * (`bibkeys=ISBN:a,ISBN:b,...`), checking SQLite `metadata_cache` first and
 * caching all resolved hits and misses permanently.
 */
export async function fetchOpenLibraryMetadataBatch(
  isbns: string[],
  stateStore?: LibraryStateStore,
  signal?: AbortSignal,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => fetchWithRetry(url, init, 2),
): Promise<
  Map<string, { data?: EnrichedBookMetadata; fromCache: boolean }>
> {
  const results = new Map<
    string,
    { data?: EnrichedBookMetadata; fromCache: boolean }
  >();
  const toFetch: string[] = [];
  const seen = new Set<string>();

  for (const raw of isbns) {
    const clean = raw.replace(/[^0-9Xx]/g, "").toUpperCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const cacheKey = `openlibrary:isbn:${clean}`;
    if (stateStore) {
      const cached = stateStore.getCachedMetadata(cacheKey);
      if (cached) {
        const payload = cached.payload as EnrichedBookMetadata & {
          notFound?: boolean;
        };
        results.set(clean, {
          data: payload.notFound ? undefined : payload,
          fromCache: true,
        });
        continue;
      }
    }
    toFetch.push(clean);
  }

  if (toFetch.length === 0) return results;

  const bibkeys = toFetch.map((isbn) => `ISBN:${isbn}`).join(",");
  const url = `https://openlibrary.org/api/books?bibkeys=${
    encodeURIComponent(bibkeys)
  }&jscmd=data&format=json`;
  const resp = await fetchFn(url, {
    headers: { "User-Agent": userAgent, Accept: "application/json" },
    signal,
  });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`OpenLibrary HTTP ${resp.status}`);
  }
  const json = await resp.json() as Record<string, Record<string, unknown>>;

  for (const cleanIsbn of toFetch) {
    const cacheKey = `openlibrary:isbn:${cleanIsbn}`;
    const book = json[`ISBN:${cleanIsbn}`];
    if (!book || typeof book !== "object") {
      stateStore?.setCachedMetadata(cacheKey, "openlibrary", {
        notFound: true,
      });
      results.set(cleanIsbn, { fromCache: false });
      continue;
    }
    const enriched = parseOpenLibraryBookRecord(cleanIsbn, book);
    stateStore?.setCachedMetadata(
      cacheKey,
      "openlibrary",
      enriched as unknown as Record<string, unknown>,
    );
    results.set(cleanIsbn, { data: enriched, fromCache: false });
  }

  return results;
}

/**
 * Fetches book metadata by ISBN from OpenLibrary's public JSON API (`bibkeys=ISBN:<isbn>`),
 * caching results permanently in `library.db`'s `metadata_cache` table.
 */
export async function fetchOpenLibraryMetadata(
  isbn: string,
  stateStore?: LibraryStateStore,
  signal?: AbortSignal,
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<{ data?: EnrichedBookMetadata; fromCache: boolean }> {
  const cleanIsbn = isbn.replace(/[^0-9Xx]/g, "").toUpperCase();
  if (!cleanIsbn) return { fromCache: false };
  const map = await fetchOpenLibraryMetadataBatch(
    [cleanIsbn],
    stateStore,
    signal,
    fetchFn,
  );
  return map.get(cleanIsbn) ?? { fromCache: false };
}

/**
 * Enriches local `.epub` books by scanning embedded ISBNs concurrently, querying
 * OpenLibrary in 25-ISBN batches (cached permanently in SQLite `metadata_cache`),
 * and updating `.opf` sidecars with real authors, publishers, publication dates,
 * descriptions, and genre tags — with live progress bar output.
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
  const presentEpubs = epubItems.filter((d) => {
    const st = statMap.get(d.filePath);
    return Boolean(st && st.isFile && st.size > 0);
  });
  const dryRun = Boolean(options.dryRun);

  if (!options.json) {
    progressLog(
      progress,
      `Scanning ${presentEpubs.length} local EPUB file(s) for embedded ISBNs...`,
    );
  }

  // Phase 1: Concurrently scan local EPUBs for embedded ISBNs
  const scanBar = progress && presentEpubs.length > 0 && !options.json
    ? progress.create(presentEpubs.length, 0, { file: "Scanning EPUB ISBNs" })
    : undefined;
  const isbnCandidates: Array<{ item: DownloadInfo; isbn: string }> = [];
  const scanConcurrency = Math.max(1, Math.min(options.hashParallel ?? 4, 8));
  let scanIdx = 0;

  const runScanWorker = async () => {
    while (scanIdx < presentEpubs.length && !signal?.aborted) {
      const item = presentEpubs[scanIdx++];
      try {
        const epubInfo = await readEpubEmbeddedInfo(item.filePath);
        if (epubInfo?.isbn) {
          isbnCandidates.push({
            item,
            isbn: epubInfo.isbn.replace(/[^0-9Xx]/g, "").toUpperCase(),
          });
        }
      } catch {
        // Skip unreadable EPUB
      } finally {
        scanBar?.increment(1, { file: item.fileName });
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(scanConcurrency, presentEpubs.length) },
      () => runScanWorker(),
    ),
  );
  if (scanBar && progress) progress.remove(scanBar);

  const withIsbn = isbnCandidates.length;
  let cacheHits = 0;
  let fetchedFromOpenLibrary = 0;
  let opfUpdated = 0;
  let notFound = 0;
  let failed = 0;

  if (!options.json) {
    progressLog(
      progress,
      `Found ${withIsbn} EPUB(s) with valid ISBNs — querying OpenLibrary in batches of ${OPENLIBRARY_BATCH_SIZE}...`,
    );
  }

  // Phase 2: Batch-fetch OpenLibrary metadata (25 ISBNs per request) & write .opf sidecars
  const enrichBar = progress && withIsbn > 0 && !options.json
    ? progress.create(withIsbn, 0, { file: "OpenLibrary Enrichment" })
    : undefined;

  for (
    let i = 0;
    i < isbnCandidates.length && !signal?.aborted;
    i += OPENLIBRARY_BATCH_SIZE
  ) {
    const batch = isbnCandidates.slice(i, i + OPENLIBRARY_BATCH_SIZE);
    const batchIsbns = batch.map((b) => b.isbn);
    let batchResults:
      | Map<string, { data?: EnrichedBookMetadata; fromCache: boolean }>
      | undefined;
    let madeNetworkCall = false;

    try {
      batchResults = await fetchOpenLibraryMetadataBatch(
        batchIsbns,
        stateStore,
        signal,
        fetchFn,
      );
      for (const entry of batchResults.values()) {
        if (!entry.fromCache) {
          madeNetworkCall = true;
          break;
        }
      }
    } catch (err) {
      if (signal?.aborted) break;
      failed += batch.length;
      progressLog(
        progress,
        yellow(
          `OpenLibrary batch lookup failed (${batch.length} ISBNs): ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
      );
      enrichBar?.increment(batch.length, {
        file: batch[batch.length - 1]?.item.fileName,
      });
      continue;
    }

    for (const { item, isbn } of batch) {
      if (signal?.aborted) break;
      const entry = batchResults.get(isbn);
      if (entry?.fromCache) {
        cacheHits++;
      } else {
        fetchedFromOpenLibrary++;
      }
      const data = entry?.data;
      if (!data) {
        notFound++;
        enrichBar?.increment(1, { file: item.fileName });
        continue;
      }

      if (dryRun) {
        progressLog(
          progress,
          `[Dry Run] Would enrich OPF for ${item.fileName} (ISBN ${isbn}: ${
            data.authors?.join(", ") || "unknown author"
          })`,
        );
        opfUpdated++;
        enrichBar?.increment(1, { file: item.fileName });
        continue;
      }

      try {
        await writeOpfSidecar(item, true, undefined, data);
        opfUpdated++;
        progressDebug(
          progress,
          `Enriched OPF metadata for ${item.fileName} via OpenLibrary (ISBN ${isbn})`,
        );
      } catch (err) {
        failed++;
        progressDebug(
          progress,
          `Failed updating OPF for ${item.fileName}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        enrichBar?.increment(1, { file: item.fileName });
      }
    }

    // Be polite to OpenLibrary's public API only when an actual network request was made
    if (
      madeNetworkCall &&
      !fetchFn &&
      i + OPENLIBRARY_BATCH_SIZE < isbnCandidates.length &&
      !signal?.aborted
    ) {
      await delay(350, { signal }).catch(() => {});
    }
  }
  if (enrichBar && progress) progress.remove(enrichBar);

  progress?.stop();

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
