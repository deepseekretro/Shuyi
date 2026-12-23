import type { APIRoute } from "astro";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getBook, TRANSLATIONS_DIR } from "@/lib/translations";
import {
  parseImageVariant,
  parseThumbFlag,
  parseThumbWidth,
  renderThumbnail,
  THUMB_CACHE_DIR,
  thumbnailCacheFileName,
  type ImageVariant,
} from "@/lib/image-workflow";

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

/** Cheap structural check so truncated/corrupt uploads fail with 400 instead of broken bytes. */
export function looksLikeImage(name: string, data: Buffer): boolean {
  if (!data || data.length === 0) return false;
  const ext = path.extname(name).toLowerCase();
  if (ext === ".png") {
    return (
      data.length >= 8 &&
      data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    );
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (ext === ".webp") {
    return (
      data.length >= 12 &&
      data.subarray(0, 4).toString("ascii") === "RIFF" &&
      data.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  if (ext === ".gif") {
    return data.length >= 6 && data.subarray(0, 4).toString("ascii") === "GIF8";
  }
  if (ext === ".bmp") {
    return data.length >= 2 && data.subarray(0, 2).toString("ascii") === "BM";
  }
  if (ext === ".svg") {
    const head = data.subarray(0, 4096).toString("utf8").toLowerCase();
    return head.includes("<svg");
  }
  return false;
}

export const GET: APIRoute = async ({ params, url }) => {
  const id = String(params.id ?? "");
  const name = String(params.name ?? "");
  if (!/^[a-f0-9]{12}$/i.test(id) || !/^[a-zA-Z0-9._-]+$/.test(name) || name.includes("..")) {
    return Response.json({ ok: false, error: "Invalid image path" }, { status: 400 });
  }
  const mime = MIME_BY_EXT[path.extname(name).toLowerCase()];
  if (!mime) {
    return Response.json({ ok: false, error: "Unsupported image type" }, { status: 400 });
  }
  const searchParams = url?.searchParams;
  const variantResult = parseImageVariant(searchParams?.get("variant"));
  if (!variantResult.ok) {
    return Response.json({ ok: false, error: variantResult.error }, { status: 400 });
  }
  const variant: ImageVariant = variantResult.variant;
  const thumbResult = parseThumbFlag(searchParams?.get("thumb"));
  if (!thumbResult.ok) {
    return Response.json({ ok: false, error: thumbResult.error }, { status: 400 });
  }
  const thumbEnabled = thumbResult.enabled;
  let thumbWidth = 0;
  if (thumbEnabled) {
    const widthResult = parseThumbWidth(searchParams?.get("w"));
    if (!widthResult.ok) {
      return Response.json({ ok: false, error: widthResult.error }, { status: 400 });
    }
    thumbWidth = widthResult.width;
  }

  const book = await getBook(id);
  if (!book) {
    return Response.json({ ok: false, error: "Book not found" }, { status: 404 });
  }
  const imagesDir = path.join(TRANSLATIONS_DIR, book.id, "images");
  const sourcePath =
    variant === "original" ? path.join(imagesDir, "original", name) : path.join(imagesDir, name);
  const missingMessage =
    variant === "original" ? "Original image not found" : "Image not found";

  if (thumbEnabled) {
    let stat;
    try {
      stat = await fs.stat(sourcePath);
    } catch {
      return Response.json({ ok: false, error: missingMessage }, { status: 404 });
    }
    if (!stat.isFile()) {
      return Response.json({ ok: false, error: missingMessage }, { status: 404 });
    }
    const cacheDir = path.join(imagesDir, THUMB_CACHE_DIR);
    const cachePath = path.join(
      cacheDir,
      thumbnailCacheFileName({
        name,
        variant,
        width: thumbWidth,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      }),
    );
    try {
      const cached = await fs.readFile(cachePath);
      if (cached.length > 0) {
        return new Response(new Uint8Array(cached), {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            "Cache-Control": "public, max-age=86400",
            "X-Image-Variant": variant,
            "X-Image-Thumbnail": "1",
          },
        });
      }
    } catch {
      // Cache miss: render below.
    }
    let source: Buffer;
    try {
      source = await fs.readFile(sourcePath);
    } catch {
      return Response.json({ ok: false, error: missingMessage }, { status: 404 });
    }
    if (!looksLikeImage(name, source)) {
      return Response.json({ ok: false, error: "Image is empty or corrupt" }, { status: 400 });
    }
    let thumbnail;
    try {
      thumbnail = await renderThumbnail(source, thumbWidth);
    } catch {
      return Response.json({ ok: false, error: "Image is corrupt or cannot be decoded" }, { status: 400 });
    }
    try {
      await fs.mkdir(cacheDir, { recursive: true });
      const tmpPath = `${cachePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      await fs.writeFile(tmpPath, thumbnail.data);
      await fs.rename(tmpPath, cachePath);
    } catch {
      // Serving the rendered thumbnail is still fine when caching fails.
    }
    return new Response(new Uint8Array(thumbnail.data), {
      status: 200,
      headers: {
        "Content-Type": thumbnail.mime,
        "Cache-Control": "public, max-age=86400",
        "X-Image-Variant": variant,
        "X-Image-Thumbnail": "1",
      },
    });
  }

  try {
    const data = await fs.readFile(sourcePath);
    if (!looksLikeImage(name, data)) {
      return Response.json({ ok: false, error: "Image is empty or corrupt" }, { status: 400 });
    }
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": "public, max-age=3600",
        "X-Image-Variant": variant,
      },
    });
  } catch {
    return Response.json({ ok: false, error: missingMessage }, { status: 404 });
  }
};
