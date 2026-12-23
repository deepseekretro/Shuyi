import type { APIRoute } from "astro";
import { translateBook } from "@/lib/translations";
import {
  MAX_UPLOAD_BYTES,
  isTranslatableExtension,
  saveUpload,
} from "@/lib/uploads";

export const prerender = false;

function errorResponse(message: string, status = 400) {
  return Response.json({ ok: false, error: message }, { status });
}

export const POST: APIRoute = async ({ request }) => {
  try {
    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > MAX_UPLOAD_BYTES + 1024 * 1024) {
      return errorResponse(
        `File too large: max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB`,
        413,
      );
    }

    const contentType = request.headers.get("content-type") || "";
    let filename = "";
    let data: Buffer | null = null;
    let mime: string | undefined;

    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("file");
      if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") {
        return errorResponse("Missing multipart field: file");
      }
      const blob = file as File;
      filename = String(form.get("filename") || blob.name || "file");
      mime = blob.type || undefined;
      data = Buffer.from(await blob.arrayBuffer());
    } else if (contentType.includes("application/json")) {
      const body = (await request.json().catch(() => null)) as
        | {
            filename?: string;
            name?: string;
            content?: string;
            content_base64?: string;
            mime?: string;
            mime_type?: string;
          }
        | null;
      if (!body) return errorResponse("Invalid JSON body");
      filename = String(body.filename || body.name || "file");
      mime = body.mime || body.mime_type || undefined;
      if (typeof body.content_base64 === "string") {
        const b64 = body.content_base64.replace(/^data:[^;]+;base64,/, "");
        data = Buffer.from(b64, "base64");
      } else if (typeof body.content === "string") {
        data = Buffer.from(body.content, "utf8");
      } else {
        return errorResponse("Provide multipart field 'file', or JSON 'content' / 'content_base64'");
      }
    } else {
      return errorResponse(
        "Unsupported Content-Type. Use multipart/form-data (field 'file') or application/json",
        415,
      );
    }

    if (!data || data.length === 0) {
      return errorResponse("Uploaded file is empty");
    }
    if (data.length > MAX_UPLOAD_BYTES) {
      return errorResponse(
        `File too large: max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB`,
        413,
      );
    }

    const record = await saveUpload({ filename, data, mime });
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
        // Preprocess synchronously: parse EPUB/PDF/MOBI, extract cover, write
        // source/*.md, book.json, toc.md and README.md before responding so
        // MCP clients only need to translate.
        const book = await translateBook(record.id);
        translation = {
          ready: true,
          bookPath: `/library/${record.id}`,
          chapters: book.chapters.length,
          tocPath: `/library/${record.id}/toc.md`,
          message: `原文已解析并生成 ${book.chapters.length} 个章节，可通过 MCP 直接开始翻译`,
        };
      } catch (error) {
        console.error("[upload] preprocess failed", record.id, error);
        translation = {
          ready: false,
          bookPath: `/library/${record.id}`,
          message: "文件已上传，但原文解析失败",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return Response.json(
      {
        ok: true,
        file: record,
        url: `/api/uploads/${encodeURIComponent(record.storedName)}`,
        translation,
        mcp: {
          endpoint: "/api/mcp",
          tools: [
            "upload_file",
            "list_uploads",
            "get_upload",
            "delete_upload",
            "list_virtual_files",
            "read_virtual_file",
            "get_translation_job",
            "save_translation_chapter",
            "save_pdf_page_translation",
            "update_translation_titles",
          ],
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : String(error));
  }
};
