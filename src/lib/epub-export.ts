import fs from "node:fs/promises";
import path from "node:path";
import { markdownToHast, type HastNode } from "satteri";
import {
  createTempArchiveDir,
  resolveRegularFileWithin,
  safeDownloadName,
  type PreparedArchive,
} from "@/lib/archive-files";
import { BookExportError, loadBookExportData, stripLeadingChapterHeading } from "@/lib/export";
import { detectImageMime, ensureBookCover, TRANSLATIONS_DIR } from "@/lib/translations";
import { MAX_IMAGE_DIMENSION } from "@/lib/image-workflow";
import { ZipWriter } from "@/lib/zip";

const EPUB_MIME = "application/epub+zip";
const XML = '<?xml version="1.0" encoding="UTF-8"?>';
const CONTAINER = `${XML}
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="EPUB/book.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
const EPUB_CSS = `body { line-height: 1.6; }
img { max-width: 100%; height: auto; }
figure { margin: 1em 0; }
pre { white-space: pre-wrap; }`;

const XHTML_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "li", "em", "strong",
  "del", "pre", "code", "table", "thead", "tbody", "tr", "th", "td", "section", "sup", "sub",
]);

function xml(text: string): string {
  return text.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function xhtml(title: string, body: string, css: string): string {
  return `${XML}
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN" xml:lang="zh-CN">
<head><title>${xml(title)}</title><link rel="stylesheet" type="text/css" href="${css}"/></head>
<body>${body}</body>
</html>`;
}

function textOf(node: HastNode): string {
  if (node.type === "text") return node.value;
  return "children" in node ? node.children.map(textOf).join("") : "";
}

function headingSlug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "").replace(/\s+/g, "-");
}

interface EpubChapter {
  id: string;
  href: string;
  title: string;
  source: URL;
  tree: HastNode;
  anchors: Map<string, string>;
  nodeIds: Map<HastNode, string>;
}

function indexAnchors(chapter: EpubChapter) {
  const visit = (node: HastNode) => {
    if (node.type === "element") {
      let key = typeof node.properties.id === "string" ? node.properties.id : "";
      if (!key && /^h[1-6]$/.test(node.tagName)) {
        const slug = headingSlug(textOf(node));
        key = slug;
        for (let suffix = 1; key && chapter.anchors.has(key); suffix += 1) {
          key = `${slug}-${suffix}`;
        }
      }
      if (key && !chapter.anchors.has(key)) {
        const id = `section-${chapter.anchors.size + 1}`;
        chapter.anchors.set(key, id);
        chapter.nodeIds.set(node, id);
      }
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(chapter.tree);
}

function linkFor(target: unknown, chapter: EpubChapter, chapters: Map<string, EpubChapter>): string | null {
  if (typeof target !== "string" || !target) return null;
  try {
    if (/^https?:\/\//i.test(target)) return new URL(target).href;
    const url = new URL(target, chapter.source);
    if (url.origin !== chapter.source.origin) return null;
    const linked = chapters.get(decodeURIComponent(url.pathname));
    if (!linked) return null;
    const fragment = decodeURIComponent(url.hash.slice(1));
    const anchor = linked.anchors.get(fragment) || linked.anchors.get(headingSlug(fragment));
    if (linked === chapter && anchor) return `#${anchor}`;
    return `${path.posix.basename(linked.href)}${anchor ? `#${anchor}` : ""}`;
  } catch {
    return null;
  }
}

interface ImageAsset {
  data: Buffer;
  mime: string;
  extension: string;
}

async function imageAsset(data: Buffer, hint: string): Promise<ImageAsset | null> {
  const mime = detectImageMime(data);
  const svg = hint === "image/svg+xml" || hint.endsWith(".svg");
  const bmp = data.subarray(0, 2).toString("ascii") === "BM";
  if (!mime && !svg && !bmp) return null;
  if (!mime && svg && /<!\s*(?:DOCTYPE|ENTITY)|<\s*(?:script|foreignObject)\b|(?:href\s*=\s*["']|url\(\s*["']?)(?!#|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(data.toString("utf8"))) {
    return null;
  }
  try {
    const { createCanvas, loadImage } = await import("@napi-rs/canvas");
    const image = await loadImage(data);
    if (!image.width || !image.height) return null;
    if (mime === "image/png") return { data, mime, extension: "png" };
    if (mime === "image/jpeg") return { data, mime, extension: "jpg" };
    if (mime === "image/gif") return { data, mime, extension: "gif" };
    // Rasterize SVG for safe offline use and convert WebP/BMP for older readers.
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(image.width, image.height));
    const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toBuffer("image/png"), mime: "image/png", extension: "png" };
  } catch {
    return null;
  }
}

function fallbackCover(title: string, author: string): ImageAsset {
  const chars = Array.from(title);
  const lines = [];
  for (let offset = 0; offset < Math.min(chars.length, 48); offset += 12) {
    const line = chars.slice(offset, offset + 12).join("");
    lines.push(`<text x="300" y="${270 + offset * 5}" font-size="38">${xml(line)}${offset === 36 && chars.length > 48 ? "…" : ""}</text>`);
  }
  const data = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 900" width="600" height="900">
<rect width="600" height="900" fill="#eef7ee"/><rect x="36" y="36" width="528" height="828" fill="none" stroke="#427858"/>
<g fill="#245139" text-anchor="middle" font-family="serif">${lines.join("")}
<text x="300" y="565" font-size="24">${xml(Array.from(author).slice(0, 22).join(""))}</text>
<text x="300" y="770" font-size="23">中文译本</text></g></svg>`);
  return { data, mime: "image/svg+xml", extension: "svg" };
}

interface ManifestItem {
  id: string;
  href: string;
  mime: string;
  properties?: string;
}

function imageReference(target: unknown, bookId: string): { name: string; original: boolean } | null {
  if (typeof target !== "string") return null;
  const apiPrefix = `/api/books/${bookId}/images/`;
  const local = target.startsWith(apiPrefix) ? target.slice(apiPrefix.length) : target;
  const match = /^(?:(?:\.\.\/)?images\/(original\/)?)?([^/\\?#]+)(\?variant=original)?$/.exec(local);
  if (!match) return null;
  try {
    const name = decodeURIComponent(match[2]);
    if (!/^[a-zA-Z0-9._-]+$/.test(name) || name.includes("..") || !path.extname(name)) return null;
    return { name, original: Boolean(match[1] || match[3]) };
  } catch {
    return null;
  }
}

async function renderNode(
  node: HastNode,
  chapter: EpubChapter,
  chapters: Map<string, EpubChapter>,
  embedImage: (target: unknown) => Promise<string | null>,
): Promise<string> {
  if (node.type === "text") return xml(node.value);
  if (node.type === "element" && node.tagName === "img") {
    const alt = String(node.properties.alt ?? "") || "插图";
    const src = await embedImage(node.properties.src);
    return src ? `<img src="../${src}" alt="${xml(alt)}"/>` : `<span>${xml(`［插图不可用：${alt}］`)}</span>`;
  }
  if (node.type !== "element" && node.type !== "root") return "";
  const parts: string[] = [];
  for (const child of node.children) parts.push(await renderNode(child, chapter, chapters, embedImage));
  const content = parts.join("");
  if (node.type === "root") return content;
  const { tagName } = node;
  const id = chapter.nodeIds.get(node);
  const idAttr = id ? ` id="${id}"` : "";
  if (tagName === "br" || tagName === "hr") return `<${tagName}/>`;
  if (tagName === "a") {
    const href = linkFor(node.properties.href, chapter, chapters);
    return href ? `<a${idAttr} href="${xml(href)}">${content}</a>` : content;
  }
  if (!XHTML_TAGS.has(tagName)) return content;
  const start = tagName === "ol" && Number.isInteger(node.properties.start) ? ` start="${node.properties.start}"` : "";
  return `<${tagName}${idAttr}${start}>${content}</${tagName}>`;
}

export async function exportBookEpub(bookId: string): Promise<PreparedArchive> {
  const { book, chapters } = await loadBookExportData(bookId);
  const title = book.titleZh?.trim() || book.title?.trim() || "未命名译本";
  const author = book.authorZh?.trim() || book.author?.trim() || "未知";
  const ready = chapters.flatMap((chapter) => chapter.content && chapter.filePath ? [chapter] : []);
  if (ready.length === 0) throw new BookExportError("BOOK_NOT_READY", "暂无可导出为 EPUB 的译文，请先完成至少一章翻译。");

  const libraryPath = `/library/${book.id}/`;
  const entries = ready.map((chapter, index): EpubChapter => {
    const id = `chapter-${index + 1}`;
    const chapterTitle = chapter.title?.trim() || `第 ${chapter.index} 章`;
    const source = new URL(libraryPath + chapter.filePath!.split("/").map(encodeURIComponent).join("/"), "https://shuyi.invalid");
    const tree = markdownToHast(stripLeadingChapterHeading(chapter.content!, chapterTitle), { features: { rawHtml: false } });
    const entry = { id, href: `text/${id}.xhtml`, title: chapterTitle, tree, source, anchors: new Map(), nodeIds: new Map() };
    indexAnchors(entry);
    return entry;
  });
  const bySource = new Map(entries.map((entry) => [decodeURIComponent(entry.source.pathname), entry]));
  for (const [index, chapter] of ready.entries()) {
    bySource.set(`${libraryPath}chapters/${chapter.id}.md`, entries[index]);
  }

  const temp = await createTempArchiveDir(`shuyi-epub-${book.id}`, "book.epub");
  let writer: ZipWriter | undefined;
  try {
    const zip = writer = await ZipWriter.create(temp.filePath);
    const addText = (name: string, content: string) => zip.addBuffer(name, Buffer.from(content));
    await zip.addBuffer("mimetype", Buffer.from(EPUB_MIME), { compress: false, sizesInLocalHeader: true });
    await addText("META-INF/container.xml", CONTAINER);
    await addText("EPUB/book.css", EPUB_CSS);

    const manifest: ManifestItem[] = [
      { id: "nav", href: "nav.xhtml", mime: "application/xhtml+xml", properties: "nav" },
      { id: "style", href: "book.css", mime: "text/css" },
    ];
    const stored = await ensureBookCover(book.id).catch(() => null);
    const cover = (stored && await imageAsset(stored.data, stored.mime)) || fallbackCover(title, author);
    const coverHref = `images/cover.${cover.extension}`;
    await zip.addBuffer(`EPUB/${coverHref}`, cover.data);
    manifest.push({ id: "cover", href: coverHref, mime: cover.mime, properties: "cover-image" });

    const bookDir = path.join(TRANSLATIONS_DIR, book.id);
    const imageRefs = new Map<string, string | null>();
    let imageCount = 0;
    const embedImage = async (target: unknown) => {
      const ref = imageReference(target, book.id);
      if (!ref) return null;
      const key = `${ref.original ? "original/" : ""}${ref.name}`;
      if (imageRefs.has(key)) return imageRefs.get(key) ?? null;
      const candidates = ref.original ? [`images/${key}`] : [`images/${key}`, `images/original/${key}`];
      for (const candidate of candidates) {
        const file = await resolveRegularFileWithin(bookDir, candidate);
        if (!file) continue;
        const data = await fs.readFile(file.absolute).catch(() => null);
        const asset = data && await imageAsset(data, ref.name.toLowerCase());
        if (!asset) continue;
        const id = `image-${++imageCount}`;
        const href = `images/${id}.${asset.extension}`;
        await zip.addBuffer(`EPUB/${href}`, asset.data);
        manifest.push({ id, href, mime: asset.mime });
        imageRefs.set(key, href);
        return href;
      }
      imageRefs.set(key, null);
      return null;
    };

    for (const entry of entries) {
      const body = await renderNode(entry.tree, entry, bySource, embedImage);
      await addText(`EPUB/${entry.href}`, xhtml(entry.title, `<h1>${xml(entry.title)}</h1>\n${body}`, "../book.css"));
      manifest.push({ id: entry.id, href: entry.href, mime: "application/xhtml+xml" });
    }
    const toc = entries.map((entry) => `<li><a href="${entry.href}">${xml(entry.title)}</a></li>`).join("\n");
    await addText("EPUB/nav.xhtml", xhtml("目录", `<nav epub:type="toc" id="toc"><h1>目录</h1><ol>${toc}</ol></nav>`, "book.css"));

    const modified = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    await addText("EPUB/book.opf", `${XML}
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="zh-CN">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:identifier id="book-id">urn:shuyi:${xml(book.id)}</dc:identifier>
  <dc:title>${xml(title)}</dc:title><dc:creator>${xml(author)}</dc:creator><dc:language>zh-CN</dc:language>
  <meta property="dcterms:modified">${modified}</meta>
</metadata>
<manifest>${manifest.map(({ id, href, mime, properties }) => `\n  <item id="${id}" href="${href}" media-type="${mime}"${properties ? ` properties="${properties}"` : ""}/>`).join("")}
</manifest>
<spine>${entries.map(({ id }) => `\n  <itemref idref="${id}"/>`).join("")}
</spine>
</package>`);
    await zip.close();
    const stat = await fs.stat(temp.filePath);
    return { filePath: temp.filePath, fileName: `${safeDownloadName(title)}.epub`, size: stat.size, cleanup: temp.cleanup };
  } catch (error) {
    await writer?.abort().catch(() => undefined);
    await temp.cleanup();
    throw error;
  }
}
