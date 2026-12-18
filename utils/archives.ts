import { resolve } from "@std/path";
import { ensureDirCached, forgetEnsuredDir } from "./fsStore.ts";
import { MultiBarWrapper } from "./progressWrapper.ts";

const EXTRACTABLE_ARCHIVE_RE = /\.(zip|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i;

/**
 * Checks whether a file path is an extractable archive (`.zip`, `.tar.gz`, `.tgz`, `.tar.bz2`, `.tar.xz`).
 */
export function isExtractableArchive(filePath: string): boolean {
  return EXTRACTABLE_ARCHIVE_RE.test(filePath);
}

/**
 * Returns the target directory path where an archive will be extracted.
 */
export function getExtractedDirPath(filePath: string): string {
  return resolve(filePath.replace(EXTRACTABLE_ARCHIVE_RE, ""));
}

export type ExtractArchiveResult = "extracted" | "already_exists" | "failed";

/**
 * Extracts a `.zip` or `.tar.*` / `.tgz` archive into `<downloadPath>/<archiveStem>/`
 * and distinguishes freshly extracted archives from already-existing directories.
 */
export async function extractArchiveDetailed(
  filePath: string,
  overwrite = false,
  progress?: MultiBarWrapper,
): Promise<ExtractArchiveResult> {
  if (!isExtractableArchive(filePath)) return "failed";
  const destDir = getExtractedDirPath(filePath);

  let dirExistedBefore = false;
  try {
    const st = await Deno.stat(destDir);
    if (!st.isDirectory) {
      return "failed";
    }
    if (!overwrite) return "already_exists";
    dirExistedBefore = true;
  } catch {
    // Directory does not exist yet
  }

  await ensureDirCached(destDir);
  const lower = filePath.toLowerCase();
  const cmd = lower.endsWith(".zip")
    ? new Deno.Command("unzip", {
      args: ["-q", "-o", resolve(filePath), "-d", destDir],
      stdout: "null",
      stderr: "null",
    })
    : new Deno.Command("tar", {
      args: ["-xf", resolve(filePath), "-C", destDir],
      stdout: "null",
      stderr: "null",
    });

  try {
    const { success } = await cmd.output();
    if (success) {
      progress?.debug?.(`Extracted archive: ${filePath} -> ${destDir}`);
      return "extracted";
    }
    if (!dirExistedBefore) {
      forgetEnsuredDir(destDir);
      await Deno.remove(destDir, { recursive: true }).catch(() => {});
    }
    return "failed";
  } catch {
    if (!dirExistedBefore) {
      forgetEnsuredDir(destDir);
      await Deno.remove(destDir, { recursive: true }).catch(() => {});
    }
    return "failed";
  }
}

/**
 * Extracts a `.zip` or `.tar.*` / `.tgz` archive into `<downloadPath>/<archiveStem>/`
 * if not already extracted. Returns `true` if extracted or already present.
 */
export async function extractArchive(
  filePath: string,
  overwrite = false,
  progress?: MultiBarWrapper,
): Promise<boolean> {
  const result = await extractArchiveDetailed(filePath, overwrite, progress);
  return result === "extracted" || result === "already_exists";
}
