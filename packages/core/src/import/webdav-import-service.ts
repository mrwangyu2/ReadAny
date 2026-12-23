import type { DownloadInterruptSignal } from "../services/platform";
import type { DownloadProgressStats } from "../sync/download-progress";
import {
  type ResumableDownloadBackend,
  downloadRemoteFileResumable,
} from "../sync/resumable-download";
import { WebDavClient, sanitizeWebDavUrl } from "../sync/webdav-client";
import { stripImportTempFilePrefix } from "../utils/import-name";
import {
  type WebDavImportEntry,
  type WebDavImportListing,
  type WebDavImportSource,
  getWebDavImportExtension,
  isImportableWebDavBookName,
  normalizeWebDavImportPath,
  normalizeWebDavImportRoot,
} from "./webdav-import-types";

function splitPathSegments(path: string): string[] {
  return path.split("/").filter(Boolean);
}

function webDavOriginFromUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return sanitizeWebDavUrl(url);
  }
}

function safeDecodeWebDavPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function endsWithSegments(pathSegments: string[], suffixSegments: string[]): boolean {
  if (suffixSegments.length === 0) return true;
  if (pathSegments.length < suffixSegments.length) return false;

  const offset = pathSegments.length - suffixSegments.length;
  for (let index = 0; index < suffixSegments.length; index += 1) {
    if (pathSegments[offset + index] !== suffixSegments[index]) return false;
  }
  return true;
}

export function getWebDavImportRootPrefix(source: WebDavImportSource): string {
  const sanitizedUrl = sanitizeWebDavUrl(source.url);
  const remoteRoot = normalizeWebDavImportRoot(source.remoteRoot);
  const basePathname = new URL(sanitizedUrl).pathname.replace(/\/+$/, "");
  const baseSegments = splitPathSegments(basePathname);
  const remoteSegments = splitPathSegments(remoteRoot ?? "");

  if (remoteSegments.length === 0) {
    return baseSegments.length > 0 ? `/${baseSegments.join("/")}` : "/";
  }

  if (endsWithSegments(baseSegments, remoteSegments)) {
    return baseSegments.length > 0 ? `/${baseSegments.join("/")}` : "/";
  }

  const merged = [...baseSegments, ...remoteSegments];
  return merged.length > 0 ? `/${merged.join("/")}` : "/";
}

export function resolveWebDavImportServerPath(
  source: WebDavImportSource,
  relativePath: string,
): string {
  const rootPrefix = getWebDavImportRootPrefix(source);
  const normalizedRelativePath = normalizeWebDavImportPath(relativePath);
  if (rootPrefix === "/") return normalizedRelativePath;
  if (normalizedRelativePath === "/") return rootPrefix;
  return `${rootPrefix}${normalizedRelativePath}`.replace(/\/{2,}/g, "/");
}

export function toWebDavImportRelativePath(source: WebDavImportSource, href: string): string {
  const rootPrefix = getWebDavImportRootPrefix(source).replace(/\/+$/, "") || "/";
  const sanitizedUrl = sanitizeWebDavUrl(source.url);

  let pathname = href;
  try {
    pathname = new URL(href, sanitizedUrl).pathname;
  } catch {
    pathname = href;
  }

  pathname = safeDecodeWebDavPath(pathname);

  const normalizedPathname = pathname.replace(/\/+$/, "") || "/";
  if (rootPrefix === "/") {
    return normalizeWebDavImportPath(normalizedPathname);
  }
  if (normalizedPathname === rootPrefix) return "/";
  if (normalizedPathname.startsWith(`${rootPrefix}/`)) {
    return normalizeWebDavImportPath(normalizedPathname.slice(rootPrefix.length));
  }
  return normalizeWebDavImportPath(normalizedPathname);
}

function toImportEntry(
  source: WebDavImportSource,
  resource: {
    name: string;
    path: string;
    size: number;
    lastModified: number;
    isDirectory: boolean;
  },
): WebDavImportEntry {
  const displayName = resource.isDirectory
    ? resource.name
    : stripImportTempFilePrefix(resource.name);
  return {
    name: displayName,
    relativePath: toWebDavImportRelativePath(source, resource.path),
    isDirectory: resource.isDirectory,
    size: resource.size,
    lastModified: resource.lastModified,
    extension: resource.isDirectory ? undefined : getWebDavImportExtension(resource.name),
    importable: resource.isDirectory ? false : isImportableWebDavBookName(resource.name),
  };
}

function sortEntries(entries: WebDavImportEntry[]): WebDavImportEntry[] {
  return [...entries].sort((left, right) => {
    if (left.isDirectory !== right.isDirectory) {
      return left.isDirectory ? -1 : 1;
    }
    if (left.importable !== right.importable) {
      return left.importable ? -1 : 1;
    }
    return left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true });
  });
}

export class WebDavImportService {
  private readonly client: WebDavClient;
  private readonly source: WebDavImportSource;

  constructor(source: WebDavImportSource) {
    this.source = {
      ...source,
      url: sanitizeWebDavUrl(source.url),
      username: source.username.trim(),
      remoteRoot: normalizeWebDavImportRoot(source.remoteRoot),
    };
    // Construct from origin only: the path helpers already include the URL's
    // pathname, so a full-URL baseUrl would make buildUrl duplicate the path.
    this.client = new WebDavClient(
      webDavOriginFromUrl(this.source.url),
      this.source.username,
      this.source.password,
      this.source.allowInsecure,
    );
  }

  async testConnection(): Promise<boolean> {
    // Probe the resolved prefix, not the bare origin root (see WebDavClient.ping).
    const rootPath = resolveWebDavImportServerPath(this.source, "/");
    await this.client.ping(rootPath);
    await this.client.propfind(rootPath);
    return true;
  }

  async list(relativePath = "/"): Promise<WebDavImportListing> {
    const normalizedPath = normalizeWebDavImportPath(relativePath);
    const resources = await this.client.propfind(
      resolveWebDavImportServerPath(this.source, normalizedPath),
    );
    const entries = sortEntries(
      resources.map((resource) =>
        toImportEntry(this.source, {
          name: resource.name,
          path: resource.href,
          size: resource.contentLength ?? 0,
          lastModified: resource.lastModified ? new Date(resource.lastModified).getTime() : 0,
          isDirectory: resource.isCollection,
        }),
      ),
    );

    const parentPath =
      normalizedPath === "/"
        ? null
        : normalizeWebDavImportPath(normalizedPath.split("/").slice(0, -1).join("/") || "/");

    return {
      currentPath: normalizedPath,
      parentPath,
      entries,
      importableCount: entries.filter((entry) => entry.importable).length,
    };
  }

  async collectImportableFiles(relativePath = "/"): Promise<WebDavImportEntry[]> {
    const listing = await this.list(relativePath);
    const collected = listing.entries.filter((entry) => entry.importable);

    for (const directory of listing.entries.filter((entry) => entry.isDirectory)) {
      const nested = await this.collectImportableFiles(directory.relativePath);
      collected.push(...nested);
    }

    return collected;
  }

  async downloadFile(relativePath: string): Promise<Uint8Array> {
    return this.client.get(resolveWebDavImportServerPath(this.source, relativePath));
  }

  /**
   * Download an import candidate directly to a local file using the platform's
   * native streaming transfer (avoids buffering large books in JS memory).
   */
  async downloadFileToPath(
    relativePath: string,
    localFilePath: string,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<void> {
    return this.client.getFileToPath(
      resolveWebDavImportServerPath(this.source, relativePath),
      localFilePath,
      onProgress,
    );
  }

  /**
   * Resumable WebDAV import download. Uses the same .part + sidecar metadata
   * engine as remote book downloads so a large book import can resume after
   * network interruption, app backgrounding, or process restart.
   */
  async downloadFileResumable(
    relativePath: string,
    localFilePath: string,
    onProgress?: (stats: DownloadProgressStats) => void,
    options?: { signal?: DownloadInterruptSignal },
  ): Promise<void> {
    const serverPath = resolveWebDavImportServerPath(this.source, relativePath);
    const backend: ResumableDownloadBackend = {
      type: "webdav",
      downloadToPathResumable: (path, localPartPath, downloadOptions) =>
        this.client.downloadResumable(path, localPartPath, downloadOptions),
      statFile: (path) => this.client.statFile(path),
      probeRangeSupport: (path) => this.client.probeRangeSupport(path),
    };
    await downloadRemoteFileResumable(backend, serverPath, localFilePath, "webdav-import", {
      onProgress,
      signal: options?.signal,
    });
  }
}
