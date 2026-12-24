import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("../../services/platform", () => ({
  getPlatformService: () => ({ fetch: fetchMock }),
}));

const { WebDavBackend } = await import("../webdav-backend");

function createBackend(url = "https://example.com/books"): InstanceType<typeof WebDavBackend> {
  return new WebDavBackend(
    {
      type: "webdav",
      url,
      username: "user",
      autoSync: false,
      syncIntervalMins: 30,
      wifiOnly: false,
      notifyOnComplete: false,
    },
    "password",
  );
}

describe("WebDAV PUT 405 heal", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates the parent collection and retries when PUT returns 405", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let parentCreated = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (method === "MKCOL") {
        if (url.endsWith("/readany/sync/profile/")) parentCreated = true;
        return new Response(null, { status: 201, statusText: "Created" });
      }
      if (method === "PUT") {
        if (!parentCreated) {
          return new Response("Method Not Allowed", {
            status: 405,
            statusText: "Method Not Allowed",
          });
        }
        return new Response(null, { status: 201, statusText: "Created" });
      }
      return new Response(null, { status: 404, statusText: "Not Found" });
    });

    const backend = createBackend();
    await backend.putJSON("/readany/sync/profile/tags.json", { rows: [] });

    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(2);
    expect(
      calls.some((call) => call.method === "MKCOL" && call.url.endsWith("/readany/sync/profile/")),
    ).toBe(true);
  });

  it("fails testConnection when root redirects but the sync root returns 405", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const pathname = new URL(url).pathname;
      if (pathname.startsWith("/readany/")) {
        return new Response(null, { status: 405, statusText: "Method Not Allowed" });
      }
      return new Response(null, { status: 207, statusText: "Multi-Status" });
    });

    const backend = createBackend("https://example.com");
    await expect(backend.testConnection()).rejects.toMatchObject({ status: 405 });
  });

  it("exposes ensureDirectory for the per-book sync directory skeleton", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (method === "PROPFIND") return new Response(null, { status: 404 });
      if (method === "MKCOL") return new Response(null, { status: 201 });
      return new Response(null, { status: 200 });
    });

    const backend = createBackend();
    await backend.ensureDirectory("/readany/sync/profile");

    expect(
      calls.some((call) => call.method === "MKCOL" && call.url.endsWith("/readany/sync/profile/")),
    ).toBe(true);
  });
});
