import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TRANSLATIONS_DIR } from "@/lib/translations";
import { openZip } from "@/lib/unzip";
import {
  BookExportError,
  buildBookExportJson,
  describeBookExport,
  exportBookJson,
  exportBookMarkdown,
  exportBookZip,
  getExportableBook,
  loadBookExportData,
  normalizeExportFormat,
  renderBookMarkdown,
} from "@/lib/export";
import {
  backupFileName,
  backupTimestamp,
  createBackupArchive,
  describeBackup,
  summarizeBackupSources,
} from "@/lib/backup";

async function withZip(filePath, fn) {
  const archive = await openZip(filePath);
  try {
    return await fn(archive);
  } finally {
    await archive.close();
  }
}

function zipEntry(archive, name) {
  const entry = archive.entries.find((candidate) => candidate.path === name);
  assert.ok(entry, `ZIP entry not found: ${name}`);
  return entry;
}

async function zipText(archive, name) {
  return (await archive.readEntry(zipEntry(archive, name))).toString("utf8");
}

async function zipBuffer(archive, name) {
  return archive.readEntry(zipEntry(archive, name));
}

const BOOK_ID = "e1e2e3e4e5f6";
const MINIMAL_ID = "f1f2f3f4f5f6";
const NOT_READY_ID = "a1a2a3a4a5a6";
const NOW = "2026-01-02T03:04:05.000Z";

async function writeFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

function chapter(id, index, title, sourceTitle = title) {
  return {
    id,
    index,
    title,
    sourceTitle,
    file: `chapters/${id}.md`,
    sourceFile: `source/${id}.md`,
    charCount: 0,
    status: "pending",
  };
}

async function writeExportFixtures() {
  const bookDir = path.join(TRANSLATIONS_DIR, BOOK_ID);
  const book = {
    id: BOOK_ID,
    uploadId: BOOK_ID,
    sourceName: "demo.pdf",
    title: "Demo Book",
    titleZh: "示例书",
    author: "Jane Doe",
    authorZh: "简·多伊",
    sourceLang: "English",
    targetLang: "zh-CN",
    status: "done",
    progress: 100,
    totalDocuments: 2,
    translatedDocuments: 1,
    createdAt: NOW,
    updatedAt: NOW,
    sourceType: "pdf",
    pdfLayout: true,
    pdfPageCount: 10,
    translatedPdfFile: "translated.pdf",
    translatedImages: ["img-0001.jpg"],
    skippedImages: [],
    coverFile: "cover.jpg",
    currentBatch: [2],
    chapters: [
      { ...chapter("0001", 1, "第一章 开始", "Chapter One"), status: "done", charCount: 12 },
      chapter("0002", 2, "第二章 未译", "Chapter Two"),
    ],
  };
  await writeFile(path.join(bookDir, "book.json"), JSON.stringify(book, null, 2));
  await writeFile(
    path.join(bookDir, "chapters", "0001.md"),
    "# 第一章 开始\n\n这是译文。\n\n![图](../images/img-0001.jpg)\n",
  );
  await writeFile(path.join(bookDir, "chapters", "0001.md.123.abcd.tmp"), "temporary");
  await writeFile(path.join(bookDir, "source", "0001.md"), "# Chapter One\n\nSource one.\n");
  await writeFile(path.join(bookDir, "source", "0002.md"), "# Chapter Two\n\nSource two.\n");
  await writeFile(path.join(bookDir, "images", "img-0001.jpg"), Buffer.from("fake-jpeg"));
  await writeFile(path.join(bookDir, "images", "original", "img-0001.jpg"), Buffer.from("orig-jpeg"));
  await writeFile(path.join(bookDir, "images", "scratch.tmp"), "tmp");
  await writeFile(path.join(bookDir, "translated.pdf"), Buffer.from("%PDF-1.7 fake translated"));
  await writeFile(path.join(bookDir, "layout.json"), JSON.stringify({ version: 1, pageCount: 10, pages: [] }));
  await writeFile(path.join(bookDir, "README.md"), "# CUSTOM README\n");
  await writeFile(path.join(bookDir, "toc.md"), "# CUSTOM TOC\n");
  await writeFile(
    path.join(bookDir, "glossary.json"),
    JSON.stringify({ terms: [{ source: "Shuyi", target: "书译" }] }),
  );
  await writeFile(
    path.join(bookDir, "reading-progress.json"),
    JSON.stringify({ bookId: BOOK_ID, kind: "chapter", chapterId: "0001", percent: 42 }),
  );
  await writeFile(path.join(bookDir, "reading-progress.json.1.tmp"), "partial");

  // Second book: minimal fixture without README/toc/extras, used for fallbacks.
  const minimalDir = path.join(TRANSLATIONS_DIR, MINIMAL_ID);
  const minimal = {
    id: MINIMAL_ID,
    uploadId: MINIMAL_ID,
    sourceName: "mini.epub",
    title: "Mini",
    titleZh: "小书",
    author: "Anon",
    targetLang: "简体中文",
    status: "done",
    progress: 100,
    totalDocuments: 1,
    translatedDocuments: 1,
    createdAt: NOW,
    updatedAt: NOW,
    sourceType: "epub",
    chapters: [
      { ...chapter("0001", 1, "唯一一章", "Only Chapter"), status: "done", charCount: 4 },
    ],
  };
  await writeFile(path.join(minimalDir, "book.json"), JSON.stringify(minimal, null, 2));
  await writeFile(path.join(minimalDir, "chapters", "0001.md"), "唯一一章的译文。\n");
  await writeFile(path.join(minimalDir, "source", "0001.md"), "Only chapter source.\n");

  // Third book: still preprocessing, plus a fourth with zero chapters.
  await writeFile(
    path.join(TRANSLATIONS_DIR, NOT_READY_ID, "book.json"),
    JSON.stringify({
      ...minimal,
      id: NOT_READY_ID,
      uploadId: NOT_READY_ID,
      status: "translating",
      progress: 0,
      translatedDocuments: 0,
      preprocess: {
        stage: "chapters",
        label: "extracting",
        progress: 40,
        startedAt: NOW,
        updatedAt: NOW,
      },
    }),
  );
  await writeFile(
    path.join(TRANSLATIONS_DIR, "a1a2a3a4a5a7", "book.json"),
    JSON.stringify({
      ...minimal,
      id: "a1a2a3a4a5a7",
      uploadId: "a1a2a3a4a5a7",
      chapters: [],
      totalDocuments: 0,
      translatedDocuments: 0,
    }),
  );
  return { bookDir, minimalDir };
}

test("export format normalization and book validation errors", async () => {
  assert.equal(normalizeExportFormat(""), "md");
  assert.equal(normalizeExportFormat(undefined), "md");
  assert.equal(normalizeExportFormat("markdown"), "md");
  assert.equal(normalizeExportFormat(" MD "), "md");
  assert.equal(normalizeExportFormat("JSON"), "json");
  assert.equal(normalizeExportFormat("zip"), "zip");
  assert.throws(
    () => normalizeExportFormat("pdf"),
    (error) =>
      error instanceof BookExportError &&
      error.code === "INVALID_FORMAT" &&
      error.status === 400,
  );

  await writeExportFixtures();
  await assert.rejects(
    () => exportBookMarkdown("../../etc/passwd"),
    (error) =>
      error instanceof BookExportError &&
      error.code === "INVALID_BOOK_ID" &&
      error.status === 400,
  );
  await assert.rejects(
    () => exportBookMarkdown("deadbeef0000"),
    (error) =>
      error instanceof BookExportError &&
      error.code === "BOOK_NOT_FOUND" &&
      error.status === 404,
  );
  await assert.rejects(
    () => getExportableBook(NOT_READY_ID),
    (error) =>
      error instanceof BookExportError &&
      error.code === "BOOK_NOT_READY" &&
      error.status === 409,
  );
  await assert.rejects(
    () => getExportableBook("a1a2a3a4a5a7"),
    (error) =>
      error instanceof BookExportError &&
      error.code === "BOOK_NOT_READY" &&
      error.status === 409,
  );
});

test("markdown export merges chapters in reading order with title/author metadata", async () => {
  const data = await loadBookExportData(BOOK_ID);
  assert.equal(data.chapters[0].translated, true);
  assert.equal(data.chapters[1].translated, false);
  assert.equal(data.chapters[1].content, null);

  const markdown = renderBookMarkdown(data);
  assert.ok(markdown.startsWith("# 示例书\n"));
  assert.ok(markdown.includes("- 原书名：Demo Book"));
  assert.ok(markdown.includes("- 原作者：简·多伊（Jane Doe）"));
  assert.ok(markdown.includes("- 原文语言：English"));
  assert.ok(markdown.includes("## 目录"));
  assert.ok(markdown.includes("1. 第一章 开始"));
  assert.ok(markdown.includes("2. 第二章 未译（未翻译）"));
  assert.ok(markdown.includes("---\n\n## 1. 第一章 开始"));
  assert.ok(markdown.includes("这是译文。"));
  assert.ok(markdown.includes("![图](../images/img-0001.jpg)"));
  assert.ok(markdown.includes("> （本章尚未翻译或译文文件缺失）"));
  // Leading chapter heading equal to the chapter title is stripped to avoid duplication.
  const chapterSection = markdown.slice(markdown.indexOf("## 1. 第一章 开始"));
  assert.ok(!chapterSection.slice(0, 80).includes("# 第一章 开始"));
  assert.ok(markdown.indexOf("## 1. 第一章 开始") < markdown.indexOf("## 2. 第二章 未译"));
  assert.ok(markdown.endsWith("\n"));

  const fnMarkdown = await exportBookMarkdown(BOOK_ID);
  assert.equal(fnMarkdown, markdown);
});

test("json export includes metadata, translated chapters, glossary and reading progress only", async () => {
  const json = buildBookExportJson(await loadBookExportData(BOOK_ID), new Date(NOW));
  assert.equal(json.format, "shuyi-book-export");
  assert.equal(json.version, 1);
  assert.equal(json.exportedAt, NOW);
  assert.equal(json.book.id, BOOK_ID);
  assert.equal(json.book.titleZh, "示例书");
  assert.equal(json.book.title, "Demo Book");
  assert.equal(json.book.authorDisplay, "简·多伊（Jane Doe）");
  assert.equal(json.book.chapterCount, 2);
  assert.equal(json.book.pdf.layout, true);
  assert.equal(json.book.pdf.pageCount, 10);
  assert.equal(json.book.pdf.translatedPdfFile, "translated.pdf");
  assert.deepEqual(json.chapters.map((c) => [c.index, c.translated, c.status]), [
    [1, true, "done"],
    [2, false, "pending"],
  ]);
  assert.ok(json.chapters[0].content.includes("这是译文。"));
  assert.equal("content" in json.chapters[1], false);
  assert.deepEqual(json.glossary, { terms: [{ source: "Shuyi", target: "书译" }] });
  assert.equal(json.readingProgress.percent, 42);

  const serialized = JSON.stringify(json);
  for (const internal of ["currentBatch", "coverFile", "translatedImages", "preprocess"]) {
    assert.equal(serialized.includes(internal), false, `internal field leaked: ${internal}`);
  }
  assert.equal("filePath" in json.chapters[0], false);

  const minimal = await exportBookJson(MINIMAL_ID);
  assert.equal(minimal.book.authorDisplay, "Anon");
  assert.equal("glossary" in minimal, false);
  assert.equal("readingProgress" in minimal, false);

  const described = await describeBookExport(BOOK_ID, "http://127.0.0.1:4335/");
  assert.equal(described.ok, true);
  assert.equal(described.bookId, BOOK_ID);
  assert.equal(described.title, "示例书");
  assert.equal(described.chapters, 2);
  assert.equal(described.translatedChapters, 1);
  assert.equal(described.formats.md.url, `http://127.0.0.1:4335/api/books/${BOOK_ID}/export?format=md`);
  assert.equal(described.formats.md.relativeUrl, `/api/books/${BOOK_ID}/export?format=md`);
  assert.equal(described.formats.json.relativeUrl, `/api/books/${BOOK_ID}/export?format=json`);
  assert.equal(described.formats.zip.url, `http://127.0.0.1:4335/api/books/${BOOK_ID}/export?format=zip`);
  assert.equal(described.formats.md.contentType, "text/markdown; charset=utf-8");
  assert.equal(described.formats.json.contentType, "application/json; charset=utf-8");
  assert.equal(described.formats.zip.contentType, "application/zip");
});

test("zip export bundles chapters, source, images, extras and translated.pdf", async () => {
  const { bookDir } = await writeExportFixtures();
  const archive = await exportBookZip(BOOK_ID);
  try {
    assert.equal(archive.fileName, "示例书.zip");
    assert.ok(archive.size > 0);
    await withZip(archive.filePath, async (zip) => {
      // readEntry validates CRC32 and sizes for every entry it reads.
      const entries = [];
      for (const entry of zip.entries) {
        await zip.readEntry(entry);
        entries.push(entry.path);
      }
      assert.deepEqual(entries, [
        "README.md",
        "toc.md",
        "book.json",
        "glossary.json",
        "reading-progress.json",
        "chapters/0001.md",
        "source/0001.md",
        "source/0002.md",
        "images/img-0001.jpg",
        "images/original/img-0001.jpg",
        "translated.pdf",
      ]);
      assert.equal(entries.some((entry) => entry.endsWith(".tmp") || entry.endsWith(".part")), false);
      assert.equal(entries.includes("chapters/0002.md"), false);

      assert.equal(await zipText(zip, "README.md"), "# CUSTOM README\n");
      assert.equal(
        await zipText(zip, "chapters/0001.md"),
        await fs.readFile(path.join(bookDir, "chapters", "0001.md"), "utf8"),
      );
      const bookJson = JSON.parse(await zipText(zip, "book.json"));
      assert.equal(bookJson.format, "shuyi-book-export");
      assert.equal(bookJson.book.id, BOOK_ID);
      assert.equal((await zipBuffer(zip, "translated.pdf")).toString("utf8"), "%PDF-1.7 fake translated");
    });
  } finally {
    await archive.cleanup();
  }
  // cleanup() removes the temp directory containing the archive.
  await assert.rejects(() => fs.access(archive.filePath));

  // Minimal book: fallback README.md/toc.md are generated and optional files omitted.
  const minimal = await exportBookZip(MINIMAL_ID);
  try {
    await withZip(minimal.filePath, async (zip) => {
      assert.deepEqual(
        zip.entries.map((entry) => entry.path),
        ["README.md", "toc.md", "book.json", "chapters/0001.md", "source/0001.md"],
      );
      const readme = await zipText(zip, "README.md");
      assert.ok(readme.includes("# 小书"));
      assert.ok(readme.includes("- 原书名：Mini"));
      const toc = await zipText(zip, "toc.md");
      assert.ok(toc.includes("[唯一一章](chapters/0001.md)"));
    });
  } finally {
    await minimal.cleanup();
  }
});

test("backup archive packs manifest, translations and optional uploads safely", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shuyi-backup-test-"));
  const translationsDir = path.join(root, "translations");
  const uploadsDir = path.join(root, "uploads");
  const outsideDir = path.join(root, "outside");
  try {
    await writeFile(path.join(translationsDir, BOOK_ID, "book.json"), "{}");
    await writeFile(path.join(translationsDir, BOOK_ID, "chapters", "0001.md"), "译文");
    await writeFile(path.join(translationsDir, BOOK_ID, "chapters", "0001.md.1.tmp"), "tmp");
    await writeFile(path.join(translationsDir, BOOK_ID, ".upload-1.part"), "part");
    await writeFile(path.join(translationsDir, BOOK_ID, "images", "a.jpg"), Buffer.from("jpg"));
    await writeFile(path.join(translationsDir, MINIMAL_ID, "book.json"), "{}");
    await writeFile(path.join(translationsDir, MINIMAL_ID, "source", "0001.md"), "src");
    await writeFile(path.join(translationsDir, "notes.txt"), "not a book dir");
    await writeFile(path.join(outsideDir, "secret.txt"), "secret");
    await fs.symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(translationsDir, BOOK_ID, "link.txt"),
    );
    await fs.symlink(outsideDir, path.join(translationsDir, BOOK_ID, "linked-dir"));

    await writeFile(
      path.join(uploadsDir, `${BOOK_ID}__demo.epub`),
      Buffer.from("epub-bytes"),
    );
    await writeFile(path.join(uploadsDir, `${MINIMAL_ID}__note.md`), "# note\n");
    await writeFile(path.join(uploadsDir, ".upload-abc.part"), "uploading");
    const hiddenUploadSession = path.join(
      uploadsDir,
      ".mcp-uploads",
      "0123456789abcdef0123456789abcdef",
    );
    await writeFile(path.join(hiddenUploadSession, "session.json"), "{}");
    await writeFile(path.join(hiddenUploadSession, "chunk-000000.part"), "partial");
    await fs.symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(uploadsDir, "link.txt"),
    );

    const fixed = new Date(NOW);
    assert.equal(backupTimestamp(fixed), "20260102-030405");
    assert.equal(backupFileName(fixed), "shuyi-backup-20260102-030405.zip");

    assert.deepEqual(
      await summarizeBackupSources({ translationsDir, uploadsDir }),
      { books: 2, uploads: 2 },
    );

    const base = await createBackupArchive({
      translationsDir,
      uploadsDir,
      includeUploads: false,
      now: fixed,
    });
    try {
      assert.equal(base.fileName, "shuyi-backup-20260102-030405.zip");
      assert.deepEqual(base.manifest, {
        version: 1,
        createdAt: NOW,
        books: 2,
        files: 6,
        includesUploads: false,
      });
      await withZip(base.filePath, async (zip) => {
        const entries = [];
        for (const entry of zip.entries) {
          await zip.readEntry(entry);
          entries.push(entry.path);
        }
        assert.deepEqual(entries, [
          `translations/${BOOK_ID}/book.json`,
          `translations/${BOOK_ID}/chapters/0001.md`,
          `translations/${BOOK_ID}/images/a.jpg`,
          `translations/${MINIMAL_ID}/book.json`,
          `translations/${MINIMAL_ID}/source/0001.md`,
          "translations/notes.txt",
          "manifest.json",
        ]);
        for (const forbidden of ["tmp", ".part", "secret", "link.txt", "linked-dir", "uploads/"]) {
          assert.equal(
            entries.some((entry) => entry.includes(forbidden)),
            false,
            `backup should not contain ${forbidden}`,
          );
        }
        const manifest = JSON.parse(await zipText(zip, "manifest.json"));
        assert.equal(manifest.files, 6);
        assert.equal(manifest.includesUploads, false);
      });
    } finally {
      await base.cleanup();
    }
    await assert.rejects(() => fs.access(base.filePath));

    const full = await createBackupArchive({
      translationsDir,
      uploadsDir,
      includeUploads: true,
      now: fixed,
    });
    try {
      assert.equal(full.manifest.includesUploads, true);
      // 6 translation files + 2 upload files + uploads.json metadata, manifest excluded.
      assert.equal(full.manifest.files, 9);
      assert.equal(full.manifest.books, 2);
      await withZip(full.filePath, async (zip) => {
        const entries = [];
        for (const entry of zip.entries) {
          await zip.readEntry(entry);
          entries.push(entry.path);
        }
        assert.ok(entries.includes("uploads.json"));
        assert.ok(entries.includes("manifest.json"));
        assert.ok(entries.includes(`uploads/${BOOK_ID}__demo.epub`));
        assert.ok(entries.includes(`uploads/${MINIMAL_ID}__note.md`));
        assert.equal(entries.some((entry) => entry.includes(".part")), false);
        assert.equal(entries.some((entry) => entry.includes("link.txt")), false);
        assert.equal(entries.some((entry) => entry.includes(".mcp-uploads")), false);

        const metadata = JSON.parse(await zipText(zip, "uploads.json"));
        assert.equal(metadata.version, 1);
        assert.equal(metadata.count, 2);
        assert.equal(metadata.uploads.length, 2);
        const epubMeta = metadata.uploads.find((u) => u.storedName === `${BOOK_ID}__demo.epub`);
        assert.equal(epubMeta?.id, BOOK_ID);
        assert.equal(epubMeta?.name, "demo.epub");
        assert.equal(epubMeta?.size, 10);
        assert.equal(epubMeta?.mime, "application/epub+zip");
        assert.equal(epubMeta?.extension, ".epub");
        assert.equal(epubMeta?.uploadedAt, (await fs.stat(path.join(uploadsDir, `${BOOK_ID}__demo.epub`))).mtime.toISOString());

        const content = await zipText(zip, `translations/${BOOK_ID}/chapters/0001.md`);
        assert.equal(content, "译文");
      });
    } finally {
      await full.cleanup();
    }

    const described = await describeBackup({
      includeUploads: true,
      baseUrl: "http://127.0.0.1:4335/",
      translationsDir,
      uploadsDir,
    });
    assert.equal(described.ok, true);
    assert.equal(described.relativeUrl, "/api/backup?includeUploads=1");
    assert.equal(described.url, "http://127.0.0.1:4335/api/backup?includeUploads=1");
    assert.equal(described.books, 2);
    assert.equal(described.uploads, 2);
    assert.equal(described.includeUploads, true);

    const describedNoUploads = await describeBackup({
      baseUrl: "http://127.0.0.1:4335",
      translationsDir,
      uploadsDir,
    });
    assert.equal(describedNoUploads.relativeUrl, "/api/backup");
    assert.equal(describedNoUploads.url, "http://127.0.0.1:4335/api/backup");
    assert.equal(describedNoUploads.includeUploads, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("backup handles missing source directories", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "shuyi-backup-missing-"));
  try {
    const archive = await createBackupArchive({
      translationsDir: path.join(root, "does-not-exist"),
      uploadsDir: path.join(root, "no-uploads"),
      includeUploads: true,
      now: new Date(NOW),
    });
    try {
      assert.equal(archive.manifest.books, 0);
      assert.equal(archive.manifest.files, 1); // uploads.json only
      await withZip(archive.filePath, async (zip) => {
        assert.deepEqual(
          zip.entries.map((entry) => entry.path),
          ["uploads.json", "manifest.json"],
        );
      });
    } finally {
      await archive.cleanup();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
