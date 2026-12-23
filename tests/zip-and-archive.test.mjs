import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, crc32Update, shouldStoreEntry, ZipWriter } from "@/lib/zip";
import { extractZipToDirectory, openZip } from "@/lib/unzip";
import {
  attachmentDisposition,
  isTransientFileName,
  normalizeRelativePath,
  resolveRegularFileWithin,
  safeDownloadName,
  walkRegularFiles,
} from "@/lib/archive-files";

async function withTempDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function readCentralDirectory(filePath) {
  const buf = await fs.readFile(filePath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, "EOCD record not found");
  const total = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < total; i += 1) {
    assert.equal(buf.readUInt32LE(offset), 0x02014b50);
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    entries.push({
      name,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test("crc32 matches the standard test vector and supports incremental updates", () => {
  const data = Buffer.from("123456789", "ascii");
  assert.equal(crc32(data), 0xcbf43926);
  assert.equal(crc32Update(crc32Update(0, data.subarray(0, 4)), data.subarray(4)), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test("shouldStoreEntry stores pre-compressed types and deflates text", () => {
  assert.equal(shouldStoreEntry("translated.pdf"), true);
  assert.equal(shouldStoreEntry("images/a.JPG"), true);
  assert.equal(shouldStoreEntry("book.epub"), true);
  assert.equal(shouldStoreEntry("chapters/0001.md"), false);
  assert.equal(shouldStoreEntry("book.json"), false);
});

test("ZipWriter writes UTF-8 names, store/deflate entries and a valid archive", async () => {
  await withTempDir("shuyi-zip-", async (dir) => {
    const out = path.join(dir, "out.zip");
    const bigText = "你好，世界！hello zip\n".repeat(500);
    const pdfBytes = Buffer.from("%PDF-1.7\n" + "x".repeat(100), "utf8");
    const bigPath = path.join(dir, "big.txt");
    const pdfPath = path.join(dir, "doc.pdf");
    await fs.writeFile(bigPath, bigText);
    await fs.writeFile(pdfPath, pdfBytes);

    const writer = await ZipWriter.create(out);
    await writer.addBuffer("中文/说明.txt", Buffer.from("书译导出测试\n".repeat(10), "utf8"));
    await writer.addBuffer("empty.txt", Buffer.alloc(0));
    assert.equal(await writer.addFile("dir/big.txt", bigPath), true);
    assert.equal(await writer.addFile("dir/doc.pdf", pdfPath), true);
    assert.equal(
      await writer.addFile("missing.txt", path.join(dir, "nope.txt"), { ignoreErrors: true }),
      false,
    );
    await assert.rejects(
      () => writer.addBuffer("../escape.txt", Buffer.from("no")),
      /Unsafe ZIP entry name/,
    );
    await writer.close();

    // Parse the central directory directly for raw header invariants.
    const central = await readCentralDirectory(out);
    assert.deepEqual(
      central.map((entry) => entry.name),
      ["中文/说明.txt", "empty.txt", "dir/big.txt", "dir/doc.pdf"],
    );
    for (const entry of central) {
      assert.ok((entry.flags & 0x0800) !== 0, `UTF-8 flag set for ${entry.name}`);
      assert.ok((entry.flags & 0x0008) !== 0, `data descriptor flag set for ${entry.name}`);
    }
    const byName = Object.fromEntries(central.map((entry) => [entry.name, entry]));
    assert.equal(byName["中文/说明.txt"].method, 8);
    assert.equal(byName["dir/big.txt"].method, 8);
    assert.equal(byName["dir/doc.pdf"].method, 0);
    assert.equal(byName["empty.txt"].method, 0);
    assert.equal(byName["dir/doc.pdf"].uncompressedSize, pdfBytes.length);
    assert.equal(byName["dir/big.txt"].uncompressedSize, Buffer.byteLength(bigText));

    // Pure-JS reader validates CRCs / sizes while reading every entry.
    const archive = await openZip(out);
    try {
      assert.deepEqual(
        archive.entries.map((entry) => entry.path),
        ["中文/说明.txt", "empty.txt", "dir/big.txt", "dir/doc.pdf"],
      );
      assert.equal(
        (await archive.readEntry(archive.entries[0])).toString("utf8"),
        "书译导出测试\n".repeat(10),
      );
      const extractedRoot = path.join(dir, "extracted");
      await archive.close();
      const result = await extractZipToDirectory(out, extractedRoot);
      assert.equal(result.entries, 4);
      assert.equal(
        await fs.readFile(path.join(extractedRoot, "dir", "big.txt"), "utf8"),
        bigText,
      );
      assert.deepEqual(
        await fs.readFile(path.join(extractedRoot, "dir", "doc.pdf")),
        pdfBytes,
      );
      assert.equal(await fs.readFile(path.join(extractedRoot, "empty.txt"), "utf8"), "");
    } finally {
      await archive.close().catch(() => undefined);
    }
  });
});

test("ZipWriter abort removes the partial archive", async () => {
  await withTempDir("shuyi-zip-abort-", async (dir) => {
    const out = path.join(dir, "abort.zip");
    const writer = await ZipWriter.create(out);
    await writer.addBuffer("a.txt", Buffer.from("a"));
    await writer.abort();
    await assert.rejects(() => fs.access(out));
  });
});

test("archive path helpers reject traversal and unsafe names", () => {
  assert.equal(normalizeRelativePath("chapters/0001.md"), "chapters/0001.md");
  assert.equal(normalizeRelativePath("images/original/a.png"), "images/original/a.png");
  for (const bad of [
    "",
    "/etc/passwd",
    "../secret",
    "chapters/../../secret",
    "a//b",
    "a\\b",
    "C:/Windows/win.ini",
    "a\0b",
    "./a",
  ]) {
    assert.equal(normalizeRelativePath(bad), null, `expected reject: ${JSON.stringify(bad)}`);
  }
});

test("transient files are recognised and safe download names are sanitized", () => {
  for (const name of ["book.json.123.abcd.tmp", ".upload-123.part", ".DS_Store", "x.part"]) {
    assert.equal(isTransientFileName(name), true, name);
  }
  assert.equal(isTransientFileName("book.json"), false);
  assert.equal(isTransientFileName("chapters/0001.md"), false);

  assert.equal(safeDownloadName('  <b>书译: "测试"/书</b>  ', "fallback"), "b 书译 测试 书 b");
  assert.equal(safeDownloadName("...", "fallback"), "fallback");
  assert.equal(safeDownloadName("", "book-abc"), "book-abc");

  const disposition = attachmentDisposition("书译 测试.md", "book-abc.md");
  assert.match(disposition, /^attachment; filename="book-abc\.md"; filename\*=UTF-8''/);
  assert.equal(
    disposition,
    `attachment; filename="book-abc.md"; filename*=UTF-8''${encodeURIComponent("书译 测试.md")}`,
  );
  const withSpecials = attachmentDisposition("a'b(c)*.zip", "a.zip");
  assert.ok(withSpecials.includes("%27") && withSpecials.includes("%28") && withSpecials.includes("%29") && withSpecials.includes("%2A"));
});

test("walkRegularFiles skips symlinks and transient files", async () => {
  await withTempDir("shuyi-walk-", async (dir) => {
    const root = path.join(dir, "root");
    const outside = path.join(dir, "outside.txt");
    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    await fs.writeFile(outside, "secret");
    await fs.writeFile(path.join(root, "a.txt"), "a");
    await fs.writeFile(path.join(root, "sub", "b.json"), "{}");
    await fs.writeFile(path.join(root, "x.tmp"), "tmp");
    await fs.writeFile(path.join(root, ".upload-1.part"), "part");
    await fs.symlink(outside, path.join(root, "link.txt"));

    const files = await walkRegularFiles(root);
    assert.deepEqual(
      files.map((file) => file.relative),
      ["a.txt", "sub/b.json"],
    );

    assert.equal(await resolveRegularFileWithin(root, "a.txt").then((r) => Boolean(r)), true);
    assert.equal(await resolveRegularFileWithin(root, "link.txt"), null);
    assert.equal(await resolveRegularFileWithin(root, "../outside.txt"), null);
    assert.equal(await resolveRegularFileWithin(root, "sub/../a.txt"), null);

    const withTransient = await walkRegularFiles(root, { skipTransient: false });
    assert.ok(withTransient.some((file) => file.relative === "x.tmp"));
    assert.ok(withTransient.some((file) => file.relative === ".upload-1.part"));
  });
});
