/**
 * Desktop auto-sync hook — thin wrapper around the shared core hook.
 * Passes loadBooks as the onSyncComplete callback.
 */
import { useLibraryStore, repairMissingCovers } from "@/stores/library-store";
import { useDownloadProgressStore } from "@/stores/download-progress-store";
import { useAutoSync as useAutoSyncCore } from "@readany/core/hooks/use-auto-sync";
import type { Book } from "@readany/core/types";
import { eventBus } from "@readany/core/utils";
import { useCallback, useEffect, useRef } from "react";

export function useAutoSync() {
  const loadBooks = useLibraryStore((s) => s.loadBooks);
  const previousStatusRef = useRef(new Map<string, Book["syncStatus"]>());

  // Mirror sync-engine book downloads into the live library cards so the
  // desktop shows the same per-book progress (downloaded/total, speed, ETA)
  // overlay as Android while a bulk sync is downloading files.
  useEffect(() => {
    const offStarted = eventBus.on("sync:book-download-started", ({ bookId, totalBytes }) => {
      const library = useLibraryStore.getState();
      const previous = library.books.find((book) => book.id === bookId);
      if (previous) previousStatusRef.current.set(bookId, previous.syncStatus);
      useDownloadProgressStore.getState().setProgress(bookId, {
        downloaded: 0,
        total: totalBytes && totalBytes > 0 ? totalBytes : 0,
        bytesPerSecond: 0,
        phase: "downloading",
      });
      library.setBooks(
        library.books.map((book) =>
          book.id === bookId ? { ...book, syncStatus: "downloading" } : book,
        ),
      );
    });
    const offProgress = eventBus.on("sync:book-download-progress", ({ bookId, progress }) => {
      useDownloadProgressStore.getState().setProgress(bookId, progress);
    });
    const offEnded = eventBus.on("sync:book-download-ended", ({ bookId, success }) => {
      useDownloadProgressStore.getState().clearProgress(bookId);
      const previous = previousStatusRef.current.get(bookId);
      previousStatusRef.current.delete(bookId);
      const library = useLibraryStore.getState();
      library.setBooks(
        library.books.map((book) =>
          book.id === bookId
            ? {
                ...book,
                syncStatus: success
                  ? "local"
                  : previous && previous !== "downloading"
                    ? previous
                    : "remote",
              }
            : book,
        ),
      );
    });
    return () => {
      offStarted();
      offProgress();
      offEnded();
    };
  }, []);

  const onSyncComplete = useCallback(async () => {
    await loadBooks();
    repairMissingCovers().then((n) => {
      if (n > 0) loadBooks();
    }).catch((err) => console.warn("[Sync] Failed to repair missing covers:", err));
  }, [loadBooks]);

  useAutoSyncCore(onSyncComplete);
}
