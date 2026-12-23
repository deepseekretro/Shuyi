import type { APIRoute } from "astro";
import fs from "node:fs/promises";
import path from "node:path";
import { getBook, TRANSLATIONS_DIR } from "@/lib/translations";
import { resolveUpload, uploadFilePath } from "@/lib/uploads";

export const prerender = false;

function contentDisposition(title: string, id: string): string {
  const ascii = `book-${id}.pdf`;
  const utf8 = encodeURIComponent(`${title || `book-${id}`}.pdf`);
  return `inline; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "invalid";
  if (start < 0 || start >= size || end < start) return "invalid";
  end = Math.min(end, size - 1);
  return { start, end };
}

async function servePdf(request: Request, filePath: string, title: string, id: string) {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return Response.json({ ok: false, error: "PDF file not found" }, { status: 404 });
  }
  if (!stat.isFile()) {
    return Response.json({ ok: false, error: "PDF file not found" }, { status: 404 });
  }
  const size = stat.size;
  const headers: Record<string, string> = {
    "Content-Type": "application/pdf",
    "Content-Disposition": contentDisposition(title, id),
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes",
  };

  const range = parseRange(request.headers.get("range"), size);
  if (range === "invalid") {
    return new Response(null, {
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${size}` },
    });
  }
  if (range) {
    const length = range.end - range.start + 1;
    const handle = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          length - offset,
          range.start + offset,
        );
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return new Response(new Uint8Array(buffer.subarray(0, offset)), {
        status: 206,
        headers: {
          ...headers,
          "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
          "Content-Length": String(length),
        },
      });
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  const data = await fs.readFile(filePath);
  return new Response(new Uint8Array(data), {
    status: 200,
    headers: { ...headers, "Content-Length": String(size) },
  });
}

export const GET: APIRoute = async ({ params, request, url }) => {
  const id = String(params.id ?? "");
  if (!/^[a-f0-9]{12}$/i.test(id)) {
    return Response.json({ ok: false, error: "Invalid book id" }, { status: 400 });
  }
  const book = await getBook(id);
  if (!book) {
    return Response.json({ ok: false, error: "Book not found" }, { status: 404 });
  }
  if (book.sourceType !== "pdf") {
    return Response.json({ ok: false, error: "Book is not a PDF" }, { status: 404 });
  }
  const variant =
    url.searchParams.get("variant") === "translated" ||
    url.searchParams.get("variant") === "zh" ||
    url.searchParams.get("translated") === "1"
      ? "translated"
      : "original";
  const title = book.titleZh || book.title || `book-${id}`;

  if (variant === "translated") {
    const translatedFile = book.translatedPdfFile || "translated.pdf";
    const translatedPath = path.join(TRANSLATIONS_DIR, book.id, path.basename(translatedFile));
    try {
      await fs.access(translatedPath);
    } catch {
      return Response.json(
        {
          ok: false,
          error: book.pdfBuildError
            ? `版式译文 PDF 尚未生成：${book.pdfBuildError}`
            : "版式译文 PDF 尚未生成，请先保存至少一章译文",
          pdfBuildError: book.pdfBuildError,
        },
        { status: 409 },
      );
    }
    return servePdf(request, translatedPath, `${title}-译文`, id);
  }

  const upload = await resolveUpload(book.uploadId);
  if (!upload || upload.extension.toLowerCase() !== ".pdf") {
    return Response.json({ ok: false, error: "Original PDF not found" }, { status: 404 });
  }
  return servePdf(request, uploadFilePath(upload), title, id);
};

export const HEAD: APIRoute = async (context) => {
  const response = await GET(context);
  return new Response(null, { status: response.status, headers: response.headers });
};
