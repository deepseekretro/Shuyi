import type { APIRoute } from "astro";
import { isTranslatableExtension, resolveUpload } from "@/lib/uploads";
import { queueBookTranslation } from "@/lib/translations";

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  try {
    const body = (await request.json().catch(() => null)) as
      | { id?: string; upload_id?: string; uploadId?: string; force?: boolean }
      | null;
    const id = String(body?.id ?? body?.upload_id ?? body?.uploadId ?? "").trim();
    if (!id) {
      return Response.json({ ok: false, error: "'id' is required" }, { status: 400 });
    }
    const upload = await resolveUpload(id);
    if (!upload) {
      return Response.json({ ok: false, error: "Upload not found" }, { status: 404 });
    }
    if (!isTranslatableExtension(upload.extension)) {
      return Response.json(
        { ok: false, error: "Only EPUB, PDF, MOBI and AZW3 books can be translated right now" },
        { status: 400 },
      );
    }

    const queued = await queueBookTranslation(upload.id, { force: Boolean(body?.force) });
    void queued.result.catch((error) => {
      console.error("[translateBook]", upload.id, error);
    });

    return Response.json(
      {
        ok: true,
        id: upload.id,
        status: "translating",
        bookPath: `/library/${upload.id}`,
        message: "Translation started in background. Poll GET /api/books for progress.",
      },
      { status: 202 },
    );
  } catch (error) {
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
};
