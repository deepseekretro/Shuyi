import type { APIRoute } from "astro";
import fs from "node:fs/promises";
import { UploadTooLargeError, streamMultipartFile } from "@/lib/multipart";
import { queueBookTranslation } from "@/lib/translations";
import {
  MAX_UPLOAD_BYTES,
  formatUploadLimit,
  isTranslatableExtension,
  saveUpload,
  saveUploadFromPath,
  type UploadRecord,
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
        `File too large: max ${formatUploadLimit()}`,
        413,
      );
    }

    const contentType = request.headers.get("content-type") || "";
    let record: UploadRecord;

    if (contentType.includes("multipart/form-data")) {
      let streamed;
      try {
        streamed = await streamMultipartFile(request);
      } catch (error) {
        if (error instanceof UploadTooLargeError) {
          return errorResponse(error.message, 413);
        }
        throw error;
      }
      try {
        record = await saveUploadFromPath({
          filename: streamed.filename || streamed.fields.filename || "file",
          tempPath: streamed.tempPath,
          size: streamed.size,
          mime: streamed.mime,
        });
      } catch (error) {
        await fs.unlink(streamed.tempPath).catch(() => undefined);
        throw error;
      }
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
      const filename = String(body.filename || body.name || "file");
      const mime = body.mime || body.mime_type || undefined;
      let data: Buffer;
      if (typeof body.content_base64 === "string") {
        const b64 = body.content_base64.replace(/^data:[^;]+;base64,/, "");
        data = Buffer.from(b64, "base64");
      } else if (typeof body.content === "string") {
        data = Buffer.from(body.content, "utf8");
      } else {
        return errorResponse("Provide multipart field 'file', or JSON 'content' / 'content_base64'");
      }
      if (data.length === 0) {
        return errorResponse("Uploaded file is empty");
      }
      if (data.length > MAX_UPLOAD_BYTES) {
        return errorResponse(
          `File too large: max ${formatUploadLimit()}`,
          413,
        );
      }
      record = await saveUpload({ filename, data, mime });
    } else {
      return errorResponse(
        "Unsupported Content-Type. Use multipart/form-data (field 'file') or application/json",
        415,
      );
    }

    const translatable = isTranslatableExtension(record.extension);
    let translation:
      | {
          ready: boolean;
          processing?: boolean;
          bookPath: string;
          chapters?: number;
          tocPath?: string;
          message: string;
          error?: string;
        }
      | undefined;
    if (translatable) {
      // Preprocess in the background so large EPUB/PDF/MOBI uploads do not
      // hold the HTTP request open. The frontend polls GET /api/books/[id]
      // and reads book.preprocess for stage/progress updates.
      try {
        const queued = await queueBookTranslation(record.id);
        void queued.result.catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          if (!/deleted/i.test(message)) {
            console.error("[upload] preprocess failed", record.id, error);
          }
        });
        translation = {
          ready: false,
          processing: true,
          bookPath: `/library/${record.id}`,
          message: "文件已上传，正在后台解析原文…",
        };
      } catch (error) {
        console.error("[upload] could not queue preprocessing", record.id, error);
        translation = {
          ready: false,
          processing: false,
          bookPath: `/library/${record.id}`,
          message: "文件已上传，但后台解析任务入队失败，请重试",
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
            "begin_upload",
            "upload_file_chunk",
            "finish_upload",
            "abort_upload",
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
