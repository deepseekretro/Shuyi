import type { APIRoute } from "astro";
import {
  EditConflict,
  getBookGlossary,
  updateBookGlossary,
  type GlossaryEntry,
  type GlossaryInputEntry,
  type UpdateBookGlossaryInput,
} from "@/lib/translations";

export const prerender = false;

const BOOK_ID_PATTERN = /^[a-f0-9]{12}$/i;

function jsonError(error: unknown) {
  if (error instanceof EditConflict) {
    return Response.json({ ok: false, error: error.message, code: error.code, ...error.details }, { status: 409 });
  }
  const message = error instanceof Error ? error.message : String(error);
  let status = 500;
  if (
    message === "Invalid book id" ||
    message === "'entries' must be an array" ||
    message === "'remove' must be an array" ||
    message.startsWith("'remove' entries") ||
    message.startsWith("'baseline'") ||
    /^entries\[\d+\]\./.test(message)
  ) {
    status = 400;
  } else if (message === "Book not found" || message === "Book was deleted") {
    status = 404;
  }
  return Response.json({ ok: false, error: message }, { status });
}

export const GET: APIRoute = async ({ params }) => {
  const id = String(params.id ?? "");
  if (!BOOK_ID_PATTERN.test(id)) {
    return Response.json({ ok: false, error: "Invalid book id" }, { status: 400 });
  }
  try {
    const glossary = await getBookGlossary(id);
    return Response.json({ ok: true, glossary });
  } catch (error) {
    return jsonError(error);
  }
};

export const PUT: APIRoute = async ({ params, request }) => {
  const id = String(params.id ?? "");
  if (!BOOK_ID_PATTERN.test(id)) {
    return Response.json({ ok: false, error: "Invalid book id" }, { status: 400 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json(
      { ok: false, error: "Request body must be a JSON object" },
      { status: 400 },
    );
  }
  const payload = body as Record<string, unknown>;
  if (payload.entries !== undefined && !Array.isArray(payload.entries)) {
    return Response.json(
      { ok: false, error: "'entries' must be an array" },
      { status: 400 },
    );
  }
  if (payload.remove !== undefined && !Array.isArray(payload.remove)) {
    return Response.json(
      { ok: false, error: "'remove' must be an array" },
      { status: 400 },
    );
  }
  if (payload.replace !== undefined && typeof payload.replace !== "boolean") {
    return Response.json(
      { ok: false, error: "'replace' must be a boolean" },
      { status: 400 },
    );
  }
  try {
    const input: UpdateBookGlossaryInput = {
      bookId: id,
      ...(payload.entries !== undefined
        ? { entries: payload.entries as GlossaryInputEntry[] }
        : {}),
      ...(payload.remove !== undefined ? { remove: payload.remove as unknown[] } : {}),
      ...(payload.replace !== undefined ? { replace: payload.replace as boolean } : {}),
      ...(payload.baseline !== undefined ? { baseline: payload.baseline as Record<string, GlossaryEntry | null> } : {}),
    };
    const result = await updateBookGlossary(input);
    const glossary = {
      bookId: result.bookId,
      path: result.path,
      exists: true,
      version: result.version,
      entries: result.entries,
      count: result.count,
      updatedAt: result.updatedAt,
    };
    return Response.json({
      ok: true,
      glossary,
      result: {
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        unchanged: result.unchanged,
        replaced: result.replaced,
      },
    });
  } catch (error) {
    return jsonError(error);
  }
};
