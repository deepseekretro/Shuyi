import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

/**
 * Helpers shared by book export and workspace backup:
 * safe relative path handling, symlink-free directory walking, temp archive
 * directories and streaming a finished archive as an HTTP attachment.
 */

export interface ArchivedFileInfo {
  /** POSIX-style path relative to the walked root. */
  relative: string;
  absolute: string;
  size: number;
  mtime: Date;
}

export interface PreparedArchive {
  filePath: string;
  fileName: string;
  size: number;
  cleanup: () => Promise<void>;
}

/** Temp / partial files that must never be archived or exported. */
export function isTransientFileName(name: string): boolean {
  const lower = String(name || "").toLowerCase();
  return (
    lower.endsWith(".tmp") ||
    lower.endsWith(".part") ||
    lower === ".ds_store" ||
    lower.endsWith(".swp")
  );
}

/**
 * Normalize a relative path and reject anything that could escape a root
 * directory (absolute paths, drive letters, `.` / `..` segments, NUL bytes).
 */
export function normalizeRelativePath(input: string): string | null {
  const raw = String(input ?? "");
  if (!raw || raw.includes("\0") || raw.includes("\\")) return null;
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) return null;
  const segments = raw.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

/**
 * Resolve a relative path inside `rootDir`, returning it only when it points
 * to an existing regular, non-symlinked file whose real path stays in root.
 */
export async function resolveRegularFileWithin(
  rootDir: string,
  relativePath: string,
): Promise<{ absolute: string; relative: string; stat: { size: number; mtime: Date } } | null> {
  const relative = normalizeRelativePath(relativePath);
  if (!relative) return null;
  const root = path.resolve(rootDir);
  const absolute = path.resolve(root, ...relative.split("/"));
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) return null;
  try {
    const lst = await fs.lstat(absolute);
    if (!lst.isFile() || lst.isSymbolicLink()) return null;
    const [realRoot, realFile] = await Promise.all([fs.realpath(root), fs.realpath(absolute)]);
    if (!realFile.startsWith(`${realRoot}${path.sep}`)) return null;
    return {
      absolute,
      relative,
      stat: { size: lst.size, mtime: lst.mtime },
    };
  } catch {
    return null;
  }
}

export async function readTextFileWithin(rootDir: string, relativePath: string): Promise<string | null> {
  const resolved = await resolveRegularFileWithin(rootDir, relativePath);
  if (!resolved) return null;
  try {
    return await fs.readFile(resolved.absolute, "utf8");
  } catch {
    return null;
  }
}

export interface WalkOptions {
  skipTransient?: boolean;
}

/**
 * Recursively list regular files under `rootDir` without following symlinks.
 * Missing/unreadable directories and entries that vanish mid-walk are skipped.
 */
export async function walkRegularFiles(
  rootDir: string,
  options: WalkOptions = {},
): Promise<ArchivedFileInfo[]> {
  const root = path.resolve(rootDir);
  const files: ArchivedFileInfo[] = [];
  const skipTransient = options.skipTransient !== false;

  const visit = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(absolute, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      if (skipTransient && isTransientFileName(entry.name)) continue;
      try {
        const lst = await fs.lstat(absolute);
        if (!lst.isFile() || lst.isSymbolicLink()) continue;
        if (!absolute.startsWith(`${root}${path.sep}`)) continue;
        files.push({
          relative,
          absolute,
          size: lst.size,
          mtime: lst.mtime,
        });
      } catch {
        // Vanished or unreadable: skip while writes are happening.
      }
    }
  };

  await visit(root, "");
  files.sort((a, b) => a.relative.localeCompare(b.relative));
  return files;
}

/** List direct regular files (non-recursive) of a single directory. */
export async function listRegularFilesInDir(
  dir: string,
  options: WalkOptions = {},
): Promise<ArchivedFileInfo[]> {
  const skipTransient = options.skipTransient !== false;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files: ArchivedFileInfo[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (skipTransient && isTransientFileName(entry.name)) continue;
    const absolute = path.join(dir, entry.name);
    try {
      const lst = await fs.lstat(absolute);
      if (!lst.isFile() || lst.isSymbolicLink()) continue;
      files.push({ relative: entry.name, absolute, size: lst.size, mtime: lst.mtime });
    } catch {
      // Skip files that disappeared while reading the directory.
    }
  }
  return files;
}

/** Create a temp directory for one archive and return a cleanup callback. */
export async function createTempArchiveDir(
  prefix: string,
  fileName = "archive.zip",
): Promise<{ dir: string; filePath: string; cleanup: () => Promise<void> }> {
  const safePrefix = String(prefix || "shuyi-archive").replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `${safePrefix}-`));
  const filePath = path.join(dir, fileName);
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  return { dir, filePath, cleanup };
}

/** Build a UTF-8-safe attachment Content-Disposition header. */
export function attachmentDisposition(filename: string, asciiFallback: string): string {
  const fallback = String(asciiFallback || "download")
    .replace(/[\r\n]/g, "")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
  const utf8 = encodeURIComponent(String(filename || asciiFallback).toWellFormed().replace(/[\r\n]/g, " ")).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${utf8}`;
}

/** Strip path-unsafe characters from a title for use in a download filename. */
export function safeDownloadName(input: string, fallback = "book"): string {
  const cleaned = String(input || "")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "")
    .slice(0, 120)
    .trim();
  return cleaned || fallback;
}

/**
 * Stream an archive file from disk without buffering it in memory, running
 * `cleanup` once the response stream closes or is cancelled.
 */
export async function streamFileResponse(
  filePath: string,
  cleanup: () => Promise<void>,
  headers: Record<string, string>,
): Promise<Response> {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
  } catch (error) {
    await cleanup();
    throw error;
  }
  let stat;
  try {
    stat = await handle.stat();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await cleanup();
    throw error;
  }

  const nodeStream = handle.createReadStream({
    autoClose: true,
    highWaterMark: 256 * 1024,
  });
  let cleaned = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (cleaned) return;
    cleaned = true;
    void cleanup();
  };
  nodeStream.on("close", finish);
  nodeStream.on("error", finish);
  // Safety net if the runtime drops the response without consuming it.
  timer = setTimeout(finish, 10 * 60 * 1000);
  timer.unref?.();

  try {
    const body = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
    return new Response(body, {
      status: 200,
      headers: {
        ...headers,
        "Content-Length": String(stat.size),
      },
    });
  } catch (error) {
    nodeStream.destroy();
    finish();
    throw error;
  }
}
