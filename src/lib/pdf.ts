import fs from "node:fs/promises";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface PdfBlock {
  text: string;
  kind: "heading" | "paragraph";
  level?: number;
}

export interface PdfPage {
  pageNumber: number;
  blocks: PdfBlock[];
  charCount: number;
}

export interface ExtractedPdf {
  title?: string;
  author?: string;
  language?: string;
  pages: PdfPage[];
  totalChars: number;
}

interface RawTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface RawLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 12;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function cleanText(input: string): string {
  return input
    .replace(/\u00a0/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function buildLines(items: RawTextItem[]): RawLine[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const groups: Array<{ items: RawTextItem[]; y: number; height: number }> = [];

  for (const item of sorted) {
    const current = groups[groups.length - 1];
    const tolerance = current
      ? Math.max(2, Math.min(current.height, item.height) * 0.45)
      : 0;
    if (current && Math.abs(item.y - current.y) <= tolerance) {
      current.items.push(item);
    } else {
      groups.push({ items: [item], y: item.y, height: item.height });
    }
  }

  const lines: RawLine[] = [];
  for (const group of groups) {
    const groupItems = group.items.sort((a, b) => a.x - b.x);
    let text = "";
    let lastEnd = 0;
    let lastHeight = group.height;
    for (const item of groupItems) {
      const gap = item.x - lastEnd;
      if (
        text &&
        gap > Math.max(1, lastHeight * 0.18) &&
        !/\s$/.test(text) &&
        !/^\s/.test(item.str)
      ) {
        text += " ";
      }
      text += item.str;
      lastEnd = item.x + item.width;
      lastHeight = item.height;
    }
    text = cleanText(text);
    if (!text) continue;
    const x = groupItems[0]?.x ?? 0;
    const right = Math.max(...groupItems.map((item) => item.x + item.width));
    lines.push({
      text,
      x,
      y: group.y,
      width: Math.max(0, right - x),
      height: group.height,
    });
  }
  return lines;
}

function isPageNumberLine(text: string): boolean {
  return /^(?:page\s*)?\d{1,4}(?:\s*(?:\/|of)\s*\d{1,4})?$/i.test(text.trim());
}

function headingLevel(line: RawLine, medianHeight: number): number | null {
  const text = line.text;
  if (text.length > 140) return null;
  if (line.height >= medianHeight * 1.35 && text.length <= 120) {
    return line.height >= medianHeight * 1.75 ? 1 : 2;
  }
  if (
    /^(?:chapter|part|book|section|prologue|epilogue|introduction|conclusion|preface|foreword|afterword|acknowledg(?:e)?ments?|appendix|contents|table of contents)\b/i.test(
      text,
    ) ||
    /^第[一二三四五六七八九十百千万零〇两0-9]+[章节篇部卷回]/.test(text) ||
    /^(?:序言|前言|后记|附录|目录)(?:\s|$|[:：])/.test(text)
  ) {
    return 1;
  }
  return null;
}

function joinParagraphLines(lines: RawLine[]): string {
  let out = "";
  for (const line of lines) {
    if (!out) {
      out = line.text;
      continue;
    }
    if (/-$/.test(out) && /^[a-z]/.test(line.text)) {
      out = out.slice(0, -1) + line.text;
    } else if (
      /[\u3400-\u9fff]$/.test(out) &&
      /^[\u3400-\u9fff]/.test(line.text)
    ) {
      out += line.text;
    } else {
      out += ` ${line.text}`;
    }
  }
  return out;
}

function blocksFromLines(lines: RawLine[], medianHeight: number): PdfBlock[] {
  const blocks: PdfBlock[] = [];
  const maxLineWidth = Math.max(1, ...lines.map((line) => line.width));
  let paragraph: RawLine[] = [];

  const flush = () => {
    if (paragraph.length === 0) return;
    const text = joinParagraphLines(paragraph).trim();
    if (text) blocks.push({ text, kind: "paragraph" });
    paragraph = [];
  };

  for (const line of lines) {
    const level = headingLevel(line, medianHeight);
    if (level !== null) {
      flush();
      blocks.push({ text: line.text, kind: "heading", level });
      continue;
    }

    if (paragraph.length > 0) {
      const prev = paragraph[paragraph.length - 1];
      const gap = prev.y - line.y;
      const lineHeight = Math.max(prev.height, line.height, medianHeight);
      const prevEndsSentence = /[.!?。！？:：]["'”’)\]]?$/.test(prev.text);
      const prevShort = prev.width < maxLineWidth * 0.72;
      const startsList = /^(?:[•●▪◦*-]|\d+[.)]|[（(]?\d+[）)])\s+/.test(
        line.text,
      );
      if (
        gap > lineHeight * 1.75 ||
        (prevEndsSentence && prevShort && gap > lineHeight * 1.25) ||
        startsList
      ) {
        flush();
      }
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/**
 * Extract text from a PDF using pdfjs-dist (pure JS, no system poppler needed).
 * Returns per-page heading/paragraph blocks suitable for model translation.
 */
export async function extractPdf(filePath: string): Promise<ExtractedPdf> {
  const data = new Uint8Array(await fs.readFile(filePath));
  const task = getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  });

  try {
    let doc: Awaited<typeof task.promise>;
    try {
      doc = await task.promise;
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      if (name === "PasswordException") {
        throw new Error("PDF 已加密，无法提取文本");
      }
      if (name === "InvalidPDFException") {
        throw new Error("无法解析 PDF 文件，文件可能已损坏");
      }
      throw error;
    }

    const metadata = await doc.getMetadata().catch(() => null);
    const info = (metadata?.info ?? {}) as Record<string, unknown>;
    const pickMeta = (key: string): string | undefined => {
      const value = info[key];
      if (typeof value !== "string") return undefined;
      const cleaned = cleanText(value);
      return cleaned || undefined;
    };

    const rawPages: Array<{ pageNumber: number; lines: RawLine[] }> = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const items: RawTextItem[] = [];
      for (const raw of textContent.items) {
        if (!("str" in raw)) continue;
        const str = raw.str;
        if (!str || !str.trim()) continue;
        const transform = raw.transform;
        const x = Number(transform?.[4] ?? 0);
        const y = Number(transform?.[5] ?? 0);
        const height =
          Number(raw.height) ||
          Math.hypot(Number(transform?.[2] ?? 0), Number(transform?.[3] ?? 0)) ||
          12;
        const width = Number(raw.width) || str.length * height * 0.5;
        items.push({ str, x, y, width, height });
      }
      const lines = buildLines(items);
      if (lines.length > 0) rawPages.push({ pageNumber, lines });
      page.cleanup();
    }

    // Drop running headers/footers repeated across most pages.
    const edgeCounts = new Map<string, number>();
    for (const page of rawPages) {
      const edges = new Set<string>();
      for (const line of [
        ...page.lines.slice(0, 2),
        ...page.lines.slice(-2),
      ]) {
        const key = line.text.toLowerCase();
        if (key.length >= 3) edges.add(key);
      }
      for (const key of edges) {
        edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
      }
    }
    const repeatedThreshold = Math.max(3, Math.ceil(rawPages.length * 0.5));
    const repeatedEdges = new Set(
      [...edgeCounts.entries()]
        .filter(([, count]) => count >= repeatedThreshold)
        .map(([key]) => key),
    );

    const cleanedPages = rawPages.map((page) => {
      const lines = page.lines.filter((line, index) => {
        if (isPageNumberLine(line.text)) return false;
        const nearEdge = index < 2 || index >= page.lines.length - 2;
        if (nearEdge && repeatedEdges.has(line.text.toLowerCase())) return false;
        return true;
      });
      return { pageNumber: page.pageNumber, lines };
    });

    const allHeights = cleanedPages.flatMap((page) =>
      page.lines.map((line) => line.height),
    );
    const medianHeight = median(allHeights);

    const pages: PdfPage[] = [];
    let totalChars = 0;
    for (const page of cleanedPages) {
      const blocks = blocksFromLines(page.lines, medianHeight);
      if (blocks.length === 0) continue;
      const charCount = blocks.reduce((sum, block) => sum + block.text.length, 0);
      totalChars += charCount;
      pages.push({ pageNumber: page.pageNumber, blocks, charCount });
    }

    return {
      title: pickMeta("Title"),
      author: pickMeta("Author"),
      language: pickMeta("Language"),
      pages,
      totalChars,
    };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

/**
 * Render the first page of a PDF as a PNG cover image.
 * Returns null when the PDF cannot be rendered (e.g. encrypted or corrupt).
 */
export async function renderPdfCover(
  filePath: string,
): Promise<{ data: Buffer; ext: string; mime: string } | null> {
  const data = new Uint8Array(await fs.readFile(filePath));
  const task = getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(2.5, 600 / Math.max(1, base.width));
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    const canvas = createCanvas(width, height);
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      canvasContext: context as unknown as CanvasRenderingContext2D,
      viewport,
    }).promise;
    const buffer = canvas.toBuffer("image/png");
    page.cleanup();
    return { data: buffer, ext: "png", mime: "image/png" };
  } catch (error) {
    console.error("[pdf] cover render failed", error);
    return null;
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

export async function extractPdfPlainText(filePath: string): Promise<string> {
  const extracted = await extractPdf(filePath);
  return extracted.pages
    .map((page) =>
      page.blocks
        .map((block) =>
          block.kind === "heading"
            ? `${"#".repeat(Math.min(4, Math.max(1, block.level ?? 2)))} ${block.text}`
            : block.text,
        )
        .join("\n\n"),
    )
    .filter(Boolean)
    .join("\n\n")
    .trim();
}
