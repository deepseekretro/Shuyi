import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  BACKUP_FORMAT_VERSION,
  type BackupManifest,
  type BackupUploadMetadata,
} from "@/lib/backup";
import { isTransientFileName } from "@/lib/archive-files";
import {
  openZip,
  ZipError,
  type OpenZipArchive,
  type ZipEntry,
  type ZipLimits,
} from "@/lib/unzip";
import { TRANSLATIONS_DIR, validateBookId, withBookLock } from "@/lib/translations";
import { MAX_UPLOAD_BYTES, UPLOADS_DIR, mimeForName } from "@/lib/uploads";
import { MCP_UPLOADS_DIR_NAME } from "@/lib/upload-sessions";

export type RestoreConflictPolicy = "skip" | "overwrite";

export type RestoreErrorCode =
  | "INVALID_CONFLICT"
  | "INVALID_MANIFEST"
  | "INVALID_ARCHIVE"
  | "INVALID_BOOK"
  | "INVALID_UPLOAD"
  | "NOT_FOUND";

export class RestoreError extends Error {
  code: RestoreErrorCode;
  status: number;

  constructor(code: RestoreErrorCode, message: string, status = 400) {
    super(message);
    this.name = "RestoreError";
    this.code = code;
    this.status = status;
  }
}

export interface RestoreOptions {
  translationsDir?: string;
  uploadsDir?: string;
  /** Existing-target policy. Defaults to "skip". */
  conflict?: RestoreConflictPolicy | string;
  /** Optional ZIP reader limits override (tests / advanced callers). */
  limits?: ZipLimits;
}

export interface RestoreSummary {
  ok: true;
  manifest: BackupManifest;
  conflict: RestoreConflictPolicy;
  restoredBookIds: string[];
  restoredBooks: number;
  skippedBookIds: string[];
  overwrittenBookIds: string[];
  overwrittenBooks: number;
  restoredUploads: string[];
  skippedUploads: string[];
  overwrittenUploads: string[];
  /** Total upload files written by this restore (new + overwritten). */
  uploadFiles: number;
  uploadFilesRestored: number;
  uploadFilesSkipped: number;
  uploadFilesOverwritten: number;
  /** Convenience aliases for the per-category lists. */
  skippedExisting: { books: string[]; uploads: string[] };
  overwritten: { books: string[]; uploads: string[] };
  /** Payload files installed into translations/ + uploads/ by this restore. */
  restoredFiles: number;
  /** Total uncompressed bytes extracted from the archive while staging. */
  bytesExtracted: number;
  /** Compressed size of the input archive. */
  archiveSize: number;
  durationMs: number;
  warnings: string[];
  uploadsMetadata: BackupUploadMetadata[];
}

const MAX_JSON_ENTRY_BYTES = 4 * 1024 * 1024;
const BOOK_ID_RE = /^[a-f0-9]{12}$/;
const UPLOAD_STORED_RE = /^([a-f0-9]{12})__(.+)$/;

/** Configured maximum backup ZIP request size (defaults to the upload limit). */
export function maxRestoreBytes(): number {
  const configured = Number(process.env.LIBREGET_MAX_RESTORE_BYTES);
  if (Number.isFinite(configured) && configured > 0) return Math.floor(configured);
  return MAX_UPLOAD_BYTES;
}

export function normalizeRestoreConflict(value: unknown): RestoreConflictPolicy {
  if (value === undefined || value === null) return "skip";
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return "skip";
  if (normalized === "skip" || normalized === "overwrite") return normalized;
  throw new RestoreError(
    "INVALID_CONFLICT",
    `Invalid conflict policy ${JSON.stringify(String(value))}; use "skip" or "overwrite"`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(buffer: Buffer, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch (error) {
    throw new RestoreError(
      "INVALID_ARCHIVE",
      `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new RestoreError("INVALID_ARCHIVE", `${label} must contain a JSON object`);
  }
  return parsed;
}

function validateManifest(value: unknown): BackupManifest {
  if (!isRecord(value)) {
    throw new RestoreError("INVALID_MANIFEST", "manifest.json must be a JSON object");
  }
  if (value.version !== BACKUP_FORMAT_VERSION) {
    throw new RestoreError(
      "INVALID_MANIFEST",
      `Unsupported backup manifest version: ${JSON.stringify(value.version)} (supported: ${BACKUP_FORMAT_VERSION})`,
    );
  }
  if (typeof value.createdAt !== "string" || !value.createdAt.trim()) {
    throw new RestoreError("INVALID_MANIFEST", "manifest.createdAt must be an ISO timestamp");
  }
  if (Number.isNaN(Date.parse(value.createdAt))) {
    throw new RestoreError("INVALID_MANIFEST", "manifest.createdAt is not a valid timestamp");
  }
  for (const key of ["books", "files"] as const) {
    const raw = value[key];
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
      throw new RestoreError(
        "INVALID_MANIFEST",
        `manifest.${key} must be a non-negative integer`,
      );
    }
  }
  if (typeof value.includesUploads !== "boolean") {
    throw new RestoreError("INVALID_MANIFEST", "manifest.includesUploads must be a boolean");
  }
  return {
    version: BACKUP_FORMAT_VERSION,
    createdAt: value.createdAt,
    books: value.books as number,
    files: value.files as number,
    includesUploads: value.includesUploads,
  };
}

function validateUploadsMetadata(value: unknown): BackupUploadMetadata[] {
  if (!isRecord(value)) {
    throw new RestoreError("INVALID_UPLOAD", "uploads.json must be a JSON object");
  }
  if (value.version !== 1) {
    throw new RestoreError(
      "INVALID_UPLOAD",
      `Unsupported uploads.json version: ${JSON.stringify(value.version)}`,
    );
  }
  if (
    typeof value.createdAt !== "string" ||
    !value.createdAt.trim() ||
    Number.isNaN(Date.parse(value.createdAt))
  ) {
    throw new RestoreError("INVALID_UPLOAD", "uploads.json createdAt is invalid");
  }
  if (!Array.isArray(value.uploads)) {
    throw new RestoreError("INVALID_UPLOAD", "uploads.json uploads must be an array");
  }
  if (
    typeof value.count !== "number" ||
    !Number.isInteger(value.count) ||
    value.count !== value.uploads.length
  ) {
    throw new RestoreError(
      "INVALID_UPLOAD",
      "uploads.json count does not match uploads array length",
    );
  }
  const seen = new Set<string>();
  const records: BackupUploadMetadata[] = [];
  for (let index = 0; index < value.uploads.length; index += 1) {
    const item = value.uploads[index];
    const label = `uploads.json uploads[${index}]`;
    if (!isRecord(item)) throw new RestoreError("INVALID_UPLOAD", `${label} must be an object`);
    const { id, name, storedName, size, mime, uploadedAt, extension } = item;
    if (typeof id !== "string" || !BOOK_ID_RE.test(id)) {
      throw new RestoreError("INVALID_UPLOAD", `${label}.id must be 12 lowercase hex characters`);
    }
    if (typeof name !== "string" || !name) {
      throw new RestoreError("INVALID_UPLOAD", `${label}.name must be a non-empty string`);
    }
    if (typeof storedName !== "string") {
      throw new RestoreError("INVALID_UPLOAD", `${label}.storedName must be a string`);
    }
    const match = UPLOAD_STORED_RE.exec(storedName);
    if (!match || match[1] !== id || match[2] !== name) {
      throw new RestoreError(
        "INVALID_UPLOAD",
        `${label}.storedName does not match id and name`,
      );
    }
    if (seen.has(storedName)) {
      throw new RestoreError("INVALID_UPLOAD", `Duplicate upload metadata entry: ${storedName}`);
    }
    seen.add(storedName);
    if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
      throw new RestoreError("INVALID_UPLOAD", `${label}.size must be a non-negative integer`);
    }
    if (typeof mime !== "string" || !mime) {
      throw new RestoreError("INVALID_UPLOAD", `${label}.mime must be a non-empty string`);
    }
    if (
      typeof uploadedAt !== "string" ||
      !uploadedAt ||
      Number.isNaN(Date.parse(uploadedAt))
    ) {
      throw new RestoreError("INVALID_UPLOAD", `${label}.uploadedAt is invalid`);
    }
    if (typeof extension !== "string") {
      throw new RestoreError("INVALID_UPLOAD", `${label}.extension must be a string`);
    }
    records.push({ id, name, storedName, size, mime, uploadedAt, extension });
  }
  return records;
}

function isTransientPath(relativePath: string): boolean {
  return relativePath.split("/").some((segment) => isTransientFileName(segment));
}

function hasMcpUploadsSegment(relativePath: string): boolean {
  return relativePath.split("/").includes(MCP_UPLOADS_DIR_NAME);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function movePath(from: string, to: string): Promise<void> {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.cp(from, to, {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
    await fs.rm(from, { recursive: true, force: true });
  }
}

interface PlannedBook {
  id: string;
  files: Array<{ entry: ZipEntry; relative: string }>;
  stagedDir: string;
  fileCount: number;
}

interface PlannedUpload {
  storedName: string;
  entry: ZipEntry;
  stagedPath: string;
  metadata?: BackupUploadMetadata;
}

interface UploadRecordLike {
  id: string;
  name: string;
  storedName: string;
  size: number;
  mime: string;
  uploadedAt: string;
  extension: string;
}

function recordFromStoredName(
  storedName: string,
  size: number,
  mtime: Date,
): UploadRecordLike | null {
  const match = UPLOAD_STORED_RE.exec(storedName);
  if (!match) return null;
  const [, id, name] = match;
  return {
    id,
    name,
    storedName,
    size,
    mime: mimeForName(name),
    uploadedAt: mtime.toISOString(),
    extension: path.extname(name).toLowerCase(),
  };
}

async function scanLiveUploads(uploadsDir: string): Promise<Map<string, UploadRecordLike>> {
  const records = new Map<string, UploadRecordLike>();
  let entries;
  try {
    entries = await fs.readdir(uploadsDir, { withFileTypes: true });
  } catch {
    return records;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !UPLOAD_STORED_RE.test(entry.name)) continue;
    const stat = await fs.stat(path.join(uploadsDir, entry.name)).catch(() => null);
    if (!stat?.isFile()) continue;
    const record = recordFromStoredName(entry.name, stat.size, stat.mtime);
    if (record) records.set(entry.name, record);
  }
  return records;
}

/**
 * Restore a shuyi backup ZIP into the workspace.
 *
 * The archive is first streamed into a private staging directory while every
 * entry is CRC-checked and validated (manifest, book folders, book.json ids,
 * upload names and uploads.json metadata). Only after validation succeeds are
 * books / uploads applied. Existing books are swapped with a rollback backup
 * when `conflict: "overwrite"`, and skipped untouched for the default `skip`
 * policy. Unrelated books and uploads are never deleted.
 */
export async function restoreBackupArchive(
  archivePath: string,
  options: RestoreOptions = {},
): Promise<RestoreSummary> {
  const startedAt = Date.now();
  const conflict = normalizeRestoreConflict(options.conflict);
  const translationsDir = path.resolve(options.translationsDir ?? TRANSLATIONS_DIR);
  const uploadsDir = path.resolve(options.uploadsDir ?? UPLOADS_DIR);
  const warnings: string[] = [];

  await fs.mkdir(path.dirname(translationsDir), { recursive: true });
  const restoreRoot = await fs.mkdtemp(
    path.join(path.dirname(translationsDir), ".shuyi-restore-"),
  );
  const stageRoot = path.join(restoreRoot, "stage");
  const rollbackRoot = path.join(restoreRoot, "rollback");
  await fs.mkdir(stageRoot, { recursive: true });
  await fs.mkdir(rollbackRoot, { recursive: true });

  let archive: OpenZipArchive | null = null;
  try {
    archive = await openZip(archivePath, { limits: options.limits });
    const archiveSize = archive.size;

    let manifestEntry: ZipEntry | null = null;
    let uploadsJsonEntry: ZipEntry | null = null;
    const plannedBooks = new Map<
      string,
      { files: Array<{ entry: ZipEntry; relative: string }>; seen: Set<string> }
    >();
    const plannedUploads = new Map<string, ZipEntry>();

    for (const entry of archive.entries) {
      if (entry.path === "manifest.json") {
        manifestEntry = entry;
        continue;
      }
      if (entry.path === "uploads.json") {
        uploadsJsonEntry = entry;
        continue;
      }
      if (entry.path.startsWith("translations/")) {
        const relative = entry.path.slice("translations/".length);
        const segments = relative.split("/");
        if (segments.length < 2) {
          // Backups created by older versions can contain stray files directly
          // under translations/; they are not books and are skipped safely.
          warnings.push(`Skipped non-book translation entry: ${entry.path}`);
          continue;
        }
        const rawBookId = segments[0];
        if (!BOOK_ID_RE.test(rawBookId.toLowerCase())) {
          throw new RestoreError(
            "INVALID_BOOK",
            `Invalid book folder id in backup: ${rawBookId}`,
          );
        }
        const bookId = validateBookId(rawBookId);
        const innerRelative = segments.slice(1).join("/");
        if (hasMcpUploadsSegment(innerRelative) || isTransientPath(innerRelative)) {
          warnings.push(`Skipped transient translation entry: ${entry.path}`);
          continue;
        }
        const normalizedPath = `${bookId}/${innerRelative}`;
        const bucket = plannedBooks.get(bookId) ?? { files: [], seen: new Set<string>() };
        if (bucket.seen.has(normalizedPath)) {
          throw new RestoreError(
            "INVALID_ARCHIVE",
            `Duplicate normalized ZIP entry path: ${entry.path}`,
          );
        }
        bucket.seen.add(normalizedPath);
        bucket.files.push({ entry, relative: innerRelative });
        plannedBooks.set(bookId, bucket);
        continue;
      }
      if (entry.path.startsWith("uploads/")) {
        const relative = entry.path.slice("uploads/".length);
        if (hasMcpUploadsSegment(relative)) {
          warnings.push(`Skipped transient upload session entry: ${entry.path}`);
          continue;
        }
        if (isTransientPath(relative)) {
          warnings.push(`Skipped transient upload entry: ${entry.path}`);
          continue;
        }
        if (relative.includes("/")) {
          throw new RestoreError(
            "INVALID_UPLOAD",
            `Upload entries must be direct children of uploads/: ${entry.path}`,
          );
        }
        const match = UPLOAD_STORED_RE.exec(relative);
        if (!match || !match[2]) {
          throw new RestoreError(
            "INVALID_UPLOAD",
            `Invalid upload stored name in backup: ${entry.path}`,
          );
        }
        plannedUploads.set(relative, entry);
        continue;
      }
      throw new RestoreError(
        "INVALID_ARCHIVE",
        `ZIP entry is outside the allowed backup layout: ${entry.path}`,
      );
    }

    if (!manifestEntry) {
      throw new RestoreError("INVALID_MANIFEST", "Backup archive is missing manifest.json");
    }
    const manifest = validateManifest(
      parseJsonObject(
        await archive.readEntry(manifestEntry, { maxBytes: MAX_JSON_ENTRY_BYTES }),
        "manifest.json",
      ),
    );

    const payloadEntries = archive.entries.filter((entry) => entry.path !== "manifest.json");
    if (payloadEntries.length !== manifest.files) {
      throw new RestoreError(
        "INVALID_MANIFEST",
        `manifest.files (${manifest.files}) does not match the archive payload file count (${payloadEntries.length})`,
      );
    }
    if (plannedBooks.size !== manifest.books) {
      throw new RestoreError(
        "INVALID_MANIFEST",
        `manifest.books (${manifest.books}) does not match the number of valid book folders (${plannedBooks.size})`,
      );
    }

    let uploadsMetadata: BackupUploadMetadata[] = [];
    if (uploadsJsonEntry) {
      uploadsMetadata = validateUploadsMetadata(
        parseJsonObject(
          await archive.readEntry(uploadsJsonEntry, { maxBytes: MAX_JSON_ENTRY_BYTES }),
          "uploads.json",
        ),
      );
    } else if (manifest.includesUploads) {
      warnings.push("Backup does not contain uploads.json; upload metadata will be derived from files");
    }
    if (!manifest.includesUploads && (uploadsJsonEntry || plannedUploads.size > 0)) {
      warnings.push("Backup contains uploads although manifest.includesUploads is false");
    }
    if (manifest.includesUploads && plannedUploads.size === 0) {
      warnings.push("Backup includes uploads but contains no upload files");
    }

    const metadataByStoredName = new Map<string, BackupUploadMetadata>();
    for (const metadata of uploadsMetadata) {
      if (!plannedUploads.has(metadata.storedName)) {
        warnings.push(
          `uploads.json references a missing upload file: ${metadata.storedName}`,
        );
      }
      metadataByStoredName.set(metadata.storedName, metadata);
    }
    for (const [storedName, entry] of plannedUploads) {
      const metadata = metadataByStoredName.get(storedName);
      if (metadata && metadata.size !== entry.uncompressedSize) {
        throw new RestoreError(
          "INVALID_UPLOAD",
          `uploads.json size (${metadata.size}) does not match archived size (${entry.uncompressedSize}) for ${storedName}`,
        );
      }
      if (!metadata) {
        warnings.push(`Upload file has no uploads.json metadata entry: ${storedName}`);
      }
    }

    // Every book folder must contain a book.json. Validate before extraction.
    for (const [bookId, bucket] of plannedBooks) {
      if (!bucket.files.some((file) => file.relative === "book.json")) {
        throw new RestoreError(
          "INVALID_BOOK",
          `Book folder ${bookId} is missing book.json`,
        );
      }
    }

    // Stage all accepted entries (streaming, CRC verified by the reader).
    let bytesExtracted = 0;
    const stagedBooks = new Map<string, PlannedBook>();
    const stagedUploads: PlannedUpload[] = [];

    for (const [bookId, bucket] of plannedBooks) {
      const stagedDir = path.join(stageRoot, "translations", bookId);
      let fileCount = 0;
      for (const { entry, relative } of bucket.files) {
        const dest = path.resolve(stagedDir, ...relative.split("/"));
        const stagedRootForBook = path.resolve(stageRoot);
        if (dest === stagedRootForBook || !dest.startsWith(`${stagedRootForBook}${path.sep}`)) {
          throw new RestoreError("INVALID_ARCHIVE", `Unsafe ZIP entry path: ${entry.path}`);
        }
        const written = await archive.extractEntry(entry, dest);
        bytesExtracted += written;
        fileCount += 1;
      }
      stagedBooks.set(bookId, { id: bookId, files: bucket.files, stagedDir, fileCount });
    }

    for (const [storedName, entry] of plannedUploads) {
      const stagedPath = path.join(stageRoot, "uploads", storedName);
      const written = await archive.extractEntry(entry, stagedPath);
      bytesExtracted += written;
      stagedUploads.push({
        storedName,
        entry,
        stagedPath,
        metadata: metadataByStoredName.get(storedName),
      });
    }

    // Validate each staged book.json now that all bytes were CRC-checked.
    for (const [bookId, book] of stagedBooks) {
      let raw: string;
      try {
        raw = await fs.readFile(path.join(book.stagedDir, "book.json"), "utf8");
      } catch (error) {
        throw new RestoreError(
          "INVALID_BOOK",
          `Cannot read book.json for ${bookId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new RestoreError(
          "INVALID_BOOK",
          `Invalid book.json for ${bookId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!isRecord(parsed)) {
        throw new RestoreError("INVALID_BOOK", `book.json for ${bookId} must be a JSON object`);
      }
      const rawId = typeof parsed.id === "string" ? parsed.id.trim() : "";
      let normalizedId = "";
      try {
        normalizedId = validateBookId(rawId);
      } catch {
        throw new RestoreError(
          "INVALID_BOOK",
          `book.json for ${bookId} has an invalid id: ${JSON.stringify(parsed.id)}`,
        );
      }
      if (normalizedId !== bookId) {
        throw new RestoreError(
          "INVALID_BOOK",
          `book.json id (${normalizedId}) does not match folder id (${bookId})`,
        );
      }
    }

    // Validation complete: apply staged content.
    const restoredBookIds: string[] = [];
    const skippedBookIds: string[] = [];
    const overwrittenBookIds: string[] = [];
    const restoredUploads: string[] = [];
    const skippedUploads: string[] = [];
    const overwrittenUploads: string[] = [];
    let restoredFiles = 0;

    const undoStack: Array<() => Promise<void>> = [];
    const rollbackAll = async () => {
      for (const undo of undoStack.reverse()) {
        try {
          await undo();
        } catch {
          // Best-effort rollback; keep the original apply error.
        }
      }
      undoStack.length = 0;
    };

    try {
      await fs.mkdir(translationsDir, { recursive: true });
      for (const bookId of Array.from(stagedBooks.keys()).sort()) {
        const book = stagedBooks.get(bookId)!;
        await withBookLock(bookId, async () => {
          const target = path.join(translationsDir, bookId);
          const exists = await pathExists(target);
          if (exists && conflict === "skip") {
            skippedBookIds.push(bookId);
            return;
          }
          let backupPath: string | null = null;
          if (exists) {
            backupPath = path.join(
              rollbackRoot,
              "translations",
              `${bookId}-${randomUUID().slice(0, 8)}`,
            );
            await movePath(target, backupPath);
          }
          try {
            await movePath(book.stagedDir, target);
          } catch (error) {
            if (backupPath) await movePath(backupPath, target).catch(() => undefined);
            throw error;
          }
          restoredBookIds.push(bookId);
          if (exists) overwrittenBookIds.push(bookId);
          restoredFiles += book.fileCount;
          undoStack.push(async () => {
            await withBookLock(bookId, async () => {
              await fs.rm(target, { recursive: true, force: true });
              if (backupPath) await movePath(backupPath, target);
            });
          });
        });
      }

      if (stagedUploads.length > 0) {
        await fs.mkdir(uploadsDir, { recursive: true });
      }
      for (const upload of stagedUploads.sort((a, b) => a.storedName.localeCompare(b.storedName))) {
        const target = path.join(uploadsDir, upload.storedName);
        const exists = await pathExists(target);
        if (exists && conflict === "skip") {
          skippedUploads.push(upload.storedName);
          continue;
        }
        let backupPath: string | null = null;
        if (exists) {
          backupPath = path.join(
            rollbackRoot,
            "uploads",
            `${upload.storedName}-${randomUUID().slice(0, 8)}`,
          );
          await movePath(target, backupPath);
        }
        const tempSibling = path.join(
          uploadsDir,
          `.restore-${randomUUID()}.tmp`,
        );
        try {
          await fs.copyFile(upload.stagedPath, tempSibling);
          await fs.rename(tempSibling, target);
        } catch (error) {
          await fs.unlink(tempSibling).catch(() => undefined);
          if (backupPath) await movePath(backupPath, target).catch(() => undefined);
          throw error;
        }
        const timestamp = upload.metadata?.uploadedAt ?? upload.entry.mtime?.toISOString();
        if (timestamp) {
          const date = new Date(timestamp);
          if (!Number.isNaN(date.getTime())) {
            await fs.utimes(target, date, date).catch(() => undefined);
          }
        }
        restoredUploads.push(upload.storedName);
        if (exists) overwrittenUploads.push(upload.storedName);
        restoredFiles += 1;
        undoStack.push(async () => {
          await fs.rm(target, { force: true }).catch(() => undefined);
          if (backupPath) await movePath(backupPath, target);
        });
      }
      undoStack.length = 0; // Commit: backups are cleaned up with restoreRoot.
    } catch (error) {
      await rollbackAll();
      // Cleanup of temp restore root happens below in finally.
      throw error;
    }

    // Merge archive metadata with the live uploads directory state. Live files
    // that were skipped keep their on-disk metadata; restored files prefer the
    // archive metadata (including uploadedAt) when available.
    const mergedUploads = await scanLiveUploads(uploadsDir);
    for (const upload of stagedUploads) {
      if (skippedUploads.includes(upload.storedName)) continue;
      const archiveMetadata = upload.metadata;
      if (archiveMetadata) {
        mergedUploads.set(upload.storedName, { ...archiveMetadata });
      } else {
        const stat = await fs.stat(path.join(uploadsDir, upload.storedName)).catch(() => null);
        if (stat?.isFile()) {
          const record = recordFromStoredName(
            upload.storedName,
            stat.size,
            stat.mtime,
          );
          if (record) mergedUploads.set(upload.storedName, record);
        }
      }
    }
    const uploadsMetadataMerged = Array.from(mergedUploads.values()).sort((a, b) =>
      a.storedName.localeCompare(b.storedName),
    );

    return {
      ok: true,
      manifest,
      conflict,
      restoredBookIds: restoredBookIds.sort(),
      restoredBooks: restoredBookIds.length,
      skippedBookIds: skippedBookIds.sort(),
      overwrittenBookIds: overwrittenBookIds.sort(),
      overwrittenBooks: overwrittenBookIds.length,
      restoredUploads: restoredUploads.sort(),
      skippedUploads: skippedUploads.sort(),
      overwrittenUploads: overwrittenUploads.sort(),
      uploadFiles: restoredUploads.length,
      uploadFilesRestored: restoredUploads.length,
      uploadFilesSkipped: skippedUploads.length,
      uploadFilesOverwritten: overwrittenUploads.length,
      skippedExisting: {
        books: skippedBookIds.sort(),
        uploads: skippedUploads.sort(),
      },
      overwritten: {
        books: overwrittenBookIds.sort(),
        uploads: overwrittenUploads.sort(),
      },
      restoredFiles,
      bytesExtracted,
      archiveSize,
      durationMs: Date.now() - startedAt,
      warnings,
      uploadsMetadata: uploadsMetadataMerged.map((record) => ({ ...record })),
    };
  } catch (error) {
    if (error instanceof ZipError || error instanceof RestoreError) throw error;
    throw new RestoreError(
      "INVALID_ARCHIVE",
      `Failed to restore backup: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (archive) await archive.close().catch(() => undefined);
    await fs.rm(restoreRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Map restore/ZIP errors to an HTTP status code. */
export function restoreErrorStatus(error: unknown): number {
  if (error instanceof RestoreError) return error.status;
  if (error instanceof ZipError) {
    return error.code === "LIMIT_EXCEEDED" ? 413 : 400;
  }
  return 500;
}
