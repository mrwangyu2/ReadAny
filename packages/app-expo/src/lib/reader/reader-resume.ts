import { debouncedSave, flushAllWrites, loadFromFS } from "@/stores/persist";
import {
  type ReaderResumeState,
  type ReaderResumeTarget,
  normalizeReaderResumeState,
} from "./reader-resume-target";

export const READER_RESUME_STORAGE_KEY = "reader-resume";

let cachedResume: ReaderResumeState | null = null;
let initialTarget: ReaderResumeTarget | null = null;

export async function loadReaderResumeState(): Promise<ReaderResumeState | null> {
  const raw = await loadFromFS<unknown>(READER_RESUME_STORAGE_KEY);
  cachedResume = normalizeReaderResumeState(raw);
  return cachedResume;
}

export function getCachedReaderResumeState(): ReaderResumeState | null {
  return cachedResume;
}

/** Computed once during bootstrap after loading the library; used for the initial route. */
export function setInitialReaderResumeTarget(target: ReaderResumeTarget | null): void {
  initialTarget = target;
}

export function getInitialReaderResumeTarget(): ReaderResumeTarget | null {
  return initialTarget;
}

export function saveReaderResumeState(
  state: { bookId: string; cfi?: string; progress?: number; updatedAt?: number },
  options?: { immediate?: boolean },
): ReaderResumeState | null {
  const next = normalizeReaderResumeState(state);
  if (!next) return cachedResume;
  cachedResume = next;
  debouncedSave(READER_RESUME_STORAGE_KEY, next);
  if (options?.immediate) void flushAllWrites();
  return next;
}

export function clearReaderResumeState(options?: { immediate?: boolean }): void {
  cachedResume = null;
  debouncedSave(READER_RESUME_STORAGE_KEY, null);
  if (options?.immediate !== false) void flushAllWrites();
}

export {
  normalizeReaderResumeState,
  resolveReaderResumeTarget,
  type ReaderResumeState,
  type ReaderResumeTarget,
} from "./reader-resume-target";
