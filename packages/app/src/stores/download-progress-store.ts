import type { DownloadProgress } from "@readany/core/sync";
import { create } from "zustand";

interface DownloadProgressState {
  progress: Record<string, DownloadProgress>;
  setProgress: (bookId: string, progress: DownloadProgress) => void;
  clearProgress: (bookId: string) => void;
}

export const useDownloadProgressStore = create<DownloadProgressState>((set) => ({
  progress: {},
  setProgress: (bookId, progress) =>
    set((state) => ({
      progress: { ...state.progress, [bookId]: progress },
    })),
  clearProgress: (bookId) =>
    set((state) => {
      if (!(bookId in state.progress)) return state;
      const next = { ...state.progress };
      delete next[bookId];
      return { progress: next };
    }),
}));
