import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RemoteFileMetadata,
  UploadFileRangeOptions,
  UploadFileRangeResult,
} from "../../services/platform";
import {
  REMOTE_UPLOAD_TEMP_DIR,
  type ResumableUploadBackend,
  UploadResumableUnsupportedError,
  uploadRemoteFileResumable,
} from "../resumable-upload";

const localFiles = new Map<string, Uint8Array>();
const localDirs = new Set<string>();
const remoteFiles = new Map<string, Uint8Array>();

function resetState() {
  localFiles.clear();
  localDirs.clear();
  remoteFiles.clear();
}

function joinPath(...segments: string[]): string {
  return segments.filter(Boolean).join("/").replace(/\/+/g, "/");
}

const mockAdapter = {
  getAppDataDir: vi.fn(async () => "/appdata"),
  getTempDir: vi.fn(async () => "/tmp"),
  joinPath: vi.fn((...segs: string[]) => joinPath(...segs)),
  ensureDir: vi.fn(async (dir: string) => {
    localDirs.add(dir);
  }),
  getFileSize: vi.fn(async (path: string) => {
    const data = localFiles.get(path);
    return data ? data.length : null;
  }),
  readFileBytes: vi.fn(async (path: string) => {
    const data = localFiles.get(path);
    if (!data) throw new Error(`ENOENT: ${path}`);
    return data.slice();
  }),
  writeFileBytes: vi.fn(async (path: string, data: Uint8Array) => {
    localFiles.set(path, new Uint8Array(data));
  }),
  deleteFile: vi.fn(async (path: string) => {
    localFiles.delete(path);
  }),
  moveFile: vi.fn(async (src: string, dest: string) => {
    const data = localFiles.get(src);
    if (!data) throw new Error(`ENOENT: ${src}`);
    localFiles.set(dest, data.slice());
    localFiles.delete(src);
  }),
  fileExists: vi.fn(async (path: string) => localFiles.has(path)),
  copyFile: vi.fn(async (src: string, dest: string) => {
    const data = localFiles.get(src);
    if (!data) throw new Error(`ENOENT: ${src}`);
    localFiles.set(dest, data.slice());
  }),
  listFiles: vi.fn(async (dir: string) =>
    [...localFiles.keys()]
      .filter((path) => path.startsWith(`${dir}/`))
      .map((path) => path.slice(dir.length + 1)),
  ),
  hashFile: vi.fn(async () => "hash"),
};

vi.mock("../sync-adapter", () => ({
  getSyncAdapter: vi.fn(() => mockAdapter),
}));

type Handler = (
  tempPath: string,
  localPath: string,
  options: UploadFileRangeOptions,
) => Promise<UploadFileRangeResult>;

interface FakeUploadBackendOptions {
  handler?: Handler;
  onMove?: (from: string, to: string, options?: { overwrite?: boolean }) => Promise<void>;
}

function createUploadBackend(options: FakeUploadBackendOptions = {}) {
  const rangeCalls: Array<{
    tempPath: string;
    offset: number;
    length: number;
    totalBytes: number;
  }> = [];
  const moveCalls: Array<{ from: string; to: string; options?: { overwrite?: boolean } }> = [];
  const deleteCalls: string[] = [];

  const backend = {
    type: "webdav" as const,
    statFile: vi.fn(async (path: string): Promise<RemoteFileMetadata | null> => {
      const data = remoteFiles.get(path);
      return data ? { size: data.length, etag: "etag-1" } : null;
    }),
    uploadFileRange: vi.fn(
      async (
        tempPath: string,
        localPath: string,
        rangeOptions: UploadFileRangeOptions,
      ): Promise<UploadFileRangeResult> => {
        rangeCalls.push({
          tempPath,
          offset: rangeOptions.offset,
          length: rangeOptions.length,
          totalBytes: rangeOptions.totalBytes,
        });
        if (options.handler) {
          return options.handler(tempPath, localPath, rangeOptions);
        }
        const source = localFiles.get(localPath);
        if (!source) throw new Error(`ENOENT: ${localPath}`);
        const chunk = source.slice(rangeOptions.offset, rangeOptions.offset + rangeOptions.length);
        const existing = remoteFiles.get(tempPath) ?? new Uint8Array();
        if (rangeOptions.offset > 0) {
          const merged = new Uint8Array(rangeOptions.offset + chunk.length);
          merged.set(existing.slice(0, rangeOptions.offset), 0);
          merged.set(chunk, rangeOptions.offset);
          remoteFiles.set(tempPath, merged);
        } else {
          remoteFiles.set(tempPath, chunk.slice());
        }
        return { status: 201 };
      },
    ),
    move: vi.fn(async (from: string, to: string, moveOptions?: { overwrite?: boolean }) => {
      moveCalls.push({ from, to, options: moveOptions });
      if (options.onMove) return options.onMove(from, to, moveOptions);
      const data = remoteFiles.get(from);
      if (!data) throw new Error(`remote move source missing: ${from}`);
      remoteFiles.set(to, data.slice());
      remoteFiles.delete(from);
    }),
    delete: vi.fn(async (path: string) => {
      deleteCalls.push(path);
      remoteFiles.delete(path);
    }),
  } satisfies ResumableUploadBackend;

  return { backend, rangeCalls, moveCalls, deleteCalls };
}

function fileContent(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = i % 251;
  return bytes;
}

function encodeMeta(meta: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(meta));
}

const LOCAL_PATH = "/appdata/books/book-1.epub";
const REMOTE_PATH = "/readany/data/books/Test-book-1/Test.epub";

describe("resumable upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uploads a large file in chunks to a temp path and moves it into place", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);
    const { backend, rangeCalls, moveCalls } = createUploadBackend();
    const progress: Array<[number, number]> = [];

    await uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
      chunkSize: 4,
      retryBaseDelayMs: 0,
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });

    const tempPath = rangeCalls[0].tempPath;
    expect(tempPath.startsWith(`${REMOTE_UPLOAD_TEMP_DIR}/`)).toBe(true);
    // Remote temp paths must not contain dot-prefixed segments; common WebDAV
    // vhosts deny hidden paths, so partial uploads would fail with 403.
    expect(REMOTE_UPLOAD_TEMP_DIR.split("/").some((segment) => segment.startsWith("."))).toBe(
      false,
    );
    expect(rangeCalls.map((call) => [call.offset, call.length, call.totalBytes])).toEqual([
      [0, 4, 12],
      [4, 4, 12],
      [8, 4, 12],
    ]);
    expect(moveCalls).toEqual([{ from: tempPath, to: REMOTE_PATH, options: { overwrite: true } }]);
    expect(Array.from(remoteFiles.get(REMOTE_PATH) ?? [])).toEqual(Array.from(content));
    expect(remoteFiles.has(tempPath)).toBe(false);
    expect(progress[progress.length - 1]).toEqual([12, 12]);
  });

  it("falls back to direct chunked upload when WebDAV MOVE fails", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);
    const { backend, rangeCalls, moveCalls } = createUploadBackend({
      onMove: async () => {
        throw new Error("WebDAV MOVE failed: 502 Bad Gateway");
      },
    });
    const progress: Array<[number, number]> = [];

    await uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
      chunkSize: 4,
      retryBaseDelayMs: 0,
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });

    const tempPath = rangeCalls[0].tempPath;
    expect(moveCalls).toHaveLength(1);
    expect(rangeCalls.slice(0, 3).every((call) => call.tempPath === tempPath)).toBe(true);
    expect(
      rangeCalls.slice(3).map((call) => [call.tempPath, call.offset, call.length, call.totalBytes]),
    ).toEqual([
      [REMOTE_PATH, 0, 4, 12],
      [REMOTE_PATH, 4, 4, 12],
      [REMOTE_PATH, 8, 4, 12],
    ]);
    expect(remoteFiles.has(tempPath)).toBe(false);
    expect(Array.from(remoteFiles.get(REMOTE_PATH) ?? [])).toEqual(Array.from(content));
    expect(progress[progress.length - 1]).toEqual([12, 12]);
  });

  it("reports unsupported and cleans temp when MOVE fails and direct partial PUT is rejected", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);
    const { backend, deleteCalls } = createUploadBackend({
      onMove: async () => {
        throw new Error("WebDAV MOVE failed: 502 Bad Gateway");
      },
      handler: async (targetPath) => {
        if (targetPath === REMOTE_PATH) return { status: 405 };
        const source = localFiles.get(LOCAL_PATH) as Uint8Array;
        remoteFiles.set(targetPath, source.slice(0, 4));
        return { status: 201 };
      },
    });

    await expect(
      uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
        chunkSize: 4,
        retryBaseDelayMs: 0,
      }),
    ).rejects.toBeInstanceOf(UploadResumableUnsupportedError);

    expect(deleteCalls.some((path) => path.startsWith(REMOTE_UPLOAD_TEMP_DIR))).toBe(true);
  });

  it("resumes from the remote temp file size recorded in local metadata", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);
    const { backend, rangeCalls } = createUploadBackend();
    const tempPath = `${REMOTE_UPLOAD_TEMP_DIR}/${(await import("../download-parts")).hashDownloadKey(REMOTE_PATH)}.part`;
    const metaPath = `/appdata/.uploads/${(await import("../download-parts")).hashDownloadKey(REMOTE_PATH)}.upload.json`;
    remoteFiles.set(tempPath, content.slice(0, 4));
    localFiles.set(
      metaPath,
      encodeMeta({
        version: 1,
        remotePath: REMOTE_PATH,
        tempPath,
        totalSize: 12,
        uploadedBytes: 4,
        updatedAt: 1,
      }),
    );

    await uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
      chunkSize: 4,
      retryBaseDelayMs: 0,
    });

    expect(rangeCalls.map((call) => call.offset)).toEqual([4, 8]);
    expect(Array.from(remoteFiles.get(REMOTE_PATH) ?? [])).toEqual(Array.from(content));
  });

  it("retries after a network error and resumes from the bytes already on the server", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);
    let callCount = 0;
    const { backend, rangeCalls } = createUploadBackend({
      handler: async (tempPath, _localPath, rangeOptions) => {
        callCount += 1;
        const chunk = content.slice(rangeOptions.offset, rangeOptions.offset + rangeOptions.length);
        const existing = remoteFiles.get(tempPath) ?? new Uint8Array();
        if (rangeOptions.offset > 0) {
          const merged = new Uint8Array(rangeOptions.offset + chunk.length);
          merged.set(existing.slice(0, rangeOptions.offset), 0);
          merged.set(chunk, rangeOptions.offset);
          remoteFiles.set(tempPath, merged);
        } else {
          remoteFiles.set(tempPath, chunk.slice());
        }
        if (callCount === 1) {
          throw new Error("network error: connection reset");
        }
        return { status: 201 };
      },
    });

    await uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
      chunkSize: 4,
      retryBaseDelayMs: 0,
    });

    expect(rangeCalls.map((call) => call.offset)).toEqual([0, 4, 8]);
    expect(Array.from(remoteFiles.get(REMOTE_PATH) ?? [])).toEqual(Array.from(content));
  });

  it("throws unsupported and cleans temp state when the server rejects partial PUT", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);
    const { backend, deleteCalls } = createUploadBackend({
      handler: async () => ({ status: 405 }),
    });

    await expect(
      uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
        chunkSize: 4,
        retryBaseDelayMs: 0,
      }),
    ).rejects.toBeInstanceOf(UploadResumableUnsupportedError);

    expect(deleteCalls.some((path) => path.startsWith(REMOTE_UPLOAD_TEMP_DIR))).toBe(true);
    expect([...localFiles.keys()].some((path) => path.includes(".upload.json"))).toBe(false);
  });

  it("detects servers that ignore Content-Range and overwrite the temp file", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);
    const { backend, rangeCalls } = createUploadBackend({
      handler: async (tempPath, _localPath, rangeOptions) => {
        // Server ignores Content-Range and stores only the latest chunk.
        const chunk = content.slice(rangeOptions.offset, rangeOptions.offset + rangeOptions.length);
        remoteFiles.set(tempPath, chunk.slice());
        return { status: 201 };
      },
    });

    await expect(
      uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
        chunkSize: 4,
        retryBaseDelayMs: 0,
      }),
    ).rejects.toBeInstanceOf(UploadResumableUnsupportedError);

    expect(rangeCalls.map((call) => call.offset)).toEqual([0, 4]);
    expect([...remoteFiles.keys()].some((path) => path.startsWith(REMOTE_UPLOAD_TEMP_DIR))).toBe(
      false,
    );
  });

  it("skips resumable upload for files smaller than one chunk", async () => {
    localFiles.set(LOCAL_PATH, fileContent(4));
    const { backend, rangeCalls } = createUploadBackend();

    await expect(
      uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, { chunkSize: 4 }),
    ).rejects.toBeInstanceOf(UploadResumableUnsupportedError);
    expect(rangeCalls).toHaveLength(0);
  });

  it("preserves remote temp and local meta when the initial metadata check fails", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);
    const { backend, rangeCalls } = createUploadBackend();
    const hash = (await import("../download-parts")).hashDownloadKey(REMOTE_PATH);
    const tempPath = `${REMOTE_UPLOAD_TEMP_DIR}/${hash}.part`;
    const metaPath = `/appdata/.uploads/${hash}.upload.json`;
    remoteFiles.set(tempPath, content.slice(0, 4));
    localFiles.set(
      metaPath,
      encodeMeta({
        version: 1,
        remotePath: REMOTE_PATH,
        tempPath,
        totalSize: 12,
        uploadedBytes: 4,
        updatedAt: 1,
      }),
    );
    backend.statFile.mockRejectedValueOnce(new Error("network error: PROPFIND failed"));

    await expect(
      uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
        chunkSize: 4,
        retryBaseDelayMs: 0,
      }),
    ).rejects.toThrow(/PROPFIND failed/);

    expect(rangeCalls).toHaveLength(0);
    expect(remoteFiles.has(tempPath)).toBe(true);
    expect(localFiles.has(metaPath)).toBe(true);
  });

  it("keeps backend method binding when statFile/move call other instance methods", async () => {
    const content = fileContent(12);
    localFiles.set(LOCAL_PATH, content);

    class ThisAwareBackend implements ResumableUploadBackend {
      type = "webdav" as const;
      private readonly remote = remoteFiles;

      async statFile(path: string): Promise<RemoteFileMetadata | null> {
        const data = this.remote.get(path);
        return data ? { size: data.length } : null;
      }

      async uploadFileRange(
        tempPath: string,
        localPath: string,
        rangeOptions: UploadFileRangeOptions,
      ): Promise<UploadFileRangeResult> {
        const source = localFiles.get(localPath);
        if (!source) throw new Error(`ENOENT: ${localPath}`);
        const chunk = source.slice(rangeOptions.offset, rangeOptions.offset + rangeOptions.length);
        const existing = this.remote.get(tempPath) ?? new Uint8Array();
        if (rangeOptions.offset > 0) {
          const merged = new Uint8Array(rangeOptions.offset + chunk.length);
          merged.set(existing.slice(0, rangeOptions.offset), 0);
          merged.set(chunk, rangeOptions.offset);
          this.remote.set(tempPath, merged);
        } else {
          this.remote.set(tempPath, chunk.slice());
        }
        return { status: 201 };
      }

      async move(from: string, to: string): Promise<void> {
        const data = this.remote.get(from);
        if (!data) throw new Error(`remote move source missing: ${from}`);
        this.remote.set(to, data.slice());
        this.remote.delete(from);
      }

      async delete(path: string): Promise<void> {
        this.remote.delete(path);
      }
    }

    await uploadRemoteFileResumable(new ThisAwareBackend(), REMOTE_PATH, LOCAL_PATH, {
      chunkSize: 4,
      retryBaseDelayMs: 0,
    });

    expect(Array.from(remoteFiles.get(REMOTE_PATH) ?? [])).toEqual(Array.from(content));
  });

  it("removes stale remote temp files when no local metadata exists", async () => {
    const content = fileContent(8);
    localFiles.set(LOCAL_PATH, content);
    const { backend, deleteCalls } = createUploadBackend();
    const tempPath = `${REMOTE_UPLOAD_TEMP_DIR}/${(await import("../download-parts")).hashDownloadKey(REMOTE_PATH)}.part`;
    remoteFiles.set(tempPath, new Uint8Array([1, 2, 3]));

    await uploadRemoteFileResumable(backend, REMOTE_PATH, LOCAL_PATH, {
      chunkSize: 4,
      retryBaseDelayMs: 0,
    });

    expect(deleteCalls).toContain(tempPath);
    expect(Array.from(remoteFiles.get(REMOTE_PATH) ?? [])).toEqual(Array.from(content));
  });
});
