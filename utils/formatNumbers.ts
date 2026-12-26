import { format } from "@std/fmt/bytes";

/**
 * Formats percentage number to right-padded 3-character string.
 */
export function formatPercentage(v: string): string {
  return v.padStart(3);
}

/**
 * Formats a byte count into a human-readable size string (e.g. "1.02 kB").
 */
export function formatBytes(bytes: number): string {
  return format(Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0);
}

/**
 * Formats a file size string in bytes into a human-readable size or percentage string.
 */
export function formatFileSize(
  v: string | number,
  _options: unknown,
  variant: string,
): string {
  switch (variant) {
    case "percentage":
      return formatPercentage(String(v));

    default: {
      const n = typeof v === "number" ? v : Number(String(v).trim());
      return formatBytes(Number.isFinite(n) ? n : 0);
    }
  }
}

/**
 * Formats seconds into HH:MM:SS or MM:SS format. Returns '--:--' for invalid values.
 */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "--:--";
  }
  if (seconds >= 360_000) {
    return ">99h";
  }

  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);

  if (h > 0) {
    return `${h}:${m.toString().padStart(2, "0")}:${
      s.toString().padStart(2, "0")
    }`;
  }
  return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
}

/**
 * Formats a duration in milliseconds into a compact human-readable string (e.g. "1h 30m", "2d 4h").
 */
export function formatWaitDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0) parts.push(`${mins}m`);
  if (parts.length === 0 || (days === 0 && hours === 0 && secs > 0)) {
    parts.push(`${secs}s`);
  }
  return parts.join(" ");
}
