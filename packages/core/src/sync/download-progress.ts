/**
 * Download progress statistics + smoothed speed tracker shared by desktop and mobile.
 */

export type DownloadPhase = "downloading" | "paused" | "resuming";

export interface DownloadProgressStats {
  /** Absolute bytes persisted for this download (includes resumed prefix). */
  downloaded: number;
  /** Remote total size in bytes, or 0 when unknown. */
  total: number;
  /** Smoothed recent transfer rate in bytes/second. */
  bytesPerSecond: number;
  /** Estimated seconds remaining when total and speed are known. */
  etaSeconds?: number;
  phase: DownloadPhase;
}

/**
 * Progress shape emitted by `downloadBookFile`. Speed/phase fields are optional
 * for backwards compatibility with the legacy non-resumable transfer path.
 */
export interface DownloadProgress {
  downloaded: number;
  total: number;
  bytesPerSecond?: number;
  etaSeconds?: number;
  phase?: DownloadPhase;
}

export interface DownloadProgressTrackerOptions {
  offset?: number;
  total?: number;
  phase?: DownloadPhase;
  /** Sliding window used for speed smoothing. */
  windowMs?: number;
  /** Minimum elapsed time before reporting a speed value. */
  minSampleMs?: number;
  /** Minimum interval between emitted progress updates. */
  minEmitIntervalMs?: number;
  now?: () => number;
  onProgress?: (stats: DownloadProgressStats) => void;
}

interface ProgressSample {
  t: number;
  loaded: number;
}

function clampBytes(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export class DownloadProgressTracker {
  private readonly windowMs: number;
  private readonly minSampleMs: number;
  private readonly minEmitIntervalMs: number;
  private readonly now: () => number;
  private readonly onProgress?: (stats: DownloadProgressStats) => void;

  private downloaded: number;
  private total: number;
  private speed = 0;
  private phase: DownloadPhase;
  private samples: ProgressSample[] = [];
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private lastStats: DownloadProgressStats;

  constructor(options: DownloadProgressTrackerOptions = {}) {
    this.windowMs = Math.max(100, options.windowMs ?? 4000);
    this.minSampleMs = Math.max(0, options.minSampleMs ?? 200);
    this.minEmitIntervalMs = Math.max(0, options.minEmitIntervalMs ?? 300);
    this.now = options.now ?? (() => Date.now());
    this.onProgress = options.onProgress;
    this.downloaded = clampBytes(options.offset ?? 0);
    this.total = clampBytes(options.total ?? 0);
    this.phase = options.phase ?? "downloading";
    this.lastStats = this.buildStats();
  }

  getStats(): DownloadProgressStats {
    return { ...this.lastStats };
  }

  /** Start a fresh download (or reset after a full restart). */
  start(
    offset = 0,
    total = this.total,
    phase: DownloadPhase = "downloading",
  ): DownloadProgressStats {
    this.downloaded = clampBytes(offset);
    this.total = clampBytes(total);
    this.phase = phase;
    this.speed = 0;
    this.samples = [{ t: this.now(), loaded: this.downloaded }];
    this.lastStats = this.buildStats();
    this.emit(true);
    return this.getStats();
  }

  /** Record absolute downloaded bytes. */
  update(loaded: number, total?: number, forceEmit = false): DownloadProgressStats {
    const now = this.now();
    const absolute = Math.max(this.downloaded, clampBytes(loaded));
    this.downloaded = absolute;
    if (total !== undefined) {
      this.total = clampBytes(total);
    }

    this.samples.push({ t: now, loaded: absolute });
    const cutoff = now - this.windowMs;
    while (this.samples.length > 2 && this.samples[0].t < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length >= 2) {
      const first = this.samples[0];
      const last = this.samples[this.samples.length - 1];
      const elapsedMs = last.t - first.t;
      const deltaBytes = last.loaded - first.loaded;
      if (elapsedMs >= this.minSampleMs && deltaBytes >= 0) {
        this.speed = (deltaBytes * 1000) / elapsedMs;
      } else if (deltaBytes <= 0) {
        this.speed = 0;
      }
    }

    this.lastStats = this.buildStats();
    this.emit(forceEmit || this.isComplete());
    return this.getStats();
  }

  /** Mark paused; resets the speed sampling window. */
  pause(downloaded?: number): DownloadProgressStats {
    if (downloaded !== undefined) {
      this.downloaded = Math.max(this.downloaded, clampBytes(downloaded));
    }
    this.phase = "paused";
    this.speed = 0;
    this.samples = [];
    this.lastStats = this.buildStats();
    this.emit(true);
    return this.getStats();
  }

  /** Resume/retry from an offset; discards stale speed samples. */
  resume(offset: number, total = this.total): DownloadProgressStats {
    this.downloaded = clampBytes(offset);
    this.total = clampBytes(total);
    this.phase = "resuming";
    this.speed = 0;
    this.samples = [{ t: this.now(), loaded: this.downloaded }];
    this.lastStats = this.buildStats();
    this.emit(true);
    return this.getStats();
  }

  /** Emit a final snapshot after the file is fully downloaded. */
  complete(size?: number): DownloadProgressStats {
    if (size !== undefined) {
      this.downloaded = clampBytes(size);
      this.total = this.total > 0 ? Math.max(this.total, this.downloaded) : this.downloaded;
    }
    this.speed = 0;
    this.phase = "downloading";
    this.lastStats = this.buildStats();
    this.emit(true);
    return this.getStats();
  }

  private isComplete(): boolean {
    return this.total > 0 && this.downloaded >= this.total;
  }

  private buildStats(): DownloadProgressStats {
    const etaSeconds =
      this.total > this.downloaded && this.speed > 0
        ? Math.max(1, Math.ceil((this.total - this.downloaded) / this.speed))
        : undefined;
    return {
      downloaded: this.downloaded,
      total: this.total,
      bytesPerSecond: Number.isFinite(this.speed) && this.speed > 0 ? this.speed : 0,
      ...(etaSeconds !== undefined ? { etaSeconds } : {}),
      phase: this.phase,
    };
  }

  private emit(force: boolean): void {
    if (!this.onProgress) return;
    const now = this.now();
    if (!force && now - this.lastEmitAt < this.minEmitIntervalMs) return;
    this.lastEmitAt = now;
    try {
      this.onProgress(this.getStats());
    } catch (error) {
      console.warn("[WebDAVDownload] progress callback failed:", error);
    }
  }
}
