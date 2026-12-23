#!/usr/bin/env node
/**
 * Copy pdf.js browser runtime assets (worker, cmaps, standard fonts) into public/pdfjs
 * so the in-app PDF reader can load them offline from /pdfjs/*.
 */
import fs from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const sourceRoot = path.join(root, "node_modules", "pdfjs-dist");
const targetRoot = path.join(root, "public", "pdfjs");

async function copyDir(from, to) {
  await fs.mkdir(to, { recursive: true });
  const entries = await fs.readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await copyDir(src, dest);
    } else if (entry.isFile()) {
      await fs.copyFile(src, dest);
    }
  }
}

async function main() {
  await fs.mkdir(targetRoot, { recursive: true });
  const worker = path.join(sourceRoot, "build", "pdf.worker.min.mjs");
  await fs.copyFile(worker, path.join(targetRoot, "pdf.worker.min.mjs"));
  await copyDir(path.join(sourceRoot, "cmaps"), path.join(targetRoot, "cmaps"));
  await copyDir(path.join(sourceRoot, "standard_fonts"), path.join(targetRoot, "standard_fonts"));
  console.log("[prepare-pdfjs] copied worker, cmaps and standard_fonts to public/pdfjs");
}

main().catch((error) => {
  console.error("[prepare-pdfjs] failed:", error);
  process.exit(1);
});
