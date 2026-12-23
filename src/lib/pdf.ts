import fs from "node:fs/promises";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface PdfLayoutLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
}

export interface PdfLayoutBlock {
  id: string;
  text: string;
  kind: "heading" | "paragraph";
  level?: number;
  align?: "left" | "center" | "right";
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  lines: PdfLayoutLine[];
}

export interface PdfLayoutPage {
  pageNumber: number;
  width: number;
  height: number;
  rotation: number;
  blocks: PdfLayoutBlock[];
}

export interface PdfLayoutChapterBlock {
  blockId: string;
  part: number;
  parts: number;
}

export interface PdfLayout {
  version: 1;
  pageCount: number;
  pages: PdfLayoutPage[];
  chapters?: Record<string, PdfLayoutChapterBlock[]>;
}

export interface PdfBlock {
  id?: string;
  text: string;
  kind: "heading" | "paragraph";
  level?: number;
  align?: "left" | "center" | "right";
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  fontSize?: number;
  lines?: PdfLayoutLine[];
}

export interface PdfPage {
  pageNumber: number;
  width: number;
  height: number;
  rotation: number;
  blocks: PdfBlock[];
  charCount: number;
}

export interface ExtractedPdf {
  title?: string;
  author?: string;
  language?: string;
  pages: PdfPage[];
  layout: PdfLayout;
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
    // Split a visual row into separate segments when there is a large
    // horizontal gap (e.g. two-column layouts) so columns are not merged.
    const segments: RawTextItem[][] = [];
    let segment: RawTextItem[] = [];
    let segmentLastEnd = 0;
    let segmentHeight = group.height;
    for (const item of groupItems) {
      if (
        segment.length > 0 &&
        item.x - segmentLastEnd > Math.max(24, segmentHeight * 2.4)
      ) {
        segments.push(segment);
        segment = [];
      }
      segment.push(item);
      segmentLastEnd = item.x + item.width;
      segmentHeight = Math.max(segmentHeight, item.height);
    }
    if (segment.length > 0) segments.push(segment);

    for (const segItems of segments) {
      let text = "";
      let lastEnd = 0;
      let lastHeight = group.height;
      for (const item of segItems) {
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
      const x = segItems[0]?.x ?? 0;
      const right = Math.max(...segItems.map((item) => item.x + item.width));
      lines.push({
        text,
        x,
        y: group.y,
        width: Math.max(0, right - x),
        height: group.height,
      });
    }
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

function blockGeometry(
  lines: RawLine[],
  pageWidth: number,
): Pick<PdfLayoutBlock, "x" | "y" | "width" | "height" | "fontSize" | "align" | "lines"> {
  const x = Math.min(...lines.map((line) => line.x));
  const right = Math.max(...lines.map((line) => line.x + line.width));
  const top = Math.max(...lines.map((line) => line.y + line.height));
  const bottom = Math.min(...lines.map((line) => line.y));
  const width = Math.max(0, right - x);
  const height = Math.max(0, top - bottom);
  const fontSize = median(lines.map((line) => line.height));
  const center = x + width / 2;
  let align: "left" | "center" | "right" = "left";
  if (pageWidth > 0 && width < pageWidth * 0.78 && Math.abs(center - pageWidth / 2) <= pageWidth * 0.06) {
    align = "center";
  } else if (pageWidth > 0 && x > pageWidth * 0.5 && right >= pageWidth * 0.86) {
    align = "right";
  }
  return {
    x,
    y: bottom,
    width,
    height,
    fontSize,
    align,
    lines: lines.map((line) => ({
      text: line.text,
      x: line.x,
      y: line.y,
      width: line.width,
      height: line.height,
      fontSize: line.height,
    })),
  };
}

function blocksFromLines(
  lines: RawLine[],
  medianHeight: number,
  pageNumber: number,
  pageWidth: number,
): PdfBlock[] {
  const blocks: PdfBlock[] = [];

  const pushBlock = (
    blockLines: RawLine[],
    text: string,
    kind: "heading" | "paragraph",
    level?: number,
  ) => {
    if (!text) return;
    const geometry = blockGeometry(blockLines, pageWidth);
    blocks.push({
      id: `p${pageNumber}-b${blocks.length}`,
      text,
      kind,
      ...(level !== undefined ? { level } : {}),
      ...geometry,
    });
  };

  const processFlow = (flowLines: RawLine[]) => {
    if (flowLines.length === 0) return;
    const maxLineWidth = Math.max(1, ...flowLines.map((line) => line.width));
    let paragraph: RawLine[] = [];
    const flush = () => {
      if (paragraph.length === 0) return;
      const text = joinParagraphLines(paragraph).trim();
      pushBlock(paragraph, text, "paragraph");
      paragraph = [];
    };

    for (const line of flowLines) {
      const level = headingLevel(line, medianHeight);
      if (level !== null) {
        flush();
        pushBlock([line], line.text, "heading", level);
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
  };

  // Detect two-column bands: lines confined to the left or right half while
  // there are vertically overlapping lines in both columns.
  const mid = pageWidth / 2;
  const columnOf = (line: RawLine): "left" | "right" | null => {
    if (pageWidth <= 0) return null;
    if (line.x + line.width <= mid + pageWidth * 0.02) return "left";
    if (line.x >= mid - pageWidth * 0.02) return "right";
    return null;
  };

  let flow: RawLine[] = [];
  let band: RawLine[] = [];
  const flushBand = () => {
    if (band.length === 0) return;
    const left = band.filter((line) => columnOf(line) === "left");
    const right = band.filter((line) => columnOf(line) === "right");
    const hasBothColumns =
      left.length >= 2 &&
      right.length >= 2 &&
      Math.abs(left[0].y - right[0].y) < Math.max(80, medianHeight * 8);
    if (hasBothColumns) {
      processFlow(flow);
      flow = [];
      // Reading order: left column fully, then right column.
      processFlow(left);
      processFlow(right);
    } else {
      flow.push(...band);
    }
    band = [];
  };

  for (const line of lines) {
    if (columnOf(line)) {
      band.push(line);
    } else {
      flushBand();
      flow.push(line);
    }
  }
  flushBand();
  processFlow(flow);
  return blocks;
}

/**
 * Extract text from a PDF using pdfjs-dist (pure JS, no system poppler needed).
 * Returns per-page heading/paragraph blocks suitable for model translation.
 */
export async function extractPdf(
  filePath: string,
  onProgress?: (page: number, total: number) => void | Promise<void>,
): Promise<ExtractedPdf> {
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

    const rawPages: Array<{
      pageNumber: number;
      width: number;
      height: number;
      rotation: number;
      lines: RawLine[];
    }> = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      const view = page.view;
      const width = Math.abs(Number(view?.[2] ?? 0) - Number(view?.[0] ?? 0)) || 612;
      const height = Math.abs(Number(view?.[3] ?? 0) - Number(view?.[1] ?? 0)) || 792;
      const rotation = Number(page.rotate ?? 0) || 0;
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
      rawPages.push({ pageNumber, width, height, rotation, lines });
      page.cleanup();
      await onProgress?.(pageNumber, doc.numPages);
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
      return {
        pageNumber: page.pageNumber,
        width: page.width,
        height: page.height,
        rotation: page.rotation,
        lines,
      };
    });

    const allHeights = cleanedPages.flatMap((page) =>
      page.lines.map((line) => line.height),
    );
    const medianHeight = median(allHeights);

    const pages: PdfPage[] = [];
    const layoutPages: PdfLayoutPage[] = [];
    let totalChars = 0;
    for (const page of cleanedPages) {
      const blocks = blocksFromLines(
        page.lines,
        medianHeight,
        page.pageNumber,
        page.width,
      );
      const charCount = blocks.reduce((sum, block) => sum + block.text.length, 0);
      totalChars += charCount;
      layoutPages.push({
        pageNumber: page.pageNumber,
        width: page.width,
        height: page.height,
        rotation: page.rotation,
        blocks: blocks.map((block) => ({
          id: block.id!,
          text: block.text,
          kind: block.kind,
          ...(block.level !== undefined ? { level: block.level } : {}),
          ...(block.align ? { align: block.align } : {}),
          x: block.x ?? 0,
          y: block.y ?? 0,
          width: block.width ?? 0,
          height: block.height ?? 0,
          fontSize: block.fontSize ?? medianHeight,
          lines: block.lines ?? [],
        })),
      });
      if (blocks.length === 0) continue;
      pages.push({
        pageNumber: page.pageNumber,
        width: page.width,
        height: page.height,
        rotation: page.rotation,
        blocks,
        charCount,
      });
    }

    return {
      title: pickMeta("Title"),
      author: pickMeta("Author"),
      language: pickMeta("Language"),
      pages,
      layout: {
        version: 1,
        pageCount: doc.numPages,
        pages: layoutPages,
      },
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
