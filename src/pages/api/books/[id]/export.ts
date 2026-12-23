import type { APIRoute } from "astro";
import { attachmentDisposition, safeDownloadName, streamFileResponse } from "@/lib/archive-files";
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
};

function errorResponse(error: unknown): Response {
  if (error instanceof BookExportError) {
    return new Response(
      JSON.stringify({ ok: false, code: error.code, error: error.message }),
      {
        status: error.status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
    );
  }
  return new Response(
    JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : "Failed to export book",
    }),
    { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" } },
  );
}

async function parseFormat(request: Request): Promise<BookExportFormat> {
  const url = new URL(request.url);
  return normalizeExportFormat(url.searchParams.get("format"));
}

function titleForFile(title: string, fallback: string): string {
  return safeDownloadName(title, fallback);
}

export const GET: APIRoute = async ({ params, request }) => {
  const bookId = String(params.id ?? "");
  try {
    const format = await parseFormat(request);
    const headers = FORMAT_HEADERS[format];

    if (format === "zip") {
      const archive = await exportBookZip(bookId);
      return streamFileResponse(archive.filePath, archive.cleanup, {
        "Content-Type": headers.contentType,
        "Content-Disposition": attachmentDisposition(
          archive.fileName,
          `book-${bookId}.zip`,
        ),
        "Cache-Control": "no-store",
      });
    }

    const data = await loadBookExportData(bookId);
    const title = titleForFile(
      data.book.titleZh || data.book.title || `book-${bookId}`,
      `book-${bookId}`,
    );
    const fileName = `${title}.${headers.extension}`;
    const content =
      format === "md"
        ? renderBookMarkdown(data)
        : `${JSON.stringify(buildBookExportJson(data), null, 2)}\n`;
    const body = Buffer.from(content, "utf8");
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": headers.contentType,
        "Content-Disposition": attachmentDisposition(
          fileName,
          `book-${data.book.id}.${headers.extension}`,
        ),
        "Content-Length": String(body.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const HEAD: APIRoute = async ({ params, request }) => {
  const bookId = String(params.id ?? "");
  try {
    const format = await parseFormat(request);
    const headers = FORMAT_HEADERS[format];
    const data = await loadBookExportData(bookId);
    const title = titleForFile(
      data.book.titleZh || data.book.title || `book-${bookId}`,
      `book-${bookId}`,
    );
    let size = 0;
    let cleanup: (() => Promise<void>) | null = null;
    if (format === "zip") {
      const archive = await exportBookZip(bookId);
      size = archive.size;
      cleanup = archive.cleanup;
    } else {
      const content =
        format === "md"
          ? renderBookMarkdown(data)
          : `${JSON.stringify(buildBookExportJson(data), null, 2)}\n`;
      size = Buffer.byteLength(content, "utf8");
    }
    const responseHeaders: Record<string, string> = {
      "Content-Type": headers.contentType,
      "Content-Disposition": attachmentDisposition(
        `${title}.${headers.extension}`,
        `book-${data.book.id}.${headers.extension}`,
      ),
      "Content-Length": String(size),
      "Cache-Control": "no-store",
    };
    if (cleanup) void cleanup();
    return new Response(null, { status: 200, headers: responseHeaders });
  } catch (error) {
    return errorResponse(error);
  }
};
