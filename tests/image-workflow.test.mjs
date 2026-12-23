import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import {
  TRANSLATIONS_DIR,
  auditBookImages,
  claimBookImages,
  deleteBook,
  getBookImage,
  getImageWorkflow,
  listBookImages,
  releaseBookImages,
  restoreBookImages,
  saveBookImage,
  saveBookImages,
} from "@/lib/translations";
import {
  IMAGE_WORKFLOW_FILE,
  IMAGE_WORKFLOW_VERSION,
  clampClaimCount,
  clampLeaseSeconds,
  isClaimExpired,
  isLeaseActive,
  parseImageVariant,
  parseThumbFlag,
  parseThumbWidth,
  renderCaptionImage,
  renderThumbnail,
  thumbnailCacheFileName,
  wrapCaptionText,
} from "@/lib/image-workflow";
import { isBackupExcludedTranslationPath } from "@/lib/backup";
import { GET as getImageRoute, looksLikeImage } from "../src/pages/api/books/[id]/images/[name].ts";

const NOW = "2026-01-02T03:04:05.000Z";

function makePng(width, height, color = "#3b82f6") {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(2, 2, Math.max(1, width - 4), Math.max(1, height - 4));
  return canvas.toBuffer("image/png");
}

async function writeFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

async function makeBookFixture(id, imageSpecs = {}) {
  const dir = path.join(TRANSLATIONS_DIR, id);
  const book = {
    id,
    uploadId: id,
    sourceName: "demo.epub",
    title: "Demo Book",
    titleZh: "示例书",
    author: "Jane Doe",
    authorZh: "简·多伊",
    sourceLang: "English",
    targetLang: "简体中文",
    status: "translating",
    progress: 0,
    totalDocuments: 1,
    translatedDocuments: 0,
    sourceType: "epub",
    createdAt: NOW,
    updatedAt: NOW,
    chapters: [],
    translatedImages: [],
    skippedImages: [],
  };
  await fs.mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "book.json"), JSON.stringify(book, null, 2));
  const images = {};
  for (const [name, spec] of Object.entries(imageSpecs)) {
    const png = makePng(spec.width ?? 40, spec.height ?? 30, spec.color);
    images[name] = png;
    await writeFile(path.join(dir, "images", name), png);
  }
  return { dir, book, images };
}

async function readBookJson(id) {
  return JSON.parse(await fs.readFile(path.join(TRANSLATIONS_DIR, id, "book.json"), "utf8"));
}

async function readWorkflowJson(id) {
  return JSON.parse(
    await fs.readFile(path.join(TRANSLATIONS_DIR, id, IMAGE_WORKFLOW_FILE), "utf8"),
  );
}

function makeRouteContext(id, name, query = "") {
  return {
    params: { id, name },
    url: new URL(`http://127.0.0.1:4334/api/books/${id}/images/${name}${query}`),
  };
}

test("workflow helper validation and caption wrapping", () => {
  assert.equal(clampClaimCount(undefined), 5);
  assert.equal(clampClaimCount(999), 50);
  assert.equal(clampClaimCount(0), 5);
  assert.equal(clampLeaseSeconds(undefined), 1800);
  assert.equal(clampLeaseSeconds(999999), 86400);
  assert.equal(clampLeaseSeconds(0), 1800);

  assert.deepEqual(parseThumbWidth(undefined), { ok: true, width: 360 });
  assert.deepEqual(parseThumbWidth("64"), { ok: true, width: 64 });
  assert.deepEqual(parseThumbWidth("960"), { ok: true, width: 960 });
  assert.equal(parseThumbWidth("63").ok, false);
  assert.equal(parseThumbWidth("961").ok, false);
  assert.equal(parseThumbWidth("12.5").ok, false);
  assert.equal(parseThumbWidth("abc").ok, false);

  assert.equal(parseImageVariant("original").variant, "original");
  assert.equal(parseImageVariant(undefined).variant, "translated");
  assert.equal(parseImageVariant("bogus").ok, false);
  assert.equal(parseThumbFlag("1").enabled, true);
  assert.equal(parseThumbFlag("0").enabled, false);
  assert.equal(parseThumbFlag("maybe").ok, false);

  const cacheName = thumbnailCacheFileName({
    name: "../evil name.png",
    variant: "original",
    width: 360,
    size: 123,
    mtimeMs: 456.7,
  });
  assert.match(cacheName, /^original-360-123-456-/);
  assert.equal(cacheName.includes(".."), false);
  assert.equal(cacheName.includes(" "), false);

  const measure = (text) => Array.from(text).length * 10;
  const lines = wrapCaptionText("这是一段比较长的中文图注\n第二行 English words", 50, measure);
  assert.ok(lines.length >= 3);
  assert.ok(lines.every((line) => measure(line) <= 50));

  const active = {
    claimedBy: "w1",
    leaseExpiry: new Date(2000).toISOString(),
  };
  const expired = {
    claimedBy: "w1",
    leaseExpiry: new Date(1000).toISOString(),
  };
  assert.equal(isLeaseActive(active, 1500), true);
  assert.equal(isClaimExpired(active, 1500), false);
  assert.equal(isLeaseActive(expired, 1500), false);
  assert.equal(isClaimExpired(expired, 1500), true);

  assert.equal(isBackupExcludedTranslationPath("abcdef123456/image-workflow.json"), true);
  assert.equal(isBackupExcludedTranslationPath("abcdef123456/images/.thumb-cache/a.webp"), true);
  assert.equal(isBackupExcludedTranslationPath("abcdef123456/images/img-0001.png"), false);
});

test("claim_book_images leases without completing, reclaims expired leases, release and cleanup", async () => {
  const id = "a1b2c3d4e5f6";
  await makeBookFixture(id, {
    "img-0001.png": { color: "#ef4444" },
    "img-0002.png": { color: "#22c55e" },
    "img-0003.png": { color: "#eab308" },
    "img-0004.png": { color: "#8b5cf6" },
    "img-0005.png": { color: "#06b6d4" },
    "img-0006.png": { color: "#f97316" },
    "img-0007.png": { color: "#64748b" },
  });

  const first = await claimBookImages({ bookId: id, worker: "agent-a" });
  assert.equal(first.count, 5);
  assert.equal(first.claimedNames.length, 5);
  assert.equal(first.pendingImagesRemaining, 2);
  assert.ok(first.claimed.every((item) => typeof item.prompt === "string" && item.prompt.length > 0));

  // Claiming must never mark images done or change book.json / pendingImages.
  const bookAfterClaim = await readBookJson(id);
  assert.deepEqual(bookAfterClaim.translatedImages, []);
  assert.deepEqual(bookAfterClaim.skippedImages, []);
  const listing = await listBookImages(id);
  assert.equal(listing.pendingImages.length, 7);
  assert.equal(listing.images.filter((image) => image.claimedBy === "agent-a").length, 5);
  assert.equal(listing.workflow.counts.claimed, 5);

  // Active leases are not claimed twice; next claim returns the remaining two.
  const second = await claimBookImages({ bookId: id, worker: "agent-b", count: 5 });
  assert.deepEqual(second.claimedNames, ["img-0006.png", "img-0007.png"]);
  assert.equal(second.pendingImagesRemaining, 0);

  // Release one image and verify it becomes claimable again.
  const released = await releaseBookImages({ bookId: id, names: ["img-0001.png"], worker: "agent-a" });
  assert.equal(released.releasedCount, 1);
  assert.deepEqual(released.releasedNames, ["img-0001.png"]);
  assert.equal((await readBookJson(id)).translatedImages.length, 0);

  // Simulate lease expiry deterministically by expiring two persisted claims.
  const workflowPath = path.join(TRANSLATIONS_DIR, id, IMAGE_WORKFLOW_FILE);
  const persisted = await readWorkflowJson(id);
  assert.equal(persisted.version, IMAGE_WORKFLOW_VERSION);
  assert.equal(persisted.bookId, id);
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  persisted.images["img-0002.png"].claimedBy = "agent-a";
  persisted.images["img-0002.png"].leaseExpiry = expiredAt;
  await writeFile(workflowPath, JSON.stringify(persisted, null, 2));

  const workflowSummary = await getImageWorkflow(id);
  assert.equal(workflowSummary.expiredClaims.length, 1);
  assert.equal(workflowSummary.expiredClaims[0].name, "img-0002.png");

  const resumed = await claimBookImages({
    bookId: id,
    worker: "agent-c",
    count: 2,
    leaseSeconds: 60,
    includePrompt: true,
  });
  assert.deepEqual(resumed.claimedNames.sort(), ["img-0001.png", "img-0002.png"]);
  assert.equal(resumed.leaseSeconds, 60);
  assert.ok(resumed.imagePrompt.includes("claim_book_images"));
  assert.ok(resumed.instructions.includes("save_book_images"));
  assert.equal(resumed.activeClaims.find((claim) => claim.name === "img-0002.png")?.worker, "agent-c");

  // Release-all only affects the given worker filter.
  const releaseAll = await releaseBookImages({ bookId: id, all: true, worker: "agent-c" });
  assert.equal(releaseAll.releasedCount, 2);
  assert.equal(releaseAll.activeClaims.length, 5);

  // Deleting the book cleans up workflow state with the book dir.
  await deleteBook(id);
  await assert.rejects(fs.access(workflowPath));
});

test("save_book_images batch save handles rebuild, skip, caption, partial failure and retry", async () => {
  const id = "b1c2d3e4f5a6";
  const { dir, images } = await makeBookFixture(id, {
    "img-0001.png": { width: 48, height: 32, color: "#ef4444" },
    "img-0002.png": { width: 40, height: 30, color: "#22c55e" },
    "img-0003.png": { width: 160, height: 90, color: "#eab308" },
    "img-0004.png": { width: 40, height: 30, color: "#8b5cf6" },
  });
  await claimBookImages({ bookId: id, worker: "batch-agent", count: 4 });

  const rebuiltBytes = makePng(52, 36, "#0ea5e9");
  const batch = await saveBookImages({
    bookId: id,
    worker: "batch-agent",
    items: [
      { name: "img-0001.png", image_base64: rebuiltBytes.toString("base64") },
      { name: "img-0002.png", mark_skipped: true },
      {
        name: "img-0003.png",
        mode: "caption",
        caption_zh: "图 3-1 系统架构示意图：展示输入、处理与输出三个部分。",
      },
      { name: "img-0004.png" },
    ],
  });

  assert.equal(batch.savedCount, 3);
  assert.equal(batch.failedCount, 1);
  assert.equal(batch.partial, true);
  assert.equal(batch.results.length, 4);
  assert.equal(batch.results[0].ok, true);
  assert.equal(batch.results[1].ok, true);
  assert.equal(batch.results[2].ok, true);
  assert.equal(batch.results[3].ok, false);
  assert.match(batch.results[3].error, /image_base64|svg/);

  const book = await readBookJson(id);
  assert.deepEqual([...book.translatedImages].sort(), ["img-0001.png", "img-0003.png"]);
  assert.deepEqual(book.skippedImages, ["img-0002.png"]);
  assert.deepEqual(batch.pendingImages, ["img-0004.png"]);
  assert.equal(batch.summary.rebuilt, 2);
  assert.equal(batch.summary.skipped, 1);
  assert.equal(batch.summary.failed, 1);

  // Rebuilt image replaced, original backed up byte-for-byte.
  assert.deepEqual(await fs.readFile(path.join(dir, "images", "img-0001.png")), rebuiltBytes);
  assert.deepEqual(
    await fs.readFile(path.join(dir, "images", "original", "img-0001.png")),
    images["img-0001.png"],
  );

  // Caption mode keeps source width, adds a caption bar below, and is a valid image.
  const captionBytes = await fs.readFile(path.join(dir, "images", "img-0003.png"));
  assert.deepEqual(
    await fs.readFile(path.join(dir, "images", "original", "img-0003.png")),
    images["img-0003.png"],
  );
  const { loadImage } = await import("@napi-rs/canvas");
  const captionImage = await loadImage(captionBytes);
  assert.equal(captionImage.width, 160);
  assert.ok(captionImage.height > 90);

  // Failed item stayed pending with failure details; retry from claim state updates attempts.
  const saved = await listBookImages(id);
  const failedImage = saved.images.find((image) => image.name === "img-0004.png");
  assert.equal(failedImage.status, "failed");
  assert.equal(failedImage.attempts, 1);
  assert.equal(failedImage.claimedBy, null);
  assert.ok(failedImage.lastError);
  assert.equal(saved.workflow.counts.failed, 1);
  assert.ok(saved.imagePrompt.includes("caption"));

  const retry = await saveBookImage({
    bookId: id,
    name: "img-0004.png",
    caption: "重试后的中文图注",
  });
  assert.equal(retry.mode, "caption");
  assert.equal(retry.image.status, "rebuilt");
  assert.equal(retry.image.mode, "caption");
  assert.equal(retry.image.attempts, 2);
  assert.equal(retry.image.lastError, null);
  assert.deepEqual(retry.pendingImages, []);
  assert.ok((await readBookJson(id)).translatedImages.includes("img-0004.png"));

  // Workflow history records claim/save/skip/fail attempts.
  const state = await readWorkflowJson(id);
  assert.ok(state.images["img-0004.png"].history.some((entry) => entry.action === "fail"));
  assert.equal(state.images["img-0003.png"].mode, "caption");
  assert.equal(state.images["img-0001.png"].width, 52);
  assert.equal(state.images["img-0001.png"].height, 36);
  assert.equal(state.images["img-0001.png"].originalBackup, true);
});

test("restore_book_images rolls back from images/original and reports missing backups", async () => {
  const id = "c2d3e4f5a6b7";
  const { dir, images } = await makeBookFixture(id, {
    "img-0001.png": { color: "#ef4444" },
    "img-0002.png": { color: "#22c55e" },
  });

  await saveBookImage({
    bookId: id,
    name: "img-0001.png",
    imageBase64: makePng(30, 20, "#000000").toString("base64"),
    worker: "w1",
  });
  await saveBookImage({
    bookId: id,
    name: "img-0002.png",
    mode: "caption",
    captionZh: "待回滚的图注",
    worker: "w1",
  });
  await claimBookImages({ bookId: id, worker: "w2" });

  const one = await restoreBookImages({ bookId: id, names: ["img-0001.png"], worker: "w2" });
  assert.equal(one.ok, true);
  assert.equal(one.restoredCount, 1);
  assert.deepEqual(one.restoredNames, ["img-0001.png"]);
  assert.deepEqual(await fs.readFile(path.join(dir, "images", "img-0001.png")), images["img-0001.png"]);
  let book = await readBookJson(id);
  assert.equal(book.translatedImages.includes("img-0001.png"), false);
  assert.deepEqual(one.pendingImages, ["img-0001.png"]);
  let state = await readWorkflowJson(id);
  assert.equal(state.images["img-0001.png"].status, "pending");
  assert.equal(state.images["img-0001.png"].claimedBy, null);
  assert.ok(state.images["img-0001.png"].history.some((entry) => entry.action === "restore"));

  const all = await restoreBookImages({ bookId: id, all: true, asSkipped: true });
  assert.equal(all.ok, true);
  assert.equal(all.restoredCount, 2);
  book = await readBookJson(id);
  assert.deepEqual(book.translatedImages, []);
  assert.deepEqual([...book.skippedImages].sort(), ["img-0001.png", "img-0002.png"]);
  state = await readWorkflowJson(id);
  assert.equal(state.images["img-0002.png"].status, "skipped");

  // Missing original backup fails clearly and leaves book.json untouched.
  await writeFile(
    path.join(dir, "images", "img-0003.png"),
    makePng(16, 16, "#f97316"),
  );
  book = await readBookJson(id);
  book.translatedImages.push("img-0003.png");
  await writeFile(path.join(dir, "book.json"), JSON.stringify(book, null, 2));
  const missing = await restoreBookImages({ bookId: id, names: ["img-0003.png"] });
  assert.equal(missing.ok, false);
  assert.equal(missing.restoredCount, 0);
  assert.equal(missing.failed.length, 1);
  assert.match(missing.failed[0].error, /Original backup not found/);
  assert.match(missing.error, /images\/original\/img-0003\.png/);
  assert.ok((await readBookJson(id)).translatedImages.includes("img-0003.png"));
});

test("audit_book_images detects broken files, missing backups, overlap and stale claims", async () => {
  const id = "d3e4f5a6b7c8";
  const { dir } = await makeBookFixture(id, {
    "img-a.png": { color: "#10b981" },
    "img-c.png": { color: "#f59e0b" },
    "img-d.png": { color: "#6366f1" },
    "img-f.png": { color: "#ec4899" },
  });
  await saveBookImage({
    bookId: id,
    name: "img-a.png",
    imageBase64: makePng(20, 20, "#111827").toString("base64"),
  });
  await claimBookImages({ bookId: id, worker: "active-worker", count: 1 });
  // Claim the first pending image (img-c/img-d/img-f sorted); keep it active.
  const beforeAudit = await getImageWorkflow(id);
  assert.equal(beforeAudit.activeClaims.length, 1);
  const activeName = beforeAudit.activeClaims[0].name;

  await claimBookImages({ bookId: id, worker: "stale-worker", count: 5 });
  const staleName = beforeAudit.activeClaims[0].name === "img-f.png" ? "img-d.png" : "img-f.png";
  const workflowPath = path.join(TRANSLATIONS_DIR, id, IMAGE_WORKFLOW_FILE);
  const state = await readWorkflowJson(id);
  state.images[staleName].leaseExpiry = new Date(Date.now() - 5000).toISOString();
  // Also leave a hanging claim on an already-rebuilt image.
  state.images["img-a.png"].claimedBy = "old-worker";
  state.images["img-a.png"].leaseExpiry = new Date(Date.now() + 60_000).toISOString();
  await writeFile(workflowPath, JSON.stringify(state, null, 2));

  // Corrupt and zero-byte images plus translated book flags with broken backups.
  await fs.writeFile(path.join(dir, "images", "img-c.png"), Buffer.alloc(0));
  await fs.writeFile(path.join(dir, "images", "img-d.png"), Buffer.from("not a png"));
  await writeFile(path.join(dir, "images", "original", "img-d.png"), makePng(10, 10, "#000000"));
  const book = await readBookJson(id);
  book.translatedImages = ["img-a.png", "img-b.png", "img-d.png"];
  book.skippedImages = ["img-a.png"];
  await writeFile(path.join(dir, "book.json"), JSON.stringify(book, null, 2));

  const audit = await auditBookImages(id);
  assert.equal(audit.ok, false);
  assert.equal(audit.summary.total, 4);
  assert.ok(audit.audit.translatedFilesMissing.includes("img-b.png"));
  assert.ok(audit.audit.zeroByteImages.includes("img-c.png"));
  assert.ok(audit.audit.unreadableImages.includes("img-d.png"));
  assert.ok(audit.audit.backupMissingForRebuilt.includes("img-b.png"));
  assert.ok(audit.audit.backupsPresentForRebuilt.includes("img-a.png"));
  assert.ok(audit.audit.backupsPresentForRebuilt.includes("img-d.png"));
  assert.deepEqual(audit.audit.translatedSkippedOverlap, ["img-a.png"]);
  assert.ok(audit.audit.staleClaims.some((claim) => claim.name === staleName));
  assert.ok(
    audit.audit.staleClaims.some(
      (claim) => claim.name === "img-a.png" && claim.reason.includes("not pending"),
    ),
  );
  assert.ok(audit.audit.issues.some((issue) => issue.includes("img-b.png")));
  assert.ok(audit.audit.issues.some((issue) => issue.includes("overlap") || issue.includes("both")));
  assert.equal(typeof audit.recentErrors, "object");
  assert.ok(Array.isArray(audit.pendingImages));
  assert.ok(activeName);

  // Audit persists reconciled file metadata + backup availability into workflow.
  const persisted = await readWorkflowJson(id);
  assert.equal(persisted.images["img-a.png"].originalBackup, true);
  assert.equal(persisted.images["img-c.png"].size, 0);
  assert.equal(persisted.images["img-d.png"].width, null);
});

test("image route serves originals and bounded cached thumbnails with validation", async () => {
  const id = "e4f5a6b7c8d9";
  const { dir, images } = await makeBookFixture(id, {
    "img-0001.png": { width: 200, height: 100, color: "#2563eb" },
  });
  await saveBookImage({
    bookId: id,
    name: "img-0001.png",
    imageBase64: makePng(120, 60, "#dc2626").toString("base64"),
  });
  await writeFile(path.join(dir, "images", "corrupt.png"), Buffer.from("broken"));
  await writeFile(path.join(dir, "images", "missing-original.png"), makePng(20, 20));

  // Validation errors.
  assert.equal((await getImageRoute(makeRouteContext("bad", "img-0001.png"))).status, 400);
  assert.equal((await getImageRoute(makeRouteContext(id, "evil..png"))).status, 400);
  assert.equal((await getImageRoute(makeRouteContext(id, "file.txt"))).status, 400);
  assert.equal((await getImageRoute(makeRouteContext(id, "img-0001.png", "?variant=nope"))).status, 400);
  assert.equal((await getImageRoute(makeRouteContext(id, "img-0001.png", "?thumb=maybe"))).status, 400);
  assert.equal((await getImageRoute(makeRouteContext(id, "img-0001.png", "?thumb=1&w=63"))).status, 400);
  assert.equal((await getImageRoute(makeRouteContext(id, "img-0001.png", "?thumb=1&w=961"))).status, 400);
  assert.equal((await getImageRoute(makeRouteContext(id, "img-0001.png", "?thumb=1&w=abc"))).status, 400);
  assert.equal((await getImageRoute(makeRouteContext("a1b2c3d4e5ff", "img-0001.png"))).status, 404);
  assert.equal((await getImageRoute(makeRouteContext(id, "nope.png"))).status, 404);
  assert.equal(
    (await getImageRoute(makeRouteContext(id, "missing-original.png", "?variant=original"))).status,
    404,
  );
  assert.equal((await getImageRoute(makeRouteContext(id, "corrupt.png"))).status, 400);
  assert.equal(
    (await getImageRoute(makeRouteContext(id, "corrupt.png", "?thumb=1&w=120"))).status,
    400,
  );

  // Current translated image.
  const current = await getImageRoute(makeRouteContext(id, "img-0001.png"));
  assert.equal(current.status, 200);
  assert.equal(current.headers.get("content-type"), "image/png");
  const currentBytes = Buffer.from(await current.arrayBuffer());
  assert.equal(looksLikeImage("img-0001.png", currentBytes), true);
  const currentImage = await (await import("@napi-rs/canvas")).loadImage(currentBytes);
  assert.equal(currentImage.width, 120);

  // Original backup variant.
  const original = await getImageRoute(makeRouteContext(id, "img-0001.png", "?variant=original"));
  assert.equal(original.status, 200);
  assert.equal(original.headers.get("x-image-variant"), "original");
  const originalBytes = Buffer.from(await original.arrayBuffer());
  assert.deepEqual(originalBytes, images["img-0001.png"]);

  // Thumbnail (default width 360, never upscales) + cache file under .thumb-cache.
  const thumb = await getImageRoute(makeRouteContext(id, "img-0001.png", "?thumb=1"));
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get("content-type"), "image/webp");
  assert.equal(thumb.headers.get("x-image-thumbnail"), "1");
  const thumbBytes = Buffer.from(await thumb.arrayBuffer());
  const thumbImage = await (await import("@napi-rs/canvas")).loadImage(thumbBytes);
  assert.equal(thumbImage.width, 120);
  assert.equal(thumbImage.height, 60);
  const cacheFiles = await fs.readdir(path.join(dir, "images", ".thumb-cache"));
  assert.equal(cacheFiles.length, 1);
  assert.match(cacheFiles[0], /^translated-360-/);

  // Variant=original combines with thumbnail and uses the original source.
  const originalThumb = await getImageRoute(
    makeRouteContext(id, "img-0001.png", "?variant=original&thumb=1&w=120"),
  );
  assert.equal(originalThumb.status, 200);
  const originalThumbImage = await (await import("@napi-rs/canvas")).loadImage(
    Buffer.from(await originalThumb.arrayBuffer()),
  );
  assert.equal(originalThumbImage.width, 120);
  assert.equal(originalThumbImage.height, 60);

  // getBookImage also supports original preview.
  const originalApi = await getBookImage(id, "img-0001.png", { original: true });
  assert.equal(originalApi.variant, "original");
  assert.equal(originalApi.original, true);
  assert.match(originalApi.url, /\?variant=original$/);
  assert.deepEqual(originalApi.data, images["img-0001.png"]);
});

test("renderThumbnail and renderCaptionImage output valid formats and guard bad input", async () => {
  const source = makePng(300, 150, "#0d9488");
  const thumb = await renderThumbnail(source, 100);
  assert.equal(thumb.mime, "image/webp");
  assert.equal(thumb.width, 100);
  assert.equal(thumb.height, 50);
  const thumbImage = await (await import("@napi-rs/canvas")).loadImage(thumb.data);
  assert.equal(thumbImage.width, 100);
  await assert.rejects(renderThumbnail(source, 32), /between 64 and 960/);
  await assert.rejects(renderThumbnail(Buffer.from("bad"), 100), /Invalid image/);

  const pngCaption = await renderCaptionImage({
    source: makePng(320, 180, "#1d4ed8"),
    caption: "图 1：这是一段很长的中文图注，用来验证自动换行、留白与字号是否适合阅读，并包含 English words 与数字 12345。",
    ext: ".png",
  });
  assert.equal(pngCaption.mime, "image/png");
  assert.equal(pngCaption.width, 320);
  assert.ok(pngCaption.height > 180);
  assert.ok(pngCaption.lines.length >= 2);
  assert.ok(pngCaption.fontSize >= 18);
  assert.equal(looksLikeImage("x.png", pngCaption.data), true);
  const decodedPng = await (await import("@napi-rs/canvas")).loadImage(pngCaption.data);
  assert.equal(decodedPng.width, pngCaption.width);
  assert.equal(decodedPng.height, pngCaption.height);

  const jpgCaption = await renderCaptionImage({
    source: makePng(240, 120, "#be123c"),
    caption: "JPEG 图注",
    ext: ".jpeg",
  });
  assert.equal(jpgCaption.mime, "image/jpeg");
  assert.equal(looksLikeImage("x.jpg", jpgCaption.data), true);

  const webpCaption = await renderCaptionImage({
    source: makePng(240, 120, "#7c3aed"),
    caption: "WebP 图注",
    ext: ".webp",
  });
  assert.equal(webpCaption.mime, "image/webp");
  assert.equal(looksLikeImage("x.webp", webpCaption.data), true);

  await assert.rejects(
    renderCaptionImage({ source, caption: "   ", ext: ".png" }),
    /Caption text is required/,
  );
  await assert.rejects(
    renderCaptionImage({ source, caption: "图注", ext: ".gif" }),
    /supports PNG, JPEG and WebP/,
  );
  await assert.rejects(
    renderCaptionImage({ source: Buffer.from("bad"), caption: "图注", ext: ".png" }),
    /could not be decoded/,
  );
});
