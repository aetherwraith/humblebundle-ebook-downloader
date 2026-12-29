import { dirname, resolve } from "@std/path";
import { formatBytes, formatTime } from "./formatNumbers.ts";
import { stripAnsi } from "./generic.ts";

/**
 * Payload options for a progress bar.
 */
interface Payload {
  file?: string;
  type?: "bytes" | "number";
  [key: string]: unknown;
}

const ESC = "\x1b";
const CSI = `${ESC}[`;
const MOVE_UP = (n: number) => `${CSI}${n}A`;
const CLEAR_LINE = `${CSI}2K`; // Clear entire line
const MOVE_LEFT = `${CSI}1G`; // Move to column 1
const textEncoder = new TextEncoder();

/**
 * Writes raw text directly to `Deno.stdout` in a loop (handling partial writes and
 * ignoring `BrokenPipe`), bypassing any `MultiBarWrapper` console monkey-patching.
 * Use this for machine-readable `--json` output so it is never swallowed.
 */
export function writeRawStdout(text: string): void {
  const bytes = textEncoder.encode(text);
  let offset = 0;
  try {
    while (offset < bytes.byteLength) {
      const n = Deno.stdout.writeSync(bytes.subarray(offset));
      if (n <= 0) break;
      offset += n;
    }
  } catch {
    // Ignore BrokenPipe or closed stdout stream
  }
}

function charDisplayWidth(cp: number): number {
  // Zero-width combining diacritics & variation selectors
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0x200d
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3ffff)
  ) {
    return 2;
  }
  return 1;
}

/**
 * Estimates terminal display width of a plain (ANSI-stripped) string,
 * counting CJK/fullwidth/emoji code points as 2 columns to avoid cursor wrap drift.
 */
function estimateDisplayWidth(plain: string): number {
  let width = 0;
  for (const ch of plain) {
    width += charDisplayWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

function truncateToDisplayWidth(plain: string, maxCols: number): string {
  let width = 0;
  let out = "";
  for (const ch of plain) {
    const w = charDisplayWidth(ch.codePointAt(0) ?? 0);
    if (width + w > maxCols) break;
    out += ch;
    width += w;
  }
  return out;
}

/**
 * Custom wrapper for managing multiple terminal progress bars simultaneously
 * without external Curses/ANSI dependencies.
 */
export class MultiBarWrapper {
  private bars: SingleBarWrapper[] = [];
  private lastLineCount = 0;
  private lastRender = 0;
  private renderTimeout: ReturnType<typeof setTimeout> | undefined;
  private summaryInterval: ReturnType<typeof setInterval> | undefined;
  private readonly isTerminal = Deno.stdout.isTerminal();
  private summaryText?: string;
  private summaryProvider?: () => string | undefined;
  private verbose = false;
  private quietTerminal = false;
  private logFilePath?: string;
  private logDirEnsured = false;
  private logBuffer: string[] = [];
  private logFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private cachedColumns = 80;
  private lastColumnsCheck = 0;

  // Re-entrant console patch stack so overlapping MultiBarWrapper instances restore cleanly
  private static activeStack: MultiBarWrapper[] = [];
  private static baseConsole?: {
    log: typeof console.log;
    warn: typeof console.warn;
    error: typeof console.error;
    info: typeof console.info;
  };

  constructor(
    options: {
      verbose?: boolean;
      quietTerminal?: boolean;
      logFilePath?: string;
    } = {},
  ) {
    if (options.verbose !== undefined) {
      this.verbose = Boolean(options.verbose);
    }
    if (options.quietTerminal !== undefined) {
      this.quietTerminal = Boolean(options.quietTerminal);
    }
    if (options.logFilePath) {
      this.logFilePath = resolve(options.logFilePath);
    }

    if (!MultiBarWrapper.baseConsole) {
      MultiBarWrapper.baseConsole = {
        log: console.log,
        warn: console.warn,
        error: console.error,
        info: console.info,
      };
    }
    MultiBarWrapper.activeStack.push(this);

    const route =
      (method: "log" | "warn" | "error" | "info") => (...args: unknown[]) => {
        const top = MultiBarWrapper.activeStack[
          MultiBarWrapper.activeStack.length - 1
        ];
        if (!top) {
          MultiBarWrapper.baseConsole?.[method](...args);
          return;
        }
        if (method === "error") {
          top.error(...args);
        } else {
          top.log(...args);
        }
      };

    if (MultiBarWrapper.activeStack.length === 1) {
      console.log = route("log");
      console.warn = route("warn");
      console.error = route("error");
      console.info = route("info");
    }
  }

  /**
   * Configures verbose console output and file logging destination.
   */
  configureLogger(config: { verbose?: boolean; logFilePath?: string }) {
    if (config.verbose !== undefined) {
      this.verbose = config.verbose;
    }
    if (config.logFilePath !== undefined) {
      this.flushLogs();
      this.logFilePath = config.logFilePath
        ? resolve(config.logFilePath)
        : undefined;
      this.logDirEnsured = false;
      this.logFlushCount = 0;
    }
  }

  private stopped = false;
  private logFlushCount = 0;

  /**
   * Flushes any buffered log entries synchronously to `logFilePath`.
   */
  flushLogs() {
    if (this.logFlushTimer) {
      clearTimeout(this.logFlushTimer);
      this.logFlushTimer = undefined;
    }
    if (!this.logFilePath || this.logBuffer.length === 0) {
      this.logBuffer = [];
      return;
    }
    const payload = this.logBuffer.join("");
    this.logBuffer = [];
    this.logFlushCount++;
    try {
      if (!this.logDirEnsured) {
        Deno.mkdirSync(dirname(this.logFilePath), { recursive: true });
        this.logDirEnsured = true;
      }
      if (this.logFlushCount === 1 || this.logFlushCount % 100 === 0) {
        try {
          const st = Deno.statSync(this.logFilePath);
          if (st.isFile && st.size > 5 * 1024 * 1024) {
            Deno.renameSync(this.logFilePath, `${this.logFilePath}.1`);
          }
        } catch {
          // Log file does not exist yet
        }
      }
      Deno.writeTextFileSync(this.logFilePath, payload, {
        append: true,
        create: true,
      });
    } catch {
      // Ignore file log errors so downloads are never interrupted
    }
  }

  private writeToFile(level: "INFO" | "ERROR" | "DEBUG", message: string) {
    if (!this.logFilePath) return;
    const cleanMsg = stripAnsi(message);
    const line = `[${new Date().toISOString()}] [${level}] ${cleanMsg}\n`;
    this.logBuffer.push(line);
    // Flush immediately once stopped so post-stop logs are never lost on process exit
    if (this.stopped || this.logBuffer.length >= 50) {
      this.flushLogs();
    } else if (!this.logFlushTimer) {
      this.logFlushTimer = setTimeout(() => {
        this.logFlushTimer = undefined;
        this.flushLogs();
      }, 150);
      try {
        Deno.unrefTimer(this.logFlushTimer as unknown as number);
      } catch {
        // Ignore if unrefTimer unavailable
      }
    }
  }

  create(
    total: number,
    startValue: number,
    payload: Payload = {},
  ): SingleBarWrapper {
    const bar = new SingleBarWrapper(this, total, startValue, payload);
    this.bars.push(bar);
    this.render();
    return bar;
  }

  remove(bar: SingleBarWrapper) {
    const index = this.bars.indexOf(bar);
    if (index > -1) {
      this.bars.splice(index, 1);
      this.render();
    }
  }

  setSummary(text?: string) {
    this.summaryProvider = undefined;
    this.summaryText = text;
    this.render();
  }

  /**
   * Registers a lazy summary generator evaluated only when `doRender()` actually
   * draws to a TTY (<= 10Hz, 0Hz in non-TTY/quiet modes).
   * Starts a lightweight unref'd 500ms refresh while active on a TTY so rolling
   * speed decays cleanly to 0 B/s if a transfer stalls.
   */
  setSummaryProvider(provider?: () => string | undefined) {
    this.summaryProvider = provider;
    if (this.summaryInterval) {
      clearInterval(this.summaryInterval);
      this.summaryInterval = undefined;
    }
    if (!provider) {
      this.summaryText = undefined;
    } else if (this.isTerminal && !this.quietTerminal && !this.stopped) {
      this.summaryInterval = setInterval(() => {
        if (!this.stopped) this.render();
      }, 500);
      try {
        Deno.unrefTimer(this.summaryInterval as unknown as number);
      } catch {
        // Ignore if unrefTimer unavailable
      }
    }
    this.render();
  }

  private printTerminalLine(
    joined: string,
    stream: "stdout" | "stderr" = "stdout",
  ) {
    if (!this.stopped) {
      this.clearBars();
    }
    if (stream === "stderr") {
      (MultiBarWrapper.baseConsole?.error ?? console.error)(joined);
    } else {
      (MultiBarWrapper.baseConsole?.log ?? console.log)(joined);
    }
    if (!this.stopped) {
      this.lastLineCount = 0;
      this.render();
    }
  }

  private formatMessages(messages: unknown[]): string {
    return messages
      .map((m) => (typeof m === "string" ? m : Deno.inspect(m)))
      .join(" ");
  }

  log(...messages: unknown[]) {
    const joined = this.formatMessages(messages);
    this.writeToFile("INFO", joined);
    if (this.quietTerminal) return;
    this.printTerminalLine(joined, "stdout");
  }

  error(...messages: unknown[]) {
    const joined = this.formatMessages(messages);
    this.writeToFile("ERROR", joined);
    if (this.quietTerminal) return;
    this.printTerminalLine(joined, "stderr");
  }

  /**
   * Logs diagnostic/debug messages to the log file, and only prints to the terminal
   * when `--verbose` (`-v`) is enabled.
   */
  debug(...messages: unknown[]) {
    const joined = this.formatMessages(messages);
    this.writeToFile("DEBUG", joined);
    if (this.verbose && !this.quietTerminal) {
      this.printTerminalLine(joined);
    }
  }

  stop() {
    if (this.stopped) return;
    if (this.renderTimeout) {
      clearTimeout(this.renderTimeout);
      this.renderTimeout = undefined;
    }
    if (this.summaryInterval) {
      clearInterval(this.summaryInterval);
      this.summaryInterval = undefined;
    }

    // Ensure one final render to show 100% before marking stopped
    this.doRender();
    this.lastLineCount = 0;
    this.stopped = true;
    this.flushLogs();

    // Restore console methods once the last active MultiBarWrapper stops
    const stackIdx = MultiBarWrapper.activeStack.lastIndexOf(this);
    if (stackIdx !== -1) {
      MultiBarWrapper.activeStack.splice(stackIdx, 1);
    }
    if (
      MultiBarWrapper.activeStack.length === 0 &&
      MultiBarWrapper.baseConsole
    ) {
      console.log = MultiBarWrapper.baseConsole.log;
      console.warn = MultiBarWrapper.baseConsole.warn;
      console.error = MultiBarWrapper.baseConsole.error;
      console.info = MultiBarWrapper.baseConsole.info;
      MultiBarWrapper.baseConsole = undefined;
    }
  }

  private clearBars() {
    if (this.stopped) return;
    if (this.lastLineCount > 0 && this.isTerminal) {
      let output = MOVE_UP(this.lastLineCount);
      for (let i = 0; i < this.lastLineCount; i++) {
        output += `${CLEAR_LINE}\n`;
      }
      output += MOVE_UP(this.lastLineCount);
      writeRawStdout(output);
    }
  }

  render(force = false) {
    if (this.stopped || this.quietTerminal || !this.isTerminal) return;
    const now = Date.now();
    const elapsed = now - this.lastRender;
    if (!force && elapsed < 100) {
      if (!this.renderTimeout) {
        this.renderTimeout = setTimeout(() => {
          this.renderTimeout = undefined;
          this.render();
        }, Math.max(1, 100 - elapsed));
        try {
          Deno.unrefTimer(this.renderTimeout as unknown as number);
        } catch {
          // Ignore if unrefTimer unavailable
        }
      }
      return;
    }

    if (this.renderTimeout) {
      clearTimeout(this.renderTimeout);
      this.renderTimeout = undefined;
    }

    this.lastRender = now;
    this.doRender();
  }

  private doRender() {
    if (this.stopped || this.quietTerminal || !this.isTerminal) {
      return;
    }

    let output = "";

    // 1. Move cursor up and clear based on last render
    if (this.lastLineCount > 0) {
      output += MOVE_UP(this.lastLineCount);
    }

    const lines: string[] = [];
    const now = Date.now();
    if (now - this.lastColumnsCheck > 1000) {
      this.lastColumnsCheck = now;
      try {
        this.cachedColumns = Deno.consoleSize().columns || 80;
      } catch {
        this.cachedColumns = 80;
      }
    }
    const columns = Math.max(1, this.cachedColumns);

    for (const bar of this.bars) {
      lines.push(bar.renderString(columns));
    }
    const resolvedSummary = this.summaryProvider
      ? this.summaryProvider()
      : this.summaryText;
    if (resolvedSummary) {
      const maxLen = Math.max(1, columns - 1);
      const plainSummary = stripAnsi(resolvedSummary);
      const safeSummary = estimateDisplayWidth(plainSummary) > maxLen
        ? truncateToDisplayWidth(plainSummary, maxLen)
        : resolvedSummary;
      lines.push(safeSummary);
    }

    // Print new lines and count physical terminal rows (accounting for wrapped lines & CJK width)
    let renderedRows = 0;
    for (const rawLine of lines) {
      const subLines = rawLine.split(/\r?\n/);
      for (const line of subLines) {
        output += `${CLEAR_LINE}${MOVE_LEFT}${line}\n`;
        const visLen = estimateDisplayWidth(stripAnsi(line));
        renderedRows += Math.max(1, Math.ceil(visLen / columns));
      }
    }

    // If we have fewer lines than before, clear the leftovers
    if (renderedRows < this.lastLineCount) {
      for (let i = renderedRows; i < this.lastLineCount; i++) {
        output += `${CLEAR_LINE}\n`;
      }
      const diff = this.lastLineCount - renderedRows;
      if (diff > 0) {
        output += MOVE_UP(diff);
      }
    }

    if (output) {
      writeRawStdout(output);
    }

    this.lastLineCount = renderedRows;
  }
}

/**
 * Represents an individual progress bar within a MultiBarWrapper.
 */
export class SingleBarWrapper {
  private parent: MultiBarWrapper;
  private total: number;
  private value: number;
  private payload: Payload;
  private startTime: number;

  constructor(
    parent: MultiBarWrapper,
    total: number,
    startValue: number,
    payload: Payload,
  ) {
    this.parent = parent;
    this.total = total;
    this.value = startValue;
    this.payload = payload;
    this.startTime = Date.now();
  }

  /**
   * Increments the current progress value by amount.
   */
  increment(amount: number = 1, payload?: Payload) {
    this.value += amount;
    if (payload) {
      this.payload = { ...this.payload, ...payload };
    }
    this.parent.render();
  }

  /**
   * Sets the current progress value directly.
   */
  update(value: number, payload?: Payload) {
    this.value = value;
    if (payload) {
      this.payload = { ...this.payload, ...payload };
    }
    this.parent.render();
  }

  /**
   * Updates the total value for this progress bar.
   */
  setTotal(total: number) {
    this.total = total;
    this.parent.render();
  }

  /**
   * Returns the total target value.
   */
  getTotal(): number {
    return this.total;
  }

  /**
   * Returns the current progress value.
   */
  getValue(): number {
    return this.value;
  }

  stop() {}

  // Renamed to renderString for manual rendering
  renderString(width: number): string {
    const now = Date.now();
    const rawElapsed = (now - this.startTime) / 1000;
    const elapsedSeconds = Math.max(rawElapsed, 0.001);

    // Calculate rate and ETA
    let etaSeconds = 0;
    if (this.value > 0 && this.total > 0 && rawElapsed >= 0.05) {
      const rate = this.value / elapsedSeconds;
      const remaining = Math.max(0, this.total - this.value);
      etaSeconds = remaining / rate;
    }

    // Format Times
    const elapsedStr = formatTime(rawElapsed);
    const etaStr = (this.value > 0 && this.total > 0 && rawElapsed >= 0.05)
      ? formatTime(etaSeconds)
      : "--:--";

    const pct = this.total > 0 ? this.value / this.total : 0;
    const percent = Math.min(Math.max(pct * 100, 0), 100).toFixed(2).padStart(
      6,
      " ",
    );

    const type = this.payload.type || "number";
    let stats = "";
    if (type === "bytes") {
      const formattedCompleted = formatBytes(this.value);
      const speed = rawElapsed >= 0.1
        ? `${formatBytes(this.value / elapsedSeconds)}/s`
        : "0 B/s";
      if (this.total > 0) {
        const formattedTotal = formatBytes(this.total);
        stats = `${formattedCompleted}/${formattedTotal} (${speed})`;
      } else {
        stats = `${formattedCompleted} (${speed})`;
      }
    } else {
      stats = `${this.value}/${this.total}`;
    }

    let text = "";
    const baseTemplate = ` ${percent}% | ${elapsedStr}/${etaStr} | ${stats} |`;
    const baseLen = baseTemplate.length;
    if (this.payload.file) {
      const availableForFile = Math.max(4, width - baseLen - 18);
      const rawFile = String(this.payload.file).replace(/[\r\n]+/g, " ");
      const plainFile = stripAnsi(rawFile);
      let displayFile = rawFile;
      if (estimateDisplayWidth(plainFile) > availableForFile) {
        if (availableForFile > 4) {
          const chars = [...plainFile];
          let keptWidth = 0;
          let startIdx = chars.length;
          while (startIdx > 0) {
            const w = charDisplayWidth(chars[startIdx - 1].codePointAt(0) ?? 0);
            if (keptWidth + w > availableForFile - 3) break;
            keptWidth += w;
            startIdx--;
          }
          displayFile = `...${chars.slice(startIdx).join("")}`;
        } else {
          displayFile = truncateToDisplayWidth(plainFile, availableForFile);
        }
      }
      text = ` "${displayFile}"`;
    }

    // Bar drawing
    // [======    ] 100% | 00:12/00:24 | 10MB/20MB | "file"
    const template = `${baseTemplate}${text}`;
    const visibleTemplateLen = estimateDisplayWidth(stripAnsi(template));
    const barWidth = Math.max(width - visibleTemplateLen - 4, 4);
    const clampedPct = Math.max(0, Math.min(pct, 1));
    const filled = Math.round(barWidth * clampedPct);
    const empty = Math.max(0, barWidth - filled);

    const barStr = `[${"=".repeat(filled)}${" ".repeat(empty)}]`;

    return `${barStr}${template}`;
  }
}

/**
 * Logs a message via `progress.log` when available, falling back to `console.log`.
 */
export function progressLog(
  progress: MultiBarWrapper | undefined,
  ...args: unknown[]
): void {
  if (progress) {
    progress.log(...args);
  } else {
    console.log(...args);
  }
}

/**
 * Logs diagnostic messages via `progress.debug` when available, falling back to `progress.log`
 * (for lightweight test mocks that only implement `log`).
 */
export function progressDebug(
  progress: MultiBarWrapper | undefined,
  ...args: unknown[]
): void {
  if (!progress) return;
  if (typeof progress.debug === "function") {
    progress.debug(...args);
  } else {
    progress.log(...args);
  }
}
