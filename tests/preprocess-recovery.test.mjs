import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ZipWriter } from "@/lib/zip";

const {
  TRANSLATIONS_DIR,
  PREPROCESS_WORK_DIR,
  PREPROCESS_JOB_FILE,
  deleteBookUpload,
  getBook,
  getBookGlossary,
  initializePreprocessing,
  listBooks,
  queueBookTranslation,
  saveTranslationChapter,
  translateBook,
  updateBookGlossary,
} = await import("@/lib/translations");
const {
  saveUpload,
  uploadFilePath,
} = await import("@/lib/uploads");

const WORK_DIR = path.join(TRANSLATIONS_DIR, PREPROCESS_WORK_DIR);
const bookDir = (id) => path.join(TRANSLATIONS_DIR, id);
const jobFile = (id) => path.join(bookDir(id), PREPROCESS_JOB_FILE);
const readJson = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const writeJson = async (file, data) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2), "utf8");
};

async function sourceVersion(upload) {
  const stat = await fs.stat(uploadFilePath(upload));
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

async function makeEpubBytes(chapterCount = 1) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "shuyi-preprocess-test-"));
  const out = path.join(tempDir, "book.epub");
  try {
    const manifest = [];
    const spine = [];
    for (let i = 1; i <= chapterCount; i += 1) {
      manifest.push(
        `<item id="ch${i}" href="ch${i}.xhtml" media-type="application/xhtml+xml"/>`,
      );
      spine.push(`<itemref idref="ch${i}"/>`);
    }
    const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Test Book</dc:title>
    <dc:creator>Jane Doe</dc:creator>
    <dc:language>en</dc:language>
    <dc:identifier id="bookid">urn:uuid:test-book</dc:identifier>
  </metadata>
  <manifest>${manifest.join("")}</manifest>
  <spine>${spine.join("")}</spine>
</package>`;
    const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
    const writer = await ZipWriter.create(out);
    await writer.addBuffer("mimetype", Buffer.from("application/epub+zip", "utf8"), {
      compress: false,
    });
    await writer.addBuffer("META-INF/container.xml", Buffer.from(container, "utf8"));
    await writer.addBuffer("OEBPS/content.opf", Buffer.from(opf, "utf8"));
    for (let i = 1; i <= chapterCount; i += 1) {
      const xhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${i}</title></head>
<body><h1>Chapter ${i}</h1><p>This is the source paragraph for chapter ${i}.</p></body></html>`;
      await writer.addBuffer(`OEBPS/ch${i}.xhtml`, Buffer.from(xhtml, "utf8"));
    }
    await writer.close();
    return await fs.readFile(out);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await predicate();
    if (result) return result;
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function listWorkDir() {
  try {
    return await fs.readdir(WORK_DIR);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// The fixtures for startup recovery must be written before initializePreprocessing
// is called for the first time in this process, so they live in the first test.
test("startup recovery resumes safe jobs, preserves interrupted force books and cleans stale state", async () => {
  const epub = await makeEpubBytes(1);

  // A queued non-force job from a previous process should be resumed.
  const uploadA = await saveUpload({ filename: "resume.epub", data: epub });
  const startedAt = "2026-01-01T00:00:00.000Z";
  await writeJson(jobFile(uploadA.id), {
    token: randomUUID(),
    force: false,
    storedName: uploadA.storedName,
    sourceVersion: await sourceVersion(uploadA),
    sourceName: uploadA.name,
    sourceType: "epub",
    state: {
      stage: "chapters",
      label: "正在提取章节…",
      progress: 30,
      startedAt,
      updatedAt: startedAt,
    },
  });
  const staleStaging = path.join(WORK_DIR, `${uploadA.id}-${randomUUID()}`);
  await fs.mkdir(staleStaging, { recursive: true });
  await fs.writeFile(path.join(staleStaging, "leftover.txt"), "partial");

  // A force reparse interrupted mid-way must keep the existing translation,
  // glossary and progress, and clearly offer a retry.
  const uploadB = await saveUpload({ filename: "existing.epub", data: epub });
  const bookB = {
    id: uploadB.id,
    uploadId: uploadB.id,
    sourceName: uploadB.name,
    title: "Existing Book",
    titleZh: "已有译本",
    targetLang: "zh-CN",
    status: "translating",
    progress: 42,
    message: "等待大模型通过 MCP 继续翻译（1/1 章）…",
    totalDocuments: 1,
    translatedDocuments: 1,
    createdAt: startedAt,
    updatedAt: startedAt,
    translationMode: "model",
    sourceType: "epub",
    chapters: [
      {
        id: "0001",
        index: 1,
        title: "第一章 译文",
        sourceTitle: "Chapter 1",
        file: "chapters/0001.md",
        sourceFile: "source/0001.md",
        charCount: 6,
        status: "translated",
      },
    ],
  };
  await fs.mkdir(path.join(bookDir(uploadB.id), "chapters"), { recursive: true });
  await fs.writeFile(path.join(bookDir(uploadB.id), "book.json"), JSON.stringify(bookB, null, 2));
  await fs.writeFile(
    path.join(bookDir(uploadB.id), "glossary.json"),
    JSON.stringify({ version: 1, entries: [{ source: "Alpha", target: "阿尔法" }] }),
  );
  await fs.writeFile(path.join(bookDir(uploadB.id), "chapters", "0001.md"), "# 第一章 译文\n\n译文内容");
  await writeJson(jobFile(uploadB.id), {
    token: randomUUID(),
    force: true,
    storedName: uploadB.storedName,
    sourceVersion: await sourceVersion(uploadB),
    sourceName: uploadB.name,
    sourceType: "epub",
    state: {
      stage: "writing",
      label: "正在写入章节…",
      progress: 90,
      startedAt,
      updatedAt: startedAt,
    },
  });

  // Legacy placeholder (no book.json chapters, no job marker) whose upload is
  // no longer a translatable book becomes an explicit error instead of hanging.
  const legacyUpload = await saveUpload({
    filename: "legacy.txt",
    data: Buffer.from("not a book"),
  });
  const legacyId = legacyUpload.id;
  await writeJson(path.join(bookDir(legacyId), "book.json"), {
    id: legacyId,
    uploadId: legacyId,
    sourceName: "legacy.epub",
    title: "Legacy",
    titleZh: "Legacy",
    targetLang: "zh-CN",
    status: "translating",
    progress: 0,
    message: "正在读取 EPUB 文件…",
    preprocess: {
      stage: "reading",
      label: "正在读取 EPUB 文件…",
      progress: 5,
      startedAt,
      updatedAt: startedAt,
    },
    totalDocuments: 0,
    translatedDocuments: 0,
    createdAt: startedAt,
    updatedAt: startedAt,
    translationMode: "model",
    sourceType: "epub",
    chapters: [],
  });

  // Completed book whose upload is gone must be cleaned up, not left in library.
  const orphanId = "abcdef000002";
  await writeJson(path.join(bookDir(orphanId), "book.json"), {
    ...bookB,
    id: orphanId,
    uploadId: orphanId,
    sourceName: "orphan.epub",
    status: "done",
  });

  // A swap interrupted before the live rename should be restored from .previous.
  const uploadC = await saveUpload({ filename: "swapped.epub", data: epub });
  const previousDir = path.join(WORK_DIR, `${uploadC.id}.previous`);
  await fs.mkdir(previousDir, { recursive: true });
  await writeJson(path.join(previousDir, "book.json"), {
    ...bookB,
    id: uploadC.id,
    uploadId: uploadC.id,
    sourceName: uploadC.name,
    status: "done",
  });

  await initializePreprocessing();

  // Stale staging removed, interrupted swap restored.
  assert.equal(await fs.access(staleStaging).then(() => true, () => false), false);
  assert.equal(
    await fs.access(path.join(bookDir(uploadC.id), "book.json")).then(() => true, () => false),
    true,
  );
  assert.equal(await fs.access(previousDir).then(() => true, () => false), false);

  // Orphaned completed book is removed by the library listing.
  const books = await listBooks();
  assert.equal(books.some((book) => book.id === orphanId), false);
  assert.equal(await fs.access(bookDir(orphanId)).then(() => true, () => false), false);
  assert.equal(
    await fs.access(path.join(TRANSLATIONS_DIR, orphanId)).then(() => true, () => false),
    false,
  );

  // Legacy placeholder is marked as an error instead of hanging forever.
  const legacy = await getBook(legacyId);
  assert.equal(legacy?.status, "error");
  assert.equal(legacy?.preprocess?.stage, "error");
  assert.match(legacy?.preprocess?.label ?? "", /找不到原文文件/);

  // Interrupted force reparse keeps the existing book, glossary and progress.
  const interrupted = await getBook(uploadB.id);
  assert.equal(interrupted?.titleZh, "已有译本");
  assert.equal(interrupted?.translatedDocuments, 1);
  assert.equal(interrupted?.status, "translating");
  assert.equal(interrupted?.chapters.length, 1);
  assert.equal(interrupted?.preprocess?.stage, "error");
  assert.equal(interrupted?.preprocess?.retryable, true);
  assert.match(interrupted?.preprocess?.label ?? "", /重新解析已中断/);
  const glossaryB = await getBookGlossary(uploadB.id);
  assert.deepEqual(glossaryB.entries, [{ source: "Alpha", target: "阿尔法" }]);
  assert.match(
    await fs.readFile(path.join(bookDir(uploadB.id), "chapters", "0001.md"), "utf8"),
    /译文内容/,
  );

  // Queued non-force job is resumed and published at startup without waiting for upload.
  const resumed = await waitFor(async () => {
    const book = await getBook(uploadA.id);
    return book && book.totalDocuments === 1 && book.preprocess?.stage === "done" ? book : null;
  });
  assert.equal(resumed.title, "Test Book");
  assert.equal(resumed.chapters.length, 1);
  await waitFor(async () => !(await listWorkDir()).some((name) => name.startsWith(uploadA.id)));

  // Retrying the interrupted force job succeeds and replaces the old snapshot.
  const retriedFlight = await queueBookTranslation(uploadB.id, { force: true });
  const retried = await retriedFlight.result;
  assert.equal(retried.preprocess?.stage, "done");
  assert.equal(retried.chapters[0].status, "pending");
  assert.equal(retried.translatedDocuments, 0);
  assert.equal(
    await fs.access(jobFile(uploadB.id)).then(() => true, () => false),
    false,
  );
  assert.equal(
    await fs.access(path.join(WORK_DIR, `${uploadB.id}.previous`)).then(() => true, () => false),
    false,
  );
});

test("queue publishes atomically, deduplicates concurrent calls and leaves no job marker", async () => {
  const epub = await makeEpubBytes(2);
  const upload = await saveUpload({ filename: "atomic.epub", data: epub });
  const [first, second] = await Promise.all([
    queueBookTranslation(upload.id),
    queueBookTranslation(upload.id),
  ]);
  assert.equal(first.result, second.result);
  const book = await first.result;
  assert.equal(book.title, "Test Book");
  assert.equal(book.chapters.length, 2);
  assert.equal(book.totalDocuments, 2);
  assert.equal(book.preprocess?.stage, "done");
  assert.equal(book.preprocess?.progress, 100);
  assert.equal(
    await fs.access(jobFile(book.id)).then(() => true, () => false),
    false,
  );
  const workEntries = await listWorkDir();
  assert.equal(workEntries.some((name) => name.startsWith(book.id)), false);

  // A later no-force queue call resumes the translation instead of reparsing.
  const resumed = await translateBook(book.id);
  assert.equal(resumed.chapters.length, 2);
  assert.equal(resumed.translatedDocuments, 0);
  assert.equal(resumed.preprocess?.stage, "done");
});

test("force reparse failure keeps existing translation, glossary and progress and can be retried", async () => {
  const epub = await makeEpubBytes(2);
  const upload = await saveUpload({ filename: "force.epub", data: epub });
  const book = await translateBook(upload.id);
  const bookId = book.id;

  await saveTranslationChapter({
    bookId,
    chapter: 1,
    title: "第一章 中文标题",
    content: "# 第一章 中文标题\n\n这是已经保存的译文正文。",
  });
  await updateBookGlossary({
    bookId,
    entries: [{ source: "Alpha", target: "阿尔法" }],
  });
  const before = await getBook(bookId);
  assert.equal(before.translatedDocuments, 1);
  const beforeStatus = before.status;
  const beforeChapter = await fs.readFile(path.join(bookDir(bookId), "chapters", "0001.md"), "utf8");

  // Corrupt the source upload so the forced reparse fails mid-extraction.
  await fs.writeFile(uploadFilePath(upload), Buffer.from("not a valid epub archive"));
  const failedQueue = await queueBookTranslation(bookId, { force: true });
  await assert.rejects(() => failedQueue.result);

  const afterFailure = await getBook(bookId);
  assert.equal(afterFailure.titleZh, before.titleZh);
  assert.equal(afterFailure.status, beforeStatus);
  assert.equal(afterFailure.translatedDocuments, 1);
  assert.equal(afterFailure.chapters.length, 2);
  assert.equal(afterFailure.chapters[0].title, "第一章 中文标题");
  assert.equal(afterFailure.preprocess.stage, "error");
  assert.equal(afterFailure.preprocess.retryable, true);
  assert.equal(
    await fs.readFile(path.join(bookDir(bookId), "chapters", "0001.md"), "utf8"),
    beforeChapter,
  );
  const glossary = await getBookGlossary(bookId);
  assert.deepEqual(glossary.entries, [{ source: "Alpha", target: "阿尔法" }]);
  assert.equal((await listWorkDir()).some((name) => name.startsWith(bookId)), false);

  // Restoring a readable source lets the caller retry and replace the book.
  await fs.writeFile(uploadFilePath(upload), epub);
  const retried = await translateBook(bookId, { force: true });
  assert.equal(retried.preprocess.stage, "done");
  assert.equal(retried.preprocess.retryable, undefined);
  assert.equal(retried.translatedDocuments, 0);
  assert.equal(retried.chapters.length, 2);
  assert.equal(retried.chapters[0].status, "pending");
  assert.equal(
    await fs.access(jobFile(bookId)).then(() => true, () => false),
    false,
  );
});

test("deleting an upload during preprocessing cancels the stale completion without resurrection", async () => {
  const bigEpub = await makeEpubBytes(60);
  const upload = await saveUpload({ filename: "cancel.epub", data: bigEpub });
  const queued = await queueBookTranslation(upload.id);
  const deleted = await deleteBookUpload(upload.id);
  assert.ok(deleted);
  await assert.rejects(
    () => queued.result,
    /Preprocessing cancelled|Upload was deleted|Upload not found/i,
  );
  await waitFor(async () => {
    const stagingGone = !(await listWorkDir()).some((name) => name.startsWith(upload.id));
    const dirGone = !(await fs
      .access(bookDir(upload.id))
      .then(() => true, () => false));
    return stagingGone && dirGone;
  });
  assert.equal(await getBook(upload.id), null);
  assert.equal(await deleteBookUpload(upload.id), null);
});
