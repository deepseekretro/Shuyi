import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { TRANSLATIONS_DIR } from "@/lib/translations";
import { openZip } from "@/lib/unzip";
import { BookExportError, describeBookExport, normalizeExportFormat } from "@/lib/export";
import { exportBookEpub } from "@/lib/epub-export";
import { searchTranslatedBook } from "@/lib/book-search";
import {
  BOOK_SEARCH_QUERY_LIMIT,
  BOOK_SEARCH_RESULT_LIMIT,
  readerLinks,
  readerSearchText,
  splitReaderLines,
} from "@/lib/reader-search";
import { GET as exportGet, HEAD as exportHead } from "@/pages/api/books/[id]/export";
import { GET as searchGet } from "@/pages/api/books/[id]/search";
import { POST as mcpPost } from "@/pages/api/mcp";

const NOW = "2026-01-02T03:04:05.000Z";
const EPUB_BOOK = "e5a1b2c3d4e5";
const FALLBACK_BOOK = "f5a1b2c3d4e5";
const UNTRANSLATED_BOOK = "a5a1b2c3d4e5";
const MANY_HITS_BOOK = "b5a1b2c3d4e5";

async function writeFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

function makeChapter(id, index, title, status = "done") {
  return {
    id,
    index,
    title,
    sourceTitle: `Source ${index}`,
    file: `chapters/${id}.md`,
    sourceFile: `source/${id}.md`,
    charCount: 0,
    status,
  };
}

function makeBook(id, overrides = {}) {
  return {
    id,
    uploadId: id,
    sourceName: `${id}.epub`,
    title: "Source Title",
    titleZh: "示例译本",
    author: "Jane Doe",
    authorZh: "简·多伊",
    sourceLang: "English",
    targetLang: "zh-CN",
    status: "done",
    progress: 100,
    totalDocuments: 1,
    translatedDocuments: 1,
    createdAt: NOW,
    updatedAt: NOW,
    sourceType: "epub",
    chapters: [],
    ...overrides,
  };
}

const PNG_BYTES = (() => {
  const canvas = createCanvas(16, 12);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#eef7ee";
  ctx.fillRect(0, 0, 16, 12);
  ctx.fillStyle = "#427858";
  ctx.fillRect(2, 2, 12, 8);
  return canvas.toBuffer("image/png");
})();

const JPG_BYTES = (() => {
  const canvas = createCanvas(14, 10);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#f0e6d2";
  ctx.fillRect(0, 0, 14, 10);
  ctx.fillStyle = "#334455";
  ctx.fillRect(3, 2, 8, 6);
  return canvas.toBuffer("image/jpeg");
})();

async function writeFixtures() {
  const dir = path.join(TRANSLATIONS_DIR, EPUB_BOOK);
  const book = makeBook(EPUB_BOOK, {
    totalDocuments: 3,
    translatedDocuments: 2,
    coverFile: "cover.png",
    coverMime: "image/png",
    chapters: [
      makeChapter("0001", 1, "第一章 启程", "done"),
      makeChapter("0002", 2, "第二章 插图", "done"),
      makeChapter("0003", 3, "第三章 未译", "pending"),
    ],
  });
  await writeFile(path.join(dir, "book.json"), JSON.stringify(book, null, 2));
  await writeFile(path.join(dir, "source", "0001.md"), "# Source One\n\nEnglish source.\n");
  await writeFile(path.join(dir, "source", "0003.md"), "# Source Three\n\nUntranslated source.\n");
  await writeFile(
    path.join(dir, "chapters", "0001.md"),
    [
      "# 第一章 启程",
      "",
      "这是第一章译文，Hello World 与 hello 都在这里。",
      "",
      "[前往第二章](../chapters/0002.md)",
      "",
      "[危险链接](javascript:alert(1))",
      "",
      "[外部链接](https://example.com/path?a=1&b=2)",
      "",
      "![插图一](../images/img-0001.png)",
      "",
      "![缺失图](../images/missing.png)",
      "",
      "![原图回退](../images/img-0002.jpg)",
      "",
      "![坏图](../images/broken.png)",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(dir, "chapters", "0002.md"),
    [
      "# 第二章 插图",
      "",
      "第二章正文包含 term C++ 与 **重要** 内容。",
      "",
      "![原图回退](../images/img-0002.jpg)",
      "",
      "返回 [第一章](../chapters/0001.md)",
      "",
    ].join("\n"),
  );
  await writeFile(path.join(dir, "images", "img-0001.png"), PNG_BYTES);
  await writeFile(path.join(dir, "images", "original", "img-0002.jpg"), JPG_BYTES);
  await writeFile(path.join(dir, "images", "broken.png"), Buffer.from("not an image"));
  await writeFile(path.join(dir, "cover.png"), PNG_BYTES);

  const fallbackDir = path.join(TRANSLATIONS_DIR, FALLBACK_BOOK);
  const fallback = makeBook(FALLBACK_BOOK, {
    title: "No Cover",
    titleZh: "无封面书",
    author: "Anon",
    authorZh: "佚名",
    chapters: [makeChapter("0001", 1, "唯一章节", "done")],
  });
  await writeFile(path.join(fallbackDir, "book.json"), JSON.stringify(fallback, null, 2));
  await writeFile(path.join(fallbackDir, "chapters", "0001.md"), "唯一章节译文内容。\n");

  const untranslatedDir = path.join(TRANSLATIONS_DIR, UNTRANSLATED_BOOK);
  const untranslated = makeBook(UNTRANSLATED_BOOK, {
    status: "translating",
    progress: 0,
    translatedDocuments: 0,
    chapters: [makeChapter("0001", 1, "尚未翻译", "pending")],
  });
  await writeFile(path.join(untranslatedDir, "book.json"), JSON.stringify(untranslated, null, 2));

  const manyDir = path.join(TRANSLATIONS_DIR, MANY_HITS_BOOK);
  const many = makeBook(MANY_HITS_BOOK, {
    titleZh: "多次命中",
    chapters: [makeChapter("0001", 1, "很多关键词", "done")],
  });
  await writeFile(path.join(manyDir, "book.json"), JSON.stringify(many, null, 2));
  const lines = ["# 很多关键词", ""];
  for (let i = 0; i < 70; i += 1) lines.push(`第 ${i + 1} 行包含 needle 关键词。`);
  await writeFile(path.join(manyDir, "chapters", "0001.md"), lines.join("\n"));
}

const fixturesReady = writeFixtures();

async function withZip(filePath, fn) {
  const archive = await openZip(filePath);
  try {
    return await fn(archive);
  } finally {
    await archive.close();
  }
}

async function zipText(archive, name) {
  const entry = archive.entries.find((candidate) => candidate.path === name);
  assert.ok(entry, `ZIP entry not found: ${name}`);
  return (await archive.readEntry(entry)).toString("utf8");
}

async function zipBuffer(archive, name) {
  const entry = archive.entries.find((candidate) => candidate.path === name);
  assert.ok(entry, `ZIP entry not found: ${name}`);
  return archive.readEntry(entry);
}

function routeContext(url, params = {}) {
  const request = new Request(url);
  return { params, request, url: new URL(url) };
}

test("EPUB export writes a standard EPUB 3 with only translated chapters, cover, images and valid structure", async () => {
  await fixturesReady;
  assert.equal(normalizeExportFormat("EPUB"), "epub");
  const archive = await exportBookEpub(EPUB_BOOK);
  try {
    assert.equal(archive.fileName, "示例译本.epub");
    assert.ok(archive.size > 100);
    const raw = await fs.readFile(archive.filePath);
    assert.equal(raw.length, archive.size);

    // The mimetype entry must come first, be stored uncompressed, and carry
    // its CRC and sizes in the local header (no data descriptor flag).
    assert.deepEqual(raw.subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    assert.equal(raw.readUInt16LE(6) & 0x08, 0);
    assert.equal(raw.readUInt16LE(8), 0);
    assert.equal(raw.readUInt32LE(18), 20);
    assert.equal(raw.readUInt32LE(22), 20);
    assert.equal(raw.readUInt16LE(26), 8);
    assert.equal(raw.readUInt16LE(28), 0);
    assert.equal(raw.subarray(30, 38).toString("ascii"), "mimetype");
    assert.equal(raw.subarray(38, 58).toString("ascii"), "application/epub+zip");

    await withZip(archive.filePath, async (zip) => {
      assert.equal(zip.entries[0].path, "mimetype");
      assert.equal(zip.entries[0].method, 0);
      assert.equal(zip.entries[0].flags & 0x08, 0);
      assert.equal(await zipText(zip, "mimetype"), "application/epub+zip");

      // Every entry must be readable and pass CRC/size validation.
      for (const entry of zip.entries) await zip.readEntry(entry);
      const names = zip.entries.map((entry) => entry.path);
      for (const required of [
        "mimetype",
        "META-INF/container.xml",
        "EPUB/book.css",
        "EPUB/images/cover.png",
        "EPUB/text/chapter-1.xhtml",
        "EPUB/text/chapter-2.xhtml",
        "EPUB/nav.xhtml",
        "EPUB/book.opf",
        "EPUB/images/image-1.png",
        "EPUB/images/image-2.jpg",
      ]) {
        assert.ok(names.includes(required), `missing ${required}`);
      }
      assert.equal(names.some((name) => name.includes("chapter-3")), false);
      assert.equal(names.some((name) => name.includes("0003")), false);
      assert.equal(names.some((name) => name.includes("source")), false);
      assert.equal(names.some((name) => name.includes("broken") || name.includes("missing")), false);

      const container = await zipText(zip, "META-INF/container.xml");
      assert.match(container, /full-path="EPUB\/book\.opf"/);
      assert.match(container, /media-type="application\/oebps-package\+xml"/);

      const opf = await zipText(zip, "EPUB/book.opf");
      assert.match(opf, /<package[^>]*version="3\.0"[^>]*xml:lang="zh-CN"/);
      assert.match(opf, /<dc:title>示例译本<\/dc:title>/);
      assert.match(opf, /<dc:creator>简·多伊<\/dc:creator>/);
      assert.match(opf, /<dc:language>zh-CN<\/dc:language>/);
      assert.match(opf, /<dc:identifier[^>]*>urn:shuyi:e5a1b2c3d4e5<\/dc:identifier>/);
      assert.match(opf, /<meta property="dcterms:modified">\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z<\/meta>/);
      assert.match(opf, /<item id="nav" href="nav\.xhtml" media-type="application\/xhtml\+xml" properties="nav"\/>/);
      assert.match(opf, /<item id="cover" href="images\/cover\.png" media-type="image\/png" properties="cover-image"\/>/);
      assert.match(opf, /<item id="chapter-1" href="text\/chapter-1\.xhtml" media-type="application\/xhtml\+xml"\/>/);
      assert.match(opf, /<item id="chapter-2" href="text\/chapter-2\.xhtml" media-type="application\/xhtml\+xml"\/>/);
      assert.equal(opf.includes("chapter-3"), false);
      const spine = opf.slice(opf.indexOf("<spine>"), opf.indexOf("</spine>"));
      assert.deepEqual(
        [...spine.matchAll(/<itemref idref="([^"]+)"\/>/g)].map((match) => match[1]),
        ["chapter-1", "chapter-2"],
      );

      const nav = await zipText(zip, "EPUB/nav.xhtml");
      assert.match(nav, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
      assert.match(nav, /<html[^>]*xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"[^>]*lang="zh-CN"/);
      assert.match(nav, /<nav epub:type="toc" id="toc"><h1>目录<\/h1><ol>/);
      assert.match(nav, /<a href="text\/chapter-1\.xhtml">第一章 启程<\/a>/);
      assert.match(nav, /<a href="text\/chapter-2\.xhtml">第二章 插图<\/a>/);
      assert.equal(nav.includes("第三章"), false);
      assert.match(nav, /href="book\.css"/);

      const chapter1 = await zipText(zip, "EPUB/text/chapter-1.xhtml");
      assert.match(chapter1, /<title>第一章 启程<\/title>/);
      assert.match(chapter1, /href="\.\.\/book\.css"/);
      assert.equal((chapter1.match(/<h1>第一章 启程<\/h1>/g) ?? []).length, 1);
      assert.match(chapter1, /这是第一章译文，Hello World 与 hello 都在这里。/);
      assert.match(chapter1, /<a href="chapter-2\.xhtml">前往第二章<\/a>/);
      assert.equal(chapter1.includes("javascript:"), false);
      assert.match(chapter1, /危险链接/);
      assert.match(chapter1, /<a href="https:\/\/example\.com\/path\?a=1&amp;b=2">外部链接<\/a>/);
      assert.match(chapter1, /<img src="\.\.\/images\/image-1\.png" alt="插图一"\/>/);
      assert.match(chapter1, /<img src="\.\.\/images\/image-2\.jpg" alt="原图回退"\/>/);
      assert.match(chapter1, /<span>［插图不可用：缺失图］<\/span>/);
      assert.match(chapter1, /<span>［插图不可用：坏图］<\/span>/);
      assert.equal((chapter1.match(/<img /g) ?? []).length, 2);

      const chapter2 = await zipText(zip, "EPUB/text/chapter-2.xhtml");
      assert.match(chapter2, /<h1>第二章 插图<\/h1>/);
      assert.match(chapter2, /<strong>重要<\/strong>/);
      assert.match(chapter2, /<img src="\.\.\/images\/image-2\.jpg" alt="原图回退"\/>/);
      assert.match(chapter2, /<a href="chapter-1\.xhtml">第一章<\/a>/);
      assert.equal((chapter2.match(/<img /g) ?? []).length, 1);

      assert.deepEqual(await zipBuffer(zip, "EPUB/images/cover.png"), PNG_BYTES);
      assert.deepEqual(await zipBuffer(zip, "EPUB/images/image-1.png"), PNG_BYTES);
      assert.deepEqual(await zipBuffer(zip, "EPUB/images/image-2.jpg"), JPG_BYTES);
    });
  } finally {
    await archive.cleanup();
  }
  await assert.rejects(() => fs.access(archive.filePath));

  // Fallback SVG cover when no cover image exists.
  const fallback = await exportBookEpub(FALLBACK_BOOK);
  try {
    assert.equal(fallback.fileName, "无封面书.epub");
    await withZip(fallback.filePath, async (zip) => {
      const cover = await zipText(zip, "EPUB/images/cover.svg");
      assert.match(cover, /^<svg /);
      assert.match(cover, /无封面书/);
      assert.match(cover, /佚名/);
      const opf = await zipText(zip, "EPUB/book.opf");
      assert.match(opf, /href="images\/cover\.svg" media-type="image\/svg\+xml" properties="cover-image"/);
      assert.match(opf, /<dc:title>无封面书<\/dc:title>/);
      assert.match(await zipText(zip, "EPUB/text/chapter-1.xhtml"), /唯一章节译文内容。/);
    });
  } finally {
    await fallback.cleanup();
  }

  // A book with no translated chapters cannot be exported as EPUB.
  await assert.rejects(
    () => exportBookEpub(UNTRANSLATED_BOOK),
    (error) =>
      error instanceof BookExportError &&
      error.code === "BOOK_NOT_READY" &&
      error.status === 409,
  );
  await assert.rejects(
    () => exportBookEpub("deadbeef0000"),
    (error) =>
      error instanceof BookExportError &&
      error.code === "BOOK_NOT_FOUND" &&
      error.status === 404,
  );
});

test("HTTP GET/HEAD and MCP export_book expose format=epub", async () => {
  await fixturesReady;
  const url = `http://127.0.0.1:4399/api/books/${EPUB_BOOK}/export?format=epub`;
  const getResponse = await exportGet(routeContext(url, { id: EPUB_BOOK }));
  assert.equal(getResponse.status, 200);
  assert.equal(getResponse.headers.get("content-type"), "application/epub+zip");
  assert.equal(getResponse.headers.get("cache-control"), "no-store");
  const disposition = getResponse.headers.get("content-disposition") ?? "";
  assert.match(disposition, /^attachment; filename="book-e5a1b2c3d4e5\.epub"; filename\*=UTF-8''.+\.epub$/);
  const body = Buffer.from(await getResponse.arrayBuffer());
  assert.equal(Number(getResponse.headers.get("content-length")), body.length);
  assert.deepEqual(body.subarray(30, 38).toString("ascii"), "mimetype");

  const headResponse = await exportHead(routeContext(url, { id: EPUB_BOOK }));
  assert.equal(headResponse.status, 200);
  assert.equal(headResponse.headers.get("content-type"), "application/epub+zip");
  assert.equal(headResponse.headers.get("content-disposition"), disposition);
  assert.equal(Number(headResponse.headers.get("content-length")), body.length);
  assert.equal(await headResponse.text(), "");

  const headBad = await exportHead(
    routeContext(`http://127.0.0.1:4399/api/books/${EPUB_BOOK}/export?format=pdf`, { id: EPUB_BOOK }),
  );
  assert.equal(headBad.status, 400);
  assert.equal(headBad.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(await headBad.text(), "");

  const headUnready = await exportHead(
    routeContext(`http://127.0.0.1:4399/api/books/${UNTRANSLATED_BOOK}/export?format=epub`, {
      id: UNTRANSLATED_BOOK,
    }),
  );
  assert.equal(headUnready.status, 409);
  assert.equal(await headUnready.text(), "");

  const described = await describeBookExport(EPUB_BOOK, "http://127.0.0.1:4399/");
  assert.equal(described.formats.epub.url, `http://127.0.0.1:4399/api/books/${EPUB_BOOK}/export?format=epub`);
  assert.equal(described.formats.epub.relativeUrl, `/api/books/${EPUB_BOOK}/export?format=epub`);
  assert.equal(described.formats.epub.contentType, "application/epub+zip");

  let rpcId = 0;
  const rpc = async (method, params = {}) => {
    const response = await mcpPost({
      request: new Request("http://127.0.0.1:4399/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: (rpcId += 1), method, params }),
      }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const listed = await rpc("tools/list");
  const exportTool = listed.result.tools.find((tool) => tool.name === "export_book");
  assert.ok(exportTool);
  assert.deepEqual(exportTool.inputSchema.properties.format.enum, ["md", "json", "zip", "epub"]);
  assert.equal(
    listed.result.tools.some((tool) => /search/i.test(tool.name)),
    false,
    "full-text search must not be exposed as a separate MCP tool",
  );
  const called = await rpc("tools/call", {
    name: "export_book",
    arguments: { bookId: EPUB_BOOK, format: "epub" },
  });
  const payload = JSON.parse(called.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.selected, "epub");
  assert.equal(payload.formats.epub.relativeUrl, `/api/books/${EPUB_BOOK}/export?format=epub`);
  assert.equal(payload.formats.epub.contentType, "application/epub+zip");

  const bad = await rpc("tools/call", {
    name: "export_book",
    arguments: { bookId: EPUB_BOOK, format: "pdf" },
  });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /不支持该导出格式/);
});

test("full-text search finds Chinese and case-insensitive English with snippets, bounds and cancellation", async () => {
  await fixturesReady;

  // Helper-level checks keep renderer offsets consistent with search offsets.
  assert.equal(readerSearchText("# 标题"), "标题");
  assert.equal(readerSearchText("> 引用文字"), "引用文字");
  assert.equal(readerSearchText("- 列表 [链接](https://example.com) 文本"), "列表 链接 文本");
  assert.equal(readerSearchText("![图注](../images/a.png)"), "图注");
  const linkLine = "前 [链接](https://example.com) 后";
  assert.deepEqual([...readerLinks(linkLine)].map((m) => [m[1], m[2]]), [["链接", "https://example.com"]]);
  assert.deepEqual(splitReaderLines("a\r\nb\rc\n"), ["a", "b", "c", ""]);

  const { getBook } = await import("@/lib/translations");
  const book = await getBook(EPUB_BOOK);
  assert.ok(book);

  const english = await searchTranslatedBook(book, "hello");
  assert.equal(english.truncated, false);
  assert.equal(english.hits.length, 2);
  assert.deepEqual(english.hits.map((hit) => hit.match), ["Hello", "hello"]);
  for (const hit of english.hits) {
    assert.equal(hit.chapterId, "0001");
    assert.equal(hit.chapterIndex, 1);
    assert.equal(hit.chapterTitle, "第一章 启程");
    assert.equal(hit.line, 2);
    assert.ok(hit.before.includes("这是第一章译文"));
    assert.ok(hit.after.includes("World") || hit.after.includes("都在这里"));
  }
  const offsets = english.hits.map((hit) => hit.offset);
  assert.equal(offsets[0], readerSearchText("这是第一章译文，Hello World 与 hello 都在这里。").indexOf("Hello"));
  assert.equal(offsets[1], offsets[0] + "Hello World 与 ".length);

  const upper = await searchTranslatedBook(book, "HELLO");
  assert.deepEqual(upper.hits.map((hit) => [hit.chapterId, hit.line, hit.offset, hit.match]), english.hits.map((hit) => [hit.chapterId, hit.line, hit.offset, hit.match]));

  const chinese = await searchTranslatedBook(book, "第二章正文");
  assert.equal(chinese.hits.length, 1);
  assert.equal(chinese.hits[0].chapterId, "0002");
  assert.equal(chinese.hits[0].chapterIndex, 2);
  assert.equal(chinese.hits[0].chapterTitle, "第二章 插图");
  assert.equal(chinese.hits[0].line, 2);
  assert.ok(chinese.hits[0].before.endsWith(""));
  assert.ok(chinese.hits[0].after.includes("包含 term C++"));

  const linkLabel = await searchTranslatedBook(book, "前往第二章");
  assert.equal(linkLabel.hits.length, 1);
  assert.equal(linkLabel.hits[0].chapterId, "0001");
  assert.equal(linkLabel.hits[0].line, 4);
  assert.equal(linkLabel.hits[0].match, "前往第二章");
  assert.equal(linkLabel.hits[0].before, "");

  const imageAlt = await searchTranslatedBook(book, "缺失图");
  assert.equal(imageAlt.hits.length, 1);
  assert.equal(imageAlt.hits[0].chapterId, "0001");
  assert.equal(imageAlt.hits[0].line, 12);
  assert.equal(imageAlt.hits[0].offset, 0);

  const literal = await searchTranslatedBook(book, "c++");
  assert.equal(literal.hits.length, 1);
  assert.equal(literal.hits[0].match, "C++");
  assert.equal(literal.hits[0].chapterId, "0002");
  const regexChars = await searchTranslatedBook(book, "a=1&b=2");
  assert.equal(regexChars.hits.length, 0, "link destinations must not be searched as visible text");

  const none = await searchTranslatedBook(book, "不存在的词语");
  assert.deepEqual(none, { hits: [], truncated: false });
  assert.deepEqual(await searchTranslatedBook(book, ""), { hits: [], truncated: false });

  // Untranslated chapters and missing files do not contribute hits.
  const untranslatedText = await searchTranslatedBook(book, "Source Three");
  assert.equal(untranslatedText.hits.length, 0);

  const manyBook = await getBook(MANY_HITS_BOOK);
  assert.ok(manyBook);
  const many = await searchTranslatedBook(manyBook, "needle");
  assert.equal(many.hits.length, BOOK_SEARCH_RESULT_LIMIT);
  assert.equal(many.truncated, true);
  assert.equal(many.hits[0].line, 2);
  assert.equal(many.hits.at(-1).line, 2 + BOOK_SEARCH_RESULT_LIMIT - 1);

  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await assert.rejects(() => searchTranslatedBook(book, "hello", controller.signal), /cancelled/);

  // HTTP route validation, bounded query and response shape.
  const route = (id, query, signal) => {
    const url = new URL(`http://127.0.0.1:4399/api/books/${id}/search`);
    if (query !== undefined) url.searchParams.set("q", query);
    const request = new Request(url, signal ? { signal } : undefined);
    return searchGet({ params: { id }, request, url });
  };
  assert.equal((await route("../etc", "hello")).status, 400);
  assert.equal((await route(EPUB_BOOK, "")).status, 400);
  assert.equal((await route(EPUB_BOOK, "x".repeat(BOOK_SEARCH_QUERY_LIMIT + 1))).status, 400);
  assert.equal((await route("deadbeef0000", "hello")).status, 404);

  const ok = await route(EPUB_BOOK, "hello");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  const body = await ok.json();
  assert.equal(body.ok, true);
  assert.equal(body.hits.length, 2);
  assert.equal(body.truncated, false);

  const aborted = await route(EPUB_BOOK, "hello", AbortSignal.abort(new Error("stop")));
  assert.equal(aborted.status, 408);
});
