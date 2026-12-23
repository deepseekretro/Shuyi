import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { crc32, ZipWriter } from "@/lib/zip";
import {
  DEFAULT_ZIP_LIMITS,
  ZipError,
  extractZipToDirectory,
  openZip,
} from "@/lib/unzip";
import {
  RestoreError,
  maxRestoreBytes,
  normalizeRestoreConflict,
  restoreBackupArchive,
  restoreErrorStatus,
} from "@/lib/restore";
import { createBackupArchive } from "@/lib/backup";
import { TRANSLATIONS_DIR, withBookLock } from "@/lib/translations";
import {
  UPLOADS_DIR,
  deleteUpload,
  extractUploadText,
  saveUpload,
} from "@/lib/uploads";
import { POST as restoreRoute } from "@/pages/api/backup/restore";
import {
  GET as backupGet,
  HEAD as backupHead,
} from "@/pages/api/backup";
import {
  GET as mcpGet,
  POST as mcpPost,
} from "@/pages/api/mcp";

async function withTempDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function expectZipError(fn, code) {
  return assert.rejects(fn, (error) => {
    assert.ok(error instanceof ZipError, `expected ZipError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

function expectRestoreError(fn, code) {
  return assert.rejects(fn, (error) => {
    assert.ok(error instanceof RestoreError, `expected RestoreError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

/**
 * Small raw ZIP builder used to craft edge cases that ZipWriter refuses to
 * emit (unsafe names, duplicates, symlinks, encrypted entries, bad CRCs,
 * ZIP64 records, ...).
 */
function buildRawZip(entries, options = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let usedZip64 = false;

  for (const spec of entries) {
    const nameBuf = Buffer.isBuffer(spec.name) ? spec.name : Buffer.from(spec.name, "utf8");
    const data = spec.data ?? Buffer.alloc(0);
    const method = spec.method ?? 0;
    const flags = spec.flags ?? 0x0800;
    const useDataDescriptor = spec.dataDescriptor === true || (flags & 0x0008) !== 0;
    let payload;
    if (spec.compressed) payload = spec.compressed;
    else if (method === 0) payload = data;
    else if (method === 8) payload = deflateRawSync(data);
    else payload = data;
    const compressedSize = spec.compressedSize ?? payload.length;
    const uncompressedSize = spec.uncompressedSize ?? data.length;
    const crc = spec.crc ?? crc32(data);
    const externalAttributes = spec.externalAttributes ?? 0;
    const localOffset = spec.localHeaderOffset ?? offset;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(spec.localSignature ?? 0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(spec.localMethod ?? method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x21, 12);
    localHeader.writeUInt32LE(useDataDescriptor ? 0 : crc >>> 0, 14);
    localHeader.writeUInt32LE(useDataDescriptor ? 0 : compressedSize >>> 0, 18);
    localHeader.writeUInt32LE(useDataDescriptor ? 0 : uncompressedSize >>> 0, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const localPayload = [localHeader, nameBuf, payload];
    if (useDataDescriptor) {
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc >>> 0, 4);
      descriptor.writeUInt32LE(compressedSize >>> 0, 8);
      descriptor.writeUInt32LE(uncompressedSize >>> 0, 12);
      localPayload.push(descriptor);
    }
    const local = Buffer.concat(localPayload);
    localParts.push(local);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x21, 14);
    centralHeader.writeUInt32LE(crc >>> 0, 16);

    let extra = Buffer.alloc(0);
    let centralCompressed = compressedSize;
    let centralUncompressed = uncompressedSize;
    let centralOffset = localOffset;
    if (spec.zip64) {
      usedZip64 = true;
      centralCompressed = 0xffffffff;
      centralUncompressed = 0xffffffff;
      centralOffset = 0xffffffff;
      const zip64Extra = Buffer.alloc(4 + 24);
      zip64Extra.writeUInt16LE(0x0001, 0);
      zip64Extra.writeUInt16LE(24, 2);
      zip64Extra.writeBigUInt64LE(BigInt(uncompressedSize), 4);
      zip64Extra.writeBigUInt64LE(BigInt(compressedSize), 12);
      zip64Extra.writeBigUInt64LE(BigInt(localOffset), 20);
      extra = zip64Extra;
    }
    centralHeader.writeUInt32LE(centralCompressed >>> 0, 20);
    centralHeader.writeUInt32LE(centralUncompressed >>> 0, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(extra.length, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(spec.diskStart ?? 0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttributes >>> 0, 38);
    centralHeader.writeUInt32LE(centralOffset >>> 0, 42);
    centralParts.push(centralHeader, nameBuf, extra);

    offset += local.length;
  }

  const centralOffset = offset;
  const central = Buffer.concat(centralParts);
  const comment = Buffer.from(options.comment ?? "", "utf8");
  const useZip64 = options.zip64 === true || usedZip64;

  if (useZip64) {
    const eocd64Offset = centralOffset + central.length;
    const eocd64 = Buffer.alloc(56);
    eocd64.writeUInt32LE(0x06064b50, 0);
    eocd64.writeBigUInt64LE(44n, 4);
    eocd64.writeUInt16LE(45, 12);
    eocd64.writeUInt16LE(45, 14);
    eocd64.writeUInt32LE(0, 16);
    eocd64.writeUInt32LE(0, 20);
    eocd64.writeBigUInt64LE(BigInt(entries.length), 24);
    eocd64.writeBigUInt64LE(BigInt(entries.length), 32);
    eocd64.writeBigUInt64LE(BigInt(central.length), 40);
    eocd64.writeBigUInt64LE(BigInt(centralOffset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeUInt32LE(0, 4);
    locator.writeBigUInt64LE(BigInt(eocd64Offset), 8);
    locator.writeUInt32LE(1, 16);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(options.diskNumber ?? 0, 4);
    eocd.writeUInt16LE(options.cdStartDisk ?? 0, 6);
    eocd.writeUInt16LE(options.entriesOnDisk ?? entries.length, 8);
    eocd.writeUInt16LE(options.totalEntries ?? entries.length, 10);
    eocd.writeUInt32LE(options.centralSize ?? 0xffffffff, 12);
    eocd.writeUInt32LE(options.centralOffset ?? 0xffffffff, 16);
    eocd.writeUInt16LE(comment.length, 20);
    return Buffer.concat([...localParts, central, eocd64, locator, eocd, comment]);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.diskNumber ?? 0, 4);
  eocd.writeUInt16LE(options.cdStartDisk ?? 0, 6);
  const count = options.totalEntries ?? entries.length;
  eocd.writeUInt16LE(options.entriesOnDisk ?? count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(options.centralSize ?? central.length, 12);
  eocd.writeUInt32LE(options.centralOffset ?? centralOffset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...localParts, central, eocd, comment]);
}

async function writeRawZip(dir, name, entriesOrBuffer, options) {
  const filePath = path.join(dir, name);
  const buffer = Buffer.isBuffer(entriesOrBuffer)
    ? entriesOrBuffer
    : buildRawZip(entriesOrBuffer, options);
  await fs.writeFile(filePath, buffer);
  return filePath;
}

async function writeZipFile(filePath, files) {
  const writer = await ZipWriter.create(filePath);
  try {
    for (const [name, data] of files) {
      await writer.addBuffer(name, Buffer.isBuffer(data) ? data : Buffer.from(data));
    }
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => undefined);
    throw error;
  }
}

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeBook(root, id, options = {}) {
  const dir = path.join(root, id);
  await writeJson(path.join(dir, "book.json"), {
    id,
    uploadId: id,
    sourceName: "demo.epub",
    sourceType: "epub",
    title: options.title ?? `Book ${id}`,
  });
  const chapter = options.chapter ?? `# Chapter ${id}\n译文内容\n`;
  await fs.mkdir(path.join(dir, "chapters"), { recursive: true });
  await fs.writeFile(path.join(dir, "chapters", "0001.md"), chapter, "utf8");
  await writeJson(path.join(dir, "glossary.json"), {
    terms: [{ source: "Shuyi", target: "书译" }],
  });
  await fs.mkdir(path.join(dir, "images"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "images", "img-0001.bin"),
    Buffer.isBuffer(options.image) ? options.image : Buffer.from([0, 1, 2, 3, 250, 251]),
  );
}

let backupCounter = 0;

async function createFixtureBackup(workDir, spec = {}) {
  const sourceRoot = await fs.mkdtemp(path.join(workDir, "source-"));
  const translationsDir = path.join(sourceRoot, "translations");
  const uploadsDir = path.join(sourceRoot, "uploads");
  await fs.mkdir(translationsDir, { recursive: true });
  await fs.mkdir(uploadsDir, { recursive: true });
  for (const book of spec.books ?? []) {
    await writeBook(translationsDir, book.id, book);
  }
  for (const upload of spec.uploads ?? []) {
    const storedName = `${upload.id}__${upload.name}`;
    const filePath = path.join(uploadsDir, storedName);
    await fs.writeFile(
      filePath,
      Buffer.isBuffer(upload.data) ? upload.data : Buffer.from(upload.data ?? ""),
    );
    if (upload.mtime) {
      await fs.utimes(filePath, upload.mtime, upload.mtime);
    }
  }
  const archive = await createBackupArchive({
    translationsDir,
    uploadsDir,
    includeUploads: spec.includeUploads !== false,
    now: spec.now ?? new Date("2026-02-03T04:05:06.000Z"),
  });
  try {
    backupCounter += 1;
    const archivePath = path.join(workDir, `fixture-backup-${backupCounter}.zip`);
    await fs.copyFile(archive.filePath, archivePath);
    return { archivePath, manifest: archive.manifest };
  } finally {
    await archive.cleanup();
  }
}

async function makeTarget(workDir) {
  const root = await fs.mkdtemp(path.join(workDir, "target-"));
  const translationsDir = path.join(root, "translations");
  const uploadsDir = path.join(root, "uploads");
  await fs.mkdir(translationsDir, { recursive: true });
  await fs.mkdir(uploadsDir, { recursive: true });
  return { root, translationsDir, uploadsDir };
}

async function leftoverRestoreDirs(root) {
  return (await fs.readdir(root)).filter((name) => name.startsWith(".shuyi-restore-"));
}

let craftedCounter = 0;

async function buildCraftedBackup(workDir, spec = {}) {
  const files = [];
  const books = spec.books ?? {};
  for (const [id, bookFiles] of Object.entries(books)) {
    for (const [relative, content] of Object.entries(bookFiles)) {
      files.push([`translations/${id}/${relative}`, content]);
    }
  }
  for (const [storedName, content] of Object.entries(spec.uploads ?? {})) {
    files.push([`uploads/${storedName}`, content]);
  }
  if (spec.uploadsJson !== undefined) {
    files.push([
      "uploads.json",
      typeof spec.uploadsJson === "string"
        ? spec.uploadsJson
        : JSON.stringify(spec.uploadsJson),
    ]);
  }
  for (const [name, content] of spec.extraFiles ?? []) {
    files.push([name, content]);
  }
  const payloadCount = files.length;
  if (spec.manifest !== null) {
    const manifest =
      spec.manifest === undefined
        ? {
            version: 1,
            createdAt: "2026-02-03T04:05:06.000Z",
            books: spec.booksCount ?? Object.keys(books).length,
            files: spec.filesCount ?? payloadCount,
            includesUploads:
              spec.includesUploads ??
              Boolean(spec.uploadsJson || Object.keys(spec.uploads ?? {}).length > 0),
          }
        : spec.manifest;
    files.push(["manifest.json", typeof manifest === "string" ? manifest : JSON.stringify(manifest)]);
  }
  craftedCounter += 1;
  const archivePath = path.join(workDir, `crafted-${craftedCounter}.zip`);
  await writeZipFile(archivePath, files);
  return archivePath;
}

const BOOK_A = "a00000000001";
const BOOK_B = "a00000000002";
const BOOK_C = "a00000000003";
const UPLOAD_A = "b00000000001";
const UPLOAD_B = "b00000000002";
const UPLOAD_C = "b00000000003";
const FIXED_MTIME = new Date("2026-01-15T10:00:00.000Z");

// ---------------------------------------------------------------------------
// ZIP reader
// ---------------------------------------------------------------------------

test("openZip reads store, deflate, data descriptors, UTF-8 names and plain archives", async () => {
  await withTempDir("shuyi-unzip-roundtrip-", async (dir) => {
    const fromWriter = path.join(dir, "writer.zip");
    const bigText = "你好，世界！hello zip\n".repeat(300);
    const binary = Buffer.from([0, 1, 2, 3, 255, 254, 0x50, 0x4b]);
    await writeZipFile(fromWriter, [
      ["中文/说明.txt", bigText],
      ["empty.txt", ""],
      ["dir/doc.bin", binary],
    ]);

    const archive = await openZip(fromWriter);
    try {
      assert.deepEqual(
        archive.entries.map((entry) => entry.path),
        ["中文/说明.txt", "empty.txt", "dir/doc.bin"],
      );
      for (const entry of archive.entries) {
        assert.ok((entry.flags & 0x0800) !== 0, `UTF-8 flag set for ${entry.path}`);
        assert.ok((entry.flags & 0x0008) !== 0, `data descriptor flag set for ${entry.path}`);
      }
      const byPath = Object.fromEntries(archive.entries.map((entry) => [entry.path, entry]));
      assert.equal(byPath["中文/说明.txt"].method, 8);
      assert.equal(byPath["empty.txt"].method, 0);
      assert.equal(byPath["dir/doc.bin"].method, 0);
      assert.equal((await archive.readEntry(byPath["中文/说明.txt"])).toString("utf8"), bigText);
      assert.deepEqual(await archive.readEntry(byPath["dir/doc.bin"]), binary);
      assert.equal((await archive.readEntry(byPath["empty.txt"])).length, 0);
    } finally {
      await archive.close();
    }

    const extractedRoot = path.join(dir, "extracted");
    const extracted = await extractZipToDirectory(fromWriter, extractedRoot);
    assert.deepEqual(extracted, {
      entries: 3,
      bytes: Buffer.byteLength(bigText) + binary.length,
    });
    assert.equal(await fs.readFile(path.join(extractedRoot, "中文", "说明.txt"), "utf8"), bigText);
    assert.deepEqual(await fs.readFile(path.join(extractedRoot, "dir", "doc.bin")), binary);

    // Plain archives without data descriptors (flags = 0) and with a comment.
    const plain = await writeRawZip(
      dir,
      "plain.zip",
      [
        { name: "store.txt", data: Buffer.from("stored"), method: 0, flags: 0x0800 },
        {
          name: "deflate.txt",
          data: Buffer.from("deflated ".repeat(100)),
          method: 8,
          flags: 0x0800,
        },
      ],
      { comment: "hello comment" },
    );
    const plainArchive = await openZip(plain);
    try {
      assert.deepEqual(plainArchive.entries.map((entry) => entry.method).sort(), [0, 8]);
      assert.equal((await plainArchive.readEntry(plainArchive.entries[0])).toString("utf8"), "stored");
      assert.equal(
        (await plainArchive.readEntry(plainArchive.entries[1])).toString("utf8"),
        "deflated ".repeat(100),
      );
    } finally {
      await plainArchive.close();
    }
  });
});

test("openZip reads ZIP64 archives (EOCD64, locator and ZIP64 extra fields)", async () => {
  await withTempDir("shuyi-unzip-zip64-", async (dir) => {
    const zipPath = await writeRawZip(dir, "zip64.zip", [
      {
        name: "docs/中文.txt",
        data: Buffer.from("zip64 payload"),
        method: 8,
        flags: 0x0800,
        zip64: true,
      },
      {
        name: "raw.bin",
        data: Buffer.from("zip64 stored entry"),
        method: 0,
        flags: 0x0800,
        zip64: true,
      },
    ]);
    const archive = await openZip(zipPath);
    try {
      assert.deepEqual(archive.entries.map((entry) => entry.path), ["docs/中文.txt", "raw.bin"]);
      assert.equal((await archive.readEntry(archive.entries[0])).toString("utf8"), "zip64 payload");
      assert.equal(
        (await archive.readEntry(archive.entries[1])).toString("utf8"),
        "zip64 stored entry",
      );
    } finally {
      await archive.close();
    }
  });
});

test("openZip rejects unsafe paths, duplicates, symlinks and special files", async () => {
  await withTempDir("shuyi-unzip-safety-", async (dir) => {
    const badNames = [
      "/etc/passwd",
      "../escape.txt",
      "a/../../escape.txt",
      "a\\b.txt",
      "a\0b.txt",
      "C:/Windows/win.ini",
      "./a.txt",
      "a/./b.txt",
      "a//b.txt",
      "",
    ];
    for (let index = 0; index < badNames.length; index += 1) {
      const name = badNames[index];
      const zipPath = await writeRawZip(dir, `bad-${index}.zip`, [
        { name: index === badNames.length - 1 ? Buffer.alloc(0) : name, data: Buffer.from("x") },
      ]);
      await expectZipError(() => openZip(zipPath), "UNSAFE_PATH");
    }

    // Non-UTF-8 names are rejected instead of being silently mangled.
    const nonUtf8 = await writeRawZip(dir, "non-utf8.zip", [
      { name: Buffer.from([0xff, 0xfe, 0x41]), data: Buffer.from("x") },
    ]);
    await expectZipError(() => openZip(nonUtf8), "CORRUPT");

    // Duplicate entry paths (including directory/file collisions).
    const duplicate = await writeRawZip(dir, "duplicate.zip", [
      { name: "same.txt", data: Buffer.from("one") },
      { name: "same.txt", data: Buffer.from("two") },
    ]);
    await expectZipError(() => openZip(duplicate), "UNSAFE_PATH");

    const duplicateDirFile = await writeRawZip(dir, "duplicate-dir.zip", [
      { name: "book/", data: Buffer.alloc(0), flags: 0x0800 },
      { name: "book", data: Buffer.from("file") },
    ]);
    await expectZipError(() => openZip(duplicateDirFile), "UNSAFE_PATH");

    // Symlink (S_IFLNK) and special file (FIFO) entries.
    const symlink = await writeRawZip(dir, "symlink.zip", [
      {
        name: "translations/a/book.json",
        data: Buffer.from("/etc/passwd"),
        externalAttributes: (0o120777 << 16) >>> 0,
      },
    ]);
    await expectZipError(() => openZip(symlink), "UNSAFE_PATH");

    const fifo = await writeRawZip(dir, "fifo.zip", [
      {
        name: "pipe",
        data: Buffer.from(""),
        externalAttributes: (0o010644 << 16) >>> 0,
      },
    ]);
    await expectZipError(() => openZip(fifo), "UNSAFE_PATH");

    // Directories are allowed but do not appear as extractable entries.
    const directories = await writeRawZip(dir, "dirs.zip", [
      { name: "dir/", data: Buffer.alloc(0), externalAttributes: (0o040755 << 16) >>> 0 },
      { name: "dir/a.txt", data: Buffer.from("a") },
    ]);
    const dirArchive = await openZip(directories);
    try {
      assert.deepEqual(dirArchive.entries.map((entry) => entry.path), ["dir/a.txt"]);
    } finally {
      await dirArchive.close();
    }

    // extractZipToDirectory never writes outside its destination.
    const traversal = await writeRawZip(dir, "traversal.zip", [
      { name: "../escape.txt", data: Buffer.from("evil") },
    ]);
    const dest = path.join(dir, "dest");
    await expectZipError(() => extractZipToDirectory(traversal, dest), "UNSAFE_PATH");
    await assert.rejects(() => fs.access(path.join(dir, "escape.txt")));
  });
});

test("openZip rejects encrypted, unsupported-method and multi-disk archives", async () => {
  await withTempDir("shuyi-unzip-unsupported-", async (dir) => {
    const encrypted = await writeRawZip(dir, "encrypted.zip", [
      { name: "secret.txt", data: Buffer.from("secret"), flags: 0x0801 },
    ]);
    await expectZipError(() => openZip(encrypted), "ENCRYPTED");

    const strongEncrypted = await writeRawZip(dir, "strong.zip", [
      { name: "secret.txt", data: Buffer.from("secret"), flags: 0x0841 },
    ]);
    await expectZipError(() => openZip(strongEncrypted), "ENCRYPTED");

    const unsupported = await writeRawZip(dir, "bzip2.zip", [
      { name: "data.txt", data: Buffer.from("data"), method: 12, compressed: Buffer.from("x") },
    ]);
    await expectZipError(() => openZip(unsupported), "UNSUPPORTED");

    const multiDisk = await writeRawZip(
      dir,
      "multidisk.zip",
      [{ name: "a.txt", data: Buffer.from("a") }],
      { diskNumber: 1 },
    );
    await expectZipError(() => openZip(multiDisk), "UNSUPPORTED");

    const entryDisk = await writeRawZip(dir, "entry-disk.zip", [
      { name: "a.txt", data: Buffer.from("a"), diskStart: 1 },
    ]);
    await expectZipError(() => openZip(entryDisk), "UNSUPPORTED");
  });
});

test("openZip detects empty, truncated and corrupt archives", async () => {
  await withTempDir("shuyi-unzip-corrupt-", async (dir) => {
    const empty = path.join(dir, "empty.zip");
    await fs.writeFile(empty, Buffer.alloc(0));
    await expectZipError(() => openZip(empty), "TRUNCATED");

    const tiny = path.join(dir, "tiny.zip");
    await fs.writeFile(tiny, Buffer.from("PK\x03\x04tiny"));
    await expectZipError(() => openZip(tiny), "TRUNCATED");

    const good = buildRawZip([{ name: "a.txt", data: Buffer.from("hello") }]);
    const truncated = await writeRawZip(dir, "truncated.zip", good.subarray(0, good.length - 10));
    await expectZipError(() => openZip(truncated), "TRUNCATED");

    // Corrupt central directory signature.
    const badCentral = Buffer.from(good);
    const eocdPos = badCentral.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cdOffset = badCentral.readUInt32LE(eocdPos + 16);
    badCentral.writeUInt32LE(0xdeadbeef, cdOffset);
    const badCentralPath = await writeRawZip(dir, "bad-central.zip", badCentral);
    await expectZipError(() => openZip(badCentralPath), "CORRUPT");

    // Corrupt local file header signature.
    const badLocal = Buffer.from(good);
    badLocal.writeUInt32LE(0xdeadbeef, 0);
    const badLocalPath = await writeRawZip(dir, "bad-local.zip", badLocal);
    await expectZipError(() => openZip(badLocalPath), "CORRUPT");

    // Local header name must match the central directory.
    const mismatchedName = buildRawZip([
      { name: "a.txt", data: Buffer.from("hello") },
      { name: "b.txt", data: Buffer.from("world") },
    ]);
    const centralB = mismatchedName.indexOf(Buffer.from("b.txt"));
    mismatchedName.write("c.txt", centralB);
    const mismatchPath = await writeRawZip(dir, "mismatch-local.zip", mismatchedName);
    await expectZipError(() => openZip(mismatchPath), "CORRUPT");

    // Declared sizes larger than the actual file.
    const clipped = buildRawZip([{ name: "a.txt", data: Buffer.from("hello") }]);
    const clippedEocd = clipped.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    clipped.writeUInt32LE(clipped.readUInt32LE(clippedEocd + 12) + 500, clippedEocd + 12);
    const clippedPath = await writeRawZip(dir, "clipped.zip", clipped);
    await expectZipError(() => openZip(clippedPath), "TRUNCATED");
  });
});

test("openZip verifies CRC32/sizes and catches corrupt deflate streams", async () => {
  await withTempDir("shuyi-unzip-crc-", async (dir) => {
    const data = Buffer.from("crc check payload\n".repeat(20));
    const badCrc = await writeRawZip(dir, "bad-crc.zip", [
      { name: "a.txt", data, crc: crc32(data) ^ 0xffffffff },
    ]);
    const archive = await openZip(badCrc);
    try {
      await expectZipError(() => archive.readEntry(archive.entries[0]), "CRC_MISMATCH");
      const dest = path.join(dir, "out.txt");
      await expectZipError(() => archive.extractEntry(archive.entries[0], dest), "CRC_MISMATCH");
      await assert.rejects(() => fs.access(dest));
    } finally {
      await archive.close();
    }

    // Deflate stream that inflates to more than its declared size.
    const expanded = Buffer.alloc(64 * 1024, 0x41);
    const lying = await writeRawZip(dir, "lying-size.zip", [
      {
        name: "bomb.txt",
        data: expanded,
        method: 8,
        compressed: deflateRawSync(expanded),
        uncompressedSize: 100,
        crc: crc32(expanded),
      },
    ]);
    const lyingArchive = await openZip(lying);
    try {
      await expectZipError(() => lyingArchive.readEntry(lyingArchive.entries[0]), "LIMIT_EXCEEDED");
    } finally {
      await lyingArchive.close();
    }

    // Corrupt DEFLATE bytes fail cleanly.
    const corruptDeflate = await writeRawZip(dir, "corrupt-deflate.zip", [
      {
        name: "broken.txt",
        method: 8,
        compressed: Buffer.from("this is not deflate data"),
        uncompressedSize: 500,
        crc: 1234,
      },
    ]);
    const corruptArchive = await openZip(corruptDeflate);
    try {
      await expectZipError(() => corruptArchive.readEntry(corruptArchive.entries[0]), "CORRUPT");
    } finally {
      await corruptArchive.close();
    }
  });
});

test("openZip enforces entry, total, ratio and per-read size limits", async () => {
  await withTempDir("shuyi-unzip-limits-", async (dir) => {
    const twoEntries = await writeRawZip(dir, "two.zip", [
      { name: "a.txt", data: Buffer.alloc(800, 0x61) },
      { name: "b.txt", data: Buffer.alloc(800, 0x62) },
    ]);
    await expectZipError(() => openZip(twoEntries, { limits: { maxEntries: 1 } }), "LIMIT_EXCEEDED");
    await expectZipError(
      () => openZip(twoEntries, { limits: { maxEntryUncompressedBytes: 700 } }),
      "LIMIT_EXCEEDED",
    );
    await expectZipError(
      () => openZip(twoEntries, { limits: { maxTotalUncompressedBytes: 1500 } }),
      "LIMIT_EXCEEDED",
    );

    const allowed = await openZip(twoEntries, { limits: { maxTotalUncompressedBytes: 1600 } });
    try {
      assert.equal(allowed.entries.length, 2);
      await expectZipError(
        () => allowed.readEntry(allowed.entries[0], { maxBytes: 100 }),
        "LIMIT_EXCEEDED",
      );
      await expectZipError(
        () => allowed.extractEntry(allowed.entries[0], path.join(dir, "x"), { maxBytes: 100 }),
        "LIMIT_EXCEEDED",
      );
    } finally {
      await allowed.close();
    }

    const zeros = Buffer.alloc(4 * 1024 * 1024);
    const bomb = await writeRawZip(dir, "ratio.zip", [
      { name: "zeros.bin", data: zeros, method: 8 },
    ]);
    await expectZipError(
      () => openZip(bomb, { limits: { maxCompressionRatio: 20, maxRatioGraceBytes: 1024 } }),
      "LIMIT_EXCEEDED",
    );
    // The default ratio limit rejects this bomb; with an explicit generous limit
    // the entry is readable and size-checked.
    await expectZipError(() => openZip(bomb), "LIMIT_EXCEEDED");
    const bombArchive = await openZip(bomb, { limits: { maxCompressionRatio: 5000 } });
    try {
      assert.equal(bombArchive.entries[0].uncompressedSize, zeros.length);
      assert.equal((await bombArchive.readEntry(bombArchive.entries[0])).length, zeros.length);
    } finally {
      await bombArchive.close();
    }

    assert.ok(DEFAULT_ZIP_LIMITS.maxEntries > 0);
    assert.ok(DEFAULT_ZIP_LIMITS.maxEntryUncompressedBytes >= 1024 * 1024 * 1024);
  });
});

test("extractUploadText reads DOCX documents through the pure-JS ZIP reader", async () => {
  await withTempDir("shuyi-docx-reader-", async (dir) => {
    const docxPath = path.join(dir, "sample.docx");
    await writeZipFile(docxPath, [
      [
        "word/document.xml",
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Hello &amp; 世界</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>',
      ],
      ["[Content_Types].xml", "<Types/>"],
    ]);
    const data = await fs.readFile(docxPath);
    const record = await saveUpload({ filename: `reader-test-${randomUUID().slice(0, 8)}.docx`, data });
    try {
      const extracted = await extractUploadText(record);
      assert.ok(extracted);
      assert.equal(extracted.source, "docx");
      assert.ok(extracted.text.includes("Hello & 世界"));
      assert.ok(extracted.text.includes("第二段"));
    } finally {
      await deleteUpload(record.id);
    }
  });
});

// ---------------------------------------------------------------------------
// Restore service
// ---------------------------------------------------------------------------

test("backup -> restore roundtrips books and uploads and cleans staging directories", async () => {
  await withTempDir("shuyi-restore-roundtrip-", async (workDir) => {
    const chapterA = "# 第一章\n这是译文。\n";
    const imageA = Buffer.from([0, 1, 2, 3, 255, 240, 128]);
    const { archivePath, manifest } = await createFixtureBackup(workDir, {
      books: [
        { id: BOOK_A, chapter: chapterA, image: imageA },
        { id: BOOK_B, chapter: "# 第二章\n内容\n" },
      ],
      uploads: [
        { id: UPLOAD_A, name: "demo.epub", data: Buffer.from("epub-bytes-1"), mtime: FIXED_MTIME },
        { id: UPLOAD_B, name: "note.txt", data: Buffer.from("note-bytes"), mtime: FIXED_MTIME },
      ],
    });
    assert.equal(manifest.books, 2);
    assert.equal(manifest.files, 11);
    assert.equal(manifest.includesUploads, true);

    const target = await makeTarget(workDir);
    const archiveStat = await fs.stat(archivePath);
    const summary = await restoreBackupArchive(archivePath, {
      translationsDir: target.translationsDir,
      uploadsDir: target.uploadsDir,
    });

    assert.equal(summary.ok, true);
    assert.deepEqual(summary.manifest, manifest);
    assert.equal(summary.conflict, "skip");
    assert.equal(summary.restoredBooks, 2);
    assert.deepEqual(summary.restoredBookIds, [BOOK_A, BOOK_B]);
    assert.deepEqual(summary.skippedBookIds, []);
    assert.deepEqual(summary.overwrittenBookIds, []);
    assert.deepEqual(summary.skippedExisting, { books: [], uploads: [] });
    assert.equal(summary.overwrittenBooks, 0);
    assert.deepEqual(summary.restoredUploads, [`${UPLOAD_A}__demo.epub`, `${UPLOAD_B}__note.txt`]);
    assert.deepEqual(summary.skippedUploads, []);
    assert.deepEqual(summary.overwrittenUploads, []);
    assert.equal(summary.uploadFiles, 2);
    assert.equal(summary.uploadFilesRestored, 2);
    assert.equal(summary.uploadFilesSkipped, 0);
    assert.equal(summary.uploadFilesOverwritten, 0);
    assert.equal(summary.restoredFiles, 10); // 8 book files + 2 uploads
    let expectedBytes = 0;
    const verifyArchive = await openZip(archivePath);
    try {
      for (const entry of verifyArchive.entries) {
        if (entry.path === "manifest.json" || entry.path === "uploads.json") continue;
        expectedBytes += (await verifyArchive.readEntry(entry)).length;
      }
    } finally {
      await verifyArchive.close();
    }
    assert.equal(summary.bytesExtracted, expectedBytes);
    assert.equal(summary.archiveSize, archiveStat.size);
    assert.ok(summary.durationMs >= 0);
    assert.deepEqual(summary.warnings, []);

    assert.deepEqual(
      summary.uploadsMetadata.map((record) => record.storedName),
      [`${UPLOAD_A}__demo.epub`, `${UPLOAD_B}__note.txt`],
    );
    const epubMeta = summary.uploadsMetadata[0];
    assert.equal(epubMeta.id, UPLOAD_A);
    assert.equal(epubMeta.name, "demo.epub");
    assert.equal(epubMeta.size, 12);
    assert.equal(epubMeta.mime, "application/epub+zip");
    assert.equal(epubMeta.extension, ".epub");
    assert.equal(epubMeta.uploadedAt, FIXED_MTIME.toISOString());

    assert.equal(
      await fs.readFile(path.join(target.translationsDir, BOOK_A, "chapters", "0001.md"), "utf8"),
      chapterA,
    );
    assert.deepEqual(
      await fs.readFile(path.join(target.translationsDir, BOOK_A, "images", "img-0001.bin")),
      imageA,
    );
    assert.equal(
      JSON.parse(
        await fs.readFile(path.join(target.translationsDir, BOOK_B, "book.json"), "utf8"),
      ).id,
      BOOK_B,
    );
    assert.deepEqual(
      await fs.readFile(path.join(target.uploadsDir, `${UPLOAD_A}__demo.epub`)),
      Buffer.from("epub-bytes-1"),
    );
    assert.equal(
      await fs.readFile(path.join(target.uploadsDir, `${UPLOAD_B}__note.txt`), "utf8"),
      "note-bytes",
    );
    // uploads.json is metadata-only and must not be dropped into uploads/.
    assert.deepEqual((await fs.readdir(target.uploadsDir)).sort(), [
      `${UPLOAD_A}__demo.epub`,
      `${UPLOAD_B}__note.txt`,
    ]);
    assert.deepEqual(await leftoverRestoreDirs(target.root), []);
  });
});

test("restore accepts missing uploads and warns about dangling uploads.json records", async () => {
  await withTempDir("shuyi-restore-missing-uploads-", async (workDir) => {
    const { archivePath } = await createFixtureBackup(workDir, {
      books: [{ id: BOOK_A }],
      uploads: [],
      includeUploads: true,
    });
    const target = await makeTarget(workDir);
    const summary = await restoreBackupArchive(archivePath, {
      translationsDir: target.translationsDir,
      uploadsDir: target.uploadsDir,
    });
    assert.equal(summary.restoredBooks, 1);
    assert.equal(summary.uploadFiles, 0);
    assert.ok(summary.warnings.some((warning) => /no upload files/i.test(warning)));

    const missingId = "b00000000099";
    const dangling = await buildCraftedBackup(workDir, {
      books: {
        [BOOK_B]: {
          "book.json": JSON.stringify({ id: BOOK_B }),
          "chapters/0001.md": "chapter",
        },
      },
      uploads: {},
      uploadsJson: {
        version: 1,
        createdAt: "2026-02-03T04:05:06.000Z",
        count: 1,
        uploads: [
          {
            id: missingId,
            name: "missing.txt",
            storedName: `${missingId}__missing.txt`,
            size: 5,
            mime: "text/plain; charset=utf-8",
            uploadedAt: FIXED_MTIME.toISOString(),
            extension: ".txt",
          },
        ],
      },
      includesUploads: true,
    });
    const target2 = await makeTarget(workDir);
    const summary2 = await restoreBackupArchive(dangling, {
      translationsDir: target2.translationsDir,
      uploadsDir: target2.uploadsDir,
    });
    assert.equal(summary2.restoredBooks, 1);
    assert.equal(summary2.uploadFiles, 0);
    assert.ok(
      summary2.warnings.some((warning) => warning.includes(`uploads.json references a missing upload file: ${missingId}__missing.txt`)),
    );
    assert.deepEqual(await fs.readdir(target2.uploadsDir), []);
    assert.deepEqual(summary2.uploadsMetadata, []);
  });
});

test("restore conflict skip keeps existing data and restores missing books/uploads", async () => {
  await withTempDir("shuyi-restore-skip-", async (workDir) => {
    const { archivePath } = await createFixtureBackup(workDir, {
      books: [
        { id: BOOK_A, chapter: "NEW A\n" },
        { id: BOOK_B, chapter: "NEW B\n" },
      ],
      uploads: [
        { id: UPLOAD_A, name: "demo.epub", data: Buffer.from("new upload bytes"), mtime: FIXED_MTIME },
        { id: UPLOAD_B, name: "note.txt", data: Buffer.from("new note"), mtime: FIXED_MTIME },
      ],
    });
    const target = await makeTarget(workDir);
    const unrelatedBook = "f00000000001";
    const unrelatedUpload = "f00000000002__keep.txt";
    await fs.mkdir(path.join(target.translationsDir, BOOK_A, "chapters"), { recursive: true });
    await writeJson(path.join(target.translationsDir, BOOK_A, "book.json"), { id: BOOK_A });
    await fs.writeFile(path.join(target.translationsDir, BOOK_A, "chapters", "0001.md"), "OLD A\n");
    await fs.writeFile(path.join(target.translationsDir, BOOK_A, "old-only.txt"), "old extra");
    await writeBook(target.translationsDir, unrelatedBook, { chapter: "UNRELATED\n" });
    await fs.writeFile(path.join(target.uploadsDir, `${UPLOAD_A}__demo.epub`), "old upload");
    await fs.writeFile(path.join(target.uploadsDir, unrelatedUpload), "keep me");
    const oldMtime = new Date("2025-05-05T05:05:05.000Z");
    await fs.utimes(path.join(target.uploadsDir, `${UPLOAD_A}__demo.epub`), oldMtime, oldMtime);

    const summary = await restoreBackupArchive(archivePath, {
      translationsDir: target.translationsDir,
      uploadsDir: target.uploadsDir,
      conflict: "skip",
    });
    assert.deepEqual(summary.restoredBookIds, [BOOK_B]);
    assert.deepEqual(summary.skippedBookIds, [BOOK_A]);
    assert.deepEqual(summary.overwrittenBookIds, []);
    assert.deepEqual(summary.skippedExisting.books, [BOOK_A]);
    assert.deepEqual(summary.restoredUploads, [`${UPLOAD_B}__note.txt`]);
    assert.deepEqual(summary.skippedUploads, [`${UPLOAD_A}__demo.epub`]);
    assert.deepEqual(summary.skippedExisting.uploads, [`${UPLOAD_A}__demo.epub`]);
    assert.equal(summary.uploadFiles, 1);
    assert.equal(summary.uploadFilesSkipped, 1);
    assert.equal(summary.restoredFiles, 5); // 4 files for BOOK_B + 1 upload
    assert.equal(
      await fs.readFile(path.join(target.translationsDir, BOOK_A, "chapters", "0001.md"), "utf8"),
      "OLD A\n",
    );
    assert.equal(
      await fs.readFile(path.join(target.translationsDir, BOOK_A, "old-only.txt"), "utf8"),
      "old extra",
    );
    assert.equal(
      await fs.readFile(path.join(target.translationsDir, unrelatedBook, "chapters", "0001.md"), "utf8"),
      "UNRELATED\n",
    );
    assert.equal(
      await fs.readFile(path.join(target.translationsDir, BOOK_B, "chapters", "0001.md"), "utf8"),
      "NEW B\n",
    );
    assert.equal(
      await fs.readFile(path.join(target.uploadsDir, `${UPLOAD_A}__demo.epub`), "utf8"),
      "old upload",
    );
    assert.equal(
      await fs.readFile(path.join(target.uploadsDir, `${UPLOAD_B}__note.txt`), "utf8"),
      "new note",
    );
    assert.equal(
      await fs.readFile(path.join(target.uploadsDir, unrelatedUpload), "utf8"),
      "keep me",
    );
    // Skipped upload keeps its live metadata, not the archive metadata.
    const skippedMeta = summary.uploadsMetadata.find((record) => record.storedName === `${UPLOAD_A}__demo.epub`);
    assert.equal(skippedMeta.size, "old upload".length);
    assert.equal(skippedMeta.uploadedAt, oldMtime.toISOString());
    const unrelatedMeta = summary.uploadsMetadata.find((record) => record.storedName === unrelatedUpload);
    assert.equal(unrelatedMeta.size, "keep me".length);
  });
});

test("restore conflict overwrite swaps book folders and overwrites uploads safely", async () => {
  await withTempDir("shuyi-restore-overwrite-", async (workDir) => {
    const { archivePath } = await createFixtureBackup(workDir, {
      books: [
        { id: BOOK_A, chapter: "NEW A\n" },
        { id: BOOK_B, chapter: "NEW B\n" },
      ],
      uploads: [
        { id: UPLOAD_A, name: "demo.epub", data: Buffer.from("new upload bytes"), mtime: FIXED_MTIME },
        { id: UPLOAD_B, name: "note.txt", data: Buffer.from("new note"), mtime: FIXED_MTIME },
      ],
    });
    const target = await makeTarget(workDir);
    const unrelatedBook = "f00000000011";
    const unrelatedUpload = "f00000000012__keep.txt";
    await fs.mkdir(path.join(target.translationsDir, BOOK_A, "chapters"), { recursive: true });
    await writeJson(path.join(target.translationsDir, BOOK_A, "book.json"), { id: BOOK_A });
    await fs.writeFile(path.join(target.translationsDir, BOOK_A, "chapters", "0001.md"), "OLD A\n");
    await fs.writeFile(path.join(target.translationsDir, BOOK_A, "old-only.txt"), "old extra");
    await writeBook(target.translationsDir, BOOK_B, { chapter: "OLD B\n" });
    await writeBook(target.translationsDir, unrelatedBook, { chapter: "UNRELATED\n" });
    await fs.writeFile(path.join(target.uploadsDir, `${UPLOAD_A}__demo.epub`), "old upload");
    await fs.writeFile(path.join(target.uploadsDir, `${UPLOAD_B}__note.txt`), "old note");
    await fs.writeFile(path.join(target.uploadsDir, unrelatedUpload), "keep me");

    const summary = await restoreBackupArchive(archivePath, {
      translationsDir: target.translationsDir,
      uploadsDir: target.uploadsDir,
      conflict: "overwrite",
    });
    assert.equal(summary.conflict, "overwrite");
    assert.deepEqual(summary.restoredBookIds, [BOOK_A, BOOK_B]);
    assert.deepEqual(summary.overwrittenBookIds, [BOOK_A, BOOK_B]);
    assert.deepEqual(summary.overwritten.books, [BOOK_A, BOOK_B]);
    assert.deepEqual(summary.skippedBookIds, []);
    assert.equal(summary.overwrittenBooks, 2);
    assert.deepEqual(summary.restoredUploads, [`${UPLOAD_A}__demo.epub`, `${UPLOAD_B}__note.txt`]);
    assert.deepEqual(summary.overwrittenUploads, [`${UPLOAD_A}__demo.epub`, `${UPLOAD_B}__note.txt`]);
    assert.deepEqual(summary.overwritten.uploads, [`${UPLOAD_A}__demo.epub`, `${UPLOAD_B}__note.txt`]);
    assert.equal(summary.uploadFilesOverwritten, 2);
    assert.equal(summary.restoredFiles, 10);

    assert.equal(
      await fs.readFile(path.join(target.translationsDir, BOOK_A, "chapters", "0001.md"), "utf8"),
      "NEW A\n",
    );
    // Book folder was swapped, not merged: old files disappear.
    await assert.rejects(() => fs.access(path.join(target.translationsDir, BOOK_A, "old-only.txt")));
    assert.equal(
      await fs.readFile(path.join(target.translationsDir, BOOK_B, "chapters", "0001.md"), "utf8"),
      "NEW B\n",
    );
    assert.equal(
      await fs.readFile(path.join(target.translationsDir, unrelatedBook, "chapters", "0001.md"), "utf8"),
      "UNRELATED\n",
    );
    assert.equal(
      await fs.readFile(path.join(target.uploadsDir, `${UPLOAD_A}__demo.epub`), "utf8"),
      "new upload bytes",
    );
    assert.equal(
      await fs.readFile(path.join(target.uploadsDir, `${UPLOAD_B}__note.txt`), "utf8"),
      "new note",
    );
    assert.equal(
      await fs.readFile(path.join(target.uploadsDir, unrelatedUpload), "utf8"),
      "keep me",
    );
    // Archive metadata (including uploadedAt) wins for overwritten uploads.
    const overwrittenMeta = summary.uploadsMetadata.find((record) => record.storedName === `${UPLOAD_A}__demo.epub`);
    assert.equal(overwrittenMeta.size, "new upload bytes".length);
    assert.equal(overwrittenMeta.uploadedAt, FIXED_MTIME.toISOString());
    assert.deepEqual(await leftoverRestoreDirs(target.root), []);
  });
});

test("restore validates manifest, layout, book folders and upload metadata before applying", async () => {
  await withTempDir("shuyi-restore-validation-", async (workDir) => {
    const target = await makeTarget(workDir);
    const run = (archivePath) =>
      restoreBackupArchive(archivePath, {
        translationsDir: target.translationsDir,
        uploadsDir: target.uploadsDir,
      });
    const validBookFiles = (id) => ({
      "book.json": JSON.stringify({ id }),
      "chapters/0001.md": "chapter",
    });
    const baseManifest = {
      version: 1,
      createdAt: "2026-02-03T04:05:06.000Z",
      books: 1,
      files: 2,
      includesUploads: false,
    };

    // Missing manifest / invalid manifest fields.
    await expectRestoreError(run(await buildCraftedBackup(workDir, { manifest: null })), "INVALID_MANIFEST");
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          manifest: { ...baseManifest, version: 2 },
        }),
      ),
      "INVALID_MANIFEST",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          manifest: { ...baseManifest, createdAt: "not-a-date" },
        }),
      ),
      "INVALID_MANIFEST",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          manifest: { ...baseManifest, files: 99 },
        }),
      ),
      "INVALID_MANIFEST",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          manifest: { ...baseManifest, books: 2 },
        }),
      ),
      "INVALID_MANIFEST",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          manifest: { ...baseManifest, includesUploads: "yes" },
        }),
      ),
      "INVALID_MANIFEST",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          manifest: "{broken json",
        }),
      ),
      "INVALID_ARCHIVE",
    );

    // Layout allow-list.
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          extraFiles: [["unexpected.txt", "nope"]],
        }),
      ),
      "INVALID_ARCHIVE",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { notabook: validBookFiles("notabook") },
        }),
      ),
      "INVALID_BOOK",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: { "chapters/0001.md": "no book.json" } },
        }),
      ),
      "INVALID_BOOK",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: {
            [BOOK_A]: {
              "book.json": JSON.stringify({ id: BOOK_B }),
              "chapters/0001.md": "wrong id",
            },
          },
        }),
      ),
      "INVALID_BOOK",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: { "book.json": "{bad", "chapters/0001.md": "x" } },
        }),
      ),
      "INVALID_BOOK",
    );

    // Upload validation.
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          uploads: { [`${UPLOAD_A}__nested`]: "x", "sub/nested.txt": "y" },
        }),
      ),
      "INVALID_UPLOAD",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          uploads: { "plain.txt": "x" },
        }),
      ),
      "INVALID_UPLOAD",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          uploads: { [`${UPLOAD_A}__note.txt`]: "hello" },
          uploadsJson: {
            version: 1,
            createdAt: "2026-02-03T04:05:06.000Z",
            count: 1,
            uploads: [
              {
                id: UPLOAD_A,
                name: "note.txt",
                storedName: `${UPLOAD_A}__note.txt`,
                size: 999,
                mime: "text/plain",
                uploadedAt: FIXED_MTIME.toISOString(),
                extension: ".txt",
              },
            ],
          },
        }),
      ),
      "INVALID_UPLOAD",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          uploads: { [`${UPLOAD_A}__note.txt`]: "hello" },
          uploadsJson: {
            version: 1,
            createdAt: "2026-02-03T04:05:06.000Z",
            count: 2,
            uploads: [],
          },
        }),
      ),
      "INVALID_UPLOAD",
    );
    await expectRestoreError(
      run(
        await buildCraftedBackup(workDir, {
          books: { [BOOK_A]: validBookFiles(BOOK_A) },
          uploadsJson: { version: 99, createdAt: "2026-02-03T04:05:06.000Z", count: 0, uploads: [] },
        }),
      ),
      "INVALID_UPLOAD",
    );

    // Path traversal / symlink archives are rejected by the ZIP reader.
    const traversal = await writeRawZip(workDir, "traversal-backup.zip", [
      { name: `translations/${BOOK_A}/../../escape.txt`, data: Buffer.from("evil") },
    ]);
    await expectZipError(() => openZip(traversal), "UNSAFE_PATH");
    await expectZipError(() => run(traversal), "UNSAFE_PATH");
    await assert.rejects(() => fs.access(path.join(target.root, "escape.txt")));

    // Nothing was applied by any rejected restore.
    assert.deepEqual(await fs.readdir(target.translationsDir), []);
    assert.deepEqual(await fs.readdir(target.uploadsDir), []);
    assert.deepEqual(await leftoverRestoreDirs(target.root), []);
  });
});

test("restore skips transient entries and stray root files with warnings", async () => {
  await withTempDir("shuyi-restore-transient-", async (workDir) => {
    const archivePath = await buildCraftedBackup(workDir, {
      books: {
        [BOOK_A]: {
          "book.json": JSON.stringify({ id: BOOK_A }),
          "chapters/0001.md": "chapter",
          "chapters/draft.tmp": "tmp",
          ".upload-1.part": "partial",
        },
      },
      uploads: {
        ".upload-abc.part": "partial upload",
        ".mcp-uploads/session/chunk-000.part": "chunk",
      },
      extraFiles: [["translations/notes.txt", "stray notes"]],
      includesUploads: true,
      filesCount: 7, // 4 book entries + 2 upload entries + 1 stray
    });
    const target = await makeTarget(workDir);
    const summary = await restoreBackupArchive(archivePath, {
      translationsDir: target.translationsDir,
      uploadsDir: target.uploadsDir,
    });
    assert.deepEqual(summary.restoredBookIds, [BOOK_A]);
    assert.equal(summary.restoredFiles, 2);
    assert.equal(summary.uploadFiles, 0);
    assert.ok(summary.warnings.some((w) => w.includes("translations/notes.txt")));
    assert.ok(summary.warnings.some((w) => w.includes("chapters/draft.tmp")));
    assert.ok(summary.warnings.some((w) => w.includes(".upload-1.part")));
    assert.ok(summary.warnings.some((w) => w.includes(".upload-abc.part")));
    assert.ok(summary.warnings.some((w) => w.includes(".mcp-uploads/session/chunk-000.part")));

    const bookFiles = (await fs.readdir(path.join(target.translationsDir, BOOK_A))).sort();
    assert.deepEqual(bookFiles, ["book.json", "chapters"]);
    assert.deepEqual(
      (await fs.readdir(path.join(target.translationsDir, BOOK_A, "chapters"))).sort(),
      ["0001.md"],
    );
    await assert.rejects(() => fs.access(path.join(target.translationsDir, "notes.txt")));
    assert.deepEqual(await fs.readdir(target.uploadsDir), []);
  });
});

test("restore rolls back applied books when a later apply step fails and cleans staging dirs", async () => {
  await withTempDir("shuyi-restore-rollback-", async (workDir) => {
    const { archivePath } = await createFixtureBackup(workDir, {
      books: [
        { id: BOOK_A, chapter: "NEW A\n" },
        { id: BOOK_B, chapter: "NEW B\n" },
      ],
      uploads: [{ id: UPLOAD_A, name: "demo.epub", data: Buffer.from("upload") }],
    });
    const target = await makeTarget(workDir);
    // Pre-existing books that will be overwritten and then rolled back.
    await fs.mkdir(path.join(target.translationsDir, BOOK_A, "chapters"), { recursive: true });
    await writeJson(path.join(target.translationsDir, BOOK_A, "book.json"), { id: BOOK_A });
    await fs.writeFile(path.join(target.translationsDir, BOOK_A, "chapters", "0001.md"), "OLD A\n");
    await fs.mkdir(path.join(target.translationsDir, BOOK_B, "chapters"), { recursive: true });
    await writeJson(path.join(target.translationsDir, BOOK_B, "book.json"), { id: BOOK_B });
    await fs.writeFile(path.join(target.translationsDir, BOOK_B, "chapters", "0001.md"), "OLD B\n");
    const unrelatedBook = "f00000000021";
    await writeBook(target.translationsDir, unrelatedBook, { chapter: "UNRELATED\n" });

    // Make uploadsDir a regular file so the upload-apply step fails after books swapped.
    const brokenUploadsDir = path.join(target.root, "uploads-is-a-file");
    await fs.writeFile(brokenUploadsDir, "not a directory");

    await assert.rejects(
      () =>
        restoreBackupArchive(archivePath, {
          translationsDir: target.translationsDir,
          uploadsDir: brokenUploadsDir,
          conflict: "overwrite",
        }),
      (error) => {
        assert.ok(error instanceof RestoreError, `unexpected error: ${error?.name}`);
        assert.equal(error.code, "INVALID_ARCHIVE");
        return true;
      },
    );

    assert.equal(
      await fs.readFile(path.join(target.translationsDir, BOOK_A, "chapters", "0001.md"), "utf8"),
      "OLD A\n",
    );
    assert.equal(
      await fs.readFile(path.join(target.translationsDir, BOOK_B, "chapters", "0001.md"), "utf8"),
      "OLD B\n",
    );
    await assert.rejects(() => fs.access(path.join(target.translationsDir, BOOK_A, "glossary.json")));
    await assert.rejects(() => fs.access(path.join(target.translationsDir, BOOK_A, "images")));
    assert.equal(
      await fs.readFile(path.join(target.translationsDir, unrelatedBook, "chapters", "0001.md"), "utf8"),
      "UNRELATED\n",
    );
    assert.equal(await fs.readFile(brokenUploadsDir, "utf8"), "not a directory");
    assert.deepEqual(await leftoverRestoreDirs(target.root), []);
  });
});

test("withBookLock serializes operations on the same book", async () => {
  const events = [];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const first = withBookLock("a10000000001", async () => {
    events.push("a-start");
    await sleep(20);
    events.push("a-end");
  });
  const second = withBookLock("a10000000001", async () => {
    events.push("b-start");
    await sleep(5);
    events.push("b-end");
  });
  const other = withBookLock("a10000000002", async () => {
    events.push("c");
  });
  await Promise.all([first, second, other]);
  assert.ok(events.indexOf("a-end") < events.indexOf("b-start"));
  assert.ok(events.indexOf("b-end") < events.length);
  assert.ok(events.includes("c"));
});

// ---------------------------------------------------------------------------
// HTTP restore endpoint + backup GET/HEAD
// ---------------------------------------------------------------------------

test("POST /api/backup/restore supports multipart, raw ZIP and JSON uploadId with conflict policies", async () => {
  await withTempDir("shuyi-http-restore-", async (workDir) => {
    const bookA = "d00000000001";
    const bookB = "d00000000002";
    const uploadA = "d00000000003";
    const uploadB = "d00000000004";
    const restoredBookDirs = [bookA, bookB];
    const createdUploads = [`${uploadA}__demo.epub`, `${uploadB}__note.txt`];
    const archive = await createFixtureBackup(workDir, {
      books: [
        { id: bookA, chapter: "HTTP NEW A\n" },
        { id: bookB, chapter: "HTTP NEW B\n" },
      ],
      uploads: [
        { id: uploadA, name: "demo.epub", data: Buffer.from("http epub"), mtime: FIXED_MTIME },
        { id: uploadB, name: "note.txt", data: Buffer.from("http note"), mtime: FIXED_MTIME },
      ],
    });
    const archiveBytes = await fs.readFile(archive.archivePath);
    try {
      // Multipart upload with conflict in a form field.
      const form = new FormData();
      form.append("file", new Blob([archiveBytes], { type: "application/zip" }), "backup.zip");
      form.append("conflict", "skip");
      const multipartResponse = await restoreRoute({
        request: new Request("http://localhost/api/backup/restore", {
          method: "POST",
          body: form,
        }),
      });
      assert.equal(multipartResponse.status, 200);
      const first = await multipartResponse.json();
      assert.equal(first.ok, true);
      assert.equal(first.conflict, "skip");
      assert.deepEqual(first.restoredBookIds, [bookA, bookB]);
      assert.equal(first.uploadFiles, 2);
      assert.equal(
        await fs.readFile(path.join(TRANSLATIONS_DIR, bookA, "chapters", "0001.md"), "utf8"),
        "HTTP NEW A\n",
      );
      assert.equal(await fs.readFile(path.join(UPLOADS_DIR, `${uploadA}__demo.epub`), "utf8"), "http epub");

      // Mutate restored content, then restore via raw application/zip with conflict=overwrite.
      await fs.writeFile(path.join(TRANSLATIONS_DIR, bookA, "chapters", "0001.md"), "MUTATED\n");
      await fs.writeFile(path.join(UPLOADS_DIR, `${uploadA}__demo.epub`), "mutated upload");
      const rawResponse = await restoreRoute({
        request: new Request("http://localhost/api/backup/restore?conflict=overwrite", {
          method: "POST",
          headers: { "content-type": "application/zip" },
          body: archiveBytes,
        }),
      });
      assert.equal(rawResponse.status, 200);
      const second = await rawResponse.json();
      assert.equal(second.ok, true);
      assert.equal(second.conflict, "overwrite");
      assert.deepEqual(second.overwrittenBookIds, [bookA, bookB]);
      assert.equal(second.overwrittenBooks, 2);
      assert.deepEqual(second.overwrittenUploads, [`${uploadA}__demo.epub`, `${uploadB}__note.txt`]);
      assert.equal(
        await fs.readFile(path.join(TRANSLATIONS_DIR, bookA, "chapters", "0001.md"), "utf8"),
        "HTTP NEW A\n",
      );
      assert.equal(await fs.readFile(path.join(UPLOADS_DIR, `${uploadA}__demo.epub`), "utf8"), "http epub");

      // Restore from an existing upload via JSON { uploadId }.
      const uploadId = "d00000000005";
      const uploadedName = `${uploadId}__stored-backup.zip`;
      createdUploads.push(uploadedName);
      await fs.copyFile(archive.archivePath, path.join(UPLOADS_DIR, uploadedName));
      const jsonResponse = await restoreRoute({
        request: new Request("http://localhost/api/backup/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ uploadId, conflict: "skip" }),
        }),
      });
      assert.equal(jsonResponse.status, 200);
      const third = await jsonResponse.json();
      assert.equal(third.ok, true);
      assert.deepEqual(third.skippedBookIds, [bookA, bookB]);
      assert.deepEqual(third.skippedUploads, [`${uploadA}__demo.epub`, `${uploadB}__note.txt`]);
      assert.equal(third.restoredBooks, 0);

      // GET / HEAD /api/backup still work alongside the nested restore route.
      const getResponse = await backupGet({
        request: new Request("http://localhost/api/backup?includeUploads=1"),
      });
      assert.equal(getResponse.status, 200);
      assert.equal(getResponse.headers.get("content-type"), "application/zip");
      const backupBytes = Buffer.from(await getResponse.arrayBuffer());
      assert.ok(backupBytes.length > 0);
      assert.equal(backupBytes.subarray(0, 2).toString("latin1"), "PK");

      const headResponse = await backupHead({
        request: new Request("http://localhost/api/backup", { method: "HEAD" }),
      });
      assert.equal(headResponse.status, 200);
      assert.equal(headResponse.headers.get("content-type"), "application/zip");
      assert.ok(Number(headResponse.headers.get("content-length")) > 0);
    } finally {
      await Promise.all(restoredBookDirs.map((id) => fs.rm(path.join(TRANSLATIONS_DIR, id), { recursive: true, force: true })));
      await Promise.all(createdUploads.map((name) => fs.rm(path.join(UPLOADS_DIR, name), { force: true })));
    }
  });
});

test("POST /api/backup/restore returns 400/404/413 and enforces LIBREGET_MAX_RESTORE_BYTES", async () => {
  await withTempDir("shuyi-http-errors-", async (workDir) => {
    const archive = await createFixtureBackup(workDir, {
      books: [{ id: "d10000000001" }],
      uploads: [],
      includeUploads: true,
    });
    const archiveBytes = await fs.readFile(archive.archivePath);
    const targetRoot = path.join(workDir, "target-root");
    await fs.mkdir(path.join(targetRoot, "translations"), { recursive: true });
    await fs.mkdir(path.join(targetRoot, "uploads"), { recursive: true });
    const post = (request) => restoreRoute({ request });

    // 400: unknown content type, malformed JSON, missing uploadId, invalid conflict.
    let response = await post(
      new Request("http://localhost/api/backup/restore", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "not a zip",
      }),
    );
    assert.equal(response.status, 400);

    response = await post(
      new Request("http://localhost/api/backup/restore", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      }),
    );
    assert.equal(response.status, 400);

    response = await post(
      new Request("http://localhost/api/backup/restore", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /uploadId/);

    response = await post(
      new Request("http://localhost/api/backup/restore?conflict=replace", {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: archiveBytes,
      }),
    );
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /conflict/i);

    // 400: invalid ZIP body and traversal ZIP; nothing escapes into targetRoot.
    response = await post(
      new Request("http://localhost/api/backup/restore", {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: Buffer.from("this is not a zip archive"),
      }),
    );
    assert.equal(response.status, 400);

    const traversalZip = buildRawZip([
      { name: "translations/d20000000001/../../escape.txt", data: Buffer.from("evil") },
    ]);
    response = await post(
      new Request("http://localhost/api/backup/restore", {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: traversalZip,
      }),
    );
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /unsafe/i);
    await assert.rejects(() => fs.access(path.join(targetRoot, "escape.txt")));

    // Invalid multipart body -> 400.
    response = await post(
      new Request("http://localhost/api/backup/restore", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=missing-body" },
        body: "--missing-body--\r\n",
      }),
    );
    assert.equal(response.status, 400);

    // 404: JSON uploadId not found.
    response = await post(
      new Request("http://localhost/api/backup/restore", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uploadId: "does-not-exist" }),
      }),
    );
    assert.equal(response.status, 404);
    assert.match((await response.json()).error, /not found/i);

    // 413: LIBREGET_MAX_RESTORE_BYTES applies to raw, multipart and JSON uploads.
    const previousLimit = process.env.LIBREGET_MAX_RESTORE_BYTES;
    const uploadId = "d10000000002";
    const uploadName = `${uploadId}__too-big.zip`;
    try {
      process.env.LIBREGET_MAX_RESTORE_BYTES = "100";
      assert.equal(maxRestoreBytes(), 100);

      response = await post(
        new Request("http://localhost/api/backup/restore", {
          method: "POST",
          headers: { "content-type": "application/zip" },
          body: archiveBytes,
        }),
      );
      assert.equal(response.status, 413);
      assert.match((await response.json()).error, /too large/i);

      const form = new FormData();
      form.append("file", new Blob([archiveBytes], { type: "application/zip" }), "backup.zip");
      response = await post(
        new Request("http://localhost/api/backup/restore", { method: "POST", body: form }),
      );
      assert.equal(response.status, 413);

      await fs.copyFile(archive.archivePath, path.join(UPLOADS_DIR, uploadName));
      response = await post(
        new Request("http://localhost/api/backup/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ uploadId }),
        }),
      );
      assert.equal(response.status, 413);
    } finally {
      if (previousLimit === undefined) delete process.env.LIBREGET_MAX_RESTORE_BYTES;
      else process.env.LIBREGET_MAX_RESTORE_BYTES = previousLimit;
      await fs.rm(path.join(UPLOADS_DIR, uploadName), { force: true });
    }

    assert.equal(restoreErrorStatus(new RestoreError("INVALID_MANIFEST", "bad")), 400);
    assert.equal(restoreErrorStatus(new ZipError("LIMIT_EXCEEDED", "big")), 413);
    assert.equal(restoreErrorStatus(new ZipError("UNSAFE_PATH", "bad")), 400);
    assert.equal(restoreErrorStatus(new Error("boom")), 500);
    assert.equal(normalizeRestoreConflict(undefined), "skip");
    assert.equal(normalizeRestoreConflict("overwrite"), "overwrite");
    assert.throws(() => normalizeRestoreConflict("replace"), RestoreError);
  });
});

// ---------------------------------------------------------------------------
// MCP restore_backup
// ---------------------------------------------------------------------------

let rpcCounter = 0;

async function mcpRpc(method, params = {}) {
  const request = new Request("http://127.0.0.1:4336/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: (rpcCounter += 1), method, params }),
  });
  const response = await mcpPost({ request });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.result !== undefined, `MCP error: ${JSON.stringify(body.error)}`);
  return body.result;
}

async function mcpCallTool(name, args) {
  return mcpRpc("tools/call", { name, arguments: args });
}

function mcpText(result) {
  return (result.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

test("MCP restore_backup is documented and restores uploaded backup zips by id or stored name", async () => {
  await withTempDir("shuyi-mcp-restore-", async (workDir) => {
    const bookA = "e00000000001";
    const bookB = "e00000000002";
    const uploadA = "e00000000003";
    const restoredBookDirs = [bookA, bookB];
    const restoredUploadNames = [`${uploadA}__demo.epub`];
    const uploadedIds = [];

    const archive = await createFixtureBackup(workDir, {
      books: [
        { id: bookA, chapter: "MCP NEW A\n" },
        { id: bookB, chapter: "MCP NEW B\n" },
      ],
      uploads: [
        { id: uploadA, name: "demo.epub", data: Buffer.from("mcp epub"), mtime: FIXED_MTIME },
      ],
    });
    const archiveBytes = await fs.readFile(archive.archivePath);

    try {
      const serverInfo = await (await mcpGet()).json();
      assert.ok(serverInfo.tools.includes("restore_backup"));
      assert.ok(serverInfo.tools.includes("create_backup"));

      const init = await mcpRpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      });
      assert.match(init.instructions, /restore_backup/);
      assert.match(init.instructions, /\/api\/backup\/restore/);

      const listed = await mcpRpc("tools/list");
      const restoreTool = listed.tools.find((tool) => tool.name === "restore_backup");
      assert.ok(restoreTool);
      assert.equal(restoreTool.inputSchema.properties.conflict.enum.includes("skip"), true);
      assert.equal(restoreTool.inputSchema.properties.conflict.enum.includes("overwrite"), true);
      assert.ok(restoreTool.inputSchema.properties.uploadId);
      assert.match(restoreTool.description, /restore/i);
      const backupTool = listed.tools.find((tool) => tool.name === "create_backup");
      assert.match(backupTool.description, /restore_backup/);
      assert.match(backupTool.description, /\/api\/backup\/restore/);

      // Upload the backup ZIP through MCP upload_file (base64), then restore by upload id.
      const uploadedResult = await mcpCallTool("upload_file", {
        filename: "mcp-backup.zip",
        content_base64: archiveBytes.toString("base64"),
      });
      assert.notEqual(uploadedResult.isError, true, mcpText(uploadedResult));
      const uploaded = JSON.parse(mcpText(uploadedResult));
      uploadedIds.push(uploaded.file.id);
      assert.equal(uploaded.ok, true);

      const firstResult = await mcpCallTool("restore_backup", {
        uploadId: uploaded.file.id,
        conflict: "skip",
      });
      assert.notEqual(firstResult.isError, true, mcpText(firstResult));
      const first = JSON.parse(mcpText(firstResult));
      assert.equal(first.ok, true);
      assert.equal(first.conflict, "skip");
      assert.deepEqual(first.restoredBookIds, [bookA, bookB]);
      assert.equal(first.restoredBooks, 2);
      assert.equal(first.uploadFiles, 1);
      assert.equal(
        await fs.readFile(path.join(TRANSLATIONS_DIR, bookA, "chapters", "0001.md"), "utf8"),
        "MCP NEW A\n",
      );
      assert.equal(await fs.readFile(path.join(UPLOADS_DIR, `${uploadA}__demo.epub`), "utf8"), "mcp epub");

      // Overwrite by stored file name after mutation.
      await fs.writeFile(path.join(TRANSLATIONS_DIR, bookA, "chapters", "0001.md"), "MUTATED\n");
      const secondResult = await mcpCallTool("restore_backup", {
        uploadId: uploaded.file.storedName,
        conflict: "overwrite",
      });
      assert.notEqual(secondResult.isError, true, mcpText(secondResult));
      const second = JSON.parse(mcpText(secondResult));
      assert.equal(second.conflict, "overwrite");
      assert.deepEqual(second.overwrittenBookIds, [bookA, bookB]);
      assert.deepEqual(second.overwrittenUploads, [`${uploadA}__demo.epub`]);
      assert.equal(
        await fs.readFile(path.join(TRANSLATIONS_DIR, bookA, "chapters", "0001.md"), "utf8"),
        "MCP NEW A\n",
      );

      // Skip by original file name alias (filename), default conflict = skip.
      const thirdResult = await mcpCallTool("restore_backup", {
        filename: uploaded.file.name,
      });
      assert.notEqual(thirdResult.isError, true, mcpText(thirdResult));
      const third = JSON.parse(mcpText(thirdResult));
      assert.equal(third.conflict, "skip");
      assert.deepEqual(third.skippedBookIds, [bookA, bookB]);
      assert.deepEqual(third.skippedUploads, [`${uploadA}__demo.epub`]);

      // Argument and error handling.
      const missing = await mcpCallTool("restore_backup", {});
      assert.equal(missing.isError, true);
      assert.match(mcpText(missing), /uploadId/);

      const badConflict = await mcpCallTool("restore_backup", {
        uploadId: uploaded.file.id,
        conflict: "replace",
      });
      assert.equal(badConflict.isError, true);
      assert.match(mcpText(badConflict), /conflict/i);

      const notFound = await mcpCallTool("restore_backup", { uploadId: "no-such-upload" });
      assert.equal(notFound.isError, true);
      assert.match(mcpText(notFound), /not found/i);

      const badZipUpload = await mcpCallTool("upload_file", {
        filename: "not-a-backup.zip",
        content: "definitely not a zip file",
      });
      const badZipUploaded = JSON.parse(mcpText(badZipUpload));
      uploadedIds.push(badZipUploaded.file.id);
      const badRestore = await mcpCallTool("restore_backup", {
        uploadId: badZipUploaded.file.id,
      });
      assert.equal(badRestore.isError, true);
      assert.match(mcpText(badRestore), /ZIP|truncated|archive/i);
    } finally {
      await Promise.all(uploadedIds.map((id) => deleteUpload(id).catch(() => null)));
      await Promise.all(restoredBookDirs.map((id) => fs.rm(path.join(TRANSLATIONS_DIR, id), { recursive: true, force: true })));
      await Promise.all(restoredUploadNames.map((name) => fs.rm(path.join(UPLOADS_DIR, name), { force: true })));
    }
  });
});
