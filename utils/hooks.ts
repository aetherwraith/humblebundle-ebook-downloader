import { MultiBarWrapper, progressDebug } from "./progressWrapper.ts";
import {
  downloadCoverArt,
  writeComicInfoSidecar,
  writeNfoSidecar,
  writeOpfSidecar,
  writeSeriesJsonSidecar,
} from "./sidecars.ts";
import { DownloadInfo, Options } from "../types/general.ts";

const textDecoder = new TextDecoder();

function shellQuote(val: string): string {
  const safeVal = val.replace(/[\r\n]+/g, " ");
  if (Deno.build.os === "windows") {
    // Escape `%` (env expansion), `\"`, and trailing backslashes for `cmd /s /c`
    const escaped = safeVal
      .replaceAll("%", "%%")
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\+)$/, "$1$1");
    return `"${escaped}"`;
  }
  return `'${safeVal.replaceAll("'", "'\\''")}'`;
}

/**
 * Executes a user-configured shell hook (`--on-download` or `--post-sync`),
 * substituting template tokens with safely quoted values and exposing `HB_*` env vars.
 */
export async function runShellHook(
  template: string,
  vars: Record<string, string>,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const rendered = template.replace(
    /\{([a-zA-Z0-9_]+)\}/g,
    (match, key) => Object.hasOwn(vars, key) ? shellQuote(vars[key]) : match,
  );
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    env[`HB_${k.toUpperCase()}`] = v;
  }
  try {
    const isWin = Deno.build.os === "windows";
    const { success, code, stderr } = await new Deno.Command(
      isWin ? "cmd" : "sh",
      {
        args: isWin ? ["/s", "/c", rendered] : ["-c", rendered],
        env,
        stdin: "null",
        stdout: "null",
        stderr: "piped",
        signal,
      },
    ).output();
    if (!success) {
      const errText = textDecoder.decode(stderr).trim().slice(0, 300);
      progressDebug(
        progress,
        `Hook exited with code ${code}: ${rendered}${
          errText ? ` (${errText})` : ""
        }`,
      );
    }
    return success;
  } catch (err) {
    progressDebug(
      progress,
      `Hook execution failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * Generates configured post-download sidecars (cover art, OPF, NFO, ComicInfo.xml,
 * in-CBZ embedded ComicInfo.xml, and folder-level `series.json`), honoring per-bundle rule overrides.
 * Returns `{ cbzModified: true }` when `--embed-comic-info` mutated the `.cbz` archive in place.
 */
export async function applyPostDownloadSidecars(
  download: DownloadInfo,
  overwrite: boolean,
  options?: Options,
  signal?: AbortSignal,
): Promise<{ cbzModified: boolean }> {
  const wantCovers = download.ruleOverrides?.covers ?? options?.covers;
  const wantOpf = download.ruleOverrides?.opf ?? options?.opf;
  const wantNfo = download.ruleOverrides?.nfo ?? options?.nfo;
  const wantComicInfo = download.ruleOverrides?.comicInfo ?? options?.comicInfo;
  const wantEmbedComicInfo = download.ruleOverrides?.embedComicInfo ??
    options?.embedComicInfo;
  const wantSeriesJson = download.ruleOverrides?.seriesJson ??
    options?.seriesJson;

  // Run cover art first so `.opf` / `.nfo` can discover downloaded/extracted covers on first run
  if (wantCovers) {
    await downloadCoverArt(download, overwrite, signal).catch(() => {});
  }
  let cbzModified = false;
  const metadataTasks: Promise<unknown>[] = [];
  if (wantOpf) {
    metadataTasks.push(writeOpfSidecar(download, overwrite).catch(() => {}));
  }
  if (wantNfo) {
    metadataTasks.push(writeNfoSidecar(download, overwrite).catch(() => {}));
  }
  if (wantComicInfo || wantEmbedComicInfo) {
    metadataTasks.push(
      writeComicInfoSidecar(
        download,
        overwrite,
        Boolean(wantEmbedComicInfo),
        Boolean(wantComicInfo),
      ).then((res) => {
        if (res?.cbzModified) cbzModified = true;
      }).catch(() => {}),
    );
  }
  if (wantSeriesJson) {
    metadataTasks.push(
      writeSeriesJsonSidecar(download, false).catch(() => {}),
    );
  }
  if (metadataTasks.length > 0) {
    await Promise.all(metadataTasks);
  }
  return { cbzModified };
}
