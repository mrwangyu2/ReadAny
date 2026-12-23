/**
 * IPlatformService — Platform abstraction layer
 *
 * Each platform (desktop, mobile, web) provides its own implementation.
 * Core business logic depends only on this interface, never on Tauri APIs directly.
 */

export interface FilePickerOptions {
  multiple?: boolean;
  filters?: Array<{
    name: string;
    extensions: string[];
  }>;
}

export interface WebSocketOptions {
  headers?: Record<string, string>;
}

/** Extended fetch options with insecure certificate support */
export interface FetchOptions extends RequestInit {
  /** When true, skip TLS certificate verification (for self-signed certs) */
  allowInsecure?: boolean;
  /** Optional request timeout in milliseconds */
  timeoutMs?: number;
  /** Preferred response type for platforms that support native request tuning */
  responseType?: "text" | "arraybuffer";
  /** Download progress callback — receives loaded bytes and total (0 if unknown) */
  onDownloadProgress?: (loaded: number, total: number) => void;
}

export interface FileTransferOptions {
  headers?: Record<string, string>;
  allowInsecure?: boolean;
  onProgress?: (loaded: number, total: number) => void;
}

/** Options for resumable native file downloads. */
export interface ResumableDownloadOptions extends FileTransferOptions {
  /** Bytes already persisted in the local part file; the request resumes from this offset. */
  resumeFrom?: number;
  /** Optional interruption signal for user pause/cancel. */
  signal?: DownloadInterruptSignal;
}

export type DownloadInterruptKind = "pause" | "cancel";

export interface DownloadInterruptSignal {
  readonly aborted: boolean;
  readonly reason?: DownloadInterruptKind;
  /** Subscribe to interruption; returns an unsubscribe function. */
  subscribe(listener: (reason: DownloadInterruptKind) => void): () => void;
}

/** Result reported by a resumable native download attempt. */
export interface ResumableDownloadResult {
  /** HTTP status code (200, 206, 416, 4xx, 5xx...). */
  status: number;
  /** Total size of the remote file when known. */
  totalBytes?: number;
  /** Bytes written during this attempt (excluding resumed prefix). */
  bytesWritten?: number;
  /** True when the server ignored Range and the download restarted from byte 0. */
  restartedFromZero?: boolean;
}

/** Options for uploading a byte range of a local file to a remote URL. */
export interface UploadFileRangeOptions extends FileTransferOptions {
  offset: number;
  length: number;
  totalBytes: number;
}

/** Result reported by a byte-range upload attempt. */
export interface UploadFileRangeResult {
  /** HTTP status code returned by the server. */
  status: number;
}

/** Metadata fetched from a remote backend for resume validation. */
export interface RemoteFileMetadata {
  size?: number;
  lastModified?: number;
  etag?: string;
}

export interface UpdateInfo {
  version: string;
  notes?: string;
  date?: string;
  downloadUrl?: string;
}

export interface IDatabase {
  execute(sql: string, params?: unknown[]): Promise<void>;
  select<T>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

export interface IWebSocket {
  send(data: string | ArrayBuffer): void;
  close(): void;
  onMessage(handler: (data: string | ArrayBuffer) => void): void;
  onClose(handler: () => void): void;
  onError(handler: (error: unknown) => void): void;
}

export interface IPlatformService {
  // ---- Platform info ----
  readonly platformType: "desktop" | "mobile" | "web";
  readonly isMobile: boolean;
  readonly isDesktop: boolean;

  // ---- Language / Locale ----
  // Returns the system locale, e.g. "en-US", "zh-CN", "ja-JP"
  getLocale?(): Promise<string>;

  // ---- File system ----
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  writeTextFile(path: string, content: string): Promise<void>;
  readTextFile(path: string): Promise<string>;
  mkdir(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  deleteFile(path: string): Promise<void>;
  /** System app data dir — used only for bootstrap config (e.g. locating desktop-data-root.json). NOT for user data. */
  getAppDataDir(): Promise<string>;
  /** User data root — the directory where user-facing data (fonts, store JSON, etc.) should be stored.
   *  On desktop: honours the user-configured library root (falls back to getAppDataDir()).
   *  On mobile/web: same as getAppDataDir(). */
  getDataDir(): Promise<string>;
  joinPath(...parts: string[]): Promise<string>;
  convertFileSrc(path: string): string;

  // ---- File picker ----
  pickFile(options?: FilePickerOptions): Promise<string | string[] | null>;

  // ---- Database ----
  loadDatabase(path: string): Promise<IDatabase>;

  // ---- Network (for scenarios requiring custom headers) ----
  fetch(url: string, options?: FetchOptions): Promise<Response>;
  downloadFile?(url: string, filePath: string, options?: FileTransferOptions): Promise<void>;
  /**
   * Resumable native download into `filePath`. Platforms that support it should
   * append to an existing part file when `resumeFrom > 0`, send an HTTP Range
   * request, and report the final HTTP status so the sync layer can detect
   * servers that ignored Range (200 instead of 206).
   */
  downloadResumable?(
    url: string,
    filePath: string,
    options?: ResumableDownloadOptions,
  ): Promise<ResumableDownloadResult>;
  uploadFile?(url: string, filePath: string, options?: FileTransferOptions): Promise<void>;
  /**
   * Upload a byte range of a local file as a partial PUT (with Content-Range).
   * Returns the HTTP status so the caller can detect servers that reject or
   * ignore partial uploads.
   */
  uploadFileRange?(
    url: string,
    filePath: string,
    options?: UploadFileRangeOptions,
  ): Promise<UploadFileRangeResult>;
  createWebSocket(url: string, options?: WebSocketOptions): Promise<IWebSocket>;

  // ---- App info ----
  getAppVersion(): Promise<string>;

  // ---- Update (desktop only, mobile returns noop) ----
  checkUpdate?(): Promise<UpdateInfo | null>;
  installUpdate?(): Promise<void>;

  // ---- KV Storage (cross-platform key-value persistence) ----
  // Web: localStorage, RN: AsyncStorage / expo-secure-store
  kvGetItem(key: string): Promise<string | null>;
  kvSetItem(key: string, value: string): Promise<void>;
  kvRemoveItem(key: string): Promise<void>;
  kvGetAllKeys(): Promise<string[]>;

  // ---- Clipboard ----
  // Web: navigator.clipboard, RN: expo-clipboard
  copyToClipboard(content: string): Promise<void>;

  // ---- File sharing / download ----
  // Desktop: system save dialog, RN: expo-file-system + expo-sharing
  // Returns saved path if successful, null if cancelled.
  shareOrDownloadFile(content: string, filename: string, mimeType: string): Promise<string | null>;

  // ---- LAN Sync ----
  // Check if device is on WiFi (returns true on desktop)
  isOnWifi?(): Promise<boolean>;
  // Get local IP address for LAN sync
  getLocalIP?(): Promise<string>;
  // Start a local HTTP server for LAN sync
  startLANServer?(
    port: number,
    handler: (
      method: string,
      path: string,
      headers: Record<string, string>,
    ) => Promise<{ status: number; body?: Uint8Array; headers?: Record<string, string> }>,
  ): Promise<{ port: number; server: unknown }>;
  // Stop the local HTTP server
  stopLANServer?(server: unknown): Promise<void>;
}

/**
 * Global platform service holder.
 * Must be initialized once at app startup via `setPlatformService()`.
 */
let _platformService: IPlatformService | null = null;
let _resolveReady: ((service: IPlatformService) => void) | null = null;
const _readyPromise = new Promise<IPlatformService>((resolve) => {
  _resolveReady = resolve;
});

export function setPlatformService(service: IPlatformService): void {
  _platformService = service;
  _resolveReady?.(service);
}

export function getPlatformService(): IPlatformService {
  if (!_platformService) {
    throw new Error("PlatformService not initialized. Call setPlatformService() at app startup.");
  }
  return _platformService;
}

/**
 * Wait for platform service to be registered.
 * Useful for code that runs during module initialization (before setPlatformService).
 */
export function waitForPlatformService(): Promise<IPlatformService> {
  if (_platformService) return Promise.resolve(_platformService);
  return _readyPromise;
}
