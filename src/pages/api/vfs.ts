import type { APIRoute } from "astro";
import { listVfs } from "@/lib/translations";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  try {
    const url = new URL(request.url);
    const vfsPath = url.searchParams.get("path") || "/library";
    const result = await listVfs(vfsPath);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 404 },
    );
  }
};
