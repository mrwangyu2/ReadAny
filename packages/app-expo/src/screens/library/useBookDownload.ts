import { getPlatformService } from "@readany/core/services";
import type { DownloadControl, DownloadProgress } from "@readany/core/sync";
import type { Book } from "@readany/core/types";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert } from "react-native";
import { SerialDownloadQueue } from "./download-queue";

interface UseBookDownloadOptions {
  loadBooks: () => Promise<void>;
  onSuccess: (bookId: string) => void;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

export function useBookDownload({ loadBooks, onSuccess }: UseBookDownloadOptions) {
  const { t } = useTranslation();
  // Book downloads run through a single serial queue: only one book transfers
  // at a time, and progress/controllers are keyed by book id so cards never
  // display another book's progress. Waiting books render a queued state until
  // their turn starts.
  const [downloadProgressByBookId, setDownloadProgressByBookId] = useState<
    Record<string, DownloadProgress>
  >({});
  const [activeDownloadBookIds, setActiveDownloadBookIds] = useState<Record<string, boolean>>({});
  const [queuedDownloadBookIds, setQueuedDownloadBookIds] = useState<Record<string, boolean>>({});
  const activeControllersRef = useRef<Map<string, DownloadControl>>(new Map());

  const runDownload = useCallback(
    async (book: Book): Promise<boolean> => {
      let controller: DownloadControl | null = null;
      try {
        const { createDownloadController, downloadBookFile } = await import("@readany/core/sync");
        controller = createDownloadController();
        const activeController = controller;
        activeControllersRef.current.set(book.id, activeController);
        const { useSyncStore } = await import("@readany/core/stores/sync-store");

        const syncStore = useSyncStore.getState();
        if (!syncStore.config) {
          Alert.alert(t("common.error", "错误"), t("library.syncNotConfigured", "请先配置同步"));
          return false;
        }

        const platform = getPlatformService();
        const secretKey =
          syncStore.config.type === "webdav" ? "sync_webdav_password" : "sync_s3_secret_key";
        const password = await platform.kvGetItem(secretKey);
        if (!password) {
          Alert.alert(
            t("common.error", "错误"),
            t("library.passwordNotFound", "未找到同步密码，请重新配置"),
          );
          return false;
        }

        // Update the live store immediately (which also persists the DB/cache)
        // instead of calling loadBooks(): loadBooks() briefly restores the old
        // FS cache first, which made cards flash between stale and new status.
        // Keep the queued flag until this synchronous store update lands so the
        // card transitions directly from "waiting" to "downloading".
        const { useLibraryStore } = await import("@/stores/library-store");
        const updatePromise = useLibraryStore
          .getState()
          .updateBook(book.id, { syncStatus: "downloading" });
        setQueuedDownloadBookIds((prev) => omitKey(prev, book.id));
        await updatePromise;

        const { createSyncBackend } = await import("@readany/core/sync/sync-backend-factory");
        const backend = createSyncBackend(syncStore.config, password);

        const outcome = await downloadBookFile(
          backend,
          book.id,
          book.filePath,
          (progress) => {
            // Ignore callbacks from a superseded/cleared download for this book.
            if (activeControllersRef.current.get(book.id) !== activeController) return;
            setDownloadProgressByBookId((prev) => ({ ...prev, [book.id]: progress }));
          },
          { signal: activeController.signal },
        );
        await loadBooks();

        if (outcome === "not-found") {
          Alert.alert(
            t("common.error", "错误"),
            t(
              "library.downloadNotFound",
              "远端没有这本书的文件，可能源设备还未上传成功。请回到那台设备重新打开/同步一次，或在此处重新导入。",
            ),
          );
          return false;
        }
        if (outcome === "paused") {
          Alert.alert(
            t("common.tip", "提示"),
            t("library.downloadPausedResume", "下载已暂停，已保留进度，可继续下载"),
          );
          return false;
        }
        if (outcome === "cancelled") {
          return false;
        }
        if (outcome === "error") {
          Alert.alert(t("common.error", "错误"), t("library.downloadFailed", "下载失败，请重试"));
          return false;
        }

        console.log(`[useBookDownload] Book ${book.id} downloaded successfully`);
        const { useVectorModelStore } = await import("@/stores/vector-model-store");
        const vmState = useVectorModelStore.getState();
        if (
          vmState.autoVectorizeOnImport &&
          vmState.vectorModelEnabled &&
          vmState.hasVectorCapability()
        ) {
          const { queueBookForAutoVectorize } = await import("@/lib/rag/auto-vectorize-book");
          queueBookForAutoVectorize({ ...book, syncStatus: "local" }).catch((err) => {
            console.warn(`[useBookDownload] Auto-vectorize enqueue failed for ${book.id}:`, err);
          });
        }
        onSuccess(book.id);
        return true;
      } catch (err) {
        console.error("Download failed:", err);
        try {
          const { useLibraryStore } = await import("@/stores/library-store");
          const current = useLibraryStore
            .getState()
            .books.find((candidate) => candidate.id === book.id);
          if (current?.syncStatus === "downloading") {
            await useLibraryStore.getState().updateBook(book.id, { syncStatus: "remote" });
          }
        } catch {}
        Alert.alert(t("common.error", "错误"), t("library.downloadFailed", "下载失败，请重试"));
        return false;
      } finally {
        if (controller && activeControllersRef.current.get(book.id) === controller) {
          activeControllersRef.current.delete(book.id);
        }
      }
    },
    [loadBooks, onSuccess, t],
  );
  const runDownloadRef = useRef(runDownload);
  runDownloadRef.current = runDownload;

  const queueRef = useRef<SerialDownloadQueue<Book> | null>(null);
  if (!queueRef.current) {
    queueRef.current = new SerialDownloadQueue<Book>({
      run: (book) => runDownloadRef.current(book),
      onQueued: (bookId) => setQueuedDownloadBookIds((prev) => ({ ...prev, [bookId]: true })),
      onStart: (bookId) => {
        setActiveDownloadBookIds((prev) => ({ ...prev, [bookId]: true }));
        setDownloadProgressByBookId((prev) => omitKey(prev, bookId));
      },
      onFinish: (bookId) => {
        setQueuedDownloadBookIds((prev) => omitKey(prev, bookId));
        setActiveDownloadBookIds((prev) => omitKey(prev, bookId));
        setDownloadProgressByBookId((prev) => omitKey(prev, bookId));
      },
      onCancelQueued: (bookId) => {
        setQueuedDownloadBookIds((prev) => omitKey(prev, bookId));
      },
      onError: (bookId, error) => {
        console.error(`[useBookDownload] Queued download failed for ${bookId}:`, error);
      },
    });
  }

  const pauseDownload = useCallback((bookId: string) => {
    activeControllersRef.current.get(bookId)?.pause();
  }, []);

  const cancelDownload = useCallback((bookId: string) => {
    const controller = activeControllersRef.current.get(bookId);
    if (controller) {
      controller.cancel();
      return;
    }
    // Queued (not yet started) books are removed directly from the queue.
    queueRef.current?.cancelQueued(bookId);
  }, []);

  const downloadBook = useCallback(async (book: Book): Promise<boolean> => {
    const queue = queueRef.current;
    if (!queue) return false;
    return queue.enqueue(book.id, book);
  }, []);

  return {
    activeDownloadBookIds,
    queuedDownloadBookIds,
    downloadProgressByBookId,
    downloadBook,
    pauseDownload,
    cancelDownload,
  };
}
