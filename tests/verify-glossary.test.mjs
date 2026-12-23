import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  TRANSLATIONS_DIR,
  extractVerificationNumbers,
  getBookGlossary,
  glossaryTermOccurs,
  stripMarkdownForAnalysis,
  updateBookGlossary,
  verifyBookTranslation,
} from "@/lib/translations";
import { GET as getGlossaryRoute, PUT as putGlossaryRoute } from "@/pages/api/books/[id]/glossary";

const CLEAN_BOOK_ID = "a1a2a3a4a501";
const PROBLEM_BOOK_ID = "a1a2a3a4a502";
const IMAGE_BOOK_ID = "a1a2a3a4a503";
const PDF_BOOK_ID = "a1a2a3a4a504";
const GLOSSARY_BOOK_ID = "a1a2a3a4a505";
const ROUTE_BOOK_ID = "a1a2a3a4a506";

async function writeVerifyBook(bookId, chapters, options = {}) {
  const dir = path.join(TRANSLATIONS_DIR, bookId);
  await fs.mkdir(path.join(dir, "chapters"), { recursive: true });
  await fs.mkdir(path.join(dir, "source"), { recursive: true });
  const now = "2026-01-01T00:00:00.000Z";
  const chapterRecords = [];
  for (let i = 0; i < chapters.length; i += 1) {
    const chapter = chapters[i];
    const chapterId = chapter.id ?? String(i + 1).padStart(4, "0");
    chapterRecords.push({
      id: chapterId,
      index: i + 1,
      title: chapter.title ?? `第${i + 1}章`,
      sourceTitle: chapter.sourceTitle ?? `Chapter ${i + 1}`,
      file: `chapters/${chapterId}.md`,
      sourceFile: `source/${chapterId}.md`,
      charCount: chapter.translated.length,
      status: "done",
    });
    await fs.writeFile(path.join(dir, "source", `${chapterId}.md`), chapter.source, "utf8");
    await fs.writeFile(path.join(dir, "chapters", `${chapterId}.md`), chapter.translated, "utf8");
  }
  const book = {
    id: bookId,
    uploadId: bookId,
    sourceName: options.sourceType === "pdf" ? "demo.pdf" : "demo.epub",
    title: "Demo Book",
    titleZh: "示例书",
    author: "Jane Doe",
    authorZh: "简·多伊",
    sourceLang: "English",
    targetLang: "简体中文",
    status: "done",
    progress: 100,
    totalDocuments: chapters.length,
    translatedDocuments: chapters.length,
    sourceType: options.sourceType ?? "epub",
    createdAt: now,
    updatedAt: now,
    ...(options.book ?? {}),
    chapters: chapterRecords,
  };
  await fs.writeFile(path.join(dir, "book.json"), JSON.stringify(book, null, 2));
  await fs.writeFile(
    path.join(dir, "toc.md"),
    `# 示例书\n\n${chapterRecords.map((c) => `${c.index}. [${c.title}](chapters/${c.id}.md)`).join("\n")}\n`,
    "utf8",
  );
  await fs.writeFile(path.join(dir, "README.md"), "# 示例书\n\n- 原书名：Demo Book\n", "utf8");
  if (options.glossary) {
    await fs.writeFile(
      path.join(dir, "glossary.json"),
      JSON.stringify(
        { version: 1, entries: options.glossary, updatedAt: "2026-01-01T00:00:00.000Z" },
        null,
        2,
      ),
    );
  }
  if (options.layout) {
    await fs.writeFile(path.join(dir, "layout.json"), JSON.stringify(options.layout, null, 2));
  }
  if (options.translatedPdf) {
    await fs.writeFile(path.join(dir, "translated.pdf"), options.translatedPdf, "latin1");
  }
  return dir;
}

async function cleanupBook(bookId) {
  await fs.rm(path.join(TRANSLATIONS_DIR, bookId), { recursive: true, force: true });
}

test("verification helpers normalize numbers and match glossary terms safely", () => {
  assert.deepEqual(extractVerificationNumbers("Version 2024 shipped 1,234,567 units at 30 %."), [
    "2024",
    "1234567",
    "30%",
  ]);
  assert.deepEqual(extractVerificationNumbers("２０２４ 年增长 7.50％ 与 0.500"), [
    "2024",
    "7.5%",
    "0.5",
  ]);
  // Single-digit plain integers are often written as Chinese numerals; keep percentages/decimals.
  assert.deepEqual(extractVerificationNumbers("3 apples, 3.5 kg, 3% off, 12 pages"), [
    "3.5",
    "3%",
    "12",
  ]);
  assert.deepEqual(extractVerificationNumbers("value 3.0 vs 4.00 and 5"), ["3", "4"]);

  assert.equal(glossaryTermOccurs("The Epistemic value", "epistemic"), true);
  assert.equal(glossaryTermOccurs("Epistemically speaking", "epistemic"), false);
  assert.equal(glossaryTermOccurs("A social   contract here", "social contract"), true);
  assert.equal(glossaryTermOccurs("认识论价值很高", "认识论"), true);
  assert.equal(glossaryTermOccurs("认识论价值很高", "认知论"), false);

  const stripped = stripMarkdownForAnalysis(
    "# 标题\n\n正文 `code` ![图](../images/a.jpg)\n\n> [图片占位] 说明\n",
  );
  assert.match(stripped, /标题/);
  assert.match(stripped, /正文/);
  assert.doesNotMatch(stripped, /images|图片占位|code/);
});

test("verify_translation accepts a clean chapter with images, numbers and glossary terms", async () => {
  const dir = await writeVerifyBook(
    CLEAN_BOOK_ID,
    [
      {
        id: "0001",
        title: "第一章 开端",
        sourceTitle: "The Beginning",
        source: [
          "# The Beginning",
          "",
          "In 2024, the epistemic value rose to 30% across 1,200 trials, and the social contract matters for every reader.",
          "",
          "Second paragraph explains the idea in detail.",
          "",
          "![figure](../images/img-0001.jpg)",
          "",
        ].join("\n"),
        translated: [
          "# 开端",
          "",
          "2024 年，认识论价值在 1,200 次试验中升至 30%，社会契约对每位读者都很重要。",
          "",
          "第二段详细解释这一观点。",
          "",
          "![figure](../images/img-0001.jpg)",
          "",
        ].join("\n"),
      },
    ],
    {
      glossary: [
        { source: "epistemic", target: "认识论" },
        { source: "social contract", target: "社会契约" },
        { source: "absent term", target: "不存在的术语" },
      ],
    },
  );
  try {
    const result = await verifyBookTranslation(CLEAN_BOOK_ID);
    assert.equal(result.ok, true);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.checkedChapters, 1);
    assert.equal(result.suspiciousChapters.length, 0);
    assert.equal(result.missingNumbers.length, 0);
    assert.equal(result.glossaryInconsistencies.length, 0);
    assert.equal(result.quality.analyzedChapters, 1);
    assert.ok(result.quality.sourceChars > 100);
    assert.ok(result.quality.charRatio > 0.18);
    assert.ok(result.quality.cjkRatio > 0.15);
    assert.equal(result.quality.glossaryEntriesChecked, 3);
    assert.equal(result.quality.missingImagePlaceholderCount, 0);
    assert.equal(result.contentChecks.pagination.total, 1);
    assert.equal(result.contentChecks.pagination.hasMore, false);
    assert.equal(result.contentChecks.chapters[0].chapterId, "0001");
    assert.equal(result.contentChecks.chapters[0].suspicious, false);
  } finally {
    await cleanupBook(CLEAN_BOOK_ID);
  }
});

test("verify_translation reports content-quality warnings without flipping ok unless strict", async () => {
  await writeVerifyBook(
    PROBLEM_BOOK_ID,
    [
      {
        id: "0001",
        title: "第一章 正常",
        sourceTitle: "Clean Chapter",
        source: [
          "# Clean Chapter",
          "",
          "The epistemic approach and the social contract help readers understand 2024 results at 30%.",
          "",
          "A second paragraph keeps the structure balanced and readable.",
          "",
        ].join("\n"),
        translated: [
          "# 正常章节",
          "",
          "认识论方法与社会契约帮助读者理解 2024 年 30% 的结果。",
          "",
          "第二段保持结构平衡且便于阅读。",
          "",
        ].join("\n"),
      },
      {
        id: "0002",
        title: "第二章 过短",
        sourceTitle: "Too Short",
        source: [
          "# Too Short",
          "",
          "This source chapter has plenty of English text to translate, with several clauses and details that should become a full Chinese paragraph rather than a few characters.",
          "",
        ].join("\n"),
        translated: "# 过短\n\n太短。\n",
      },
      {
        id: "0003",
        title: "第三章 未翻译",
        sourceTitle: "Untranslated",
        source: [
          "# Untranslated",
          "",
          "This source paragraph remains entirely in English inside the translated chapter, which means the model left a long sentence unconverted for the reader.",
          "",
        ].join("\n"),
        translated: [
          "# 未翻译",
          "",
          "This chapter was not translated at all and still contains a long English sentence that should have been Chinese for readers.",
          "",
        ].join("\n"),
      },
      {
        id: "0004",
        title: "第四章 结构",
        sourceTitle: "Structure",
        source: [
          "# Structure",
          "",
          "First paragraph of the original text.",
          "",
          "## Part One",
          "",
          "Second paragraph with enough English words to avoid coverage concerns.",
          "",
          "## Part Two",
          "",
          "Third paragraph continues the discussion in detail.",
          "",
          "Fourth paragraph finishes the section.",
          "",
        ].join("\n"),
        translated: [
          "# 结构",
          "",
          "这是一段很长的中文译文，用来保证字符覆盖比例足够高而不会触发低覆盖率警告，同时把原文多个段落和标题合并成了一整段，因此标题数量和段落数量都会与原文产生明显差异，用来测试结构漂移检测是否正确报告问题。",
          "",
        ].join("\n"),
      },
      {
        id: "0005",
        title: "第五章 俄文未翻译",
        sourceTitle: "Russian",
        source: [
          "# Russian",
          "",
          "Это исходная глава на русском языке, содержащая достаточно длинный текст для проверки покрытия и определения невыполненного перевода без опоры на латиницу.",
          "",
        ].join("\n"),
        translated: [
          "# 俄文",
          "",
          "Эта глава осталась на русском языке и содержит достаточно длинный текст, который должен был быть переведён на китайский язык для читателя.",
          "",
        ].join("\n"),
      },
      {
        id: "0006",
        title: "第六章 数字",
        sourceTitle: "Numbers",
        source: [
          "# Numbers",
          "",
          "In 1999 the rate was 42% with a factor of 3.14 and 1,500 samples.",
          "",
          "Another paragraph mentions 2024 and 7.5%.",
          "",
        ].join("\n"),
        translated: [
          "# 数字",
          "",
          "那年比率发生变化，系数也随之调整，样本数量很多。",
          "",
          "另一段提到了年份和百分比。",
          "",
        ].join("\n"),
      },
      {
        id: "0007",
        title: "第七章 术语",
        sourceTitle: "Terms",
        source: [
          "# Terms",
          "",
          "The epistemic approach matters here.",
          "",
          "Another paragraph discusses the social contract.",
          "",
        ].join("\n"),
        translated: [
          "# 术语",
          "",
          "这种认知方法在这里很重要。",
          "",
          "另一段讨论社会契约。",
          "",
        ].join("\n"),
      },
    ],
    {
      glossary: [
        { source: "epistemic", target: "认识论" },
        { source: "social contract", target: "社会契约" },
      ],
    },
  );
  try {
    const result = await verifyBookTranslation(PROBLEM_BOOK_ID);
    assert.equal(result.ok, true, "warnings must not flip ok by default");
    assert.deepEqual(result.issues, []);
    assert.equal(result.quality.analyzedChapters, 7);
    assert.deepEqual(result.quality.suspiciousChapterIndexes, [2, 3, 4, 5]);
    assert.ok(result.quality.lowRatioChapterIndexes.includes(2));
    assert.ok(result.quality.untranslatedChapterIndexes.includes(3));
    assert.ok(result.quality.untranslatedChapterIndexes.includes(5), "Cyrillic source/content must be detected as untranslated");
    assert.ok(result.quality.structureMismatchChapterIndexes.includes(4));
    assert.ok(result.quality.missingNumberChapterIndexes.includes(6));
    assert.equal(result.quality.missingNumberCount, 6);
    assert.equal(result.quality.glossaryInconsistencyCount, 1);
    assert.equal(result.quality.glossaryInconsistentChapterIndexes[0], 7);
    assert.equal(result.quality.glossaryEntriesChecked, 2);

    assert.equal(result.suspiciousChapters.length, 4);
    assert.match(result.warnings.join("\n"), /chapter 2 content warning: low translation ratio/);
    assert.match(result.warnings.join("\n"), /chapter 3 content warning: low Chinese ratio/);
    assert.match(result.warnings.join("\n"), /chapter 4 content warning: heading count mismatch/);
    assert.match(result.warnings.join("\n"), /paragraph count mismatch \(source 4, translation 1\)/);
    assert.match(result.warnings.join("\n"), /chapter 5 content warning: low Chinese ratio/);
    assert.match(result.warnings.join("\n"), /chapter 6: missing number\(s\)/);
    assert.match(result.missingNumbers.map((item) => item.number).join(","), /1999/);
    assert.match(result.warnings.join("\n"), /chapter 7: glossary terms not matched/);
    assert.deepEqual(result.glossaryInconsistencies, [
      { chapter: 7, source: "epistemic", target: "认识论" },
    ]);

    const paginated = await verifyBookTranslation(PROBLEM_BOOK_ID, { offset: 2, limit: 2 });
    assert.equal(paginated.contentChecks.chapters.length, 2);
    assert.deepEqual(
      paginated.contentChecks.chapters.map((item) => item.chapter),
      [3, 4],
    );
    assert.deepEqual(paginated.contentChecks.pagination, {
      total: 7,
      offset: 2,
      limit: 2,
      returned: 2,
      hasMore: true,
      nextOffset: 4,
    });
    assert.equal(paginated.quality.analyzedChapters, 7);
    assert.equal(paginated.quality.missingNumberCount, 6);

    const strictResult = await verifyBookTranslation(PROBLEM_BOOK_ID, { strict: true });
    assert.equal(strictResult.strict, true);
    assert.equal(strictResult.ok, false);
  } finally {
    await cleanupBook(PROBLEM_BOOK_ID);
  }
});

test("verify_translation keeps hard image checks and warns on placeholder order", async () => {
  await writeVerifyBook(IMAGE_BOOK_ID, [
    {
      id: "0001",
      title: "第一章 图片顺序",
      source: [
        "# Order",
        "",
        "The story starts here with enough words for a normal translation.",
        "",
        "![one](../images/img-0001.jpg)",
        "",
        "![two](../images/img-0002.jpg)",
        "",
      ].join("\n"),
      translated: [
        "# 图片顺序",
        "",
        "故事从这里开始，文字足够形成正常译文。",
        "",
        "![two](../images/img-0002.jpg)",
        "",
        "![one](../images/img-0001.jpg)",
        "",
      ].join("\n"),
    },
    {
      id: "0002",
      title: "第二章 缺图",
      source: [
        "# Missing",
        "",
        "A second chapter mentions details that need translation.",
        "",
        "![figure](../images/img-0003.jpg)",
        "",
      ].join("\n"),
      translated: "# 缺图\n\n第二章提到了需要翻译的细节。\n",
    },
  ]);
  try {
    const result = await verifyBookTranslation(IMAGE_BOOK_ID);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((issue) => issue.includes("missing image placeholders")));
    assert.equal(result.missingImagePlaceholders.length, 1);
    assert.equal(result.missingImagePlaceholders[0].chapter, 2);
    assert.equal(result.imageOrderMismatches.length, 1);
    assert.equal(result.imageOrderMismatches[0].chapter, 1);
    assert.equal(result.quality.imageOrderMismatchChapters, 1);
    assert.equal(result.quality.missingImagePlaceholderCount, 1);
    assert.ok(result.warnings.some((warning) => warning.includes("image placeholder order")));
  } finally {
    await cleanupBook(IMAGE_BOOK_ID);
  }
});

test("verify_translation keeps hard PDF block-count mismatches without Markdown structure warnings", async () => {
  await writeVerifyBook(
    PDF_BOOK_ID,
    [
      {
        id: "0001",
        title: "第一章 PDF",
        sourceTitle: "PDF Chapter",
        source: [
          "# PDF Chapter",
          "",
          "The original PDF text has two blocks.",
          "",
        ].join("\n"),
        translated: "译文只有两块中的一块。\n",
      },
    ],
    {
      sourceType: "pdf",
      book: {
        sourceType: "pdf",
        pdfLayout: true,
        pdfPageCount: 1,
        translatedPdfFile: "translated.pdf",
      },
      translatedPdf: "%PDF-1.4\n% fixture\n",
      layout: {
        version: 1,
        pageCount: 1,
        pages: [{ pageNumber: 1, width: 612, height: 792, rotation: 0, blocks: [] }],
        chapters: {
          "0001": [
            { blockId: "p1-b0", part: 1, parts: 1 },
            { blockId: "p1-b1", part: 1, parts: 1 },
          ],
        },
      },
    },
  );
  try {
    const result = await verifyBookTranslation(PDF_BOOK_ID);
    assert.equal(result.sourceType, "pdf");
    assert.equal(result.ok, false);
    assert.deepEqual(result.blockMismatches, [{ chapter: 1, blocks: 1, expected: 2 }]);
    assert.ok(result.issues.some((issue) => issue.includes("PDF block mismatches")));
    assert.equal(
      result.warnings.some((warning) => warning.includes("content warning")),
      false,
      "PDF chapters must not get Markdown paragraph/heading warnings",
    );
    assert.equal(result.quality.structureMismatchChapterIndexes.length, 0);
  } finally {
    await cleanupBook(PDF_BOOK_ID);
  }
});

test("updateBookGlossary validates, dedupes and atomically stores entries", async () => {
  const dir = await writeVerifyBook(GLOSSARY_BOOK_ID, [
    {
      id: "0001",
      title: "第一章 术语",
      source: "# Terms\n\nEpistemic value.\n",
      translated: "# 术语\n\n认识论价值。\n",
    },
  ]);
  try {
    const initial = await getBookGlossary(GLOSSARY_BOOK_ID);
    assert.equal(initial.exists, false);
    assert.equal(initial.count, 0);

    const added = await updateBookGlossary({
      bookId: GLOSSARY_BOOK_ID,
      entries: [
        { source: "Epistemic", target: "认识论", note: "核心术语", category: "术语" },
        { source: "Social Contract", target: "社会契约" },
      ],
    });
    assert.equal(added.count, 2);
    assert.equal(added.added, 2);
    assert.equal(added.updated, 0);
    assert.ok(added.updatedAt);

    const updated = await updateBookGlossary({
      bookId: GLOSSARY_BOOK_ID,
      entries: [{ source: " epistemic ", target: "认识论的", note: "更新" }],
    });
    assert.equal(updated.count, 2);
    assert.equal(updated.updated, 1);
    assert.equal(updated.unchanged, 0);

    const stored = JSON.parse(await fs.readFile(path.join(dir, "glossary.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.deepEqual(stored.entries, [
      { source: "epistemic", target: "认识论的", note: "更新" },
      { source: "Social Contract", target: "社会契约" },
    ]);

    const removed = await updateBookGlossary({
      bookId: GLOSSARY_BOOK_ID,
      remove: ["social contract"],
    });
    assert.equal(removed.count, 1);
    assert.equal(removed.removed, 1);

    const replaced = await updateBookGlossary({
      bookId: GLOSSARY_BOOK_ID,
      replace: true,
      entries: [{ source: "New Term", target: "新术语" }],
    });
    assert.equal(replaced.count, 1);
    assert.equal(replaced.replaced, true);
    assert.equal(replaced.added, 1);
    assert.equal(replaced.removed, 1);

    await assert.rejects(
      () => updateBookGlossary({ bookId: GLOSSARY_BOOK_ID, entries: "bad" }),
      /'entries' must be an array/,
    );
    await assert.rejects(
      () => updateBookGlossary({ bookId: GLOSSARY_BOOK_ID, entries: [{ source: "", target: "x" }] }),
      /entries\[0\]\.source is required/,
    );
    await assert.rejects(
      () => updateBookGlossary({ bookId: GLOSSARY_BOOK_ID, entries: [{ source: "x" }] }),
      /entries\[0\]\.target is required/,
    );
    await assert.rejects(
      () => updateBookGlossary({ bookId: GLOSSARY_BOOK_ID, remove: [""] }),
      /'remove' entries must be non-empty/,
    );
    await assert.rejects(() => getBookGlossary("deadbeef0000"), /Book not found/);
    await assert.rejects(() => getBookGlossary("../bad"), /Invalid book id/);
  } finally {
    await cleanupBook(GLOSSARY_BOOK_ID);
  }
});

test("glossary HTTP route helper handles GET/PUT, 400 validation and 404 missing books", async () => {
  await writeVerifyBook(ROUTE_BOOK_ID, [
    {
      id: "0001",
      title: "第一章 术语",
      source: "# Terms\n\nEpistemic value.\n",
      translated: "# 术语\n\n认识论价值。\n",
    },
  ]);
  const callGet = (id) => getGlossaryRoute({ params: { id } });
  const callPut = (id, body) =>
    putGlossaryRoute({
      params: { id },
      request: new Request(`http://localhost/api/books/${id}/glossary`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    });
  try {
    const invalidGet = await callGet("../etc");
    assert.equal(invalidGet.status, 400);
    assert.deepEqual(await invalidGet.json(), { ok: false, error: "Invalid book id" });

    const missingGet = await callGet("deadbeef0000");
    assert.equal(missingGet.status, 404);
    assert.deepEqual(await missingGet.json(), { ok: false, error: "Book not found" });

    const emptyGet = await callGet(ROUTE_BOOK_ID);
    assert.equal(emptyGet.status, 200);
    const emptyJson = await emptyGet.json();
    assert.equal(emptyJson.ok, true);
    assert.equal(emptyJson.glossary.count, 0);
    assert.deepEqual(emptyJson.glossary.entries, []);

    const invalidIdPut = await callPut("not-an-id", { entries: [] });
    assert.equal(invalidIdPut.status, 400);
    assert.equal((await invalidIdPut.json()).error, "Invalid book id");

    const badJson = await callPut(ROUTE_BOOK_ID, "not json");
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, "Invalid JSON body");

    const arrayBody = await callPut(ROUTE_BOOK_ID, []);
    assert.equal(arrayBody.status, 400);
    assert.equal((await arrayBody.json()).error, "Request body must be a JSON object");

    for (const [body, pattern] of [
      [{ entries: "nope" }, /'entries' must be an array/],
      [{ remove: "nope" }, /'remove' must be an array/],
      [{ replace: "yes" }, /'replace' must be a boolean/],
      [{ entries: [{ source: "term" }] }, /entries\[0\]\.target is required/],
      [{ remove: [""] }, /'remove' entries must be non-empty/],
    ]) {
      const response = await callPut(ROUTE_BOOK_ID, body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.match((await response.json()).error, pattern);
    }

    const missingPut = await callPut("deadbeef0000", { entries: [{ source: "a", target: "甲" }] });
    assert.equal(missingPut.status, 404);
    assert.equal((await missingPut.json()).error, "Book not found");

    const saved = await callPut(ROUTE_BOOK_ID, {
      replace: true,
      entries: [
        { source: "Epistemic", target: "认识论", note: "核心术语", category: "术语" },
        { source: "Social Contract", target: "社会契约" },
      ],
    });
    assert.equal(saved.status, 200);
    const savedJson = await saved.json();
    assert.equal(savedJson.ok, true);
    assert.equal(savedJson.glossary.count, 2);
    assert.equal(savedJson.glossary.exists, true);
    assert.deepEqual(savedJson.result, {
      added: 2,
      updated: 0,
      removed: 0,
      unchanged: 0,
      replaced: true,
    });

    const fetched = await callGet(ROUTE_BOOK_ID);
    assert.equal(fetched.status, 200);
    const fetchedJson = await fetched.json();
    assert.equal(fetchedJson.glossary.count, 2);
    assert.deepEqual(fetchedJson.glossary.entries, savedJson.glossary.entries);
  } finally {
    await cleanupBook(ROUTE_BOOK_ID);
  }
});
