// Test bootstrap for `node --test`:
// - redirects `@/*` imports to `src/*` (the tsconfig path alias)
// - points LIBREGET_TRANSLATION_DIR / LIBREGET_UPLOAD_DIR at throwaway temp dirs
//   BEFORE any application module is imported, so tests never touch real data.
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.join(projectRoot, "src");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "shuyi-test-"));
const translationsDir = path.join(testRoot, "translations");
const uploadsDir = path.join(testRoot, "uploads");
fs.mkdirSync(translationsDir, { recursive: true });
fs.mkdirSync(uploadsDir, { recursive: true });

process.env.LIBREGET_TRANSLATION_DIR = translationsDir;
process.env.LIBREGET_UPLOAD_DIR = uploadsDir;
process.env.LIBREGET_WEBHOOK_BATCHES = "false";
delete process.env.LIBREGET_NOTIFY_WEBHOOK;

process.on("exit", () => {
  try {
    fs.rmSync(testRoot, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on process exit.
  }
});

function resolveTs(candidate) {
  for (const file of [
    candidate,
    `${candidate}.ts`,
    `${candidate}.mts`,
    `${candidate}.js`,
    `${candidate}.mjs`,
    path.join(candidate, "index.ts"),
    path.join(candidate, "index.js"),
  ]) {
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const resolved = resolveTs(path.join(srcRoot, specifier.slice(2)));
      if (resolved) {
        return { url: pathToFileURL(resolved).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});
