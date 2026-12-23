/**
 * Resumable upload engine for WebDAV sync uploads.
 *
 * Strategy:
 * - Large files are uploaded in chunks (partial PUT with Content-Range) to a
 *   remote temporary path under /readany/data/uploads-partial/.
 * - The remote byte count (PROPFIND) determines the resume offset, so uploads
 *   survive network drops, app restarts, and subsequent sync runs.
 * - On completion the temp file is MOVEd onto the final path (overwrite),
 *   avoiding other devices seeing a partially written book file.
 * - If MOVE fails (e.g. a reverse proxy rejects the Destination scheme/port),
 *   fall back to chunked partial PUT directly onto the final path.
 * - Servers that reject or ignore Content-Range trigger
 *   UploadResumableUnsupportedError; the caller falls back to a full upload.
 */
import type { RemoteFileMetadata, UploadFileRangeResult } from "../services/platform";
import { formatDownloadLogLine } from "./download-log";
import { hashDownloadKey } from "./download-parts";
import { getSyncAdapter } from "./sync-adapter";
import type { ISyncBackend } from "./sync-backend";
import { REMOTE_DATA } from "./sync-types";

export const DEFAULT_UPLOAD_CHUNK_SIZE = 2 * 1024 * 1024;
// Keep the remote directory non-hidden: Apache/nginx WebDAV vhosts commonly
// deny dot-prefixed paths (e.g. `<FilesMatch "^\.(?!well-known)"> Require all denied`),
// which made every partial PUT/PROPFIND fail with 403. Local metadata can stay hidden.
export const REMOTE_UPLOAD_TEMP_DIR = `${REMOTE_DATA}/uploads-partial`;
const UPLOAD_META_DIR = ".uploads";
const DEFAULT_UPLOAD_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const PARTIAL_PUT_UNSUPPORTED_STATUSES = new Set([400, 405, 412, 415, 501]);

export class UploadResumableUnsupportedError extends Error {
  constructor(message = "Resumable upload is not supported by this server") {
    super(message);
    this.name = "UploadResumableUnsupportedError";
  }
}

export interface ResumableUploadCallbacks {
  onProgress?: (loaded: number, total: number) => void;
  chunkSize?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  now?: () => number;
}

export type ResumableUploadBackend = Pick<
  ISyncBackend,
  "type" | "statFile" | "uploadFileRange" | "move" | "delete"
>;

interface UploadResumeMeta {
  version: 1;
  remotePath: string;
  tempPath: string;
  totalSize: number;
  uploadedBytes: number;
  updatedAt: number;
}

let resumableUploadsEnabled = true;

export function setResumableUploadsEnabled(enabled: boolean): void {
  resumableUploadsEnabled = enabled;
}

export function isResumableUploadsEnabled(): boolean {
  return resumableUploadsEnabled;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function uploadLog(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
) {
  const line = formatDownloadLogLine(level, event, fields, undefined, "[WebDAVUpload]");
  try {
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  } catch {}
}

function uploadTempPathFor(remotePath: string): string {
  return `${REMOTE_UPLOAD_TEMP_DIR}/${hashDownloadKey(remotePath)}.part`;
}

async function resolveUploadMetaPath(remotePath: string): Promise<{ metaPath: string | null }> {
  try {
    const adapter = getSyncAdapter();
    const appDataDir = await adapter.getAppDataDir();
    const dir = adapter.joinPath(appDataDir, UPLOAD_META_DIR);
    await adapter.ensureDir(dir);
    return { metaPath: adapter.joinPath(dir, `${hashDownloadKey(remotePath)}.upload.json`) };
  } catch {
    return { metaPath: null };
  }
}

async function readUploadMeta(metaPath: string | null): Promise<UploadResumeMeta | null> {
  if (!metaPath) return null;
  try {
    const adapter = getSyncAdapter();
    const bytes = await adapter.readFileBytes(metaPath);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<UploadResumeMeta>;
    if (
      parsed.version !== 1 ||
      typeof parsed.remotePath !== "string" ||
      typeof parsed.tempPath !== "string" ||
      typeof parsed.totalSize !== "number" ||
      typeof parsed.uploadedBytes !== "number"
    ) {
      return null;
    }
    return {
      version: 1,
      remotePath: parsed.remotePath,
      tempPath: parsed.tempPath,
      totalSize: parsed.totalSize,
      uploadedBytes: parsed.uploadedBytes,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

async function persistUploadMeta(metaPath: string | null, meta: UploadResumeMeta): Promise<void> {
  if (!metaPath) return;
  try {
    const adapter = getSyncAdapter();
    const payload = new TextEncoder().encode(JSON.stringify(meta));
    await adapter.writeFileBytes(metaPath, payload);
  } catch (error) {
    uploadLog("warn", "upload.meta-write", {
      remotePath: meta.remotePath,
      errorCategory: "meta-io",
      message: errorMessage(error),
    });
  }
}

async function deleteUploadMeta(metaPath: string | null): Promise<void> {
  if (!metaPath) return;
  try {
    await getSyncAdapter().deleteFile(metaPath);
  } catch {}
}

/**
 * Upload a local file using chunked partial PUT with resume support.
 * Throws UploadResumableUnsupportedError when the server does not support
 * partial PUT (or the file is too small to benefit), after cleaning up remote
 * temp state; callers should then fall back to the regular full upload.
 */
export async function uploadRemoteFileResumable(
  backend: ResumableUploadBackend,
  remotePath: string,
  localPath: string,
  callbacks: ResumableUploadCallbacks = {},
): Promise<void> {
  const uploadRangeFn = backend.uploadFileRange;
  if (!uploadRangeFn) {
    throw new UploadResumableUnsupportedError("Backend does not support byte-range uploads");
  }

  const adapter = getSyncAdapter();
  const now = callbacks.now ?? (() => Date.now());
  const startTime = now();
  const chunkSize = Math.max(1, Math.floor(callbacks.chunkSize ?? DEFAULT_UPLOAD_CHUNK_SIZE));
  const maxAttempts = Math.max(1, Math.floor(callbacks.maxAttempts ?? DEFAULT_UPLOAD_MAX_ATTEMPTS));
  const retryBaseDelayMs = Math.max(0, callbacks.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);

  let localSize: number | null = null;
  try {
    localSize = await adapter.getFileSize(localPath);
  } catch {
    localSize = null;
  }
  if (localSize === null || !Number.isFinite(localSize) || localSize <= 0) {
    throw new UploadResumableUnsupportedError(`Cannot determine local file size for ${localPath}`);
  }
  const totalSize = Math.floor(localSize);
  if (totalSize <= chunkSize) {
    throw new UploadResumableUnsupportedError(
      `File too small for resumable upload (${totalSize} <= ${chunkSize})`,
    );
  }

  const tempPath = uploadTempPathFor(remotePath);
  const { metaPath } = await resolveUploadMetaPath(remotePath);
  let meta = await readUploadMeta(metaPath);
  const metaPresent = Boolean(meta);

  uploadLog("info", "upload.start", {
    remotePath,
    tempPath,
    totalSize,
    chunkSize,
    localPath,
    metaPresent,
  });

  const deleteTemp = async (reason: string) => {
    try {
      await backend.delete(tempPath);
    } catch {}
    await deleteUploadMeta(metaPath);
    uploadLog("info", "upload.cleanup", {
      remotePath,
      tempPath,
      reason,
    });
  };

  if (
    meta &&
    (meta.remotePath !== remotePath || meta.tempPath !== tempPath || meta.totalSize !== totalSize)
  ) {
    await deleteTemp("meta-mismatch");
    meta = null;
  }

  const statFile = backend.statFile?.bind(backend);
  if (!statFile) {
    throw new UploadResumableUnsupportedError("Backend cannot stat remote files for resume");
  }

  let uploadedBytes = 0;
  let decisionReason = "fresh";

  try {
    if (meta) {
      const remoteMeta = await statFile(tempPath);
      if (!remoteMeta || !remoteMeta.size || remoteMeta.size <= 0) {
        uploadedBytes = 0;
        decisionReason = "temp-missing";
      } else if (remoteMeta.size > totalSize) {
        await deleteTemp("temp-too-large");
        uploadedBytes = 0;
        decisionReason = "temp-too-large";
      } else {
        uploadedBytes = Math.floor(remoteMeta.size);
        decisionReason = "remote-size";
      }
    } else {
      // No local meta: any temp file is stale from an unknown/old upload.
      const remoteMeta = await statFile(tempPath);
      if (remoteMeta?.size && remoteMeta.size > 0) {
        await deleteTemp("stale-temp");
      }
      uploadedBytes = 0;
    }
  } catch (error) {
    if (error instanceof UploadResumableUnsupportedError) throw error;
    uploadLog("error", "upload.error", {
      remotePath,
      tempPath,
      errorCategory: "network",
      message: errorMessage(error),
      preserveTemp: true,
    });
    throw error;
  }

  const currentMeta: UploadResumeMeta = {
    version: 1,
    remotePath,
    tempPath,
    totalSize,
    uploadedBytes,
    updatedAt: now(),
  };
  await persistUploadMeta(metaPath, currentMeta);

  uploadLog("info", "upload.decision", {
    remotePath,
    tempPath,
    mode: uploadedBytes > 0 ? "resume" : "full",
    uploadedBytes,
    totalSize,
    reason: decisionReason,
  });

  const reportProgress = (loaded: number) => {
    try {
      callbacks.onProgress?.(Math.min(totalSize, Math.max(0, loaded)), totalSize);
    } catch (error) {
      console.warn("[WebDAVUpload] progress callback failed:", error);
    }
  };
  reportProgress(uploadedBytes);

  let attempts = 0;
  let chunkIndex = 0;

  const markUnsupportedAndThrow = async (reason: string, status = 0): Promise<never> => {
    await deleteTemp(reason);
    uploadLog("warn", "upload.fallback", {
      remotePath,
      reason,
      status,
      action: "full-upload",
    });
    throw new UploadResumableUnsupportedError(`Resumable upload unsupported: ${reason}`);
  };

  const refreshRemoteUploaded = async (): Promise<{
    ok: boolean;
    uploadedBytes: number;
    tooLarge?: boolean;
  }> => {
    try {
      const stat = await statFile(tempPath);
      if (!stat || stat.size === undefined || !Number.isFinite(stat.size) || stat.size <= 0) {
        return { ok: true, uploadedBytes: 0 };
      }
      if (stat.size > totalSize) {
        return { ok: true, uploadedBytes: 0, tooLarge: true };
      }
      return { ok: true, uploadedBytes: Math.floor(stat.size) };
    } catch {
      return { ok: false, uploadedBytes: 0 };
    }
  };

  const applyRefreshedRemoteSize = async (refreshed: {
    ok: boolean;
    uploadedBytes: number;
    tooLarge?: boolean;
  }) => {
    if (!refreshed.ok) return;
    if (refreshed.tooLarge) {
      await deleteTemp("temp-too-large");
      uploadedBytes = 0;
    } else if (refreshed.uploadedBytes > uploadedBytes) {
      uploadedBytes = refreshed.uploadedBytes;
    }
    currentMeta.uploadedBytes = uploadedBytes;
    currentMeta.updatedAt = now();
    await persistUploadMeta(metaPath, currentMeta);
    reportProgress(uploadedBytes);
  };

  while (uploadedBytes < totalSize) {
    const offset = uploadedBytes;
    const length = Math.min(chunkSize, totalSize - offset);
    const expectedAfter = offset + length;
    chunkIndex += 1;
    uploadLog("info", "upload.request", {
      remotePath,
      tempPath,
      chunk: chunkIndex,
      offset,
      length,
      expectedAfter,
      totalSize,
      attempt: attempts + 1,
    });

    let result: UploadFileRangeResult | null = null;
    try {
      result = await uploadRangeFn.call(backend, tempPath, localPath, {
        offset,
        length,
        totalBytes: totalSize,
      });
    } catch (error) {
      attempts += 1;
      const message = errorMessage(error);
      uploadLog("warn", "upload.error", {
        remotePath,
        tempPath,
        chunk: chunkIndex,
        offset,
        attempt: attempts,
        errorCategory: /timeout|timed out/i.test(message) ? "timeout" : "network",
        message,
        preserveTemp: true,
      });
      if (attempts >= maxAttempts) throw error;
      const delay = retryBaseDelayMs * 2 ** (attempts - 1);
      uploadLog("info", "upload.retry", {
        remotePath,
        tempPath,
        attempt: attempts + 1,
        delayMs: delay,
        uploadedBytes,
      });
      await sleep(delay);
      await applyRefreshedRemoteSize(await refreshRemoteUploaded());
      continue;
    }

    const status = Number.isFinite(result.status) ? result.status : 0;
    uploadLog("info", "upload.result", {
      remotePath,
      tempPath,
      chunk: chunkIndex,
      status,
      offset,
      length,
      uploadedBytes: expectedAfter,
      totalSize,
    });

    if (PARTIAL_PUT_UNSUPPORTED_STATUSES.has(status)) {
      await markUnsupportedAndThrow("partial-put-rejected", status);
    }
    if (status === 401 || status === 403 || status === 404 || status === 409) {
      uploadLog("error", "upload.error", {
        remotePath,
        tempPath,
        chunk: chunkIndex,
        status,
        errorCategory: status === 401 || status === 403 ? "auth" : "http-4xx",
        preserveTemp: true,
      });
      throw new Error(`WebDAV upload failed for ${remotePath}: HTTP ${status}`);
    }
    if (status === 408 || status === 429 || status >= 500 || status === 0) {
      attempts += 1;
      if (attempts >= maxAttempts) {
        throw new Error(`WebDAV upload failed for ${remotePath}: HTTP ${status}`);
      }
      const delay = retryBaseDelayMs * 2 ** (attempts - 1);
      uploadLog("info", "upload.retry", {
        remotePath,
        tempPath,
        attempt: attempts + 1,
        delayMs: delay,
        uploadedBytes,
      });
      await sleep(delay);
      await applyRefreshedRemoteSize(await refreshRemoteUploaded());
      continue;
    }
    if (status < 200 || status >= 300) {
      uploadLog("error", "upload.error", {
        remotePath,
        tempPath,
        chunk: chunkIndex,
        status,
        errorCategory: "http-4xx",
        preserveTemp: true,
      });
      throw new Error(`WebDAV upload failed for ${remotePath}: HTTP ${status}`);
    }

    attempts = 0;
    uploadedBytes = expectedAfter;
    currentMeta.uploadedBytes = uploadedBytes;
    currentMeta.updatedAt = now();
    await persistUploadMeta(metaPath, currentMeta);
    reportProgress(uploadedBytes);

    // Verify that the server actually applied Content-Range. Checking after
    // the second chunk distinguishes partial PUT from a server that ignores
    // Content-Range and overwrites the temp file with each chunk.
    const shouldVerify = uploadedBytes >= totalSize || chunkIndex === 2 || chunkIndex % 8 === 0;
    if (shouldVerify) {
      let stat: RemoteFileMetadata | null = null;
      try {
        stat = await statFile(tempPath);
      } catch (error) {
        uploadLog("warn", "upload.verify", {
          remotePath,
          tempPath,
          chunk: chunkIndex,
          errorCategory: "network",
          message: errorMessage(error),
        });
        continue;
      }
      if (!stat || stat.size === undefined) {
        uploadLog("warn", "upload.verify", {
          remotePath,
          tempPath,
          chunk: chunkIndex,
          expected: uploadedBytes,
          actual: -1,
          ok: false,
        });
        continue;
      }
      const actualSize = Math.floor(stat.size);
      uploadLog("info", "upload.verify", {
        remotePath,
        tempPath,
        chunk: chunkIndex,
        expected: uploadedBytes,
        actual: actualSize,
        ok: actualSize === uploadedBytes,
      });
      if (actualSize !== uploadedBytes) {
        await markUnsupportedAndThrow("partial-put-ignored", status);
      }
    }
  }

  // Upload complete: verify final temp size and move to the real path.
  try {
    const finalStat = await statFile(tempPath);
    const finalSize = finalStat?.size !== undefined ? Math.floor(finalStat.size) : -1;
    if (finalSize !== totalSize) {
      await markUnsupportedAndThrow("final-size-mismatch", 0);
    }
  } catch (error) {
    if (error instanceof UploadResumableUnsupportedError) throw error;
    uploadLog("warn", "upload.verify", {
      remotePath,
      tempPath,
      errorCategory: "network",
      message: errorMessage(error),
    });
    throw error;
  }

  // Some reverse proxies reject WebDAV MOVE (e.g. nginx leaves the public
  // Destination scheme/port while Apache expects the upstream one, returning
  // 502). Fall back to uploading the same chunks directly to the final path so
  // syncing still completes; if this server also rejects partial PUT on the
  // final path, markUnsupportedAndThrow lets the caller do a full upload.
  const uploadDirectlyToFinalPath = async (): Promise<void> => {
    // Best-effort remove any previous target so partial PUT starts clean and
    // statFile verifies only the bytes written by this fallback attempt.
    try {
      await backend.delete(remotePath);
    } catch {}
    reportProgress(0);
    let directUploaded = 0;
    let directAttempts = 0;
    let directChunkIndex = 0;
    while (directUploaded < totalSize) {
      const offset = directUploaded;
      const length = Math.min(chunkSize, totalSize - offset);
      const expectedAfter = offset + length;
      directChunkIndex += 1;
      uploadLog("info", "upload.fallback-request", {
        remotePath,
        targetPath: remotePath,
        chunk: directChunkIndex,
        offset,
        length,
        expectedAfter,
        totalSize,
        attempt: directAttempts + 1,
      });

      let result: UploadFileRangeResult | null = null;
      try {
        result = await uploadRangeFn.call(backend, remotePath, localPath, {
          offset,
          length,
          totalBytes: totalSize,
        });
      } catch (error) {
        directAttempts += 1;
        const message = errorMessage(error);
        uploadLog("warn", "upload.fallback-error", {
          remotePath,
          targetPath: remotePath,
          chunk: directChunkIndex,
          offset,
          attempt: directAttempts,
          errorCategory: /timeout|timed out/i.test(message) ? "timeout" : "network",
          message,
          preserveTemp: true,
        });
        if (directAttempts >= maxAttempts) throw error;
        const delay = retryBaseDelayMs * 2 ** (directAttempts - 1);
        uploadLog("info", "upload.retry", {
          remotePath,
          targetPath: remotePath,
          attempt: directAttempts + 1,
          delayMs: delay,
          uploadedBytes: directUploaded,
          fallback: true,
        });
        await sleep(delay);
        continue;
      }

      const status = Number.isFinite(result.status) ? result.status : 0;
      uploadLog("info", "upload.fallback-result", {
        remotePath,
        targetPath: remotePath,
        chunk: directChunkIndex,
        status,
        offset,
        length,
        uploadedBytes: expectedAfter,
        totalSize,
      });

      if (PARTIAL_PUT_UNSUPPORTED_STATUSES.has(status)) {
        await markUnsupportedAndThrow("fallback-partial-put-rejected", status);
      }
      if (status === 401 || status === 403 || status === 404 || status === 409) {
        uploadLog("error", "upload.fallback-error", {
          remotePath,
          targetPath: remotePath,
          chunk: directChunkIndex,
          status,
          errorCategory: status === 401 || status === 403 ? "auth" : "http-4xx",
          preserveTemp: true,
        });
        throw new Error(`WebDAV upload failed for ${remotePath}: HTTP ${status}`);
      }
      if (status === 408 || status === 429 || status >= 500 || status === 0) {
        directAttempts += 1;
        if (directAttempts >= maxAttempts) {
          throw new Error(`WebDAV upload failed for ${remotePath}: HTTP ${status}`);
        }
        const delay = retryBaseDelayMs * 2 ** (directAttempts - 1);
        uploadLog("info", "upload.retry", {
          remotePath,
          targetPath: remotePath,
          attempt: directAttempts + 1,
          delayMs: delay,
          uploadedBytes: directUploaded,
          fallback: true,
        });
        await sleep(delay);
        continue;
      }
      if (status < 200 || status >= 300) {
        uploadLog("error", "upload.fallback-error", {
          remotePath,
          targetPath: remotePath,
          chunk: directChunkIndex,
          status,
          errorCategory: "http-4xx",
          preserveTemp: true,
        });
        throw new Error(`WebDAV upload failed for ${remotePath}: HTTP ${status}`);
      }

      directAttempts = 0;
      directUploaded = expectedAfter;
      reportProgress(directUploaded);

      const shouldVerify =
        directUploaded >= totalSize || directChunkIndex === 2 || directChunkIndex % 8 === 0;
      if (shouldVerify) {
        let stat: RemoteFileMetadata | null = null;
        try {
          stat = await statFile(remotePath);
        } catch (error) {
          uploadLog("warn", "upload.fallback-verify", {
            remotePath,
            targetPath: remotePath,
            chunk: directChunkIndex,
            errorCategory: "network",
            message: errorMessage(error),
          });
          continue;
        }
        if (!stat || stat.size === undefined) {
          uploadLog("warn", "upload.fallback-verify", {
            remotePath,
            targetPath: remotePath,
            chunk: directChunkIndex,
            expected: directUploaded,
            actual: -1,
            ok: false,
          });
          continue;
        }
        const actualSize = Math.floor(stat.size);
        uploadLog("info", "upload.fallback-verify", {
          remotePath,
          targetPath: remotePath,
          chunk: directChunkIndex,
          expected: directUploaded,
          actual: actualSize,
          ok: actualSize === directUploaded,
        });
        if (actualSize !== directUploaded) {
          await markUnsupportedAndThrow("fallback-partial-put-ignored", status);
        }
      }
    }

    try {
      const finalStat = await statFile(remotePath);
      const finalSize = finalStat?.size !== undefined ? Math.floor(finalStat.size) : -1;
      if (finalSize !== totalSize) {
        await markUnsupportedAndThrow("fallback-final-size-mismatch", 0);
      }
    } catch (error) {
      if (error instanceof UploadResumableUnsupportedError) throw error;
      uploadLog("warn", "upload.fallback-verify", {
        remotePath,
        targetPath: remotePath,
        errorCategory: "network",
        message: errorMessage(error),
      });
      throw error;
    }
  };

  try {
    await backend.move(tempPath, remotePath, { overwrite: true });
  } catch (moveError) {
    uploadLog("warn", "upload.move-fallback", {
      remotePath,
      tempPath,
      reason: errorMessage(moveError),
      action: "direct-chunk-upload",
    });
    await uploadDirectlyToFinalPath();
    await deleteTemp("move-fallback-complete");
    uploadLog("info", "upload.finalize", {
      remotePath,
      tempPath,
      outcome: "fallback-direct",
      totalSize,
      totalDurationMs: now() - startTime,
    });
    reportProgress(totalSize);
    return;
  }
  await deleteUploadMeta(metaPath);
  uploadLog("info", "upload.finalize", {
    remotePath,
    tempPath,
    outcome: "ok",
    totalSize,
    totalDurationMs: now() - startTime,
  });
  reportProgress(totalSize);
}
