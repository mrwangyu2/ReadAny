import { describe, expect, it } from "vitest";
import { SerialDownloadQueue } from "./download-queue";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SerialDownloadQueue", () => {
  it("runs jobs one at a time and starts the next after the first finishes", async () => {
    const started: string[] = [];
    const finished: string[] = [];
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    const queue = new SerialDownloadQueue<string>({
      run: (payload) => {
        started.push(payload);
        return payload === "a" ? first.promise : second.promise;
      },
      onFinish: (id, result) => finished.push(`${id}:${result}`),
    });

    const a = queue.enqueue("a", "a");
    const b = queue.enqueue("b", "b");
    expect(started).toEqual(["a"]);

    first.resolve(true);
    await expect(a).resolves.toBe(true);
    await Promise.resolve();
    expect(started).toEqual(["a", "b"]);
    expect(finished).toEqual(["a:true"]);

    second.resolve(true);
    await expect(b).resolves.toBe(true);
    expect(finished).toEqual(["a:true", "b:true"]);
  });

  it("notifies queued/start/cancel state transitions", async () => {
    const events: string[] = [];
    const gate = deferred<boolean>();
    let runs = 0;
    const queue = new SerialDownloadQueue<string>({
      run: async () => {
        runs += 1;
        return gate.promise;
      },
      onQueued: (id) => events.push(`queued:${id}`),
      onStart: (id) => events.push(`start:${id}`),
      onFinish: (id, result) => events.push(`finish:${id}:${result}`),
      onCancelQueued: (id) => events.push(`cancel:${id}`),
    });

    const a = queue.enqueue("a", "a");
    const b = queue.enqueue("b", "b");
    const c = queue.enqueue("c", "c");
    expect(events).toEqual(["start:a", "queued:b", "queued:c"]);
    expect(queue.cancelQueued("b")).toBe(true);
    await expect(b).resolves.toBe(false);
    expect(events).toEqual(["start:a", "queued:b", "queued:c", "cancel:b"]);
    expect(queue.cancelQueued("b")).toBe(false);

    gate.resolve(true);
    await expect(a).resolves.toBe(true);
    await expect(c).resolves.toBe(true);
    expect(runs).toBe(2);
    expect(events).toContain("finish:a:true");
    expect(events).toContain("start:c");
    expect(events).toContain("finish:c:true");
  });

  it("ignores duplicate enqueues for active or waiting ids", async () => {
    const gate = deferred<boolean>();
    let runs = 0;
    const queue = new SerialDownloadQueue<string>({
      run: async () => {
        runs += 1;
        return gate.promise;
      },
    });

    const first = queue.enqueue("a", "a");
    const duplicateActive = queue.enqueue("a", "a");
    const waiting = queue.enqueue("b", "b");
    const duplicateWaiting = queue.enqueue("b", "b");
    await expect(duplicateActive).resolves.toBe(false);
    await expect(duplicateWaiting).resolves.toBe(false);

    gate.resolve(true);
    await expect(first).resolves.toBe(true);
    await expect(waiting).resolves.toBe(true);
    expect(runs).toBe(2);
  });

  it("continues with the next job when a job throws", async () => {
    const started: string[] = [];
    const errors: string[] = [];
    const queue = new SerialDownloadQueue<string>({
      run: async (payload) => {
        started.push(payload);
        if (payload === "bad") throw new Error("boom");
        return true;
      },
      onError: (id, error) => errors.push(`${id}:${(error as Error).message}`),
    });

    const bad = queue.enqueue("bad", "bad");
    const good = queue.enqueue("good", "good");
    await expect(bad).resolves.toBe(false);
    await expect(good).resolves.toBe(true);
    expect(started).toEqual(["bad", "good"]);
    expect(errors).toEqual(["bad:boom"]);
  });
});
