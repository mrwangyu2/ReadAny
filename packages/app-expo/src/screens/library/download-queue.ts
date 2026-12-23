export interface SerialDownloadQueueHandlers<T> {
  /** Runs one job. Must resolve with the job outcome; throwing is treated as failure. */
  run: (payload: T) => Promise<boolean>;
  /** Called when a job is added while another job is active/waiting. */
  onQueued?: (id: string) => void;
  /** Called immediately before a job begins running. */
  onStart?: (id: string) => void;
  /** Called after a job finishes (success, failure, or thrown error). */
  onFinish?: (id: string, result: boolean) => void;
  /** Called when a waiting job is cancelled before it starts. */
  onCancelQueued?: (id: string) => void;
  onError?: (id: string, error: unknown) => void;
}

interface QueueEntry<T> {
  id: string;
  payload: T;
  resolve: (value: boolean) => void;
}

/**
 * Serial download queue: at most one job runs at a time, and the next waiting
 * job always starts after the active job settles. A failing/cancelled job can
 * never stall the jobs behind it.
 */
export class SerialDownloadQueue<T> {
  private readonly entries: QueueEntry<T>[] = [];
  private processing = false;
  private activeId: string | null = null;

  constructor(private readonly handlers: SerialDownloadQueueHandlers<T>) {}

  enqueue(id: string, payload: T): Promise<boolean> {
    if (this.activeId === id || this.entries.some((entry) => entry.id === id)) {
      return Promise.resolve(false);
    }
    const willWait = this.processing || this.entries.length > 0;
    const result = new Promise<boolean>((resolve) => {
      this.entries.push({ id, payload, resolve });
    });
    if (willWait) {
      this.handlers.onQueued?.(id);
    }
    void this.drain();
    return result;
  }

  /** Cancel a job that has not started yet. Returns false when no waiting job matches. */
  cancelQueued(id: string): boolean {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    const [entry] = this.entries.splice(index, 1);
    this.handlers.onCancelQueued?.(id);
    entry.resolve(false);
    return true;
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.entries.length > 0) {
        const entry = this.entries.shift();
        if (!entry) break;
        this.activeId = entry.id;
        let result = false;
        try {
          this.handlers.onStart?.(entry.id);
          result = await this.handlers.run(entry.payload);
        } catch (error) {
          this.handlers.onError?.(entry.id, error);
          result = false;
        } finally {
          this.activeId = null;
          this.handlers.onFinish?.(entry.id, result);
        }
        entry.resolve(result);
      }
    } finally {
      this.processing = false;
    }
  }
}
