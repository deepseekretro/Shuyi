import type { APIRoute } from "astro";
import { EditConflict, getTranslationChapter, rollbackTranslationChapter, saveTranslationChapter } from "@/lib/translations";

export const prerender = false;

function jsonError(error: unknown) {
  if (error instanceof EditConflict) {
    return Response.json({ ok: false, error: error.message, code: error.code, ...error.details }, { status: 409 });
  }
  const message = error instanceof Error ? error.message : String(error);
  let status = 500;
  if (message === "Invalid book id" || /^'(chapter|content|expectedRevision)'/.test(message)) status = 400;
  if (/^(Book (not found|was deleted)|Chapter (not found|revision not found))/.test(message)) status = 404;
  return Response.json({ ok: false, error: message }, { status });
}

export const GET: APIRoute = async ({ params, url }) => {
  try {
    const result = await getTranslationChapter(params.id ?? "", params.chapter ?? "", url.searchParams.get("revision") ?? undefined);
    return Response.json({ ok: true, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return jsonError(error);
  }
};

const writeChapter: APIRoute = async ({ params, request }) => {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ ok: false, error: "Request body must be a JSON object" }, { status: 400 });
  }
  const { expectedRevision, revision, title, content } = body as Record<string, unknown>;
  if (typeof expectedRevision !== "string" || !expectedRevision.trim()) {
    return Response.json({ ok: false, error: "'expectedRevision' must be a non-empty string" }, { status: 400 });
  }
  const input = { bookId: params.id ?? "", chapter: params.chapter ?? "", expectedRevision };
  try {
    if (request.method === "POST") {
      if (typeof revision !== "string" || !revision.trim()) {
        return Response.json({ ok: false, error: "'revision' to restore is required" }, { status: 400 });
      }
      const result = await rollbackTranslationChapter({ ...input, revision });
      return Response.json({ ok: true, ...result });
    }
    if (typeof title !== "string" || !title.trim() || typeof content !== "string" || !content.trim()) {
      return Response.json({ ok: false, error: "'title' and 'content' are required" }, { status: 400 });
    }
    const result = await saveTranslationChapter({ ...input, title, content });
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return jsonError(error);
  }
};

export const PUT = writeChapter;
export const POST = writeChapter;
