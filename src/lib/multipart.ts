import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { MAX_UPLOAD_BYTES, UPLOADS_DIR, formatUploadLimit } from "@/lib/uploads";

export class UploadTooLargeError extends Error {
  constructor() {
    super(`File too large: max ${formatUploadLimit()}`);
    this.name = "UploadTooLargeError";
  }
}

export interface StreamedMultipartFile {
  filename: string;
  mime?: string;
  tempPath: string;
  size: number;
  fields: Record<string, string>;
}

function getBoundary(contentType: string): string {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!boundary) throw new Error("Missing multipart boundary");
  return boundary;
}

function parseDisposition(value: string): { name?: string; filename?: string } {
  const name =
    /\bname="([^"]*)"/i.exec(value)?.[1] ??
    /\bname=([^;\s]+)/i.exec(value)?.[1];
  let filename: string | undefined;
  const star = /\bfilename\*=([^']*)'[^']*'([^;]+)/i.exec(value);
  if (star) {
    const raw = star[2].trim().replace(/^"|"$/g, "");
    try {
      filename = decodeURIComponent(raw);
    } catch {
      filename = raw;
    }
  } else {
    const plain =
      /\bfilename="((?:[^"\\]|\\.)*)"/i.exec(value)?.[1] ??
      /\bfilename=([^;\s]+)/i.exec(value)?.[1];
    if (plain !== undefined) filename = plain.replace(/\\(.)/g, "$1");
  }
  return { name, filename };
}

/**
 * Stream a multipart/form-data request and write the uploaded file directly to
 * a temporary file on disk instead of buffering the whole body in memory.
 * The caller is responsible for moving or deleting the returned temp file.
 */
export async function streamMultipartFile(
  request: Request,
  options: { maxBytes?: number; tempDir?: string } = {},
): Promise<StreamedMultipartFile> {
  const maxBytes = options.maxBytes ?? MAX_UPLOAD_BYTES;
  const tempDir = options.tempDir ?? UPLOADS_DIR;
  await fs.mkdir(tempDir, { recursive: true });

  const contentType = request.headers.get("content-type") || "";
  const boundary = getBoundary(contentType);
  const body = request.body;
  if (!body) throw new Error("Missing request body");
  const reader = body.getReader();

  let buffer = Buffer.alloc(0);
  let readerDone = false;
  const readMore = async (): Promise<boolean> => {
    if (readerDone) return false;
    const { done, value } = await reader.read();
    if (done) {
      readerDone = true;
      return false;
    }
    if (value && value.byteLength > 0) {
      const chunk = Buffer.from(value);
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    }
    return true;
  };

  const firstDelimiter = Buffer.from(`--${boundary}`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);

  let tempPath = "";
  let handle: FileHandle | null = null;
  let size = 0;
  let filename = "";
  let mime: string | undefined;
  const fields: Record<string, string> = {};

  try {
    let idx = buffer.indexOf(firstDelimiter);
    while (idx === -1) {
      if (buffer.length > 64 * 1024) throw new Error("Malformed multipart body");
      if (!(await readMore())) throw new Error("Malformed multipart body");
      idx = buffer.indexOf(firstDelimiter);
    }
    buffer = buffer.subarray(idx + firstDelimiter.length);
    while (buffer.length < 2) {
      if (!(await readMore())) throw new Error("Malformed multipart body");
    }
    let closing = false;
    const firstMarker = buffer.subarray(0, 2).toString("latin1");
    if (firstMarker === "--") {
      closing = true;
    } else if (firstMarker === "\r\n") {
      buffer = buffer.subarray(2);
    } else {
      throw new Error("Malformed multipart body");
    }

    while (!closing) {
      let headerEnd = buffer.indexOf("\r\n\r\n");
      while (headerEnd === -1) {
        if (buffer.length > 64 * 1024) throw new Error("Multipart headers too large");
        if (!(await readMore())) throw new Error("Malformed multipart body");
        headerEnd = buffer.indexOf("\r\n\r\n");
      }
      const headerText = buffer.subarray(0, headerEnd).toString("utf8");
      buffer = buffer.subarray(headerEnd + 4);

      let disposition = "";
      let partMime: string | undefined;
      for (const line of headerText.split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (key === "content-disposition") disposition = value;
        else if (key === "content-type") partMime = value;
      }
      const parsed = parseDisposition(disposition);
      const fieldName = parsed.name ?? "";
      const isFilePart = parsed.filename !== undefined || fieldName === "file";
      const acceptFile = isFilePart && !tempPath;

      if (acceptFile) {
        tempPath = path.join(tempDir, `.upload-${randomUUID()}.part`);
        handle = await fs.open(tempPath, "w");
        filename = parsed.filename ?? "";
        mime = partMime;
      }

      const fieldChunks: Buffer[] = [];
      let fieldSize = 0;
      const writeData = async (chunk: Buffer) => {
        if (chunk.length === 0) return;
        if (acceptFile && handle) {
          size += chunk.length;
          if (size > maxBytes) throw new UploadTooLargeError();
          await handle.write(chunk);
        } else if (!isFilePart) {
          fieldSize += chunk.length;
          if (fieldSize > 1024 * 1024) throw new Error("Multipart field too large");
          fieldChunks.push(Buffer.from(chunk));
        }
      };

      let partFinished = false;
      let partClosing = false;
      while (!partFinished) {
        const pos = buffer.indexOf(delimiter);
        if (pos !== -1) {
          await writeData(buffer.subarray(0, pos));
          buffer = buffer.subarray(pos + delimiter.length);
          while (buffer.length < 2) {
            if (!(await readMore())) throw new Error("Malformed multipart body");
          }
          const marker = buffer.subarray(0, 2).toString("latin1");
          buffer = buffer.subarray(2);
          if (marker === "--") {
            partFinished = true;
            partClosing = true;
          } else if (marker === "\r\n") {
            partFinished = true;
          } else {
            throw new Error("Malformed multipart boundary");
          }
        } else {
          const keep = delimiter.length - 1;
          if (buffer.length > keep) {
            const flushLen = buffer.length - keep;
            await writeData(buffer.subarray(0, flushLen));
            buffer = buffer.subarray(flushLen);
          }
          if (!(await readMore())) throw new Error("Unexpected end of multipart body");
        }
      }

      if (acceptFile && handle) {
        await handle.close();
        handle = null;
      } else if (!isFilePart && fieldName) {
        fields[fieldName] = Buffer.concat(fieldChunks).toString("utf8");
      }
      if (partClosing) closing = true;
    }

    if (!tempPath) throw new Error("Missing multipart field: file");
    if (size === 0) throw new Error("Uploaded file is empty");
    return {
      filename: filename || fields.filename || "file",
      mime,
      tempPath,
      size,
      fields,
    };
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    if (tempPath) await fs.unlink(tempPath).catch(() => undefined);
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors.
    }
  }
}
