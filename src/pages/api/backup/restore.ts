import type { APIRoute } from "astro";
import fs from "node:fs/promises";
import { createTempArchiveDir } from "@/lib/archive-files";
import { UploadTooLargeError, streamMultipartFile } from "@/lib/multipart";
import {
  maxRestoreBytes,
  normalizeRestoreConflict,
  restoreBackupArchive,
  restoreErrorStatus,
  RestoreError,
} from "@/lib/restore";
import { resolveUpload, uploadFilePath, formatUploadLimit } from "@/lib/uploads";

export const prerender = false;

class RequestTooLargeError extends Error {}

function errorResponse(message: string, status: number): Response {
  return Response.json({ ok: false, error: message }, { status });
}

async function streamBodyToFile(
  request: Request,
  filePath: string,
  maxBytes: number,
): Promise<number> {
  if (!request.body) throw new Error("Missing request body");
  const reader = request.body.getReader();
  const handle = await fs.open(filePath, "w");
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const chunk = Buffer.from(value);
      size += chunk.length;
      if (size > maxBytes) throw new RequestTooLargeError();
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(
          chunk,
          offset,
          chunk.length - offset,
        );
        if (bytesWritten <= 0) throw new Error("Failed to write uploaded backup archive");
        offset += bytesWritten;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors.
    }
    await handle.close().catch(() => undefined);
  }
  if (size === 0) throw new Error("Uploaded backup archive is empty");
  return size;
}

export const POST: APIRoute = async ({ request }) => {
  let temp: { dir: string; cleanup: () => Promise<void> } | null = null;
  try {
    const url = new URL(request.url);
    const rawContentType = request.headers.get("content-type") || "";
    const mimeType = rawContentType.split(";")[0].trim().toLowerCase();
    const maxBytes = maxRestoreBytes();
    const queryConflict = url.searchParams.get("conflict");
    const contentLength = Number(request.headers.get("content-length") || 0);

    if (mimeType === "multipart/form-data") {
      if (Number.isFinite(contentLength) && contentLength > maxBytes + 1024 * 1024) {
        return errorResponse(
          `Backup archive too large: max ${formatUploadLimit(maxBytes)}`,
          413,
        );
      }
      temp = await createTempArchiveDir("shuyi-restore-upload", "backup.zip");
      let uploaded;
      try {
        uploaded = await streamMultipartFile(request, {
          maxBytes,
          tempDir: temp.dir,
        });
      } catch (error) {
        if (error instanceof UploadTooLargeError) {
          return errorResponse(
            `Backup archive too large: max ${formatUploadLimit(maxBytes)}`,
            413,
          );
        }
        return errorResponse(
          error instanceof Error ? error.message : "Malformed multipart upload",
          400,
        );
      }
      const conflict = normalizeRestoreConflict(
        queryConflict ?? uploaded.fields.conflict,
      );
      const summary = await restoreBackupArchive(uploaded.tempPath, { conflict });
      return Response.json(summary, { status: 200 });
    }

    if (mimeType === "application/json") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return errorResponse("Invalid JSON request body", 400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse("JSON body must be an object with uploadId", 400);
      }
      const record = body as Record<string, unknown>;
      const uploadId = typeof record.uploadId === "string" ? record.uploadId.trim() : "";
      if (!uploadId) {
        return errorResponse("'uploadId' is required", 400);
      }
      const conflict = normalizeRestoreConflict(
        queryConflict ?? (record.conflict as string | undefined),
      );
      const upload = await resolveUpload(uploadId);
      if (!upload) {
        return errorResponse(`Uploaded backup archive not found: ${uploadId}`, 404);
      }
      const uploadPath = uploadFilePath(upload);
      const stat = await fs.stat(uploadPath).catch(() => null);
      if (!stat?.isFile()) {
        return errorResponse(`Uploaded backup archive not found: ${uploadId}`, 404);
      }
      if (stat.size > maxBytes) {
        return errorResponse(
          `Backup archive too large: max ${formatUploadLimit(maxBytes)}`,
          413,
        );
      }
      const summary = await restoreBackupArchive(uploadPath, { conflict });
      return Response.json(summary, { status: 200 });
    }

    if (mimeType === "application/zip" || mimeType === "application/x-zip-compressed") {
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        return errorResponse(
          `Backup archive too large: max ${formatUploadLimit(maxBytes)}`,
          413,
        );
      }
      temp = await createTempArchiveDir("shuyi-restore-upload", "backup.zip");
      try {
        await streamBodyToFile(request, `${temp.dir}/backup.zip`, maxBytes);
      } catch (error) {
        if (error instanceof RequestTooLargeError) throw error;
        return errorResponse(
          error instanceof Error ? error.message : "Failed to read request body",
          400,
        );
      }
      const conflict = normalizeRestoreConflict(queryConflict);
      const summary = await restoreBackupArchive(`${temp.dir}/backup.zip`, { conflict });
      return Response.json(summary, { status: 200 });
    }

    return errorResponse(
      "Unsupported Content-Type: send multipart/form-data with field 'file', application/zip, or application/json with { uploadId }",
      400,
    );
  } catch (error) {
    if (error instanceof RequestTooLargeError) {
      return errorResponse(
        `Backup archive too large: max ${formatUploadLimit(maxRestoreBytes())}`,
        413,
      );
    }
    if (error instanceof UploadTooLargeError) {
      return errorResponse(
        `Backup archive too large: max ${formatUploadLimit(maxRestoreBytes())}`,
        413,
      );
    }
    if (error instanceof RestoreError) {
      return errorResponse(error.message, error.status);
    }
    const status = restoreErrorStatus(error);
    return errorResponse(
      error instanceof Error ? error.message : "Failed to restore backup",
      status,
    );
  } finally {
    if (temp) await temp.cleanup().catch(() => undefined);
  }
};
