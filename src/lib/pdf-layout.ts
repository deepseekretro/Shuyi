import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import subsetFont from "subset-font";
import type { PdfLayout, PdfLayoutBlock, PdfLayoutLine } from "@/lib/pdf";

export interface PdfBlockTranslation {
  /** Full translation for a block (used by Markdown chapter mapping). */
  text?: string;
  /** Per-part translations for blocks split across chapters. */
  parts?: Record<string, string>;
}

export interface PdfTranslationStore {
  version: 1;
  blocks: Record<string, PdfBlockTranslation>;
  updatedAt?: string;
}

export interface BuildTranslatedPdfResult {
  ok: boolean;
  outputPath?: string;
  pagesProcessed?: number;
  blocksTranslated?: number;
  error?: string;
  warnings?: string[];
}

export function emptyPdfTranslationStore(): PdfTranslationStore {
  return { version: 1, blocks: {} };
}

export function joinBlockParts(parts: Record<string, string>): string {
  return Object.keys(parts)
    .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
    .map((key) => parts[key]?.trim() ?? "")
    .filter(Boolean)
    .join("");
}

export function resolveBlockTranslation(
  entry: PdfBlockTranslation | string | undefined,
): string {
  if (!entry) return "";
  if (typeof entry === "string") return entry.trim();
  if (entry.text && entry.text.trim()) return entry.text.trim();
  if (entry.parts) return joinBlockParts(entry.parts).trim();
  return "";
}

export function flattenPdfTranslations(
  store: PdfTranslationStore,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [blockId, entry] of Object.entries(store.blocks ?? {})) {
    const text = resolveBlockTranslation(entry);
    if (text) result[blockId] = text;
  }
  return result;
}

const fontBytesCache = new Map<string, Buffer>();

async function readFontBytes(filePath: string): Promise<Buffer> {
  const cached = fontBytesCache.get(filePath);
  if (cached) return cached;
  const data = await fs.readFile(filePath);
  fontBytesCache.set(filePath, data);
  return data;
}

function fontSearchDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.LIBREGET_FONT_DIR) dirs.push(process.env.LIBREGET_FONT_DIR);
  dirs.push(
    path.resolve(process.cwd(), "assets/fonts"),
    path.resolve(process.cwd(), "..", "assets/fonts"),
    path.resolve(process.cwd(), "..", "..", "assets/fonts"),
  );
  return Array.from(new Set(dirs));
}

async function loadFonts(): Promise<{ regular: Buffer; bold: Buffer }> {
  let regularPath: string | null = null;
  let boldPath: string | null = null;
  for (const dir of fontSearchDirs()) {
    if (!regularPath) {
      const candidate = path.join(dir, "NotoSansSC-Regular.otf");
      try {
        await fs.access(candidate);
        regularPath = candidate;
      } catch {
        // try next directory
      }
    }
    if (!boldPath) {
      const candidate = path.join(dir, "NotoSansSC-Bold.otf");
      try {
        await fs.access(candidate);
        boldPath = candidate;
      } catch {
        // try next directory
      }
    }
  }
  if (!regularPath) {
    throw new Error(
      "缺少中文字体文件 assets/fonts/NotoSansSC-Regular.otf，无法生成版式译文 PDF",
    );
  }
  const regular = await readFontBytes(regularPath);
  const bold = boldPath ? await readFontBytes(boldPath) : regular;
  return { regular, bold };
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

const WHITE: Rgb = { r: 1, g: 1, b: 1 };
const DARK_TEXT: Rgb = { r: 0.12, g: 0.16, b: 0.2 };
const LIGHT_TEXT: Rgb = { r: 0.96, g: 0.97, b: 0.98 };

function toRgb(r: number, g: number, b: number): Rgb {
  return {
    r: Math.max(0, Math.min(255, r)) / 255,
    g: Math.max(0, Math.min(255, g)) / 255,
    b: Math.max(0, Math.min(255, b)) / 255,
  };
}

function luminance(color: Rgb): number {
  return 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
}

function colorDistance(a: Rgb, b: Rgb): number {
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

interface PagePixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  toCanvas: (x: number, y: number) => [number, number];
}

async function renderPagePixels(
  pdfBytes: Uint8Array,
  pageNumber: number,
): Promise<PagePixels | null> {
  const task = getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const maxDim = Math.max(base.width, base.height, 1);
    const scale = Math.min(2, 1500 / maxDim);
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
    const image = context.getImageData(0, 0, width, height);
    page.cleanup();
    return {
      width,
      height,
      data: image.data,
      toCanvas: (x: number, y: number) => {
        const point = viewport.convertToViewportPoint(x, y);
        return [point[0], point[1]];
      },
    };
  } catch (error) {
    console.warn("[pdf-layout] page render sampling failed", pageNumber, error);
    return null;
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

function pixelAt(pixels: PagePixels, x: number, y: number): Rgb | null {
  const px = Math.round(x);
  const py = Math.round(y);
  if (px < 0 || py < 0 || px >= pixels.width || py >= pixels.height) return null;
  const index = (py * pixels.width + px) * 4;
  return toRgb(
    pixels.data[index] ?? 255,
    pixels.data[index + 1] ?? 255,
    pixels.data[index + 2] ?? 255,
  );
}

function medianRgb(colors: Rgb[]): Rgb {
  if (colors.length === 0) return WHITE;
  const channel = (key: "r" | "g" | "b") => {
    const sorted = colors.map((color) => color[key]).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 1;
  };
  return { r: channel("r"), g: channel("g"), b: channel("b") };
}

function sampleLineBackground(
  pixels: PagePixels | null,
  line: PdfLayoutLine,
): Rgb {
  if (!pixels) return WHITE;
  const x0 = line.x;
  const x1 = line.x + Math.max(1, line.width);
  const y0 = line.y - line.height * 0.28;
  const y1 = line.y + line.height * 1.08;
  const [cx0, cy0] = pixels.toCanvas(x0, y1);
  const [cx1, cy1] = pixels.toCanvas(x1, y0);
  const left = Math.min(cx0, cx1);
  const right = Math.max(cx0, cx1);
  const top = Math.min(cy0, cy1);
  const bottom = Math.max(cy0, cy1);
  const margin = 3;
  const samples: Rgb[] = [];
  const steps = 6;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = left + (right - left) * t;
    const y = top + (bottom - top) * t;
    for (const point of [
      [x, top - margin],
      [x, bottom + margin],
      [left - margin, y],
      [right + margin, y],
      [left - margin, top - margin],
      [right + margin, top - margin],
      [left - margin, bottom + margin],
      [right + margin, bottom + margin],
    ]) {
      const color = pixelAt(pixels, point[0], point[1]);
      if (color) samples.push(color);
    }
  }
  return medianRgb(samples);
}

function sampleTextColor(
  pixels: PagePixels | null,
  line: PdfLayoutLine,
  background: Rgb,
): Rgb {
  if (!pixels) return luminance(background) < 0.5 ? LIGHT_TEXT : DARK_TEXT;
  const x0 = line.x;
  const x1 = line.x + Math.max(1, line.width);
  const y0 = line.y - line.height * 0.25;
  const y1 = line.y + line.height * 1.02;
  const [cx0, cy0] = pixels.toCanvas(x0, y1);
  const [cx1, cy1] = pixels.toCanvas(x1, y0);
  const left = Math.max(0, Math.floor(Math.min(cx0, cx1)));
  const right = Math.min(pixels.width - 1, Math.ceil(Math.max(cx0, cx1)));
  const top = Math.max(0, Math.floor(Math.min(cy0, cy1)));
  const bottom = Math.min(pixels.height - 1, Math.ceil(Math.max(cy0, cy1)));
  let best: Rgb | null = null;
  let bestDistance = 0;
  const stepX = Math.max(1, Math.floor((right - left) / 120));
  const stepY = Math.max(1, Math.floor((bottom - top) / 60));
  for (let y = top; y <= bottom; y += stepY) {
    for (let x = left; x <= right; x += stepX) {
      const color = pixelAt(pixels, x, y);
      if (!color) continue;
      const distance = colorDistance(color, background);
      if (distance > bestDistance) {
        bestDistance = distance;
        best = color;
      }
    }
  }
  if (best && bestDistance > 0.28) return best;
  return luminance(background) < 0.5 ? LIGHT_TEXT : DARK_TEXT;
}

function sanitizeText(input: string): string {
  return input
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[\uFE00-\uFE0F]/g, "")
    .replace(/[\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function tokenizeForWrap(text: string): string[] {
  const tokens: string[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) {
      tokens.push(buffer);
      buffer = "";
    }
  };
  for (const char of Array.from(text)) {
    if (/\s/.test(char)) {
      flush();
      tokens.push(" ");
    } else if (/[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(char)) {
      flush();
      tokens.push(char);
    } else if (/[A-Za-z0-9@#$%&_+=\\/'"-]/.test(char)) {
      buffer += char;
    } else {
      flush();
      tokens.push(char);
    }
  }
  flush();
  return tokens;
}

function wrapText(
  text: string,
  font: PDFFont,
  size: number,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  const paragraphs = text.split("\n");
  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      lines.push("");
      continue;
    }
    const tokens = tokenizeForWrap(trimmed);
    let current = "";
    const pushCurrent = () => {
      lines.push(current.trimEnd());
      current = "";
    };
    for (const token of tokens) {
      if (token === " ") {
        if (current && !current.endsWith(" ")) current += " ";
        continue;
      }
      const candidate = current + token;
      let width = 0;
      try {
        width = font.widthOfTextAtSize(candidate, size);
      } catch {
        width = candidate.length * size;
      }
      if (width <= maxWidth || !current.trim()) {
        if (width <= maxWidth) {
          current = candidate;
          continue;
        }
        // A single token is wider than the line: break it by characters.
        for (const char of Array.from(token)) {
          const next = current + char;
          let nextWidth = 0;
          try {
            nextWidth = font.widthOfTextAtSize(next, size);
          } catch {
            nextWidth = next.length * size;
          }
          if (nextWidth > maxWidth && current.trim()) {
            pushCurrent();
            current = char;
          } else {
            current = next;
          }
        }
        continue;
      }
      pushCurrent();
      current = token;
    }
    if (current.trim() || lines.length === 0) pushCurrent();
  }
  return lines.length > 0 ? lines : [""];
}

function lineWidth(font: PDFFont, text: string, size: number): number {
  try {
    return font.widthOfTextAtSize(text, size);
  } catch {
    return text.length * size;
  }
}

function drawBlockTranslation(
  page: PDFPage,
  block: PdfLayoutBlock,
  translation: string,
  fonts: { regular: PDFFont; bold: PDFFont },
  pixels: PagePixels | null,
  pageWidth: number,
  warnings: string[],
): boolean {
  const text = sanitizeText(translation);
  if (!text) return false;
  const font = block.kind === "heading" ? fonts.bold : fonts.regular;
  const lines = block.lines.length > 0 ? block.lines : [];
  const pageMargin = Math.max(18, Math.min(48, pageWidth * 0.06));

  // Cover the original text line by line so images and charts between lines stay intact.
  if (lines.length > 0) {
    for (const line of lines) {
      if (!line.text.trim() || line.width <= 0) continue;
      const background = sampleLineBackground(pixels, line);
      const padX = Math.max(1.2, line.height * 0.12);
      const padBottom = line.height * 0.3;
      const padTop = line.height * 0.12;
      page.drawRectangle({
        x: line.x - padX,
        y: line.y - padBottom,
        width: line.width + padX * 2,
        height: line.height + padBottom + padTop,
        color: rgb(background.r, background.g, background.b),
        borderWidth: 0,
      });
    }
  } else {
    const background = sampleLineBackground(pixels, {
      text: block.text,
      x: block.x,
      y: block.y,
      width: block.width,
      height: block.fontSize,
      fontSize: block.fontSize,
    });
    page.drawRectangle({
      x: block.x - 2,
      y: block.y - block.fontSize * 0.3,
      width: block.width + 4,
      height: block.height + block.fontSize * 0.42,
      color: rgb(background.r, background.g, background.b),
      borderWidth: 0,
    });
  }

  const firstLine = lines[0];
  const background = firstLine
    ? sampleLineBackground(pixels, firstLine)
    : WHITE;
  const textColor = firstLine
    ? sampleTextColor(pixels, firstLine, background)
    : luminance(background) < 0.5
      ? LIGHT_TEXT
      : DARK_TEXT;

  let boxX = block.x;
  let boxWidth = Math.max(block.width, 24);
  if (block.kind === "heading") {
    if (block.align === "center") {
      boxWidth = Math.max(block.width, pageWidth - pageMargin * 2);
      boxX = (pageWidth - boxWidth) / 2;
    } else if (block.align === "right") {
      const right = block.x + block.width;
      boxX = Math.min(block.x, pageMargin);
      boxWidth = Math.max(block.width, right - boxX);
    } else {
      boxWidth = Math.max(block.width, pageWidth - pageMargin - block.x);
    }
  } else if (block.align === "center") {
    boxWidth = Math.max(block.width, Math.min(pageWidth - pageMargin * 2, block.width * 1.15));
    boxX = block.x + (block.width - boxWidth) / 2;
  }
  boxWidth = Math.max(12, Math.min(boxWidth, pageWidth - pageMargin * 2));

  const originalSize = Math.max(6, Math.min(48, block.fontSize || 12));
  const minSize = 5;
  let size = originalSize;
  let lineHeightRatio = 1.3;
  let wrapped = wrapText(text, font, size, boxWidth);
  const heightAt = (lineCount: number, fontSize: number, ratio: number) =>
    lineCount * fontSize * ratio;

  let guard = 0;
  while (
    heightAt(wrapped.length, size, lineHeightRatio) > block.height + 1.5 &&
    size > minSize &&
    guard < 40
  ) {
    size = Math.max(minSize, size * 0.92);
    wrapped = wrapText(text, font, size, boxWidth);
    guard += 1;
  }

  const top = block.y + block.height;
  const pageBottom = 16;
  const maxHeight = Math.max(block.height, top - pageBottom);
  if (heightAt(wrapped.length, size, lineHeightRatio) > maxHeight + 1.5) {
    lineHeightRatio = 1.16;
    guard = 0;
    while (
      heightAt(wrapped.length, size, lineHeightRatio) > maxHeight + 1.5 &&
      size > 4 &&
      guard < 40
    ) {
      size = Math.max(4, size * 0.9);
      wrapped = wrapText(text, font, size, boxWidth);
      guard += 1;
    }
  }

  const totalHeight = heightAt(wrapped.length, size, lineHeightRatio);
  if (totalHeight > maxHeight + 1.5) {
    warnings.push(
      `block ${block.id} translation is long and may overflow the page`,
    );
  }

  const ascent = size * 0.86;
  let baseline = top - ascent;
  for (const lineText of wrapped) {
    if (lineText) {
      const width = lineWidth(font, lineText, size);
      let x = boxX;
      if (block.align === "center") {
        x = boxX + Math.max(0, (boxWidth - width) / 2);
      } else if (block.align === "right") {
        x = boxX + Math.max(0, boxWidth - width);
      }
      try {
        page.drawText(lineText, {
          x,
          y: baseline,
          size,
          font,
          color: rgb(textColor.r, textColor.g, textColor.b),
          lineHeight: size * lineHeightRatio,
        });
      } catch (error) {
        // Fall back to a stripped string if the font lacks a glyph.
        const fallback = lineText.replace(/[^\u0000-\u007f\u3000-\u9fff\uff00-\uffef]/g, "");
        if (fallback) {
          try {
            page.drawText(fallback, {
              x,
              y: baseline,
              size,
              font,
              color: rgb(textColor.r, textColor.g, textColor.b),
            });
          } catch (fallbackError) {
            warnings.push(
              `block ${block.id} draw failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
            );
          }
        } else {
          warnings.push(
            `block ${block.id} draw failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    baseline -= size * lineHeightRatio;
  }
  return true;
}

/**
 * Build a layout-preserving translated PDF: copy every original page (images,
 * charts, pagination untouched), cover original text regions with sampled
 * background colors, and draw the translated Chinese text in place.
 */
export async function buildTranslatedPdf(options: {
  originalPdfPath: string;
  layout: PdfLayout;
  translations: Record<string, string>;
  outputPath: string;
  sampleBackground?: boolean;
}): Promise<BuildTranslatedPdfResult> {
  const warnings: string[] = [];
  try {
    const originalBytes = await fs.readFile(options.originalPdfPath);
    if (originalBytes.length === 0) {
      return { ok: false, error: "原始 PDF 文件为空" };
    }
    let pdfDoc: PDFDocument;
    try {
      pdfDoc = await PDFDocument.load(originalBytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      });
    } catch (error) {
      return {
        ok: false,
        error: `无法读取原始 PDF：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const fontBytes = await loadFonts();
    pdfDoc.registerFontkit(fontkit);

    // pdf-lib's built-in fontkit subsetter corrupts glyphs for large CFF fonts
    // such as NotoSansCJKsc (missing characters / broken subroutines). Subset
    // with HarfBuzz first, then embed the already-small font without further
    // subsetting so the output stays small and renders reliably.
    const usedTexts: string[] = [];
    for (const layoutPage of options.layout.pages) {
      for (const block of layoutPage.blocks) {
        const text = options.translations[block.id];
        if (typeof text === "string" && text.trim()) usedTexts.push(text);
      }
    }
    const subsetText =
      " \n\t0123456789.,:;!?()[]{}<>+-—–…“”‘’·%&@#/\\|_=*'\"" +
      usedTexts.join("");
    const embedFont = async (bytes: Buffer, label: string): Promise<PDFFont> => {
      try {
        const subset = await subsetFont(bytes, subsetText, {
          targetFormat: "sfnt",
        });
        return await pdfDoc.embedFont(
          Buffer.isBuffer(subset) ? subset : Buffer.from(subset),
          { subset: false },
        );
      } catch (error) {
        warnings.push(
          `字体子集化失败（${label}），已回退为完整嵌入：${error instanceof Error ? error.message : String(error)}`,
        );
        return await pdfDoc.embedFont(bytes, { subset: false });
      }
    };
    const regular = await embedFont(fontBytes.regular, "regular");
    const bold =
      fontBytes.bold === fontBytes.regular
        ? regular
        : await embedFont(fontBytes.bold, "bold");

    const pages = pdfDoc.getPages();
    const sampleBackground = options.sampleBackground !== false;
    let pagesProcessed = 0;
    let blocksTranslated = 0;

    for (const layoutPage of options.layout.pages) {
      const page = pages[layoutPage.pageNumber - 1];
      if (!page) continue;
      const translatedBlocks = layoutPage.blocks.filter((block) => {
        const text = options.translations[block.id];
        return typeof text === "string" && text.trim().length > 0;
      });
      if (translatedBlocks.length === 0) continue;

      let pixels: PagePixels | null = null;
      if (sampleBackground) {
        pixels = await renderPagePixels(originalBytes, layoutPage.pageNumber);
      }
      const pageSize = page.getSize();
      const pageWidth = pageSize.width || layoutPage.width;
      for (const block of translatedBlocks) {
        const translation = options.translations[block.id];
        if (!translation) continue;
        const drawn = drawBlockTranslation(
          page,
          block,
          translation,
          { regular, bold },
          pixels,
          pageWidth,
          warnings,
        );
        if (drawn) blocksTranslated += 1;
      }
      pagesProcessed += 1;
    }

    const bytes = await pdfDoc.save({ useObjectStreams: false });
    await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
    const tmpPath = `${options.outputPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await fs.writeFile(tmpPath, bytes);
    await fs.rename(tmpPath, options.outputPath);
    return {
      ok: true,
      outputPath: options.outputPath,
      pagesProcessed,
      blocksTranslated,
      warnings: warnings.length > 0 ? warnings.slice(0, 20) : undefined,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
