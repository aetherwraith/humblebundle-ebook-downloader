import { cyan, green, red, yellow } from "@std/fmt/colors";
import { exists } from "@std/fs/exists";
import { basename, dirname, resolve } from "@std/path";
import {
  CookieExpiryInfo,
  normalizeAudioFormat,
  normalizeVideoQuality,
  parseCookieExpiry,
  parseCookieInput,
  parseDateOption,
  parseSize,
} from "./generic.ts";
import {
  argAlias,
  argBooleans,
  argDefaults,
  argDescriptions,
  argNoSave,
  argRequired,
  COMMAND_ALIASES,
  COMMAND_DESCRIPTIONS,
  COMMAND_SCHEMA,
  COMMANDS,
  EXIT_CODES,
  INVALID_COMMAND_ERROR,
  MISSING_AUTH_TOKEN_ERROR,
  MISSING_DOWNLOAD_FOLDER_ERROR,
  OPTION_SCHEMA,
  optionsFileName,
  SUPPORTED_AUDIO_FORMATS,
  SUPPORTED_FORMATS,
  SUPPORTED_VIDEO_QUALITIES,
  version,
} from "./constants.ts";
import { readJsonFile, writeJsonFile } from "./fsStore.ts";

import { Options } from "../types/general.ts";
import { Platform } from "../types/bundle.ts";
import { TrovePlatform } from "../types/trove.ts";

const CAMEL_TO_KEBAB_RE = /([A-Z])/g;
const NON_ALNUM_RE = /[^a-zA-Z0-9_]/g;

function toKebabCase(key: string): string {
  return key.replace(CAMEL_TO_KEBAB_RE, "-$1").toLowerCase();
}

function getAliasList(key: string): string[] {
  const alias = argAlias[key];
  return Array.isArray(alias) ? alias : alias ? [alias] : [];
}

function getShortAlias(key: string): string | undefined {
  return getAliasList(key).find((a) => a.length === 1);
}

function sanitizeProgramVar(programName: string): string {
  return programName.replace(NON_ALNUM_RE, "_");
}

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
  for (const candidate of SUGGESTABLE_CLI_FLAGS) {
    if (flag.startsWith("--") !== candidate.startsWith("--")) continue;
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

export function getDetectedCookieExpiry(): CookieExpiryInfo | undefined {
  return detectedCookieExpiry;
}

function kebabToCamelCase(key: string): string {
  return key.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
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

  // Resolve optional named profile (`--profile <name>` or `HUMBLE_PROFILE`)
  const profileName = options.profile?.trim() || env.HUMBLE_PROFILE?.trim();
  let effectiveConfig: Record<string, unknown> = { ...configObj };
  if (profileName) {
    const profilesMap = configObj.profiles;
    if (
      !profilesMap ||
      typeof profilesMap !== "object" ||
      !Object.hasOwn(profilesMap, profileName)
    ) {
      const available = profilesMap && typeof profilesMap === "object"
        ? Object.keys(profilesMap).join(", ")
        : "none";
      optionError(
        `Config profile "${profileName}" not found (available: ${available})`,
      );
    } else {
      effectiveConfig = { ...effectiveConfig, ...profilesMap[profileName] };
    }
  }

  // 1. Apply .humblerc.json (and selected profile) values if not explicitly set on CLI
  for (const [rawKey, value] of Object.entries(effectiveConfig)) {
    if (rawKey === "profiles") continue;
    if (rawKey === "command" && typeof value === "string") {
      if (!options._ || options._.length === 0) {
        options._ = [value];
      }
      continue;
    }
    const key = rawKey.includes("-") ? kebabToCamelCase(rawKey) : rawKey;
    const schema = OPTION_SCHEMA[key];
    if (!schema && !options.json) {
      console.warn(
        yellow(
          `Warning: Unrecognized config key "${rawKey}" in .humblerc.json`,
        ),
      );
    }
    if (
      value !== undefined && !isOptionExplicitlySet(key, args, explicitFlags)
    ) {
      if (schema?.type === "string[]" && typeof value === "string") {
        options[key] = value.split(",").map((s) => s.trim()).filter(Boolean);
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
      options[optKey] = lower === "true" || lower === "1" || lower === "yes";
      configuredKeys.add(optKey);
    } else if (schema.type === "string[]") {
      options[optKey] = rawVal
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      configuredKeys.add(optKey);
    } else if (schema.type === "number") {
      const num = Number(rawVal);
      if (Number.isFinite(num) && num >= 0) {
        options[optKey] = num;
        configuredKeys.add(optKey);
      } else if (!options.json) {
        console.warn(
          yellow(
            `Warning: Ignoring invalid numeric env var ${envKey}="${rawVal}"`,
          ),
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

  // Fast-path `completions` before touching .humblerc.json, env, or cookie.txt
  const firstPositional = options._?.[0]?.toString().toLowerCase();
  if (firstPositional === COMMANDS.completions) {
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
  if (explicitConfigPath) {
    if (!(await exists(explicitConfigPath))) {
      optionError(`Config file not found: "${explicitConfigPath}"`);
    }
    rcConfig = await readJsonFile<Partial<Options>>(
      dirname(resolve(explicitConfigPath)),
      basename(explicitConfigPath),
    );
  } else if (await exists(".humblerc.json")) {
    rcConfig = await readJsonFile<Partial<Options>>(".", ".humblerc.json");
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
        const globalCfgDir = resolve(
          configBase,
          "humblebundle-ebook-downloader",
        );
        if (await exists(resolve(globalCfgDir, "config.json"))) {
          rcConfig = await readJsonFile<Partial<Options>>(
            globalCfgDir,
            "config.json",
          );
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

  if (options.extractClean) {
    options.extract = true;
  }
  if (options.forceUpdate) {
    options.update = true;
  }

  detectedCookieExpiry = undefined;

  // If authToken is a path to a file containing cookies/tokens, read and parse it BEFORE validation
  if (
    options.authToken && options.authToken.length < 1024 &&
    !options.authToken.includes(";")
  ) {
    try {
      const candidatePath = resolve(options.authToken);
      if (await exists(candidatePath)) {
        const cookieContent = await Deno.readTextFile(candidatePath);
        detectedCookieExpiry = parseCookieExpiry(cookieContent);
        options.authToken = parseCookieInput(cookieContent);
      }
    } catch {
      // Not a valid file path; treat as inline cookie/token string
    }
  }

  // Auto-detect authentication cookie file if token is not provided
  if (!options.authToken) {
    const cookieCandidates = ["cookie.txt"];
    if (options.downloadFolder) {
      cookieCandidates.push(resolve(options.downloadFolder, "cookie.txt"));
    }
    for (const candidate of cookieCandidates) {
      if (await exists(candidate)) {
        const cookieContent = await Deno.readTextFile(candidate);
        detectedCookieExpiry = parseCookieExpiry(cookieContent);
        options.authToken = parseCookieInput(cookieContent);
        if (options.authToken) break;
      }
    }
  }

  validateInitialOptions(options);

  const savedOptions: Partial<Options> = options.downloadFolder
    ? await readJsonFile<Partial<Options>>(
      options.downloadFolder,
      optionsFileName,
    )
    : {};
  const optionsToSave = initializeOptionsToSave();
  processOptions(
    options,
    savedOptions as Options,
    optionsToSave,
    configuredKeys,
    passedFlags,
  );

  if (options.showConfig) {
    const canonical: Record<string, unknown> = {
      command: options.command,
    };
    for (const key of Object.keys(OPTION_SCHEMA)) {
      if (key === "help") continue;
      if (key === "authToken") {
        canonical[key] = options.authToken ? "[REDACTED]" : "";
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

  const hasSavedDiff = Object.keys(optionsToSave).some(
    (k) => !isOptionValueEqual(savedOptions[k], optionsToSave[k]),
  );
  const cmdSchema = COMMAND_SCHEMA[options.command ?? ""];
  if (
    options.downloadFolder &&
    !options.checkAuth &&
    hasSavedDiff &&
    !options.dryRun &&
    !cmdSchema?.readOnly
  ) {
    await writeJsonFile(options.downloadFolder, optionsFileName, optionsToSave);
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
    const cacheFile = commandArg === COMMANDS.trove ||
        commandArg === COMMANDS.cleanupTrove
      ? "troves.json"
      : "bundles.json";
    try {
      const st = Deno.statSync(resolve(options.downloadFolder, cacheFile));
      hasCachedCatalog = st.isFile && st.size > 2;
    } catch {
      hasCachedCatalog = false;
    }
  }
  const canRunWithoutToken = Boolean(options.showConfig) ||
    Boolean(options.checkAuth) ||
    Boolean(cmdSchema?.allowWithoutTokenAlways) ||
    (hasCachedCatalog && Boolean(cmdSchema?.allowWithoutTokenWithCache));

  if (argsList.length > 1 || !commandArg || !cmdSchema) {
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
    !options.showConfig
  ) {
    optionError(MISSING_DOWNLOAD_FOLDER_ERROR);
  } else if (!canRunWithoutToken && !options.authToken) {
    optionError(MISSING_AUTH_TOKEN_ERROR);
  } else {
    options.command = commandArg;
  }
}

/**
 * Initializes a clean template object containing only persisted option keys (excluding `argNoSave`).
 */
export function initializeOptionsToSave(): Partial<Options> {
  const saved: Partial<Options> = {};
  for (const [key, defaultVal] of Object.entries(argDefaults)) {
    if (!argNoSave.includes(key)) {
      saved[key] = Array.isArray(defaultVal) ? [...defaultVal] : defaultVal;
    }
  }
  return saved;
}

function splitCommaValues(values?: string[]): string[] {
  return (values ?? [])
    .flatMap((v) => String(v).split(","))
    .map((v) => v.trim())
    .filter(Boolean);
}

function validateNumericOption(
  val: unknown,
  flagName: string,
  minValue: number,
  exclusive = false,
): void {
  if (
    typeof val !== "number" ||
    !Number.isFinite(val) ||
    (exclusive ? val <= minValue : val < minValue)
  ) {
    optionError(`Invalid ${flagName} value: "${val}"`);
  }
}

/**
 * Validates option values against supported constraints and handles saved differences.
 */
function processOptions(
  options: Options,
  savedOptions: Options,
  optionsToSave: Partial<Options>,
  configuredKeys?: ReadonlySet<string>,
  existingPassedFlags?: ReadonlySet<string>,
): void {
  const passedFlags = existingPassedFlags ?? buildExplicitFlagSet(Deno.args);

  validateNumericOption(options.parallel, "--parallel", 0, true);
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
    validateNumericOption(options.retries, "--retries", 1);
  }
  if (options.limit !== undefined) {
    validateNumericOption(options.limit, "--limit", 0, true);
  }
  if (options.maxBytes && parseSize(options.maxBytes) === undefined) {
    optionError(`Invalid --max-bytes value: "${options.maxBytes}"`);
  }
  if (options.rateLimit && parseSize(options.rateLimit) === undefined) {
    optionError(`Invalid --rate-limit value: "${options.rateLimit}"`);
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
  if (options.webhookHeader && options.webhookHeader.length > 0) {
    for (const h of options.webhookHeader) {
      const colonIdx = h.indexOf(":");
      if (colonIdx <= 0 || !h.slice(0, colonIdx).trim()) {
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

  if (options.minSize && parseSize(options.minSize) === undefined) {
    optionError(`Invalid --min-size value: "${options.minSize}"`);
  }
  if (options.maxSize && parseSize(options.maxSize) === undefined) {
    optionError(`Invalid --max-size value: "${options.maxSize}"`);
  }
  if (options.since && parseDateOption(options.since, false) === undefined) {
    optionError(`Invalid --since date: "${options.since}"`);
  }
  if (options.before && parseDateOption(options.before, true) === undefined) {
    optionError(`Invalid --before date: "${options.before}"`);
  }

  for (const key of Object.keys(OPTION_SCHEMA)) {
    const isTroveCmd = options.command === COMMANDS.trove ||
      options.command === COMMANDS.cleanupTrove;
    // Normalize current CLI/env values before diffing against options.json
    if (key === "format") {
      options.format = splitCommaValues(options.format).map((f) =>
        f.toLowerCase()
      );
    } else if (key === "audioFormat") {
      options.audioFormat = splitCommaValues(options.audioFormat).map((f) =>
        normalizeAudioFormat(f)
      );
    } else if (key === "videoQuality") {
      options.videoQuality = splitCommaValues(options.videoQuality).map((q) =>
        normalizeVideoQuality(q)
      );
    } else if (key === "platform") {
      options.platform = splitCommaValues(options.platform).map((p) =>
        p.toLowerCase()
      );
    }

    if (!OPTION_SCHEMA[key].noSave && !(key === "platform" && isTroveCmd)) {
      handleOptionDifferences(
        key,
        options,
        savedOptions,
        optionsToSave,
        passedFlags,
        configuredKeys,
      );
    }

    switch (key) {
      case "format":
        options.format = splitCommaValues(options.format).map((f) =>
          f.toLowerCase()
        );
        checkArrayOption(options.format, SUPPORTED_FORMATS);
        break;
      case "audioFormat":
        options.audioFormat = splitCommaValues(options.audioFormat).map((f) =>
          normalizeAudioFormat(f)
        );
        checkArrayOption(options.audioFormat, SUPPORTED_AUDIO_FORMATS);
        break;
      case "videoQuality":
        options.videoQuality = splitCommaValues(options.videoQuality).map((q) =>
          normalizeVideoQuality(q)
        );
        checkArrayOption(options.videoQuality, SUPPORTED_VIDEO_QUALITIES);
        break;
      case "platform":
        options.platform = splitCommaValues(options.platform).map((p) =>
          p.toLowerCase()
        );
        if (isTroveCmd) {
          const trovePlatforms = Object.values(TrovePlatform) as string[];
          const hasOnlyValidTrovePlatforms = options.platform.every((p) =>
            trovePlatforms.includes(p)
          );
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
    if (!OPTION_SCHEMA[key].noSave && !(key === "platform" && isTroveCmd)) {
      if (options[key] !== undefined) {
        optionsToSave[key] = options[key];
      }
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
 * Manages differences between CLI-provided options and previously saved options.
 */
function handleOptionDifferences(
  key: string,
  options: Options,
  savedOptions: Options,
  optionsToSave: Partial<Options>,
  passedFlags?: ReadonlySet<string>,
  configuredKeys?: ReadonlySet<string>,
): void {
  if (options[key] !== undefined) {
    optionsToSave[key] = options[key];
  }
  if (
    Object.hasOwn(savedOptions, key) &&
    !isOptionValueEqual(savedOptions[key], options[key])
  ) {
    const isExplicitCli = isOptionExplicitlySet(key, Deno.args, passedFlags);
    const isConfigured = Boolean(configuredKeys?.has(key));
    if (!isExplicitCli && !isConfigured) {
      // If not explicitly passed on CLI or via env/.humblerc.json, use the previously saved option
      const restored = savedOptions[key];
      if (
        (key === "format" ||
          key === "audioFormat" ||
          key === "videoQuality" ||
          key === "platform") &&
        Array.isArray(restored)
      ) {
        const normalized = restored.map((v) => String(v).toLowerCase());
        options[key] = normalized;
        optionsToSave[key] = normalized;
      } else if (
        key === "parallel" &&
        (typeof restored !== "number" ||
          !Number.isFinite(restored) ||
          restored <= 0)
      ) {
        // Ignore corrupt saved parallel value
      } else {
        options[key] = restored;
        optionsToSave[key] = restored;
      }
    } else if (
      isExplicitCli &&
      !options.yes &&
      !options.dryRun &&
      !options.json &&
      Deno.stdin.isTerminal()
    ) {
      // Explicitly passed on CLI in interactive terminal, prompt to confirm override
      const useNewValue = promptOptionChange(
        key,
        savedOptions[key],
        options[key],
      );
      if (!useNewValue?.toLowerCase()?.includes("y")) {
        options[key] = savedOptions[key];
        optionsToSave[key] = savedOptions[key];
      }
    }
  }
}

/**
 * Prompts user for interactive confirmation when an option differs from saved configuration.
 */
function promptOptionChange(
  key: string,
  original: unknown,
  newValue: unknown,
): string | null {
  return prompt(
    `${key} differs from saved.\n\toriginal: ${
      JSON.stringify(original)
    }\n\tnew: ${JSON.stringify(newValue)}\nUse new value (y/N)?`,
    "N",
  );
}

/**
 * Logs an error message, outputs usage instructions, and terminates execution.
 */
function optionError(message: string): void {
  console.error(red(`Error: ${message}`));
  usage();
  Deno.exit(EXIT_CODES.CLI_ERROR);
}

/**
 * Validates that an array only contains allowed values.
 */
function checkArrayOption(values: string[], validValues: string[]): void {
  if (!values.every((value) => validValues.includes(value))) {
    optionError(
      `${values} contains one or more invalid value. Supported values are ${
        validValues.join(
          ",",
        )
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
  console.log(`  ${green("-h, --help".padEnd(38))} Show this help message\n`);
}

/**
 * Generates a shell tab-completion script for `bash`, `zsh`, or `fish`.
 */
export function generateShellCompletion(
  shell?: string,
  programName = "humblebundle-ebook-downloader",
): string {
  const detected = (shell || "").trim().toLowerCase() || "bash";
  const commands = Object.values(COMMANDS);
  const longFlags: string[] = ["--help"];
  const shortFlags: string[] = ["-h"];

  for (const key of Object.keys(argDescriptions)) {
    const kebab = toKebabCase(key);
    longFlags.push(`--${kebab}`);
    if (argBooleans.includes(key)) {
      longFlags.push(`--no-${kebab}`);
    }
    for (const a of getAliasList(key)) {
      if (a.length === 1) shortFlags.push(`-${a}`);
    }
  }

  const valueCompletions: Record<string, string> = {
    format: SUPPORTED_FORMATS.join(" "),
    audioFormat: SUPPORTED_AUDIO_FORMATS.join(" "),
    platform: [
      ...new Set([
        ...Object.values(Platform),
        ...Object.values(TrovePlatform),
      ]),
    ].join(" "),
    videoQuality: SUPPORTED_VIDEO_QUALITIES.join(" "),
    sort: "size date name",
  };
  const fnName = `_${sanitizeProgramVar(programName)}`;

  if (detected === "fish") {
    const lines = [
      `# Fish completions for ${programName}`,
      `complete -c ${programName} -f`,
    ];
    for (const cmd of commands) {
      const desc = (COMMAND_DESCRIPTIONS[cmd] ?? "").replace(/'/g, "\\'");
      lines.push(
        `complete -c ${programName} -n "__fish_use_subcommand" -a "${cmd}" -d '${desc}'`,
      );
    }
    lines.push(
      `complete -c ${programName} -n "__fish_seen_subcommand_from completions" -a "bash zsh fish" -d 'Shell name'`,
    );
    for (const [key, rawDesc] of Object.entries(argDescriptions)) {
      const kebab = toKebabCase(key);
      const desc = rawDesc.split(".")[0].replace(/'/g, "\\'");
      const short = getShortAlias(key);
      const shortPart = short ? ` -s ${short}` : "";
      const valWords = valueCompletions[key];
      const valPart = valWords
        ? ` -xa "${valWords}"`
        : key === "downloadFolder"
        ? ` -xa "(__fish_complete_directories)"`
        : key === "logFile" || key === "config" || key === "authToken"
        ? " -rF"
        : "";
      lines.push(
        `complete -c ${programName}${shortPart} -l ${kebab}${valPart} -d '${desc}'`,
      );
      if (OPTION_SCHEMA[key]?.type === "boolean") {
        lines.push(
          `complete -c ${programName} -l no-${kebab} -d 'Disable ${kebab}'`,
        );
      }
    }
    return `${lines.join("\n")}\n`;
  }

  if (detected === "zsh") {
    const cmdEntries = commands
      .map((c) => `'${c}:${(COMMAND_DESCRIPTIONS[c] ?? "").replace(/'/g, "")}'`)
      .join(" ");
    const flagEntries: string[] = [];
    for (const [key, rawDesc] of Object.entries(argDescriptions)) {
      const kebab = toKebabCase(key);
      const desc = rawDesc.split(".")[0].replace(/['[\]]/g, "");
      const short = getShortAlias(key);
      const valWords = valueCompletions[key];
      const repeatable = OPTION_SCHEMA[key]?.type === "string[]" ? "*" : "";
      const action = valWords
        ? `:value:(${valWords})`
        : key === "downloadFolder"
        ? ":folder:_files -/"
        : key === "logFile" || key === "config" || key === "authToken"
        ? ":file:_files"
        : "";
      if (short) {
        const prefix = repeatable ? "*" : `'(-${short} --${kebab})'`;
        flagEntries.push(
          `${prefix}{-${short},--${kebab}}'[${desc}]${action}'`,
        );
      } else {
        flagEntries.push(`'${repeatable}--${kebab}[${desc}]${action}'`);
      }
      if (OPTION_SCHEMA[key]?.type === "boolean" && key !== "help") {
        flagEntries.push(`'--no-${kebab}[Disable ${kebab}]'`);
      }
    }
    return `#compdef ${programName}
${fnName}() {
  local -a commands
  commands=(${cmdEntries})
  if (( CURRENT == 2 )); then
    _describe 'command' commands
  fi
  _arguments ${flagEntries.join(" ")}
}
compdef ${fnName} ${programName}
`;
  }

  // Default: bash
  const allWords = [...commands, ...longFlags, ...shortFlags].join(" ");
  return `# Bash completions for ${programName}
${fnName}() {
  local cur prev
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  case "\${prev}" in
    completions)
      COMPREPLY=( $(compgen -W "bash zsh fish" -- "\${cur}") )
      return 0
      ;;
    -f|--format)
      local IFS=$'\\n'
      set -f
      COMPREPLY=( $(compgen -W "${valueCompletions.format}" -- "\${cur}") )
      set +f
      return 0
      ;;
    -a|--audio-format)
      COMPREPLY=( $(compgen -W "${valueCompletions.audioFormat}" -- "\${cur}") )
      return 0
      ;;
    -p|--platform)
      COMPREPLY=( $(compgen -W "${valueCompletions.platform}" -- "\${cur}") )
      return 0
      ;;
    -q|--video-quality)
      COMPREPLY=( $(compgen -W "${valueCompletions.videoQuality}" -- "\${cur}") )
      return 0
      ;;
    -d|--download-folder)
      COMPREPLY=( $(compgen -d -- "\${cur}") )
      return 0
      ;;
    --log-file|-c|--config|-t|--auth-token)
      COMPREPLY=( $(compgen -f -- "\${cur}") )
      return 0
      ;;
    --sort)
      COMPREPLY=( $(compgen -W "size date name" -- "\${cur}") )
      return 0
      ;;
  esac
  COMPREPLY=( $(compgen -W "${allWords}" -- "\${cur}") )
}
complete -F ${fnName} ${programName}
`;
}
