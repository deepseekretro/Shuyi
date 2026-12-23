#!/usr/bin/env node
/**
 * Small CLI helper around the Shuyi (书译) MCP endpoint (Streamable HTTP / JSON-RPC 2.0).
 * Used by automation agents to read source chapters and save Chinese translations via MCP.
 *
 * Usage:
 *   node scripts/shuyi-mcp.mjs upload <file>
 *   node scripts/shuyi-mcp.mjs job <bookId>
 *   node scripts/shuyi-mcp.mjs read <virtualPath> [maxChars]
 *   node scripts/shuyi-mcp.mjs list [virtualPath]
 *   node scripts/shuyi-mcp.mjs save <bookId> <chapter> <title> <contentFile|->
 *   node scripts/shuyi-mcp.mjs titles <bookId> <jsonFile|jsonString>
 *   node scripts/shuyi-mcp.mjs images <bookId>
 *   node scripts/shuyi-mcp.mjs image <bookId> <name> [outFile]
 *   node scripts/shuyi-mcp.mjs save-image <bookId> <name> <imageFile|svgFile|--skip>
 *   node scripts/shuyi-mcp.mjs save-pdf <bookId> <jsonFile|jsonString|-> [page]
 *     JSON payload: [{ "blockId": "p1-b0", "text": "中文译文" }] or { "p1-b0": "中文译文" }
 *     or { "page"?: 1, "rebuild"?: true, "blocks": [...] | { ... } }
 *   node scripts/shuyi-mcp.mjs rebuild <bookId>
 *   node scripts/shuyi-mcp.mjs plan <bookId> [parts] [--prompt]
 *   node scripts/shuyi-mcp.mjs verify <bookId>
 *   node scripts/shuyi-mcp.mjs blocks <bookId> [--ids]
 */
import fs from "node:fs/promises";
import path from "node:path";

const BASE_URL = (process.env.LIBREGET_API_BASE || "http://127.0.0.1:4321").replace(/\/+$/, "");
const MCP_URL = `${BASE_URL}/api/mcp`;

async function callToolRaw(name, args, timeoutMs = 120000) {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
  }
  const payload = await response.json();
  if (payload.error) {
    throw new Error(`MCP error ${payload.error.code}: ${payload.error.message}`);
  }
  const result = payload.result;
  const text = (result?.content ?? [])
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
  if (result?.isError) throw new Error(text || "MCP tool returned an error");
  return { result, text };
}

async function callTool(name, args, timeoutMs) {
  return (await callToolRaw(name, args, timeoutMs)).text;
}

function parseJsonText(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) {
    console.error(
      "Usage: node scripts/shuyi-mcp.mjs <upload|job|plan|verify|blocks|read|list|save|save-pdf|rebuild|titles|images|image|save-image|tools> [args...]",
    );
    process.exit(2);
  }

  if (command === "upload") {
    const file = rest[0];
    if (!file) throw new Error("Usage: upload <file>");
    const data = await fs.readFile(file);
    const text = await callTool(
      "upload_file",
      {
        filename: path.basename(file),
        content_base64: data.toString("base64"),
      },
      300000,
    );
    const parsed = parseJsonText(text);
    if (!parsed) {
      console.log(text);
      return;
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          uploadId: parsed.file?.id,
          file: parsed.file,
          translation: parsed.translation,
          mcpEndpoint: parsed.mcp_endpoint,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "tools") {
    const response = await fetch(MCP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const payload = await response.json();
    console.log(JSON.stringify(payload.result?.tools ?? [], null, 2));
    return;
  }

  if (command === "job") {
    const bookId = rest[0];
    if (!bookId) throw new Error("bookId is required");
    const text = await callTool("get_translation_job", { bookId });
    const data = parseJsonText(text);
    if (!data) {
      console.log(text);
      return;
    }
    const book = data.book ?? {};
    const output = {
      ok: true,
      book: {
        id: book.id,
        title: book.title,
        titleZh: book.titleZh,
        titleZhTranslated: data.titleZhTranslated,
        author: book.author,
        authorZh: book.authorZh,
        authorZhTranslated: data.authorZhTranslated,
        sourceType: book.sourceType ?? "epub",
        status: book.status,
        progress: book.progress,
        translatedDocuments: book.translatedDocuments,
        totalDocuments: book.totalDocuments,
        message: book.message,
        currentBatch: book.currentBatch ?? [],
        pdfLayout: book.pdfLayout ?? false,
        pdfPageCount: book.pdfPageCount,
        translatedPdfFile: book.translatedPdfFile,
        pdfBuildError: book.pdfBuildError,
      },
      ...(book.sourceType === "pdf"
        ? {
            pdf: {
              layout: data.pdf?.layout ?? false,
              pageCount: data.pdf?.pageCount,
              translatedPdfFile: data.pdf?.translatedPdfFile,
              buildError: data.pdf?.buildError,
              pages: (data.pdf?.pages ?? []).map((page) => ({
                page: page.page,
                blocks: (page.blocks ?? []).map((block) => ({
                  blockId: block.blockId,
                  text: block.text,
                  translated: block.translated,
                  ...(block.translation ? { translation: block.translation } : {}),
                })),
              })),
            },
          }
        : {}),
      ready: data.ready,
      imageCount: data.imageCount ?? 0,
      imagesTranslated: data.imagesTranslated ?? 0,
      imagesSkipped: data.imagesSkipped ?? 0,
      pendingImages: data.pendingImages ?? [],
      imagePrompt: data.imagePrompt,
      pendingChapters: data.pendingChapters ?? [],
      batch: data.batch ?? [],
      batchChapters: data.batchChapters ?? [],
      tocTranslationRequired: data.tocTranslationRequired,
      instructions: data.instructions,
      prompt: data.prompt,
    };
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  if (command === "plan") {
    const bookId = rest[0];
    if (!bookId) throw new Error("Usage: plan <bookId> [parts] [--prompt]");
    const args = { bookId };
    for (const arg of rest.slice(1)) {
      if (arg === "--prompt") args.prompt = true;
      else if (Number.isFinite(Number(arg)) && Number(arg) > 0) args.parts = Math.floor(Number(arg));
    }
    const text = await callTool("plan_translation", args);
    console.log(text);
    return;
  }

  if (command === "verify") {
    const bookId = rest[0];
    if (!bookId) throw new Error("Usage: verify <bookId>");
    const text = await callTool("verify_translation", { bookId }, 300000);
    console.log(text);
    const data = parseJsonText(text);
    if (data && data.ok === false) process.exitCode = 1;
    return;
  }

  if (command === "blocks") {
    const bookId = rest[0];
    if (!bookId) throw new Error("Usage: blocks <bookId> [--ids]");
    const args = { bookId };
    if (rest.includes("--ids")) args.include_block_ids = true;
    const text = await callTool("get_pdf_chapter_blocks", args);
    console.log(text);
    return;
  }

  if (command === "read") {
    const virtualPath = rest[0];
    if (!virtualPath) throw new Error("virtual path is required");
    const maxChars = rest[1] ? Number(rest[1]) : undefined;
    const args = { path: virtualPath };
    if (Number.isFinite(maxChars) && maxChars > 0) args.max_chars = maxChars;
    const text = await callTool("read_virtual_file", args);
    const data = parseJsonText(text);
    console.log(data && typeof data.content === "string" ? data.content : text);
    return;
  }

  if (command === "list") {
    const virtualPath = rest[0] || "/library";
    const text = await callTool("list_virtual_files", { path: virtualPath });
    const data = parseJsonText(text);
    if (data) {
      const entries = (data.entries ?? []).map((entry) => ({
        name: entry.name,
        displayName: entry.displayName,
        path: entry.path,
        type: entry.type,
        size: entry.size,
      }));
      console.log(JSON.stringify({ ok: true, path: data.path, entries }, null, 2));
    } else {
      console.log(text);
    }
    return;
  }

  if (command === "save") {
    const [bookId, chapter, title, contentFile] = rest;
    if (!bookId || !chapter || !title || !contentFile) {
      throw new Error(
        "Usage: save <bookId> <chapter> <chineseTitle> <contentFile|->",
      );
    }
    const content =
      contentFile === "-" ? await readStdin() : await fs.readFile(contentFile, "utf8");
    if (!content.trim()) throw new Error(`Content is empty: ${contentFile}`);
    const text = await callTool("save_translation_chapter", {
      bookId,
      chapter,
      title,
      content,
    });
    const data = parseJsonText(text);
    if (!data) {
      console.log(text);
      return;
    }
    const book = data.book ?? {};
    console.log(
      JSON.stringify(
        {
          ok: true,
          savedChapter: {
            index: data.chapter?.index,
            id: data.chapter?.id,
            title: data.chapter?.title,
            charCount: data.chapter?.charCount,
          },
          progress: {
            status: book.status,
            progress: book.progress,
            translatedDocuments: book.translatedDocuments,
            totalDocuments: book.totalDocuments,
            message: book.message,
          },
          pdf: book.sourceType === "pdf"
            ? {
                translatedPdfFile: book.translatedPdfFile,
                pdfBuildError: book.pdfBuildError,
                translatedPdfPath: `/library/${book.id}/translated.pdf`,
              }
            : undefined,
          nextBatch: data.nextBatch ?? [],
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "images") {
    const bookId = rest[0];
    if (!bookId) throw new Error("bookId is required");
    const text = await callTool("list_book_images", { bookId });
    console.log(text);
    return;
  }

  if (command === "image") {
    const [bookId, name, outFile] = rest;
    if (!bookId || !name) {
      throw new Error("Usage: image <bookId> <name> [outFile]");
    }
    const { result, text } = await callToolRaw("get_book_image", { bookId, name });
    const image = (result?.content ?? []).find((item) => item?.type === "image");
    if (!image) {
      console.log(text);
      return;
    }
    const ext = image.mimeType === "image/png" ? ".png" : image.mimeType === "image/webp" ? ".webp" : ".jpg";
    const target = outFile || path.join("/tmp/opencode", `shuyi-${bookId}-${name}${path.extname(name) ? "" : ext}`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.from(image.data, "base64"));
    const meta = parseJsonText(text);
    console.log(
      JSON.stringify(
        {
          ...(meta ?? { ok: true }),
          savedTo: target,
          mimeType: image.mimeType,
          bytes: Buffer.from(image.data, "base64").length,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "save-image") {
    const [bookId, name, source] = rest;
    if (!bookId || !name || !source) {
      throw new Error("Usage: save-image <bookId> <name> <imageFile|svgFile|--skip>");
    }
    if (source === "--skip") {
      const text = await callTool("save_book_image", { bookId, name, mark_skipped: true });
      console.log(text);
      return;
    }
    const data = await fs.readFile(source);
    if (path.extname(source).toLowerCase() === ".svg") {
      const text = await callTool("save_book_image", {
        bookId,
        name,
        svg: data.toString("utf8"),
      });
      console.log(text);
      return;
    }
    const text = await callTool("save_book_image", {
      bookId,
      name,
      image_base64: data.toString("base64"),
    });
    console.log(text);
    return;
  }

  if (command === "save-pdf") {
    const [bookId, payloadArg, pageArg] = rest;
    if (!bookId || !payloadArg) {
      throw new Error(
        "Usage: save-pdf <bookId> <jsonFile|jsonString|-> [page]  (JSON: [{blockId,text}] or {blockId:text} or { page?, rebuild?, blocks })",
      );
    }
    const raw =
      payloadArg === "-"
        ? await readStdin()
        : payloadArg.trim().startsWith("[") || payloadArg.trim().startsWith("{")
          ? payloadArg
          : await fs.readFile(payloadArg, "utf8");
    const parsed = JSON.parse(raw);
    const args = { bookId };
    if (Array.isArray(parsed)) {
      args.blocks = parsed;
      if (pageArg !== undefined) args.page = Number(pageArg);
    } else if (parsed && typeof parsed === "object" && ("blocks" in parsed || "translations" in parsed)) {
      args.blocks = parsed.blocks ?? parsed.translations;
      if (parsed.page !== undefined) args.page = parsed.page;
      else if (pageArg !== undefined) args.page = Number(pageArg);
      if (parsed.rebuild !== undefined) args.rebuild = parsed.rebuild;
    } else {
      args.blocks = parsed;
      if (pageArg !== undefined) args.page = Number(pageArg);
    }
    const text = await callTool("save_pdf_page_translation", args);
    const data = parseJsonText(text);
    if (!data) {
      console.log(text);
      return;
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          bookId: data.bookId,
          updated: data.updated,
          translatedPdfFile: data.translatedPdfFile,
          pdfBuildError: data.pdfBuildError,
          translatedPdfPath: data.translatedPdfPath,
          warnings: data.warnings,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "rebuild") {
    const bookId = rest[0];
    if (!bookId) throw new Error("Usage: rebuild <bookId>");
    const text = await callTool("rebuild_translated_pdf", { bookId });
    console.log(text);
    return;
  }

  if (command === "titles") {
    const [bookId, payloadArg] = rest;
    if (!bookId || !payloadArg) {
      throw new Error(
        "Usage: titles <bookId> <jsonFile|jsonString>  (JSON: { titleZh?, authorZh?, titles?: [{ chapter, title }] })",
      );
    }
    const raw = payloadArg.trim().startsWith("{")
      ? payloadArg
      : await fs.readFile(payloadArg, "utf8");
    const payload = JSON.parse(raw);
    const text = await callTool("update_translation_titles", {
      bookId,
      titleZh: payload.titleZh,
      authorZh: payload.authorZh,
      titles: payload.titles ?? [],
    });
    console.log(text);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
