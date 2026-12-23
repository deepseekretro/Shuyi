import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  UPLOADS_DIR,
  deleteUpload,
  formatUploadLimit,
  isTextFile,
  isTranslatableExtension,
  isTranslatableFilename,
  listUploads,
  mimeForName,
  resolveUpload,
  sanitizeFilename,
  saveUpload,
  saveUploadFromPath,
  uploadFilePath,
} from "@/lib/uploads";
import {
  ReadingProgressError,
  TRANSLATIONS_DIR as PROGRESS_TRANSLATIONS_DIR,
  deleteReadingProgress,
  getReadingProgress,
  listReadingProgress,
  saveReadingProgress,
} from "@/lib/reading-progress";

test("upload helpers: limits, mime detection, extension and filename sanitizing", () => {
  assert.equal(formatUploadLimit(1024 * 1024 * 1024), "1 GB");
  assert.equal(formatUploadLimit(2 * 1024 * 1024 * 1024), "2 GB");
  assert.equal(formatUploadLimit(1536 * 1024 * 1024), "1536 MB");
  assert.equal(formatUploadLimit(5 * 1024 * 1024), "5 MB");
  assert.equal(formatUploadLimit(1024 * 1024 * 1.5), "2 MB");

  assert.equal(mimeForName("report.md"), "text/markdown; charset=utf-8");
  assert.equal(mimeForName("photo.JPG"), "image/jpeg");
  assert.equal(mimeForName("book.epub"), "application/epub+zip");
  assert.equal(mimeForName("unknown.bin"), "application/octet-stream");
  assert.equal(mimeForName("x.bin", "application/custom"), "application/custom");

  assert.equal(isTranslatableExtension(".epub"), true);
  assert.equal(isTranslatableExtension(".PDF"), true);
  assert.equal(isTranslatableExtension(".mobi"), true);
  assert.equal(isTranslatableExtension(".txt"), false);
  assert.equal(isTranslatableFilename("Novel.EPUB"), true);
  assert.equal(isTranslatableFilename("notes.md"), false);

  assert.equal(isTextFile({ name: "a.md", extension: ".md", mime: "application/octet-stream" }), true);
  assert.equal(isTextFile({ name: "a.json", extension: ".json", mime: "text/plain" }), true);
  assert.equal(isTextFile({ name: "a.bin", extension: ".bin", mime: "application/octet-stream" }), false);

  assert.equal(sanitizeFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFilename("我的 书?.epub"), "我的 书_.epub");
  assert.equal(sanitizeFilename("..."), "file");
  assert.equal(sanitizeFilename(""), "file");
  const longName = sanitizeFilename(`${"a".repeat(200)}.epub`);
  assert.ok(longName.endsWith(".epub"));
  assert.ok(longName.length <= 120);
});

test("saveUpload sniffs missing extensions and works in the temp upload dir", async () => {
  assert.ok(UPLOADS_DIR.includes("shuyi-test-"));
  const before = (await listUploads()).length;

  const pdfRecord = await saveUpload({
    filename: "paper",
    data: Buffer.from("%PDF-1.7\n1 0 obj\n", "latin1"),
  });
  assert.equal(pdfRecord.name, "paper.pdf");
  assert.equal(pdfRecord.extension, ".pdf");
  assert.equal(pdfRecord.mime, "application/pdf");
  assert.match(pdfRecord.id, /^[a-f0-9]{12}$/);

  const epubBytes = Buffer.concat([
    Buffer.from("PK\x03\x04", "latin1"),
    Buffer.from("mimetypeapplication/epub+zip", "latin1"),
  ]);
  const epubRecord = await saveUpload({ filename: "mini book", data: epubBytes });
  assert.equal(epubRecord.name, "mini book.epub");
  assert.equal(epubRecord.extension, ".epub");
  assert.equal(epubRecord.mime, "application/epub+zip");

  const mobiBytes = Buffer.alloc(80);
  mobiBytes.write("BOOKMOBI", 60, "latin1");
  const mobiRecord = await saveUpload({ filename: "pocket", data: mobiBytes });
  assert.equal(mobiRecord.name, "pocket.mobi");
  assert.equal(mobiRecord.extension, ".mobi");

  const explicit = await saveUpload({
    filename: "note.md",
    data: Buffer.from("# 标题\n", "utf8"),
    mime: "application/octet-stream",
  });
  assert.equal(explicit.mime, "text/markdown; charset=utf-8");

  await assert.rejects(() => saveUpload({ filename: "empty.txt", data: Buffer.alloc(0) }), /empty/);

  const after = await listUploads();
  assert.equal(after.length, before + 4);
  assert.equal((await resolveUpload(pdfRecord.id))?.storedName, pdfRecord.storedName);
  assert.equal((await resolveUpload(pdfRecord.storedName))?.id, pdfRecord.id);
  assert.equal((await resolveUpload("paper.pdf"))?.id, pdfRecord.id);
  assert.equal(await resolveUpload("../etc/passwd"), null);
  assert.equal(await resolveUpload(""), null);

  const stat = await fs.stat(uploadFilePath(pdfRecord));
  assert.equal(stat.isFile(), true);

  await deleteUpload(pdfRecord.id);
  assert.equal(await resolveUpload(pdfRecord.id), null);
  for (const record of [epubRecord, mobiRecord, explicit]) await deleteUpload(record.id);
});

test("saveUploadFromPath sniffs from the temp file and moves it into place", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "shuyi-upload-path-"));
  try {
    const tempPath = path.join(tempDir, "upload.part");
    await fs.writeFile(tempPath, Buffer.from("%PDF-1.4\nhello", "latin1"));
    const record = await saveUploadFromPath({
      filename: "from path",
      tempPath,
      size: 14,
    });
    assert.equal(record.name, "from path.pdf");
    assert.equal(record.extension, ".pdf");
    await assert.rejects(() => fs.access(tempPath));
    await assert.rejects(() => saveUploadFromPath({ filename: "x", tempPath, size: 0 }), /empty/);
    await deleteUpload(record.id);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("reading progress validation, clamping, atomic storage and listing", async () => {
  assert.ok(PROGRESS_TRANSLATIONS_DIR.includes("shuyi-test-"));
  const bookId = "b1b2c3d4e5f6";
  const dir = path.join(PROGRESS_TRANSLATIONS_DIR, bookId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "book.json"), "{}");

  await assert.rejects(
    () => saveReadingProgress("not-an-id", { kind: "chapter", chapterId: "0001", percent: 1 }),
    (error) => error instanceof ReadingProgressError && error.code === "INVALID_BOOK_ID",
  );
  await assert.rejects(
    () => saveReadingProgress("ffffffffffff", { kind: "chapter", chapterId: "0001", percent: 1 }),
    (error) => error instanceof ReadingProgressError && error.code === "BOOK_NOT_FOUND",
  );
  await assert.rejects(
    () => saveReadingProgress(bookId, { kind: "invalid", percent: 10 }),
    (error) => error instanceof ReadingProgressError && error.code === "INVALID_PROGRESS",
  );
  await assert.rejects(
    () => saveReadingProgress(bookId, { kind: "chapter", chapterId: "  ", percent: 10 }),
    (error) => error instanceof ReadingProgressError && error.code === "INVALID_PROGRESS",
  );

  const chapterProgress = await saveReadingProgress(bookId, {
    kind: "chapter",
    chapterId: "0002",
    chapterIndex: 2.9,
    chapterTitle: "第二章",
    scrollRatio: 2.5,
    percent: 150,
  });
  assert.equal(chapterProgress.bookId, bookId);
  assert.equal(chapterProgress.chapterIndex, 2);
  assert.equal(chapterProgress.scrollRatio, 1);
  assert.equal(chapterProgress.percent, 100);
  assert.equal(chapterProgress.chapterTitle, "第二章");

  const stored = JSON.parse(
    await fs.readFile(path.join(dir, "reading-progress.json"), "utf8"),
  );
  assert.equal(stored.kind, "chapter");
  assert.equal(stored.chapterId, "0002");
  // Atomic writes must not leave temp files behind.
  const files = await fs.readdir(dir);
  assert.deepEqual(files.sort(), ["book.json", "reading-progress.json"]);

  const pdfProgress = await saveReadingProgress(bookId, {
    kind: "pdf",
    page: 999,
    pageCount: 120,
    scrollRatio: 0,
    percent: 55.555,
    variant: "original",
  });
  assert.equal(pdfProgress.page, 120);
  assert.equal(pdfProgress.pageCount, 120);
  assert.equal(pdfProgress.percent, 55.56);
  assert.equal(pdfProgress.variant, "original");

  const fetched = await getReadingProgress(bookId);
  assert.equal(fetched?.kind, "pdf");
  assert.equal(fetched?.page, 120);
  assert.equal(await getReadingProgress("bad-id"), null);
  assert.equal(await getReadingProgress("ffffffffffff"), null);

  const all = await listReadingProgress();
  assert.equal(all[bookId]?.page, 120);

  await deleteReadingProgress(bookId);
  assert.equal(await getReadingProgress(bookId), null);
  await deleteReadingProgress("bad-id");
  await fs.rm(dir, { recursive: true, force: true });
});
