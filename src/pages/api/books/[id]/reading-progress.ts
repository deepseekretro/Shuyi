import type { APIRoute } from "astro";
import {
  ReadingProgressError,
  deleteReadingProgress,
  getReadingProgress,
  saveReadingProgress,
  type ReadingProgressInput,
} from "@/lib/reading-progress";

export const prerender = false;

function errorResponse(error: unknown) {
  if (error instanceof ReadingProgressError) {
    const status =
      error.code === "BOOK_NOT_FOUND" ? 404 : error.code === "INVALID_BOOK_ID" ? 400 : 400;
    return Response.json({ ok: false, error: error.message }, { status });
  }
  return Response.json(
    { ok: false, error: error instanceof Error ? error.message : String(error) },
    { status: 500 },
  );
}

export const GET: APIRoute = async ({ params }) => {
  const id = String(params.id ?? "");
  if (!/^[a-f0-9]{12}$/i.test(id)) {
    return Response.json({ ok: false, error: "Invalid book id" }, { status: 400 });
  }
  try {
    const progress = await getReadingProgress(id);
    return Response.json({ ok: true, progress });
  } catch (error) {
    return errorResponse(error);
  }
};

export const PUT: APIRoute = async ({ params, request }) => {
  const id = String(params.id ?? "");
  try {
    let body: ReadingProgressInput;
    try {
      body = (await request.json()) as ReadingProgressInput;
    } catch {
      return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
    }
    const progress = await saveReadingProgress(id, body);
    return Response.json({ ok: true, progress });
  } catch (error) {
    return errorResponse(error);
  }
};

export const DELETE: APIRoute = async ({ params }) => {
  const id = String(params.id ?? "");
  if (!/^[a-f0-9]{12}$/i.test(id)) {
    return Response.json({ ok: false, error: "Invalid book id" }, { status: 400 });
  }
  try {
    await deleteReadingProgress(id);
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
};
