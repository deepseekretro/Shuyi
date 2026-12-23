import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  computeUploadMetrics,
  computeUploadPercent,
  createUploadMeter,
  filterTocChapters,
  formatBytes,
  formatEta,
  formatUploadSpeed,
  matchesTocQuery,
  normalizeTocQuery,
  summarizeImageProgress,
  summarizeTextProgress,
} from "@/lib/ux-helpers";
import { TRANSLATIONS_DIR, getBook } from "@/lib/translations";

/* ----------------------------- upload metrics ---------------------------- */

test("formatBytes keeps its existing output format", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(-10), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
});

test("computeUploadPercent clamps to 0..99 until fully uploaded", () => {
  assert.equal(computeUploadPercent(0, 100), 0);
  assert.equal(computeUploadPercent(50, 100), 50);
  assert.equal(computeUploadPercent(99.9, 100), 99);
  assert.equal(computeUploadPercent(100, 100), 100);
  assert.equal(computeUploadPercent(120, 100), 100);
  assert.equal(computeUploadPercent(50, 0), 0);
  assert.equal(computeUploadPercent(Number.NaN, 100), 0);
});

test("computeUploadMetrics computes smoothed speed and ETA over samples", () => {
  const samples = [
    { at: 1000, loaded: 0, total: 2000 },
    { at: 2000, loaded: 500, total: 2000 },
    { at: 3000, loaded: 1000, total: 2000 },
  ];
  const metrics = computeUploadMetrics(samples, 3000);
  assert.ok(metrics);
  assert.equal(metrics.loaded, 1000);
  assert.equal(metrics.total, 2000);
  assert.equal(metrics.percent, 50);
  // 1000 bytes over 2 seconds = 500 B/s, 1000 remaining => 2s ETA.
  assert.equal(metrics.bytesPerSecond, 500);
  assert.equal(metrics.etaSeconds, 2);
});

test("computeUploadMetrics needs a positive time span and byte delta", () => {
  assert.equal(computeUploadMetrics([]), null);
  const stalled = computeUploadMetrics([
    { at: 1000, loaded: 500, total: 1000 },
    { at: 2000, loaded: 500, total: 1000 },
  ]);
  assert.ok(stalled);
  assert.equal(stalled.bytesPerSecond, null);
  assert.equal(stalled.etaSeconds, null);
  assert.equal(stalled.percent, 50);

  const complete = computeUploadMetrics([
    { at: 1000, loaded: 0, total: 1000 },
    { at: 2000, loaded: 1000, total: 1000 },
  ]);
  assert.ok(complete);
  assert.equal(complete.percent, 100);
  assert.equal(complete.etaSeconds, 0);
});

test("createUploadMeter is event-driven and deterministic with injected clock", () => {
  let now = 0;
  const meter = createUploadMeter({ windowMs: 2000, now: () => now });

  now = 1000;
  const first = meter.update(0, 4000);
  assert.equal(first.percent, 0);
  assert.equal(first.bytesPerSecond, null);

  now = 2000;
  const second = meter.update(1000, 4000);
  assert.equal(second.percent, 25);
  assert.equal(second.bytesPerSecond, 1000);
  assert.equal(second.etaSeconds, 3);

  // Events sharing the same millisecond are merged, not treated as 0ms delta.
  now = 2000;
  const merged = meter.update(1200, 4000);
  assert.equal(merged.loaded, 1200);
  assert.equal(merged.bytesPerSecond, 1200);

  // Old samples leave the sliding window; speed reflects recent transfer.
  now = 5000;
  const later = meter.update(4000, 4000);
  assert.equal(later.percent, 100);
  assert.equal(later.etaSeconds, 0);
  assert.ok(later.bytesPerSecond > 0);

  meter.reset();
  assert.equal(meter.snapshot().percent, 0);
  assert.equal(meter.snapshot().bytesPerSecond, null);
});

test("formatUploadSpeed and formatEta produce readable strings", () => {
  assert.equal(formatUploadSpeed(null), "");
  assert.equal(formatUploadSpeed(0), "");
  assert.equal(formatUploadSpeed(-5), "");
  assert.equal(formatUploadSpeed(1024), "1.0 KB/s");
  assert.equal(formatUploadSpeed(2.5 * 1024 * 1024), "2.5 MB/s");

  assert.equal(formatEta(null), "");
  assert.equal(formatEta(-1), "");
  assert.equal(formatEta(0), "不到 1 秒");
  assert.equal(formatEta(0.4), "不到 1 秒");
  assert.equal(formatEta(1.2), "约 1 秒");
  assert.equal(formatEta(59), "约 59 秒");
  assert.equal(formatEta(60), "约 1 分钟");
  assert.equal(formatEta(75), "约 1 分 15 秒");
  assert.equal(formatEta(3660), "约 1 小时 1 分");
});

/* ------------------------------ TOC filtering ---------------------------- */

const chapters = [
  { id: "c1", index: 1, title: "第一章 起点", sourceTitle: "Chapter One: Beginning" },
  { id: "c2", index: 2, title: "第二章 山间的风", sourceTitle: "The Wind in the Hills" },
  { id: "c3", index: 3, title: "第三章 The Silent Forest", sourceTitle: "Silent Forest" },
  { id: "c4", index: 12, title: "第十二章 尾声", sourceTitle: "Epilogue" },
];

test("normalizeTocQuery trims, folds width/case, and compacts whitespace", () => {
  assert.equal(normalizeTocQuery(null), "");
  assert.equal(normalizeTocQuery("  Chapter   ONE  "), "chapter one");
  assert.equal(normalizeTocQuery("ＳＩＬＥＮＴ"), "silent");
});

test("matchesTocQuery supports Chinese, English, index, and multi-token search", () => {
  assert.equal(matchesTocQuery(chapters[1], "山间"), true);
  assert.equal(matchesTocQuery(chapters[1], "wind"), true);
  assert.equal(matchesTocQuery(chapters[1], "WIND hills"), true);
  assert.equal(matchesTocQuery(chapters[2], "silent forest"), true);
  assert.equal(matchesTocQuery(chapters[3], "12"), true);
  assert.equal(matchesTocQuery(chapters[3], "尾声"), true);
  assert.equal(matchesTocQuery(chapters[0], "silent"), false);
});

test("filterTocChapters returns all chapters for empty query and filters otherwise", () => {
  const all = filterTocChapters(chapters, "   ");
  assert.deepEqual(all.map((c) => c.id), ["c1", "c2", "c3", "c4"]);
  assert.notEqual(all, chapters);
  assert.deepEqual(
    filterTocChapters(chapters, "FOREST").map((c) => c.id),
    ["c3"],
  );
  assert.deepEqual(
    filterTocChapters(chapters, "章").map((c) => c.id),
    ["c1", "c2", "c3", "c4"],
  );
  assert.deepEqual(filterTocChapters(chapters, "不存在"), []);
});

/* --------------------------- progress summaries -------------------------- */

test("summarizeTextProgress handles EPUB chapter counts and PDF page unit", () => {
  const epub = summarizeTextProgress({
    translatedDocuments: 29,
    totalDocuments: 29,
    sourceType: "epub",
    chapters: [],
  });
  assert.equal(epub.label, "正文 29/29 章");
  assert.equal(epub.percent, 100);

  const partial = summarizeTextProgress({
    translatedDocuments: 3,
    totalDocuments: 12,
    sourceType: "epub",
  });
  assert.equal(partial.label, "正文 3/12 章");
  assert.equal(partial.percent, 25);

  const pdf = summarizeTextProgress({
    translatedDocuments: 4,
    totalDocuments: 10,
    sourceType: "pdf",
  });
  assert.equal(pdf.label, "正文 4/10 页");
  assert.equal(pdf.percent, 40);
});

test("summarizeTextProgress falls back to chapter statuses / done state", () => {
  const fromChapters = summarizeTextProgress({
    translatedDocuments: 0,
    totalDocuments: 3,
    chapters: [{ status: "done" }, { status: "done" }, { status: "pending" }],
  });
  assert.equal(fromChapters.translated, 2);
  assert.equal(fromChapters.label, "正文 2/3 章");

  const doneBook = summarizeTextProgress({
    status: "done",
    translatedDocuments: 0,
    totalDocuments: 5,
    chapters: [],
  });
  assert.equal(doneBook.translated, 5);
  assert.equal(doneBook.percent, 100);

  const empty = summarizeTextProgress({
    translatedDocuments: 0,
    totalDocuments: 0,
    chapters: [],
  });
  assert.equal(empty.label, "正文 0 章");
  assert.equal(empty.percent, 0);
});

test("summarizeImageProgress separates image progress and hides zero-image books", () => {
  const images = summarizeImageProgress({
    imageCount: 112,
    imagesTranslated: 81,
    imagesSkipped: 0,
  });
  assert.equal(images.label, "插图 81/112");
  assert.equal(images.percent, 72);
  assert.equal(images.pending, 31);

  const withSkipped = summarizeImageProgress({
    imageCount: 10,
    imagesTranslated: 4,
    imagesSkipped: 2,
  });
  assert.equal(withSkipped.done, 6);
  assert.equal(withSkipped.pending, 4);
  assert.equal(withSkipped.percent, 60);
  assert.equal(withSkipped.label, "插图 6/10");

  const zero = summarizeImageProgress({
    imageCount: 0,
    imagesTranslated: 0,
    imagesSkipped: 0,
  });
  assert.equal(zero.label, null);
  assert.equal(zero.percent, null);

  const missing = summarizeImageProgress({});
  assert.equal(missing.label, null);
  assert.equal(missing.percent, null);

  // Skipped counts never exceed the remaining images or the total.
  const clamped = summarizeImageProgress({
    imageCount: 3,
    imagesTranslated: 3,
    imagesSkipped: 2,
  });
  assert.equal(clamped.skipped, 0);
  assert.equal(clamped.percent, 100);
});

/* ------------------------- backend image counts -------------------------- */

test("getBook derives image counts from real files and ignores stale entries", async () => {
  const bookId = "abc123abc123";
  const dir = path.join(TRANSLATIONS_DIR, bookId);
  await fs.mkdir(path.join(dir, "images", "original"), { recursive: true });
  await fs.writeFile(path.join(dir, "images", "p1.png"), "png");
  await fs.writeFile(path.join(dir, "images", "p2.jpg"), "jpg");
  await fs.writeFile(path.join(dir, "images", "p3.webp"), "webp");
  await fs.writeFile(path.join(dir, "images", "notes.txt"), "not an image");
  await fs.writeFile(path.join(dir, "images", "original", "p1.png"), "orig");
  const record = {
    id: bookId,
    uploadId: bookId,
    sourceName: "sample.epub",
    title: "Sample",
    titleZh: "示例",
    targetLang: "zh",
    status: "translating",
    progress: 40,
    totalDocuments: 3,
    translatedDocuments: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    chapters: [],
    translatedImages: ["p1.png", "deleted.png"],
    skippedImages: ["p2.jpg", "deleted.png", "p1.png"],
  };
  await fs.writeFile(
    path.join(dir, "book.json"),
    JSON.stringify(record, null, 2),
    "utf8",
  );
  const book = await getBook(bookId);
  assert.ok(book);
  assert.equal(book.imageCount, 3);
  assert.equal(book.imagesTranslated, 1);
  assert.equal(book.imagesSkipped, 1);
  // The persisted record is not rewritten by the read-only derivation.
  const raw = JSON.parse(
    await fs.readFile(path.join(dir, "book.json"), "utf8"),
  );
  assert.equal(raw.imageCount, undefined);
});
