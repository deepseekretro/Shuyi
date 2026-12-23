import type { APIRoute } from "astro";
import { ensureBookCover, getBook } from "@/lib/translations";

export const prerender = false;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  if (chars.length === 0) return [];
  const lines: string[] = [];
  let index = 0;
  while (index < chars.length && lines.length < maxLines) {
    const remainingLines = maxLines - lines.length;
    if (remainingLines === 1 && chars.length - index > maxChars) {
      lines.push(`${chars.slice(index, index + maxChars - 1).join("")}…`);
      break;
    }
    lines.push(chars.slice(index, index + maxChars).join(""));
    index += maxChars;
  }
  return lines;
}

const PALETTES = [
  { bg: "#e7f5ee", frame: "#f8fdfa", accent: "#3f8f72", soft: "#bfe3d2" },
  { bg: "#e8f2fb", frame: "#fafcff", accent: "#41739c", soft: "#c3dcf1" },
  { bg: "#f7f1e4", frame: "#fffdf7", accent: "#8a6a3d", soft: "#e9d9ba" },
  { bg: "#f9ecef", frame: "#fffbfc", accent: "#a4586d", soft: "#efc9d3" },
];

function fallbackCoverSvg(
  id: string,
  title: string,
  author?: string,
  typeLabel?: string,
): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const palette = PALETTES[hash % PALETTES.length];
  const lines = wrapText(title, 9, 4);
  const startY = 300 - (lines.length - 1) * 26;
  const titleLines = lines
    .map(
      (line, i) =>
        `<text x="300" y="${startY + i * 72}" text-anchor="middle" font-family="'Noto Serif SC', 'Songti SC', serif" font-size="54" font-weight="600" fill="${palette.accent}">${escapeXml(line)}</text>`,
    )
    .join("");
  const authorLine = author
    ? `<text x="300" y="${startY + lines.length * 72 + 12}" text-anchor="middle" font-family="'Noto Sans SC', sans-serif" font-size="26" fill="${palette.accent}" opacity="0.78">${escapeXml(Array.from(author).slice(0, 18).join(""))}</text>`
    : "";
  const badge = typeLabel
    ? `<text x="300" y="836" text-anchor="middle" font-family="'Noto Sans SC', sans-serif" font-size="20" letter-spacing="4" fill="${palette.accent}" opacity="0.55">${escapeXml(typeLabel)}</text>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900">
  <rect width="600" height="900" rx="24" fill="${palette.bg}"/>
  <rect x="46" y="46" width="508" height="808" rx="18" fill="${palette.frame}" stroke="${palette.soft}" stroke-width="6"/>
  <rect x="88" y="88" width="72" height="10" rx="5" fill="${palette.accent}"/>
  <rect x="88" y="112" width="38" height="6" rx="3" fill="${palette.soft}"/>
  ${titleLines}
  ${authorLine}
  <line x1="230" y1="748" x2="370" y2="748" stroke="${palette.soft}" stroke-width="4" stroke-linecap="round"/>
  ${badge}
</svg>`;
}

export const GET: APIRoute = async ({ params }) => {
  const id = String(params.id ?? "");
  const cover = await ensureBookCover(id).catch(() => null);
  if (cover) {
    return new Response(new Uint8Array(cover.data), {
      status: 200,
      headers: {
        "Content-Type": cover.mime,
        "Cache-Control": "public, max-age=300",
      },
    });
  }
  const book = await getBook(id);
  if (!book) {
    return Response.json({ ok: false, error: "Book not found" }, { status: 404 });
  }
  const svg = fallbackCoverSvg(
    book.id,
    book.titleZh || book.title,
    book.authorZh || book.author,
    book.sourceType === "pdf"
      ? "PDF · 中文译本"
      : book.sourceType === "mobi"
        ? "MOBI · 中文译本"
        : "EPUB · 中文译本",
  );
  return new Response(svg, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=60",
    },
  });
};
