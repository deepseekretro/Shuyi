import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import { crc32Update } from "@/lib/zip";

/**
 * Dependency-free streaming ZIP reader.
 *
 * Supported:
 * - store (0) and raw DEFLATE (8)
 * - data descriptors (bit 3; sizes / CRC always come from the central directory)
 * - UTF-8 entry names (strict decoding)
 * - ZIP64: EOCD64 + locator and ZIP64 extra fields for sizes / local offset
 * - streaming extraction to disk with CRC32 verification
 *
 * Safety:
 * - rejects encrypted entries, unsupported methods, multi-disk archives
 * - rejects absolute paths, drive letters, backslashes, NUL bytes, `.` / `..`
 *   segments, empty segments, duplicate paths, symlinks and special files
 * - enforces entry count, per-entry size, total uncompressed size and
 *   compression-ratio limits (zip-bomb protection)
 * - detects truncated / corrupt archives and CRC mismatches
 */

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIRECTORY_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const READ_CHUNK_SIZE = 128 * 1024;
const MAX_IN_MEMORY_ENTRY_BYTES = 64 * 1024 * 1024;

export type ZipErrorCode =
  | "INVALID_ZIP"
  | "TRUNCATED"
  | "CORRUPT"
  | "UNSUPPORTED"
  | "ENCRYPTED"
  | "UNSAFE_PATH"
  | "LIMIT_EXCEEDED"
  | "CRC_MISMATCH";

export class ZipError extends Error {
  code: ZipErrorCode;

  constructor(code: ZipErrorCode, message: string) {
    super(message);
    this.name = "ZipError";
    this.code = code;
  }
}

export interface ZipLimits {
  /** Maximum number of central-directory entries. */
  maxEntries?: number;
  /** Maximum uncompressed size of a single entry. */
  maxEntryUncompressedBytes?: number;
  /** Maximum sum of declared uncompressed sizes of all entries. */
  maxTotalUncompressedBytes?: number;
  /** Maximum uncompressed / compressed ratio for entries above the grace size. */
  maxCompressionRatio?: number;
  /** Entries at or below this uncompressed size skip the ratio check. */
  maxRatioGraceBytes?: number;
  /** Maximum size of the central directory itself. */
  maxCentralDirectoryBytes?: number;
}

export const DEFAULT_ZIP_LIMITS: Required<ZipLimits> = {
  maxEntries: 100_000,
  maxEntryUncompressedBytes: 2 * 1024 * 1024 * 1024,
  maxTotalUncompressedBytes: 8 * 1024 * 1024 * 1024,
  maxCompressionRatio: 200,
  maxRatioGraceBytes: 1024 * 1024,
  maxCentralDirectoryBytes: 128 * 1024 * 1024,
};

export interface ZipEntry {
  /** Normalized POSIX-style relative path. */
  path: string;
  rawName: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dataOffset: number;
  isDirectory: boolean;
  isSymlink: boolean;
  externalAttributes: number;
  mtime: Date | null;
}

export interface OpenZipArchive {
  filePath: string;
  size: number;
  entries: ZipEntry[];
  limits: Required<ZipLimits>;
  extractEntry(entry: ZipEntry, destPath: string, options?: { maxBytes?: number }): Promise<number>;
  readEntry(entry: ZipEntry, options?: { maxBytes?: number }): Promise<Buffer>;
  close(): Promise<void>;
}

function resolveLimits(limits: ZipLimits = {}): Required<ZipLimits> {
  const merged = { ...DEFAULT_ZIP_LIMITS, ...limits };
  for (const key of Object.keys(merged) as Array<keyof Required<ZipLimits>>) {
    const value = merged[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new ZipError("INVALID_ZIP", `Invalid ZIP limit: ${key}`);
    }
  }
  return merged;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function parseEntryName(rawBytes: Buffer): { name: string; directoryHint: boolean } {
  let decoded: string;
  try {
    decoded = utf8Decoder.decode(rawBytes);
  } catch {
    throw new ZipError("CORRUPT", "ZIP entry name is not valid UTF-8");
  }
  if (!decoded) throw new ZipError("UNSAFE_PATH", "ZIP entry name is empty");
  if (decoded.includes("\0") || decoded.includes("\\")) {
    throw new ZipError("UNSAFE_PATH", `Unsafe ZIP entry name: ${JSON.stringify(decoded)}`);
  }
  const directoryHint = decoded.endsWith("/");
  const value = directoryHint ? decoded.slice(0, -1) : decoded;
  if (!value) throw new ZipError("UNSAFE_PATH", `Unsafe ZIP entry name: ${JSON.stringify(decoded)}`);
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) {
    throw new ZipError("UNSAFE_PATH", `ZIP entry name must be relative: ${decoded}`);
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new ZipError("UNSAFE_PATH", `Unsafe ZIP entry name: ${JSON.stringify(decoded)}`);
  }
  return { name: segments.join("/"), directoryHint };
}

function dosDateTimeToDate(dosTime: number, dosDate: number): Date | null {
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = ((dosDate >> 5) & 0x0f) || 1;
  const day = (dosDate & 0x1f) || 1;
  const hours = (dosTime >> 11) & 0x1f;
  const minutes = (dosTime >> 5) & 0x3f;
  const seconds = (dosTime & 0x1f) * 2;
  const date = new Date(year, month - 1, day, hours, minutes, seconds);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipError("LIMIT_EXCEEDED", `ZIP ${label} is too large`);
  }
  return Number(value);
}

async function readExact(
  handle: FileHandle,
  fileSize: number,
  position: number,
  length: number,
  label: string,
): Promise<Buffer> {
  if (!Number.isInteger(position) || position < 0 || !Number.isInteger(length) || length < 0) {
    throw new ZipError("CORRUPT", `Invalid ZIP ${label} range`);
  }
  if (position + length > fileSize) {
    throw new ZipError("TRUNCATED", `Truncated ZIP archive while reading ${label}`);
  }
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, position + read);
    if (bytesRead <= 0) {
      throw new ZipError("TRUNCATED", `Truncated ZIP archive while reading ${label}`);
    }
    read += bytesRead;
  }
  return buffer;
}

interface Zip64Values {
  uncompressedSize?: number;
  compressedSize?: number;
  localHeaderOffset?: number;
  diskStart?: number;
}

function parseZip64Extra(
  extra: Buffer,
  needed: {
    uncompressedSize: boolean;
    compressedSize: boolean;
    localHeaderOffset: boolean;
    diskStart: boolean;
  },
  entryName: string,
): Zip64Values {
  const values: Zip64Values = {};
  let cursor = 0;
  let found = false;
  while (cursor < extra.length) {
    if (cursor + 4 > extra.length) {
      throw new ZipError("CORRUPT", `Malformed ZIP extra field for ${entryName}`);
    }
    const id = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const start = cursor + 4;
    const end = start + size;
    if (end > extra.length) {
      throw new ZipError("CORRUPT", `Malformed ZIP extra field for ${entryName}`);
    }
    if (id === ZIP64_EXTRA_ID) {
      found = true;
      let pos = start;
      const take = (bytes: number, label: string): bigint => {
        if (pos + bytes > end) {
          throw new ZipError("CORRUPT", `Truncated ZIP64 extra field for ${entryName} (${label})`);
        }
        const value = bytes === 8 ? extra.readBigUInt64LE(pos) : BigInt(extra.readUInt32LE(pos));
        pos += bytes;
        return value;
      };
      if (needed.uncompressedSize) {
        values.uncompressedSize = toSafeNumber(take(8, "uncompressed size"), "entry size");
      }
      if (needed.compressedSize) {
        values.compressedSize = toSafeNumber(take(8, "compressed size"), "entry size");
      }
      if (needed.localHeaderOffset) {
        values.localHeaderOffset = toSafeNumber(
          take(8, "local header offset"),
          "local header offset",
        );
      }
      if (needed.diskStart) {
        values.diskStart = toSafeNumber(take(4, "disk start"), "disk number");
      }
    }
    cursor = end;
  }
  if (
    !found &&
    (needed.uncompressedSize ||
      needed.compressedSize ||
      needed.localHeaderOffset ||
      needed.diskStart)
  ) {
    throw new ZipError("CORRUPT", `Missing ZIP64 extra field for ${entryName}`);
  }
  return values;
}

function isTransientPath(value: string): boolean {
  const slash = value.lastIndexOf("/");
  const base = slash === -1 ? value : value.slice(slash + 1);
  const lower = base.toLowerCase();
  return (
    lower.endsWith(".tmp") ||
    lower.endsWith(".part") ||
    lower === ".ds_store" ||
    lower.endsWith(".swp")
  );
}

// Exported for tests/helpers that want the same transient check as backups.
export { isTransientPath as isTransientZipPath };

function mapStreamError(error: unknown, entry: ZipEntry): Error {
  if (error instanceof ZipError) return error;
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (
    (typeof code === "string" && code.startsWith("Z_")) ||
    /unexpected end of file|incorrect header|invalid|corrupt/i.test(message)
  ) {
    return new ZipError("CORRUPT", `Corrupt ZIP entry ${entry.path}: ${message}`);
  }
  return error instanceof Error ? error : new Error(message);
}

class OpenedZipArchive implements OpenZipArchive {
  readonly filePath: string;
  readonly size: number;
  readonly entries: ZipEntry[];
  readonly limits: Required<ZipLimits>;
  private readonly handle: FileHandle;
  private closed = false;

  constructor(
    filePath: string,
    size: number,
    entries: ZipEntry[],
    limits: Required<ZipLimits>,
    handle: FileHandle,
  ) {
    this.filePath = filePath;
    this.size = size;
    this.entries = entries;
    this.limits = limits;
    this.handle = handle;
  }

  private async pumpEntry(
    entry: ZipEntry,
    maxBytes: number,
    onChunk: (chunk: Buffer) => Promise<void> | void,
  ): Promise<void> {
    if (this.closed) throw new Error("ZIP archive is closed");
    if (entry.isDirectory) {
      throw new ZipError("CORRUPT", `Cannot extract directory entry as a file: ${entry.path}`);
    }
    if (maxBytes < entry.uncompressedSize) {
      throw new ZipError(
        "LIMIT_EXCEEDED",
        `ZIP entry exceeds size limit: ${entry.path} (${entry.uncompressedSize} bytes)`,
      );
    }

    let written = 0;
    let crc = 0;
    const finish = () => {
      if (written !== entry.uncompressedSize) {
        throw new ZipError(
          "CRC_MISMATCH",
          `Size mismatch for ZIP entry ${entry.path}: expected ${entry.uncompressedSize}, got ${written}`,
        );
      }
      if ((crc >>> 0) !== (entry.crc32 >>> 0)) {
        throw new ZipError("CRC_MISMATCH", `CRC32 mismatch for ZIP entry ${entry.path}`);
      }
    };

    if (entry.compressedSize === 0) {
      finish();
      return;
    }

    // Read positionally from the shared FileHandle. FileHandle.createReadStream
    // attaches a close listener per stream, which accumulates when one archive
    // entry after another is read from the same handle.
    const handle = this.handle;
    const dataEnd = entry.dataOffset + entry.compressedSize;
    let position = entry.dataOffset;
    let reading = false;
    const source = new Readable({
      highWaterMark: READ_CHUNK_SIZE,
      read() {
        if (reading) return;
        if (position >= dataEnd) {
          this.push(null);
          return;
        }
        reading = true;
        const length = Math.min(READ_CHUNK_SIZE, dataEnd - position);
        const buffer = Buffer.allocUnsafe(length);
        handle.read(buffer, 0, length, position).then(
          ({ bytesRead }) => {
            reading = false;
            if (bytesRead <= 0) {
              this.destroy(
                new ZipError("TRUNCATED", `Unexpected end of ZIP entry data: ${entry.path}`),
              );
              return;
            }
            position += bytesRead;
            this.push(bytesRead === length ? buffer : buffer.subarray(0, bytesRead));
          },
          (error) => {
            reading = false;
            this.destroy(error instanceof Error ? error : new Error(String(error)));
          },
        );
      },
    });
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length;
        if (written > maxBytes || written > entry.uncompressedSize) {
          callback(
            new ZipError(
              "LIMIT_EXCEEDED",
              `ZIP entry expands beyond its declared size: ${entry.path}`,
            ),
          );
          return;
        }
        crc = crc32Update(crc, chunk);
        callback(null, chunk);
      },
    });
    const consumer = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        Promise.resolve()
          .then(() => onChunk(chunk))
          .then(
            () => callback(),
            (error) => callback(error instanceof Error ? error : new Error(String(error))),
          );
      },
    });
    const streams: Array<NodeJS.ReadableStream | NodeJS.WritableStream> = [source];
    if (entry.method === METHOD_DEFLATE) streams.push(createInflateRaw());
    streams.push(counter, consumer);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (pipeline as any)(...streams);
    } catch (error) {
      source.destroy();
      throw mapStreamError(error, entry);
    }
    finish();
  }

  async extractEntry(
    entry: ZipEntry,
    destPath: string,
    options: { maxBytes?: number } = {},
  ): Promise<number> {
    const maxBytes = options.maxBytes ?? this.limits.maxEntryUncompressedBytes;
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    const tempPath = `${destPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    const out = await fs.open(tempPath, "w");
    let written = 0;
    let completed = false;
    try {
      await this.pumpEntry(entry, maxBytes, async (chunk) => {
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await out.write(
            chunk,
            offset,
            chunk.length - offset,
          );
          if (bytesWritten <= 0) {
            throw new ZipError("CORRUPT", `Failed to write ZIP entry ${entry.path}`);
          }
          offset += bytesWritten;
        }
        written += chunk.length;
      });
      await out.close();
      // Rename over an existing symlink replaces the link itself, never its target.
      await fs.rename(tempPath, destPath);
      completed = true;
      return written;
    } catch (error) {
      await out.close().catch(() => undefined);
      await fs.unlink(tempPath).catch(() => undefined);
      throw mapStreamError(error, entry);
    } finally {
      if (!completed) {
        await fs.unlink(tempPath).catch(() => undefined);
      }
    }
  }

  async readEntry(entry: ZipEntry, options: { maxBytes?: number } = {}): Promise<Buffer> {
    const cap = Math.min(
      options.maxBytes ?? MAX_IN_MEMORY_ENTRY_BYTES,
      MAX_IN_MEMORY_ENTRY_BYTES,
    );
    if (entry.uncompressedSize > cap) {
      throw new ZipError(
        "LIMIT_EXCEEDED",
        `ZIP entry too large to read into memory: ${entry.path} (${entry.uncompressedSize} bytes)`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    await this.pumpEntry(entry, cap, (chunk) => {
      total += chunk.length;
      if (total > cap) {
        throw new ZipError("LIMIT_EXCEEDED", `ZIP entry exceeds memory limit: ${entry.path}`);
      }
      chunks.push(Buffer.from(chunk));
    });
    return Buffer.concat(chunks, total);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close().catch(() => undefined);
  }
}

export async function openZip(
  filePath: string,
  options: { limits?: ZipLimits } = {},
): Promise<OpenZipArchive> {
  const limits = resolveLimits(options.limits);
  let handle: FileHandle;
  try {
    handle = await fs.open(filePath, "r");
  } catch (error) {
    throw new ZipError(
      "INVALID_ZIP",
      `Cannot open ZIP archive: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let keepHandle = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ZipError("INVALID_ZIP", "ZIP archive is not a regular file");
    const fileSize = stat.size;
    if (fileSize < 22) {
      throw new ZipError("TRUNCATED", "Truncated ZIP archive: file is too small");
    }

    const tailLength = Math.min(fileSize, 22 + UINT16_MAX);
    const tail = await readExact(handle, fileSize, fileSize - tailLength, tailLength, "EOCD");
    let eocdPos = -1;
    for (let i = tailLength - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) !== EOCD_SIG) continue;
      const commentLength = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLength === tailLength) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) {
      throw new ZipError(
        "TRUNCATED",
        "Invalid or truncated ZIP archive: end of central directory record not found",
      );
    }
    const eocdFileOffset = fileSize - tailLength + eocdPos;
    const eocd = tail.subarray(eocdPos, eocdPos + 22);
    const diskNumber = eocd.readUInt16LE(4);
    const cdStartDisk = eocd.readUInt16LE(6);
    const entriesOnDisk16 = eocd.readUInt16LE(8);
    const totalEntries16 = eocd.readUInt16LE(10);
    let cdSize = eocd.readUInt32LE(12);
    let cdOffset = eocd.readUInt32LE(16);

    if (diskNumber !== 0 || cdStartDisk !== 0) {
      throw new ZipError("UNSUPPORTED", "Multi-disk ZIP archives are not supported");
    }

    const needsZip64 =
      entriesOnDisk16 === UINT16_MAX ||
      totalEntries16 === UINT16_MAX ||
      cdSize === UINT32_MAX ||
      cdOffset === UINT32_MAX;
    let totalEntries = totalEntries16;
    let zip64EocdOffset = -1;

    const locatorOffset = eocdFileOffset - 20;
    if (locatorOffset >= 0) {
      const locator = await readExact(
        handle,
        fileSize,
        locatorOffset,
        20,
        "ZIP64 locator",
      ).catch(() => null);
      if (locator && locator.readUInt32LE(0) === ZIP64_LOCATOR_SIG) {
        const diskWithEocd64 = locator.readUInt32LE(4);
        const totalDisks = locator.readUInt32LE(16);
        if (diskWithEocd64 !== 0 || totalDisks > 1) {
          throw new ZipError("UNSUPPORTED", "Multi-disk ZIP archives are not supported");
        }
        zip64EocdOffset = toSafeNumber(locator.readBigUInt64LE(8), "ZIP64 EOCD offset");
      }
    }
    if (needsZip64 && zip64EocdOffset < 0) {
      throw new ZipError(
        "CORRUPT",
        "ZIP64 end of central directory locator is missing",
      );
    }
    if (zip64EocdOffset >= 0) {
      if (zip64EocdOffset + 56 > eocdFileOffset) {
        throw new ZipError("TRUNCATED", "Truncated ZIP64 end of central directory record");
      }
      const eocd64 = await readExact(
        handle,
        fileSize,
        zip64EocdOffset,
        56,
        "ZIP64 EOCD",
      );
      if (eocd64.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
        throw new ZipError("CORRUPT", "Invalid ZIP64 end of central directory signature");
      }
      const recordSize = eocd64.readBigUInt64LE(4);
      if (recordSize < 44n || BigInt(zip64EocdOffset) + 12n + recordSize > BigInt(fileSize)) {
        throw new ZipError("CORRUPT", "Invalid ZIP64 end of central directory size");
      }
      const zip64Disk = eocd64.readUInt32LE(16);
      const zip64CdDisk = eocd64.readUInt32LE(20);
      const zip64EntriesOnDisk = eocd64.readBigUInt64LE(24);
      const zip64TotalEntries = eocd64.readBigUInt64LE(32);
      if (
        zip64Disk !== 0 ||
        zip64CdDisk !== 0 ||
        zip64EntriesOnDisk !== zip64TotalEntries
      ) {
        throw new ZipError("UNSUPPORTED", "Multi-disk ZIP archives are not supported");
      }
      totalEntries = toSafeNumber(zip64TotalEntries, "entry count");
      cdSize = toSafeNumber(eocd64.readBigUInt64LE(40), "central directory size");
      cdOffset = toSafeNumber(eocd64.readBigUInt64LE(48), "central directory offset");
    } else if (entriesOnDisk16 !== totalEntries16) {
      throw new ZipError("UNSUPPORTED", "Multi-disk ZIP archives are not supported");
    }

    if (totalEntries > limits.maxEntries) {
      throw new ZipError(
        "LIMIT_EXCEEDED",
        `ZIP archive has too many entries: ${totalEntries} (max ${limits.maxEntries})`,
      );
    }
    if (cdSize > limits.maxCentralDirectoryBytes) {
      throw new ZipError(
        "LIMIT_EXCEEDED",
        `ZIP central directory is too large (${cdSize} bytes)`,
      );
    }
    if (cdOffset + cdSize > fileSize) {
      throw new ZipError(
        "TRUNCATED",
        "Truncated ZIP archive: central directory extends past end of file",
      );
    }
    const cdBoundary = zip64EocdOffset >= 0 ? zip64EocdOffset : eocdFileOffset;
    if (cdOffset + cdSize > cdBoundary) {
      throw new ZipError(
        "CORRUPT",
        "ZIP central directory overlaps the end of central directory records",
      );
    }

    const central = await readExact(
      handle,
      fileSize,
      cdOffset,
      cdSize,
      "central directory",
    );
    let cursor = 0;
    let totalUncompressed = 0;
    const seenPaths = new Set<string>();
    const entries: ZipEntry[] = [];

    for (let index = 0; index < totalEntries; index += 1) {
      if (cursor + 46 > central.length) {
        throw new ZipError("CORRUPT", "Truncated central directory entry");
      }
      if (central.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_SIG) {
        throw new ZipError("CORRUPT", "Invalid ZIP central directory entry signature");
      }
      const flags = central.readUInt16LE(cursor + 8);
      const method = central.readUInt16LE(cursor + 10);
      const dosTime = central.readUInt16LE(cursor + 12);
      const dosDate = central.readUInt16LE(cursor + 14);
      let crc = central.readUInt32LE(cursor + 16);
      let compressedSize = central.readUInt32LE(cursor + 20);
      let uncompressedSize = central.readUInt32LE(cursor + 24);
      const nameLength = central.readUInt16LE(cursor + 28);
      const extraLength = central.readUInt16LE(cursor + 30);
      const commentLength = central.readUInt16LE(cursor + 32);
      let diskStart = central.readUInt16LE(cursor + 34);
      const externalAttributes = central.readUInt32LE(cursor + 38);
      let localHeaderOffset = central.readUInt32LE(cursor + 42);
      const nameStart = cursor + 46;
      const extraStart = nameStart + nameLength;
      const commentStart = extraStart + extraLength;
      const nextCursor = commentStart + commentLength;
      if (nextCursor > central.length) {
        throw new ZipError("CORRUPT", "Truncated central directory entry");
      }
      const nameBytes = central.subarray(nameStart, extraStart);
      const extra = central.subarray(extraStart, commentStart);

      const { name, directoryHint } = parseEntryName(nameBytes);
      if (seenPaths.has(name)) {
        throw new ZipError("UNSAFE_PATH", `Duplicate ZIP entry path: ${name}`);
      }
      seenPaths.add(name);

      if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0 || (flags & 0x2000) !== 0) {
        throw new ZipError("ENCRYPTED", `Encrypted ZIP entries are not supported: ${name}`);
      }
      if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
        throw new ZipError(
          "UNSUPPORTED",
          `Unsupported ZIP compression method ${method} for ${name}`,
        );
      }

      const needZip64Uncompressed = uncompressedSize === UINT32_MAX;
      const needZip64Compressed = compressedSize === UINT32_MAX;
      const needZip64Offset = localHeaderOffset === UINT32_MAX;
      const needZip64Disk = diskStart === UINT16_MAX;
      if (
        needZip64Uncompressed ||
        needZip64Compressed ||
        needZip64Offset ||
        needZip64Disk
      ) {
        const zip64 = parseZip64Extra(
          extra,
          {
            uncompressedSize: needZip64Uncompressed,
            compressedSize: needZip64Compressed,
            localHeaderOffset: needZip64Offset,
            diskStart: needZip64Disk,
          },
          name,
        );
        if (needZip64Uncompressed) uncompressedSize = zip64.uncompressedSize!;
        if (needZip64Compressed) compressedSize = zip64.compressedSize!;
        if (needZip64Offset) localHeaderOffset = zip64.localHeaderOffset!;
        if (needZip64Disk) diskStart = zip64.diskStart!;
      }
      if (diskStart !== 0) {
        throw new ZipError("UNSUPPORTED", `Multi-disk ZIP entries are not supported: ${name}`);
      }

      const mode = (externalAttributes >>> 16) & 0xffff;
      const fileType = mode & 0o170000;
      const isSymlink = fileType === 0o120000;
      if (isSymlink) {
        throw new ZipError("UNSAFE_PATH", `Symlink ZIP entries are not allowed: ${name}`);
      }
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
        throw new ZipError("UNSAFE_PATH", `Unsupported special file ZIP entry: ${name}`);
      }
      const isDirectory =
        directoryHint || fileType === 0o040000 || (externalAttributes & 0x10) !== 0;

      if (isDirectory) {
        cursor = nextCursor;
        continue;
      }

      if (uncompressedSize > limits.maxEntryUncompressedBytes) {
        throw new ZipError(
          "LIMIT_EXCEEDED",
          `ZIP entry exceeds size limit: ${name} (${uncompressedSize} bytes)`,
        );
      }
      if (totalUncompressed + uncompressedSize > limits.maxTotalUncompressedBytes) {
        throw new ZipError(
          "LIMIT_EXCEEDED",
          `ZIP archive expands beyond the total size limit (${limits.maxTotalUncompressedBytes} bytes)`,
        );
      }
      totalUncompressed += uncompressedSize;
      if (uncompressedSize > 0 && compressedSize === 0) {
        throw new ZipError("CORRUPT", `ZIP entry has invalid sizes: ${name}`);
      }
      if (
        uncompressedSize > limits.maxRatioGraceBytes &&
        compressedSize > 0 &&
        uncompressedSize / compressedSize > limits.maxCompressionRatio
      ) {
        throw new ZipError(
          "LIMIT_EXCEEDED",
          `ZIP entry exceeds compression ratio limit (${Math.round(uncompressedSize / compressedSize)}x): ${name}`,
        );
      }
      if (method === METHOD_STORE && compressedSize !== uncompressedSize) {
        throw new ZipError("CORRUPT", `Stored ZIP entry has mismatched sizes: ${name}`);
      }

      if (localHeaderOffset + 30 > fileSize) {
        throw new ZipError("TRUNCATED", `Truncated local file header for ${name}`);
      }
      const local = await readExact(
        handle,
        fileSize,
        localHeaderOffset,
        30,
        `local header for ${name}`,
      );
      if (local.readUInt32LE(0) !== LOCAL_FILE_HEADER_SIG) {
        throw new ZipError("CORRUPT", `Invalid local file header signature for ${name}`);
      }
      const localFlags = local.readUInt16LE(6);
      if ((localFlags & 0x0001) !== 0 || (localFlags & 0x0040) !== 0) {
        throw new ZipError("ENCRYPTED", `Encrypted ZIP entries are not supported: ${name}`);
      }
      const localMethod = local.readUInt16LE(8);
      if (localMethod !== method) {
        throw new ZipError("CORRUPT", `Local header method mismatch for ${name}`);
      }
      const localNameLength = local.readUInt16LE(26);
      const localExtraLength = local.readUInt16LE(28);
      const localNameStart = localHeaderOffset + 30;
      const dataOffset = localNameStart + localNameLength + localExtraLength;
      if (localNameLength !== nameBytes.length) {
        throw new ZipError("CORRUPT", `Local header name mismatch for ${name}`);
      }
      const localName = await readExact(
        handle,
        fileSize,
        localNameStart,
        localNameLength,
        `local name for ${name}`,
      );
      if (!localName.equals(nameBytes)) {
        throw new ZipError("CORRUPT", `Local header name mismatch for ${name}`);
      }
      if (dataOffset + compressedSize > fileSize) {
        throw new ZipError("TRUNCATED", `Truncated data for ZIP entry ${name}`);
      }
      if (dataOffset + compressedSize > cdOffset) {
        throw new ZipError(
          "CORRUPT",
          `ZIP entry data overlaps the central directory: ${name}`,
        );
      }

      entries.push({
        path: name,
        rawName: nameBytes.toString("utf8"),
        method,
        flags,
        crc32: crc >>> 0,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        dataOffset,
        isDirectory: false,
        isSymlink: false,
        externalAttributes,
        mtime: dosDateTimeToDate(dosTime, dosDate),
      });
      cursor = nextCursor;
    }

    if (cursor !== central.length) {
      throw new ZipError("CORRUPT", "ZIP central directory contains unexpected trailing data");
    }

    keepHandle = true;
    return new OpenedZipArchive(filePath, fileSize, entries, limits, handle);
  } catch (error) {
    if (!keepHandle) await handle.close().catch(() => undefined);
    if (error instanceof ZipError) throw error;
    throw new ZipError(
      "INVALID_ZIP",
      `Failed to read ZIP archive: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Extract every regular entry of a ZIP archive into `destRoot` using streaming
 * writes. The reader has already rejected symlinks, traversal paths and unsafe
 * names; `destRoot` should be a fresh directory (e.g. mkdtemp).
 */
export async function extractZipToDirectory(
  zipPath: string,
  destRoot: string,
  options: { limits?: ZipLimits } = {},
): Promise<{ entries: number; bytes: number }> {
  const archive = await openZip(zipPath, { limits: options.limits });
  const root = path.resolve(destRoot);
  await fs.mkdir(root, { recursive: true });
  let entries = 0;
  let bytes = 0;
  try {
    for (const entry of archive.entries) {
      if (entry.isDirectory) continue;
      const dest = path.resolve(root, ...entry.path.split("/"));
      if (dest === root || !dest.startsWith(`${root}${path.sep}`)) {
        throw new ZipError("UNSAFE_PATH", `Unsafe ZIP entry path: ${entry.path}`);
      }
      bytes += await archive.extractEntry(entry, dest);
      entries += 1;
    }
    return { entries, bytes };
  } finally {
    await archive.close();
  }
}
