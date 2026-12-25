import type { APIRoute } from "astro";
import fs from "node:fs/promises";
import {
  IMAGE_MIME_TYPES,
  deleteUpload,
  extractUploadText,
  formatUploadLimit,
  isTranslatableExtension,
  listUploads,
  resolveUpload,
  saveUpload,
  uploadFilePath,
  type UploadRecord,
} from "@/lib/uploads";
import {
  MAX_CHUNK_BYTES,
  MAX_UPLOAD_CHUNKS,
  RECOMMENDED_CHUNK_BYTES,
  abortUploadSession,
  beginUploadSession,
  decodeUploadChunkPayload,
  finishUploadSession,
  uploadSessionChunk,
} from "@/lib/upload-sessions";
import {
  EditConflict,
  auditBookImages,
  claimBookImages,
  deleteBook,
  getBookGlossary,
  getBookImage,
  getImageWorkflow,
  getPdfChapterBlocks,
  getTranslationChapter,
  getTranslationJob,
  listBookImages,
  listVfs,
  planBookTranslation,
  readVfsFile,
  rebuildBookTranslatedPdf,
  releaseBookImages,
  restoreBookImages,
  rollbackTranslationChapter,
  saveBookImage,
  saveBookImages,
  savePdfPageTranslation,
  saveTranslationChapter,
  saveTranslationChapterChunk,
  translateBook,
  updateBookGlossary,
  updateBookTitles,
  verifyBookTranslation,
  type GlossaryEntry,
  type GlossaryInputEntry,
} from "@/lib/translations";
import { describeBookExport } from "@/lib/export";
import { describeBackup } from "@/lib/backup";
import {
  normalizeRestoreConflict,
  restoreBackupArchive,
} from "@/lib/restore";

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
      "Upload a small file into the Shuyi workspace in a single request. Provide UTF-8 text via 'content', or binary content via 'content_base64'. For large files (e.g. large EPUB/PDF/MOBI up to the upload limit), avoid one huge JSON payload and use the chunked workflow begin_upload -> upload_file_chunk -> finish_upload instead. EPUB, PDF and MOBI books are preprocessed synchronously into translation chapters. Returns metadata and an upload id that can be read with get_upload.",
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
    name: "begin_upload",
    description: `Start a chunked/resumable upload session for a large file so no single MCP request contains the whole file. Provide filename and total_chunks (integer 1..${MAX_UPLOAD_CHUNKS}; the file size limit is ${formatUploadLimit()}); optional mime_type and size_bytes. Then send every 0-based chunk_index with upload_file_chunk (each raw chunk <= ${formatUploadLimit(MAX_CHUNK_BYTES)}, ${formatUploadLimit(RECOMMENDED_CHUNK_BYTES)} recommended; chunks may arrive in any order and retries overwrite the same chunk) and finalize with finish_upload. Incomplete sessions are hidden from list_uploads, stored under UPLOADS_DIR/.mcp-uploads/<uploadId>/, and cleaned up on finish/abort or after 24h of inactivity. Returns uploadId, filename, totalChunks, maxChunkBytes, recommendedChunkBytes, maxUploadBytes, receivedChunks: 0, nextChunkIndex: 0 and receivedBytes: 0.`,
    inputSchema: {
      type: "object",
      properties: {
        filename: {
          type: "string",
          description: "Original file name including extension, e.g. book.epub or report.pdf",
        },
        total_chunks: {
          type: "integer",
          description: `Total number of chunks that will be uploaded (integer 1..${MAX_UPLOAD_CHUNKS}).`,
        },
        mime_type: {
          type: "string",
          description: "Optional MIME type override.",
        },
        size_bytes: {
          type: "integer",
          description: `Optional total file size in bytes; rejected early if it exceeds ${formatUploadLimit()}.`,
        },
      },
      required: ["filename", "total_chunks"],
    },
  },
  {
    name: "upload_file_chunk",
    description: `Upload one chunk of a chunked upload session started by begin_upload. Provide uploadId, chunk_index (0-based), and either content_base64 (standard base64 of THIS chunk's raw bytes, encoded separately per chunk; data URL prefix allowed) or content (UTF-8 text chunk). Raw chunk size limit is ${formatUploadLimit(MAX_CHUNK_BYTES)} (recommended <= ${formatUploadLimit(RECOMMENDED_CHUNK_BYTES)}). Chunks may arrive in any order; resending the same chunk_index overwrites it (idempotent retry); if total_chunks is provided it must match begin_upload. This tool does not finalize the upload: call finish_upload once completed/allChunksReceived is true. Returns uploadId, chunkIndex, totalChunks, receivedChunks, receivedChunkIndexes, nextChunkIndex (first missing index, null when all received), receivedBytes, allChunksReceived and completed.`,
    inputSchema: {
      type: "object",
      properties: {
        uploadId: {
          type: "string",
          description: "Session id returned by begin_upload.",
        },
        chunk_index: {
          type: "integer",
          description: "0-based index of this chunk (0 .. total_chunks - 1).",
        },
        total_chunks: {
          type: "integer",
          description: "Optional consistency check; must match the total_chunks given to begin_upload.",
        },
        content_base64: {
          type: "string",
          description:
            "Base64 of this chunk's raw bytes (encode each chunk separately, not a slice of a full-file base64 string).",
        },
        content: {
          type: "string",
          description:
            "UTF-8 text chunk. Use for text-like files (split on UTF-8 character boundaries); chunks are concatenated in index order.",
        },
      },
      required: ["uploadId", "chunk_index"],
    },
  },
  {
    name: "finish_upload",
    description: `Assemble all received chunks of an upload session in index order, save the final file into uploads, delete the session and preprocess EPUB/PDF/MOBI books exactly like upload_file (calls translateBook). Every chunk 0..total_chunks-1 is required; missing chunks return an error and keep the session resumable. By default waits for book preprocessing and returns translation metadata (ready, chapters, tocPath) like upload_file; pass wait_for_processing: false (or async: true) to return immediately with translation.processing: true, translation.bookPath and bookId, then poll GET /api/books/<bookId> (book.preprocess stage/label/progress and book.status/message) or call get_translation_job (waits for preprocessing and exposes errors via book.preprocess/book.status). Returns the same metadata as upload_file: ok, file (with url), mcp_endpoint, translation.`,
    inputSchema: {
      type: "object",
      properties: {
        uploadId: {
          type: "string",
          description: "Session id returned by begin_upload.",
        },
        wait_for_processing: {
          type: "boolean",
          description:
            "Wait for EPUB/PDF/MOBI preprocessing before returning (default true, same as upload_file). Set false to return immediately with processing: true.",
        },
        async: {
          type: "boolean",
          description:
            "Alias for wait_for_processing: false. If true, return immediately and preprocess in the background.",
        },
      },
      required: ["uploadId"],
    },
  },
  {
    name: "abort_upload",
    description:
      "Abort and delete an incomplete chunked upload session started by begin_upload, releasing its temporary chunk files. Use this to reset/abandon a failed upload; finalized files are removed with delete_upload instead.",
    inputSchema: {
      type: "object",
      properties: {
        uploadId: {
          type: "string",
          description: "Session id returned by begin_upload.",
        },
      },
      required: ["uploadId"],
    },
  },
  {
    name: "list_uploads",
    description:
      "List uploaded files with id, file name, size, MIME type, upload time, and download URL. Paginated with offset/limit; response includes total, offset, limit, hasMore and nextOffset.",
    inputSchema: {
      type: "object",
      properties: {
        offset: {
          type: "integer",
          description: "Pagination offset (0-based item index, default 0).",
        },
        limit: {
          type: "integer",
          description: "Maximum files to return (default 100, max 500).",
        },
      },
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
      "List the translated-book virtual directory at /library. Returns books as folders, or chapters and markdown files inside a book folder. Paginated with offset/limit; response includes total, offset, limit, hasMore and nextOffset — follow nextOffset while hasMore is true for books/chapters with many entries.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Virtual path, default /library. Examples: /library, /library/<bookId>, /library/<bookId>/chapters",
        },
        offset: {
          type: "integer",
          description: "Pagination offset (0-based entry index, default 0).",
        },
        limit: {
          type: "integer",
          description: "Maximum entries to return (default 100, max 500).",
        },
      },
    },
  },
  {
    name: "read_virtual_file",
    description:
      "Read a book file from the virtual directory, such as /library/<bookId>/toc.md, the translated Chinese chapter /library/<bookId>/chapters/0001.md, the original source chapter /library/<bookId>/source/0001.md for translation, or /library/<bookId>/glossary.json. For long files, read in chunks with offset + max_chars; response returns totalChars, truncated, hasMore and nextOffset (pass nextOffset as offset until null).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Virtual file path, e.g. /library/<bookId>/source/0001.md or /library/<bookId>/chapters/0001.md",
        },
        offset: {
          type: "integer",
          description: "Character offset to start reading from (0-based, default 0).",
        },
        max_chars: {
          type: "integer",
          description: "Maximum characters to return in this chunk (default 60000, max 200000).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "get_translation_job",
    description:
      "Get a book's model-translation job: readiness, image count, pendingImages, the shared glossary (per-book entries and path), ready-to-use translation prompt (including glossary usage, image-placeholder preservation, image-text translation/rebuild rules, and book/chapter title translation rules), progress, pending chapter indexes, current batch, chapter list with sourcePath/sourceTitle/status, and the table-of-contents titles with whether each title / book title has been translated to Chinese. For PDF books it also returns pdf: layout status, pageCount, translatedPdfFile / buildError, and pages with text blocks (blockId like p1-b0, source text, translated status/translation) for use with save_pdf_page_translation. Large chapter lists (toc/book.chapters), pendingImages and pdf.pages are paginated: pass offset/limit for chapters, image_offset/image_limit for pendingImages and page_offset/page_limit for pdf.pages; response includes total/offset/limit/hasMore/nextOffset and per-list pagination metadata.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id), e.g. 4cb8957b1778",
        },
        offset: {
          type: "integer",
          description: "Chapter list pagination offset for toc/book.chapters (default 0).",
        },
        limit: {
          type: "integer",
          description: "Maximum chapters/pages to return per list (default 100, max 500).",
        },
        image_offset: {
          type: "integer",
          description: "pendingImages pagination offset (default 0).",
        },
        image_limit: {
          type: "integer",
          description: "Maximum pendingImages to return (default 100, max 500).",
        },
        page_offset: {
          type: "integer",
          description: "PDF pages pagination offset for pdf.pages (default 0).",
        },
        page_limit: {
          type: "integer",
          description: "Maximum PDF pages to return (default 100, max 500).",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "get_glossary",
    description:
      "Get a book's shared glossary (persisted at /library/<bookId>/glossary.json, i.e. translations/<bookId>/glossary.json). Call before translating and follow every source→target mapping consistently across chapters and illustrations; parallel sub-agents share this glossary.",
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
    name: "update_glossary",
    description:
      "Add, update, remove or replace a book's shared glossary entries. Sources/targets are trimmed and entries are deduplicated by source (case-insensitive). Use this while translating to record important names/places/terms so parallel sub-agents and later chapters use the same Simplified Chinese terminology. Returns counts (added/updated/removed/unchanged/count) and the full updated entries.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        entries: {
          type: "array",
          description:
            "Entries to add or update (later duplicates of the same source win). Set remove: true with source only to remove a term.",
          items: {
            type: "object",
            properties: {
              source: {
                type: "string",
                description: "Original-language term or name (required, non-empty after trim).",
              },
              target: {
                type: "string",
                description: "Simplified Chinese translation (required unless remove: true).",
              },
              note: {
                type: "string",
                description: "Optional usage note.",
              },
              category: {
                type: "string",
                description: "Optional category, e.g. person, place, term.",
              },
              remove: {
                type: "boolean",
                description: "If true, remove this source term instead of adding/updating it.",
              },
            },
            required: ["source"],
          },
        },
        remove: {
          type: "array",
          description: "Optional list of source terms to remove.",
          items: { type: "string" },
        },
        replace: {
          type: "boolean",
          description:
            "If true, replace the whole glossary with the provided entries (default false = merge into existing glossary).",
        },
        baseline: {
          type: "object",
          description: "Opt in to conflict checks: for every changed or removed source, provide its previous entry from get_glossary, or null if it was absent. Unrelated changes merge. Incompatible with replace: true.",
          additionalProperties: {
            anyOf: [
              { type: "null" },
              {
                type: "object",
                properties: {
                  source: { type: "string" }, target: { type: "string" },
                  note: { type: "string" }, category: { type: "string" },
                },
                required: ["source", "target"],
              },
            ],
          },
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "plan_translation",
    description:
      "Server-side translation plan for a book: pending chapters with character/block/image counts, suggested parallel parts (split by ~60k chars unless 'parts' is given), the shared glossary (entries, path and instruction to call get_glossary/update_glossary) and dispatch instructions telling the caller to automatically spawn one sub-agent per part in parallel. Works fully over MCP for remote servers. Pass prompt: true to include the translation prompt and instructions.",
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
      "Server-side end-to-end verification of a translated book. Hard checks (issues): status=done, pendingChapters, tocTranslationRequired, titleZh/authorZh translation, pendingImages, non-Chinese chapter titles, PDF block counts vs layout.json, missing image placeholders, translated.pdf presence/size, and README.md/toc.md. Content-quality checks (warnings, never flip ok unless strict=true): per-chapter source/translation character coverage, CJK ratio / untranslated detection, Markdown heading/paragraph structure drift (PDF keeps hard block counts), missing Arabic numbers/percentages/years after normalization, missing glossary targets for source terms present in the source chapter, and image placeholder order. Returns existing fields plus quality, contentChecks (paged chapters with offset/limit), suspiciousChapters, missingNumbers and glossaryInconsistencies; works fully over remote MCP.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        strict: {
          type: "boolean",
          description:
            "When true, warnings also fail the verification (ok=false). Default false: warnings are reported but do not change ok.",
        },
        offset: {
          type: "integer",
          description:
            "Offset for contentChecks.chapters and pagination (default 0). Summary fields always cover all checked chapters.",
        },
        limit: {
          type: "integer",
          description:
            "Maximum per-chapter stats returned in contentChecks.chapters (default 100, max 500).",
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
      "List a book's extracted illustrations with translated/skipped status, workflow status/attempts/claimedBy/leaseExpiry, pendingImages, image workflow summary and the image translation prompt (including claim/save batch/caption/restore guidance). Paginated with offset/limit (response includes total, offset, limit, hasMore, nextOffset); pendingImages lists all pending names.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        offset: {
          type: "integer",
          description: "Pagination offset for images (0-based, default 0).",
        },
        limit: {
          type: "integer",
          description: "Maximum images to return (default 100, max 500).",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "get_book_image",
    description:
      "Return a book illustration directly as MCP image content together with a prompt. Feed the image to a multimodal model (do NOT use OCR tools): read all foreign text, translate it to Simplified Chinese, rebuild the image preserving layout/style, then submit the result with save_book_image / save_book_images (image_base64, svg, or caption mode for screenshots). Pass original: true to inspect the untouched backup at images/original/<name> (or use the image URL with ?variant=original).",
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
        original: {
          type: "boolean",
          description: "Return the original backup from images/original/<name> instead of the current image (default false).",
        },
      },
      required: ["bookId", "name"],
    },
  },
  {
    name: "save_book_image",
    description:
      "Save a rebuilt Chinese illustration for a book. Provide the rebuilt image as image_base64 (PNG/JPEG/WebP/GIF, e.g. from an image editing/generation tool) or as a complete SVG string (rendered server-side with Noto Sans SC). For screenshots/dialogs, use caption mode (mode: \"caption\" with caption_zh or caption): the original image is kept on top and a clean Chinese caption bar is rendered beneath (PNG/JPEG/WebP). The original image is backed up to images/original/ and the reader uses the rebuilt image. For images with no foreign text or already in Chinese, pass mark_skipped: true (or mode: \"skip\").",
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
        caption: {
          type: "string",
          description: "Chinese caption for caption mode (shorthand for mode: \"caption\" + caption_zh). Keeps the original image and renders a caption bar beneath.",
        },
        caption_zh: {
          type: "string",
          description: "Chinese caption text used with mode: \"caption\".",
        },
        mode: {
          type: "string",
          enum: ["rebuild", "caption", "skip"],
          description: "Processing mode: rebuild (default), caption (original image + Chinese caption bar) or skip.",
        },
        worker: {
          type: "string",
          description: "Optional worker/agent label recorded in workflow history and claims.",
        },
      },
      required: ["bookId", "name"],
    },
  },
  {
    name: "claim_book_images",
    description:
      "Lease up to 'count' pending book images (default 5, max 50) for a worker/agent without marking them done. Expired leases are reclaimed automatically. Returns claimed names, per-image prompt/URLs, lease expiry, remaining pending summary and next steps. book.json pendingImages is unchanged until images are actually saved. Use release_book_images for unfinished items and save_book_images to submit results.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        count: {
          type: "integer",
          description: "Number of pending images to claim (default 5, max 50).",
        },
        worker: {
          type: "string",
          description: "Worker/agent label recorded on the lease (default \"worker\").",
        },
        lease_seconds: {
          type: "integer",
          description: "Lease duration in seconds (default 1800, max 86400).",
        },
        include_prompt: {
          type: "boolean",
          description: "Include the full image translation prompt and workflow instructions in the response.",
        },
        includePrompt: {
          type: "boolean",
          description: "Alias for include_prompt.",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "release_book_images",
    description:
      "Release active image claims so pending images can be claimed by another worker. Provide names or all: true (optionally filter by worker/agent label). Claimed images are not marked done or skipped.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        names: {
          type: "array",
          items: { type: "string" },
          description: "Image file names to release.",
        },
        all: {
          type: "boolean",
          description: "Release all active claims (optionally only those held by worker).",
        },
        worker: {
          type: "string",
          description: "Only release claims held by this worker label.",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "save_book_images",
    description:
      "Batch save rebuilt/captioned/skipped illustrations for a book in one call. Each item supports name + image_base64, svg, mark_skipped/mode: \"skip\", or caption mode (caption or caption_zh, mode: \"caption\"). Saves run serially under the book lock with the same validation, backup to images/original/ and book.json update as save_book_image. Returns per-item ok/error, saved count and pendingImages summary; failed items never get marked translated/skipped so they stay pending for retry.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        worker: {
          type: "string",
          description: "Optional worker/agent label recorded in workflow history.",
        },
        items: {
          type: "array",
          description: "Batch items to save.",
          items: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description: "Image file name, e.g. img-0001.jpg.",
              },
              image_base64: {
                type: "string",
                description: "Rebuilt image bytes as base64 (data URL prefix allowed).",
              },
              svg: {
                type: "string",
                description: "Complete SVG recreation with Chinese text (Noto Sans SC, no external resources).",
              },
              mark_skipped: {
                type: "boolean",
                description: "Mark this image skipped without replacing it.",
              },
              caption: {
                type: "string",
                description: "Chinese caption text for caption mode.",
              },
              caption_zh: {
                type: "string",
                description: "Chinese caption text for caption mode (snake_case alias).",
              },
              mode: {
                type: "string",
                enum: ["rebuild", "caption", "skip"],
                description: "Processing mode for this item.",
              },
              worker: {
                type: "string",
                description: "Optional per-item worker label.",
              },
            },
            required: ["name"],
          },
        },
      },
      required: ["bookId", "items"],
    },
  },
  {
    name: "restore_book_images",
    description:
      "Roll back rebuilt images to their original backups in images/original/<name>, clear claims and update book.json (back to pending, or skipped when mark_skipped/as_skipped is true). Provide names or all: true. Fails clearly with per-item errors when an original backup is missing; history and workflow state are updated.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: {
          type: "string",
          description: "Book id (upload id).",
        },
        names: {
          type: "array",
          items: { type: "string" },
          description: "Image file names to restore from images/original/.",
        },
        all: {
          type: "boolean",
          description: "Restore every image that has an original backup (or was previously translated).",
        },
        mark_skipped: {
          type: "boolean",
          description: "After restoring, mark the images as skipped instead of pending.",
        },
        as_skipped: {
          type: "boolean",
          description: "Alias for mark_skipped.",
        },
        worker: {
          type: "string",
          description: "Optional worker/agent label recorded in workflow history.",
        },
      },
      required: ["bookId"],
    },
  },
  {
    name: "get_image_workflow",
    description:
      "Return the persistent per-book image workflow summary (translations/<bookId>/image-workflow.json): counts (total/pending/rebuilt/skipped/claimed/failed), active and expired claims, bounded pending names, recent errors/history, mode counts and workflow version/timestamp. book.json remains the source of truth for translated/skipped images.",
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
    name: "audit_book_images",
    description:
      "Audit a book's images and reconcile workflow state: reports pending/translated files missing, unreadable or zero-byte images, missing/present original backups for rebuilt images, translated/skipped overlap, invalid dimensions/size, stale or expired claims, and bounded pending names with recent errors.",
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
    name: "get_translation_chapter",
    description: "Read the current translated chapter (content is null if pending), its revision, and up to ten prior versions. Specify a revision to inspect a historical version. For long content, follow nextOffset and pass the same revision on subsequent reads. Pass currentRevision as expectedRevision when saving or rolling back.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: { type: "string", description: "Book id (upload id)." },
        chapter: { description: "1-based chapter index or chapter id." },
        revision: { type: "string", description: "Version to inspect; defaults to the current version." },
        offset: { type: "integer", description: "Character offset (default 0)." },
        max_chars: { type: "integer", description: "Maximum characters to return (default 60000, max 200000)." },
      },
      required: ["bookId", "chapter"],
    },
  },
  {
    name: "rollback_translation_chapter",
    description: "Restore an earlier translated chapter version using the standard save workflow. First use get_translation_chapter to inspect both versions. The current version must still match expectedRevision, and will be preserved in history.",
    inputSchema: {
      type: "object",
      properties: {
        bookId: { type: "string", description: "Book id (upload id)." },
        chapter: { description: "1-based chapter index or chapter id." },
        revision: { type: "string", description: "Archived revision to restore." },
        expectedRevision: { type: "string", description: "Current revision from get_translation_chapter." },
      },
      required: ["bookId", "chapter", "revision", "expectedRevision"],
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
        expectedRevision: {
          type: "string",
          description: "Opt in to conflict checks with currentRevision from get_translation_chapter. On conflict, inspect the current chapter before retrying.",
        },
      },
      required: ["bookId", "chapter", "title", "content"],
    },
  },
  {
    name: "save_translation_chapter_chunk",
    description:
      "Chunked variant of save_translation_chapter for VERY LONG chapters whose full payload is too large for a single call. Submit content pieces in order (chunk_index from 0 to total_chunks - 1); the first chunk must include the Simplified Chinese 'title'. Partial chunks are stored safely under the book directory and do not count as translated and do not satisfy verify_translation until all chunks arrive. The final chunk assembles all chunks and finalizes with the exact same logic as save_translation_chapter (image placeholder enforcement, title handling, progress/status update, PDF sync, webhook firing, temp chunk cleanup). Resending the same chunk_index overwrites that chunk (safe retry); send reset: true with chunk_index 0 to discard an in-progress save and start over. Returns receivedChunks (count), receivedChunkIndexes, totalChunks, nextChunkIndex (null when completed) and completed. Use ordinary save_translation_chapter for normal chapters.",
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
          description:
            "Simplified Chinese chapter title for the table of contents (required on the first chunk, chunk_index 0).",
        },
        chunk_index: {
          type: "integer",
          description: "0-based chunk index (0 .. total_chunks - 1). Submit chunks in order.",
        },
        total_chunks: {
          type: "integer",
          description: "Total number of chunks for this chapter (integer 1..1000, same for every chunk).",
        },
        content: {
          type: "string",
          description:
            "This chunk's translated Chinese Markdown text. Chunks are concatenated in order without adding separators.",
        },
        reset: {
          type: "boolean",
          description:
            "If true, discard any in-progress chunks for this chapter and restart from chunk_index 0 (default false).",
        },
        expectedRevision: {
          type: "string",
          description: "Opt in to conflict checks with currentRevision from get_translation_chapter. Send the same value on every chunk.",
        },
        editId: {
          type: "string",
          description: "For revision-checked edits, use the editId returned by the first chunk on all later chunks and retries. You may provide your own unique editId on chunk 0 for retrying the first call.",
        },
      },
      required: ["bookId", "chapter", "chunk_index", "total_chunks", "content"],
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
      "Get a download URL and summary for a full ZIP backup of the Shuyi workspace (manifest.json + translations/**; pass includeUploads: true to also include uploads/** and uploads.json metadata). The ZIP is downloaded over HTTP. To restore a backup, upload the ZIP with upload_file or the chunked upload workflow and call restore_backup (or POST it to /api/backup/restore).",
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
  {
    name: "restore_backup",
    description:
      "Restore a Shuyi workspace backup ZIP that is already stored in uploads. Pass uploadId as the upload id, stored file name, or original file name returned by upload_file, finish_upload, or list_uploads (do not send ZIP bytes in this call; upload the ZIP first). The archive is staged and validated in a temporary directory (manifest.json, translations/<12-hex bookId>/book.json, uploads/**, uploads.json, CRC32, size limits and path safety) before anything is applied. conflict 'skip' (default) keeps existing books/uploads and reports them as skipped; 'overwrite' atomically swaps existing book folders with rollback and overwrites existing uploads. Unrelated books and uploads are never deleted. Returns the same summary as POST /api/backup/restore.",
    inputSchema: {
      type: "object",
      properties: {
        uploadId: {
          type: "string",
          description: "Upload id, stored file name, or original file name of the backup ZIP (from upload_file, finish_upload, or list_uploads).",
        },
        filename: {
          type: "string",
          description: "Optional alias for uploadId (original file name or stored file name).",
        },
        conflict: {
          type: "string",
          enum: ["skip", "overwrite"],
          description: "Conflict policy for existing books/uploads (default skip).",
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

const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 500;

function toInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return Math.floor(numeric);
  }
  return undefined;
}

/** Strict integer parsing (rejects decimals / non-numeric strings). */
function toExactInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const numeric = Number(value.trim());
    if (Number.isSafeInteger(numeric)) return numeric;
  }
  return undefined;
}

function parsePaging(
  args: Record<string, unknown>,
  offsetKey = "offset",
  limitKey = "limit",
  options: { defaultLimit?: number; maxLimit?: number } = {},
): { offset: number; limit: number } {
  const defaultLimit = options.defaultLimit ?? DEFAULT_PAGE_LIMIT;
  const maxLimit = options.maxLimit ?? MAX_PAGE_LIMIT;
  const rawOffset = toInteger(args[offsetKey]);
  const rawLimit = toInteger(args[limitKey]);
  const offset = rawOffset !== undefined && rawOffset > 0 ? rawOffset : 0;
  const limit =
    rawLimit !== undefined && rawLimit > 0
      ? Math.min(maxLimit, rawLimit)
      : Math.min(maxLimit, defaultLimit);
  return { offset, limit };
}

function paginationMeta(total: number, offset: number, limit: number) {
  const hasMore = offset < total && offset + limit < total;
  return {
    total,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? offset + limit : null,
  };
}

function paginateItems<T>(items: T[], offset: number, limit: number) {
  const page = items.slice(offset, offset + limit);
  return {
    items: page,
    returned: page.length,
    ...paginationMeta(items.length, offset, limit),
  };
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
  variant?: "translated" | "original";
  original?: boolean;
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
            ...(image.variant ? { variant: image.variant } : {}),
            ...(image.original !== undefined ? { original: image.original } : {}),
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

type ToolTranslationSummary = {
  ready: boolean;
  processing?: boolean;
  bookPath: string;
  chapters?: number;
  tocPath?: string;
  message: string;
  error?: string;
};

/**
 * Preprocess an uploaded EPUB/PDF/MOBI book the same way for upload_file and
 * finish_upload. waitForProcessing=true keeps upload_file's synchronous
 * behavior (errors returned in translation.error); false starts translateBook
 * in the background like POST /api/upload and returns processing: true.
 */
async function prepareUploadedBook(
  record: UploadRecord,
  options: { waitForProcessing: boolean },
): Promise<ToolTranslationSummary | undefined> {
  if (!isTranslatableExtension(record.extension)) return undefined;
  if (!options.waitForProcessing) {
    void translateBook(record.id).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!/deleted/i.test(message)) {
        console.error("[mcp] preprocess failed", record.id, error);
      }
    });
    return {
      ready: false,
      processing: true,
      bookPath: `/library/${record.id}`,
      message:
        "File uploaded; book preprocessing is running in the background. Poll GET /api/books/<bookId> (book.preprocess stage/label/progress and book.status/message) or call get_translation_job (waits for preprocessing and reports errors) until preprocessing completes.",
    };
  }
  try {
    // Preprocess synchronously so the uploaded book is fully prepared
    // (source chapters, cover, toc.md, README.md) before returning.
    const book = await translateBook(record.id);
    return {
      ready: true,
      bookPath: `/library/${record.id}`,
      chapters: book.chapters.length,
      tocPath: `/library/${record.id}/toc.md`,
      message:
        "Book parsed and prepared. Call get_translation_job to get the chapter list, then translate and save chapters via MCP.",
    };
  } catch (error) {
    console.error("[mcp] preprocess failed", record.id, error);
    return {
      ready: false,
      bookPath: `/library/${record.id}`,
      message: "File uploaded, but preprocessing failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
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
      const translation = await prepareUploadedBook(record, { waitForProcessing: true });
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

    case "begin_upload": {
      const filename = String(args.filename ?? "").trim();
      if (!filename) {
        return textContent("Error: 'filename' is required", true);
      }
      if (args.total_chunks === undefined || args.total_chunks === null) {
        return textContent("Error: 'total_chunks' is required", true);
      }
      const totalChunks = toExactInteger(args.total_chunks);
      if (totalChunks === undefined) {
        return textContent(
          `Error: 'total_chunks' must be an integer between 1 and ${MAX_UPLOAD_CHUNKS}`,
          true,
        );
      }
      let sizeBytes: number | undefined;
      if (args.size_bytes !== undefined && args.size_bytes !== null) {
        sizeBytes = toExactInteger(args.size_bytes);
        if (sizeBytes === undefined) {
          return textContent("Error: 'size_bytes' must be a non-negative integer", true);
        }
      }
      const result = await beginUploadSession({
        filename,
        totalChunks,
        mime: typeof args.mime_type === "string" ? args.mime_type : undefined,
        sizeBytes,
      });
      return textContent(JSON.stringify({ ok: true, ...result }, null, 2));
    }

    case "upload_file_chunk": {
      const uploadId = String(args.uploadId ?? "").trim();
      if (!uploadId) {
        return textContent("Error: 'uploadId' is required", true);
      }
      if (args.chunk_index === undefined || args.chunk_index === null) {
        return textContent("Error: 'chunk_index' is required (0-based integer)", true);
      }
      const chunkIndex = toExactInteger(args.chunk_index);
      if (chunkIndex === undefined) {
        return textContent("Error: 'chunk_index' must be a non-negative integer", true);
      }
      let totalChunks: number | undefined;
      if (args.total_chunks !== undefined && args.total_chunks !== null) {
        totalChunks = toExactInteger(args.total_chunks);
        if (totalChunks === undefined) {
          return textContent(
            `Error: 'total_chunks' must be an integer between 1 and ${MAX_UPLOAD_CHUNKS}`,
            true,
          );
        }
      }
      const data = decodeUploadChunkPayload({
        content_base64: args.content_base64,
        content: args.content,
      });
      const result = await uploadSessionChunk({
        uploadId,
        chunkIndex,
        totalChunks,
        data,
      });
      return textContent(JSON.stringify({ ok: true, ...result }, null, 2));
    }

    case "finish_upload": {
      const uploadId = String(args.uploadId ?? "").trim();
      if (!uploadId) {
        return textContent("Error: 'uploadId' is required", true);
      }
      const { record } = await finishUploadSession(uploadId);
      const waitForProcessing =
        args.wait_for_processing !== false && args.async !== true;
      const translation = await prepareUploadedBook(record, { waitForProcessing });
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

    case "abort_upload": {
      const uploadId = String(args.uploadId ?? "").trim();
      if (!uploadId) {
        return textContent("Error: 'uploadId' is required", true);
      }
      const result = await abortUploadSession(uploadId);
      return textContent(JSON.stringify({ ok: true, ...result }, null, 2));
    }

    case "list_uploads": {
      const files = await listUploads();
      const { offset, limit } = parsePaging(args);
      const page = paginateItems(files, offset, limit);
      return textContent(
        JSON.stringify(
          {
            ok: true,
            count: files.length,
            total: page.total,
            offset: page.offset,
            limit: page.limit,
            returned: page.returned,
            hasMore: page.hasMore,
            nextOffset: page.nextOffset,
            files: page.items.map((f) => withUrl(f, request)),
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
      const { offset, limit } = parsePaging(args);
      const result = await listVfs(vfsPath);
      const page = paginateItems(result.entries, offset, limit);
      return textContent(
        JSON.stringify(
          {
            ok: true,
            path: result.path,
            entries: page.items,
            total: page.total,
            offset: page.offset,
            limit: page.limit,
            returned: page.returned,
            hasMore: page.hasMore,
            nextOffset: page.nextOffset,
          },
          null,
          2,
        ),
      );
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
      const rawOffset = toInteger(args.offset);
      const offset = rawOffset !== undefined && rawOffset > 0 ? rawOffset : 0;
      const rawMaxChars = toInteger(args.max_chars);
      const maxChars =
        rawMaxChars !== undefined ? Math.max(1, Math.min(200000, rawMaxChars)) : 60000;
      const totalChars = file.content.length;
      const content = file.content.slice(offset, offset + maxChars);
      const end = offset + content.length;
      const hasMore = end < totalChars;
      const nextOffset = hasMore ? end : null;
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
            offset,
            maxChars,
            returnedChars: content.length,
            truncated: hasMore,
            totalChars,
            hasMore,
            nextOffset,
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
      const chapterPaging = parsePaging(args);
      const imagePaging = parsePaging(args, "image_offset", "image_limit");
      const pagePaging = parsePaging(args, "page_offset", "page_limit");
      const job = await getTranslationJob(bookId);
      const { pdf: jobPdf, ...jobRest } = job;
      const chapterPage = paginateItems(job.toc, chapterPaging.offset, chapterPaging.limit);
      const chapterRecords = job.book.chapters.slice(
        chapterPaging.offset,
        chapterPaging.offset + chapterPaging.limit,
      );
      const imagePage = paginateItems(
        job.pendingImages ?? [],
        imagePaging.offset,
        imagePaging.limit,
      );
      const pdf = jobPdf
        ? {
            ...jobPdf,
            pages: jobPdf.pages.slice(
              pagePaging.offset,
              pagePaging.offset + pagePaging.limit,
            ),
            pagination: paginationMeta(jobPdf.pages.length, pagePaging.offset, pagePaging.limit),
          }
        : undefined;
      return textContent(
        JSON.stringify(
          {
            ok: true,
            ...jobRest,
            book: { ...job.book, chapters: chapterRecords },
            ...(pdf ? { pdf } : {}),
            toc: chapterPage.items,
            pendingImages: imagePage.items,
            pendingImagesTotal: imagePage.total,
            pendingImagesPagination: paginationMeta(
              imagePage.total,
              imagePaging.offset,
              imagePaging.limit,
            ),
            pagination: {
              chapters: paginationMeta(job.toc.length, chapterPaging.offset, chapterPaging.limit),
              pendingImages: paginationMeta(
                imagePage.total,
                imagePaging.offset,
                imagePaging.limit,
              ),
              ...(jobPdf
                ? {
                    pdfPages: paginationMeta(
                      jobPdf.pages.length,
                      pagePaging.offset,
                      pagePaging.limit,
                    ),
                  }
                : {}),
            },
            total: chapterPage.total,
            offset: chapterPage.offset,
            limit: chapterPage.limit,
            returned: chapterPage.returned,
            hasMore: chapterPage.hasMore,
            nextOffset: chapterPage.nextOffset,
          },
          null,
          2,
        ),
      );
    }

    case "get_glossary": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await getBookGlossary(bookId);
      return textContent(JSON.stringify({ ok: true, ...result }, null, 2));
    }

    case "update_glossary": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await updateBookGlossary({
        bookId,
        entries: args.entries as GlossaryInputEntry[] | undefined,
        remove: args.remove as unknown[] | undefined,
        replace: args.replace === true,
        baseline: args.baseline as Record<string, GlossaryEntry | null> | undefined,
      });
      return textContent(JSON.stringify({ ok: true, ...result }, null, 2));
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
      const result = await verifyBookTranslation(bookId, {
        strict: args.strict === true,
        ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
      });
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
      const { offset, limit } = parsePaging(args);
      const result = await listBookImages(bookId);
      const page = paginateItems(result.images, offset, limit);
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
            images: page.items,
            total: page.total,
            offset: page.offset,
            limit: page.limit,
            returned: page.returned,
            hasMore: page.hasMore,
            nextOffset: page.nextOffset,
            workflow: result.workflow,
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
      const image = await getBookImage(bookId, name, { original: args.original === true });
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
        markSkipped: args.mark_skipped === true || args.mode === "skip",
        caption: typeof args.caption === "string" ? args.caption : undefined,
        captionZh: typeof args.caption_zh === "string" ? args.caption_zh : undefined,
        mode: typeof args.mode === "string" ? args.mode : undefined,
        worker: typeof args.worker === "string" ? args.worker : undefined,
      });
      return textContent(
        JSON.stringify(
          {
            ok: true,
            bookId: result.book.id,
            image: result.image,
            mode: result.mode,
            imagesTranslated: (result.book.translatedImages ?? []).length,
            imagesSkipped: (result.book.skippedImages ?? []).length,
            pendingImages: result.pendingImages,
          },
          null,
          2,
        ),
      );
    }

    case "claim_book_images": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await claimBookImages({
        bookId,
        count: typeof args.count === "number" ? args.count : undefined,
        worker: typeof args.worker === "string" ? args.worker : undefined,
        leaseSeconds:
          typeof args.lease_seconds === "number"
            ? args.lease_seconds
            : typeof args.leaseSeconds === "number"
              ? args.leaseSeconds
              : undefined,
        includePrompt: args.include_prompt === true || args.includePrompt === true,
      });
      return textContent(JSON.stringify(result, null, 2));
    }

    case "release_book_images": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const names = Array.isArray(args.names)
        ? args.names.map((name) => String(name ?? ""))
        : typeof args.names === "string"
          ? [args.names]
          : undefined;
      const result = await releaseBookImages({
        bookId,
        names,
        all: args.all === true,
        worker: typeof args.worker === "string" ? args.worker : undefined,
      });
      return textContent(JSON.stringify(result, null, 2));
    }

    case "save_book_images": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      if (!Array.isArray(args.items) || args.items.length === 0) {
        return textContent("Error: 'items' must be a non-empty array", true);
      }
      const items = args.items.map((raw: unknown) => {
        const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        return {
          name: typeof item.name === "string" ? item.name : "",
          imageBase64:
            typeof item.image_base64 === "string"
              ? item.image_base64
              : typeof item.imageBase64 === "string"
                ? item.imageBase64
                : undefined,
          svg: typeof item.svg === "string" ? item.svg : undefined,
          markSkipped: item.mark_skipped === true || item.markSkipped === true || item.mode === "skip",
          caption: typeof item.caption === "string" ? item.caption : undefined,
          captionZh:
            typeof item.caption_zh === "string"
              ? item.caption_zh
              : typeof item.captionZh === "string"
                ? item.captionZh
                : undefined,
          mode: typeof item.mode === "string" ? item.mode : undefined,
          worker: typeof item.worker === "string" ? item.worker : undefined,
        };
      });
      const result = await saveBookImages({
        bookId,
        items,
        worker: typeof args.worker === "string" ? args.worker : undefined,
      });
      return textContent(JSON.stringify(result, null, 2));
    }

    case "restore_book_images": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const names = Array.isArray(args.names)
        ? args.names.map((name) => String(name ?? ""))
        : typeof args.names === "string"
          ? [args.names]
          : undefined;
      const result = await restoreBookImages({
        bookId,
        names,
        all: args.all === true,
        asSkipped:
          args.as_skipped === true || args.mark_skipped === true || args.asSkipped === true,
        worker: typeof args.worker === "string" ? args.worker : undefined,
      });
      return textContent(JSON.stringify(result, null, 2), result.ok === false);
    }

    case "get_image_workflow": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await getImageWorkflow(bookId);
      return textContent(JSON.stringify(result, null, 2));
    }

    case "audit_book_images": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const result = await auditBookImages(bookId);
      return textContent(JSON.stringify(result, null, 2));
    }

    case "get_translation_chapter": {
      const result = await getTranslationChapter(
        String(args.bookId ?? "").trim(),
        (args.chapter as number | string | undefined) ?? "",
        args.revision === undefined ? undefined : String(args.revision),
      );
      const offset = Math.max(0, toInteger(args.offset) ?? 0);
      const maxChars = Math.max(1, Math.min(200000, toInteger(args.max_chars) ?? 60000));
      const content = result.version.content?.slice(offset, offset + maxChars) ?? null;
      const totalChars = result.version.content?.length ?? 0;
      const end = offset + (content?.length ?? 0);
      return textContent(JSON.stringify({
        ok: true, ...result, version: { ...result.version, content },
        offset, totalChars, nextOffset: end < totalChars ? end : null,
      }, null, 2));
    }

    case "rollback_translation_chapter": {
      const result = await rollbackTranslationChapter({
        bookId: String(args.bookId ?? "").trim(),
        chapter: (args.chapter as number | string | undefined) ?? "",
        revision: typeof args.revision === "string" ? args.revision : "",
        expectedRevision: args.expectedRevision as string,
      });
      return textContent(JSON.stringify({ ok: true, ...result }, null, 2));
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
        expectedRevision: args.expectedRevision as string | undefined,
      });
      return textContent(
        JSON.stringify(
          {
            ok: true,
            book: result.book,
            chapter: result.chapter,
            revision: result.revision,
            nextBatch: result.nextBatch,
          },
          null,
          2,
        ),
      );
    }

    case "save_translation_chapter_chunk": {
      const bookId = String(args.bookId ?? "").trim();
      if (!bookId) return textContent("Error: 'bookId' is required", true);
      const content = typeof args.content === "string" ? args.content : "";
      if (!content) return textContent("Error: 'content' is required", true);
      const result = await saveTranslationChapterChunk({
        bookId,
        chapter: (args.chapter as number | string | undefined) ?? "",
        title: typeof args.title === "string" ? args.title : undefined,
        chunkIndex: toInteger(args.chunk_index) ?? Number.NaN,
        totalChunks: toInteger(args.total_chunks) ?? Number.NaN,
        content,
        reset: args.reset === true,
        expectedRevision: args.expectedRevision as string | undefined,
        editId: args.editId as string | undefined,
      });
      return textContent(JSON.stringify({ ok: true, ...result }, null, 2));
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

    case "restore_backup": {
      const ref = String(args.uploadId ?? args.filename ?? "").trim();
      if (!ref) {
        return textContent(
          "Error: 'uploadId' is required (upload the backup ZIP first with upload_file or the chunked upload workflow)",
          true,
        );
      }
      let conflict;
      try {
        conflict = normalizeRestoreConflict(args.conflict);
      } catch (error) {
        return textContent(
          `Error: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
      const record = await resolveUpload(ref);
      if (!record) return textContent(`Error: upload not found: ${ref}`, true);
      try {
        const summary = await restoreBackupArchive(uploadFilePath(record), { conflict });
        return textContent(JSON.stringify(summary, null, 2));
      } catch (error) {
        return textContent(
          `Error: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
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
        "Shuyi (书译) MCP server. Use upload_file to store a small file in one request (UTF-8 text via content or binary via content_base64), list_uploads to browse uploads, get_upload to read extracted text or images, and delete_upload to remove a file. For large files (e.g. large EPUB/PDF/MOBI up to the upload limit), do NOT send the whole file as one base64 JSON payload; use the chunked/resumable workflow begin_upload -> upload_file_chunk -> finish_upload instead (or abort_upload to discard an incomplete session). Each chunk carries at most 16 MB raw bytes (4 MB recommended; base64 is encoded per chunk via content_base64, or text via content), chunks may arrive out of order, resending the same chunk_index overwrites it idempotently, total_chunks/chunk_index are validated, all chunks are required before finish_upload assembles the file, and the total obeys the upload limit (1 GB by default). Incomplete sessions live under UPLOADS_DIR/.mcp-uploads/<uploadId>/ and never appear in list_uploads; they are cleaned up on finish/abort/failure or after 24h of inactivity. Uploading an EPUB, PDF or MOBI book automatically preprocesses it into translation chapters; upload_file and finish_upload wait for preprocessing by default and return translation metadata, while finish_upload accepts wait_for_processing: false (or async: true) to return immediately with translation.processing: true and translation.bookPath (then poll GET /api/books/<bookId> for book.preprocess stage/label/progress and book.status/message, or call get_translation_job, which waits for preprocessing and surfaces preprocessing errors). Use list_virtual_files and read_virtual_file to browse books under /library (source/ holds original chapters, chapters/ holds translated Chinese, images/ holds extracted illustrations, glossary.json holds the shared terminology). Large list responses (list_uploads, list_virtual_files, get_translation_job, list_book_images) are paginated: pass offset/limit and follow nextOffset while hasMore is true. Long files should be read in chunks with read_virtual_file's offset + max_chars; responses include totalChars, truncated, hasMore and nextOffset. For model translation jobs, call get_translation_job first and follow its 'prompt' and 'instructions': call get_glossary before translating and follow its source→target terminology consistently, record important new names/terms with update_glossary so parallel sub-agents share them, read source chapters with read_virtual_file (reading subsequent chunks via offset until nextOffset is null), translate the whole book into Simplified Chinese, preserve every image placeholder such as ![caption](../images/img-0001.jpg) with the image path unchanged, and write translations back with save_translation_chapter (always include the Simplified Chinese chapter title as 'title'). For very long chapters whose full payload is too large, use save_translation_chapter_chunk with chunk_index/total_chunks instead; partial chunks do not count as translated until all chunks arrive and the final chunk finalizes exactly like save_translation_chapter. For illustrations, use the resumable, auditable image workflow: call claim_book_images (count, worker, lease_seconds, include_prompt) to lease pending images without marking them done; expired leases are automatically reclaimable, and release_book_images returns unfinished names. Call get_book_image (or read_virtual_file on /library/<bookId>/images/<name>) to receive an image directly as MCP image content with a prompt (pass original: true to inspect the untouched backup; do NOT use OCR tools). For images with foreign text, translate it to Simplified Chinese and rebuild preserving layout/style with an image editing/generation tool or a complete SVG (Noto Sans SC, no external resources); for screenshots/dialogs, use caption mode (mode: 'caption' with caption_zh or caption) so the original stays on top with a clean Chinese caption bar beneath. Submit one image with save_book_image or multiple results in one locked batch with save_book_images (items with name + image_base64 / svg / caption / mark_skipped; per-item ok/error; partial failures never mark failed images done; responses include pendingImages summary). Mark images without foreign text or already in Chinese with mark_skipped: true or mode: 'skip'. Inspect progress, leases and recent errors with get_image_workflow and audit_book_images (missing/unreadable/zero-byte files, missing backups, overlaps, invalid dimensions, stale claims), and roll back accidental changes with restore_book_images (from images/original/, optional mark_skipped). Image URLs support ?variant=original for the backup and ?thumb=1&w=360 (64..960) for cached thumbnails. Also translate the book title (titleZh), author name(s) (authorZh) and every chapter title into Simplified Chinese with update_translation_titles so toc.md, README.md and the UI are fully Chinese. For PDF books, the wrapper persists PDF layout blocks (layout.json) and rebuilds a layout-preserving translated.pdf after chapter saves; keep the same paragraph/heading count and order as the source chapter, or call save_pdf_page_translation with { bookId, page?, blocks: [{ blockId, text }] } (block ids such as p1-b0 from get_translation_job.pdf.pages) to place translations precisely. For books with many chapters, call plan_translation and automatically dispatch multiple sub-agents in parallel (one sub-agent per suggested part, each translating only its assigned chapters via read_virtual_file + save_translation_chapter), then merge titles/images and verify. Use plan_translation for a server-side pending-chapter plan with block/image counts, glossary guidance and dispatch instructions, get_pdf_chapter_blocks for per-chapter PDF block counts, and verify_translation for server-side end-to-end verification (hard checks plus content-quality warnings for coverage/CJK ratio, Markdown structure, missing normalized numbers, missing glossary targets and image placeholder order; strict=true fails on warnings), export_book for Markdown/JSON/ZIP download URLs, and create_backup for a full workspace backup ZIP download URL. To restore a backup, upload the backup ZIP (upload_file or chunked begin_upload -> upload_file_chunk -> finish_upload) and call restore_backup with uploadId (id, stored name, or file name from list_uploads) and conflict 'skip' (default; keeps existing books/uploads and reports them as skipped) or 'overwrite' (atomic book swap with rollback, overwrites existing uploads; unrelated data is never deleted). The same restore is available over HTTP as POST /api/backup/restore with multipart field 'file', raw application/zip, or JSON { uploadId, conflict }. API upload endpoint: POST /api/upload (multipart field 'file' or JSON content/content_base64); MCP chunked upload: begin_upload -> upload_file_chunk -> finish_upload (abort with abort_upload).",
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
      if (error instanceof EditConflict) {
        return jsonRpcResult(id, textContent(JSON.stringify({
          ok: false, error: error.message, code: error.code, ...error.details,
        }), true));
      }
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
