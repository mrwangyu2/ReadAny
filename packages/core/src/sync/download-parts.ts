/**
 * Stable .part file + sidecar metadata management for resumable downloads.
 */
import type { ISyncAdapter } from "./sync-adapter";

export const DOWNLOAD_PARTS_DIR = ".downloads";

export interface DownloadResumeMeta {
  version: 1;
  backendType: string;
  bookId: string;
  remotePath: string;
  totalSize?: number;
  etag?: string;
  lastModified?: number;
  downloadedBytes: number;
  updatedAt: number;
}

export interface DownloadPartPaths {
  dirPath: string;
  partPath: string;
  metaPath: string;
  tmpMetaPath: string;
}

function sanitizeKeyPart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "book";
}

/** Deterministic non-cryptographic hash for part file naming (FNV-1a 32-bit). */
export function hashDownloadKey(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export async function resolveDownloadPartPaths(
  adapter: ISyncAdapter,
  key: string,
  remotePath: string,
): Promise<DownloadPartPaths> {
  const appDataDir = await adapter.getAppDataDir();
  const dirPath = adapter.joinPath(appDataDir, DOWNLOAD_PARTS_DIR);
  await adapter.ensureDir(dirPath);
  const base = `${sanitizeKeyPart(key)}-${hashDownloadKey(remotePath)}`;
  const partPath = adapter.joinPath(dirPath, `${base}.part`);
  const metaPath = adapter.joinPath(dirPath, `${base}.part.json`);
  return { dirPath, partPath, metaPath, tmpMetaPath: `${metaPath}.tmp` };
}

function normalizeMeta(raw: unknown, expectedRemotePath?: string): DownloadResumeMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return null;
  if (typeof record.remotePath !== "string" || record.remotePath.length === 0) return null;
  if (expectedRemotePath !== undefined && record.remotePath !== expectedRemotePath) return null;
  const downloadedBytes = Number(record.downloadedBytes);
  if (!Number.isFinite(downloadedBytes) || downloadedBytes < 0) return null;
  if (typeof record.bookId !== "string") return null;

  const totalSize = record.totalSize === undefined ? undefined : Number(record.totalSize);
  const lastModified = record.lastModified === undefined ? undefined : Number(record.lastModified);
  return {
    version: 1,
    backendType: typeof record.backendType === "string" ? record.backendType : "webdav",
    bookId: record.bookId,
    remotePath: record.remotePath,
    ...(Number.isFinite(totalSize) && (totalSize as number) >= 0
      ? { totalSize: totalSize as number }
      : {}),
    ...(typeof record.etag === "string" && record.etag.length > 0 ? { etag: record.etag } : {}),
    ...(Number.isFinite(lastModified) && (lastModified as number) > 0
      ? { lastModified: lastModified as number }
      : {}),
    downloadedBytes,
    updatedAt: Number.isFinite(Number(record.updatedAt)) ? Number(record.updatedAt) : 0,
  };
}

export async function readDownloadResumeMeta(
  adapter: ISyncAdapter,
  metaPath: string,
  expectedRemotePath?: string,
): Promise<DownloadResumeMeta | null> {
  try {
    const bytes = await adapter.readFileBytes(metaPath);
    const text = new TextDecoder().decode(bytes);
    return normalizeMeta(JSON.parse(text), expectedRemotePath);
  } catch {
    return null;
  }
}

export async function writeDownloadResumeMeta(
  adapter: ISyncAdapter,
  paths: DownloadPartPaths,
  meta: DownloadResumeMeta,
): Promise<void> {
  const payload = new TextEncoder().encode(JSON.stringify(meta));
  await adapter.writeFileBytes(paths.tmpMetaPath, payload);
  try {
    if (adapter.moveFile) {
      await adapter.moveFile(paths.tmpMetaPath, paths.metaPath);
    } else {
      await adapter.writeFileBytes(paths.metaPath, payload);
      await adapter.deleteFile(paths.tmpMetaPath).catch(() => {});
    }
  } catch (error) {
    // Best-effort cleanup; metadata persistence failure must not abort the download.
    await adapter.deleteFile(paths.tmpMetaPath).catch(() => {});
    throw error;
  }
}

export async function deleteDownloadPartFiles(
  adapter: ISyncAdapter,
  paths: DownloadPartPaths,
  options: { keepPart?: boolean } = {},
): Promise<void> {
  const tryDelete = async (path: string) => {
    try {
      await adapter.deleteFile(path);
    } catch {}
  };
  if (!options.keepPart) await tryDelete(paths.partPath);
  await tryDelete(paths.metaPath);
  await tryDelete(paths.tmpMetaPath);
}

const DEFAULT_PART_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Remove stale part/meta files older than `maxAgeMs` (default 7 days).
 * Corrupt metadata or metadata missing updatedAt is treated as stale.
 */
export async function cleanupExpiredDownloadParts(
  adapter: ISyncAdapter,
  maxAgeMs = DEFAULT_PART_MAX_AGE_MS,
  now = Date.now(),
): Promise<number> {
  let entries: string[];
  try {
    const appDataDir = await adapter.getAppDataDir();
    const dirPath = adapter.joinPath(appDataDir, DOWNLOAD_PARTS_DIR);
    entries = await adapter.listFiles(dirPath);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith(".part.json")) continue;
    const metaPath = adapter.joinPath(
      adapter.joinPath(await adapter.getAppDataDir(), DOWNLOAD_PARTS_DIR),
      name,
    );
    const partPath = metaPath.slice(0, -".json".length);

    let stale = false;
    try {
      const bytes = await adapter.readFileBytes(metaPath);
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
        updatedAt?: unknown;
      };
      const updatedAt = Number(parsed?.updatedAt ?? 0);
      stale = !Number.isFinite(updatedAt) || updatedAt <= 0 || now - updatedAt >= maxAgeMs;
    } catch {
      stale = true;
    }
    if (!stale) continue;

    try {
      await adapter.deleteFile(partPath);
    } catch {}
    try {
      await adapter.deleteFile(metaPath);
    } catch {}
    try {
      await adapter.deleteFile(`${metaPath}.tmp`);
    } catch {}
    removed += 1;
  }
  return removed;
}
