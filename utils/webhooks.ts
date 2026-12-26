import { userAgent } from "./constants.ts";
import { formatBytes } from "./formatNumbers.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
} from "./progressWrapper.ts";
import { Totals } from "../types/general.ts";

export type WebhookFormat = "generic" | "discord" | "slack" | "ntfy" | "gotify";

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

  for (const raw of customHeaders ?? []) {
    const idx = raw.indexOf(":");
    if (idx > 0) {
      const name = raw.slice(0, idx).trim();
      const val = raw.slice(idx + 1).trim();
      if (name) headers.set(name, val);
    }
  }

  return { body, headers };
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
  ) => Promise<Response> = (url, init) => fetch(url, init),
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
