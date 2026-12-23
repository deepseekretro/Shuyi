import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  TRANSLATIONS_DIR,
  applyTranslatedBlocksToStore,
  getBook,
  listVfs,
  parseTranslatedMarkdownBlocks,
  readVfsFile,
  saveTranslationChapter,
  updateBookTitles,
  validateBookId,
} from "@/lib/translations";
import {
  emptyPdfTranslationStore,
  flattenPdfTranslations,
  joinBlockParts,
  resolveBlockTranslation,
} from "@/lib/pdf-layout";
import { deleteUpload, saveUpload } from "@/lib/uploads";

const BOOK_ID = "c1c2c3d4e5f6";

async function writeBookFixture() {
  const dir = path.join(TRANSLATIONS_DIR, BOOK_ID);
  await fs.mkdir(path.join(dir, "chapters"), { recursive: true });
  await fs.mkdir(path.join(dir, "source"), { recursive: true });
  const now = "2026-01-01T00:00:00.000Z";
  const book = {
    id: BOOK_ID,
    uploadId: BOOK_ID,
    sourceName: "demo.epub",
    title: "Demo Book",
    titleZh: "示例书",
    author: "Jane Doe",
    authorZh: "简·多伊",
    sourceLang: "English",
    targetLang: "简体中文",
    status: "translating",
    progress: 0,
    totalDocuments: 2,
    translatedDocuments: 0,
    sourceType: "epub",
    createdAt: now,
    updatedAt: now,
    chapters: [
      {
        id: "0001",
        index: 1,
        title: "Chapter One",
        sourceTitle: "Chapter One",
        file: "chapters/0001.md",
        sourceFile: "source/0001.md",
        charCount: 0,
        status: "pending",
      },
      {
        id: "0002",
        index: 2,
        title: "Chapter Two",
        sourceTitle: "Chapter Two",
        file: "chapters/0002.md",
        sourceFile: "source/0002.md",
        charCount: 0,
        status: "pending",
      },
    ],
  };
  await fs.writeFile(path.join(dir, "book.json"), JSON.stringify(book, null, 2));
  await fs.writeFile(
    path.join(dir, "source", "0001.md"),
    "# Chapter One\n\nHello world.\n\n![figure](../images/img-0001.jpg)\n",
  );
  await fs.writeFile(path.join(dir, "source", "0002.md"), "# Chapter Two\n\nMore text.\n");
  return dir;
}

test("validateBookId normalizes case and rejects unsafe ids", () => {
  assert.equal(validateBookId("ABCDEF123456"), "abcdef123456");
  assert.equal(validateBookId("c1c2c3d4e5f6"), "c1c2c3d4e5f6");
  for (const bad of ["", "../etc", "abc", "zzzzzzzzzzzz", "c1c2c3d4e5f6/..", "c1c2c3d4e5f6\n"]) {
    assert.throws(() => validateBookId(bad), /Invalid book id/, JSON.stringify(bad));
  }
});

test("saveTranslationChapter, updateBookTitles and VFS read/write flow", async () => {
  const dir = await writeBookFixture();
  // listBooks only keeps books whose source upload still exists.
  await saveUpload({
    id: BOOK_ID,
    filename: "demo.epub",
    data: Buffer.from("PK\x03\x04mimetypeapplication/epub+zip", "latin1"),
  });
  try {
    const first = await saveTranslationChapter({
      bookId: BOOK_ID,
      chapter: 1,
      title: "第一章 起点",
      content: "# 第一章 起点\n\n你好，世界。",
    });
    assert.equal(first.chapter.status, "done");
    assert.equal(first.chapter.title, "第一章 起点");
    assert.equal(first.book.translatedDocuments, 1);
    assert.deepEqual(first.nextBatch, [2]);
    const savedFirst = await fs.readFile(path.join(dir, "chapters", "0001.md"), "utf8");
    assert.ok(savedFirst.startsWith("# 第一章 起点"));
    // Missing image placeholder from the source is appended automatically.
    assert.ok(savedFirst.includes("![图片](../images/img-0001.jpg)"));

    await updateBookTitles({
      bookId: BOOK_ID,
      titleZh: "示例书（新）",
      authorZh: "简·多伊",
      titles: [{ chapter: 2, title: "第二章 终点" }],
    });

    const second = await saveTranslationChapter({
      bookId: BOOK_ID,
      chapter: "0002",
      title: "第二章 终点",
      content: "# 第二章 终点\n\n更多内容。",
    });
    assert.equal(second.book.status, "done");
    assert.equal(second.book.progress, 100);
    assert.equal(second.book.translatedDocuments, 2);

    const readme = await fs.readFile(path.join(dir, "README.md"), "utf8");
    assert.match(readme, /^# 示例书（新）/);
    assert.match(readme, /- 原书名：Demo Book/);
    assert.match(readme, /- 作者：简·多伊（Jane Doe）/);
    const toc = await fs.readFile(path.join(dir, "toc.md"), "utf8");
    assert.match(toc, /1\. \[第一章 起点\]\(chapters\/0001\.md\)/);
    assert.match(toc, /2\. \[第二章 终点\]\(chapters\/0002\.md\)/);

    const book = await getBook(BOOK_ID);
    assert.equal(book?.status, "done");
    assert.equal(book?.titleZh, "示例书（新）");

    const root = await listVfs("/library");
    assert.ok(root.entries.some((entry) => entry.bookId === BOOK_ID));
    const vfsChapter = await readVfsFile(`/library/${BOOK_ID}/chapters/0001.md`);
    assert.equal(vfsChapter.chapterId, "0001");
    assert.equal(vfsChapter.chapterTitle, "第一章 起点");
    assert.ok(vfsChapter.content.includes("你好，世界。"));
    const vfsSource = await readVfsFile(`/library/${BOOK_ID}/source/0002.md`);
    assert.equal(vfsSource.chapterTitle, "Chapter Two");
    const vfsToc = await readVfsFile(`/library/${BOOK_ID}/toc.md`);
    assert.equal(vfsToc.mime, "text/markdown; charset=utf-8");
  } finally {
    await deleteUpload(BOOK_ID);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("VFS path validation blocks escapes and bad book ids", async () => {
  // Paths that normalize back to the root stay inside /library instead of escaping.
  // (Checked before creating the fixture: listing /library prunes books without uploads.)
  assert.equal((await listVfs("/library/..")).path, "/library");
  assert.equal((await listVfs("/library/../../..")).path, "/library");
  await assert.rejects(() => listVfs("/library/../etc"), /Path must be inside \/library/);

  const dir = await writeBookFixture();
  try {
    for (const bad of [
      "/etc/passwd",
      "library/../etc",
      "/library/../../etc/passwd",
      "/library/../etc",
    ]) {
      await assert.rejects(() => listVfs(bad), /Path must be inside \/library/, bad);
    }
    await assert.rejects(() => listVfs("/library/not-an-id"), /Invalid book id/);
    await assert.rejects(() => readVfsFile("/etc/passwd"), /Path must be inside \/library/);
    await assert.rejects(
      () => readVfsFile("/library/../../etc/passwd"),
      /Path must be inside \/library/,
    );
    await assert.rejects(() => readVfsFile("/library/not-an-id/toc.md"), /Invalid book id/);
    await assert.rejects(() => readVfsFile("/library/deadbeef0000/toc.md"), /Book not found/);
    await assert.rejects(() => readVfsFile(`/library/${BOOK_ID}`), /Not a file path/);
    await assert.rejects(
      () => readVfsFile(`/library/${BOOK_ID}/chapters/../../secret.md`),
      /Not a file path|Path must be inside/,
    );
    await assert.rejects(
      () => readVfsFile(`/library/${BOOK_ID}/chapters/not-a-chapter.md`),
      /Chapter not found/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("parseTranslatedMarkdownBlocks extracts headings and paragraphs and skips images", () => {
  const markdown = [
    "# 第一章 标题",
    "",
    "第一段第一行",
    "第一段第二行",
    "",
    "![插图](../images/a.jpg)",
    "> [图片占位] 图片说明",
    "",
    "## 小节",
    "English line",
    "Second line",
  ].join("\n");
  assert.deepEqual(parseTranslatedMarkdownBlocks(markdown), [
    { kind: "heading", text: "第一章 标题" },
    { kind: "paragraph", text: "第一段第一行第一段第二行" },
    { kind: "heading", text: "小节" },
    { kind: "paragraph", text: "English line Second line" },
  ]);
  assert.deepEqual(parseTranslatedMarkdownBlocks(""), []);
});

test("applyTranslatedBlocksToStore maps blocks onto PDF layout entries and parts", () => {
  const store = emptyPdfTranslationStore();
  const entries = [
    { blockId: "p1-b0", part: 1, parts: 1 },
    { blockId: "p1-b1", part: 1, parts: 2 },
    { blockId: "p1-b1", part: 2, parts: 2 },
  ];

  // Fewer blocks than entries: the final entry absorbs the remainder.
  assert.equal(
    applyTranslatedBlocksToStore(store, entries, [
      { text: "标题译文" },
      { text: "第一段" },
    ]),
    2,
  );
  assert.equal(store.blocks["p1-b0"].text, "标题译文");
  assert.equal(store.blocks["p1-b1"].parts["1"], "第一段");
  assert.equal(store.blocks["p1-b1"].parts["2"], undefined);

  // More blocks than entries: last entry joins all remaining blocks.
  const store2 = emptyPdfTranslationStore();
  const updated = applyTranslatedBlocksToStore(store2, entries, [
    { text: "A" },
    { text: "B" },
    { text: "C" },
    { text: "D" },
  ]);
  assert.equal(updated, 3);
  assert.deepEqual(store2.blocks, {
    "p1-b0": { text: "A" },
    "p1-b1": { parts: { "1": "B", "2": "C\nD" } },
  });

  // Single entry joins all blocks.
  const store3 = emptyPdfTranslationStore();
  assert.equal(
    applyTranslatedBlocksToStore(store3, [{ blockId: "p2-b0", part: 1, parts: 1 }], [
      { text: "第一段" },
      { text: "第二段" },
    ]),
    1,
  );
  assert.equal(store3.blocks["p2-b0"].text, "第一段\n第二段");

  // Empty inputs and blank translations update nothing.
  const store4 = emptyPdfTranslationStore();
  assert.equal(applyTranslatedBlocksToStore(store4, [], [{ text: "x" }]), 0);
  assert.equal(applyTranslatedBlocksToStore(store4, entries, []), 0);
  assert.equal(
    applyTranslatedBlocksToStore(store4, [{ blockId: "p3-b0", part: 1, parts: 1 }], [
      { text: "   " },
    ]),
    0,
  );
  assert.deepEqual(store4.blocks, {});
});

test("pdf-layout helpers join, resolve and flatten block translations", () => {
  assert.equal(joinBlockParts({ "10": "J", "2": "B", "1": "A" }), "ABJ");
  assert.equal(joinBlockParts({ "1": " 你好 ", "2": "世界 " }), "你好世界");
  assert.equal(joinBlockParts({}), "");

  assert.equal(resolveBlockTranslation(undefined), "");
  assert.equal(resolveBlockTranslation("  plain  "), "plain");
  assert.equal(resolveBlockTranslation({ text: "  text  ", parts: { "1": "part" } }), "text");
  assert.equal(
    resolveBlockTranslation({ text: "   ", parts: { "2": "二", "1": "一" } }),
    "一二",
  );
  assert.equal(resolveBlockTranslation({}), "");

  const store = {
    version: 1,
    blocks: {
      "p1-b0": { text: "标题" },
      "p1-b1": { parts: { "2": "尾", "1": "头" } },
      "p1-b2": {},
    },
  };
  assert.deepEqual(flattenPdfTranslations(store), {
    "p1-b0": "标题",
    "p1-b1": "头尾",
  });
  assert.deepEqual(flattenPdfTranslations(emptyPdfTranslationStore()), {});
});
