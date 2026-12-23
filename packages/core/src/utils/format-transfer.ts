/**
 * Pure formatting helpers for file transfer progress (shared by desktop + mobile UI).
 */

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

function clampNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Format a byte count using binary units (1 KB = 1024 B). */
export function formatBytes(bytes: number, fractionDigits = 1): string {
  const value = clampNonNegative(bytes);
  if (value < 1024) return `${Math.round(value)} B`;

  let scaled = value;
  let unitIndex = 0;
  while (scaled >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    scaled /= 1024;
    unitIndex += 1;
  }
  const digits = Math.max(0, Math.min(3, Math.floor(fractionDigits)));
  return `${scaled.toFixed(digits)} ${BYTE_UNITS[unitIndex]}`;
}

/** Format a transfer rate, e.g. "1.2 MB/s". */
export function formatSpeed(bytesPerSecond: number): string {
  const speed = clampNonNegative(bytesPerSecond);
  if (speed <= 0) return "0 B/s";
  return `${formatBytes(speed)}/s`;
}

/** Format an ETA in seconds, e.g. "1 分 10 秒". Returns "" when unavailable. */
export function formatEta(seconds: number): string {
  const value = clampNonNegative(seconds);
  if (value <= 0) return "";
  const total = Math.max(1, Math.round(value));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  }
  if (minutes > 0) {
    return secs > 0 ? `${minutes} 分 ${secs} 秒` : `${minutes} 分`;
  }
  return `${secs} 秒`;
}
