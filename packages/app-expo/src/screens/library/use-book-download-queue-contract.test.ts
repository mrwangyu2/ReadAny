import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("mobile download queue contract", () => {
  it("serializes book downloads and keeps progress/controllers per book", () => {
    const hook = readSource("packages/app-expo/src/screens/library/useBookDownload.ts");

    expect(hook).toContain("new SerialDownloadQueue<Book>");
    expect(hook).toContain("queue.enqueue(book.id, book)");
    expect(hook).toContain("queueRef.current?.cancelQueued(bookId)");
    expect(hook).toContain("activeControllersRef.current.get(bookId)?.pause()");
    expect(hook).toContain("controller.cancel()");
    expect(hook).toContain("downloadProgressByBookId");
    expect(hook).toContain("queuedDownloadBookIds");
    expect(hook).toContain(
      "setDownloadProgressByBookId((prev) => ({ ...prev, [book.id]: progress }))",
    );
    expect(hook).toContain("activeControllersRef.current.get(book.id) !== activeController");
    expect(hook).toContain('updateBook(book.id, { syncStatus: "downloading" })');
    expect(hook).toContain("setQueuedDownloadBookIds((prev) => omitKey(prev, book.id))");
  });

  it("wires per-book progress, queued state, and controls into BookCard", () => {
    const screen = readSource("packages/app-expo/src/screens/LibraryScreen.tsx");
    const card = readSource("packages/app-expo/src/components/library/BookCard.tsx");

    expect(screen).toContain("downloadProgress={downloadProgressByBookId[item.book.id] ?? null}");
    expect(screen).toContain("isDownloadQueued={queuedDownloadBookIds[item.book.id] === true}");
    expect(screen).toContain(
      "activeDownloadBookIds[item.book.id] || queuedDownloadBookIds[item.book.id]",
    );
    expect(screen).not.toContain("downloadingBookId === item.book.id");

    expect(card).toContain("isDownloadQueued?: boolean");
    expect(card).toContain('book.syncStatus === "remote" && !isDownloadQueued');
    expect(card).toContain('book.syncStatus === "downloading" || isDownloadQueued');
    expect(card).toContain('t("home.downloadQueued", "等待下载")');
    expect(card).toContain("{!isDownloadQueued && onPauseDownload && (");
  });

  it("provides queued-download copy in the supported library locales", () => {
    const expected: Record<string, string> = {
      en: "Waiting to download",
      zh: "等待下载",
      "zh-TW": "等待下載",
    };
    for (const [locale, value] of Object.entries(expected)) {
      const messages = JSON.parse(
        readSource(`packages/core/src/i18n/locales/${locale}/library.json`),
      ) as { home: Record<string, string> };
      expect(messages.home.downloadQueued).toBe(value);
    }
  });
});
