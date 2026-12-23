import { afterEach, describe, expect, it, vi } from "vitest";

import { type FetchOptions, type IPlatformService, setPlatformService } from "../services/platform";
import { WebDavClient, sanitizeWebDavRemoteRoot } from "./webdav-client";

function installFetchStub(
  handler: (url: string, options?: FetchOptions) => Response | Promise<Response>,
): void {
  setPlatformService({
    platformType: "web",
    isMobile: false,
    isDesktop: false,
    fetch: handler,
  } as unknown as IPlatformService);
}

describe("WebDavClient PROPFIND parsing", () => {
  afterEach(() => {
    setPlatformService(null as unknown as IPlatformService);
  });

  it("keeps only direct children under the requested WebDAV path", async () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <d:multistatus xmlns:d="DAV:">
        <d:response>
          <d:href>/dav/readany/sync/</d:href>
          <d:propstat><d:prop><d:resourcetype><d:collection /></d:resourcetype></d:prop></d:propstat>
        </d:response>
        <d:response>
          <d:href>/dav/readany/sync/device-a.json</d:href>
          <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>12</d:getcontentlength></d:prop></d:propstat>
        </d:response>
        <d:response>
          <d:href>/dav/readany/sync/archive/</d:href>
          <d:propstat><d:prop><d:resourcetype><d:collection /></d:resourcetype></d:prop></d:propstat>
        </d:response>
        <d:response>
          <d:href>/dav/readany/sync/archive/device-old.json</d:href>
          <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>99</d:getcontentlength></d:prop></d:propstat>
        </d:response>
        <d:response>
          <d:href>/dav/other/sync/device-foreign.json</d:href>
          <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>99</d:getcontentlength></d:prop></d:propstat>
        </d:response>
      </d:multistatus>`;

    installFetchStub(() => new Response(xml, { status: 207 }));

    const client = new WebDavClient("https://dav.example.com/dav/readany", "alice", "secret");
    const resources = await client.propfind("/sync");

    expect(resources).toEqual([
      {
        href: "/dav/readany/sync/device-a.json",
        name: "device-a.json",
        isCollection: false,
        contentLength: 12,
        lastModified: undefined,
        etag: undefined,
      },
      {
        href: "/dav/readany/sync/archive",
        name: "archive",
        isCollection: true,
        contentLength: undefined,
        lastModified: undefined,
        etag: undefined,
      },
    ]);
  });

  it("skips MKCOL when ensureDirectory sees the directory already exists", async () => {
    const calls: { method: string; url: string }[] = [];
    installFetchStub((url, options) => {
      calls.push({ method: String(options?.method ?? "GET"), url });
      return new Response("", { status: 207 });
    });

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await client.ensureDirectory("/readany");

    expect(calls.map((call) => call.method)).toEqual(["PROPFIND"]);
    expect(calls.map((call) => call.url)).toEqual(["https://dav.example.com/dav/readany/"]);
  });

  it("treats MKCOL network failure as success when the directory exists afterward", async () => {
    const calls: { method: string; url: string }[] = [];
    installFetchStub((url, options) => {
      const method = String(options?.method ?? "GET");
      calls.push({ method, url });
      if (method === "MKCOL") {
        throw new Error("XHR request failed with status 0");
      }
      return new Response("", { status: calls.length === 1 ? 404 : 207 });
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
      await client.ensureDirectory("/readany");
    } finally {
      warnSpy.mockRestore();
    }

    expect(calls.map((call) => call.method)).toEqual(["PROPFIND", "MKCOL", "PROPFIND"]);
    expect(calls.map((call) => call.url)).toEqual([
      "https://dav.example.com/dav/readany/",
      "https://dav.example.com/dav/readany/",
      "https://dav.example.com/dav/readany/",
    ]);
  });

  it("treats MKCOL auth failure as success when the parent listing shows the directory", async () => {
    const calls: { method: string; url: string }[] = [];
    installFetchStub((url, options) => {
      const method = String(options?.method ?? "GET");
      calls.push({ method, url });

      if (method === "PROPFIND" && url.endsWith("/readany/")) {
        return new Response("", { status: 404 });
      }
      if (method === "MKCOL") {
        return new Response("", { status: 401 });
      }
      return new Response(
        `<?xml version="1.0" encoding="utf-8"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection /></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/dav/readany/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection /></d:resourcetype></d:prop></d:propstat>
          </d:response>
        </d:multistatus>`,
        { status: 207 },
      );
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
      await client.ensureDirectory("/readany");
    } finally {
      warnSpy.mockRestore();
    }

    expect(calls.map((call) => call.method)).toEqual(["PROPFIND", "MKCOL", "PROPFIND", "PROPFIND"]);
    expect(calls.map((call) => call.url)).toEqual([
      "https://dav.example.com/dav/readany/",
      "https://dav.example.com/dav/readany/",
      "https://dav.example.com/dav/readany/",
      "https://dav.example.com/dav/",
    ]);
  });

  it("uses a collection path when safely reading a directory", async () => {
    const calls: { method: string; url: string }[] = [];
    installFetchStub((url, options) => {
      calls.push({ method: String(options?.method ?? "GET"), url });
      return new Response('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" />', {
        status: 207,
      });
    });

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await client.safeReadDir("/readany/sync");

    expect(calls.map((call) => call.method)).toEqual(["PROPFIND"]);
    expect(calls.map((call) => call.url)).toEqual(["https://dav.example.com/dav/readany/sync/"]);
  });

  it("preserves remote root path casing while normalizing slashes", () => {
    expect(sanitizeWebDavRemoteRoot(" /Apps//ReadAny-Sync/ ")).toBe("Apps/ReadAny-Sync");
  });

  it("percent-encodes non-ASCII WebDAV request paths without adding path headers", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    installFetchStub((url, options) => {
      calls.push({
        url,
        headers: (options?.headers ?? {}) as Record<string, string>,
      });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    });

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    const path =
      "/ReadAnySync/data/books/这里是，终末停滞委员会。 [第一卷]/姉の彼女にキスをした.epub";
    await client.get(path);

    const expectedPath = path
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    expect(calls[0]?.url).toBe(`https://dav.example.com/dav${expectedPath}`);
    expect(Object.keys(calls[0]?.headers ?? {})).toEqual(["Authorization"]);
    expect(
      Object.values(calls[0]?.headers ?? {}).every((value) =>
        Array.from(value).every((char) => char.charCodeAt(0) <= 0x7f),
      ),
    ).toBe(true);
  });
});

describe("WebDavClient PUT/mkcol self-healing", () => {
  afterEach(() => {
    setPlatformService(null as unknown as IPlatformService);
  });

  it("heals a PUT 404 by force-creating the parent collection chain and retrying once", async () => {
    const calls: { method: string; url: string }[] = [];
    installFetchStub((url, options) => {
      const method = String(options?.method ?? "GET");
      calls.push({ method, url });
      if (method === "PUT") {
        const putCount = calls.filter((call) => call.method === "PUT").length;
        return new Response("", { status: putCount === 1 ? 404 : 200 });
      }
      if (method === "MKCOL") {
        return new Response("", { status: 201 });
      }
      return new Response("", { status: 404 });
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
      await client.putJSON("/readany/sync/device-abc.json", { ok: true });
    } finally {
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }

    expect(calls.map((call) => call.method)).toEqual(["PUT", "MKCOL", "MKCOL", "PUT"]);
    expect(calls[1]?.url).toBe("https://dav.example.com/dav/readany/");
    expect(calls[2]?.url).toBe("https://dav.example.com/dav/readany/sync/");
    expect(calls[0]?.url).toBe("https://dav.example.com/dav/readany/sync/device-abc.json");
    expect(calls[3]?.url).toBe(calls[0]?.url);
  });

  it("heals an MKCOL 409 by force-creating the whole collection chain", async () => {
    const calls: { method: string; url: string }[] = [];
    installFetchStub((url, options) => {
      const method = String(options?.method ?? "GET");
      calls.push({ method, url });
      if (method === "PROPFIND") {
        return new Response("", { status: 207 });
      }
      if (method === "MKCOL") {
        const isBooksCall = url.endsWith("/readany/data/books/");
        const booksAttempts = calls.filter(
          (call) => call.method === "MKCOL" && call.url.endsWith("/readany/data/books/"),
        ).length;
        return new Response("", { status: isBooksCall && booksAttempts === 1 ? 409 : 201 });
      }
      return new Response("", { status: 404 });
    });

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await client.mkcol("/readany/data/books");

    expect(calls.map((call) => call.method)).toEqual(["MKCOL", "MKCOL", "MKCOL", "MKCOL"]);
    expect(calls.map((call) => call.url)).toEqual([
      "https://dav.example.com/dav/readany/data/books/",
      "https://dav.example.com/dav/readany/",
      "https://dav.example.com/dav/readany/data/",
      "https://dav.example.com/dav/readany/data/books/",
    ]);
  });

  it("retries MKCOL without the trailing slash on servers that 409 collection URIs", async () => {
    const calls: { method: string; url: string }[] = [];
    installFetchStub((url, options) => {
      const method = String(options?.method ?? "GET");
      calls.push({ method, url });
      if (method === "MKCOL") {
        return new Response("", { status: url.endsWith("/") ? 409 : 201 });
      }
      return new Response("", { status: 404 });
    });

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await client.mkcol("/readany/sync");

    expect(calls.map((call) => call.method)).toEqual(["MKCOL", "MKCOL", "MKCOL", "MKCOL", "MKCOL"]);
    expect(calls.map((call) => call.url)).toEqual([
      "https://dav.example.com/dav/readany/sync/",
      "https://dav.example.com/dav/readany/",
      "https://dav.example.com/dav/readany",
      "https://dav.example.com/dav/readany/sync/",
      "https://dav.example.com/dav/readany/sync",
    ]);
  });

  it("getJSON returns null for 404 by status and rethrows other failures", async () => {
    installFetchStub(() => new Response("", { status: 404 }));
    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await expect(client.getJSON("/readany/sync/missing.json")).resolves.toBeNull();

    installFetchStub(() => new Response("", { status: 401 }));
    await expect(client.getJSON("/readany/sync/missing.json")).rejects.toThrow();
  });

  it("skips re-probing collections confirmed earlier in the same client", async () => {
    const calls: { method: string; url: string }[] = [];
    installFetchStub((url, options) => {
      calls.push({ method: String(options?.method ?? "GET"), url });
      return new Response("", { status: 207 });
    });

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await client.ensureDirectory("/readany");
    await client.ensureDirectory("/readany");

    expect(calls).toHaveLength(1);
  });
});

describe("WebDavClient resumable download helpers", () => {
  afterEach(() => {
    setPlatformService(null as unknown as IPlatformService);
  });

  it("statFile parses a Depth 0 PROPFIND response", async () => {
    const calls: Array<{ method?: string; url: string }> = [];
    installFetchStub((url, options) => {
      calls.push({ method: String(options?.method ?? "GET"), url });
      const xml = `<?xml version="1.0" encoding="utf-8"?>
        <D:multistatus xmlns:D="DAV:">
          <D:response>
            <D:href>/dav/readany/data/books/Test/mock.epub</D:href>
            <D:propstat>
              <D:prop>
                <D:resourcetype/>
                <D:getcontentlength>1234</D:getcontentlength>
                <D:getlastmodified>Wed, 21 Oct 2015 07:28:00 GMT</D:getlastmodified>
                <D:getetag>"etag-1"</D:getetag>
              </D:prop>
              <D:status>HTTP/1.1 200 OK</D:status>
            </D:propstat>
          </D:response>
        </D:multistatus>`;
      return new Response(xml, { status: 207 });
    });

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    const meta = await client.statFile("/readany/data/books/Test/mock.epub");

    expect(calls[0].method).toBe("PROPFIND");
    expect(meta).toEqual({
      size: 1234,
      etag: "etag-1",
      lastModified: Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"),
    });
  });

  it("statFile returns null on 404", async () => {
    installFetchStub(() => new Response(null, { status: 404 }));
    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await expect(client.statFile("/readany/missing.epub")).resolves.toBeNull();
  });

  it("probeRangeSupport uses HEAD with Range and caches the result", async () => {
    const calls: Array<{ method?: string; url: string; headers?: Record<string, string> }> = [];
    installFetchStub((url, options) => {
      calls.push({
        method: String(options?.method ?? "GET"),
        url,
        headers: options?.headers as Record<string, string>,
      });
      return new Response(null, { status: 206, headers: { "Accept-Ranges": "bytes" } });
    });

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await expect(client.probeRangeSupport("/a.epub")).resolves.toBe(true);
    await expect(client.probeRangeSupport("/b.epub")).resolves.toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("HEAD");
    expect(calls[0].headers?.Range).toBe("bytes=0-0");
    expect(calls[0].headers?.Authorization).toMatch(/^Basic /);
  });

  it("probeRangeSupport returns false for a 200 without Accept-Ranges and does not cache auth failures", async () => {
    let call = 0;
    installFetchStub(() => {
      call += 1;
      if (call === 1) return new Response(null, { status: 401 });
      return new Response(null, { status: 200 });
    });
    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await expect(client.probeRangeSupport("/a.epub")).resolves.toBe(false);
    await expect(client.probeRangeSupport("/a.epub")).resolves.toBe(false);
    await expect(client.probeRangeSupport("/a.epub")).resolves.toBe(false);
    expect(call).toBe(2);
  });

  it("downloadResumable delegates to platform.downloadResumable with auth and progress", async () => {
    const downloadResumable = vi.fn(async () => ({
      status: 206,
      totalBytes: 100,
      bytesWritten: 40,
    }));
    setPlatformService({
      platformType: "android",
      isMobile: true,
      isDesktop: false,
      fetch: vi.fn(),
      downloadResumable,
    } as unknown as IPlatformService);

    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret", true);
    const onProgress = vi.fn();
    const result = await client.downloadResumable("/path with space/book.epub", "/appdata/part", {
      resumeFrom: 60,
      onProgress,
    });

    expect(result).toEqual({ status: 206, totalBytes: 100, bytesWritten: 40 });
    expect(downloadResumable).toHaveBeenCalledWith(
      "https://dav.example.com/dav/path%20with%20space/book.epub",
      "/appdata/part",
      expect.objectContaining({
        resumeFrom: 60,
        allowInsecure: true,
        onProgress,
        headers: expect.objectContaining({ Authorization: expect.stringMatching(/^Basic /) }),
      }),
    );
  });

  it("downloadResumable throws an unsupported error when the platform lacks the capability", async () => {
    setPlatformService({
      platformType: "web",
      isMobile: false,
      isDesktop: false,
      fetch: vi.fn(),
    } as unknown as IPlatformService);
    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret");
    await expect(client.downloadResumable("/a.epub", "/tmp/a")).rejects.toThrow(
      /Platform does not support direct file download/,
    );
  });

  it("uploadFileRange delegates to platform.uploadFileRange with auth and normalized range", async () => {
    const uploadFileRange = vi.fn(async () => ({ status: 201 }));
    setPlatformService({
      platformType: "android",
      isMobile: true,
      isDesktop: false,
      fetch: vi.fn(),
      uploadFileRange,
    } as unknown as IPlatformService);
    const client = new WebDavClient("https://dav.example.com/dav", "alice", "secret", true);

    const result = await client.uploadFileRange("/path with space/book.epub", "/appdata/book", {
      offset: 2048,
      length: 1024,
      totalBytes: 4096,
    });

    expect(result).toEqual({ status: 201 });
    expect(uploadFileRange).toHaveBeenCalledWith(
      "https://dav.example.com/dav/path%20with%20space/book.epub",
      "/appdata/book",
      expect.objectContaining({
        offset: 2048,
        length: 1024,
        totalBytes: 4096,
        allowInsecure: true,
        headers: expect.objectContaining({ Authorization: expect.stringMatching(/^Basic /) }),
      }),
    );
  });
});

describe("sanitizeWebDavRemoteRoot", () => {
  it("preserves case because WebDAV paths can be case-sensitive", () => {
    expect(sanitizeWebDavRemoteRoot("ReadAny/DeviceSync")).toBe("ReadAny/DeviceSync");
  });

  it("trims unsafe path noise without lowercasing user folders", () => {
    expect(sanitizeWebDavRemoteRoot(" /\u0000ReadAny//Sync/ ")).toBe("ReadAny/Sync");
  });
});
