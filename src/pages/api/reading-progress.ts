import type { APIRoute } from "astro";
import { listReadingProgress } from "@/lib/reading-progress";

export const prerender = false;

export const GET: APIRoute = async () => {
  try {
    const progress = await listReadingProgress();
    return Response.json({ ok: true, progress });
  } catch (error) {
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
};
