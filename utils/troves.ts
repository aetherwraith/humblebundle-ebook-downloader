import { yellow } from "@std/fmt/colors";
import { basename, resolve } from "@std/path";
import { MultiBarWrapper } from "./progressWrapper.ts";
import {
  compileItemFilters,
  formatHumanFilename,
  resolveOutputTemplate,
  safeDecodeURIComponent,
  sanitizeFilename,
  sortDownloads,
} from "./generic.ts";
import { resolveUrlExtension } from "./orders.ts";

import { DownloadInfo, Options, Totals } from "../types/general.ts";
import { Trove } from "../types/trove.ts";

/**
 * Filters Humble Trove catalogue items by supported platforms and formats them
 * into DownloadInfo items. Signed download URLs are resolved lazily at download time
 * (via `webFilename`) to avoid unnecessary API calls for already-verified local files.
 *
 * @param troves Array of Trove catalog items
 * @param options Runtime options (platform, downloadFolder)
 * @param totals Statistics tracker
 * @param progress MultiBarWrapper progress logger
 * @returns Sorted array of DownloadInfo items
 */
const TROVE_SUFFIX_RE = /_trove$/i;

export function filterTroves(
  troves: Trove[],
  options: Options,
  totals: Totals,
  progress: MultiBarWrapper,
): DownloadInfo[] {
  progress.log(
    `${
      yellow(
        troves.length.toString(),
      )
    } bundles containing downloadable items`,
  );
  const downloads: DownloadInfo[] = [];
  const seenFilePaths = new Set<string>();

  const platforms = [...new Set(options.platform ?? [])];
  const filters = compileItemFilters(options);
  const resolvedDownloadFolder = resolve(options.downloadFolder);

  for (const trove of troves) {
    if (
      !filters.matchesBundleKey(trove.machine_name) ||
      !filters.matchesText(trove["human-name"], trove.machine_name)
    ) {
      continue;
    }

    const publisher = trove.publishers?.[0]?.["publisher-name"] ??
      trove.developers?.[0]?.["developer-name"];
    const sanitizedTroveName =
      options.outputTemplate || options.productFolders === false
        ? ""
        : sanitizeFilename(trove["human-name"]);
    const subProductId = trove.subProductId ??
      trove.machine_name.replace(TROVE_SUFFIX_RE, "");

    const downloadEntries = Object.entries(trove.downloads ?? {}).filter(
      ([, d]) => Boolean(d?.url?.web),
    );
    const entriesByPlatform = new Map<string, typeof downloadEntries>();
    for (const platform of platforms) {
      const matched = downloadEntries.filter(
        ([k]) => k === platform || k.startsWith(`${platform}_`),
      );
      if (matched.length > 0) {
        entriesByPlatform.set(platform, matched);
      }
    }
    const activePlatformCount = entriesByPlatform.size;

    for (const [platform, matchingEntries] of entriesByPlatform) {
      for (const [, download] of matchingEntries) {
        if (!download?.url?.web) continue;
        if (
          !filters.matchesSize(
            download.file_size > 0 ? download.file_size : undefined,
          )
        ) continue;

        const rawTimestamp = download.uploaded_at || download.timestamp ||
          trove["date-added"];
        const timestampMs = rawTimestamp
          ? (rawTimestamp < 1e11 ? rawTimestamp * 1000 : rawTimestamp)
          : 0;
        const itemDate = new Date(timestampMs);
        if (isNaN(itemDate.getTime())) continue;
        if (!filters.matchesDate(itemDate)) continue;

        const useTorrent = Boolean(options.torrent && download.url.bittorrent);
        const rawTargetUrl = useTorrent
          ? download.url.bittorrent!
          : download.url.web;
        const placeholderUrl = new URL(
          rawTargetUrl,
          "https://www.humblebundle.com/",
        );
        let rawBaseName = safeDecodeURIComponent(
          basename(placeholderUrl.pathname),
        );
        if (useTorrent && !rawBaseName.toLowerCase().endsWith(".torrent")) {
          rawBaseName = `${rawBaseName}.torrent`;
        }
        let ext: string;
        if (useTorrent) {
          const webUrl = new URL(
            download.url.web,
            "https://www.humblebundle.com/",
          );
          const webBase = safeDecodeURIComponent(basename(webUrl.pathname));
          ext = `${resolveUrlExtension(webBase, download.name)}.torrent`;
        } else {
          ext = resolveUrlExtension(rawBaseName, download.name);
        }

        const humanSuffix = activePlatformCount > 1
          ? (matchingEntries.length > 1 && download.name
            ? ` (${platform} - ${download.name})`
            : ` (${platform})`)
          : (matchingEntries.length > 1 && download.name
            ? ` (${download.name})`
            : "");
        let fileName: string;
        let downloadPath: string;
        let filePath: string;
        if (options.outputTemplate) {
          const isoDate = itemDate.toISOString().split("T")[0];
          const resolved = resolveOutputTemplate(
            resolvedDownloadFolder,
            options.outputTemplate,
            {
              bundle: trove["human-name"],
              publisher,
              product: trove["human-name"],
              format: platform,
              ext,
              year: itemDate.getUTCFullYear().toString(),
              month: isoDate.slice(5, 7),
              day: isoDate.slice(8, 10),
              date: isoDate,
              gamekey: trove.machine_name,
              platform,
              filename: options.humanFileNames
                ? formatHumanFilename(
                  trove["human-name"],
                  ext,
                  humanSuffix,
                  "trove_item",
                )
                : rawBaseName,
            },
          );
          fileName = resolved.fileName;
          downloadPath = resolved.downloadPath;
          filePath = resolved.filePath;
        } else {
          fileName = options.humanFileNames
            ? formatHumanFilename(
              trove["human-name"],
              ext,
              humanSuffix,
              "trove_item",
            )
            : (sanitizeFilename(rawBaseName) || `trove_item${ext}`);
          downloadPath = sanitizedTroveName
            ? resolve(resolvedDownloadFolder, sanitizedTroveName)
            : resolvedDownloadFolder;
          filePath = resolve(downloadPath, fileName);
        }

        const filePathLower = filePath.toLowerCase();
        if (seenFilePaths.has(filePathLower)) continue;
        seenFilePaths.add(filePathLower);

        totals.preFilteredDownloads++;
        downloads.push({
          bundle: trove["human-name"],
          gameKey: trove.machine_name,
          subProductId,
          name: trove["human-name"],
          publisher,
          icon: trove.image,
          machineName: download.machine_name,
          fileName,
          downloadPath,
          filePath,
          url: placeholderUrl,
          webFilename: rawTargetUrl,
          sha1: download.sha1,
          md5: download.md5,
          structName: download.name ?? fileName,
          date: itemDate,
          file_size: download.file_size,
        });
      }
    }
  }
  totals.filteredDownloads = downloads.length;
  return sortDownloads(downloads, options.sort);
}
