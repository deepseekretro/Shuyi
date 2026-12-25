import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  CHAPTER_HISTORY_LIMIT,
  TRANSLATIONS_DIR,
  readVfsFile,
  saveTranslationChapter,
  updateBookTitles,
} from "@/lib/translations";
import { GET as getGlossary, PUT as putGlossary } from "@/pages/api/books/[id]/glossary";
import { GET as getChapter, PUT as putChapter, POST as rollbackChapter } from "@/pages/api/books/[id]/chapters/[chapter]";
import { POST as postMcp } from "@/pages/api/mcp";

async function writeBook(id, { pending = false } = {}) {
  const bookDir = path.join(TRANSLATIONS_DIR, id);
  await fs.mkdir(path.join(bookDir, "chapters"), { recursive: true });
  await fs.mkdir(path.join(bookDir, "source"), { recursive: true });
  await fs.writeFile(path.join(bookDir, "book.json"), JSON.stringify({
    id, uploadId: id, title: "Book", titleZh: "测试书", sourceName: "book.epub",
    targetLang: "zh-CN", status: pending ? "translating" : "done", progress: pending ? 0 : 100,
    totalDocuments: 1, translatedDocuments: pending ? 0 : 1,
    chapters: [{ id: "0001", index: 1, title: "初版", charCount: pending ? 0 : 2, file: "chapters/0001.md" }],
  }));
  await fs.writeFile(path.join(bookDir, "source/0001.md"), "Source text\n\n![figure](../images/one.jpg)\n");
  if (!pending) await fs.writeFile(path.join(bookDir, "chapters/0001.md"), "旧版\n\n![figure](../images/one.jpg)\n");
}

function routeContext(id, method = "GET", body, revision) {
  const url = new URL("http://localhost/api/test");
  if (revision) url.searchParams.set("revision", revision);
  return { params: { id, chapter: "0001" }, url, request: new Request(url, { method, body: JSON.stringify(body) }) };
}

async function mcp(name, args) {
  const response = await postMcp({ request: new Request("http://localhost/api/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }) });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  const text = result.content[0].text;
  return { isError: result.isError === true, data: text.startsWith("{") ? JSON.parse(text) : text };
}

test("glossary patches merge independent changes, even while an editor is open", async () => {
  const id = "ed1700000001";
  await writeBook(id);
  const original = { source: "River", target: "河流" };
  assert.equal((await putGlossary(routeContext(id, "PUT", { entries: [original], replace: true }))).status, 200);
  const { glossary } = await (await getGlossary(routeContext(id))).json();
  const agent = await mcp("update_glossary", { bookId: id, entries: [{ source: "Mountain", target: "山" }] });
  assert.equal(agent.isError, false);

  const response = await putGlossary(routeContext(id, "PUT", {
    entries: [{ source: "RIVER", target: "大河" }], baseline: { RIVER: glossary.entries[0] },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).glossary.entries, [
    { source: "RIVER", target: "大河" }, { source: "Mountain", target: "山" },
  ]);
});

test("glossary detects concurrent change to the same term and rejects the entire patch", async () => {
  const id = "ed1700000002";
  await writeBook(id);
  const args = { bookId: id };
  const original = { source: "River", target: "河流" };
  const current = { source: "river", target: "江河", note: "Agent" };
  await mcp("update_glossary", { ...args, entries: [original] });
  await mcp("update_glossary", { ...args, entries: [current], baseline: { River: original } });

  const patch = { remove: ["RIVER"], entries: [{ source: "Hill", target: "山丘" }], baseline: { RIVER: original, Hill: null } };
  const response = await putGlossary(routeContext(id, "PUT", patch));
  assert.equal(response.status, 409);
  assert.deepEqual((await response.json()).conflicts, [{ source: "river", current }]);
  const mcpConflict = await mcp("update_glossary", { ...args, ...patch });
  assert.equal(mcpConflict.isError, true);
  assert.equal(mcpConflict.data.code, "edit_conflict");
  const { glossary } = await (await getGlossary(routeContext(id))).json();
  assert.deepEqual(glossary.entries, [current]);

  assert.equal((await putGlossary(routeContext(id, "PUT", { ...patch, baseline: {} }))).status, 400);
  assert.equal((await putGlossary(routeContext(id, "PUT", { ...patch, replace: true }))).status, 400);
  assert.equal((await putGlossary(routeContext(id, "PUT", { remove: ["RIVER"], baseline: { RIVER: current } }))).status, 200);
});

test("chapter writes and rollbacks are revision-checked across HTTP and MCP", async () => {
  const id = "ed1700000003";
  const args = { bookId: id, chapter: 1 };
  await writeBook(id);
  const initial = await (await getChapter(routeContext(id))).json();
  assert.deepEqual(initial.history, []);
  assert.equal(initial.version.content, "旧版\n\n![figure](../images/one.jpg)\n");

  const edit = { title: "新版", content: "新段落", expectedRevision: initial.currentRevision };
  const [first, second] = await Promise.all([
    putChapter(routeContext(id, "PUT", edit)),
    putChapter(routeContext(id, "PUT", { ...edit, content: "另一草稿" })),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  const saved = await (first.ok ? first : second).json();
  const conflict = await (first.ok ? second : first).json();
  assert.equal(conflict.currentRevision, saved.revision);
  assert.notEqual(saved.revision, initial.currentRevision);
  const agentEdit = await mcp("save_translation_chapter", { ...args, ...edit });
  assert.equal(agentEdit.isError, true);
  assert.equal(agentEdit.data.currentRevision, saved.revision);

  const old = await mcp("get_translation_chapter", { ...args, revision: initial.currentRevision, max_chars: 2 });
  assert.equal(old.data.version.content, "旧版");
  assert.equal(old.data.nextOffset, 2);
  const oldHttp = await getChapter(routeContext(id, "GET", undefined, initial.currentRevision));
  assert.equal((await oldHttp.json()).version.content, initial.version.content);

  const restore = { revision: initial.currentRevision, expectedRevision: initial.currentRevision };
  const stale = await rollbackChapter(routeContext(id, "POST", restore));
  assert.equal(stale.status, 409);
  const staleMcp = await mcp("rollback_translation_chapter", { ...args, ...restore });
  assert.equal(staleMcp.isError, true);
  assert.equal(staleMcp.data.currentRevision, saved.revision);
  assert.equal((await rollbackChapter(routeContext(id, "POST", { revision: initial.currentRevision }))).status, 400);

  const restored = await mcp("rollback_translation_chapter", { ...args, ...restore, expectedRevision: saved.revision });
  assert.equal(restored.isError, false);
  assert.equal(restored.data.book.progress, 100);
  assert.equal(restored.data.chapter.title, "初版");
  assert.notEqual(restored.data.revision, initial.currentRevision);
  const finish = await (await getChapter(routeContext(id))).json();
  assert.equal(finish.version.content, initial.version.content);
  assert.equal(finish.history[0].revision, saved.revision);
  const replaced = await (await getChapter(routeContext(id, "GET", undefined, saved.revision))).json();
  assert.match(replaced.version.content, /!\[[^\]]*\]\(\.\.\/images\/one\.jpg\)/);
  assert.match((await readVfsFile(`/library/${id}/toc.md`)).content, /\[初版\]/);

  const sameContent = await rollbackChapter(routeContext(id, "POST", {
    revision: initial.currentRevision, expectedRevision: finish.currentRevision,
  }));
  assert.equal(sameContent.status, 200);
  assert.notEqual((await sameContent.json()).revision, finish.currentRevision);
  assert.equal((await (await getChapter(routeContext(id))).json()).history[0].revision, finish.currentRevision);
});

test("legacy whole/chunk saves still work; guarded chunks cannot mix or finish after a newer edit", async () => {
  const id = "ed1700000004";
  const args = { bookId: id, chapter: "0001" };
  await writeBook(id, { pending: true });
  const initial = (await mcp("get_translation_chapter", args)).data;
  assert.equal(initial.version.content, null);
  const first = { ...args, total_chunks: 2, chunk_index: 0, title: "分块", content: "第一部分\n" };
  const finish = { ...args, total_chunks: 2, chunk_index: 1, content: "第二部分" };
  assert.equal((await mcp("save_translation_chapter_chunk", first)).data.completed, false);
  const legacy = await mcp("save_translation_chapter_chunk", finish);
  assert.equal(legacy.data.completed, true);
  assert.notEqual(legacy.data.revision, initial.currentRevision);

  const guard = { expectedRevision: legacy.data.revision };
  const start = await mcp("save_translation_chapter_chunk", { ...first, ...guard });
  assert.ok(start.data.editId);
  assert.equal((await mcp("save_translation_chapter_chunk", finish)).isError, true);
  assert.equal((await mcp("save_translation_chapter_chunk", { ...finish, ...guard, editId: "other" })).isError, true);
  const guarded = await mcp("save_translation_chapter_chunk", { ...finish, ...guard, editId: start.data.editId });
  assert.equal(guarded.data.completed, true);

  const newGuard = { expectedRevision: guarded.data.revision };
  const pending = await mcp("save_translation_chapter_chunk", { ...first, ...newGuard });
  const replacement = await mcp("save_translation_chapter", { ...args, title: "替换", content: "其他译文" });
  assert.equal(replacement.isError, false);
  const stale = await mcp("save_translation_chapter_chunk", { ...finish, ...newGuard, editId: pending.data.editId });
  assert.equal(stale.isError, true);
  assert.equal(stale.data.currentRevision, replacement.data.revision);
});

test("chapter history is bounded and TOC-only edits also invalidate a stale editor", async () => {
  const id = "ed1700000005";
  const args = { bookId: id, chapter: 1 };
  await writeBook(id);
  const old = (await mcp("get_translation_chapter", args)).data;
  await updateBookTitles({ bookId: id, titles: [{ chapter: 1, title: "新标题" }] });
  const newTitle = (await mcp("get_translation_chapter", args)).data;
  assert.equal(newTitle.history[0].revision, old.currentRevision);
  const stale = await mcp("save_translation_chapter", { ...args, title: "旧标题", content: "正文", expectedRevision: old.currentRevision });
  assert.equal(stale.isError, true);

  for (let i = 0; i < CHAPTER_HISTORY_LIMIT; i += 1) {
    await saveTranslationChapter({ ...args, title: "新标题", content: `版本 ${i}` });
  }
  const recent = (await mcp("get_translation_chapter", args)).data;
  assert.equal(recent.history.length, CHAPTER_HISTORY_LIMIT);
  assert.equal(recent.history.at(-1).revision, newTitle.currentRevision);
  assert.equal((await getChapter(routeContext(id, "GET", undefined, old.currentRevision))).status, 404);
});
