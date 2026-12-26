import { assert, assertEquals } from "@std/assert";
import {
  applyConfigAndEnv,
  findClosestCliFlag,
  findClosestCommand,
  generateShellCompletion,
  handleUnknownCliArg,
  initializeOptionsToSave,
  isOptionExplicitlySet,
  isOptionValueEqual,
  validateInitialOptions,
} from "../../utils/options.ts";
import {
  DEFAULT_AUDIO_FORMATS,
  DEFAULT_FORMATS,
} from "../../utils/constants.ts";
import { parseItemIndexRanges } from "../../utils/generic.ts";
import { Options } from "../../types/general.ts";

Deno.test("isOptionValueEqual - handles primitives and arrays", () => {
  // Primitives
  assertEquals(isOptionValueEqual(true, true), true);
  assertEquals(isOptionValueEqual(true, false), false);
  assertEquals(isOptionValueEqual("hello", "hello"), true);
  assertEquals(isOptionValueEqual("hello", "world"), false);
  assertEquals(isOptionValueEqual(5, 5), true);
  assertEquals(isOptionValueEqual(5, 10), false);

  // Arrays
  assertEquals(isOptionValueEqual(["epub", "pdf"], ["epub", "pdf"]), true);
  assertEquals(isOptionValueEqual(["epub", "pdf"], ["pdf", "epub"]), false);
  assertEquals(isOptionValueEqual(["epub"], ["epub", "pdf"]), false);
  assertEquals(isOptionValueEqual([], []), true);
  assertEquals(isOptionValueEqual(["epub"], null), false);
});

Deno.test("isOptionExplicitlySet - detects camelCase, kebab-case, and aliases", () => {
  const args = [
    "--download-folder",
    "/tmp/dl",
    "-t",
    "token123",
    "--parallel=8",
  ];

  assertEquals(isOptionExplicitlySet("downloadFolder", args), true);
  assertEquals(isOptionExplicitlySet("authToken", args), true);
  assertEquals(isOptionExplicitlySet("parallel", args), true);
  assertEquals(isOptionExplicitlySet("dedup", args), false);
  assertEquals(isOptionExplicitlySet("bundleFolders", args), false);

  const negatedArgs = ["--no-dedup", "--no-bundle-folders"];
  assertEquals(isOptionExplicitlySet("dedup", negatedArgs), true);
  assertEquals(isOptionExplicitlySet("bundleFolders", negatedArgs), true);
});

Deno.test("initializeOptionsToSave - returns clean template without argNoSave keys", () => {
  const template = initializeOptionsToSave();
  assertEquals(template.dedup, true);
  assertEquals(template.bundleFolders, true);
  assertEquals(template.productFolders, true);
  assertEquals(template.humanFileNames, false);
  assertEquals(template.parallel, 5);
  assertEquals(template.format, DEFAULT_FORMATS);
  assertEquals(template.audioFormat, DEFAULT_AUDIO_FORMATS);
  assertEquals(template.videoQuality, ["best"]);
  assertEquals(Object.hasOwn(template, "authToken"), false);
  assertEquals(Object.hasOwn(template, "downloadFolder"), false);
  assertEquals(Object.hasOwn(template, "update"), false);
});

Deno.test("validateInitialOptions & generateShellCompletion - completions works without folder or token", () => {
  const options = {
    _: ["completions", "fish"],
    downloadFolder: "",
    authToken: "",
  } as unknown as Options;

  validateInitialOptions(options);
  assertEquals(options.command, "completions");

  const bashScript = generateShellCompletion("bash");
  assert(bashScript.includes("complete -F"));
  assert(bashScript.includes("unclaimed"));

  const zshScript = generateShellCompletion("zsh");
  assert(zshScript.includes("#compdef"));
  assert(zshScript.includes("--bundle-key"));

  const fishScript = generateShellCompletion("fish");
  assert(fishScript.includes("complete -c humblebundle-ebook-downloader"));
  assert(fishScript.includes("-l link-duplicates"));
});

Deno.test("validateInitialOptions - valid ebook command", () => {
  const options: Options = {
    _: ["ebooks"],
    downloadFolder: "/tmp/downloads",
    authToken: "valid_token",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
  };

  validateInitialOptions(options);
  assertEquals(options.command, "ebooks");

  options._ = ["video"];
  validateInitialOptions(options);
  assertEquals(options.command, "videos");

  options._ = ["audio"];
  validateInitialOptions(options);
  assertEquals(options.command, "audio");
});

Deno.test("validateInitialOptions - checksums command does not require authToken", () => {
  const options: Options = {
    _: ["checksums"],
    downloadFolder: "/tmp/downloads",
    authToken: "",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
  };

  validateInitialOptions(options);
  assertEquals(options.command, "checksums");
});

Deno.test("validateInitialOptions - defaults to ebooks when command is omitted", () => {
  const options: Options = {
    _: [],
    downloadFolder: "/tmp/downloads",
    authToken: "valid_token",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
  };

  validateInitialOptions(options);
  assertEquals(options.command, "ebooks");

  options._ = ["video"];
  validateInitialOptions(options);
  assertEquals(options.command, "videos");

  options._ = ["audio"];
  validateInitialOptions(options);
  assertEquals(options.command, "audio");
});

Deno.test("applyConfigAndEnv - applies .humblerc.json and HUMBLE_* env vars while respecting explicit CLI flags", () => {
  const options: Options = {
    _: ["ebooks"],
    downloadFolder: "/cli/dl",
    authToken: "",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
  };

  const cliArgs = ["--download-folder", "/cli/dl"];
  const env = {
    HUMBLE_AUTH_TOKEN: "env_token_xyz",
    HUMBLE_DOWNLOAD_FOLDER: "/env/dl", // should be ignored because --download-folder is in cliArgs
    HUMBLE_PARALLEL: "12",
    HUMBLE_FORMAT: "cbz, pdf_hd",
    HUMBLE_OPF: "true",
  };
  const rcConfig: Partial<Options> = {
    authToken: "rc_token_old", // should be overridden by HUMBLE_AUTH_TOKEN
    humanFileNames: true,
    covers: true,
  };

  applyConfigAndEnv(options, cliArgs, env, rcConfig);

  assertEquals(options.downloadFolder, "/cli/dl");
  assertEquals(options.authToken, "env_token_xyz");
  assertEquals(options.parallel, 12);
  assertEquals(options.format, ["cbz", "pdf_hd"]);
  assertEquals(options.opf, true);
  assertEquals(options.humanFileNames, true);
  assertEquals(options.covers, true);
});

Deno.test("applyConfigAndEnv - maps OPTION_SCHEMA boolean and number env vars", () => {
  const options: Options = {
    _: ["ebooks"],
    downloadFolder: "/tmp/dl",
    authToken: "",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
  };

  applyConfigAndEnv(options, [], {
    HUMBLE_STRICT_CHECKSUMS: "true",
    HUMBLE_TRASH_MAX_AGE: "45",
  }, {});

  assertEquals(options.strictChecksums, true);
  assertEquals(options.trashMaxAge, 45);
});

Deno.test("generateShellCompletion - zsh includes short flags, --no- options, and value completions", () => {
  const zsh = generateShellCompletion("zsh");
  assertEquals(zsh.includes("{-d,--download-folder}"), true);
  assertEquals(zsh.includes("--no-dedup["), true);
  assertEquals(zsh.includes("{-f,--format}"), true);
  assertEquals(zsh.includes("cleanuptrash"), true);

  const fish = generateShellCompletion("fish");
  assertEquals(fish.includes("-l no-dedup"), true);
  assertEquals(fish.includes("bash zsh fish"), true);
});

Deno.test("isOptionExplicitlySet - detects bundled short flags like -nu", () => {
  assertEquals(isOptionExplicitlySet("dryRun", ["-nu"]), true);
  assertEquals(isOptionExplicitlySet("update", ["-nu"]), true);
  assertEquals(isOptionExplicitlySet("verbose", ["-nu"]), false);
});

Deno.test("applyConfigAndEnv - normalizes kebab-case keys in config object", () => {
  const options: Options = {
    _: ["ebooks"],
    downloadFolder: "/tmp/dl",
    authToken: "",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
  };
  const configured = applyConfigAndEnv(options, [], {}, {
    "human-file-names": true,
  } as Partial<Options>);
  assertEquals(options.humanFileNames, true);
  assertEquals(configured.has("humanFileNames"), true);
});

Deno.test("isOptionExplicitlySet - ignores attached short values and flag arguments", () => {
  assertEquals(isOptionExplicitlySet("downloadFolder", ["-d/tmp/out"]), true);
  assertEquals(isOptionExplicitlySet("authToken", ["-d/tmp/out"]), false);
  assertEquals(isOptionExplicitlySet("platform", ["-d/tmp/out"]), false);
  assertEquals(isOptionExplicitlySet("dryRun", ["--filter", "-n"]), false);
  assertEquals(findClosestCliFlag("--dryrun"), "--dry-run");
  assertEquals(findClosestCommand("eboks"), "ebooks");
  assertEquals(handleUnknownCliArg("--help"), true);
  assertEquals(handleUnknownCliArg("-h"), true);
  assertEquals(handleUnknownCliArg("--retries"), true);
  assertEquals(handleUnknownCliArg("--limit"), true);
});

Deno.test("applyConfigAndEnv - resolves named profile from config.profiles", () => {
  const options: Options = {
    _: [],
    downloadFolder: "",
    authToken: "",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
    profile: "comics",
  };
  applyConfigAndEnv(options, ["--profile", "comics"], {}, {
    parallel: 3,
    profiles: {
      comics: {
        command: "ebooks",
        downloadFolder: "/tmp/comics",
        format: ["cbz", "cbr"],
        comicInfo: true,
      },
    },
  });
  assertEquals(options.downloadFolder, "/tmp/comics");
  assertEquals(options.format, ["cbz", "cbr"]);
  assertEquals(options.comicInfo, true);
  assertEquals(options.parallel, 3);
  assertEquals(options._, ["ebooks"]);
});

Deno.test("options - preserves comma in webhookHeader, omits comicInfo from saved defaults, and quotes zsh completions", () => {
  const saved = initializeOptionsToSave();
  assertEquals("comicInfo" in saved, false);

  const options: Options = {
    _: [],
    downloadFolder: "/tmp/out",
    authToken: "",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
  };
  applyConfigAndEnv(
    options,
    [],
    { HUMBLE_WEBHOOK_HEADER: "Accept: text/html, application/json" },
    {},
  );
  assertEquals(options.webhookHeader, ["Accept: text/html, application/json"]);

  const zsh = generateShellCompletion("zsh");
  assertEquals(zsh.includes("'*'{-f,--format}"), true);
  assertEquals(zsh.includes("*{ -f"), false);
  assertEquals(zsh.includes(" *{-f"), false);

  const bash = generateShellCompletion("bash");
  assertEquals(bash.includes("--no-help"), false);
  assertEquals(bash.includes("--webhook-format"), true);

  const fish = generateShellCompletion("fish");
  assertEquals(fish.includes("-l no-help"), false);

  assertEquals(findClosestCliFlag("-dry-run"), "--dry-run");
});

Deno.test("parseItemIndexRanges & new commands - validates choices, details, search, and -i ranges", () => {
  const valid = parseItemIndexRanges(["1,3,5-7", "10"]);
  assertEquals(valid.error, undefined);
  assertEquals([...(valid.indices ?? [])], [1, 3, 5, 6, 7, 10]);

  assert(parseItemIndexRanges("0").error !== undefined);
  assert(parseItemIndexRanges("5-2").error !== undefined);
  assert(parseItemIndexRanges("abc").error !== undefined);

  // `choices` works without downloadFolder (only needs authToken)
  const choicesOpts = {
    _: ["list-choices", "december-2026"],
    downloadFolder: "",
    authToken: "ory_session_abc=val",
  } as unknown as Options;
  validateInitialOptions(choicesOpts);
  assertEquals(choicesOpts.command, "choices");

  // `details <key>` and multi-word `search` validate cleanly
  const detailsOpts = {
    _: ["info", "gk-123"],
    downloadFolder: "/tmp/dl",
    authToken: "tok",
  } as unknown as Options;
  validateInitialOptions(detailsOpts);
  assertEquals(detailsOpts.command, "details");

  const searchOpts = {
    _: ["find", "programming", "rust"],
    downloadFolder: "/tmp/dl",
    authToken: "tok",
  } as unknown as Options;
  validateInitialOptions(searchOpts);
  assertEquals(searchOpts.command, "search");

  const bash = generateShellCompletion("bash");
  assert(bash.includes("choices"));
  assert(bash.includes("details"));
  assert(bash.includes("search"));
  assert(bash.includes("--field"));
  assert(bash.includes("--items"));
});

Deno.test("applyConfigAndEnv - parses and validates .humblerc.json rules and profile rules", () => {
  const opts = {
    downloadFolder: "/tmp/out",
    authToken: "tok",
    format: [...DEFAULT_FORMATS],
    audioFormat: [...DEFAULT_AUDIO_FORMATS],
    videoQuality: ["best"],
    platform: ["ebook"],
    parallel: 5,
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    profile: "comics",
  } as Options;

  applyConfigAndEnv(opts, [], {}, {
    rules: [
      { match: "o'reilly", format: ["epub"] },
    ],
    profiles: {
      comics: {
        rules: [
          {
            match: "image|dark horse",
            format: ["cb?"],
            "comic-info": true,
            "output-template": "Comics/{bundle}/{product}.{ext}",
          } as unknown as NonNullable<Options["rules"]>[number],
        ],
      },
    },
  });

  assertEquals(opts.rules?.length, 1);
  assertEquals(opts.rules?.[0].match, "image|dark horse");
  assertEquals(opts.rules?.[0].format, ["cb?"]);
  assertEquals(opts.rules?.[0].comicInfo, true);
  assertEquals(
    opts.rules?.[0].outputTemplate,
    "Comics/{bundle}/{product}.{ext}",
  );
});

Deno.test("generateShellCompletion - includes duplicates, --watch, --dedup-disk, --export-sums, --cookies-from-browser", () => {
  for (const shell of ["bash", "zsh", "fish"]) {
    const script = generateShellCompletion(shell);
    const prefix = shell === "fish" ? "-l " : "--";
    assert(script.includes("duplicates"), `${shell} missing duplicates`);
    assert(script.includes(`${prefix}watch`), `${shell} missing watch`);
    assert(
      script.includes(`${prefix}dedup-disk`),
      `${shell} missing dedup-disk`,
    );
    assert(
      script.includes(`${prefix}export-sums`),
      `${shell} missing export-sums`,
    );
    assert(
      script.includes(`${prefix}cookies-from-browser`),
      `${shell} missing cookies-from-browser`,
    );
  }
});
