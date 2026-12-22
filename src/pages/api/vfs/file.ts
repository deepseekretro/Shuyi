import type { APIRoute } from "astro";
import { readVfsFile } from "@/lib/translations";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  try {
    const url = new URL(request.url);
    const vfsPath = url.searchParams.get("path") || "";
    if (!vfsPath) {
      return Response.json({ ok: false, error: "'path' is required" }, { status: 400 });
    }
    const file = await readVfsFile(vfsPath);
    if (url.searchParams.get("raw") === "1") {
      return new Response(file.content, {
        status: 200,
        headers: {
          "Content-Type": file.mime,
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.displayName)}`,
          "Cache-Control": "no-store",
        },
      });
    }
    return Response.json({ ok: true, file });
  } catch (error) {
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 404 },
    );
  }
};
