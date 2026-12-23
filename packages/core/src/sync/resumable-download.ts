/**
 * Resumable download engine for sync backends that support HTTP Range
 * downloads (WebDAV on Windows + Android).
 *
 * Responsibilities:
 * - stable .part file + sidecar metadata (see download-parts.ts)
 * - remote metadata / Range capability validation
 * - safe fallback when servers ignore Range (HTTP 200), return 416, or the
 *   remote file changes between attempts
 * - progress + smoothed speed reporting via DownloadProgressTracker
 * - structured logging (see download-log.ts)
 */
import type {
  DownloadInterruptSignal,
  RemoteFileMetadata,
  ResumableDownloadResult,
} from "../services/platform";
import { getDownloadLogger } from "./download-log";
import {
  type DownloadResumeMeta,
  deleteDownloadPartFiles,
  readDownloadResumeMeta,
  resolveDownloadPartPaths,
  writeDownloadResumeMeta,
} from "./download-parts";
import { type DownloadProgressStats, DownloadProgressTracker } from "./download-progress";
import type { ISyncAdapter } from "./sync-adapter";
import { getSyncAdapter } from "./sync-adapter";
import type { ISyncBackend } from "./sync-backend";

/** Minimal backend capability required by the resumable download engine. */
export type ResumableDownloadBackend = Pick<
  ISyncBackend,
  "type" | "downloadToPathResumable" | "statFile" | "probeRangeSupport"
>;

export class RemoteFileNotFoundError extends Error {
  readonly status = 404;
  constructor(remotePath: string) {
    super(`Remote file not found (404): ${remotePath}`);
    this.name = "RemoteFileNotFoundError";
  }
}

export class DownloadPausedError extends Error {
  constructor(message = "Download paused") {
    super(message);
    this.name = "DownloadPausedError";
  }
}

export class DownloadCancelledError extends Error {
  constructor(message = "Download cancelled") {
    super(message);
    this.name = "DownloadCancelledError";
  }
}

export function isDownloadPausedError(error: unknown): boolean {
  if (error instanceof DownloadPausedError) return true;
  if (error instanceof DownloadCancelledError) return false;
  const message = errorMessage(error);
  return /\bpaused\b/i.test(message) && !/\bcancell?ed\b/i.test(message);
}

export function isDownloadCancelledError(error: unknown): boolean {
  if (error instanceof DownloadCancelledError) return true;
  const message = errorMessage(error);
  return /\bcancell?ed\b/i.test(message);
}

export interface ResumableDownloadCallbacks {
  onProgress?: (stats: DownloadProgressStats) => void;
  /** Total attempts including the first one (default 3). */
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  now?: () => number;
  signal?: DownloadInterruptSignal;
}

let resumableDownloadsEnabled = true;

/** Feature flag: allow disabling resumable downloads to fall back to legacy transfers. */
export function setResumableDownloadsEnabled(enabled: boolean): void {
  resumableDownloadsEnabled = enabled;
}

export function isResumableDownloadsEnabled(): boolean {
  return resumableDownloadsEnabled;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepWithSignal(ms: number, signal?: DownloadInterruptSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  if (!signal) return sleep(ms);
  return new Promise((resolve) => {
    const state: {
      finished: boolean;
      timer?: ReturnType<typeof setTimeout>;
      unsubscribe?: () => void;
    } = { finished: false };
    const done = () => {
      if (state.finished) return;
      state.finished = true;
      if (state.timer) clearTimeout(state.timer);
      state.unsubscribe?.();
      resolve();
    };
    state.timer = setTimeout(done, ms);
    state.unsubscribe = signal.subscribe(done);
  });
}

function getInterruptError(signal?: DownloadInterruptSignal): Error | null {
  if (!signal?.aborted) return null;
  return signal.reason === "cancel"
    ? new DownloadCancelledError("File download cancelled by user")
    : new DownloadPausedError("Download paused by user");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function classifyDownloadError(error: unknown): {
  category: string;
  status?: number;
  retryable: boolean;
} {
  const message = errorMessage(error);
  const statusMatch = /\b(4\d\d|5\d\d)\b/.exec(message);
  const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : undefined;
  const lower = message.toLowerCase();

  if (status === 404 || status === 409 || /not found|404/.test(lower)) {
    return { category: "not-found", status: status ?? 404, retryable: false };
  }
  if (/\bpaused\b/.test(lower)) {
    return { category: "paused", status, retryable: false };
  }
  if (/\bcancell?ed\b/.test(lower)) {
    return { category: "cancelled", status, retryable: false };
  }
  if (status === 401 || status === 403 || /unauthorized|forbidden|auth/.test(lower)) {
    return { category: "auth", status, retryable: false };
  }
  if (/no space|enospc|disk full|insufficient storage/.test(lower)) {
    return { category: "disk-full", status, retryable: false };
  }
  if (/timeout|timed out/.test(lower)) {
    return { category: "timeout", status, retryable: true };
  }
  if (status !== undefined && status >= 500) {
    return { category: "http-5xx", status, retryable: true };
  }
  if (status === 408 || status === 429) {
    return { category: status === 408 ? "timeout" : "http-4xx", status, retryable: true };
  }
  if (status !== undefined && status >= 400) {
    return { category: "http-4xx", status, retryable: false };
  }
  if (/network|fetch|xhr|socket|econn|connection|reset|aborted|offline/.test(lower)) {
    return { category: "network", status, retryable: true };
  }
  if (/read failed|write failed|io error|input\/output/.test(lower)) {
    return { category: "io", status, retryable: true };
  }
  return { category: "unknown", status, retryable: true };
}

async function getPartSize(adapter: ISyncAdapter, partPath: string): Promise<number> {
  try {
    const size = await adapter.getFileSize(partPath);
    return size !== null && Number.isFinite(size) && size > 0 ? Math.floor(size) : 0;
  } catch {
    return 0;
  }
}

async function movePartToFinal(
  adapter: ISyncAdapter,
  partPath: string,
  localPath: string,
): Promise<void> {
  const separator = Math.max(localPath.lastIndexOf("/"), localPath.lastIndexOf("\\"));
  if (separator > 0) {
    await adapter.ensureDir(localPath.substring(0, separator));
  }
  if (adapter.moveFile) {
    try {
      await adapter.moveFile(partPath, localPath);
      return;
    } catch (error) {
      console.warn(
        `[Sync] moveFile failed for ${partPath} -> ${localPath}; falling back to copy`,
        error,
      );
    }
  }
  await adapter.copyFile(partPath, localPath);
  try {
    await adapter.deleteFile(partPath);
  } catch {}
}

function remoteFileChanged(
  expected: DownloadResumeMeta,
  remote: RemoteFileMetadata,
): string | null {
  if (
    expected.totalSize !== undefined &&
    remote.size !== undefined &&
    expected.totalSize !== remote.size
  ) {
    return "size-changed";
  }
  if (expected.etag && remote.etag && expected.etag !== remote.etag) {
    return "etag-changed";
  }
  if (
    expected.lastModified &&
    remote.lastModified &&
    expected.lastModified !== remote.lastModified
  ) {
    return "lastmodified-changed";
  }
  return null;
}

export async function downloadRemoteFileResumable(
  backend: ResumableDownloadBackend,
  remotePath: string,
  localPath: string,
  partKey: string,
  callbacks: ResumableDownloadCallbacks = {},
): Promise<number> {
  const downloadFn = backend.downloadToPathResumable;
  if (!downloadFn) {
    throw new Error("Backend does not support resumable downloads");
  }

  const adapter = getSyncAdapter();
  const logger = getDownloadLogger();
  const now = callbacks.now ?? (() => Date.now());
  const startTime = now();
  const maxAttempts = Math.max(1, Math.floor(callbacks.maxAttempts ?? 3));
  const retryBaseDelayMs = Math.max(0, callbacks.retryBaseDelayMs ?? 500);

  const paths = await resolveDownloadPartPaths(adapter, partKey, remotePath);

  const cleanup = async (reason: string, options: { keepPart?: boolean; log?: boolean } = {}) => {
    await deleteDownloadPartFiles(adapter, paths, { keepPart: options.keepPart });
    if (options.log !== false) {
      logger.info("download.cleanup", {
        bookId: partKey,
        remotePath,
        reason,
        removedPart: !options.keepPart,
        removedMeta: true,
      });
    }
  };

  const initialPartSize = await getPartSize(adapter, paths.partPath);
  let meta = await readDownloadResumeMeta(adapter, paths.metaPath, remotePath);
  logger.info("download.start", {
    bookId: partKey,
    remotePath,
    platform: backend.type,
    existingPartBytes: initialPartSize,
    metaPresent: Boolean(meta),
  });

  let resetReason: string | null = null;
  let explicitResetReason: string | null = null;

  if (!meta && initialPartSize > 0) {
    resetReason = "meta-missing";
  } else if (meta && initialPartSize === 0) {
    resetReason = "part-missing";
    meta = null;
  } else if (meta?.totalSize !== undefined && initialPartSize > meta.totalSize) {
    resetReason = "size-mismatch";
    meta = null;
  }

  // Fetch remote metadata (validates the remote still exists and gives us
  // ETag / size / lastModified to compare against the sidecar).
  let remoteMeta: RemoteFileMetadata | null = null;
  let statFailed = false;
  if (backend.statFile) {
    const statStart = now();
    try {
      remoteMeta = await backend.statFile(remotePath);
      if (remoteMeta === null) {
        await cleanup("not-found");
        throw new RemoteFileNotFoundError(remotePath);
      }
      logger.info("download.stat", {
        bookId: partKey,
        remotePath,
        totalSize: remoteMeta.size ?? 0,
        etag: remoteMeta.etag ?? "",
        lastModified: remoteMeta.lastModified ?? 0,
        durationMs: now() - statStart,
      });
    } catch (error) {
      if (error instanceof RemoteFileNotFoundError) throw error;
      statFailed = true;
      logger.warn("download.stat", {
        bookId: partKey,
        remotePath,
        errorCategory: classifyDownloadError(error).category,
        message: errorMessage(error),
        durationMs: now() - statStart,
      });
    }
  }

  let totalSize: number | undefined = remoteMeta?.size;
  let etag: string | undefined = remoteMeta?.etag;
  let lastModified: number | undefined = remoteMeta?.lastModified;

  let resumeFrom = 0;
  let decisionReason = "meta-missing";
  const hasExistingPart = initialPartSize > 0 && meta !== null;

  if (!resetReason && hasExistingPart && statFailed) {
    // Never destroy an in-progress download because a transient metadata
    // check failed; preserve the part/meta and let the caller retry later.
    logger.error("download.error", {
      bookId: partKey,
      remotePath,
      errorCategory: "network",
      message: "remote metadata check failed; preserving partial download",
      preservePart: true,
    });
    throw new Error(`Failed to verify remote metadata for ${remotePath}`);
  }

  if (resetReason) {
    decisionReason = resetReason;
  } else if (hasExistingPart && meta) {
    if (statFailed) {
      decisionReason = "stat-failed";
    } else {
      const changed = remoteMeta ? remoteFileChanged(meta, remoteMeta) : null;
      if (changed) {
        decisionReason = changed;
      } else if (remoteMeta?.size !== undefined && initialPartSize > remoteMeta.size) {
        decisionReason = "size-mismatch";
      } else {
        decisionReason = meta.downloadedBytes !== initialPartSize ? "part-size-used" : "meta-valid";
        resumeFrom = initialPartSize;
        // Fill in missing identity fields from remote when available.
        totalSize = totalSize ?? meta.totalSize;
        etag = etag ?? meta.etag;
        lastModified = lastModified ?? meta.lastModified;
      }
    }
  } else if (!hasExistingPart) {
    decisionReason = meta ? "part-missing" : (resetReason ?? "meta-missing");
  }

  let canResume = resumeFrom > 0;

  if (canResume) {
    const probeStart = now();
    let rangeSupported = false;
    try {
      rangeSupported = backend.probeRangeSupport
        ? await backend.probeRangeSupport(remotePath)
        : true;
    } catch (error) {
      logger.warn("download.probe", {
        bookId: partKey,
        remotePath,
        resumeFrom,
        rangeSupported: false,
        probeStatus: "error",
        message: errorMessage(error),
        durationMs: now() - probeStart,
      });
      rangeSupported = false;
    }
    logger.info("download.probe", {
      bookId: partKey,
      remotePath,
      resumeFrom,
      rangeSupported,
      probeStatus: rangeSupported ? "supported" : "unsupported",
      cached: false,
      durationMs: now() - probeStart,
    });
    if (!rangeSupported) {
      canResume = false;
      resumeFrom = 0;
      decisionReason = "range-unsupported";
      explicitResetReason = "range-unsupported";
    }
  }

  if (!canResume) {
    resumeFrom = 0;
    if (!remoteMeta) {
      totalSize = meta?.totalSize ?? totalSize;
      etag = meta?.etag ?? etag;
      lastModified = meta?.lastModified ?? lastModified;
    }
  }

  // If we cannot resume, remove leftover part/meta before starting fresh.
  if (!canResume && (initialPartSize > 0 || meta)) {
    await cleanup(explicitResetReason ?? decisionReason);
  }

  logger.info("download.decision", {
    bookId: partKey,
    remotePath,
    mode: canResume ? "resume" : "full",
    resumeFrom,
    totalSize: totalSize ?? 0,
    reason: decisionReason,
  });

  const tracker = new DownloadProgressTracker({
    offset: resumeFrom,
    total: totalSize ?? 0,
    phase: canResume ? "resuming" : "downloading",
    now,
    onProgress: callbacks.onProgress,
  });

  let currentMeta: DownloadResumeMeta = {
    version: 1,
    backendType: backend.type,
    bookId: partKey,
    remotePath,
    ...(totalSize !== undefined ? { totalSize } : {}),
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
    downloadedBytes: resumeFrom,
    updatedAt: now(),
  };

  const persistMeta = async () => {
    currentMeta = { ...currentMeta, updatedAt: now() };
    try {
      await writeDownloadResumeMeta(adapter, paths, currentMeta);
    } catch (error) {
      logger.warn("download.meta-write", {
        bookId: partKey,
        remotePath,
        errorCategory: "meta-io",
        message: errorMessage(error),
      });
    }
  };

  await persistMeta();
  tracker.start(resumeFrom, totalSize ?? 0, canResume ? "resuming" : "downloading");

  let attempt = 0;
  let lastError: unknown;
  const signal = callbacks.signal;

  while (attempt < maxAttempts) {
    const preInterrupt = getInterruptError(signal);
    if (preInterrupt) {
      const existingSize = await getPartSize(adapter, paths.partPath);
      currentMeta = { ...currentMeta, downloadedBytes: existingSize };
      if (preInterrupt instanceof DownloadCancelledError) {
        await cleanup("cancelled");
        logger.info("download.cancel", { bookId: partKey, remotePath, persistedBytes: 0 });
      } else {
        await persistMeta();
        logger.info("download.pause", {
          bookId: partKey,
          remotePath,
          persistedBytes: existingSize,
          metaUpdated: true,
        });
        tracker.pause(existingSize);
      }
      throw preInterrupt;
    }
    attempt += 1;
    // On a retry, pick up whatever bytes were actually persisted to disk.
    const partSizeBefore = await getPartSize(adapter, paths.partPath);
    const currentOffset = canResume ? partSizeBefore : attempt === 1 ? 0 : partSizeBefore;
    if (attempt > 1) {
      resumeFrom = partSizeBefore;
      tracker.resume(resumeFrom, totalSize ?? 0);
    }
    logger.info("download.request", {
      bookId: partKey,
      remotePath,
      attempt,
      resumeFrom: currentOffset,
    });

    let result: ResumableDownloadResult;
    let lastProgressAbsolute = currentOffset;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    try {
      const reportProgress = (loaded: number, total: number) => {
        const absoluteLoaded = Math.max(
          currentOffset,
          Number.isFinite(loaded) ? loaded : currentOffset,
        );
        const knownTotal =
          total > 0 ? total : totalSize !== undefined ? totalSize : (currentMeta.totalSize ?? 0);
        if (knownTotal > 0 && totalSize === undefined) {
          totalSize = knownTotal;
        }
        lastProgressAbsolute = Math.max(lastProgressAbsolute, absoluteLoaded);
        tracker.update(absoluteLoaded, knownTotal);
      };
      // Fallback poll of the .part file: guarantees downloaded/speed/total keep
      // updating even if the native platform progress callback is silent.
      pollTimer = setInterval(() => {
        void getPartSize(adapter, paths.partPath).then((size) => {
          if (size > lastProgressAbsolute) {
            lastProgressAbsolute = size;
            const knownTotal = totalSize ?? currentMeta.totalSize ?? 0;
            tracker.update(size, knownTotal);
          }
        });
      }, 500);
      try {
        result = await downloadFn.call(backend, remotePath, paths.partPath, {
          resumeFrom: currentOffset,
          signal,
          onProgress: reportProgress,
        });
      } finally {
        if (pollTimer) clearInterval(pollTimer);
      }
    } catch (error) {
      lastError = error;
      const classification = classifyDownloadError(error);
      const message = errorMessage(error);
      if (classification.category === "not-found") {
        await cleanup("not-found");
        logger.error("download.error", {
          bookId: partKey,
          remotePath,
          attempt,
          errorCategory: classification.category,
          status: classification.status ?? 0,
          message,
          preservePart: false,
        });
        throw new RemoteFileNotFoundError(remotePath);
      }

      const actualSize = await getPartSize(adapter, paths.partPath);
      currentMeta = { ...currentMeta, downloadedBytes: actualSize };
      const interruptError = getInterruptError(signal);
      const isCancelled =
        interruptError instanceof DownloadCancelledError || classification.category === "cancelled";
      const isPaused =
        interruptError instanceof DownloadPausedError || classification.category === "paused";

      if (isCancelled) {
        await cleanup("cancelled");
        logger.info("download.cancel", {
          bookId: partKey,
          remotePath,
          attempt,
          persistedBytes: 0,
        });
        logger.error("download.error", {
          bookId: partKey,
          remotePath,
          attempt,
          errorCategory: "cancelled",
          status: classification.status ?? 0,
          message,
          preservePart: false,
        });
        throw new DownloadCancelledError("File download cancelled by user");
      }

      await persistMeta();

      if (isPaused) {
        logger.info("download.pause", {
          bookId: partKey,
          remotePath,
          attempt,
          persistedBytes: actualSize,
          metaUpdated: true,
        });
        logger.error("download.error", {
          bookId: partKey,
          remotePath,
          attempt,
          errorCategory: "paused",
          status: classification.status ?? 0,
          message,
          preservePart: true,
        });
        tracker.pause(actualSize);
        throw new DownloadPausedError(message);
      }

      const willRetry = classification.retryable && attempt < maxAttempts;
      logger.error("download.error", {
        bookId: partKey,
        remotePath,
        attempt,
        errorCategory: classification.category,
        status: classification.status ?? 0,
        message,
        preservePart: true,
      });
      if (!willRetry) throw error;

      const delay = retryBaseDelayMs * 2 ** (attempt - 1);
      logger.info("download.retry", {
        bookId: partKey,
        remotePath,
        attempt: attempt + 1,
        errorCategory: classification.category,
        delayMs: delay,
        resumeFrom: actualSize,
      });
      await sleepWithSignal(delay, signal);
      continue;
    }

    const postResultInterrupt = getInterruptError(signal);
    if (postResultInterrupt) {
      const existingSize = await getPartSize(adapter, paths.partPath);
      currentMeta = { ...currentMeta, downloadedBytes: existingSize };
      if (postResultInterrupt instanceof DownloadCancelledError) {
        await cleanup("cancelled");
        logger.info("download.cancel", { bookId: partKey, remotePath, persistedBytes: 0 });
      } else {
        await persistMeta();
        logger.info("download.pause", {
          bookId: partKey,
          remotePath,
          persistedBytes: existingSize,
          metaUpdated: true,
        });
        tracker.pause(existingSize);
      }
      throw postResultInterrupt;
    }

    const status = Number.isFinite(result.status) ? result.status : 0;
    const partSizeAfterRaw = await getPartSize(adapter, paths.partPath);
    const bytesWritten =
      result.bytesWritten !== undefined
        ? Math.max(0, result.bytesWritten)
        : Math.max(0, partSizeAfterRaw - currentOffset);
    if (result.totalBytes !== undefined && result.totalBytes > 0) {
      totalSize = result.totalBytes;
    }
    const resumed = currentOffset > 0 && status === 206;
    logger.info("download.result", {
      bookId: partKey,
      remotePath,
      attempt,
      status,
      bytesWritten,
      totalSize: totalSize ?? 0,
      resumed,
      restartedFromZero: Boolean(result.restartedFromZero),
      durationMs: 0,
    });

    // Server ignored Range while we had a partial file. On Android the
    // native download appends the full response to the existing part, so the
    // part file is corrupt: delete it and restart from byte 0.
    if (status === 200 && currentOffset > 0 && !result.restartedFromZero) {
      logger.warn("download.fallback", {
        bookId: partKey,
        remotePath,
        reason: "server-ignored-range-200",
        fromStatus: status,
        action: "restart-full",
      });
      await cleanup("server-ignored-range-200");
      currentMeta = { ...currentMeta, downloadedBytes: 0 };
      await persistMeta();
      resumeFrom = 0;
      canResume = false;
      tracker.start(0, totalSize ?? 0, "downloading");
      lastError = new Error(`Server ignored Range request for ${remotePath} (HTTP 200)`);
      if (attempt >= maxAttempts) throw lastError;
      continue;
    }

    if (status === 416) {
      const partSizeNow = await getPartSize(adapter, paths.partPath);
      if (totalSize !== undefined && totalSize > 0 && partSizeNow === totalSize) {
        // Already complete on disk — fall through to validation/finalize.
      } else {
        logger.warn("download.fallback", {
          bookId: partKey,
          remotePath,
          reason: "range-416-restart",
          fromStatus: status,
          action: "restart-full",
        });
        await cleanup("range-416-restart");
        currentMeta = { ...currentMeta, downloadedBytes: 0 };
        await persistMeta();
        resumeFrom = 0;
        canResume = false;
        tracker.start(0, totalSize ?? 0, "downloading");
        lastError = new Error(`HTTP 416 Range Not Satisfiable for ${remotePath}`);
        if (attempt >= maxAttempts) throw lastError;
        continue;
      }
    } else if (status === 404 || status === 409) {
      await cleanup("not-found");
      logger.error("download.error", {
        bookId: partKey,
        remotePath,
        attempt,
        errorCategory: "not-found",
        status,
        message: `HTTP ${status}`,
        preservePart: false,
      });
      throw new RemoteFileNotFoundError(remotePath);
    } else if (status === 408 || status === 429 || status >= 500 || status === 0) {
      const error = new Error(`WebDAV download failed for ${remotePath}: HTTP ${status}`);
      lastError = error;
      const actualSize = await getPartSize(adapter, paths.partPath);
      currentMeta = { ...currentMeta, downloadedBytes: actualSize };
      await persistMeta();
      const category = status >= 500 ? "http-5xx" : status === 408 ? "timeout" : "http-4xx";
      logger.error("download.error", {
        bookId: partKey,
        remotePath,
        attempt,
        errorCategory: category,
        status,
        message: error.message,
        preservePart: true,
      });
      if (attempt >= maxAttempts) throw error;
      const delay = retryBaseDelayMs * 2 ** (attempt - 1);
      logger.info("download.retry", {
        bookId: partKey,
        remotePath,
        attempt: attempt + 1,
        errorCategory: category,
        delayMs: delay,
        resumeFrom: actualSize,
      });
      await sleepWithSignal(delay, signal);
      resumeFrom = actualSize;
      tracker.resume(resumeFrom, totalSize ?? 0);
      continue;
    } else if (status < 200 || status >= 300) {
      const error = new Error(`WebDAV download failed for ${remotePath}: HTTP ${status}`);
      await persistMeta();
      logger.error("download.error", {
        bookId: partKey,
        remotePath,
        attempt,
        errorCategory: status === 401 || status === 403 ? "auth" : "http-4xx",
        status,
        message: error.message,
        preservePart: true,
      });
      throw error;
    }

    // 2xx (200/206) or 416-already-complete => validate the part file.
    const partSize = await getPartSize(adapter, paths.partPath);
    if (partSize <= 0) {
      lastError = new Error(`Downloaded part file is empty for ${remotePath}`);
      logger.error("download.error", {
        bookId: partKey,
        remotePath,
        attempt,
        errorCategory: "io",
        status,
        message: errorMessage(lastError),
        preservePart: true,
      });
      if (attempt >= maxAttempts) throw lastError;
      const delay = retryBaseDelayMs * 2 ** (attempt - 1);
      logger.info("download.retry", {
        bookId: partKey,
        remotePath,
        attempt: attempt + 1,
        errorCategory: "io",
        delayMs: delay,
        resumeFrom: 0,
      });
      await sleepWithSignal(delay, signal);
      await cleanup("empty-part");
      continue;
    }

    if (totalSize !== undefined && totalSize > 0 && partSize !== totalSize) {
      if (partSize < totalSize) {
        currentMeta = { ...currentMeta, downloadedBytes: partSize };
        await persistMeta();
        logger.error("download.error", {
          bookId: partKey,
          remotePath,
          attempt,
          errorCategory: "network",
          status,
          message: `incomplete download ${partSize}/${totalSize}`,
          preservePart: true,
        });
        lastError = new Error(
          `Incomplete download for ${remotePath}: ${partSize} of ${totalSize} bytes`,
        );
        if (attempt >= maxAttempts) throw lastError;
        const delay = retryBaseDelayMs * 2 ** (attempt - 1);
        logger.info("download.retry", {
          bookId: partKey,
          remotePath,
          attempt: attempt + 1,
          errorCategory: "network",
          delayMs: delay,
          resumeFrom: partSize,
        });
        await sleepWithSignal(delay, signal);
        resumeFrom = partSize;
        canResume = true;
        tracker.resume(partSize, totalSize);
        continue;
      }

      // Larger than expected: corrupt file (e.g. append bug with wrong headers).
      logger.warn("download.fallback", {
        bookId: partKey,
        remotePath,
        reason: "size-mismatch-restart",
        fromStatus: status,
        action: "restart-full",
      });
      await cleanup("size-mismatch-restart");
      currentMeta = { ...currentMeta, downloadedBytes: 0 };
      await persistMeta();
      resumeFrom = 0;
      canResume = false;
      tracker.start(0, totalSize ?? 0, "downloading");
      lastError = new Error(
        `Downloaded size mismatch for ${remotePath}: ${partSize} > ${totalSize}`,
      );
      if (attempt >= maxAttempts) throw lastError;
      continue;
    }

    if (totalSize === undefined || totalSize === 0) {
      totalSize = partSize;
    }

    // Final remote identity check (best effort).
    let validationOk = true;
    let validationLogged = false;
    if (backend.statFile) {
      try {
        const afterMeta = await backend.statFile(remotePath);
        if (afterMeta === null) {
          await cleanup("not-found");
          logger.error("download.error", {
            bookId: partKey,
            remotePath,
            attempt,
            errorCategory: "not-found",
            status: 404,
            message: "remote file disappeared during download",
            preservePart: false,
          });
          throw new RemoteFileNotFoundError(remotePath);
        }
        const changed = remoteFileChanged(currentMeta, afterMeta);
        validationOk = changed === null;
        logger.info("download.validation", {
          bookId: partKey,
          remotePath,
          expectedSize: totalSize,
          actualSize: partSize,
          etagBefore: currentMeta.etag ?? "",
          etagAfter: afterMeta.etag ?? "",
          ok: validationOk,
        });
        validationLogged = true;
        if (changed) {
          logger.warn("download.fallback", {
            bookId: partKey,
            remotePath,
            reason: changed,
            fromStatus: status,
            action: "restart-full",
          });
          await cleanup(changed);
          totalSize = afterMeta.size;
          etag = afterMeta.etag;
          lastModified = afterMeta.lastModified;
          currentMeta = {
            version: 1,
            backendType: backend.type,
            bookId: partKey,
            remotePath,
            ...(totalSize !== undefined ? { totalSize } : {}),
            ...(etag ? { etag } : {}),
            ...(lastModified ? { lastModified } : {}),
            downloadedBytes: 0,
            updatedAt: now(),
          };
          await persistMeta();
          resumeFrom = 0;
          canResume = false;
          tracker.start(0, totalSize ?? 0, "downloading");
          lastError = new Error(`Remote file changed during download: ${remotePath} (${changed})`);
          if (attempt >= maxAttempts) throw lastError;
          continue;
        }
      } catch (error) {
        if (error instanceof RemoteFileNotFoundError) throw error;
        logger.warn("download.validation", {
          bookId: partKey,
          remotePath,
          expectedSize: totalSize,
          actualSize: partSize,
          ok: true,
          message: `post-download stat unavailable: ${errorMessage(error)}`,
        });
        validationLogged = true;
      }
    }
    if (!validationLogged) {
      logger.info("download.validation", {
        bookId: partKey,
        remotePath,
        expectedSize: totalSize,
        actualSize: partSize,
        etagBefore: currentMeta.etag ?? "",
        etagAfter: currentMeta.etag ?? "",
        ok: validationOk,
      });
    }

    await movePartToFinal(adapter, paths.partPath, localPath);
    try {
      await adapter.deleteFile(paths.metaPath);
      await adapter.deleteFile(paths.tmpMetaPath);
    } catch {}

    logger.info("download.finalize", {
      bookId: partKey,
      remotePath,
      outcome: "ok",
      moved: true,
      cleaned: true,
      totalDurationMs: now() - startTime,
    });
    tracker.complete(partSize);
    return partSize;
  }

  throw lastError ?? new Error(`Failed to download ${remotePath}`);
}
