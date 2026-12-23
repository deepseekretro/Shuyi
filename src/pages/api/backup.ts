import type { APIRoute } from "astro";
import { attachmentDisposition, streamFileResponse } from "@/lib/archive-files";
import { createBackupArchive } from "@/lib/backup";

export const prerender = false;

function wantsUploads(request: Request): boolean {
  const url = new URL(request.url);
  const value = (url.searchParams.get("includeUploads") ?? "").trim().toLowerCase();
  if (!value) return false;
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function errorResponse(error: unknown): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : "Failed to create backup",
    }),
    { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" } },
  );
}

export const GET: APIRoute = async ({ request }) => {
  try {
    const archive = await createBackupArchive({ includeUploads: wantsUploads(request) });
    return streamFileResponse(archive.filePath, archive.cleanup, {
      "Content-Type": "application/zip",
      "Content-Disposition": attachmentDisposition(archive.fileName, archive.fileName),
      "Cache-Control": "no-store",
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const HEAD: APIRoute = async ({ request }) => {
  try {
    const archive = await createBackupArchive({ includeUploads: wantsUploads(request) });
    const size = archive.size;
    const fileName = archive.fileName;
    await archive.cleanup();
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": attachmentDisposition(fileName, fileName),
        "Content-Length": String(size),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
};
