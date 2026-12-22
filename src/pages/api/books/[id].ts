import type { APIRoute } from "astro";
import { deleteBook, getBook } from "@/lib/translations";

export const prerender = false;

export const GET: APIRoute = async ({ params }) => {
  const book = await getBook(String(params.id ?? ""));
  if (!book) {
    return Response.json({ ok: false, error: "Book not found" }, { status: 404 });
  }
  return Response.json({ ok: true, book });
};

export const DELETE: APIRoute = async ({ params }) => {
  const deleted = await deleteBook(String(params.id ?? ""));
  if (!deleted) {
    return Response.json({ ok: false, error: "Book not found" }, { status: 404 });
  }
  return Response.json({ ok: true, deleted });
};
