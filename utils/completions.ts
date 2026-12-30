import {
  argBooleans,
  argDescriptions,
  COMMAND_DESCRIPTIONS,
  COMMANDS,
  getAliasList,
  getShortAlias,
  OPTION_SCHEMA,
  SUPPORTED_AUDIO_FORMATS,
  SUPPORTED_BROWSERS,
  SUPPORTED_BUNDLE_FIELDS,
  SUPPORTED_CBZ_FORMATS,
  SUPPORTED_EXPORT_SUMS,
  SUPPORTED_FORMATS,
  SUPPORTED_PDF_PRESETS,
  SUPPORTED_VIDEO_QUALITIES,
  SUPPORTED_WEBHOOK_FORMATS,
  toKebabCase,
} from "./constants.ts";
import { Platform } from "../types/bundle.ts";
import { TrovePlatform } from "../types/trove.ts";

function sanitizeProgramVar(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * Generates a shell tab-completion script for `bash`, `zsh`, or `fish`.
 */
export function generateShellCompletion(
  shell?: string,
  programName = "humble-dl",
): string {
  const detected = (shell || "").trim().toLowerCase() || "bash";
  const commands = Object.values(COMMANDS);
  const longFlags = new Set<string>();
  const shortFlags = new Set<string>();

  for (const key of Object.keys(argDescriptions)) {
    const kebab = toKebabCase(key);
    longFlags.add(`--${kebab}`);
    if (argBooleans.includes(key) && key !== "help") {
      longFlags.add(`--no-${kebab}`);
    }
    for (const a of getAliasList(key)) {
      if (a.length === 1) shortFlags.add(`-${a}`);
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
    webhookFormat: SUPPORTED_WEBHOOK_FORMATS.join(" "),
    field: SUPPORTED_BUNDLE_FIELDS.join(" "),
    exportSums: SUPPORTED_EXPORT_SUMS.join(" "),
    cookiesFromBrowser: SUPPORTED_BROWSERS.join(" "),
    cbzFormat: SUPPORTED_CBZ_FORMATS.join(" "),
    pdfPreset: SUPPORTED_PDF_PRESETS.join(" "),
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
      const desc = rawDesc.replace(/\s+/g, " ").replace(/'/g, "\\'");
      const short = getShortAlias(key);
      const shortPart = short ? ` -s ${short}` : "";
      const valWords = valueCompletions[key];
      const isValueFlag = OPTION_SCHEMA[key]?.type !== "boolean";
      const valPart = valWords
        ? ` -xa "${valWords}"`
        : key === "downloadFolder" ||
            key === "calibre" ||
            key === "notInCalibre" ||
            key === "calibreAutoadd"
        ? ` -xa "(__fish_complete_directories)"`
        : key === "logFile" ||
            key === "config" ||
            key === "authToken" ||
            key === "dbSnapshot"
        ? " -rF"
        : isValueFlag
        ? " -r"
        : "";
      lines.push(
        `complete -c ${programName}${shortPart} -l ${kebab}${valPart} -d '${desc}'`,
      );
      if (OPTION_SCHEMA[key]?.type === "boolean" && key !== "help") {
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
      const desc = rawDesc
        .replace(/\s+/g, " ")
        .replace(/['[\]]/g, "")
        .replaceAll(":", "\\:");
      const short = getShortAlias(key);
      const valWords = valueCompletions[key];
      const repeatable = OPTION_SCHEMA[key]?.type === "string[]" ? "*" : "";
      const isValueFlag = OPTION_SCHEMA[key]?.type !== "boolean";
      const action = valWords
        ? `:value:(${valWords})`
        : key === "downloadFolder" ||
            key === "calibre" ||
            key === "notInCalibre" ||
            key === "calibreAutoadd"
        ? ":folder:_files -/"
        : key === "logFile" ||
            key === "config" ||
            key === "authToken" ||
            key === "dbSnapshot"
        ? ":file:_files"
        : isValueFlag
        ? ":value:"
        : "";
      if (short) {
        const prefix = repeatable ? `'*'` : `'(-${short} --${kebab})'`;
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
    -d|--download-folder|--calibre|--not-in-calibre|--calibre-autoadd)
      COMPREPLY=( $(compgen -d -- "\${cur}") )
      return 0
      ;;
    --log-file|-c|--config|-t|--auth-token|--db-snapshot)
      COMPREPLY=( $(compgen -f -- "\${cur}") )
      return 0
      ;;
    --sort)
      COMPREPLY=( $(compgen -W "size date name" -- "\${cur}") )
      return 0
      ;;
    --webhook-format)
      COMPREPLY=( $(compgen -W "${valueCompletions.webhookFormat}" -- "\${cur}") )
      return 0
      ;;
    --field)
      COMPREPLY=( $(compgen -W "${valueCompletions.field}" -- "\${cur}") )
      return 0
      ;;
    --export-sums)
      COMPREPLY=( $(compgen -W "${valueCompletions.exportSums}" -- "\${cur}") )
      return 0
      ;;
    --cookies-from-browser)
      COMPREPLY=( $(compgen -W "${valueCompletions.cookiesFromBrowser}" -- "\${cur}") )
      return 0
      ;;
    --cbz-format)
      COMPREPLY=( $(compgen -W "${valueCompletions.cbzFormat}" -- "\${cur}") )
      return 0
      ;;
    --pdf-preset)
      COMPREPLY=( $(compgen -W "${valueCompletions.pdfPreset}" -- "\${cur}") )
      return 0
      ;;
  esac
  COMPREPLY=( $(compgen -W "${allWords}" -- "\${cur}") )
}
complete -F ${fnName} ${programName}
`;
}
