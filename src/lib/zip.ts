import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createDeflateRaw } from "node:zlib";

/**
 * Small dependency-free ZIP writer.
 *
 * - UTF-8 file names (general purpose bit 11)
 * - Store or raw-DEFLATE entries
 * - Data descriptors (bit 3) so files can be streamed straight from disk
 *   without buffering the whole file in memory
 * - CRC32 + central directory + EOCD
 *
 * ZIP64 writing is intentionally not implemented: archives must stay below
 * 4 GiB and 65,535 entries, which is ample for book exports and workspace
 * backups. Oversized entries / archives and entry-count overflows are rejected
 * with a clear error and the partial archive is removed instead of silently
 * emitting a corrupt ZIP32 file. (The reader in `unzip.ts` supports ZIP64.)
 */

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const DATA_DESCRIPTOR_SIG = 0x08074b50;
const CENTRAL_DIRECTORY_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const VERSION_NEEDED = 20;
const FLAG_UTF8 = 0x0800;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const MAX_UINT32 = 0xffffffff;
const MAX_ENTRIES = 0xffff;
const ZIP64_WRITER_ERROR = "ZIP64 is not supported by the backup writer";
const READ_CHUNK_SIZE = 256 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Incrementally update a CRC32 checksum with more bytes. */
export function crc32Update(crc: number, data: Uint8Array): number {
  let c = (crc ^ MAX_UINT32) >>> 0;
  for (let i = 0; i < data.length; i += 1) {
    c = (CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  }
  return (c ^ MAX_UINT32) >>> 0;
}

export function crc32(data: Uint8Array): number {
  return crc32Update(0, data);
}

/** Extensions that are already compressed; storing them avoids wasted CPU. */
const STORE_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".zip",
  ".epub",
  ".mobi",
  ".azw3",
  ".mp3",
  ".m4a",
  ".ogg",
  ".wav",
  ".mp4",
  ".webm",
  ".mov",
]);

export function shouldStoreEntry(name: string): boolean {
  const ext = path.extname(name).toLowerCase();
  return STORE_EXTENSIONS.has(ext);
}

function dosDateTime(date: Date): { time: number; date: number } {
  const valid = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, valid.getFullYear()));
  const time =
    (valid.getHours() << 11) | (valid.getMinutes() << 5) | Math.floor(valid.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((valid.getMonth() + 1) << 5) | valid.getDate();
  return { time: time & 0xffff, date: day & 0xffff };
}

function validateEntryName(name: string): Buffer {
  const value = String(name ?? "");
  if (!value) throw new Error("ZIP entry name is required");
  if (value.includes("\0") || value.includes("\\")) {
    throw new Error(`Unsafe ZIP entry name: ${value}`);
  }
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) {
    throw new Error(`ZIP entry name must be relative: ${value}`);
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Unsafe ZIP entry name: ${value}`);
  }
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length > 0xffff) throw new Error("ZIP entry name is too long");
  return buffer;
}

export interface ZipAddOptions {
  /** Modification time recorded in the ZIP headers. */
  mtime?: Date;
  /** true = deflate, false = store, undefined = auto (store already-compressed types). */
  compress?: boolean;
}

export interface ZipFileAddOptions extends ZipAddOptions {
  /**
   * When true, a file that disappears or fails to read is rolled back cleanly
   * and skipped (returns false) instead of failing the whole archive. Useful
   * for backups running while the server is handling writes.
   */
  ignoreErrors?: boolean;
}

interface ZipEntryMeta {
  nameBuffer: Buffer;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export class ZipWriter {
  private readonly handle: FileHandle;
  private readonly outputPath: string;
  private offset = 0;
  private entries: ZipEntryMeta[] = [];
  private finalized = false;

  private constructor(handle: FileHandle, outputPath: string) {
    this.handle = handle;
    this.outputPath = outputPath;
  }

  static async create(outputPath: string): Promise<ZipWriter> {
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const handle = await fs.open(outputPath, "w");
    return new ZipWriter(handle, outputPath);
  }

  private async writeAll(buffer: Buffer): Promise<void> {
    if (this.offset + buffer.length > MAX_UINT32) {
      throw new Error(`ZIP archive exceeds 4 GiB limit (${ZIP64_WRITER_ERROR})`);
    }
    let written = 0;
    while (written < buffer.length) {
      const { bytesWritten } = await this.handle.write(
        buffer,
        written,
        buffer.length - written,
        this.offset,
      );
      if (bytesWritten <= 0) throw new Error("Failed to write ZIP archive");
      written += bytesWritten;
      this.offset += bytesWritten;
    }
  }

  private buildLocalHeader(
    nameBuffer: Buffer,
    method: number,
    time: number,
    date: number,
    sizes?: { crc: number; compressed: number; uncompressed: number },
  ): Buffer {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    header.writeUInt16LE(VERSION_NEEDED, 4);
    header.writeUInt16LE(sizes ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DATA_DESCRIPTOR, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(sizes?.crc ?? 0, 14);
    header.writeUInt32LE(sizes?.compressed ?? 0, 18);
    header.writeUInt32LE(sizes?.uncompressed ?? 0, 22);
    header.writeUInt16LE(nameBuffer.length, 26);
    header.writeUInt16LE(0, 28); // extra length
    return header;
  }

  private buildDataDescriptor(crc: number, compressedSize: number, uncompressedSize: number): Buffer {
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(DATA_DESCRIPTOR_SIG, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressedSize >>> 0, 8);
    descriptor.writeUInt32LE(uncompressedSize >>> 0, 12);
    return descriptor;
  }

  private ensureCanAddEntry(): void {
    if (this.entries.length >= MAX_ENTRIES) {
      throw new Error(
        `Too many entries for ZIP archive (max ${MAX_ENTRIES}; ${ZIP64_WRITER_ERROR})`,
      );
    }
  }

  /** Add an in-memory entry. */
  async addBuffer(
    name: string,
    data: Buffer | Uint8Array,
    options: ZipAddOptions & { sizesInLocalHeader?: boolean } = {},
  ): Promise<void> {
    if (this.finalized) throw new Error("ZIP archive is already finalized");
    const nameBuffer = validateEntryName(name);
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (raw.length > MAX_UINT32) {
      throw new Error(`Entry too large for ZIP: ${name} (${ZIP64_WRITER_ERROR})`);
    }
    this.ensureCanAddEntry();

    const wantDeflate = options.compress ?? !shouldStoreEntry(name);
    let method = METHOD_STORE;
    let payload = raw;
    if (wantDeflate && raw.length >= 64) {
      const deflated = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const stream = createDeflateRaw({ level: 6 });
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(Buffer.concat(chunks)));
        stream.end(raw);
      });
      if (deflated.length < raw.length) {
        method = METHOD_DEFLATE;
        payload = deflated;
      }
    }

    const crc = crc32(raw);
    const { time, date } = dosDateTime(options.mtime ?? new Date());
    const localHeaderOffset = this.offset;
    const sizes = options.sizesInLocalHeader
      ? { crc, compressed: payload.length, uncompressed: raw.length }
      : undefined;
    const entryBytes = 30 + nameBuffer.length + payload.length + (sizes ? 0 : 16);
    if (localHeaderOffset + entryBytes > MAX_UINT32) {
      throw new Error(`ZIP archive exceeds 4 GiB limit (${ZIP64_WRITER_ERROR})`);
    }
    await this.writeAll(this.buildLocalHeader(nameBuffer, method, time, date, sizes));
    await this.writeAll(nameBuffer);
    if (payload.length > 0) await this.writeAll(payload);
    if (!sizes) await this.writeAll(this.buildDataDescriptor(crc, payload.length, raw.length));

    this.entries.push({
      nameBuffer,
      flags: sizes ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DATA_DESCRIPTOR,
      method,
      time,
      date,
      crc,
      compressedSize: payload.length,
      uncompressedSize: raw.length,
      localHeaderOffset,
    });
  }

  /**
   * Stream a file from disk into the archive without loading it into memory.
   * Returns true when the entry was added, false when it was skipped due to
   * `ignoreErrors` (missing / unreadable / vanished mid-read).
   */
  async addFile(name: string, filePath: string, options: ZipFileAddOptions = {}): Promise<boolean> {
    if (this.finalized) throw new Error("ZIP archive is already finalized");
    const nameBuffer = validateEntryName(name);
    this.ensureCanAddEntry();
    const ignoreErrors = options.ignoreErrors === true;

    let source: FileHandle;
    try {
      source = await fs.open(filePath, "r");
    } catch (error) {
      if (ignoreErrors) return false;
      throw error;
    }

    let started = false;
    const entryStart = this.offset;
    try {
      const stat = await source.stat();
      if (!stat.isFile()) {
        await source.close().catch(() => undefined);
        if (ignoreErrors) return false;
        throw new Error(`Not a regular file: ${filePath}`);
      }
      if (stat.size > MAX_UINT32) {
        throw new Error(`Entry too large for ZIP: ${name} (${ZIP64_WRITER_ERROR})`);
      }
      if (this.offset + 30 + nameBuffer.length + stat.size + 16 > MAX_UINT32) {
        throw new Error(`ZIP archive exceeds 4 GiB limit (${ZIP64_WRITER_ERROR})`);
      }

      const wantDeflate = (options.compress ?? !shouldStoreEntry(name)) && stat.size > 0;
      const method = wantDeflate ? METHOD_DEFLATE : METHOD_STORE;
      const { time, date } = dosDateTime(options.mtime ?? stat.mtime);
      const localHeaderOffset = this.offset;

      await this.writeAll(this.buildLocalHeader(nameBuffer, method, time, date));
      await this.writeAll(nameBuffer);
      started = true;

      let crc = 0;
      let uncompressedSize = 0;
      let compressedSize = 0;

      const readStream = source.createReadStream({
        autoClose: false,
        highWaterMark: READ_CHUNK_SIZE,
      });
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          crc = crc32Update(crc, chunk);
          uncompressedSize += chunk.length;
          callback(null, chunk);
        },
      });
      const sink = new Writable({
        write: (chunk: Buffer, _encoding, callback) => {
          this.writeAll(chunk).then(
            () => {
              compressedSize += chunk.length;
              callback();
            },
            (error) => callback(error instanceof Error ? error : new Error(String(error))),
          );
        },
      });

      const streams: Array<NodeJS.ReadableStream | NodeJS.WritableStream> = [readStream, counter];
      if (wantDeflate) streams.push(createDeflateRaw({ level: 6 }));
      streams.push(sink);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (pipeline as any)(...streams);

      if (uncompressedSize > MAX_UINT32 || compressedSize > MAX_UINT32) {
        throw new Error(`Entry too large for ZIP: ${name} (${ZIP64_WRITER_ERROR})`);
      }
      await this.writeAll(
        this.buildDataDescriptor(crc, compressedSize, uncompressedSize),
      );
      this.entries.push({
        nameBuffer,
        flags: FLAG_UTF8 | FLAG_DATA_DESCRIPTOR,
        method,
        time,
        date,
        crc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      return true;
    } catch (error) {
      if (ignoreErrors) {
        // Roll the archive back to before this entry so the ZIP stays valid.
        if (started) {
          await this.handle.truncate(entryStart).catch(() => undefined);
          this.offset = entryStart;
        }
        return false;
      }
      throw error;
    } finally {
      await source.close().catch(() => undefined);
    }
  }

  /** Write the central directory and end-of-central-directory record. */
  async close(): Promise<void> {
    if (this.finalized) return;
    if (this.entries.length > MAX_ENTRIES) {
      await this.abort();
      throw new Error(
        `Too many entries for ZIP archive (max ${MAX_ENTRIES}; ${ZIP64_WRITER_ERROR})`,
      );
    }
    this.finalized = true;
    try {
    const centralStart = this.offset;
    for (const entry of this.entries) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(CENTRAL_DIRECTORY_SIG, 0);
      header.writeUInt16LE(VERSION_NEEDED, 4); // version made by
      header.writeUInt16LE(VERSION_NEEDED, 6); // version needed
      header.writeUInt16LE(entry.flags, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(entry.time, 12);
      header.writeUInt16LE(entry.date, 14);
      header.writeUInt32LE(entry.crc >>> 0, 16);
      header.writeUInt32LE(entry.compressedSize >>> 0, 20);
      header.writeUInt32LE(entry.uncompressedSize >>> 0, 24);
      header.writeUInt16LE(entry.nameBuffer.length, 28);
      header.writeUInt16LE(0, 30); // extra length
      header.writeUInt16LE(0, 32); // comment length
      header.writeUInt16LE(0, 34); // disk number start
      header.writeUInt16LE(0, 36); // internal attributes
      header.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attributes
      header.writeUInt32LE(entry.localHeaderOffset >>> 0, 42);
      await this.writeAll(header);
      await this.writeAll(entry.nameBuffer);
    }
    const centralSize = this.offset - centralStart;
    if (centralStart > MAX_UINT32 || centralSize > MAX_UINT32) {
      throw new Error(`ZIP archive exceeds 4 GiB limit (${ZIP64_WRITER_ERROR})`);
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(EOCD_SIG, 0);
    eocd.writeUInt16LE(0, 4); // disk number
    eocd.writeUInt16LE(0, 6); // central directory disk
    eocd.writeUInt16LE(this.entries.length, 8);
    eocd.writeUInt16LE(this.entries.length, 10);
    eocd.writeUInt32LE(centralSize >>> 0, 12);
    eocd.writeUInt32LE(centralStart >>> 0, 16);
    eocd.writeUInt16LE(0, 20); // comment length
    await this.writeAll(eocd);
    await this.handle.close();
    } catch (error) {
      await this.handle.close().catch(() => undefined);
      await fs.rm(this.outputPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Close the handle without writing a valid central directory (error path). */
  async abort(): Promise<void> {
    if (this.finalized) return;
    this.finalized = true;
    await this.handle.close().catch(() => undefined);
    await fs.rm(this.outputPath, { force: true }).catch(() => undefined);
  }
}
