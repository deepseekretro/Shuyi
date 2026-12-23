import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  MAX_UPLOAD_BYTES,
  UPLOADS_DIR,
  ensureUploadsDir,
  formatUploadLimit,
  sanitizeFilename,
  saveUploadFromPath,
  type UploadRecord,
} from "@/lib/uploads";

/**
 * Chunked / resumable upload sessions for large files over MCP.
 *
 * Sessions live under UPLOADS_DIR/.mcp-uploads/<uploadId>/ so listUploads
 * (which only scans direct `^[a-f0-9]{12}__` files) never sees partial uploads.
 * Each chunk is written atomically to its own file; finalization streams the
 * chunks in index order into a temp file and hands it to saveUploadFromPath,
 * so a 1 GB upload is never buffered in memory as a whole.
 */

export const MCP_UPLOADS_DIR_NAME = ".mcp-uploads";
export const MCP_UPLOADS_DIR = path.join(UPLOADS_DIR, MCP_UPLOADS_DIR_NAME);
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
export const RECOMMENDED_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_CHUNKS = 10000;
export const STALE_UPLOAD_SESSION_MS = 24 * 60 * 60 * 1000;

const SESSION_ID_PATTERN = /^[a-f0-9]{32}$/;
const CHUNK_FILE_PATTERN = /^chunk-(\d{6,})\.part$/;
const ASSEMBLY_BUFFER_BYTES = 1024 * 1024;
const OPPORTUNISTIC_CLEANUP_INTERVAL_MS = 60 * 1000;

export interface UploadSessionMeta {
  version: 1;
  uploadId: string;
  filename: string;
  mime?: string;
  totalChunks: number;
  createdAt: string;
  updatedAt: string;
}

export interface UploadSessionProgress {
  uploadId: string;
  filename: string;
  totalChunks: number;
  receivedChunks: number;
  receivedChunkIndexes: number[];
  nextChunkIndex: number | null;
  receivedBytes: number;
  allChunksReceived: boolean;
  completed: boolean;
}

export interface BeginUploadSessionInput {
  filename: string;
  totalChunks: number;
  mime?: string;
  sizeBytes?: number;
}

export interface BeginUploadSessionResult extends UploadSessionProgress {
  maxChunkBytes: number;
  recommendedChunkBytes: number;
  maxUploadBytes: number;
  maxChunks: number;
  filename: string;
  mime?: string;
}

export interface UploadSessionChunkInput {
  uploadId: string;
  chunkIndex: number;
  totalChunks?: number;
  data: Buffer | Uint8Array;
}

export interface UploadSessionChunkResult extends UploadSessionProgress {
  chunkIndex: number;
  chunkBytes: number;
}

export interface FinishUploadSessionResult {
  record: UploadRecord;
  meta: UploadSessionMeta;
}

const sessionLocks = new Map<string, Promise<unknown>>();
let lastOpportunisticCleanupAt = 0;

async function withSessionLock<T>(uploadId: string, task: () => Promise<T>): Promise<T> {
  const previous = sessionLocks.get(uploadId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  sessionLocks.set(uploadId, tail);
  try {
    return await run;
  } finally {
    if (sessionLocks.get(uploadId) === tail) sessionLocks.delete(uploadId);
  }
}

function normalizeSessionId(input: unknown): string {
  const id = String(input ?? "").trim().toLowerCase();
  if (!id) throw new Error("'uploadId' is required");
  if (!SESSION_ID_PATTERN.test(id)) {
    throw new Error("Invalid uploadId (expected the 32-character hex id returned by begin_upload)");
  }
  return id;
}

function sessionDirPath(uploadId: string): string {
  return path.join(MCP_UPLOADS_DIR, uploadId);
}

function chunkFilePath(sessionDir: string, chunkIndex: number): string {
  return path.join(sessionDir, `chunk-${String(chunkIndex).padStart(6, "0")}.part`);
}

async function writeSessionMeta(sessionDir: string, meta: UploadSessionMeta): Promise<void> {
  const tmpPath = path.join(
    sessionDir,
    `session.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
  );
  await fs.writeFile(tmpPath, JSON.stringify(meta, null, 2), "utf8");
  await fs.rename(tmpPath, path.join(sessionDir, "session.json"));
}

async function readSessionMeta(sessionDir: string): Promise<UploadSessionMeta | null> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(sessionDir, "session.json"), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<UploadSessionMeta>;
    if (!parsed || parsed.version !== 1) return null;
    const uploadId = String(parsed.uploadId ?? "").trim().toLowerCase();
    const filename = String(parsed.filename ?? "").trim();
    const totalChunks = Number(parsed.totalChunks);
    if (
      !SESSION_ID_PATTERN.test(uploadId) ||
      !filename ||
      !Number.isInteger(totalChunks) ||
      totalChunks < 1 ||
      totalChunks > MAX_UPLOAD_CHUNKS
    ) {
      return null;
    }
    const createdAt =
      typeof parsed.createdAt === "string" && parsed.createdAt
        ? parsed.createdAt
        : new Date(0).toISOString();
    const updatedAt =
      typeof parsed.updatedAt === "string" && parsed.updatedAt
        ? parsed.updatedAt
        : createdAt;
    return {
      version: 1,
      uploadId,
      filename,
      ...(typeof parsed.mime === "string" && parsed.mime ? { mime: parsed.mime } : {}),
      totalChunks,
      createdAt,
      updatedAt,
    };
  } catch {
    return null;
  }
}

async function collectReceivedChunks(
  sessionDir: string,
  totalChunks: number,
): Promise<Map<number, number>> {
  const received = new Map<number, number>();
  let entries;
  try {
    entries = await fs.readdir(sessionDir, { withFileTypes: true });
  } catch {
    return received;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = CHUNK_FILE_PATTERN.exec(entry.name);
    if (!match) continue;
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 0 || index >= totalChunks) continue;
    const stat = await fs.stat(path.join(sessionDir, entry.name)).catch(() => null);
    if (!stat?.isFile()) continue;
    received.set(index, stat.size);
  }
  return received;
}

function progressFromChunks(
  meta: UploadSessionMeta,
  received: Map<number, number>,
): UploadSessionProgress {
  const receivedChunkIndexes = Array.from(received.keys()).sort((a, b) => a - b);
  let nextChunkIndex: number | null = null;
  for (let i = 0; i < meta.totalChunks; i += 1) {
    if (!received.has(i)) {
      nextChunkIndex = i;
      break;
    }
  }
  let receivedBytes = 0;
  for (const size of received.values()) receivedBytes += size;
  const allChunksReceived = nextChunkIndex === null;
  return {
    uploadId: meta.uploadId,
    filename: meta.filename,
    totalChunks: meta.totalChunks,
    receivedChunks: receivedChunkIndexes.length,
    receivedChunkIndexes,
    nextChunkIndex,
    receivedBytes,
    allChunksReceived,
    completed: allChunksReceived,
  };
}

function sessionNotFoundError(uploadId: string): Error {
  return new Error(
    `Upload session not found: ${uploadId} (it may have been finished, aborted or expired after ${Math.round(STALE_UPLOAD_SESSION_MS / (60 * 60 * 1000))}h)`,
  );
}

/**
 * Decode one chunk payload from MCP arguments: `content_base64` (standard or
 * URL-safe base64 of this chunk's raw bytes, optional data URL prefix) or
 * `content` (UTF-8 text). Enforces the raw chunk byte cap before buffering as
 * much as possible so a single chunk request stays small.
 */
export function decodeUploadChunkPayload(args: {
  content_base64?: unknown;
  content?: unknown;
}): Buffer {
  if (typeof args.content_base64 === "string" && args.content_base64.trim()) {
    let cleaned = args.content_base64
      .trim()
      .replace(/^data:[^;]+;base64,/, "")
      .replace(/\s+/g, "");
    if (!cleaned) throw new Error("'content_base64' is empty");
    cleaned = cleaned.replace(/-/g, "+").replace(/_/g, "/");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      throw new Error("Invalid base64 in 'content_base64'");
    }
    const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
    if (padding > 0 && cleaned.length % 4 !== 0) {
      throw new Error("Invalid base64 in 'content_base64' (bad padding)");
    }
    if (cleaned.length % 4 === 1) {
      throw new Error("Invalid base64 in 'content_base64' (bad length)");
    }
    const encodedBodyLength = cleaned.length - padding;
    if (encodedBodyLength > Math.ceil(MAX_CHUNK_BYTES / 3) * 4) {
      throw new Error(
        `Chunk too large: max ${formatUploadLimit(MAX_CHUNK_BYTES)} raw bytes per chunk (recommended ${formatUploadLimit(RECOMMENDED_CHUNK_BYTES)})`,
      );
    }
    return Buffer.from(cleaned, "base64");
  }
  if (typeof args.content === "string") {
    if (Buffer.byteLength(args.content, "utf8") > MAX_CHUNK_BYTES) {
      throw new Error(
        `Chunk too large: max ${formatUploadLimit(MAX_CHUNK_BYTES)} raw bytes per chunk (recommended ${formatUploadLimit(RECOMMENDED_CHUNK_BYTES)})`,
      );
    }
    return Buffer.from(args.content, "utf8");
  }
  throw new Error(
    "Provide 'content_base64' (base64 of this chunk's raw bytes) or 'content' (UTF-8 text chunk)",
  );
}

/**
 * Remove incomplete upload sessions whose last activity is older than
 * maxAgeMs (default 24h). Active / locked sessions are never deleted; the
 * metadata timestamp is refreshed on every chunk upload.
 */
export async function cleanupStaleUploadSessions(
  options: { maxAgeMs?: number; now?: number } = {},
): Promise<string[]> {
  const maxAgeMs =
    typeof options.maxAgeMs === "number" && Number.isFinite(options.maxAgeMs)
      ? Math.max(1, options.maxAgeMs)
      : STALE_UPLOAD_SESSION_MS;
  const now =
    typeof options.now === "number" && Number.isFinite(options.now)
      ? options.now
      : Date.now();
  let entries;
  try {
    entries = await fs.readdir(MCP_UPLOADS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SESSION_ID_PATTERN.test(entry.name)) continue;
    const uploadId = entry.name;
    if (sessionLocks.has(uploadId)) continue;
    const didRemove = await withSessionLock(uploadId, async () => {
      const sessionDir = sessionDirPath(uploadId);
      const meta = await readSessionMeta(sessionDir);
      let lastActivityMs = 0;
      if (meta) {
        lastActivityMs = Date.parse(meta.updatedAt);
        if (!Number.isFinite(lastActivityMs)) lastActivityMs = 0;
      } else {
        const stat = await fs.stat(sessionDir).catch(() => null);
        if (!stat) return false;
        lastActivityMs = stat.mtimeMs;
      }
      if (now - lastActivityMs <= maxAgeMs) return false;
      await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      return true;
    }).catch(() => false);
    if (didRemove) removed.push(uploadId);
  }
  return removed;
}

async function maybeCleanupStaleUploadSessions(): Promise<void> {
  const now = Date.now();
  if (now - lastOpportunisticCleanupAt < OPPORTUNISTIC_CLEANUP_INTERVAL_MS) return;
  lastOpportunisticCleanupAt = now;
  await cleanupStaleUploadSessions().catch(() => undefined);
}

export async function beginUploadSession(
  input: BeginUploadSessionInput,
): Promise<BeginUploadSessionResult> {
  await maybeCleanupStaleUploadSessions();
  const rawFilename = String(input.filename ?? "").trim();
  if (!rawFilename) throw new Error("'filename' is required");
  const totalChunks = Number(input.totalChunks);
  if (
    !Number.isInteger(totalChunks) ||
    totalChunks < 1 ||
    totalChunks > MAX_UPLOAD_CHUNKS
  ) {
    throw new Error(
      `'total_chunks' must be an integer between 1 and ${MAX_UPLOAD_CHUNKS}`,
    );
  }
  if (input.sizeBytes !== undefined) {
    const sizeBytes = Number(input.sizeBytes);
    if (!Number.isInteger(sizeBytes) || sizeBytes < 0) {
      throw new Error("'size_bytes' must be a non-negative integer");
    }
    if (sizeBytes === 0) throw new Error("Uploaded file is empty");
    if (sizeBytes > MAX_UPLOAD_BYTES) {
      throw new Error(`File too large: max ${formatUploadLimit()}`);
    }
  }
  const filename = sanitizeFilename(rawFilename);
  const mime =
    typeof input.mime === "string" && input.mime.trim()
      ? input.mime.trim()
      : undefined;
  const uploadId = randomUUID().replace(/-/g, "");
  const now = new Date().toISOString();
  const meta: UploadSessionMeta = {
    version: 1,
    uploadId,
    filename,
    ...(mime ? { mime } : {}),
    totalChunks,
    createdAt: now,
    updatedAt: now,
  };
  await ensureUploadsDir();
  const sessionDir = sessionDirPath(uploadId);
  await fs.mkdir(sessionDir, { recursive: true });
  try {
    await writeSessionMeta(sessionDir, meta);
  } catch (error) {
    await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const progress = progressFromChunks(meta, new Map());
  return {
    ...progress,
    maxChunkBytes: MAX_CHUNK_BYTES,
    recommendedChunkBytes: RECOMMENDED_CHUNK_BYTES,
    maxUploadBytes: MAX_UPLOAD_BYTES,
    maxChunks: MAX_UPLOAD_CHUNKS,
    mime,
  };
}

export async function uploadSessionChunk(
  input: UploadSessionChunkInput,
): Promise<UploadSessionChunkResult> {
  await maybeCleanupStaleUploadSessions();
  const uploadId = normalizeSessionId(input.uploadId);
  const chunkIndex = Number(input.chunkIndex);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error("'chunk_index' must be a non-negative integer (0-based)");
  }
  const providedTotalChunks =
    input.totalChunks === undefined ? undefined : Number(input.totalChunks);
  if (
    providedTotalChunks !== undefined &&
    (!Number.isInteger(providedTotalChunks) ||
      providedTotalChunks < 1 ||
      providedTotalChunks > MAX_UPLOAD_CHUNKS)
  ) {
    throw new Error(
      `'total_chunks' must be an integer between 1 and ${MAX_UPLOAD_CHUNKS}`,
    );
  }
  const data = Buffer.isBuffer(input.data)
    ? input.data
    : Buffer.from(input.data ?? new Uint8Array());
  if (data.length === 0) {
    throw new Error("Chunk is empty: provide non-empty 'content_base64' or 'content'");
  }
  if (data.length > MAX_CHUNK_BYTES) {
    throw new Error(
      `Chunk too large: ${data.length} bytes exceeds the maximum raw chunk size of ${formatUploadLimit(MAX_CHUNK_BYTES)} (recommended ${formatUploadLimit(RECOMMENDED_CHUNK_BYTES)})`,
    );
  }

  return withSessionLock(uploadId, async () => {
    const sessionDir = sessionDirPath(uploadId);
    const meta = await readSessionMeta(sessionDir);
    if (!meta) throw sessionNotFoundError(uploadId);
    if (providedTotalChunks !== undefined && providedTotalChunks !== meta.totalChunks) {
      throw new Error(
        `'total_chunks' (${providedTotalChunks}) does not match the session total_chunks (${meta.totalChunks}) created by begin_upload`,
      );
    }
    if (chunkIndex >= meta.totalChunks) {
      throw new Error(
        `'chunk_index' ${chunkIndex} is out of range for total_chunks=${meta.totalChunks} (valid: 0..${meta.totalChunks - 1})`,
      );
    }
    const receivedBefore = await collectReceivedChunks(sessionDir, meta.totalChunks);
    let otherBytes = 0;
    for (const [index, size] of receivedBefore) {
      if (index !== chunkIndex) otherBytes += size;
    }
    if (otherBytes + data.length > MAX_UPLOAD_BYTES) {
      throw new Error(`File too large: max ${formatUploadLimit()}`);
    }

    const finalPath = chunkFilePath(sessionDir, chunkIndex);
    const tmpPath = path.join(
      sessionDir,
      `.chunk-${String(chunkIndex).padStart(6, "0")}.${randomUUID().slice(0, 8)}.tmp`,
    );
    try {
      await fs.writeFile(tmpPath, data);
      // Atomic replace: resending the same chunk_index overwrites it (safe retry).
      await fs.rename(tmpPath, finalPath);
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw error;
    }

    const nextMeta: UploadSessionMeta = {
      ...meta,
      updatedAt: new Date().toISOString(),
    };
    await writeSessionMeta(sessionDir, nextMeta);
    const receivedAfter = await collectReceivedChunks(sessionDir, nextMeta.totalChunks);
    const progress = progressFromChunks(nextMeta, receivedAfter);
    return {
      ...progress,
      chunkIndex,
      chunkBytes: data.length,
    };
  });
}

async function assembleChunks(
  sessionDir: string,
  totalChunks: number,
  tempPath: string,
): Promise<number> {
  const buffer = Buffer.allocUnsafe(ASSEMBLY_BUFFER_BYTES);
  const out = await fs.open(tempPath, "w");
  let total = 0;
  try {
    for (let index = 0; index < totalChunks; index += 1) {
      const input = await fs.open(chunkFilePath(sessionDir, index), "r");
      try {
        while (true) {
          const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          await out.write(buffer, 0, bytesRead, null);
          total += bytesRead;
        }
      } finally {
        await input.close();
      }
    }
  } finally {
    await out.close();
  }
  return total;
}

function describeMissingChunks(missing: number[], limit = 12): string {
  const shown = missing.slice(0, limit).join(", ");
  return missing.length > limit ? `${shown}, … (+${missing.length - limit} more)` : shown;
}

export async function finishUploadSession(
  uploadIdInput: string,
): Promise<FinishUploadSessionResult> {
  const uploadId = normalizeSessionId(uploadIdInput);
  return withSessionLock(uploadId, async () => {
    const sessionDir = sessionDirPath(uploadId);
    const meta = await readSessionMeta(sessionDir);
    if (!meta) throw sessionNotFoundError(uploadId);
    const received = await collectReceivedChunks(sessionDir, meta.totalChunks);
    const missing: number[] = [];
    for (let i = 0; i < meta.totalChunks; i += 1) {
      if (!received.has(i)) missing.push(i);
    }
    if (missing.length > 0) {
      throw new Error(
        `Upload session ${uploadId} is incomplete: missing ${missing.length} of ${meta.totalChunks} chunk(s) [${describeMissingChunks(missing)}]; received ${received.size}/${meta.totalChunks}. Upload the missing chunks and call finish_upload again.`,
      );
    }
    let totalBytes = 0;
    for (const size of received.values()) totalBytes += size;
    if (totalBytes <= 0) {
      await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error("Uploaded file is empty");
    }
    if (totalBytes > MAX_UPLOAD_BYTES) {
      await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`File too large: max ${formatUploadLimit()}`);
    }

    const tempPath = path.join(sessionDir, `.assembled-${randomUUID()}.tmp`);
    try {
      const assembledBytes = await assembleChunks(sessionDir, meta.totalChunks, tempPath);
      if (assembledBytes !== totalBytes) {
        throw new Error("Chunk assembly size mismatch; upload session was discarded");
      }
      if (assembledBytes > MAX_UPLOAD_BYTES) {
        throw new Error(`File too large: max ${formatUploadLimit()}`);
      }
      const record = await saveUploadFromPath({
        filename: meta.filename,
        tempPath,
        size: assembledBytes,
        mime: meta.mime,
      });
      await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      return { record, meta };
    } catch (error) {
      await fs.unlink(tempPath).catch(() => undefined);
      await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  });
}

export async function abortUploadSession(
  uploadIdInput: string,
): Promise<{ uploadId: string; aborted: true }> {
  const uploadId = normalizeSessionId(uploadIdInput);
  return withSessionLock(uploadId, async () => {
    const sessionDir = sessionDirPath(uploadId);
    const stat = await fs.stat(sessionDir).catch(() => null);
    if (!stat?.isDirectory()) throw sessionNotFoundError(uploadId);
    await fs.rm(sessionDir, { recursive: true, force: true });
    return { uploadId, aborted: true as const };
  });
}
