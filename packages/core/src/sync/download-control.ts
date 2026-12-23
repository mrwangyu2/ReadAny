/**
 * Cross-platform download pause/cancel controller.
 */
import type { DownloadInterruptKind, DownloadInterruptSignal } from "../services/platform";

export interface DownloadControl {
  readonly signal: DownloadInterruptSignal;
  pause(): void;
  cancel(): void;
}

export function createDownloadController(): DownloadControl {
  let reason: DownloadInterruptKind | undefined;
  const listeners = new Set<(reason: DownloadInterruptKind) => void>();

  const interrupt = (kind: DownloadInterruptKind) => {
    if (reason) return;
    reason = kind;
    for (const listener of [...listeners]) {
      try {
        listener(kind);
      } catch {}
    }
    listeners.clear();
  };

  const signal: DownloadInterruptSignal = {
    get aborted() {
      return reason !== undefined;
    },
    get reason() {
      return reason;
    },
    subscribe(listener) {
      if (reason) {
        try {
          listener(reason);
        } catch {}
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    signal,
    pause: () => interrupt("pause"),
    cancel: () => interrupt("cancel"),
  };
}
