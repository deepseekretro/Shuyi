import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { TRANSLATIONS_DIR } from "@/lib/translations";
import { POST } from "@/pages/api/mcp";

const IMAGE_BOOK = "a10000000401";
const TEXT_BOOK = "a10000000402";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xr2kAAAAASUVORK5CYII=",
  "base64",
);
const IMAGE_NAME = "img-0001.png";
const IMAGE_REF = `../images/${IMAGE_NAME}`;
const ORIGINAL_TEXT = "# Beginning\n\nThe travellers crossed the river at daybreak.\n";
const TRANSLATED_TEXT = "# 初章\n\n旅行者们在黎明时分渡过了这条河，继续踏上旅途。\n";

async function makeBook(bookId, withImage) {
  const dir = path.join(TRANSLATIONS_DIR, bookId);
  for (const name of ["chapters", "source", "images"]) {
    await fs.mkdir(path.join(dir, name), { recursive: true });
  }
  const sourceFile = "source/0001.md";
  await fs.writeFile(path.join(dir, sourceFile), withImage
    ? `${ORIGINAL_TEXT}\n![Figure](${IMAGE_REF})\n\n![Same figure again](${IMAGE_REF})\n`
    : ORIGINAL_TEXT);
  if (withImage) await fs.writeFile(path.join(dir, "images", IMAGE_NAME), PNG);
  const now = "2026-01-01T00:00:00.000Z";
  await fs.writeFile(path.join(dir, "book.json"), JSON.stringify({
    id: bookId,
    uploadId: bookId,
    sourceName: "demo.epub",
    title: "Demo Book",
    titleZh: "Demo Book",
    author: "Jane Doe",
    targetLang: "zh-CN",
    status: "translating",
    progress: 0,
    totalDocuments: 1,
    translatedDocuments: 0,
    createdAt: now,
    updatedAt: now,
    chapters: [{
      id: "0001",
      index: 1,
      title: "Beginning",
      sourceFile,
      file: "chapters/0001.md",
      charCount: 0,
      status: "pending",
    }],
  }));
  return dir;
}

let requestId = 0;

async function rpc(method, params) {
  const id = ++requestId;
  const response = await POST({ request: new Request("http://127.0.0.1:4344/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/json/);
  const body = await response.json();
  assert.equal(body.id, id);
  return body.result;
}

async function call(tool, args) {
  const result = await rpc("tools/call", { name: tool, arguments: args });
  assert.equal(result.isError, undefined, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

test("MCP asks for pending images, records no, and allows later resumption", async () => {
  const bookId = IMAGE_BOOK;
  const dir = await makeBook(bookId, true);
  const recordFile = path.join(dir, "book.json");
  const imageFile = path.join(dir, "images", IMAGE_NAME);
  const choiceFile = path.join(dir, "illustration-choice.json");

  const job = await call("get_translation_job", { bookId, image_offset: 1 });
  assert.equal(job.ok, true);
  assert.deepEqual(job.pendingChapters, [1]);
  assert.deepEqual(job.pendingImages, []);
  assert.equal(job.pendingImagesTotal, 1);
  assert.equal(job.illustrations.decision, "undecided");
  assert.equal(job.illustrations.decisionRequired, true);
  assert.equal(job.illustrations.shouldProcess, false);
  assert.match(job.illustrations.question.text, /1 张待处理插图。要一并处理插图吗？/);
  assert.match(job.prompt, /询问用户/);
  assert.doesNotMatch(job.prompt, /claim_book_images/);
  assert.equal(job.imagePrompt, undefined);
  const plan = await call("plan_translation", { bookId });
  assert.deepEqual(plan.illustrations, job.illustrations);
  assert.match(plan.dispatch.instructions, /only their assigned chapter text and titles/);
  assert.match(plan.dispatch.instructions, /never process illustrations/);
  assert.equal(plan.parts.length, 1);
  await assert.rejects(fs.access(choiceFile), { code: "ENOENT" });

  const invalid = await rpc("tools/call", {
    name: "get_translation_job",
    arguments: { bookId, process_illustrations: "false" },
  });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /must be a boolean/);

  await call("save_translation_chapter", { bookId, chapter: 1, title: "初章", content: TRANSLATED_TEXT });
  await call("update_translation_titles", { bookId, titleZh: "示例书", authorZh: "简·多伊" });
  const chapterFile = path.join(dir, "chapters", "0001.md");
  const chapter = await fs.readFile(chapterFile, "utf8");
  const translatedRecord = await fs.readFile(recordFile, "utf8");
  assert.equal(chapter.split(IMAGE_REF).length - 1, 2);
  const undecided = await call("verify_translation", { bookId });
  assert.equal(undecided.illustrationDecision, "undecided");
  assert.equal(undecided.ok, false);
  assert.deepEqual(undecided.pendingChapters, []);
  assert.deepEqual(undecided.issues, [`pendingImages: 1 (${IMAGE_NAME})`]);

  const { tool, choices } = job.illustrations.question;
  assert.deepEqual(choices, [
    { label: "是", arguments: { bookId, process_illustrations: true } },
    { label: "否", arguments: { bookId, process_illustrations: false } },
  ]);
  const declined = await call(tool, choices[1].arguments);
  assert.equal(declined.illustrations.decision, "declined");
  assert.equal(declined.illustrations.decisionRequired, false);
  assert.equal(declined.illustrations.question, undefined);
  assert.equal(declined.illustrations.shouldProcess, false);
  assert.deepEqual(declined.pendingImages, [IMAGE_NAME]);
  assert.equal(declined.imagesTranslated, 0);
  assert.equal(declined.imagesSkipped, 0);
  assert.equal(await fs.readFile(recordFile, "utf8"), translatedRecord);
  assert.equal(await fs.readFile(chapterFile, "utf8"), chapter);
  assert.deepEqual(await fs.readFile(imageFile), PNG);
  assert.deepEqual(JSON.parse(await fs.readFile(choiceFile, "utf8")), { decision: "declined" });
  assert.equal((await call("plan_translation", { bookId })).illustrations.decision, "declined");

  const textOnly = await call("verify_translation", { bookId });
  assert.equal(textOnly.ok, true);
  assert.equal(textOnly.illustrationDecision, "declined");
  assert.equal(textOnly.imageCompletionRequired, false);
  assert.equal(textOnly.pendingImagesTotal, 1);
  assert.deepEqual(textOnly.pendingImages, [IMAGE_NAME]);
  const audit = await call("verify_translation", { bookId, require_image_completion: true });
  assert.equal(audit.ok, false);
  assert.equal(audit.imageCompletionRequired, true);
  assert.match(audit.issues.join("\n"), /pendingImages: 1/);

  await fs.writeFile(chapterFile, `${TRANSLATED_TEXT}\n![图片](${IMAGE_REF})\n`);
  const missing = await call("verify_translation", { bookId });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingImagePlaceholders, [{ chapter: 1, missing: [IMAGE_REF] }]);
  await fs.writeFile(chapterFile, chapter);
  assert.deepEqual(await fs.readFile(imageFile), PNG);

  const accepted = await call("plan_translation", { ...choices[0].arguments, prompt: true });
  assert.equal(accepted.illustrations.decision, "accepted");
  assert.equal(accepted.illustrations.shouldProcess, true);
  assert.equal(accepted.illustrations.question, undefined);
  assert.equal(accepted.parts.length, 0);
  assert.match(accepted.prompt, /claim_book_images/);
  assert.match(accepted.prompt, /不要使用 OCR/);
  const resumed = await call("get_translation_job", { bookId });
  assert.match(resumed.imagePrompt, /不要使用 OCR/);
  assert.equal(resumed.illustrations.decision, "accepted");
  const incomplete = await call("verify_translation", { bookId });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.imageCompletionRequired, true);
  await call("save_book_image", { bookId, name: IMAGE_NAME, mark_skipped: true });
  const completed = await call("get_translation_job", { bookId });
  assert.deepEqual(completed.pendingImages, []);
  assert.equal(completed.imagesSkipped, 1);
  assert.equal(completed.illustrations.shouldProcess, false);
  assert.equal(completed.illustrations.question, undefined);
  assert.equal((await call("verify_translation", { bookId })).ok, true);
  assert.deepEqual(await fs.readFile(imageFile), PNG);
});

test("MCP does not ask when there are no illustrations, and accepts a known preference up front", async () => {
  const bookId = TEXT_BOOK;
  await makeBook(bookId, false);
  const plan = await call("plan_translation", { bookId, prompt: true });
  assert.equal(plan.illustrations.decision, "undecided");
  assert.equal(plan.illustrations.decisionRequired, false);
  assert.equal(plan.illustrations.question, undefined);
  assert.equal(plan.illustrations.pendingCount, 0);
  assert.doesNotMatch(plan.prompt, /claim_book_images|询问用户/);
  const job = await call("get_translation_job", { bookId, process_illustrations: true });
  assert.equal(job.illustrations.decision, "accepted");
  assert.equal(job.illustrations.shouldProcess, false);
  assert.equal(job.illustrations.question, undefined);
  assert.equal(job.imagePrompt, undefined);
  assert.deepEqual(job.pendingChapters, [1]);
});
