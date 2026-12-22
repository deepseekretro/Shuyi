import type { APIRoute } from "astro";
import fs from "node:fs/promises";
import path from "node:path";
import { getBook, TRANSLATIONS_DIR } from "@/lib/translations";

export const prerender = false;

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
};

export const GET: APIRoute = async ({ params }) => {
  const id = String(params.id ?? "");
  const name = String(params.name ?? "");
  if (!/^[a-f0-9]{12}$/i.test(id) || !/^[a-zA-Z0-9._-]+$/.test(name) || name.includes("..")) {
    return Response.json({ ok: false, error: "Invalid image path" }, { status: 400 });
  }
  const mime = MIME_BY_EXT[path.extname(name).toLowerCase()];
  if (!mime) {
    return Response.json({ ok: false, error: "Unsupported image type" }, { status: 400 });
  }
  const book = await getBook(id);
  if (!book) {
    return Response.json({ ok: false, error: "Book not found" }, { status: 404 });
  }
  try {
    const data = await fs.readFile(path.join(TRANSLATIONS_DIR, book.id, "images", name));
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": "public, max-age=3600",
      },
    });
  } catch {
    return Response.json({ ok: false, error: "Image not found" }, { status: 404 });
  }
};
