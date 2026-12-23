import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extractPdfPlainText } from "@/lib/pdf";
import { openZip } from "@/lib/unzip";

export const UPLOADS_DIR =
  process.env.LIBREGET_UPLOAD_DIR || path.resolve(process.cwd(), "uploads");

export const MAX_UPLOAD_BYTES = Number(process.env.LIBREGET_MAX_UPLOAD_BYTES) || 1024 * 1024 * 1024;

export function formatUploadLimit(bytes = MAX_UPLOAD_BYTES): string {
  if (bytes >= 1024 * 1024 * 1024 && bytes % (1024 * 1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024 * 1024)} GB`;
  }
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

export const DEFAULT_TEXT_MAX_CHARS = 60000;

export interface UploadRecord {
  id: string;
  name: string;
  storedName: string;
  size: number;
  mime: string;
  uploadedAt: string;
  extension: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "application/yaml; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".go": "text/x-go; charset=utf-8",
  ".rs": "text/x-rust; charset=utf-8",
  ".java": "text/x-java; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".ini": "text/plain; charset=utf-8",
  ".conf": "text/plain; charset=utf-8",
  ".toml": "application/toml; charset=utf-8",
  ".sql": "text/plain; charset=utf-8",
  ".srt": "text/plain; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".ass": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".epub": "application/epub+zip",
  ".mobi": "application/x-mobipocket-ebook",
  ".azw3": "application/vnd.amazon.ebook",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".zip": "application/zip",
};

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".xml",
  ".yaml",
  ".yml",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".sh",
  ".log",
  ".ini",
  ".conf",
  ".toml",
  ".sql",
  ".srt",
  ".vtt",
  ".ass",
  ".tex",
  ".env",
]);

export const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
]);

export function mimeForName(name: string, fallback?: string): string {
  const ext = path.extname(name).toLowerCase();
  return fallback || MIME_BY_EXT[ext] || "application/octet-stream";
}

export function isTranslatableExtension(extension: string): boolean {
  const normalized = String(extension || "").toLowerCase();
  return (
    normalized === ".epub" ||
    normalized === ".pdf" ||
    normalized === ".mobi" ||
    normalized === ".azw3"
  );
}

export function isTranslatableFilename(name: string): boolean {
  return isTranslatableExtension(path.extname(String(name || "")).toLowerCase());
}

export function isTextFile(record: Pick<UploadRecord, "name" | "extension" | "mime">): boolean {
  if (TEXT_EXTENSIONS.has(record.extension)) return true;
  return (
    record.mime.startsWith("text/") ||
    record.mime.includes("json") ||
    record.mime.includes("xml") ||
    record.mime.includes("yaml")
  );
}

export async function ensureUploadsDir(): Promise<void> {
  await fs.mkdir(UPLOADS_DIR, { recursive: true });
}

export function sanitizeFilename(input: string): string {
  const maxLength = 120;
  const base = path.basename(String(input || "file"));
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .trim();
  let name = cleaned;
  if (name.length > maxLength) {
    const ext = path.extname(name);
    const safeExt = ext.length > 0 && ext.length <= 16 ? ext : "";
    const stem = safeExt ? name.slice(0, name.length - safeExt.length) : name;
    name = `${stem.trim().slice(0, maxLength - safeExt.length).trim()}${safeExt}`;
  }
  return name && name !== "." && name !== ".." ? name : "file";
}

function sniffExtension(data: Buffer): string {
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") return ".pdf";
  if (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b) {
    // EPUB is a ZIP archive whose first entry is usually "mimetype" with application/epub+zip.
    const head = data.subarray(0, 4096).toString("latin1");
    if (head.includes("application/epub+zip")) return ".epub";
  }
  // MOBI/KF8 files are PalmDOC databases with type/creator "BOOKMOBI".
  if (data.length >= 68 && data.subarray(60, 68).toString("latin1") === "BOOKMOBI") {
    return ".mobi";
  }
  return "";
}

function toRecord(storedName: string, size: number, mtime: Date): UploadRecord | null {
  const match = /^([a-f0-9]{12})__(.+)$/.exec(storedName);
  if (!match) return null;
  const [, id, name] = match;
  const extension = path.extname(name).toLowerCase();
  return {
    id,
    name,
    storedName,
    size,
    mime: mimeForName(name),
    uploadedAt: mtime.toISOString(),
    extension,
  };
}

export async function saveUpload(input: {
  filename: string;
  data: Buffer | Uint8Array;
  mime?: string;
  id?: string;
}): Promise<UploadRecord> {
  const data = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data);
  if (data.length === 0) {
    throw new Error("Uploaded file is empty");
  }
  if (data.length > MAX_UPLOAD_BYTES) {
    throw new Error(`File too large: max ${formatUploadLimit()}`);
  }
  await ensureUploadsDir();
  const id = input.id || randomUUID().replace(/-/g, "").slice(0, 12);
  let name = sanitizeFilename(input.filename);
  if (!path.extname(name)) {
    const sniffed = sniffExtension(data);
    if (sniffed) name = `${name}${sniffed}`;
  }
  const storedName = `${id}__${name}`;
  const filePath = path.join(UPLOADS_DIR, storedName);
  await fs.writeFile(filePath, data);
  const detectedMime = mimeForName(name);
  const finalMime =
    input.mime && input.mime !== "application/octet-stream"
      ? input.mime
      : detectedMime;
  return {
    id,
    name,
    storedName,
    size: data.length,
    mime: finalMime,
    uploadedAt: new Date().toISOString(),
    extension: path.extname(name).toLowerCase(),
  };
}

export async function saveUploadFromPath(input: {
  filename: string;
  tempPath: string;
  size: number;
  mime?: string;
  id?: string;
}): Promise<UploadRecord> {
  if (input.size <= 0) {
    throw new Error("Uploaded file is empty");
  }
  if (input.size > MAX_UPLOAD_BYTES) {
    throw new Error(`File too large: max ${formatUploadLimit()}`);
  }
  await ensureUploadsDir();
  const id = input.id || randomUUID().replace(/-/g, "").slice(0, 12);
  let name = sanitizeFilename(input.filename);
  if (!path.extname(name)) {
    const handle = await fs.open(input.tempPath, "r");
    try {
      const head = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const sniffed = sniffExtension(head.subarray(0, bytesRead));
      if (sniffed) name = `${name}${sniffed}`;
    } finally {
      await handle.close();
    }
  }
  const storedName = `${id}__${name}`;
  const filePath = path.join(UPLOADS_DIR, storedName);
  await fs.rename(input.tempPath, filePath);
  const detectedMime = mimeForName(name);
  const finalMime =
    input.mime && input.mime !== "application/octet-stream"
      ? input.mime
      : detectedMime;
  return {
    id,
    name,
    storedName,
    size: input.size,
    mime: finalMime,
    uploadedAt: new Date().toISOString(),
    extension: path.extname(name).toLowerCase(),
  };
}

export async function listUploads(): Promise<UploadRecord[]> {
  await ensureUploadsDir();
  const entries = await fs.readdir(UPLOADS_DIR, { withFileTypes: true });
  const records: UploadRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{12}__/.test(entry.name)) continue;
    const stat = await fs.stat(path.join(UPLOADS_DIR, entry.name)).catch(() => null);
    if (!stat?.isFile()) continue;
    const record = toRecord(entry.name, stat.size, stat.mtime);
    if (record) records.push(record);
  }
  return records.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
}

export async function resolveUpload(idOrName: string): Promise<UploadRecord | null> {
  const key = String(idOrName || "").trim();
  if (!key) return null;
  const decoded = (() => {
    try {
      return decodeURIComponent(key);
    } catch {
      return key;
    }
  })();
  if (decoded.includes("/") || decoded.includes("\\") || decoded.includes("..")) return null;
  const uploads = await listUploads();
  return (
    uploads.find((u) => u.id === decoded) ||
    uploads.find((u) => u.storedName === decoded) ||
    uploads.find((u) => u.name === decoded) ||
    null
  );
}

export function uploadFilePath(record: UploadRecord): string {
  return path.join(UPLOADS_DIR, record.storedName);
}

export async function deleteUpload(idOrName: string): Promise<UploadRecord | null> {
  const record = await resolveUpload(idOrName);
  if (!record) return null;
  await fs.unlink(uploadFilePath(record)).catch(() => undefined);
  return record;
}

async function extractDocxText(filePath: string): Promise<string | null> {
  let archive;
  try {
    archive = await openZip(filePath, {
      limits: { maxEntryUncompressedBytes: 50 * 1024 * 1024, maxTotalUncompressedBytes: 200 * 1024 * 1024 },
    });
    const entry =
      archive.entries.find((candidate) => candidate.path === "word/document.xml") ??
      archive.entries.find((candidate) => candidate.path.toLowerCase() === "word/document.xml");
    if (!entry) return null;
    const xml = await archive.readEntry(entry, { maxBytes: 50 * 1024 * 1024 });
    return xml
      .toString("utf8")
      .replace(/<w:tab[^>]*\/>/g, "\t")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } catch {
    return null;
  } finally {
    if (archive) await archive.close().catch(() => undefined);
  }
}

async function extractPdfText(filePath: string): Promise<string | null> {
  try {
    const text = await extractPdfPlainText(filePath);
    return text || null;
  } catch {
    return null;
  }
}

export interface ExtractedUploadText {
  text: string;
  truncated: boolean;
  totalChars: number;
  source: "text" | "docx" | "pdf";
}

export async function extractUploadText(
  record: UploadRecord,
  maxChars = DEFAULT_TEXT_MAX_CHARS,
): Promise<ExtractedUploadText | null> {
  const limit = Math.max(500, Math.min(200000, Math.floor(maxChars) || DEFAULT_TEXT_MAX_CHARS));
  const filePath = uploadFilePath(record);
  let raw: string | null = null;
  let source: ExtractedUploadText["source"] = "text";

  if (record.extension === ".docx") {
    raw = await extractDocxText(filePath);
    source = "docx";
  } else if (isTextFile(record)) {
    raw = await fs.readFile(filePath, "utf8");
  } else if (record.extension === ".pdf") {
    raw = await extractPdfText(filePath);
    source = "pdf";
  }

  if (raw == null) return null;
  const totalChars = raw.length;
  const truncated = totalChars > limit;
  return {
    text: truncated ? raw.slice(0, limit) : raw,
    truncated,
    totalChars,
    source,
  };
}
