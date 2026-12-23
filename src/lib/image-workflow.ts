import fs from "node:fs/promises";
import path from "node:path";

/** Versioned per-book image workflow state stored next to book.json. */
export const IMAGE_WORKFLOW_VERSION = 1;
export const IMAGE_WORKFLOW_FILE = "image-workflow.json";

export const CLAIM_DEFAULT_COUNT = 5;
export const CLAIM_MAX_COUNT = 50;
export const CLAIM_DEFAULT_LEASE_SECONDS = 1800;
export const CLAIM_MAX_LEASE_SECONDS = 86400;

export const PENDING_NAMES_LIMIT = 200;
export const RECENT_ERRORS_LIMIT = 20;
export const RECENT_HISTORY_LIMIT = 40;
export const WORKFLOW_HISTORY_LIMIT = 20;
export const AUDIT_LIST_LIMIT = 100;

export const THUMB_MIN_WIDTH = 64;
export const THUMB_MAX_WIDTH = 960;
export const THUMB_DEFAULT_WIDTH = 360;
export const THUMB_CACHE_DIR = ".thumb-cache";
export const MAX_IMAGE_DIMENSION = 8192;

export type ImageWorkflowStatus = "pending" | "rebuilt" | "skipped" | "failed";
export type ImageWorkflowMode = "rebuild" | "caption" | "skip";

export interface ImageWorkflowHistoryEntry {
  at: string;
  action: "claim" | "release" | "save" | "skip" | "restore" | "fail";
  status?: ImageWorkflowStatus;
  mode?: ImageWorkflowMode | null;
  worker?: string | null;
  note?: string | null;
  error?: string | null;
}

export interface ImageWorkflowEntry {
  status: ImageWorkflowStatus;
  mode: ImageWorkflowMode | null;
  attempts: number;
  lastError: string | null;
  note: string | null;
  claimedBy: string | null;
  leaseExpiry: string | null;
  updatedAt: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  originalBackup: boolean;
  history: ImageWorkflowHistoryEntry[];
}

export interface ImageWorkflowState {
  version: number;
  bookId: string;
  updatedAt: string;
  images: Record<string, ImageWorkflowEntry>;
}

export function createImageWorkflowEntry(): ImageWorkflowEntry {
  return {
    status: "pending",
    mode: null,
    attempts: 0,
    lastError: null,
    note: null,
    claimedBy: null,
    leaseExpiry: null,
    updatedAt: null,
    size: null,
    width: null,
    height: null,
    originalBackup: false,
    history: [],
  };
}

function isStatus(value: unknown): value is ImageWorkflowStatus {
  return value === "pending" || value === "rebuilt" || value === "skipped" || value === "failed";
}

function isMode(value: unknown): value is ImageWorkflowMode {
  return value === "rebuild" || value === "caption" || value === "skip";
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function normalizeHistoryEntry(raw: unknown, at: string): ImageWorkflowHistoryEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const action = item.action;
  if (
    action !== "claim" &&
    action !== "release" &&
    action !== "save" &&
    action !== "skip" &&
    action !== "restore" &&
    action !== "fail"
  ) {
    return null;
  }
  return {
    at: typeof item.at === "string" ? item.at : at,
    action,
    ...(isStatus(item.status) ? { status: item.status } : {}),
    ...(isMode(item.mode) ? { mode: item.mode } : item.mode === null ? { mode: null } : {}),
    ...(typeof item.worker === "string" ? { worker: item.worker } : {}),
    ...(typeof item.note === "string" ? { note: item.note } : {}),
    ...(typeof item.error === "string" ? { error: item.error } : {}),
  };
}

function normalizeEntry(raw: unknown, now: string): ImageWorkflowEntry {
  const base = createImageWorkflowEntry();
  if (!raw || typeof raw !== "object") {
    base.updatedAt = now;
    return base;
  }
  const item = raw as Record<string, unknown>;
  const history: ImageWorkflowHistoryEntry[] = [];
  if (Array.isArray(item.history)) {
    for (const rawHistory of item.history) {
      const entry = normalizeHistoryEntry(rawHistory, now);
      if (entry) history.push(entry);
    }
  }
  return {
    status: isStatus(item.status) ? item.status : base.status,
    mode: isMode(item.mode) ? item.mode : null,
    attempts:
      typeof item.attempts === "number" && Number.isFinite(item.attempts) && item.attempts > 0
        ? Math.floor(item.attempts)
        : 0,
    lastError: stringOrNull(item.lastError),
    note: stringOrNull(item.note),
    claimedBy: stringOrNull(item.claimedBy),
    leaseExpiry: stringOrNull(item.leaseExpiry),
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null,
    size: finiteNumberOrNull(item.size),
    width: finiteNumberOrNull(item.width),
    height: finiteNumberOrNull(item.height),
    originalBackup: item.originalBackup === true,
    history: history.slice(-WORKFLOW_HISTORY_LIMIT),
  };
}

/** Tolerantly parse persisted workflow JSON; corrupt/missing input yields empty state. */
export function normalizeImageWorkflowState(
  raw: unknown,
  bookId: string,
  now = new Date().toISOString(),
): ImageWorkflowState {
  const state: ImageWorkflowState = {
    version: IMAGE_WORKFLOW_VERSION,
    bookId,
    updatedAt: now,
    images: {},
  };
  if (!raw || typeof raw !== "object") return state;
  const record = raw as Record<string, unknown>;
  if (typeof record.updatedAt === "string") state.updatedAt = record.updatedAt;
  const rawImages = record.images;
  if (rawImages && typeof rawImages === "object" && !Array.isArray(rawImages)) {
    for (const [name, value] of Object.entries(rawImages as Record<string, unknown>)) {
      if (!name) continue;
      state.images[name] = normalizeEntry(value, now);
    }
  }
  return state;
}

/**
 * Keep workflow entry consistent with book.json (translatedImages / skippedImages
 * are the source of truth) without discarding attempts or history.
 */
export function applyBookImageStatus(
  entry: ImageWorkflowEntry,
  flags: { translated: boolean; skipped: boolean },
): ImageWorkflowEntry {
  if (flags.translated) {
    entry.status = "rebuilt";
    if (entry.mode !== "caption") entry.mode = "rebuild";
    return entry;
  }
  if (flags.skipped) {
    entry.status = "skipped";
    entry.mode = "skip";
    return entry;
  }
  if (entry.status === "rebuilt" || entry.status === "skipped") {
    entry.status = "pending";
    entry.mode = null;
  }
  return entry;
}

export function appendWorkflowHistory(
  entry: ImageWorkflowEntry,
  item: ImageWorkflowHistoryEntry,
): void {
  entry.history = [...entry.history, item].slice(-WORKFLOW_HISTORY_LIMIT);
}

export function sanitizeWorkerLabel(input: unknown): string {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) return "worker";
  return raw.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80);
}

export function clampClaimCount(input: unknown): number {
  const value = typeof input === "number" ? input : Number(input);
  if (!Number.isFinite(value) || value <= 0) return CLAIM_DEFAULT_COUNT;
  return Math.min(CLAIM_MAX_COUNT, Math.floor(value));
}

export function clampLeaseSeconds(input: unknown): number {
  const value = typeof input === "number" ? input : Number(input);
  if (!Number.isFinite(value) || value <= 0) return CLAIM_DEFAULT_LEASE_SECONDS;
  return Math.min(CLAIM_MAX_LEASE_SECONDS, Math.max(1, Math.floor(value)));
}

export function isLeaseActive(entry: ImageWorkflowEntry, nowMs: number): boolean {
  if (!entry.claimedBy) return false;
  if (!entry.leaseExpiry) return false;
  const expiry = Date.parse(entry.leaseExpiry);
  return Number.isFinite(expiry) && expiry > nowMs;
}

export function isClaimExpired(entry: ImageWorkflowEntry, nowMs: number): boolean {
  if (!entry.claimedBy) return false;
  if (!entry.leaseExpiry) return true;
  const expiry = Date.parse(entry.leaseExpiry);
  return !Number.isFinite(expiry) || expiry <= nowMs;
}

export function boundedNames(names: string[], limit = PENDING_NAMES_LIMIT): {
  items: string[];
  total: number;
  truncated: boolean;
} {
  return {
    items: names.slice(0, limit),
    total: names.length,
    truncated: names.length > limit,
  };
}

/** Register Noto Sans SC with @napi-rs/canvas once per process. */
let fontsRegistered = false;
async function ensureChineseFonts(GlobalFonts: {
  registerFromPath: (filePath: string, alias?: string) => boolean;
}): Promise<void> {
  if (fontsRegistered) return;
  const dirs: string[] = [];
  if (process.env.LIBREGET_FONT_DIR) dirs.push(process.env.LIBREGET_FONT_DIR);
  dirs.push(
    path.resolve(process.cwd(), "assets", "fonts"),
    path.resolve(process.cwd(), "..", "assets", "fonts"),
    path.resolve(process.cwd(), "..", "..", "assets", "fonts"),
  );
  for (const file of ["NotoSansSC-Regular.otf", "NotoSansSC-Bold.otf"]) {
    for (const dir of Array.from(new Set(dirs))) {
      const fontPath = path.join(dir, file);
      try {
        await fs.access(fontPath);
        GlobalFonts.registerFromPath(fontPath, "Noto Sans SC");
        break;
      } catch {
        // Try the next font directory; fonts are required only for caption mode.
      }
    }
  }
  fontsRegistered = true;
}

/** Wrap mixed CJK/Latin text to fit maxWidth using a supplied measure function. */
export function wrapCaptionText(
  text: string,
  maxWidth: number,
  measureText: (text: string) => number,
): string[] {
  const paragraphs = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const lines: string[] = [];
  const limit = Math.max(1, maxWidth);
  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      if (lines.length > 0) lines.push("");
      continue;
    }
    // CJK characters can break anywhere; Latin words/numbers stay together when possible.
    const tokens = trimmed.match(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]|[^\s\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+|\s+/g) ?? [];
    let current = "";
    for (const token of tokens) {
      if (/^\s+$/.test(token)) {
        if (current && !current.endsWith(" ")) current += " ";
        continue;
      }
      const candidate = current + token;
      if (measureText(candidate) <= limit) {
        current = candidate;
        continue;
      }
      if (current.trim()) {
        lines.push(current.trimEnd());
        current = "";
      }
      if (measureText(token) <= limit) {
        current = token;
        continue;
      }
      // Single token is wider than the line: split by characters.
      let part = "";
      for (const char of token) {
        if (part && measureText(part + char) > limit) {
          lines.push(part);
          part = char;
        } else {
          part += char;
        }
      }
      current = part;
    }
    if (current.trim()) lines.push(current.trimEnd());
  }
  return lines.length > 0 ? lines : [""];
}

export interface CaptionRenderResult {
  data: Buffer;
  mime: string;
  width: number;
  height: number;
  lines: string[];
  fontSize: number;
}

const CAPTION_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/**
 * Render a clean Chinese caption bar beneath the original image. The source
 * image is drawn untouched on top and the caption is wrapped inside a readable
 * padded bar. Output keeps the target extension's format (PNG/JPEG/WebP).
 */
export async function renderCaptionImage(input: {
  source: Buffer;
  caption: string;
  ext: string;
  maxDimension?: number;
}): Promise<CaptionRenderResult> {
  const rawExt = String(input.ext || "").toLowerCase();
  const ext = rawExt === ".jpeg" ? ".jpg" : rawExt;
  const mime = CAPTION_EXT_MIME[ext];
  if (!mime) {
    throw new Error("Caption mode supports PNG, JPEG and WebP images");
  }
  const caption = String(input.caption ?? "").trim();
  if (!caption) throw new Error("Caption text is required for caption mode");
  const maxDim = Math.max(256, Math.min(MAX_IMAGE_DIMENSION, input.maxDimension ?? MAX_IMAGE_DIMENSION));

  const { createCanvas, loadImage, GlobalFonts } = await import("@napi-rs/canvas");
  await ensureChineseFonts(GlobalFonts);

  let image;
  try {
    image = await loadImage(input.source);
  } catch {
    throw new Error("Source image could not be decoded for caption mode");
  }
  if (!image.width || !image.height) throw new Error("Source image has invalid dimensions");

  // Work at the target width, shrinking if the resulting composite would exceed maxDim.
  let outWidth = Math.min(image.width, maxDim);
  let scale = outWidth / image.width;
  let imageHeight = Math.max(1, Math.round(image.height * scale));
  let fontSize = Math.min(52, Math.max(18, Math.round(outWidth * 0.04)));
  let padding = Math.max(16, Math.round(outWidth * 0.045));
  let separator = Math.max(2, Math.round(outWidth * 0.004));

  const measureCtx = createCanvas(8, 8).getContext("2d") as unknown as {
    font: string;
    measureText(text: string): { width: number };
  };
  const measure = (text: string) => measureCtx.measureText(text).width;
  let lines: string[] = [];

  for (let pass = 0; pass < 4; pass += 1) {
    measureCtx.font = `${fontSize}px "Noto Sans SC", sans-serif`;
    lines = wrapCaptionText(caption, Math.max(20, outWidth - padding * 2), measure);
    const lineHeight = Math.round(fontSize * 1.55);
    const barHeight = separator + padding * 2 + Math.max(1, lines.length) * lineHeight;
    const totalHeight = imageHeight + barHeight;
    if (outWidth <= maxDim && totalHeight <= maxDim) break;
    const shrink = Math.min(maxDim / outWidth, maxDim / totalHeight);
    const nextWidth = Math.max(32, Math.floor(outWidth * shrink * 0.98));
    const nextScale = nextWidth / outWidth;
    outWidth = Math.min(outWidth, nextWidth);
    imageHeight = Math.max(1, Math.round(imageHeight * nextScale));
    fontSize = Math.max(10, Math.floor(fontSize * nextScale));
    padding = Math.max(6, Math.floor(padding * nextScale));
    separator = Math.max(1, Math.round(separator * nextScale));
  }

  const lineHeight = Math.round(fontSize * 1.55);
  const barHeight = separator + padding * 2 + Math.max(1, lines.length) * lineHeight;
  if (outWidth > maxDim || imageHeight + barHeight > maxDim) {
    throw new Error(`Caption image is too large (max ${maxDim}px per side)`);
  }

  const canvas = createCanvas(outWidth, imageHeight + barHeight);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, outWidth, imageHeight);

  // Caption bar.
  const barTop = imageHeight;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, barTop, outWidth, barHeight);
  ctx.fillStyle = "#cbd5e1";
  ctx.fillRect(0, barTop, outWidth, separator);
  ctx.fillStyle = "#1f2937";
  ctx.font = `${fontSize}px "Noto Sans SC", sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  const textTop = barTop + separator + padding;
  for (let index = 0; index < lines.length; index += 1) {
    ctx.fillText(lines[index], padding, textTop + index * lineHeight);
  }

  let data: Buffer;
  if (ext === ".png") data = canvas.toBuffer("image/png");
  else if (ext === ".webp") data = canvas.toBuffer("image/webp", 92);
  else data = canvas.toBuffer("image/jpeg", 92);

  return {
    data,
    mime,
    width: outWidth,
    height: imageHeight + barHeight,
    lines,
    fontSize,
  };
}

export interface ThumbnailResult {
  data: Buffer;
  mime: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
}

/** Render a downscaled WebP thumbnail, never upscaling beyond the source width. */
export async function renderThumbnail(
  data: Buffer,
  width: number,
  options: { mime?: string; quality?: number } = {},
): Promise<ThumbnailResult> {
  if (!Number.isInteger(width) || width < THUMB_MIN_WIDTH || width > THUMB_MAX_WIDTH) {
    throw new Error(`Thumbnail width must be between ${THUMB_MIN_WIDTH} and ${THUMB_MAX_WIDTH}`);
  }
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  let image;
  try {
    image = await loadImage(data);
  } catch {
    throw new Error("Invalid image data");
  }
  if (!image.width || !image.height) throw new Error("Invalid image data");
  const targetWidth = Math.min(width, image.width);
  const targetHeight = Math.max(1, Math.round((image.height * targetWidth) / image.width));
  const canvas = createCanvas(targetWidth, targetHeight);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, targetWidth, targetHeight);
  const out = canvas.toBuffer("image/webp", options.quality ?? 82);
  return {
    data: out,
    mime: "image/webp",
    width: targetWidth,
    height: targetHeight,
    sourceWidth: image.width,
    sourceHeight: image.height,
  };
}

/** Probe image dimensions; returns null when the bytes cannot be decoded. */
export async function probeImageDimensions(
  data: Buffer,
): Promise<{ width: number; height: number } | null> {
  if (!data || data.length === 0) return null;
  try {
    const { loadImage } = await import("@napi-rs/canvas");
    const image = await loadImage(data);
    if (!image.width || !image.height) return null;
    return { width: image.width, height: image.height };
  } catch {
    return null;
  }
}

export type ParseThumbWidthResult =
  | { ok: true; width: number }
  | { ok: false; error: string };

export function parseThumbWidth(input: unknown): ParseThumbWidthResult {
  if (input === null || input === undefined || input === "") {
    return { ok: true, width: THUMB_DEFAULT_WIDTH };
  }
  const raw = String(input).trim();
  if (!/^\d+$/.test(raw)) {
    return {
      ok: false,
      error: `Thumbnail width must be an integer between ${THUMB_MIN_WIDTH} and ${THUMB_MAX_WIDTH}`,
    };
  }
  const width = Number(raw);
  if (width < THUMB_MIN_WIDTH || width > THUMB_MAX_WIDTH) {
    return {
      ok: false,
      error: `Thumbnail width must be between ${THUMB_MIN_WIDTH} and ${THUMB_MAX_WIDTH}`,
    };
  }
  return { ok: true, width };
}

export type ImageVariant = "translated" | "original";

export function parseImageVariant(input: unknown): { ok: true; variant: ImageVariant } | { ok: false; error: string } {
  const raw = String(input ?? "").trim().toLowerCase();
  if (!raw || raw === "translated" || raw === "rebuilt" || raw === "current") {
    return { ok: true, variant: "translated" };
  }
  if (raw === "original" || raw === "source") {
    return { ok: true, variant: "original" };
  }
  return { ok: false, error: "Invalid image variant; use variant=original or omit it" };
}

export function parseThumbFlag(input: unknown): { ok: true; enabled: boolean } | { ok: false; error: string } {
  const raw = String(input ?? "").trim().toLowerCase();
  if (!raw || raw === "0" || raw === "false" || raw === "no") return { ok: true, enabled: false };
  if (raw === "1" || raw === "true" || raw === "yes") return { ok: true, enabled: true };
  return { ok: false, error: "Invalid thumb flag; use thumb=1" };
}

export function thumbnailCacheFileName(input: {
  name: string;
  variant: ImageVariant;
  width: number;
  size: number;
  mtimeMs: number;
}): string {
  const safeName = input.name.replace(/[^a-zA-Z0-9_-]/g, "_");
  const mtime = Math.max(0, Math.floor(input.mtimeMs));
  return `${input.variant}-${input.width}-${input.size}-${mtime}-${safeName}.webp`;
}
