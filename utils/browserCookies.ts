import { DatabaseSync } from "node:sqlite";
import { basename, dirname, resolve } from "@std/path";
import { AuthError, SUPPORTED_BROWSERS } from "./constants.ts";
import {
  aggregateHumbleCookies,
  CookieExpiryInfo,
  CookieRecordInput,
  isHumbleDomain,
} from "./generic.ts";

export interface BrowserCookieSpec {
  browser: string;
  profile?: string;
}

export interface BrowserCookieResult {
  cookieHeader: string;
  expiry: CookieExpiryInfo;
  cookieCount: number;
  hasActiveAuthCookie: boolean;
  sourcePath: string;
}

const FIREFOX_FAMILY = new Set([
  "firefox",
  "librewolf",
  "waterfox",
  "floorp",
  "zen",
]);

const CHROMIUM_FAMILY = new Set([
  "chrome",
  "chromium",
  "brave",
  "edge",
  "vivaldi",
  "opera",
]);

const CHROMIUM_EPOCH_OFFSET_SEC = 11_644_473_600; // Seconds between 1601-01-01 and 1970-01-01
const CHROMIUM_PEANUTS_SALT = new TextEncoder().encode("saltysalt");
const CHROMIUM_AES_IV = new Uint8Array(16).fill(0x20); // 16 ASCII spaces

/**
 * Parses `--cookies-from-browser` values such as `"firefox"`, `"firefox:default-release"`,
 * `"chrome:Profile 1"`, or `"firefox:/path/to/cookies.sqlite"`.
 */
export function parseBrowserCookieSpec(spec: string): BrowserCookieSpec {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error(
      `Invalid --cookies-from-browser value (expected one of: ${
        SUPPORTED_BROWSERS.join(", ")
      })`,
    );
  }
  const colonIdx = trimmed.indexOf(":");
  const browser = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx))
    .trim()
    .toLowerCase();
  const profile = colonIdx === -1
    ? undefined
    : trimmed.slice(colonIdx + 1).trim() || undefined;

  if (!(SUPPORTED_BROWSERS as readonly string[]).includes(browser)) {
    throw new Error(
      `Unsupported browser "${browser}" for --cookies-from-browser. Supported browsers: ${
        SUPPORTED_BROWSERS.join(", ")
      }`,
    );
  }
  return { browser, profile };
}

export interface FirefoxProfileEntry {
  name?: string;
  path: string;
  isDefault: boolean;
  installDefault: boolean;
}

/**
 * Parses a Firefox `profiles.ini` file into ordered profile candidates.
 */
export function parseFirefoxProfilesIni(
  content: string,
  baseDir: string,
): FirefoxProfileEntry[] {
  const installDefaults = new Set<string>();
  const profiles: Array<{
    name?: string;
    rawPath?: string;
    isRelative: boolean;
    isDefault: boolean;
  }> = [];

  let currentSection = "";
  let currentProfile:
    | {
      name?: string;
      rawPath?: string;
      isRelative: boolean;
      isDefault: boolean;
    }
    | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      if (currentProfile?.rawPath) {
        profiles.push(currentProfile);
      }
      currentSection = line.slice(1, -1).trim();
      currentProfile = /^Profile/i.test(currentSection)
        ? { isRelative: true, isDefault: false }
        : undefined;
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();

    if (/^Install/i.test(currentSection) && key.toLowerCase() === "default") {
      if (val) installDefaults.add(val);
    } else if (currentProfile) {
      switch (key.toLowerCase()) {
        case "name":
          currentProfile.name = val;
          break;
        case "path":
          currentProfile.rawPath = val;
          break;
        case "isrelative":
          currentProfile.isRelative = val !== "0";
          break;
        case "default":
          currentProfile.isDefault = val === "1";
          break;
      }
    }
  }
  if (currentProfile?.rawPath) {
    profiles.push(currentProfile);
  }

  const entries: FirefoxProfileEntry[] = profiles
    .filter((p) => Boolean(p.rawPath))
    .map((p) => {
      const fullPath = p.isRelative
        ? resolve(baseDir, p.rawPath!)
        : resolve(p.rawPath!);
      return {
        name: p.name,
        path: fullPath,
        isDefault: p.isDefault,
        installDefault: installDefaults.has(p.rawPath!) ||
          installDefaults.has(fullPath),
      };
    });

  const score = (e: FirefoxProfileEntry): number => {
    if (e.installDefault) return 0;
    if (e.isDefault) return 1;
    const lower = `${e.name ?? ""} ${basename(e.path)}`.toLowerCase();
    if (lower.includes("default-release")) return 2;
    if (lower.includes("default")) return 3;
    return 4;
  };

  return entries.sort((a, b) => score(a) - score(b));
}

async function copySqliteWithSidecars(
  dbPath: string,
): Promise<{ tmpDir: string; tmpDbPath: string }> {
  const tmpDir = await Deno.makeTempDir({ prefix: "hb-browser-cookies-" });
  const baseName = basename(dbPath) || "cookies.sqlite";
  const tmpDbPath = resolve(tmpDir, baseName);
  try {
    await Deno.copyFile(dbPath, tmpDbPath);
    // Copy `-wal` and `-journal` (but intentionally skip `-shm` so SQLite cleanly
    // reconstructs the WAL index on our private read-write temp copy without SQLITE_READONLY_RECOVERY)
    for (const suffix of ["-wal", "-journal"]) {
      const sidecar = `${dbPath}${suffix}`;
      try {
        await Deno.copyFile(sidecar, `${tmpDbPath}${suffix}`);
      } catch {
        // Sidecar does not exist — normal for non-WAL or cleanly closed DBs
      }
    }
    return { tmpDir, tmpDbPath };
  } catch (err) {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    throw err;
  }
}

function buildCookieResult(
  rows: CookieRecordInput[],
  sourcePath: string,
  nowSec = Math.floor(Date.now() / 1000),
): BrowserCookieResult {
  const agg = aggregateHumbleCookies(rows, nowSec);
  return {
    cookieHeader: agg.cookieHeader,
    expiry: agg.expiry,
    cookieCount: agg.cookieCount,
    hasActiveAuthCookie: agg.hasActiveAuthCookie,
    sourcePath,
  };
}

/**
 * Reads Humble Bundle cookies from a Firefox-family `cookies.sqlite` database.
 */
export async function readFirefoxCookiesFromDb(
  dbPath: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<BrowserCookieResult> {
  const { tmpDir, tmpDbPath } = await copySqliteWithSidecars(dbPath);
  let db: DatabaseSync | undefined;
  try {
    // Open private temp copy read-write so WAL recovery succeeds on live Firefox profiles
    db = new DatabaseSync(tmpDbPath);
    const stmt = db.prepare(
      "SELECT host, name, value, expiry FROM moz_cookies WHERE host LIKE '%humblebundle.com'",
    );
    const dbRows = stmt.all() as Array<{
      host: string;
      name: string;
      value: string;
      expiry: number | bigint | null;
    }>;
    const rows: CookieRecordInput[] = dbRows.map((r) => {
      let exp = r.expiry !== null && r.expiry !== undefined
        ? Number(r.expiry)
        : undefined;
      if (exp !== undefined && exp > 1e12) {
        exp = Math.floor(exp / 1000);
      }
      return {
        host: String(r.host ?? ""),
        name: String(r.name ?? ""),
        value: String(r.value ?? ""),
        expiresSec: exp,
      };
    });
    return buildCookieResult(rows, dbPath, nowSec);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

function isPrintableCookieText(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

const derivedAesKeyCache = new Map<string, Promise<CryptoKey>>();

function getChromiumAesKey(
  password: string,
  iterations: number,
): Promise<CryptoKey> {
  const keyId = `${iterations}:${password}`;
  let cached = derivedAesKeyCache.get(keyId);
  if (!cached) {
    cached = (async () => {
      const keyMaterial = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(password),
        { name: "PBKDF2" },
        false,
        ["deriveKey"],
      );
      return await crypto.subtle.deriveKey(
        {
          name: "PBKDF2",
          salt: CHROMIUM_PEANUTS_SALT,
          iterations,
          hash: "SHA-1",
        },
        keyMaterial,
        { name: "AES-CBC", length: 128 },
        false,
        ["decrypt"],
      );
    })();
    if (derivedAesKeyCache.size > 16) derivedAesKeyCache.clear();
    derivedAesKeyCache.set(keyId, cached);
  }
  return cached;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Attempts to retrieve the Chromium Safe Storage password from the OS keyring
 * (`secret-tool` on Linux GNOME Keyring for `v11`, or `security` on macOS Keychain for `v10`).
 */
export async function lookupChromiumKeyringPassword(
  browser: string,
  os: string = Deno.build.os,
): Promise<string | undefined> {
  if (os === "darwin") {
    const serviceMap: Record<string, string> = {
      chrome: "Chrome Safe Storage",
      chromium: "Chromium Safe Storage",
      brave: "Brave Safe Storage",
      edge: "Microsoft Edge Safe Storage",
      vivaldi: "Vivaldi Safe Storage",
      opera: "Opera Safe Storage",
    };
    const service = serviceMap[browser] ?? "Chrome Safe Storage";
    try {
      const { success, stdout } = await new Deno.Command("security", {
        args: ["find-generic-password", "-w", "-s", service],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
        signal: AbortSignal.timeout(10_000),
      }).output();
      if (success) {
        const pw = new TextDecoder().decode(stdout).trim();
        if (pw) return pw;
      }
    } catch {
      // security CLI unavailable, denied, or timed out
    }
    return undefined;
  }

  if (os === "linux") {
    const appMap: Record<string, string[]> = {
      chrome: ["chrome", "google-chrome"],
      chromium: ["chromium"],
      brave: ["brave"],
      edge: ["microsoft-edge", "edge"],
      vivaldi: ["vivaldi"],
      opera: ["opera"],
    };
    const apps = appMap[browser] ?? [browser];
    for (const app of apps) {
      const argSets = [
        [
          "lookup",
          "xdg:schema",
          "chrome_libsecret_os_crypt_password_v2",
          "application",
          app,
        ],
        ["lookup", "application", app],
      ];
      for (const args of argSets) {
        try {
          const { success, stdout } = await new Deno.Command("secret-tool", {
            args,
            stdin: "null",
            stdout: "piped",
            stderr: "null",
            signal: AbortSignal.timeout(10_000),
          }).output();
          if (success) {
            const pw = new TextDecoder().decode(stdout).trim();
            if (pw) return pw;
          }
        } catch {
          // secret-tool unavailable or timed out
          return undefined;
        }
      }
    }
  }

  return undefined;
}

/**
 * Decrypts a Chromium `v10` or `v11` AES-128-CBC encrypted cookie blob.
 * Supports Linux `v10` (`"peanuts"`, 1 iter), Linux `v11` (GNOME Keyring password, 1 iter),
 * and macOS `v10` (Keychain password, 1003 iters).
 * On DB schema version >= 24, verifies `SHA-256(hostKey)` before stripping the 32-byte prefix
 * so pre-v24 cookies are never corrupted.
 */
export async function decryptChromiumCookieValue(
  encryptedValue: Uint8Array,
  password = "peanuts",
  dbMetaVersion = 0,
  opts?: {
    iterations?: number;
    expectedPrefix?: "v10" | "v11";
    hostKey?: string;
  },
): Promise<string | undefined> {
  if (!encryptedValue || encryptedValue.byteLength === 0) return "";
  if (encryptedValue.byteLength <= 3) return undefined;

  const prefix = new TextDecoder().decode(encryptedValue.subarray(0, 3));
  const allowedPrefix = opts?.expectedPrefix ?? "v10";
  if (prefix !== allowedPrefix) {
    return undefined;
  }

  const ciphertext = encryptedValue.subarray(3);
  if (ciphertext.byteLength === 0 || ciphertext.byteLength % 16 !== 0) {
    return undefined;
  }

  try {
    const iterations = opts?.iterations ?? 1;
    const aesKey = await getChromiumAesKey(password, iterations);
    const decryptedBuf = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: CHROMIUM_AES_IV },
      aesKey,
      new Uint8Array(ciphertext),
    );
    let decrypted = new Uint8Array(decryptedBuf);

    // Chromium DB schema >= 24 prepends SHA-256(host_key) (32 bytes) to the plaintext.
    // Verify the hash when hostKey is available so pre-v24 migrated cookies aren't truncated.
    if (dbMetaVersion >= 24 && decrypted.byteLength >= 32) {
      if (opts?.hostKey) {
        const expectedHash = new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(opts.hostKey),
          ),
        );
        if (bytesEqual(decrypted.subarray(0, 32), expectedHash)) {
          decrypted = decrypted.subarray(32);
        } else {
          // If the full buffer isn't valid printable UTF-8, strip the 32-byte prefix (e.g. test fixtures)
          let fullPrintable = false;
          try {
            const fullText = new TextDecoder("utf-8", { fatal: true }).decode(
              decrypted,
            );
            fullPrintable = isPrintableCookieText(fullText);
          } catch {
            fullPrintable = false;
          }
          if (!fullPrintable) {
            decrypted = decrypted.subarray(32);
          }
        }
      } else {
        decrypted = decrypted.subarray(32);
      }
    }

    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(decrypted);
    if (!isPrintableCookieText(decoded)) {
      return undefined;
    }
    return decoded;
  } catch {
    return undefined;
  }
}

/**
 * Reads Humble Bundle cookies from a Chromium-family `Cookies` SQLite database.
 */
export async function readChromiumCookiesFromDb(
  dbPath: string,
  nowSec = Math.floor(Date.now() / 1000),
  password = "peanuts",
  opts?: {
    browser?: string;
    os?: string;
    keyringPassword?: string;
  },
): Promise<BrowserCookieResult> {
  const { tmpDir, tmpDbPath } = await copySqliteWithSidecars(dbPath);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(tmpDbPath);
    let dbMetaVersion = 0;
    try {
      const metaRow = db.prepare(
        "SELECT value FROM meta WHERE key = 'version'",
      ).get() as { value?: string | number } | undefined;
      if (metaRow?.value !== undefined) {
        const parsed = Number(metaRow.value);
        if (Number.isFinite(parsed)) dbMetaVersion = parsed;
      }
    } catch {
      // Minimal DB without `meta` table
    }

    const stmt = db.prepare(
      "SELECT host_key, name, value, encrypted_value, CAST(expires_utc / 1000000 AS INTEGER) AS expires_chromium_sec FROM cookies WHERE host_key LIKE '%humblebundle.com'",
    );
    const dbRows = stmt.all() as Array<{
      host_key: string;
      name: string;
      value: string | null;
      encrypted_value: Uint8Array | null;
      expires_chromium_sec: number | bigint | null;
    }>;

    const rows: CookieRecordInput[] = [];
    let encryptedFailures = 0;
    let keyringLookedUp = opts?.keyringPassword !== undefined;
    let keyringPw = opts?.keyringPassword;
    const os = opts?.os ?? Deno.build.os;

    const getKeyringPassword = async (): Promise<string | undefined> => {
      if (keyringLookedUp) return keyringPw;
      keyringLookedUp = true;
      if (opts?.browser) {
        keyringPw = await lookupChromiumKeyringPassword(opts.browser, os);
      }
      return keyringPw;
    };

    for (const r of dbRows) {
      const host = String(r.host_key ?? "");
      if (!isHumbleDomain(host)) continue;
      let val = typeof r.value === "string" ? r.value : "";
      if (!val && r.encrypted_value && r.encrypted_value.byteLength > 0) {
        const blob = r.encrypted_value;
        const prefix = blob.byteLength >= 3
          ? new TextDecoder().decode(blob.subarray(0, 3))
          : "";
        let decrypted: string | undefined;
        if (prefix === "v10") {
          if (os === "darwin") {
            const macPw = await getKeyringPassword();
            if (macPw) {
              decrypted = await decryptChromiumCookieValue(
                blob,
                macPw,
                dbMetaVersion,
                { iterations: 1003, expectedPrefix: "v10", hostKey: host },
              );
            }
          }
          if (decrypted === undefined) {
            decrypted = await decryptChromiumCookieValue(
              blob,
              password,
              dbMetaVersion,
              { iterations: 1, expectedPrefix: "v10", hostKey: host },
            );
          }
        } else if (prefix === "v11" && os === "linux") {
          const linuxPw = await getKeyringPassword();
          if (linuxPw) {
            decrypted = await decryptChromiumCookieValue(
              blob,
              linuxPw,
              dbMetaVersion,
              { iterations: 1, expectedPrefix: "v11", hostKey: host },
            );
          }
        }

        if (decrypted !== undefined) {
          val = decrypted;
        } else {
          encryptedFailures++;
          continue;
        }
      }
      if (!val) continue;

      let expiresSec: number | undefined;
      if (
        r.expires_chromium_sec !== null &&
        r.expires_chromium_sec !== undefined
      ) {
        const rawSec = Number(r.expires_chromium_sec);
        if (Number.isFinite(rawSec) && rawSec > 0) {
          // Pre-1970 Chromium timestamps yield negative Unix seconds (expired, NOT session cookies!)
          expiresSec = Math.max(
            1,
            Math.floor(rawSec - CHROMIUM_EPOCH_OFFSET_SEC),
          );
        }
      }
      rows.push({
        host,
        name: String(r.name ?? ""),
        value: val,
        expiresSec,
      });
    }

    const result = buildCookieResult(rows, dbPath, nowSec);
    if (!result.hasActiveAuthCookie && encryptedFailures > 0) {
      throw new AuthError(
        `Found ${encryptedFailures} encrypted Humble Bundle cookie(s) in "${dbPath}", but this browser profile uses OS keyring/Keychain/DPAPI encryption that could not be decrypted automatically. Use "--cookies-from-browser firefox" or export a Netscape cookies.txt file instead.`,
      );
    }
    return result;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

function getFirefoxBaseDirs(
  browser: string,
  env: Record<string, string | undefined>,
  os: string,
): string[] {
  const home = env.HOME || env.USERPROFILE || "";
  if (!home && os !== "windows") return [];

  if (os === "darwin") {
    const appSupport = resolve(home, "Library", "Application Support");
    switch (browser) {
      case "firefox":
        return [resolve(appSupport, "Firefox")];
      case "librewolf":
        return [resolve(appSupport, "LibreWolf")];
      case "waterfox":
        return [resolve(appSupport, "Waterfox")];
      case "floorp":
        return [resolve(appSupport, "Floorp")];
      case "zen":
        return [resolve(appSupport, "zen")];
      default:
        return [];
    }
  }

  if (os === "windows") {
    const appData = env.APPDATA ||
      (home ? resolve(home, "AppData", "Roaming") : "");
    if (!appData) return [];
    switch (browser) {
      case "firefox":
        return [resolve(appData, "Mozilla", "Firefox")];
      case "librewolf":
        return [resolve(appData, "librewolf")];
      case "waterfox":
        return [resolve(appData, "Waterfox")];
      case "floorp":
        return [resolve(appData, "Floorp")];
      case "zen":
        return [resolve(appData, "zen")];
      default:
        return [];
    }
  }

  switch (browser) {
    case "firefox":
      return [
        resolve(home, ".mozilla", "firefox"),
        resolve(home, "snap", "firefox", "common", ".mozilla", "firefox"),
        resolve(
          home,
          ".var",
          "app",
          "org.mozilla.firefox",
          ".mozilla",
          "firefox",
        ),
      ];
    case "librewolf":
      return [
        resolve(home, ".librewolf"),
        resolve(
          home,
          ".var",
          "app",
          "io.gitlab.librewolf-community",
          ".librewolf",
        ),
      ];
    case "waterfox":
      return [
        resolve(home, ".waterfox"),
        resolve(
          home,
          ".var",
          "app",
          "net.waterfox.waterfox",
          ".waterfox",
        ),
      ];
    case "floorp":
      return [
        resolve(home, ".floorp"),
        resolve(home, ".var", "app", "one.ablaze.floorp", ".floorp"),
      ];
    case "zen":
      return [
        resolve(home, ".zen"),
        resolve(home, ".var", "app", "app.zen_browser.zen", ".zen"),
      ];
    default:
      return [];
  }
}

function getChromiumUserDataDirs(
  browser: string,
  env: Record<string, string | undefined>,
  os: string,
): string[] {
  const home = env.HOME || env.USERPROFILE || "";
  if (!home && os !== "windows") return [];

  if (os === "darwin") {
    const appSupport = resolve(home, "Library", "Application Support");
    switch (browser) {
      case "chrome":
        return [resolve(appSupport, "Google", "Chrome")];
      case "chromium":
        return [resolve(appSupport, "Chromium")];
      case "brave":
        return [resolve(appSupport, "BraveSoftware", "Brave-Browser")];
      case "edge":
        return [resolve(appSupport, "Microsoft Edge")];
      case "vivaldi":
        return [resolve(appSupport, "Vivaldi")];
      case "opera":
        return [resolve(appSupport, "com.operasoftware.Opera")];
      default:
        return [];
    }
  }

  if (os === "windows") {
    const localAppData = env.LOCALAPPDATA ||
      (home ? resolve(home, "AppData", "Local") : "");
    const appData = env.APPDATA ||
      (home ? resolve(home, "AppData", "Roaming") : "");
    switch (browser) {
      case "chrome":
        return localAppData
          ? [resolve(localAppData, "Google", "Chrome", "User Data")]
          : [];
      case "chromium":
        return localAppData
          ? [resolve(localAppData, "Chromium", "User Data")]
          : [];
      case "brave":
        return localAppData
          ? [
            resolve(
              localAppData,
              "BraveSoftware",
              "Brave-Browser",
              "User Data",
            ),
          ]
          : [];
      case "edge":
        return localAppData
          ? [resolve(localAppData, "Microsoft", "Edge", "User Data")]
          : [];
      case "vivaldi":
        return localAppData
          ? [resolve(localAppData, "Vivaldi", "User Data")]
          : [];
      case "opera":
        return appData
          ? [resolve(appData, "Opera Software", "Opera Stable")]
          : [];
      default:
        return [];
    }
  }

  const xdgConfig = env.XDG_CONFIG_HOME || resolve(home, ".config");
  switch (browser) {
    case "chrome":
      return [
        resolve(xdgConfig, "google-chrome"),
        resolve(xdgConfig, "google-chrome-beta"),
        resolve(
          home,
          ".var",
          "app",
          "com.google.Chrome",
          "config",
          "google-chrome",
        ),
      ];
    case "chromium":
      return [
        resolve(xdgConfig, "chromium"),
        resolve(home, "snap", "chromium", "common", "chromium"),
        resolve(
          home,
          ".var",
          "app",
          "org.chromium.Chromium",
          "config",
          "chromium",
        ),
      ];
    case "brave":
      return [
        resolve(xdgConfig, "BraveSoftware", "Brave-Browser"),
        resolve(
          home,
          "snap",
          "brave",
          "current",
          ".config",
          "BraveSoftware",
          "Brave-Browser",
        ),
        resolve(
          home,
          ".var",
          "app",
          "com.brave.Browser",
          "config",
          "BraveSoftware",
          "Brave-Browser",
        ),
      ];
    case "edge":
      return [resolve(xdgConfig, "microsoft-edge")];
    case "vivaldi":
      return [resolve(xdgConfig, "vivaldi")];
    case "opera":
      return [resolve(xdgConfig, "opera")];
    default:
      return [];
  }
}

async function discoverFirefoxCookieDbs(
  browser: string,
  profileFilter: string | undefined,
  env: Record<string, string | undefined>,
  os: string,
): Promise<string[]> {
  if (profileFilter) {
    const resolved = resolve(profileFilter);
    if (await isFile(resolved)) return [resolved];
    const directDb = resolve(resolved, "cookies.sqlite");
    if (await isFile(directDb)) return [directDb];
  }

  const baseDirs = getFirefoxBaseDirs(browser, env, os);
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addDb = async (dbPath: string) => {
    const norm = resolve(dbPath);
    if (!seen.has(norm) && await isFile(norm)) {
      seen.add(norm);
      candidates.push(norm);
    }
  };

  const lowerFilter = profileFilter?.toLowerCase();

  for (const baseDir of baseDirs) {
    if (!await isDirectory(baseDir)) continue;
    const iniPath = resolve(baseDir, "profiles.ini");
    if (await isFile(iniPath)) {
      try {
        const content = await Deno.readTextFile(iniPath);
        const entries = parseFirefoxProfilesIni(content, baseDir);
        for (const entry of entries) {
          if (lowerFilter) {
            const nameMatch = entry.name?.toLowerCase() === lowerFilter;
            const baseMatch =
              basename(entry.path).toLowerCase() === lowerFilter ||
              basename(entry.path).toLowerCase().endsWith(`.${lowerFilter}`);
            if (!nameMatch && !baseMatch) continue;
          }
          await addDb(resolve(entry.path, "cookies.sqlite"));
        }
      } catch {
        // Fall through to directory scan
      }
    }

    const scanDirs = [baseDir, resolve(baseDir, "Profiles")];
    for (const scanDir of scanDirs) {
      if (!await isDirectory(scanDir)) continue;
      try {
        for await (const entry of Deno.readDir(scanDir)) {
          if (!entry.isDirectory) continue;
          if (lowerFilter) {
            const lowerName = entry.name.toLowerCase();
            if (
              lowerName !== lowerFilter &&
              !lowerName.endsWith(`.${lowerFilter}`)
            ) {
              continue;
            }
          }
          await addDb(resolve(scanDir, entry.name, "cookies.sqlite"));
        }
      } catch {
        // Ignore unreadable dirs
      }
    }
  }
  return candidates;
}

async function discoverChromiumCookieDbs(
  browser: string,
  profileFilter: string | undefined,
  env: Record<string, string | undefined>,
  os: string,
): Promise<string[]> {
  if (profileFilter) {
    const resolved = resolve(profileFilter);
    if (await isFile(resolved)) return [resolved];
    for (const sub of ["Network/Cookies", "Cookies"]) {
      const candidate = resolve(resolved, sub);
      if (await isFile(candidate)) return [candidate];
    }
  }

  const dataDirs = getChromiumUserDataDirs(browser, env, os);
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addDb = async (dbPath: string) => {
    const norm = resolve(dbPath);
    if (!seen.has(norm) && await isFile(norm)) {
      seen.add(norm);
      candidates.push(norm);
    }
  };

  for (const dataDir of dataDirs) {
    if (!await isDirectory(dataDir)) continue;

    if (profileFilter) {
      await addDb(resolve(dataDir, profileFilter, "Network", "Cookies"));
      await addDb(resolve(dataDir, profileFilter, "Cookies"));
      continue;
    }

    await addDb(resolve(dataDir, "Default", "Network", "Cookies"));
    await addDb(resolve(dataDir, "Default", "Cookies"));
    await addDb(resolve(dataDir, "Network", "Cookies"));
    await addDb(resolve(dataDir, "Cookies"));

    try {
      const profileNames: string[] = [];
      for await (const entry of Deno.readDir(dataDir)) {
        if (entry.isDirectory && /^Profile\s+\d+$/i.test(entry.name)) {
          profileNames.push(entry.name);
        }
      }
      profileNames.sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true })
      );
      for (const prof of profileNames) {
        await addDb(resolve(dataDir, prof, "Network", "Cookies"));
        await addDb(resolve(dataDir, prof, "Cookies"));
      }
    } catch {
      // Ignore unreadable directories
    }
  }
  return candidates;
}

/**
 * Discovers and reads Humble Bundle session cookies from a local browser profile.
 * Prioritizes profiles containing an active Humble auth cookie (`ory_session_*` / `_simpleauth_sess`)
 * over profiles that only contain non-auth cookies (such as `csrf_cookie`).
 */
export async function readCookiesFromBrowser(
  spec: string,
  env?: Record<string, string | undefined>,
  os: string = Deno.build.os,
): Promise<BrowserCookieResult> {
  const { browser, profile } = parseBrowserCookieSpec(spec);
  let effectiveEnv = env;
  if (!effectiveEnv) {
    try {
      effectiveEnv = Deno.env.toObject();
    } catch {
      effectiveEnv = {};
    }
  }

  const isFirefox = FIREFOX_FAMILY.has(browser);
  const isChromium = CHROMIUM_FAMILY.has(browser);

  const dbs = isFirefox
    ? await discoverFirefoxCookieDbs(browser, profile, effectiveEnv, os)
    : isChromium
    ? await discoverChromiumCookieDbs(browser, profile, effectiveEnv, os)
    : [];

  if (dbs.length === 0) {
    throw new AuthError(
      `Could not find a cookie database for browser "${browser}"${
        profile ? ` (profile "${profile}")` : ""
      }. Pass an explicit profile name or path via "--cookies-from-browser ${browser}:<profile_or_path>".`,
    );
  }

  let lastAuthError: AuthError | undefined;
  let lastReadError: string | undefined;
  let lastExpiredResult: BrowserCookieResult | undefined;
  let fallbackNonAuthResult: BrowserCookieResult | undefined;

  for (const dbPath of dbs) {
    try {
      const result = isFirefox
        ? await readFirefoxCookiesFromDb(dbPath)
        : await readChromiumCookiesFromDb(dbPath, undefined, "peanuts", {
          browser,
          os,
        });
      if (result.hasActiveAuthCookie && result.cookieHeader) {
        return result;
      }
      if (result.expiry.hasExpiredAuthCookie && !lastExpiredResult) {
        lastExpiredResult = result;
      }
      if (
        result.cookieCount > 0 &&
        result.cookieHeader &&
        !fallbackNonAuthResult
      ) {
        fallbackNonAuthResult = result;
      }
    } catch (err) {
      if (err instanceof AuthError) {
        lastAuthError = err;
      } else {
        lastReadError = `${dbPath}: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
    }
  }

  if (lastAuthError) {
    throw lastAuthError;
  }
  if (lastExpiredResult) {
    throw new AuthError(
      `Humble Bundle session cookies in ${
        dirname(lastExpiredResult.sourcePath)
      } have expired. Please sign in to humblebundle.com in ${browser} and retry.`,
    );
  }
  if (fallbackNonAuthResult) {
    return fallbackNonAuthResult;
  }
  if (lastReadError) {
    throw new AuthError(
      `Failed to read browser cookie database (${lastReadError}). Close ${browser} or export cookies.txt if the database is exclusively locked.`,
    );
  }
  throw new AuthError(
    `No active humblebundle.com cookies found in ${browser}${
      profile ? ` (profile "${profile}")` : ""
    }. Sign in to humblebundle.com in ${browser} first, or export cookies.txt.`,
  );
}
