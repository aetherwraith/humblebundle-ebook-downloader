import { cyan, green, red, yellow } from "@std/fmt/colors";
import { exists } from "@std/fs/exists";
import { resolve } from "@std/path";
import {
  CookieExpiryInfo,
  normalizeAudioFormat,
  normalizeVideoQuality,
  parseCookieExpiry,
  parseCookieInput,
  parseDateOption,
  parseDurationMs,
  parseItemIndexRanges,
  parseSize,
} from "./generic.ts";
import {
  parseBrowserCookieSpec,
  readCookiesFromBrowser,
} from "./browserCookies.ts";
import {
  argBooleans,
  argDefaults,
  argDescriptions,
  argRequired,
  AuthError,
  CliOptionError,
  COMMAND_ALIASES,
  COMMAND_DESCRIPTIONS,
  COMMAND_SCHEMA,
  COMMANDS,
  EXIT_CODES,
  getAliasList,
  getShortAlias,
  INVALID_COMMAND_ERROR,
  MISSING_AUTH_TOKEN_ERROR,
  MISSING_DOWNLOAD_FOLDER_ERROR,
  OPTION_SCHEMA,
  SUPPORTED_AUDIO_FORMATS,
  SUPPORTED_BUNDLE_FIELDS,
  SUPPORTED_CBZ_FORMATS,
  SUPPORTED_EXPORT_SUMS,
  SUPPORTED_FORMATS,
  SUPPORTED_PDF_PRESETS,
  SUPPORTED_VIDEO_QUALITIES,
  SUPPORTED_WEBHOOK_FORMATS,
  toKebabCase,
  version,
} from "./constants.ts";
import { readJsonFileStrict } from "./fsStore.ts";
import { hasSqliteCachedCatalog } from "./sqliteCatalog.ts";
import { parseMediaServerTarget } from "./webhooks.ts";

import { BundleRule, Options } from "../types/general.ts";
import { Platform } from "../types/bundle.ts";
import { parseBandwidthSchedule } from "./streamProgress.ts";
import { TrovePlatform } from "../types/trove.ts";

const VALUE_TAKING_FLAGS: ReadonlySet<string> = (() => {
  const set = new Set<string>();
  for (const [key, schema] of Object.entries(OPTION_SCHEMA)) {
    if (schema.type === "boolean") continue;
    set.add(`--${key}`);
    set.add(`--${toKebabCase(key)}`);
    for (const a of getAliasList(key)) {
      set.add(a.length === 1 ? `-${a}` : `--${a}`);
    }
  }
  return set;
})();

function buildExplicitFlagSet(args: string[]): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") continue;
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);

    if (flag.startsWith("--")) {
      set.add(flag);
      if (eqIdx === -1 && VALUE_TAKING_FLAGS.has(flag)) {
        i++;
      }
    } else if (flag.length === 2) {
      set.add(flag);
      if (eqIdx === -1 && VALUE_TAKING_FLAGS.has(flag)) {
        i++;
      }
    } else {
      const firstShort = `-${flag[1]}`;
      if (VALUE_TAKING_FLAGS.has(firstShort)) {
        // Attached short flag value such as `-d/tmp/out` or `-fepub`
        set.add(firstShort);
      } else {
        // Split bundled short flags such as `-nu` -> `-n`, `-u` or `-nd /tmp` -> `-n`, `-d`
        const chars = flag.slice(1);
        for (let k = 0; k < chars.length; k++) {
          const shortFlag = `-${chars[k]}`;
          set.add(shortFlag);
          if (VALUE_TAKING_FLAGS.has(shortFlag)) {
            if (k === chars.length - 1 && eqIdx === -1) {
              i++;
            }
            break;
          }
        }
      }
    }
  }
  return set;
}

const KNOWN_CLI_FLAG_SET: ReadonlySet<string> = (() => {
  const flags = new Set<string>();
  for (const [key, schema] of Object.entries(OPTION_SCHEMA)) {
    const kebab = toKebabCase(key);
    flags.add(`--${key}`);
    flags.add(`--${kebab}`);
    if (schema.type === "boolean") {
      flags.add(`--no-${key}`);
      flags.add(`--no-${kebab}`);
    }
    for (const a of getAliasList(key)) {
      flags.add(a.length === 1 ? `-${a}` : `--${a}`);
    }
  }
  return flags;
})();

const SUGGESTABLE_CLI_FLAGS: string[] = (() => {
  const flags = new Set<string>();
  for (const [key, schema] of Object.entries(OPTION_SCHEMA)) {
    const kebab = toKebabCase(key);
    flags.add(`--${kebab}`);
    if (schema.type === "boolean") {
      flags.add(`--no-${kebab}`);
    }
    for (const a of getAliasList(key)) {
      flags.add(a.length === 1 ? `-${a}` : `--${a}`);
    }
  }
  return [...flags];
})();

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1]
        ? prev
        : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

export function findClosestCliFlag(arg: string): string | undefined {
  const flag = arg.split("=")[0];
  let best: string | undefined;
  let bestDist = Infinity;
  const isSingleDashLongTypo = flag.startsWith("-") && !flag.startsWith("--") &&
    flag.length > 2;
  for (const candidate of SUGGESTABLE_CLI_FLAGS) {
    if (
      !isSingleDashLongTypo &&
      flag.startsWith("--") !== candidate.startsWith("--")
    ) {
      continue;
    }
    const d = levenshtein(flag, candidate);
    if (d < bestDist) {
      bestDist = d;
      best = candidate;
    }
  }
  return bestDist <= 3 ? best : undefined;
}

export function findClosestCommand(cmd: string): string | undefined {
  const lower = cmd.toLowerCase();
  let best: string | undefined;
  let bestDist = Infinity;
  for (const candidate of Object.values(COMMANDS)) {
    const d = levenshtein(lower, candidate);
    if (d < bestDist) {
      bestDist = d;
      best = candidate;
    }
  }
  return bestDist <= 3 ? best : undefined;
}

export function handleUnknownCliArg(arg: string): boolean {
  if (!arg.startsWith("-") || arg === "-" || arg === "--") {
    return true;
  }
  const flag = arg.split("=")[0];
  if (KNOWN_CLI_FLAG_SET.has(flag)) {
    return true;
  }
  const suggestion = findClosestCliFlag(arg);
  const hint = suggestion ? ` Did you mean "${suggestion}"?` : "";
  optionError(`Unknown option: ${arg}.${hint}`);
  return false;
}

let detectedCookieExpiry: CookieExpiryInfo | undefined;
let detectedCookieFilePath: string | undefined;
let detectedBrowserCookieError: Error | undefined;

export function getDetectedCookieExpiry(): CookieExpiryInfo | undefined {
  return detectedCookieExpiry;
}

export function getDetectedCookieFilePath(): string | undefined {
  return detectedCookieFilePath;
}

export function getDetectedBrowserCookieError(): Error | undefined {
  return detectedBrowserCookieError;
}

function kebabToCamelCase(key: string): string {
  return key.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function normalizeConfigKeys(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    if (rawKey === "profiles") continue;
    const key = rawKey.includes("-") ? kebabToCamelCase(rawKey) : rawKey;
    out[key] = value;
  }
  return out;
}

const RULE_BOOLEAN_KEYS = new Set([
  "dedup",
  "opf",
  "nfo",
  "comicInfo",
  "embedComicInfo",
  "seriesJson",
  "covers",
  "extract",
]);

function parseAndValidateBundleRules(
  rawRules: unknown,
  quietWarn = false,
): BundleRule[] {
  if (!Array.isArray(rawRules)) {
    optionError(
      'Invalid config value for "rules": expected an array of rule objects',
    );
    return [];
  }
  const parsed: BundleRule[] = [];
  for (let i = 0; i < rawRules.length; i++) {
    const entry = rawRules[i];
    if (!isPlainObject(entry)) {
      optionError(`Invalid rule at rules[${i}]: expected a JSON object`);
      continue;
    }
    const norm = normalizeConfigKeys(entry);
    if (typeof norm.match !== "string" || !norm.match.trim()) {
      optionError(
        `Invalid rule at rules[${i}]: "match" must be a non-empty string`,
      );
      continue;
    }
    const matchPattern = norm.match.trim();
    if (!quietWarn) {
      try {
        new RegExp(matchPattern, "i");
      } catch {
        console.warn(
          yellow(
            `Warning: rules[${i}].match "${matchPattern}" is not a valid regex; falling back to plain substring matching`,
          ),
        );
      }
    }
    const rule: BundleRule = { match: matchPattern };
    for (const [k, v] of Object.entries(norm)) {
      if (k === "match" || v === undefined) continue;
      if (k === "format") {
        const vals = normalizeArrayOption("format", v);
        checkArrayOption(vals, SUPPORTED_FORMATS);
        rule.format = vals;
      } else if (k === "audioFormat") {
        const vals = normalizeArrayOption("audioFormat", v);
        checkArrayOption(vals, SUPPORTED_AUDIO_FORMATS);
        rule.audioFormat = vals;
      } else if (k === "videoQuality") {
        const vals = normalizeArrayOption("videoQuality", v);
        checkArrayOption(vals, SUPPORTED_VIDEO_QUALITIES);
        rule.videoQuality = vals;
      } else if (RULE_BOOLEAN_KEYS.has(k)) {
        if (typeof v !== "boolean") {
          optionError(`Invalid boolean value for rules[${i}].${k}`);
        } else {
          (rule as unknown as Record<string, unknown>)[k] = v;
        }
      } else if (k === "outputTemplate") {
        if (typeof v !== "string") {
          optionError(`Invalid string value for rules[${i}].outputTemplate`);
        } else {
          rule.outputTemplate = v;
        }
      } else if (!quietWarn) {
        console.warn(
          yellow(
            `Warning: Unrecognized rule key "${k}" in .humblerc.json rules[${i}]`,
          ),
        );
      }
    }
    parsed.push(rule);
  }
  return parsed;
}

/**
 * Applies settings from `.humblerc.json` and `HUMBLE_*` environment variables
 * for any option not explicitly provided via CLI flags.
 * Priority order: CLI flags > Environment variables > .humblerc.json > Defaults.
 */
export function applyConfigAndEnv(
  options: Options,
  args: string[],
  env: Record<string, string | undefined>,
  configObj: Partial<Options> & {
    profiles?: Record<string, Partial<Options>>;
  } = {},
  passedFlags?: ReadonlySet<string>,
): Set<string> {
  const explicitFlags = passedFlags ?? buildExplicitFlagSet(args);
  const configuredKeys = new Set<string>();

  // Resolve optional named profile (`--profile <name>`, `HUMBLE_PROFILE`, or base config `profile`)
  const baseProfile = typeof configObj.profile === "string"
    ? configObj.profile.trim()
    : "";
  const profileName = options.profile?.trim() || env.HUMBLE_PROFILE?.trim() ||
    baseProfile;
  let effectiveConfig: Record<string, unknown> = normalizeConfigKeys(
    configObj as Record<string, unknown>,
  );
  if (profileName) {
    const profilesMap = configObj.profiles;
    if (
      !isPlainObject(profilesMap) ||
      !Object.hasOwn(profilesMap, profileName)
    ) {
      const available = isPlainObject(profilesMap)
        ? Object.keys(profilesMap).join(", ")
        : "none";
      optionError(
        `Config profile "${profileName}" not found (available: ${available})`,
      );
    } else {
      const selectedProfile = profilesMap[profileName];
      if (!isPlainObject(selectedProfile)) {
        optionError(
          `Config profile "${profileName}" must be a JSON object`,
        );
      } else {
        effectiveConfig = {
          ...effectiveConfig,
          ...normalizeConfigKeys(selectedProfile),
        };
      }
    }
  }

  // 1. Apply .humblerc.json (and selected profile) values if not explicitly set on CLI
  for (const [key, value] of Object.entries(effectiveConfig)) {
    if (key === "command") {
      if (typeof value === "string") {
        if (!options._ || options._.length === 0) {
          options._ = [value];
        }
      } else if (value !== undefined) {
        optionError(`Invalid config value for "command": expected string`);
      }
      continue;
    }
    if (key === "rules") {
      if (value !== undefined) {
        options.rules = parseAndValidateBundleRules(
          value,
          Boolean(options.json),
        );
        configuredKeys.add("rules");
      }
      continue;
    }
    const schema = OPTION_SCHEMA[key];
    if (!schema && !options.json) {
      console.warn(
        yellow(
          `Warning: Unrecognized config key "${key}" in .humblerc.json`,
        ),
      );
    }
    if (
      value !== undefined && !isOptionExplicitlySet(key, args, explicitFlags)
    ) {
      if (schema?.type === "string[]") {
        if (Array.isArray(value)) {
          options[key] = value.map((v) => String(v));
        } else if (typeof value === "string") {
          options[key] = key === "webhookHeader"
            ? (value.trim() ? [value.trim()] : [])
            : value.split(",").map((s) => s.trim()).filter(Boolean);
        } else {
          optionError(`Invalid config value for "${key}": expected string[]`);
        }
      } else if (schema?.type === "boolean") {
        if (typeof value === "boolean") {
          options[key] = value;
        } else if (typeof value === "string") {
          const lower = value.trim().toLowerCase();
          if (lower === "true" || lower === "1" || lower === "yes") {
            options[key] = true;
          } else if (lower === "false" || lower === "0" || lower === "no") {
            options[key] = false;
          } else {
            optionError(
              `Invalid boolean config value for "${key}": "${value}"`,
            );
          }
        } else {
          optionError(`Invalid boolean config value for "${key}"`);
        }
      } else if (schema?.type === "number") {
        const isNumericVal = typeof value === "number" ||
          (typeof value === "string" && value.trim() !== "");
        const num = isNumericVal ? Number(value) : NaN;
        if (!Number.isFinite(num)) {
          optionError(`Invalid numeric config value for "${key}": "${value}"`);
        }
        options[key] = num;
      } else if (schema?.type === "string") {
        if (typeof value !== "string") {
          optionError(`Invalid string config value for "${key}"`);
        }
        options[key] = value;
      } else {
        options[key] = value;
      }
      configuredKeys.add(key);
    }
  }

  // 2. Apply HUMBLE_* environment variables derived from OPTION_SCHEMA
  for (const [optKey, schema] of Object.entries(OPTION_SCHEMA)) {
    const envKey = schema.env ??
      `HUMBLE_${toKebabCase(optKey).replaceAll("-", "_").toUpperCase()}`;
    const rawVal = env[envKey]?.trim();
    if (rawVal === undefined || rawVal === "") continue;
    if (isOptionExplicitlySet(optKey, args, explicitFlags)) continue;

    if (schema.type === "string") {
      options[optKey] = rawVal;
      configuredKeys.add(optKey);
    } else if (schema.type === "boolean") {
      const lower = rawVal.toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes") {
        options[optKey] = true;
        configuredKeys.add(optKey);
      } else if (lower === "false" || lower === "0" || lower === "no") {
        options[optKey] = false;
        configuredKeys.add(optKey);
      } else {
        optionError(
          `Invalid boolean env var ${envKey}="${rawVal}" (expected true/false/1/0/yes/no)`,
        );
      }
    } else if (schema.type === "string[]") {
      // HTTP headers may legitimately contain commas (e.g. `Accept: text/html, application/json`);
      // split HUMBLE_WEBHOOK_HEADER on newlines instead of commas.
      options[optKey] = optKey === "webhookHeader"
        ? rawVal.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        : rawVal.split(",").map((s) => s.trim()).filter(Boolean);
      configuredKeys.add(optKey);
    } else if (schema.type === "number") {
      const num = Number(rawVal);
      if (Number.isFinite(num) && num >= 0) {
        options[optKey] = num;
        configuredKeys.add(optKey);
      } else {
        optionError(
          `Invalid numeric env var ${envKey}="${rawVal}" (expected a non-negative number)`,
        );
      }
    }
  }
  return configuredKeys;
}

/**
 * Validates, augments, and persists CLI runtime options.
 * Reads defaults from .humblerc.json and HUMBLE_* environment variables,
 * reads saved options from downloadFolder/options.json if available,
 * auto-detects authentication tokens from cookie.txt, and validates arguments.
 *
 * @param options Parsed CLI options
 */
export async function checkOptions(options: Options): Promise<void> {
  // Check for help flag
  if (options.help || options.h) {
    usage();
    Deno.exit(0);
  }

  // Check for version flag
  if (options.version) {
    console.log(options.json ? JSON.stringify({ version }) : version);
    Deno.exit(0);
  }

  // Fast-path `completions` (and `completion` alias) before touching .humblerc.json, env, or cookie.txt
  const firstPositional = options._?.[0]?.toString().toLowerCase();
  if (
    firstPositional === COMMANDS.completions ||
    (firstPositional &&
      COMMAND_ALIASES[firstPositional] === COMMANDS.completions)
  ) {
    validateInitialOptions(options);
    return;
  }

  // Load explicit --config / HUMBLE_CONFIG, .humblerc.json, or XDG config dir
  let rcConfig: Partial<Options> = {};
  let envConfigPath: string | undefined;
  try {
    envConfigPath = Deno.env.get("HUMBLE_CONFIG")?.trim();
  } catch {
    // Ignore if --allow-env is not granted
  }
  const explicitConfigPath = options.config || envConfigPath;
  const loadStrictConfig = async (
    cfgPath: string,
  ): Promise<Partial<Options>> => {
    const res = await readJsonFileStrict<unknown>(cfgPath);
    if (!res.exists) {
      optionError(`Config file not found: "${cfgPath}"`);
    }
    if (res.error) {
      optionError(`Failed to parse config file "${cfgPath}": ${res.error}`);
    }
    if (!isPlainObject(res.data)) {
      optionError(`Config file "${cfgPath}" must contain a JSON object`);
    }
    return res.data as Partial<Options>;
  };

  if (explicitConfigPath) {
    rcConfig = await loadStrictConfig(resolve(explicitConfigPath));
  } else if (await exists(".humblerc.json")) {
    rcConfig = await loadStrictConfig(resolve(".humblerc.json"));
  } else {
    try {
      const configBase = Deno.env.get("XDG_CONFIG_HOME") ||
        Deno.env.get("APPDATA") ||
        (Deno.env.get("HOME")
          ? resolve(Deno.env.get("HOME")!, ".config")
          : Deno.env.get("USERPROFILE")
          ? resolve(Deno.env.get("USERPROFILE")!, ".config")
          : "");
      if (configBase) {
        const globalCfgPath = resolve(
          configBase,
          "humblebundle-ebook-downloader",
          "config.json",
        );
        if (await exists(globalCfgPath)) {
          rcConfig = await loadStrictConfig(globalCfgPath);
        }
      }
    } catch {
      // Ignore if --allow-env is not granted
    }
  }
  let envObj: Record<string, string | undefined> = {};
  try {
    envObj = Deno.env.toObject();
  } catch {
    // Ignore if --allow-env is not granted
  }
  const passedFlags = buildExplicitFlagSet(Deno.args);
  const configuredKeys = applyConfigAndEnv(
    options,
    Deno.args,
    envObj,
    rcConfig,
    passedFlags,
  );

  if (
    options.extractClean &&
    !isOptionExplicitlySet("extract", Deno.args, passedFlags)
  ) {
    options.extract = true;
  }
  if (
    options.forceUpdate &&
    !isOptionExplicitlySet("update", Deno.args, passedFlags)
  ) {
    options.update = true;
  }

  detectedCookieExpiry = undefined;
  detectedCookieFilePath = undefined;
  detectedBrowserCookieError = undefined;

  const rawEarlyToken = (options._ ?? []).length === 0
    ? COMMANDS.ebooks
    : options._?.[0]?.toString().toLowerCase() ?? "";
  const normEarlyToken = rawEarlyToken.replaceAll("-", "");
  const earlyCommand = COMMAND_ALIASES[rawEarlyToken] ??
    COMMAND_ALIASES[normEarlyToken] ??
    normEarlyToken;
  const earlySchema = COMMAND_SCHEMA[earlyCommand];
  const needsAuthOrInspectsAuth = Boolean(options.checkAuth) ||
    earlySchema?.authMode !== "never";

  // Validate --cookies-from-browser syntax early and import cookies if requested
  if (options.cookiesFromBrowser) {
    try {
      parseBrowserCookieSpec(options.cookiesFromBrowser);
    } catch (err) {
      optionError(err instanceof Error ? err.message : String(err));
    }
    const explicitBrowserFlag = isOptionExplicitlySet(
      "cookiesFromBrowser",
      Deno.args,
      passedFlags,
    );
    const explicitTokenFlag = isOptionExplicitlySet(
      "authToken",
      Deno.args,
      passedFlags,
    );
    const envBrowserSet = Boolean(envObj.HUMBLE_COOKIES_FROM_BROWSER?.trim());
    const envTokenSet = Boolean(envObj.HUMBLE_AUTH_TOKEN?.trim());
    const preferBrowserOverConfig =
      (explicitBrowserFlag && !explicitTokenFlag) ||
      (envBrowserSet && !explicitTokenFlag && !envTokenSet);

    if (
      !options.showConfig &&
      needsAuthOrInspectsAuth &&
      (!options.authToken || preferBrowserOverConfig)
    ) {
      try {
        const browserResult = await readCookiesFromBrowser(
          options.cookiesFromBrowser,
          envObj,
        );
        options.authToken = browserResult.cookieHeader;
        detectedCookieExpiry = browserResult.expiry;
      } catch (err) {
        const errObj = err instanceof Error ? err : new Error(String(err));
        detectedBrowserCookieError = errObj;
        if (
          !options.checkAuth &&
          earlyCommand !== COMMANDS.doctor &&
          earlySchema?.authMode !== "withoutCache"
        ) {
          throw errObj;
        }
      }
    }
  }

  // If authToken is a path to a regular file containing cookies/tokens, read and parse it BEFORE validation
  if (
    earlySchema?.authMode !== "never" &&
    options.authToken && options.authToken.length < 1024 &&
    !options.authToken.includes(";")
  ) {
    const looksLikeFilePath = !options.authToken.includes("=") &&
      (/[\\/]/.test(options.authToken) ||
        /\.(txt|cookies|cookie|json|cfg|conf)$/i.test(options.authToken));
    try {
      const candidatePath = resolve(options.authToken);
      const st = await Deno.stat(candidatePath);
      if (st.isFile) {
        const cookieContent = await Deno.readTextFile(candidatePath);
        detectedCookieExpiry = parseCookieExpiry(cookieContent);
        detectedCookieFilePath = candidatePath;
        options.authToken = parseCookieInput(cookieContent);
      } else if (st.isDirectory) {
        optionError(
          `--auth-token path "${options.authToken}" is a directory, not a cookie file`,
        );
      }
    } catch (err) {
      if (err instanceof CliOptionError) {
        throw err;
      }
      if (looksLikeFilePath) {
        optionError(
          `--auth-token cookie file not found: "${options.authToken}"`,
        );
      }
      // Not a file path; treat as inline cookie/token string
    }
  }

  // Auto-detect authentication cookie file if token is not provided (skip on authMode="never" commands).
  // If ./cookie.txt is expired, keep probing <downloadFolder>/cookie.txt so a fresh copy there wins.
  if (!options.authToken && earlySchema?.authMode !== "never") {
    const cookieCandidates = ["cookie.txt"];
    if (options.downloadFolder) {
      cookieCandidates.push(resolve(options.downloadFolder, "cookie.txt"));
    }
    let fallbackExpired:
      | { token: string; expiry?: CookieExpiryInfo; path: string }
      | undefined;
    for (const candidate of cookieCandidates) {
      try {
        const st = await Deno.stat(candidate);
        if (!st.isFile) continue;
        const cookieContent = await Deno.readTextFile(candidate);
        const exp = parseCookieExpiry(cookieContent);
        const parsed = parseCookieInput(cookieContent);
        const isExpired = Boolean(
          exp?.hasExpiredAuthCookie && !exp.earliestAuthExpiresAt,
        );
        if (parsed && !isExpired) {
          detectedCookieExpiry = exp;
          detectedCookieFilePath = resolve(candidate);
          options.authToken = parsed;
          break;
        }
        if (!fallbackExpired && (parsed || isExpired)) {
          fallbackExpired = {
            token: parsed,
            expiry: exp,
            path: resolve(candidate),
          };
        }
      } catch {
        // Ignore missing or unreadable cookie.txt candidates
      }
    }
    if (!options.authToken && fallbackExpired) {
      detectedCookieExpiry = fallbackExpired.expiry;
      detectedCookieFilePath = fallbackExpired.path;
      options.authToken = fallbackExpired.token;
    }
  }

  validateInitialOptions(options);
  processOptions(options, configuredKeys, passedFlags);

  if (options.showConfig) {
    const canonical: Record<string, unknown> = {
      command: options.command,
    };
    for (const key of Object.keys(OPTION_SCHEMA)) {
      if (key === "help") continue;
      if (
        key === "authToken" || key === "serveAuth" || key === "calibrePassword"
      ) {
        canonical[key] = options[key] ? "[REDACTED]" : "";
      } else if (
        (key === "webhook" || key === "notifyKomga" || key === "notifyKavita" ||
          key === "notifyAbs") &&
        typeof options[key] === "string"
      ) {
        try {
          const u = new URL((options[key] as string).split("|")[0]);
          canonical[key] = `${u.protocol}//${u.host}/[REDACTED]`;
        } catch {
          canonical[key] = "[REDACTED]";
        }
      } else if (
        key === "webhookHeader" && Array.isArray(options.webhookHeader)
      ) {
        canonical[key] = options.webhookHeader.map((h) => {
          const idx = h.indexOf(":");
          return idx > 0
            ? `${h.slice(0, idx).trim()}: [REDACTED]`
            : "[REDACTED]";
        });
      } else if (options[key] !== undefined) {
        canonical[key] = options[key];
      }
    }
    if (options.rules && options.rules.length > 0) {
      canonical.rules = options.rules;
    }
    if (options.json) {
      console.log(JSON.stringify(canonical, null, 2));
    } else {
      console.log(`\n${cyan("=== Effective Configuration ===")}`);
      for (const [k, v] of Object.entries(canonical)) {
        if (v === undefined) continue;
        console.log(`  ${k.padEnd(20)}: ${JSON.stringify(v)}`);
      }
      console.log("");
    }
    Deno.exit(0);
  }
}

/**
 * Validates command line command name (defaulting to 'ebooks' if omitted),
 * download folder, and authentication token.
 */
export function validateInitialOptions(options: Options): void {
  const argsList = options._ ?? [];
  const rawToken = argsList.length === 0
    ? COMMANDS.ebooks
    : argsList[0]?.toString().toLowerCase();
  const normalizedToken = rawToken?.replaceAll("-", "") ?? "";
  const commandArg = COMMAND_ALIASES[rawToken ?? ""] ??
    COMMAND_ALIASES[normalizedToken] ??
    normalizedToken;

  if (commandArg === COMMANDS.completions) {
    if (argsList.length > 2) {
      optionError(INVALID_COMMAND_ERROR);
      return;
    }
    options.command = COMMANDS.completions;
    return;
  }

  const cmdSchema = COMMAND_SCHEMA[commandArg];
  let hasCachedCatalog = false;
  if (options.downloadFolder && !options.update) {
    const isTroveKind = commandArg === COMMANDS.trove ||
      commandArg === COMMANDS.cleanupTrove;
    if (
      hasSqliteCachedCatalog(
        options.downloadFolder,
        isTroveKind ? "troves" : "bundles",
      )
    ) {
      hasCachedCatalog = true;
    } else {
      const legacyCacheFile = isTroveKind ? "troves.json" : "bundles.json";
      try {
        const st = Deno.statSync(
          resolve(options.downloadFolder, legacyCacheFile),
        );
        if (st.isFile && st.size > 2) {
          hasCachedCatalog = true;
        }
      } catch {
        // No legacy cache either
      }
    }
  }
  const authMode = cmdSchema?.authMode ?? "always";
  const canRunWithoutToken = Boolean(options.showConfig) ||
    Boolean(options.checkAuth) ||
    authMode === "never" ||
    authMode === "optional" ||
    (hasCachedCatalog && authMode === "withoutCache");

  const allowsExtraPositional = commandArg === COMMANDS.choices ||
    commandArg === COMMANDS.details ||
    commandArg === COMMANDS.search ||
    commandArg === COMMANDS.mirror;
  const maxPositionals = commandArg === COMMANDS.search
    ? Infinity
    : allowsExtraPositional
    ? 2
    : 1;

  if (argsList.length > maxPositionals || !commandArg || !cmdSchema) {
    const suggestion = rawToken ? findClosestCommand(rawToken) : undefined;
    const hint = suggestion ? ` Did you mean "${suggestion}"?` : "";
    optionError(
      rawToken && argsList.length === 1
        ? `Unknown command "${rawToken}".${hint}`
        : INVALID_COMMAND_ERROR,
    );
  } else if (
    !options.downloadFolder &&
    !options.checkAuth &&
    !options.showConfig &&
    commandArg !== COMMANDS.choices
  ) {
    optionError(MISSING_DOWNLOAD_FOLDER_ERROR);
  } else if (!canRunWithoutToken && !options.authToken) {
    if (detectedBrowserCookieError) {
      throw detectedBrowserCookieError;
    }
    if (detectedCookieExpiry?.hasExpiredAuthCookie) {
      throw new AuthError(
        "Humble Bundle session cookies in cookie.txt have expired. Please export fresh cookies.",
      );
    }
    optionError(MISSING_AUTH_TOKEN_ERROR);
  } else {
    options.command = commandArg;
  }
}

function splitCommaValues(values?: unknown): string[] {
  const arr = Array.isArray(values)
    ? values
    : values !== undefined && values !== null
    ? [values]
    : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    for (const part of String(item).split(",")) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function normalizeArrayOption(key: string, values?: unknown): string[] {
  const raw = splitCommaValues(values);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of raw) {
    const norm = key === "audioFormat"
      ? normalizeAudioFormat(v)
      : key === "videoQuality"
      ? normalizeVideoQuality(v)
      : v.toLowerCase();
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function validateNumericOption(
  val: unknown,
  flagName: string,
  minValue: number,
  exclusive = false,
  integer = false,
): void {
  if (
    typeof val !== "number" ||
    !Number.isFinite(val) ||
    (integer && !Number.isInteger(val)) ||
    (exclusive ? val <= minValue : val < minValue)
  ) {
    optionError(`Invalid ${flagName} value: "${val}"`);
  }
}

const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;

/**
 * Validates option values against supported constraints and handles saved differences.
 */
export function processOptions(
  options: Options,
  configuredKeys?: ReadonlySet<string>,
  existingPassedFlags?: ReadonlySet<string>,
): void {
  const passedFlags = existingPassedFlags ?? buildExplicitFlagSet(Deno.args);

  validateNumericOption(options.parallel, "--parallel", 1, false, true);
  if (options.trashMaxAge !== undefined) {
    validateNumericOption(options.trashMaxAge, "--trash-max-age", 0);
  }
  if (options.httpTimeout !== undefined) {
    validateNumericOption(options.httpTimeout, "--http-timeout", 0);
  }
  if (options.stallTimeout !== undefined) {
    validateNumericOption(options.stallTimeout, "--stall-timeout", 0);
  }
  if (options.retries !== undefined) {
    validateNumericOption(options.retries, "--retries", 1, false, true);
  }
  if (options.limit !== undefined) {
    validateNumericOption(options.limit, "--limit", 1, false, true);
  }
  if (options.port !== undefined) {
    validateNumericOption(options.port, "--port", 1, false, true);
    if (options.port > 65535) {
      optionError(`Invalid --port value: "${options.port}" (expected 1-65535)`);
    }
  }
  if (options.maxBytes !== undefined && options.maxBytes !== "") {
    const parsed = parseSize(options.maxBytes);
    if (parsed === undefined || parsed <= 0) {
      optionError(`Invalid --max-bytes value: "${options.maxBytes}"`);
    }
  }
  if (options.minFreeSpace !== undefined && options.minFreeSpace !== "") {
    const parsed = parseSize(options.minFreeSpace);
    if (parsed === undefined || parsed <= 0) {
      optionError(`Invalid --min-free-space value: "${options.minFreeSpace}"`);
    }
  }
  if (options.rateLimit !== undefined && options.rateLimit !== "") {
    const parsed = parseSize(options.rateLimit);
    if (parsed === undefined || parsed <= 0) {
      optionError(`Invalid --rate-limit value: "${options.rateLimit}"`);
    }
  }
  if (options.webhook) {
    try {
      const parsedWebhook = new URL(options.webhook);
      if (
        parsedWebhook.protocol !== "http:" &&
        parsedWebhook.protocol !== "https:"
      ) {
        optionError(`Invalid --webhook URL: "${options.webhook}"`);
      }
    } catch {
      optionError(`Invalid --webhook URL: "${options.webhook}"`);
    }
  }
  if (options.webhookFormat !== undefined) {
    options.webhookFormat = options.webhookFormat
      .trim()
      .toLowerCase() as Options["webhookFormat"];
    if (
      !(SUPPORTED_WEBHOOK_FORMATS as readonly string[]).includes(
        options.webhookFormat ?? "",
      )
    ) {
      optionError(
        `Invalid --webhook-format value: "${options.webhookFormat}" (expected ${
          SUPPORTED_WEBHOOK_FORMATS.join(", ")
        })`,
      );
    }
  }
  if (options.webhookHeader && options.webhookHeader.length > 0) {
    for (const h of options.webhookHeader) {
      const colonIdx = h.indexOf(":");
      const headerName = colonIdx > 0 ? h.slice(0, colonIdx).trim() : "";
      const headerValue = colonIdx > 0 ? h.slice(colonIdx + 1) : "";
      if (
        colonIdx <= 0 ||
        !VALID_HEADER_NAME_RE.test(headerName) ||
        /[\r\n]/.test(headerValue)
      ) {
        optionError(
          `Invalid --webhook-header value: "${h}" (expected "Name: Value")`,
        );
      }
    }
  }
  if (options.sort !== undefined) {
    options.sort = options.sort.toLowerCase() as Options["sort"];
    if (
      options.sort !== "size" &&
      options.sort !== "date" &&
      options.sort !== "name"
    ) {
      optionError(
        `Invalid --sort value: "${options.sort}" (expected size, date, or name)`,
      );
    }
  }

  const parsedMinSize = options.minSize
    ? parseSize(options.minSize)
    : undefined;
  if (options.minSize && parsedMinSize === undefined) {
    optionError(`Invalid --min-size value: "${options.minSize}"`);
  }
  const parsedMaxSize = options.maxSize
    ? parseSize(options.maxSize)
    : undefined;
  if (options.maxSize && parsedMaxSize === undefined) {
    optionError(`Invalid --max-size value: "${options.maxSize}"`);
  }
  if (
    parsedMinSize !== undefined &&
    parsedMaxSize !== undefined &&
    parsedMinSize > parsedMaxSize
  ) {
    optionError(
      `--min-size (${options.minSize}) cannot be greater than --max-size (${options.maxSize})`,
    );
  }
  const parsedSince = options.since
    ? parseDateOption(options.since, false)
    : undefined;
  if (options.since && parsedSince === undefined) {
    optionError(`Invalid --since date: "${options.since}"`);
  }
  const parsedBefore = options.before
    ? parseDateOption(options.before, true)
    : undefined;
  if (options.before && parsedBefore === undefined) {
    optionError(`Invalid --before date: "${options.before}"`);
  }
  if (parsedSince && parsedBefore && parsedSince > parsedBefore) {
    optionError(
      `--since (${options.since}) cannot be after --before (${options.before})`,
    );
  }

  const normalizedArrayKeys = new Set([
    "format",
    "audioFormat",
    "videoQuality",
    "platform",
    "field",
  ]);
  const isTroveCmd = options.command === COMMANDS.trove ||
    options.command === COMMANDS.cleanupTrove;

  if (options.items && options.items.length > 0) {
    const parsedItems = parseItemIndexRanges(options.items);
    if (parsedItems.error) {
      optionError(`Invalid --items value: ${parsedItems.error}`);
    }
  }
  if (options.watch !== undefined && options.watch !== "") {
    const watchMs = parseDurationMs(options.watch);
    if (watchMs === undefined || watchMs < 60_000) {
      optionError(
        `Invalid --watch interval: "${options.watch}" (minimum 1m, e.g. 30m, 6h, 1d)`,
      );
    }
    const watchCmdSchema = COMMAND_SCHEMA[options.command ?? ""];
    if (watchCmdSchema && watchCmdSchema.supportsWatch === false) {
      optionError(
        `--watch cannot be used with the "${options.command}" command`,
      );
    }
  }
  if (options.exportSums !== undefined && String(options.exportSums) !== "") {
    options.exportSums = options.exportSums
      .trim()
      .toLowerCase() as Options["exportSums"];
    if (
      !(SUPPORTED_EXPORT_SUMS as readonly string[]).includes(
        options.exportSums ?? "",
      )
    ) {
      optionError(
        `Invalid --export-sums value: "${options.exportSums}" (expected ${
          SUPPORTED_EXPORT_SUMS.join(", ")
        })`,
      );
    }
  }
  if (
    options.cookiesFromBrowser !== undefined &&
    options.cookiesFromBrowser !== ""
  ) {
    try {
      parseBrowserCookieSpec(options.cookiesFromBrowser);
    } catch (err) {
      optionError(err instanceof Error ? err.message : String(err));
    }
  }
  if (options.hashParallel !== undefined) {
    if (
      !Number.isInteger(options.hashParallel) || options.hashParallel < 1 ||
      options.hashParallel > 64
    ) {
      optionError(
        `Invalid --hash-parallel value: ${options.hashParallel} (expected integer 1-64)`,
      );
    }
  }
  if (
    options.rateLimitSchedule !== undefined &&
    options.rateLimitSchedule !== ""
  ) {
    try {
      parseBandwidthSchedule(options.rateLimitSchedule);
    } catch (err) {
      optionError(err instanceof Error ? err.message : String(err));
    }
  }
  if (options.olderThan !== undefined && options.olderThan !== "") {
    const olderMs = parseDurationMs(options.olderThan);
    if (olderMs === undefined || olderMs <= 0) {
      optionError(
        `Invalid --older-than duration: "${options.olderThan}" (expected e.g. 7d, 30d, 12h)`,
      );
    }
  }
  if (options.sample !== undefined) {
    if (
      typeof options.sample !== "number" ||
      !Number.isFinite(options.sample) ||
      options.sample <= 0 ||
      options.sample > 100
    ) {
      optionError(
        `Invalid --sample percentage: "${options.sample}" (expected 1-100)`,
      );
    }
  }
  if (options.host !== undefined && !String(options.host).trim()) {
    optionError(`Invalid --host value: "${options.host}"`);
  }
  if (options.cbzFormat !== undefined && String(options.cbzFormat) !== "") {
    options.cbzFormat = options.cbzFormat
      .trim()
      .toLowerCase() as Options["cbzFormat"];
    if (
      !(SUPPORTED_CBZ_FORMATS as readonly string[]).includes(
        options.cbzFormat ?? "",
      )
    ) {
      optionError(
        `Invalid --cbz-format value: "${options.cbzFormat}" (expected ${
          SUPPORTED_CBZ_FORMATS.join(", ")
        })`,
      );
    }
  }
  if (options.cbzQuality !== undefined) {
    validateNumericOption(options.cbzQuality, "--cbz-quality", 1, false, true);
    if (options.cbzQuality > 100) {
      optionError(
        `Invalid --cbz-quality value: "${options.cbzQuality}" (expected 1-100)`,
      );
    }
  }
  if (options.cbzMinSavings !== undefined) {
    validateNumericOption(options.cbzMinSavings, "--cbz-min-savings", 0);
    if (options.cbzMinSavings > 95) {
      optionError(
        `Invalid --cbz-min-savings value: "${options.cbzMinSavings}" (expected 0-95)`,
      );
    }
  }
  if (options.cbzMaxHeight !== undefined) {
    validateNumericOption(
      options.cbzMaxHeight,
      "--cbz-max-height",
      200,
      false,
      true,
    );
    if (options.cbzMaxHeight > 20000) {
      optionError(
        `Invalid --cbz-max-height value: "${options.cbzMaxHeight}" (expected integer 200-20000)`,
      );
    }
  }
  if (options.pdfPreset !== undefined && String(options.pdfPreset) !== "") {
    options.pdfPreset = options.pdfPreset
      .trim()
      .toLowerCase() as Options["pdfPreset"];
    if (
      !(SUPPORTED_PDF_PRESETS as readonly string[]).includes(
        options.pdfPreset ?? "",
      )
    ) {
      optionError(
        `Invalid --pdf-preset value: "${options.pdfPreset}" (expected ${
          SUPPORTED_PDF_PRESETS.join(", ")
        })`,
      );
    }
  }
  if (options.pdfDpi !== undefined) {
    validateNumericOption(options.pdfDpi, "--pdf-dpi", 72, false, true);
    if (options.pdfDpi > 600) {
      optionError(
        `Invalid --pdf-dpi value: "${options.pdfDpi}" (expected integer 72-600)`,
      );
    }
  }
  if (options.pdfMinSize !== undefined && options.pdfMinSize !== "") {
    const parsedPdfMin = parseSize(options.pdfMinSize);
    if (parsedPdfMin === undefined || parsedPdfMin < 0) {
      optionError(`Invalid --pdf-min-size value: "${options.pdfMinSize}"`);
    }
  }
  if (options.pdfMinSavings !== undefined) {
    validateNumericOption(options.pdfMinSavings, "--pdf-min-savings", 0);
    if (options.pdfMinSavings > 95) {
      optionError(
        `Invalid --pdf-min-savings value: "${options.pdfMinSavings}" (expected 0-95)`,
      );
    }
  }
  for (
    const [flagName, rawSpec] of [
      ["--notify-komga", options.notifyKomga],
      ["--notify-kavita", options.notifyKavita],
      ["--notify-abs", options.notifyAbs],
    ] as const
  ) {
    if (rawSpec !== undefined && rawSpec !== "") {
      if (!parseMediaServerTarget(rawSpec)) {
        optionError(
          `Invalid ${flagName} value: "${rawSpec}" (expected url|libraryId|apiKey or url:libraryId)`,
        );
      }
    }
  }

  for (const key of Object.keys(OPTION_SCHEMA)) {
    if (normalizedArrayKeys.has(key)) {
      options[key] = normalizeArrayOption(key, options[key]);
    }

    switch (key) {
      case "format":
        checkArrayOption(options.format, SUPPORTED_FORMATS);
        break;
      case "audioFormat":
        checkArrayOption(options.audioFormat ?? [], SUPPORTED_AUDIO_FORMATS);
        break;
      case "videoQuality":
        checkArrayOption(options.videoQuality, SUPPORTED_VIDEO_QUALITIES);
        break;
      case "field":
        if (options.field && options.field.length > 0) {
          checkArrayOption(
            options.field,
            SUPPORTED_BUNDLE_FIELDS as unknown as string[],
          );
        }
        break;
      case "platform":
        if (isTroveCmd) {
          const trovePlatforms = Object.values(TrovePlatform) as string[];
          const hasOnlyValidTrovePlatforms = options.platform.length > 0 &&
            options.platform.every((p) => trovePlatforms.includes(p));
          if (
            !isOptionExplicitlySet("platform", Deno.args, passedFlags) &&
            (!configuredKeys?.has("platform") || !hasOnlyValidTrovePlatforms)
          ) {
            options.platform = Object.values(TrovePlatform);
          }
          checkArrayOption(options.platform, trovePlatforms);
        } else {
          checkArrayOption(options.platform, Object.values(Platform));
        }
        break;
    }
  }
}

/**
 * Compares two option values (primitives or arrays) for equality.
 */
export function isOptionValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === undefined || a === "") && (b === undefined || b === "")) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((val, idx) => val === b[idx]);
  }
  return false;
}

/**
 * Checks if a specific CLI option was explicitly passed via command line arguments.
 */
export function isOptionExplicitlySet(
  key: string,
  args: string[],
  passedFlags?: ReadonlySet<string>,
): boolean {
  const flagSet = passedFlags ?? buildExplicitFlagSet(args);
  const kebabKey = toKebabCase(key);
  const candidates = [
    `--${key}`,
    `--${kebabKey}`,
    `--no-${key}`,
    `--no-${kebabKey}`,
  ];
  for (const a of getAliasList(key)) {
    candidates.push(a.length === 1 ? `-${a}` : `--${a}`);
  }
  return candidates.some((flag) => flagSet.has(flag));
}

/**
 * Throws a typed `CliOptionError` so `index.ts` exits cleanly with `EXIT_CODES.CLI_ERROR`
 * while programmatic callers and unit tests can catch validation failures without process exit.
 */
function optionError(message: string): never {
  throw new CliOptionError(message, EXIT_CODES.CLI_ERROR, true);
}

/**
 * Validates that an array is non-empty and only contains allowed values.
 */
function checkArrayOption(values: string[], validValues: string[]): void {
  if (
    values.length === 0 ||
    !values.every((value) => validValues.includes(value))
  ) {
    optionError(
      `${
        values.length === 0 ? "(empty)" : values.join(",")
      } contains one or more invalid value. Supported values are ${
        validValues.join(",")
      }`,
    );
  }
}

function getCanonicalFlagLabel(key: string): string {
  const kebab = toKebabCase(key);
  const shortAlias = getShortAlias(key);
  const prefix = shortAlias ? `-${shortAlias}, ` : "    ";
  const negatable = argBooleans.includes(key) &&
      (argDefaults as Record<string, unknown>)[key] === true
    ? ` / --no-${kebab}`
    : "";
  return `${prefix}--${kebab}${negatable}`;
}

/**
 * Outputs formatted CLI usage, commands, and option descriptions to standard output.
 */
export function usage(): void {
  console.log(
    `\n${cyan("Usage:")} humblebundle-ebook-downloader [command] [options]\n`,
  );
  console.log(cyan("Commands:"));
  for (const cmd of Object.values(COMMANDS)) {
    const desc = COMMAND_DESCRIPTIONS[cmd] ?? "";
    console.log(`  ${yellow(cmd.padEnd(16))} ${desc}`);
  }

  console.log(`\n${cyan("Options:")}`);
  for (const [key, desc] of Object.entries(argDescriptions)) {
    const flagStr = getCanonicalFlagLabel(key).padEnd(38);
    const reqBadge = argRequired.includes(key) ? `${red("(Required)")} ` : "";
    console.log(`  ${green(flagStr)} ${reqBadge}${desc}`);
  }
  console.log("");
}
