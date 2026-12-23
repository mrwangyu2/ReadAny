import type { Book } from "@readany/core/types";
import { describe, expect, it } from "vitest";
import {
  type ReaderResumeState,
  normalizeReaderResumeState,
  resolveReaderResumeTarget,
} from "./reader-resume-target";

function makeBook(overrides: Partial<Book> = {}): Book {
  return {
    id: "book-1",
    format: "epub",
    filePath: "books/book-1.epub",
    meta: { title: "Book", author: "Author" },
    tags: [],
    progress: 0.25,
    currentCfi: "epubcfi(/6/4!/2/2)",
    isVectorized: false,
    vectorizeProgress: 0,
    syncStatus: "local",
    addedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("reader-resume-target", () => {
  it("normalizes valid resume state and rejects malformed records", () => {
    expect(
      normalizeReaderResumeState({
        bookId: "book-1",
        cfi: "epubcfi(/6/4)",
        progress: 0.4,
        updatedAt: 123,
      }),
    ).toEqual({
      bookId: "book-1",
      cfi: "epubcfi(/6/4)",
      progress: 0.4,
      updatedAt: 123,
    });
    expect(normalizeReaderResumeState(null)).toBeNull();
    expect(normalizeReaderResumeState({ bookId: "" })).toBeNull();
    expect(normalizeReaderResumeState({ bookId: "book-1", progress: -1 })).toEqual({
      bookId: "book-1",
      updatedAt: expect.any(Number),
    });
  });

  it("restores the saved cfi, falling back to the book's current cfi", () => {
    const resume: ReaderResumeState = {
      bookId: "book-1",
      cfi: "epubcfi(saved)",
      updatedAt: 1,
    };
    expect(resolveReaderResumeTarget(resume, [makeBook()])).toEqual({
      bookId: "book-1",
      cfi: "epubcfi(saved)",
    });
    expect(resolveReaderResumeTarget({ bookId: "book-1", updatedAt: 1 }, [makeBook()])).toEqual({
      bookId: "book-1",
      cfi: "epubcfi(/6/4!/2/2)",
    });
  });

  it("skips deleted, missing, remote, and downloading books", () => {
    const resume: ReaderResumeState = { bookId: "book-1", updatedAt: 1 };
    expect(resolveReaderResumeTarget(resume, [])).toBeNull();
    expect(resolveReaderResumeTarget(resume, [makeBook({ deletedAt: 1 })])).toBeNull();
    expect(resolveReaderResumeTarget(resume, [makeBook({ syncStatus: "remote" })])).toBeNull();
    expect(resolveReaderResumeTarget(resume, [makeBook({ syncStatus: "downloading" })])).toBeNull();
    expect(resolveReaderResumeTarget(null, [makeBook()])).toBeNull();
  });
});
