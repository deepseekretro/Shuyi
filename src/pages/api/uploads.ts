import type { APIRoute } from "astro";
import { listUploads } from "@/lib/uploads";

export const prerender = false;

export const GET: APIRoute = async () => {
  try {
    const files = await listUploads();
    return Response.json({ ok: true, count: files.length, files });
  } catch (error) {
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
};
