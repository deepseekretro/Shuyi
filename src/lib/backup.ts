import fs from "node:fs/promises";
import path from "node:path";
import { TRANSLATIONS_DIR } from "@/lib/translations";
import { IMAGE_WORKFLOW_FILE } from "@/lib/image-workflow";
import { mimeForName, UPLOADS_DIR } from "@/lib/uploads";
import { MCP_UPLOADS_DIR_NAME } from "@/lib/upload-sessions";
import { ZipWriter } from "@/lib/zip";
import {
  createTempArchiveDir,
  walkRegularFiles,
  type ArchivedFileInfo,
  type PreparedArchive,
} from "@/lib/archive-files";

export const BACKUP_FORMAT_VERSION = 1;

/**
 * Per-book workflow leases, failure history and thumbnail caches are local
 * runtime state; they must not be restored from a backup archive.
 */
export function isBackupExcludedTranslationPath(relative: string): boolean {
  const normalized = relative.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (segments.includes(".thumb-cache")) return true;
  if (segments.includes(IMAGE_WORKFLOW_FILE)) return true;
  return false;
}

export interface BackupManifest {
  version: number;
  createdAt: string;
  /** Number of translated books (directories containing book.json). */
  books: number;
  /** Number of archived payload files, excluding manifest.json itself. */
  files: number;
  includesUploads: boolean;
}

export interface BackupUploadMetadata {
  id: string;
  name: string;
  storedName: string;
  size: number;
  mime: string;
  uploadedAt: string;
  extension: string;
}

/** UTC timestamp formatted as YYYYMMDD-HHMMSS for archive names. */
export function backupTimestamp(date = new Date()): string {
  const valid = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const iso = valid.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

export function backupFileName(date = new Date()): string {
  return `shuyi-backup-${backupTimestamp(date)}.zip`;
}

function countBooksFromFiles(files: ArchivedFileInfo[]): number {
  const ids = new Set<string>();
  for (const file of files) {
    const match = /^([a-f0-9]{12})\/book\.json$/i.exec(file.relative);
    if (match) ids.add(match[1].toLowerCase());
  }
  return ids.size;
}

function uploadMetadataFromFiles(files: ArchivedFileInfo[]): BackupUploadMetadata[] {
  const records: BackupUploadMetadata[] = [];
  for (const file of files) {
    const storedName = path.posix.basename(file.relative);
    const match = /^([a-f0-9]{12})__(.+)$/i.exec(storedName);
    if (!match) continue;
    const id = match[1].toLowerCase();
    const name = match[2];
    records.push({
      id,
      name,
      storedName,
      size: file.size,
      mime: mimeForName(name),
      uploadedAt: file.mtime.toISOString(),
      extension: path.extname(name).toLowerCase(),
    });
  }
  return records.sort((a, b) => a.storedName.localeCompare(b.storedName));
}

export interface BackupSourceSummary {
  books: number;
  uploads: number;
}

/** Quick count of what a backup would contain (used by the MCP tool). */
export async function summarizeBackupSources(
  options: { translationsDir?: string; uploadsDir?: string } = {},
): Promise<BackupSourceSummary> {
  const translationsDir = options.translationsDir ?? TRANSLATIONS_DIR;
  const uploadsDir = options.uploadsDir ?? UPLOADS_DIR;
  const translationFiles = (
    await walkRegularFiles(translationsDir, { skipTransient: true })
  ).filter((file) => !isBackupExcludedTranslationPath(file.relative));
  const books = countBooksFromFiles(translationFiles);
  const uploadFiles = (await walkRegularFiles(uploadsDir, { skipTransient: true })).filter(
    (file) => !file.relative.split("/").includes(MCP_UPLOADS_DIR_NAME),
  );
  const uploads = uploadFiles.filter((file) =>
    /^[a-f0-9]{12}__/i.test(path.posix.basename(file.relative)),
  ).length;
  return { books, uploads };
}

export interface CreateBackupOptions {
  includeUploads?: boolean;
  translationsDir?: string;
  uploadsDir?: string;
  now?: Date;
}

export interface PreparedBackup extends PreparedArchive {
  manifest: BackupManifest;
}

/**
 * Build a full backup ZIP:
 * - manifest.json (version, createdAt, books, files, includesUploads)
 * - translations/** (all regular files, skipping temp/partial files and symlinks)
 * - uploads/** + uploads.json metadata when includeUploads is true
 *
 * Files are streamed from disk into a temp ZIP, so a 70 MB+ PDF is never held
 * entirely in memory. Transient files that vanish while writing are skipped.
 */
export async function createBackupArchive(
  options: CreateBackupOptions = {},
): Promise<PreparedBackup> {
  const includeUploads = options.includeUploads === true;
  const translationsDir = options.translationsDir ?? TRANSLATIONS_DIR;
  const uploadsDir = options.uploadsDir ?? UPLOADS_DIR;
  const now =
    options.now instanceof Date && !Number.isNaN(options.now.getTime())
      ? options.now
      : new Date();
  const createdAt = now.toISOString();
  const fileName = backupFileName(now);
  const temp = await createTempArchiveDir("shuyi-backup", fileName);
  const writer = await ZipWriter.create(temp.filePath);
  try {
    let filesAdded = 0;
    const translationFiles = (
      await walkRegularFiles(translationsDir, { skipTransient: true })
    ).filter((file) => !isBackupExcludedTranslationPath(file.relative));
    const books = countBooksFromFiles(translationFiles);

    for (const file of translationFiles) {
      const added = await writer.addFile(
        `translations/${file.relative}`,
        file.absolute,
        { mtime: file.mtime, ignoreErrors: true },
      );
      if (added) filesAdded += 1;
    }

    if (includeUploads) {
      const uploadFiles = (await walkRegularFiles(uploadsDir, { skipTransient: true })).filter(
        (file) =>
          !file.relative.split("/").includes(MCP_UPLOADS_DIR_NAME) &&
          /^[a-f0-9]{12}__/.test(file.relative) &&
          !file.relative.includes("/"),
      );
      const addedUploadFiles: ArchivedFileInfo[] = [];
      for (const file of uploadFiles) {
        const added = await writer.addFile(`uploads/${file.relative}`, file.absolute, {
          mtime: file.mtime,
          ignoreErrors: true,
        });
        if (added) {
          filesAdded += 1;
          addedUploadFiles.push(file);
        }
      }
      const metadata = uploadMetadataFromFiles(addedUploadFiles);
      await writer.addBuffer(
        "uploads.json",
        Buffer.from(
          `${JSON.stringify({ version: 1, createdAt, count: metadata.length, uploads: metadata }, null, 2)}\n`,
          "utf8",
        ),
        { mtime: now },
      );
      filesAdded += 1;
    }

    const manifest: BackupManifest = {
      version: BACKUP_FORMAT_VERSION,
      createdAt,
      books,
      files: filesAdded,
      includesUploads: includeUploads,
    };
    await writer.addBuffer(
      "manifest.json",
      Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
      { mtime: now },
    );
    await writer.close();
    const stat = await fs.stat(temp.filePath);
    return {
      filePath: temp.filePath,
      fileName,
      size: stat.size,
      cleanup: temp.cleanup,
      manifest,
    };
  } catch (error) {
    await writer.abort().catch(() => undefined);
    await temp.cleanup();
    throw error;
  }
}

export interface BackupInfo {
  ok: true;
  includeUploads: boolean;
  books: number;
  uploads: number;
  relativeUrl: string;
  url: string;
  fileNamePattern: string;
  note: string;
}

/** Concise metadata + download URL for the MCP create_backup tool. */
export async function describeBackup(options: {
  includeUploads?: boolean;
  baseUrl: string;
  translationsDir?: string;
  uploadsDir?: string;
}): Promise<BackupInfo> {
  const includeUploads = options.includeUploads === true;
  const summary = await summarizeBackupSources({
    translationsDir: options.translationsDir,
    uploadsDir: options.uploadsDir,
  });
  const base = String(options.baseUrl || "").replace(/\/+$/, "");
  const relativeUrl = `/api/backup${includeUploads ? "?includeUploads=1" : ""}`;
  return {
    ok: true,
    includeUploads,
    books: summary.books,
    uploads: summary.uploads,
    relativeUrl,
    url: `${base}${relativeUrl}`,
    fileNamePattern: "shuyi-backup-YYYYMMDD-HHMMSS.zip",
    note: includeUploads
      ? "Download the ZIP to back up translations/** plus uploads/** and uploads.json metadata. Restore it with POST /api/backup/restore (multipart field 'file', raw application/zip, or JSON { uploadId, conflict }), or upload the ZIP and call the MCP tool restore_backup."
      : "Download the ZIP to back up translations/**. Pass includeUploads=true to also include uploads/** and uploads.json metadata. Restore it with POST /api/backup/restore (multipart field 'file', raw application/zip, or JSON { uploadId, conflict }), or upload the ZIP and call the MCP tool restore_backup.",
  };
}
