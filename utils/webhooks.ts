import { userAgent } from "./constants.ts";
import { formatBytes } from "./formatNumbers.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
} from "./progressWrapper.ts";
import { Totals } from "../types/general.ts";

export type WebhookFormat = "generic" | "discord" | "slack" | "ntfy" | "gotify";

function applyCustomHeaders(headers: Headers, customHeaders?: string[]): void {
  for (const raw of customHeaders ?? []) {
    const idx = raw.indexOf(":");
    if (idx > 0) {
      const name = raw.slice(0, idx).trim();
      const val = raw.slice(idx + 1).trim();
      if (name) headers.set(name, val);
    }
  }
}

/**
 * Formats a completion webhook payload & headers for generic JSON, Discord, Slack, ntfy, or Gotify.
 */
export function buildWebhookRequest(
  command: string,
  totals: Totals,
  format: WebhookFormat = "generic",
  customHeaders?: string[],
): { body: string; headers: Headers } {
  const failedCount = totals.failedDownloads?.length ?? 0;
  const transferred = totals.downloadedBytes
    ? ` (${formatBytes(totals.downloadedBytes)})`
    : "";
  const summaryLine =
    `Humble Bundle "${command}" completed: ${totals.doneDownloads}/${totals.downloads} downloaded${transferred}, ${totals.bundles} bundles, ${failedCount} failed.`;

  const headers = new Headers();
  headers.set("User-Agent", userAgent);
  let body: string;

  switch (format) {
    case "discord":
      headers.set("Content-Type", "application/json");
      body = JSON.stringify({
        content: summaryLine,
        embeds: [
          {
            title: `Humble Bundle Sync (${command})`,
            color: failedCount > 0 ? 0xe67e22 : 0x2ecc71,
            fields: [
              { name: "Bundles", value: String(totals.bundles), inline: true },
              {
                name: "Downloaded",
                value: `${totals.doneDownloads}/${totals.downloads}`,
                inline: true,
              },
              { name: "Failed", value: String(failedCount), inline: true },
              ...(totals.downloadedBytes
                ? [{
                  name: "Transferred",
                  value: formatBytes(totals.downloadedBytes),
                  inline: true,
                }]
                : []),
            ],
            timestamp: new Date().toISOString(),
          },
        ],
      });
      break;
    case "slack":
      headers.set("Content-Type", "application/json");
      body = JSON.stringify({
        text: summaryLine,
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: `*${summaryLine}*` },
          },
        ],
      });
      break;
    case "ntfy":
      headers.set("Content-Type", "text/plain; charset=utf-8");
      headers.set("Title", `Humble Bundle Sync (${command})`);
      headers.set(
        "Tags",
        failedCount > 0 ? "warning" : "books,white_check_mark",
      );
      body = summaryLine;
      break;
    case "gotify":
      headers.set("Content-Type", "application/json");
      body = JSON.stringify({
        title: `Humble Bundle Sync (${command})`,
        message: summaryLine,
        priority: failedCount > 0 ? 7 : 4,
      });
      break;
    default:
      headers.set("Content-Type", "application/json");
      body = JSON.stringify({
        event: "humblebundle.sync.completed",
        command,
        timestamp: new Date().toISOString(),
        totals,
      });
      break;
  }

  applyCustomHeaders(headers, customHeaders);

  return { body, headers };
}

function sanitizeHttpHeaderValue(val: string): string {
  // HTTP header values must be ISO-8859-1 without CR/LF
  return val
    .replace(/[\r\n]+/g, " ")
    .replace(/[^\x20-\x7e\xa0-\xff]/g, "")
    .trim() || "Humble Bundle Notification";
}

async function isolatedWebhookFetch(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  let lastErr: unknown;
  let lastResponse: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    lastErr = undefined;
    try {
      const res = await fetch(url, {
        ...init,
        signal: signal ?? AbortSignal.timeout(15_000),
      });
      if (res.ok || res.status < 500 || attempt === 1) return res;
      lastResponse = res;
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      lastErr = err;
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (lastErr) throw lastErr;
  if (lastResponse) return lastResponse;
  throw new Error(`Webhook fetch failed for ${url}`);
}

/**
 * Posts a run-completion payload to `webhookUrl` (for triggering Komga/Kavita/Audiobookshelf
 * scans or Discord/Slack/ntfy/Gotify notifications). Never throws on network or HTTP errors.
 */
export async function sendCompletionWebhook(
  webhookUrl: string,
  command: string,
  totals: Totals,
  progress?: MultiBarWrapper,
  customHeaders?: string[],
  webhookFormat: WebhookFormat = "generic",
  fetchFn: (
    url: string,
    init: RequestInit,
  ) => Promise<Response> = (url, init) => isolatedWebhookFetch(url, init),
): Promise<boolean> {
  try {
    const { body, headers } = buildWebhookRequest(
      command,
      totals,
      webhookFormat,
      customHeaders,
    );
    const resp = await fetchFn(webhookUrl, {
      method: "POST",
      headers,
      body,
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      progressLog(
        progress,
        `Warning: Webhook returned HTTP ${resp.status} ${resp.statusText}`,
      );
      return false;
    }
    await resp.body?.cancel().catch(() => {});
    progressDebug(progress, `Sent completion webhook to ${webhookUrl}`);
    return true;
  } catch (err) {
    progressLog(
      progress,
      `Warning: Webhook delivery failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * Sends a warning/alert webhook (e.g. proactive `<48h` cookie-expiry notice or
 * watch-mode session expiration) formatted for Discord/Slack/ntfy/Gotify/generic JSON.
 */
export async function sendAlertWebhook(
  webhookUrl: string,
  title: string,
  message: string,
  progress?: MultiBarWrapper,
  customHeaders?: string[],
  webhookFormat: WebhookFormat = "generic",
  fetchFn: (url: string, init: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => isolatedWebhookFetch(url, init),
): Promise<boolean> {
  try {
    const headers = new Headers();
    headers.set("User-Agent", userAgent);
    let body: string;
    switch (webhookFormat) {
      case "discord":
        headers.set("Content-Type", "application/json");
        body = JSON.stringify({
          content: `**${title}**: ${message}`,
          embeds: [{
            title,
            description: message,
            color: 0xe74c3c,
            timestamp: new Date().toISOString(),
          }],
        });
        break;
      case "slack":
        headers.set("Content-Type", "application/json");
        body = JSON.stringify({ text: `*${title}*: ${message}` });
        break;
      case "ntfy":
        headers.set("Content-Type", "text/plain; charset=utf-8");
        headers.set("Title", sanitizeHttpHeaderValue(title));
        headers.set("Tags", "warning,key");
        body = message;
        break;
      case "gotify":
        headers.set("Content-Type", "application/json");
        body = JSON.stringify({ title, message, priority: 8 });
        break;
      default:
        headers.set("Content-Type", "application/json");
        body = JSON.stringify({
          event: "humblebundle.alert",
          title,
          message,
          timestamp: new Date().toISOString(),
        });
        break;
    }
    applyCustomHeaders(headers, customHeaders);
    const resp = await fetchFn(webhookUrl, {
      method: "POST",
      headers,
      body,
    });
    await resp.body?.cancel().catch(() => {});
    return resp.ok;
  } catch (err) {
    progressDebug(
      progress,
      `Alert webhook failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * Shared parser for media-server scan specs (`<url>|<libraryId>[|<apiKey>]` or `<url>:<libraryId>`).
 * Rejects bare `http://host:port` (when port > 999 or common HTTP port like 80/443/8080/5000/25600/13378
 * with no second colon), while allowing default-port HTTPS with small numeric library IDs like
 * `https://kavita.example.com:3` or `https://kavita.example.com|3|key`.
 */
export function parseMediaServerTarget(
  raw: string,
): { baseUrl: string; libraryId: string; apiKey?: string } | undefined {
  const trimmed = raw.trim();
  if (trimmed.includes("|")) {
    const [rawUrl, rawLib, ...rest] = trimmed.split("|");
    const baseUrl = rawUrl.trim().replace(/\/+$/, "");
    const libraryId = (rawLib ?? "").trim();
    const apiKey = rest.join("|").trim() || undefined;
    if (!/^https?:\/\//i.test(baseUrl) || !libraryId) return undefined;
    try {
      new URL(baseUrl);
    } catch {
      return undefined;
    }
    return { baseUrl, libraryId, apiKey };
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= 7) return undefined;
  const baseUrl = trimmed.slice(0, lastColon).replace(/\/+$/, "");
  const libraryId = trimmed.slice(lastColon + 1).trim();
  if (!/^https?:\/\//i.test(baseUrl) || !libraryId) return undefined;
  try {
    new URL(baseUrl);
  } catch {
    return undefined;
  }
  // Reject bare URLs like `http://localhost:8080` or `http://host:25600` (port, not libraryId),
  // while permitting small numeric library IDs (1..999) on default-port URLs like `https://kavita.example.com:3`.
  try {
    const fullParsed = new URL(trimmed);
    const numPort = Number(libraryId);
    if (
      fullParsed.port === libraryId &&
      (fullParsed.pathname === "/" || fullParsed.pathname === "") &&
      (numPort >= 1000 || numPort === 80 || numPort === 443)
    ) {
      return undefined;
    }
  } catch {
    // Expected for `http://localhost:8080:lib123` (two colons -> not a bare URL)
  }
  return { baseUrl, libraryId };
}

/**
 * Parses a `<baseUrl>:<libraryId>` (or `<baseUrl>|<libraryId>|<apiKey>`) media server scan spec
 * and triggers library rescans for Komga, Kavita, or Audiobookshelf after new files land.
 */
export async function triggerMediaServerScans(
  specs: {
    komga?: string;
    kavita?: string;
    abs?: string;
    customHeaders?: string[];
  },
  progress?: MultiBarWrapper,
  fetchFn: (url: string, init: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => isolatedWebhookFetch(url, init),
): Promise<number> {
  const buildHeaders = (extra?: Record<string, string>) => {
    const h = new Headers({ "User-Agent": userAgent, ...(extra ?? {}) });
    applyCustomHeaders(h, specs.customHeaders);
    return h;
  };
  const parseTarget = parseMediaServerTarget;

  let triggered = 0;

  if (specs.komga) {
    const t = parseTarget(specs.komga);
    if (t) {
      try {
        const url = `${t.baseUrl}/api/v1/libraries/${
          encodeURIComponent(t.libraryId)
        }/scan`;
        const res = await fetchFn(url, {
          method: "POST",
          headers: buildHeaders(
            t.apiKey ? { "X-API-Key": t.apiKey } : undefined,
          ),
        });
        await res.body?.cancel().catch(() => {});
        if (res.ok) {
          triggered++;
          progressDebug(
            progress,
            `Triggered Komga library scan (${t.libraryId})`,
          );
        } else {
          progressLog(
            progress,
            `Warning: Komga scan returned HTTP ${res.status}`,
          );
        }
      } catch (err) {
        progressLog(
          progress,
          `Warning: Komga scan failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  if (specs.kavita) {
    const t = parseTarget(specs.kavita);
    if (t) {
      try {
        const url = `${t.baseUrl}/api/Library/scan?libraryId=${
          encodeURIComponent(t.libraryId)
        }`;
        const res = await fetchFn(url, {
          method: "POST",
          headers: buildHeaders(
            t.apiKey ? { "X-API-Key": t.apiKey } : undefined,
          ),
        });
        await res.body?.cancel().catch(() => {});
        if (res.ok) {
          triggered++;
          progressDebug(
            progress,
            `Triggered Kavita library scan (${t.libraryId})`,
          );
        } else {
          progressLog(
            progress,
            `Warning: Kavita scan returned HTTP ${res.status}`,
          );
        }
      } catch (err) {
        progressLog(
          progress,
          `Warning: Kavita scan failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  if (specs.abs) {
    const t = parseTarget(specs.abs);
    if (t) {
      try {
        const url = `${t.baseUrl}/api/libraries/${
          encodeURIComponent(t.libraryId)
        }/scan`;
        const res = await fetchFn(url, {
          method: "POST",
          headers: buildHeaders(
            t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : undefined,
          ),
        });
        await res.body?.cancel().catch(() => {});
        if (res.ok) {
          triggered++;
          progressDebug(
            progress,
            `Triggered Audiobookshelf library scan (${t.libraryId})`,
          );
        } else {
          progressLog(
            progress,
            `Warning: Audiobookshelf scan returned HTTP ${res.status}`,
          );
        }
      } catch (err) {
        progressLog(
          progress,
          `Warning: Audiobookshelf scan failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  return triggered;
}
