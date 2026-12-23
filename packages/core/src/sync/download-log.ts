/**
 * Structured download logging for WebDAV resumable transfers.
 *
 * Log lines use `[WebDAVDownload] event key=value ...` so they can be filtered
 * on Android (logcat / Metro) and Windows (Tauri stderr / webview console).
 * Sensitive fields are always redacted.
 */

export type DownloadLogLevel = "debug" | "info" | "warn" | "error";

export type DownloadLogFields = Record<string, unknown>;

export interface DownloadLogger {
  debug(event: string, fields?: DownloadLogFields): void;
  info(event: string, fields?: DownloadLogFields): void;
  warn(event: string, fields?: DownloadLogFields): void;
  error(event: string, fields?: DownloadLogFields): void;
}

export interface DownloadLogEntry {
  ts: string;
  level: DownloadLogLevel;
  event: string;
  fields: DownloadLogFields;
}

const SENSITIVE_KEY_PATTERN = /(authorization|password|passwd|cookie|token|secret|api[_-]?key)/i;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/** Remove sensitive values and normalize field values for logging. */
export function sanitizeLogFields(fields?: DownloadLogFields): DownloadLogFields {
  if (!fields) return {};
  const sanitized: DownloadLogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (isSensitiveKey(key)) {
      sanitized[key] = "[REDACTED]";
      continue;
    }
    if (value instanceof Error) {
      sanitized[key] = value.message;
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function formatFieldValue(value: unknown): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NaN";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "string") {
    if (value.length === 0) return '""';
    if (/^[A-Za-z0-9._/:+-]+$/.test(value)) return value;
    return JSON.stringify(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatDownloadLogLine(
  level: DownloadLogLevel,
  event: string,
  fields?: DownloadLogFields,
  timestamp = new Date().toISOString(),
  prefix = "[WebDAVDownload]",
): string {
  const sanitized = sanitizeLogFields(fields);
  const parts = [`${prefix} ${event}`, `ts=${timestamp}`, `level=${level}`];
  for (const [key, value] of Object.entries(sanitized)) {
    parts.push(`${key}=${formatFieldValue(value)}`);
  }
  return parts.join(" ");
}

export function createConsoleDownloadLogger(
  prefix = "[WebDAVDownload]",
  minLevel: DownloadLogLevel = "info",
): DownloadLogger {
  const levels: DownloadLogLevel[] = ["debug", "info", "warn", "error"];
  const minIndex = levels.indexOf(minLevel);
  const log = (level: DownloadLogLevel, event: string, fields?: DownloadLogFields) => {
    if (levels.indexOf(level) < minIndex) return;
    const line = formatDownloadLogLine(level, event, fields, undefined, prefix);
    try {
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    } catch {
      // Logging must never break the download path.
    }
  };
  return {
    debug: (event, fields) => log("debug", event, fields),
    info: (event, fields) => log("info", event, fields),
    warn: (event, fields) => log("warn", event, fields),
    error: (event, fields) => log("error", event, fields),
  };
}

/** In-memory logger used by tests and diagnostics. */
export class MemoryDownloadLogger implements DownloadLogger {
  readonly entries: DownloadLogEntry[] = [];

  private push(level: DownloadLogLevel, event: string, fields?: DownloadLogFields) {
    this.entries.push({
      ts: new Date().toISOString(),
      level,
      event,
      fields: sanitizeLogFields(fields),
    });
  }

  debug(event: string, fields?: DownloadLogFields) {
    this.push("debug", event, fields);
  }
  info(event: string, fields?: DownloadLogFields) {
    this.push("info", event, fields);
  }
  warn(event: string, fields?: DownloadLogFields) {
    this.push("warn", event, fields);
  }
  error(event: string, fields?: DownloadLogFields) {
    this.push("error", event, fields);
  }

  find(event: string): DownloadLogEntry[] {
    return this.entries.filter((entry) => entry.event === event);
  }
}

let currentLogger: DownloadLogger = createConsoleDownloadLogger("[WebDAVDownload]", "info");

export function setDownloadLogger(logger?: DownloadLogger | null): void {
  currentLogger = logger ?? createConsoleDownloadLogger("[WebDAVDownload]", "info");
}

export function getDownloadLogger(): DownloadLogger {
  return currentLogger;
}
