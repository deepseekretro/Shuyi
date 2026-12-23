import type { APIRoute } from "astro";
import fs from "node:fs/promises";
import {
  IMAGE_MIME_TYPES,
  deleteUpload,
  extractUploadText,
  isTranslatableExtension,
  listUploads,
  resolveUpload,
  saveUpload,
  uploadFilePath,
  type UploadRecord,
} from "@/lib/uploads";
import {
  deleteBook,
  getBookImage,
  getPdfChapterBlocks,
  getTranslationJob,
  listBookImages,
  listVfs,
  planBookTranslation,
  readVfsFile,
  rebuildBookTranslatedPdf,
  saveBookImage,
  savePdfPageTranslation,
  saveTranslationChapter,
  translateBook,
  updateBookTitles,
  verifyBookTranslation,
} from "@/lib/translations";
import { describeBookExport } from "@/lib/export";
import { describeBackup } from "@/lib/backup";

export const prerender = false;

const SERVER_INFO = {
  name: "shuyi",
  version: "0.1.0",
};

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL = "2025-03-26";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
};

const TOOLS = [
  {
    name: "upload_file",
    description:
      "Upload a file into the Shuyi workspace. Provide UTF-8 text via 'content', or binary content via 'content_base64'. EPUB, PDF and MOBI books are preprocessed synchronously into translation chapters. Returns metadata and an upload id that can be read with get_upload.",
    inputSchema: {
      type: "object",
      properties: {
        filename: {
          type: "string",
          description: "Original file name including extension, e.g. report.md or photo.png",
        },
        content: {
          type: "string",
          description: "UTF-8 text content. Use this for text-like files.",
        },
        content_base64: {
          type: "string",
          description:
            "Base64-encoded content. Use this for binary files such as images, PDFs, EPUBs or MOBI books.",
        },
        mime_type: {
          type: "string",
          description: "Optional MIME type override.",
        },
      },
      required: ["filename"],
    },
  },
  {
    name: "list_uploads",
    description: "List uploaded files with id, file name, size, MIME type, upload time, and download URL.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_upload",
    description:
      "Read an uploaded file by id (or stored/file name). Text-like files, DOCX and PDF are returned as extracted text; images are returned as MCP image content; other binaries (including EPUB and MOBI books, which are preprocessed into /library) return metadata only.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Upload id or file name returned by upload_file / list_uploads.",
        },
        max_chars: {
          type: "integer",
          description: "Maximum characters of extracted text to return (default 60000, max 200000).",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_upload",
    description: "Delete an uploaded file by id or file name.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Upload id or file name to delete.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "list_virtual_files",
    description:
      "List the translated-book virtual directory at /library. Returns books as folders, or chapters and markdown files inside a book folder.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Virtual path, default /library. Examples: /library, /library/<bookId>, /library/<bookId>/chapters",
        },
      },
    },
  },
  {
    name: "read_virtual_file",
    description:
      "Read a book file from the virtual directory, such as /library/<bookId>/toc.md, the translated Chinese chapter /library/<bookId>/chapters/0001.md, or the original source chapter /library/<bookId>/source/0001.md for translation.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Virtual file path, e.g. /library/<bookId>/source/0001.md or /library/<bookId>/chapters/0001.md",
        },
        max_chars: {
          type: "integer",
          description: "Maximum characters to return (default 60000, max 200000).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "get_translation_job",
    description:
      "Get a book's model-translation job: readiness, image count, pendingImages, ready-to-use translation prompt (including image-placeholder preservation, image-text translation/rebuild rules, and book/chapter title translation rules), progress, pending chapter indexes, current batch, chapter list with sourcePath/sourceTitle/status, and the table-of-contents titles with whether each title / book title has been translated to Chinese. For PDF books it also returns pdf: layout status, pageCount, translatedPdfFile / buildError, and pages with text blocks (blockId like p1-b0, source text, translated status/translation) for use with save_pdf_page_translation.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id), e.g. 4cb8957b1778",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "plan_translation",
    description:
      "Server-side translation plan for a book: pending chapters with character/block/image counts, suggested parallel parts (split by ~60k chars unless 'parts' is given) and dispatch instructions telling the caller to automatically spawn one sub-agent per part in parallel. Works fully over MCP for remote servers. Pass prompt: true to include the translation prompt and instructions.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        parts: {
          type: "integer",
          description: "Optional number of parallel parts to split pending chapters into.",
        },
        prompt: {
          type: "boolean",
          description: "Include the full translation prompt and instructions in the response.",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "verify_translation",
    description:
      "Server-side end-to-end verification of a translated book: checks status=done, pendingChapters, tocTranslationRequired, titleZh/authorZh translation, pendingImages, non-Chinese chapter titles, PDF block counts (against layout.json), missing/out-of-order image placeholders, translated.pdf presence/size, and README.md/toc.md. Returns { ok, issues, warnings, ... } and works fully over MCP for remote servers.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "get_pdf_chapter_blocks",
    description:
      "Return per-chapter PDF layout block counts (and optionally block ids) from layout.json, so remote clients can validate paragraph counts before saving chapters without reading layout.json locally.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        include_block_ids: {
          type: "boolean",
          description: "Include the ordered block ids for each chapter (default false).",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "list_book_images",
    description:
      "List a book's extracted illustrations with translated/skipped status, pendingImages, and the image translation prompt. Use this to see which images still need foreign text translated and rebuilt.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "get_book_image",
    description:
      "Return a book illustration directly as MCP image content together with a prompt. Feed the image to a multimodal model (do NOT use OCR tools): read all foreign text, translate it to Simplified Chinese, rebuild the image preserving layout/style, then submit the result with save_book_image (image_base64 or svg).",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        name: {
          type: "string",
          description: "Image file name, e.g. img-0001.jpg (see list_book_images).",
        },
      },
      required: ["bookId", "name"],
    },
  },
  {
    name: "save_book_image",
    description:
      "Save a rebuilt Chinese illustration for a book. Provide the rebuilt image as image_base64 (PNG/JPEG/WebP/GIF, e.g. from an image editing/generation tool) or as a complete SVG string (rendered server-side with Noto Sans SC). The original image is backed up to images/original/ and the reader uses the rebuilt image. For images with no foreign text or already in Chinese, pass mark_skipped: true instead.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        name: {
          type: "string",
          description: "Image file name to replace, e.g. img-0001.jpg.",
        },
        image_base64: {
          type: "string",
          description: "Rebuilt image bytes as base64 (data URL prefix allowed).",
        },
        svg: {
          type: "string",
          description:
            "Complete SVG recreation with Chinese text. Include width, height and viewBox; use font-family=\"Noto Sans SC\" and no external resources.",
        },
        mark_skipped: {
          type: "boolean",
          description: "Mark the image as having no foreign text / already Chinese without replacing it.",
        },
      },
      required: ["bookId", "name"],
    },
  },
  {
    name: "save_translation_chapter",
    description:
      "Save one translated Chinese chapter and mark it done. 'title' is required and must be the Simplified Chinese chapter title used in the book's table of contents (toc.md). Keep image placeholders such as ![caption](../images/img-0001.jpg) from the source chapter intact; any missing image placeholders are appended automatically. For PDF books, keep the same number and order of headings/paragraphs as the source chapter: the server maps translated paragraphs back onto the original PDF layout blocks and automatically rebuilds translated.pdf (layout-preserving translated PDF). When the last pending chapter is saved, the wrapper builds toc.md/README.md, rebuilds translated.pdf for PDF books, marks the book done, and notifies the book.translated webhook. If more chapters remain, returns nextBatch and may notify book.translate_requested.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        chapter: {
          description: "Chapter index (1-based number) or chapter id (e.g. 0001).",
        },
        title: {
          type: "string",
          description: "Simplified Chinese chapter title for the table of contents (required).",
        },
        content: {
          type: "string",
          description: "Translated Chinese chapter in Markdown, preserving paragraphs.",
        },
      },
      required: ["bookId", "chapter", "title", "content"],
    },
  },
  {
    name: "save_pdf_page_translation",
    description:
      "Save Chinese translations for specific PDF layout text blocks (blockId such as p1-b0, from get_translation_job.pdf.pages or /library/<bookId>/layout.json) and rebuild translated.pdf while keeping original pages, images, charts and pagination. Use this for precise per-block control; alternatively save_translation_chapter with matching paragraph count/order maps translations automatically. Returns updated block count, translatedPdfFile and pdfBuildError (if building the PDF failed, e.g. missing font, the saved translations are still kept).",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        page: {
          type: "integer",
          description: "Optional page number (1-based) to validate that all blockIds belong to this page.",
        },
        blocks: {
          description:
            "Translated blocks: either an array of { blockId, text } or an object map { blockId: text }. Block ids look like p1-b0.",
          oneOf: [
            {
              type: "array",
              items: {
                type: "object",
                properties: {
                  blockId: { type: "string" },
                  text: { type: "string" },
                },
                required: ["blockId", "text"],
              },
            },
            {
              type: "object",
              additionalProperties: { type: "string" },
            },
          ],
        },
        translations: {
          description: "Alias for blocks: object map { blockId: text } or array of { blockId, text }.",
          oneOf: [
            {
              type: "array",
              items: {
                type: "object",
                properties: {
                  blockId: { type: "string" },
                  text: { type: "string" },
                },
                required: ["blockId", "text"],
              },
            },
            {
              type: "object",
              additionalProperties: { type: "string" },
            },
          ],
        },
        rebuild: {
          type: "boolean",
          description: "Rebuild translated.pdf after saving (default true).",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "rebuild_translated_pdf",
    description:
      "Rebuild a PDF book's layout-preserving translated.pdf from the saved PDF block translations (pdf-translations.json). Useful after batch-saving chapters with LIBREGET_DEFER_PDF_REBUILD=true or after saving blocks with rebuild:false. Returns translatedPdfFile, pdfBuildError and warnings.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "update_translation_titles",
    description:
      "Update a book's Chinese title (titleZh), Chinese author name (authorZh) and/or Chinese chapter titles in the library table of contents. Regenerates toc.md and README.md. Use this to translate the book title, author name(s) and all chapter titles into Simplified Chinese, including for books whose chapters are already translated.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        titleZh: {
          type: "string",
          description: "Translated Simplified Chinese book title.",
        },
        authorZh: {
          type: "string",
          description: "Translated Simplified Chinese author name(s).",
        },
        titles: {
          type: "array",
          description: "Chinese chapter titles to write into the table of contents.",
          items: {
            type: "object",
            properties: {
              chapter: {
                description: "Chapter index (1-based number) or chapter id (e.g. 0001).",
              },
              title: {
                type: "string",
                description: "Simplified Chinese chapter title.",
              },
            },
            required: ["chapter", "title"],
          },
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "export_book",
    description:
      "Get export metadata and download URLs for a translated book: merged Markdown (?format=md), structured JSON (?format=json) and a portable ZIP bundle (?format=zip, including chapters, source, images, translated.pdf, glossary and reading progress when present). Download the URLs over HTTP; no file content is returned over MCP.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        format: {
          type: "string",
          enum: ["md", "json", "zip"],
          description: "Optional preferred format to highlight in the response (all three URLs are always returned).",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "create_backup",
    description:
      "Get a download URL and summary for a full ZIP backup of the Shuyi workspace (manifest.json + translations/**; pass includeUploads: true to also include uploads/** and uploads.json metadata). The ZIP is downloaded over HTTP; restore is manual.",
    inputSchema: {
      type: "object",
      properties: {
        includeUploads: {
          type: "boolean",
          description: "Also include uploads/** and uploads.json metadata in the ZIP (default false).",
        },
      },
    },
  },
];

function publicBaseUrl(request: Request): string {
  const url = new URL(request.url);
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || request.headers.get("host") || url.host;
  const proto = forwardedProto || url.protocol.replace(/:$/, "");
  return `${proto}://${host}`;
}

function withUrl(record: UploadRecord, request: Request) {
  return {
    ...record,
    url: `${publicBaseUrl(request)}/api/uploads/${encodeURIComponent(record.storedName)}`,
  };
}

function jsonRpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: unknown, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function textContent(text: string, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function bookImageContent(image: {
  book: { id: string; title: string; titleZh: string };
  name: string;
  data: Buffer;
  mime: string;
  url: string;
  translated: boolean;
  skipped: boolean;
  prompt: string;
}) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            ok: true,
            bookId: image.book.id,
            bookTitle: image.book.titleZh || image.book.title,
            name: image.name,
            url: image.url,
            mime: image.mime,
            translated: image.translated,
            skipped: image.skipped,
            prompt: image.prompt,
          },
          null,
          2,
        ),
      },
      {
        type: "image",
        data: image.data.toString("base64"),
        mimeType: image.mime,
      },
    ],
  };
}

async function callTool(name: string, args: Record<string, unknown>, request: Request) {
  switch (name) {
    case "upload_file": {
      const filename = String(args.filename ?? "").trim();
      if (!filename) {
        return textContent("Error: 'filename' is required", true);
      }
      let data: Buffer;
      if (typeof args.content_base64 === "string" && args.content_base64.trim()) {
        const b64 = args.content_base64.replace(/^data:[^;]+;base64,/, "");
        data = Buffer.from(b64, "base64");
      } else if (typeof args.content === "string") {
        data = Buffer.from(args.content, "utf8");
      } else {
        return textContent("Error: provide 'content' (text) or 'content_base64' (base64)", true);
      }
      const record = await saveUpload({
        filename,
        data,
        mime: typeof args.mime_type === "string" ? args.mime_type : undefined,
      });
      const translatable = isTranslatableExtension(record.extension);
      let translation:
        | {
            ready: boolean;
            bookPath: string;
            chapters?: number;
            tocPath?: string;
            message: string;
            error?: string;
          }
        | undefined;
      if (translatable) {
        try {
          // Preprocess synchronously so the uploaded book is fully prepared
          // (source chapters, cover, toc.md, README.md) before returning.
          const book = await translateBook(record.id);
          translation = {
            ready: true,
            bookPath: `/library/${record.id}`,
            chapters: book.chapters.length,
            tocPath: `/library/${record.id}/toc.md`,
            message:
              "Book parsed and prepared. Call get_translation_job to get the chapter list, then translate and save chapters via MCP.",
          };
        } catch (error) {
          console.error("[mcp] preprocess failed", record.id, error);
          translation = {
            ready: false,
            bookPath: `/library/${record.id}`,
            message: "File uploaded, but preprocessing failed",
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return textContent(
        JSON.stringify(
          {
            ok: true,
            file: withUrl(record, request),
            mcp_endpoint: `${publicBaseUrl(request)}/api/mcp`,
            translation,
          },
          null,
          2,
        ),
      );
    }

    case "list_uploads": {
      const files = await listUploads();
      return textContent(
        JSON.stringify(
          {
            ok: true,
            count: files.length,
            files: files.map((f) => withUrl(f, request)),
          },
          null,
          2,
        ),
      );
    }

    case "get_upload": {
      const id = String(args.id ?? "").trim();
      if (!id) return textContent("Error: 'id' is required", true);
      const record = await resolveUpload(id);
      if (!record) return textContent(`Error: upload not found: ${id}`, true);
      const maxChars =
        typeof args.max_chars === "number" && Number.isFinite(args.max_chars)
          ? args.max_chars
          : undefined;

      if (IMAGE_MIME_TYPES.has(record.mime)) {
        if (record.size > 15 * 1024 * 1024) {
          return textContent(
            JSON.stringify(
              {
                ok: true,
                file: withUrl(record, request),
                note: "Image is larger than 15 MB; returning metadata only.",
              },
              null,
              2,
            ),
          );
        }
        const buf = await fs.readFile(uploadFilePath(record));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, file: withUrl(record, request) }, null, 2),
            },
            {
              type: "image",
              data: buf.toString("base64"),
              mimeType: record.mime,
            },
          ],
        };
      }

      const extracted = await extractUploadText(record, maxChars);
      if (!extracted) {
        return textContent(
          JSON.stringify(
            {
              ok: true,
              file: withUrl(record, request),
              text: null,
              note: "This file type cannot be extracted as text. Use the download URL to fetch the raw file.",
            },
            null,
            2,
          ),
        );
      }

      const meta = {
        ok: true,
        file: withUrl(record, request),
        extracted: {
          source: extracted.source,
          totalChars: extracted.totalChars,
          truncated: extracted.truncated,
          returnedChars: extracted.text.length,
        },
      };
      return {
        content: [
          { type: "text", text: JSON.stringify(meta, null, 2) },
          {
            type: "text",
            text: extracted.truncated
              ? `${extracted.text}\n\n[truncated: showing ${extracted.text.length} of ${extracted.totalChars} chars]`
              : extracted.text,
          },
        ],
      };
    }

    case "delete_upload": {
      const id = String(args.id ?? "").trim();
      if (!id) return textContent("Error: 'id' is required", true);
      const deleted = await deleteUpload(id);
      if (!deleted) return textContent(`Error: upload not found: ${id}`, true);
      await deleteBook(deleted.id).catch(() => undefined);
      return textContent(JSON.stringify({ ok: true, deleted }, null, 2));
    }

    case "list_virtual_files": {
      const vfsPath = String(args.path ?? "/library").trim() || "/library";
      const result = await listVfs(vfsPath);
      return textContent(JSON.stringify({ ok: true, ...result }, null, 2));
    }

    case "read_virtual_file": {
      const vfsPath = String(args.path ?? "").trim();
      if (!vfsPath) return textContent("Error: 'path' is required", true);
      const imageMatch = /^\/library\/([a-f0-9]{12})\/images\/([^/]+)$/i.exec(vfsPath);
      if (imageMatch) {
        const image = await getBookImage(imageMatch[1], decodeURIComponent(imageMatch[2]));
        return bookImageContent(image);
      }
      const file = await readVfsFile(vfsPath);
      const maxChars =
        typeof args.max_chars === "number" && Number.isFinite(args.max_chars)
          ? Math.max(500, Math.min(200000, Math.floor(args.max_chars)))
          : 60000;
      const truncated = file.content.length > maxChars;
      const content = truncated ? file.content.slice(0, maxChars) : file.content;
      return textContent(
        JSON.stringify(
          {
            ok: true,
            path: file.path,
            name: file.name,
            displayName: file.displayName,
            mime: file.mime,
            bookId: file.bookId,
            chapterId: file.chapterId,
            chapterTitle: file.chapterTitle,
            truncated,
            totalChars: file.content.length,
            content,
          },
          null,
          2,
        ),
      );
    }

    case "get_translation_job": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const job = await getTranslationJob(bookId);
      return textContent(JSON.stringify({ ok: true, ...job }, null, 2));
    }

    case "plan_translation": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const parts =
        typeof args.parts === "number" && Number.isFinite(args.parts)
          ? args.parts
          : undefined;
      const result = await planBookTranslation(bookId, {
        parts,
        prompt: args.prompt === true,
      });
      return textContent(JSON.stringify(result, null, 2));
    }

    case "verify_translation": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await verifyBookTranslation(bookId);
      return textContent(JSON.stringify(result, null, 2));
    }

    case "get_pdf_chapter_blocks": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await getPdfChapterBlocks(bookId, {
        includeBlockIds: args.include_block_ids === true,
      });
      return textContent(JSON.stringify(result, null, 2));
    }

    case "list_book_images": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await listBookImages(bookId);
      return textContent(
        JSON.stringify(
          {
            ok: true,
            bookId: result.book.id,
            bookTitle: result.book.titleZh || result.book.title,
            imageCount: result.images.length,
            imagesTranslated: result.images.filter((image) => image.translated).length,
            imagesSkipped: result.images.filter((image) => image.skipped).length,
            pendingImages: result.pendingImages,
            images: result.images,
            imagePrompt: result.imagePrompt,
          },
          null,
          2,
        ),
      );
    }

    case "get_book_image": {
      const bookId = String(args.bookId ?? "").trim();
      const name = String(args.name ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      if (!name) return textContent("Error: 'name' is required", true);
      const image = await getBookImage(bookId, name);
      return bookImageContent(image);
    }

    case "save_book_image": {
      const bookId = String(args.bookId ?? "").trim();
      const name = String(args.name ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      if (!name) return textContent("Error: 'name' is required", true);
      const result = await saveBookImage({
        bookId,
        name,
        imageBase64: typeof args.image_base64 === "string" ? args.image_base64 : undefined,
        svg: typeof args.svg === "string" ? args.svg : undefined,
        markSkipped: args.mark_skipped === true,
      });
      return textContent(
        JSON.stringify(
          {
            ok: true,
            bookId: result.book.id,
            image: result.image,
            imagesTranslated: (result.book.translatedImages ?? []).length,
            imagesSkipped: (result.book.skippedImages ?? []).length,
            pendingImages: result.pendingImages,
          },
          null,
          2,
        ),
      );
    }

    case "save_translation_chapter": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const content = typeof args.content === "string" ? args.content : "";
      if (!content.trim()) return textContent("Error: 'content' is required", true);
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) {
        return textContent(
          "Error: 'title' (Simplified Chinese chapter title) is required for the table of contents",
          true,
        );
      }
      const result = await saveTranslationChapter({
        bookId,
        chapter: (args.chapter as number | string | undefined) ?? "",
        title,
        content,
      });
      return textContent(
        JSON.stringify(
          {
            ok: true,
            book: result.book,
            chapter: result.chapter,
            nextBatch: result.nextBatch,
          },
          null,
          2,
        ),
      );
    }

    case "save_pdf_page_translation": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const blocks = args.blocks ?? args.translations;
      if (!blocks) {
        return textContent(
          "Error: 'blocks' is required (array of { blockId, text } or object map { blockId: text })",
          true,
        );
      }
      const result = await savePdfPageTranslation({
        bookId,
        page: args.page as number | string | undefined,
        blocks: blocks as any,
        rebuild: args.rebuild !== false,
      });
      return textContent(
        JSON.stringify(
          {
            ok: true,
            bookId: result.book.id,
            updated: result.updated,
            translatedPdfFile: result.translatedPdfFile,
            pdfBuildError: result.pdfBuildError,
            ...(result.warnings?.length ? { warnings: result.warnings } : {}),
            translatedPdfPath: `/library/${result.book.id}/translated.pdf`,
            book: result.book,
          },
          null,
          2,
        ),
      );
    }

    case "rebuild_translated_pdf": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await rebuildBookTranslatedPdf(bookId);
      return textContent(
        JSON.stringify(
          {
            ok: !result.pdfBuildError,
            bookId: result.book.id,
            translatedPdfFile: result.translatedPdfFile,
            pdfBuildError: result.pdfBuildError,
            ...(result.warnings?.length ? { warnings: result.warnings } : {}),
            translatedPdfPath: `/library/${result.book.id}/translated.pdf`,
            book: result.book,
          },
          null,
          2,
        ),
      );
    }

    case "update_translation_titles": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const titles = Array.isArray(args.titles)
        ? (args.titles as Array<{ chapter: number | string; title: string }>)
        : [];
      const book = await updateBookTitles({
        bookId,
        titleZh: typeof args.titleZh === "string" ? args.titleZh : undefined,
        authorZh: typeof args.authorZh === "string" ? args.authorZh : undefined,
        titles,
      });
      return textContent(
        JSON.stringify(
          {
            ok: true,
            book,
            tocPath: `/library/${book.id}/toc.md`,
          },
          null,
          2,
        ),
      );
    }

    case "export_book": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const rawFormat = typeof args.format === "string" ? args.format.trim().toLowerCase() : "";
      const selected = rawFormat === "markdown" ? "md" : rawFormat || undefined;
      if (selected && selected !== "md" && selected !== "json" && selected !== "zip") {
        return textContent("Error: unsupported format; use md, json or zip", true);
      }
      const info = await describeBookExport(bookId, publicBaseUrl(request));
      return textContent(
        JSON.stringify(
          {
            ...info,
            ...(selected ? { selected } : {}),
            mcp_endpoint: `${publicBaseUrl(request)}/api/mcp`,
          },
          null,
          2,
        ),
      );
    }

    case "create_backup": {
      const includeUploads =
        args.includeUploads === true ||
        args.includeUploads === "true" ||
        args.includeUploads === 1;
      const info = await describeBackup({
        includeUploads,
        baseUrl: publicBaseUrl(request),
      });
      return textContent(
        JSON.stringify(
          {
            ...info,
            mcp_endpoint: `${publicBaseUrl(request)}/api/mcp`,
          },
          null,
          2,
        ),
      );
    }

    default:
      return textContent(`Error: unknown tool: ${name}`, true);
  }
}

async function handleRpc(message: any, request: Request): Promise<unknown | null> {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
    return jsonRpcError(message?.id ?? null, -32600, "Invalid Request");
  }
  const isNotification = message.id === undefined || message.id === null;
  const { id, method, params } = message;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  if (method === "initialize") {
    const requested = String(params?.protocolVersion ?? "");
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested)
      ? requested
      : DEFAULT_PROTOCOL;
    return jsonRpcResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        "Shuyi (书译) MCP server. Use upload_file to store a file, list_uploads to browse uploads, get_upload to read extracted text or images, and delete_upload to remove a file. Uploading an EPUB, PDF or MOBI book automatically preprocesses it into translation chapters. Use list_virtual_files and read_virtual_file to browse books under /library (source/ holds original chapters, chapters/ holds translated Chinese, images/ holds extracted illustrations). For model translation jobs, call get_translation_job first and follow its 'prompt' and 'instructions': read source chapters with read_virtual_file, translate the whole book into Simplified Chinese, preserve every image placeholder such as ![caption](../images/img-0001.jpg) with the image path unchanged, and write translations back with save_translation_chapter (always include the Simplified Chinese chapter title as 'title'). For illustrations, call get_book_image (or read_virtual_file on /library/<bookId>/images/<name>) to receive the image directly as MCP image content with a prompt; do NOT use OCR tools. Translate foreign text in the image to Simplified Chinese, rebuild the image preserving layout and style (with an image editing/generation tool, or as a complete SVG using Noto Sans SC), and submit it with save_book_image (image_base64 or svg); mark images without foreign text or already in Chinese with mark_skipped: true. Also translate the book title (titleZh), author name(s) (authorZh) and every chapter title into Simplified Chinese with update_translation_titles so toc.md, README.md and the UI are fully Chinese. For PDF books, the wrapper persists PDF layout blocks (layout.json) and rebuilds a layout-preserving translated.pdf after chapter saves; keep the same paragraph/heading count and order as the source chapter, or call save_pdf_page_translation with { bookId, page?, blocks: [{ blockId, text }] } (block ids such as p1-b0 from get_translation_job.pdf.pages) to place translations precisely. For books with many chapters, call plan_translation and automatically dispatch multiple sub-agents in parallel (one sub-agent per suggested part, each translating only its assigned chapters via read_virtual_file + save_translation_chapter), then merge titles/images and verify. Use plan_translation for a server-side pending-chapter plan with block/image counts and dispatch instructions, get_pdf_chapter_blocks for per-chapter PDF block counts, and verify_translation for server-side end-to-end verification (status, pending chapters/images, titles, PDF blocks, image placeholders, translated.pdf, README.md/toc.md). Use export_book to get Markdown/JSON/ZIP download URLs for a book, and create_backup to get a full workspace backup ZIP download URL. API upload endpoint: POST /api/upload (multipart field 'file' or JSON content/content_base64).",
    });
  }

  if (method === "ping") {
    return isNotification ? null : jsonRpcResult(id, {});
  }

  if (method === "tools/list") {
    return isNotification ? null : jsonRpcResult(id, { tools: TOOLS });
  }

  if (method === "tools/call") {
    const name = String(params?.name ?? "");
    const args =
      params?.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    const toolDef = TOOLS.find((t) => t.name === name);
    if (!toolDef) {
      return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
    }
    try {
      const result = await callTool(name, args, request);
      return jsonRpcResult(id, result);
    } catch (error) {
      return jsonRpcResult(
        id,
        textContent(error instanceof Error ? error.message : String(error), true),
      );
    }
  }

  if (isNotification) return null;
  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

function rpcResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

export const OPTIONS: APIRoute = async () => {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
};

export const GET: APIRoute = async () => {
  return new Response(
    JSON.stringify({
      ok: true,
      name: SERVER_INFO.name,
      version: SERVER_INFO.version,
      transport: "streamable-http",
      endpoint: "/api/mcp",
      method: "POST JSON-RPC 2.0",
      tools: TOOLS.map((t) => t.name),
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...CORS_HEADERS,
      },
    },
  );
};

export const POST: APIRoute = async ({ request }) => {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return rpcResponse(jsonRpcError(null, -32700, "Parse error"), 400);
  }

  if (Array.isArray(body)) {
    const results = [];
    for (const item of body) {
      const res = await handleRpc(item, request);
      if (res !== null) results.push(res);
    }
    if (results.length === 0) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    return rpcResponse(results);
  }

  const result = await handleRpc(body, request);
  if (result === null) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  return rpcResponse(result);
};
