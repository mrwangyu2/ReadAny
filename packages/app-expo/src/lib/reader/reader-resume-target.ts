import type { Book } from "@readany/core/types";

export interface ReaderResumeState {
  bookId: string;
  cfi?: string;
  progress?: number;
  updatedAt: number;
}

export interface ReaderResumeTarget {
  bookId: string;
  cfi?: string;
}

export function normalizeReaderResumeState(raw: unknown): ReaderResumeState | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.bookId !== "string" || record.bookId.length === 0) return null;

  const cfi = typeof record.cfi === "string" && record.cfi.length > 0 ? record.cfi : undefined;
  const progress = Number(record.progress);
  const updatedAt = Number(record.updatedAt);
  return {
    bookId: record.bookId,
    ...(cfi ? { cfi } : {}),
    ...(Number.isFinite(progress) && progress >= 0 ? { progress } : {}),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : Date.now(),
  };
}

/**
 * Resolve the persisted "last reading session" into a Reader route target.
 * Remote/downloading/deleted/missing books fall back to the library instead
 * of opening a broken reader.
 */
export function resolveReaderResumeTarget(
  resume: ReaderResumeState | null | undefined,
  books: Book[],
): ReaderResumeTarget | null {
  if (!resume) return null;
  const book = books.find((candidate) => candidate.id === resume.bookId);
  if (!book || book.deletedAt) return null;
  if (book.syncStatus === "remote" || book.syncStatus === "downloading") return null;

  const cfi = resume.cfi || book.currentCfi || undefined;
  return {
    bookId: book.id,
    ...(cfi ? { cfi } : {}),
  };
}
