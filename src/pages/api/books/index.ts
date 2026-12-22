import type { APIRoute } from "astro";
import { listBooks } from "@/lib/translations";

export const prerender = false;

export const GET: APIRoute = async () => {
  try {
    const books = await listBooks();
    return Response.json({ ok: true, count: books.length, books });
  } catch (error) {
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
};
