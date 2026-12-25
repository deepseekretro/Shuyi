import type { APIRoute } from "astro";
import { attachmentDisposition, safeDownloadName, streamFileResponse } from "@/lib/archive-files";
import { exportBookEpub } from "@/lib/epub-export";
import {
  BookExportError,
  buildBookExportJson,
  exportBookZip,
  loadBookExportData,
  normalizeExportFormat,
  renderBookMarkdown,
  type BookExportFormat,
} from "@/lib/export";

export const prerender = false;

const FORMAT_HEADERS: Record<
  BookExportFormat,
  { contentType: string; extension: string }
> = {
  md: { contentType: "text/markdown; charset=utf-8", extension: "md" },
  json: { contentType: "application/json; charset=utf-8", extension: "json" },
  zip: { contentType: "application/zip", extension: "zip" },
  epub: { contentType: "application/epub+zip", extension: "epub" },
};

function errorResponse(error: unknown, head: boolean, format?: BookExportFormat): Response {
  if (error instanceof BookExportError) {
    return new Response(
      head ? null : JSON.stringify({ ok: false, code: error.code, error: error.message }),
      {
        status: error.status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
    );
  }
  if (format === "epub") console.error("[epub export]", error);
  return new Response(
    head ? null : JSON.stringify({
      ok: false,
      error: format === "epub" ? "EPUB 导出失败，请稍后重试。" : error instanceof Error ? error.message : "Failed to export book",
    }),
    { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" } },
  );
}

async function handleExport({ params, request }: Parameters<APIRoute>[0], head: boolean): Promise<Response> {
  const bookId = String(params.id ?? "");
  let format: BookExportFormat | undefined;
  try {
    format = normalizeExportFormat(new URL(request.url).searchParams.get("format"));
    const headers = FORMAT_HEADERS[format];
    const downloadHeaders = (fileName: string) => ({
      "Content-Type": headers.contentType,
      "Content-Disposition": attachmentDisposition(fileName, `book-${bookId}.${headers.extension}`),
      "Cache-Control": "no-store",
    });

    if (format === "zip" || format === "epub") {
      const archive = await (format === "zip" ? exportBookZip(bookId) : exportBookEpub(bookId));
      const responseHeaders = downloadHeaders(archive.fileName);
      if (!head) return await streamFileResponse(archive.filePath, archive.cleanup, responseHeaders);
      await archive.cleanup();
      return new Response(null, {
        headers: { ...responseHeaders, "Content-Length": String(archive.size) },
      });
    }

    const data = await loadBookExportData(bookId);
    const title = safeDownloadName(data.book.titleZh || data.book.title, `book-${bookId}`);
    const content =
      format === "md"
        ? renderBookMarkdown(data)
        : `${JSON.stringify(buildBookExportJson(data), null, 2)}\n`;
    const body = Buffer.from(content, "utf8");
    return new Response(head ? null : body, {
      headers: {
        ...downloadHeaders(`${title}.${headers.extension}`),
        "Content-Length": String(body.length),
      },
    });
  } catch (error) {
    return errorResponse(error, head, format);
  }
}

export const GET: APIRoute = (context) => handleExport(context, false);
export const HEAD: APIRoute = (context) => handleExport(context, true);
