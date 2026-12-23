import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

// Keep this file fast while exercising the real MAX_UPLOAD_BYTES code paths
// (node --test isolates each test file in its own process).
process.env.LIBREGET_MAX_UPLOAD_BYTES = String(1024 * 1024);

const {
  UPLOADS_DIR,
  deleteUpload,
  listUploads,
  resolveUpload,
  uploadFilePath,
} = await import("@/lib/uploads");
const {
  MAX_CHUNK_BYTES,
  MCP_UPLOADS_DIR,
  RECOMMENDED_CHUNK_BYTES,
  STALE_UPLOAD_SESSION_MS,
  abortUploadSession,
  beginUploadSession,
  cleanupStaleUploadSessions,
  decodeUploadChunkPayload,
  finishUploadSession,
  uploadSessionChunk,
} = await import("@/lib/upload-sessions");

const MAX_UPLOAD_BYTES = 1024 * 1024;

test("decodeUploadChunkPayload handles per-chunk base64, data URLs, text and validation", () => {
  const raw = Buffer.from("hello chunked upload", "utf8");
  assert.deepEqual(decodeUploadChunkPayload({ content_base64: raw.toString("base64") }), raw);
  assert.deepEqual(
    decodeUploadChunkPayload({
      content_base64: `data:application/octet-stream;base64,${raw.toString("base64")}`,
    }),
    raw,
  );
  const binary = Buffer.from([0xfb, 0xff, 0xef, 0x00, 0x80]);
  const urlSafe = binary
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  assert.deepEqual(decodeUploadChunkPayload({ content_base64: urlSafe }), binary);
  const spaced = raw.toString("base64").replace(/(.{4})/g, "$1\n");
  assert.deepEqual(decodeUploadChunkPayload({ content_base64: spaced }), raw);
  assert.equal(decodeUploadChunkPayload({ content: "中文块" }).toString("utf8"), "中文块");

  assert.throws(() => decodeUploadChunkPayload({}), /Provide 'content_base64'/);
  assert.throws(
    () => decodeUploadChunkPayload({ content_base64: "not base64!!!" }),
    /Invalid base64/,
  );
  assert.throws(() => decodeUploadChunkPayload({ content_base64: "ab=" }), /bad padding/);
  assert.throws(() => decodeUploadChunkPayload({ content_base64: "a" }), /bad length/);
  assert.throws(
    () => decodeUploadChunkPayload({ content_base64: "data:text/plain;base64," }),
    /'content_base64' is empty/,
  );
  assert.throws(
    () => decodeUploadChunkPayload({ content: "a".repeat(MAX_CHUNK_BYTES + 1) }),
    /Chunk too large/,
  );
});

test("beginUploadSession validates inputs, sanitizes filename and hides session from listUploads", async () => {
  const before = await listUploads();
  await assert.rejects(
    () => beginUploadSession({ filename: "", totalChunks: 1 }),
    /'filename' is required/,
  );
  for (const bad of [0, -1, 1.5, Number.NaN, 10001]) {
    await assert.rejects(
      () => beginUploadSession({ filename: "a.txt", totalChunks: bad }),
      /total_chunks/,
    );
  }
  await assert.rejects(
    () => beginUploadSession({ filename: "a.txt", totalChunks: 1, sizeBytes: 0 }),
    /empty/,
  );
  await assert.rejects(
    () =>
      beginUploadSession({
        filename: "a.txt",
        totalChunks: 1,
        sizeBytes: MAX_UPLOAD_BYTES + 1,
      }),
    /File too large: max 1 MB/,
  );

  const session = await beginUploadSession({
    filename: "../../secret/我的 书?.epub",
    totalChunks: 2,
    mime: "application/custom",
    sizeBytes: 10,
  });
  try {
    assert.match(session.uploadId, /^[a-f0-9]{32}$/);
    assert.equal(session.filename, "我的 书_.epub");
    assert.equal(session.mime, "application/custom");
    assert.equal(session.totalChunks, 2);
    assert.equal(session.receivedChunks, 0);
    assert.deepEqual(session.receivedChunkIndexes, []);
    assert.equal(session.nextChunkIndex, 0);
    assert.equal(session.receivedBytes, 0);
    assert.equal(session.allChunksReceived, false);
    assert.equal(session.completed, false);
    assert.equal(session.maxChunkBytes, MAX_CHUNK_BYTES);
    assert.equal(session.recommendedChunkBytes, RECOMMENDED_CHUNK_BYTES);
    assert.equal(session.maxUploadBytes, MAX_UPLOAD_BYTES);
    assert.equal(session.maxChunks, 10000);

    assert.ok(MCP_UPLOADS_DIR.startsWith(`${UPLOADS_DIR}/`));
    assert.equal(path.basename(MCP_UPLOADS_DIR), ".mcp-uploads");
    const dir = path.join(MCP_UPLOADS_DIR, session.uploadId);
    const meta = JSON.parse(await fs.readFile(path.join(dir, "session.json"), "utf8"));
    assert.equal(meta.uploadId, session.uploadId);
    assert.equal(meta.filename, "我的 书_.epub");

    // Chunk files and metadata inside the hidden session never show up as uploads.
    await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 1,
      data: Buffer.from("secret-part"),
    });
    assert.equal((await listUploads()).length, before.length);
    assert.equal(await resolveUpload(session.uploadId), null);
  } finally {
    await abortUploadSession(session.uploadId).catch(() => undefined);
  }
});

test("uploadSessionChunk accepts out-of-order chunks, retries overwrite, validates and finishUploadSession assembles in order", async () => {
  const beforeCount = (await listUploads()).length;
  const session = await beginUploadSession({ filename: "notes.txt", totalChunks: 3 });
  let record;
  try {
    const p2 = await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 2,
      data: Buffer.from("upload!"),
    });
    assert.equal(p2.chunkIndex, 2);
    assert.equal(p2.chunkBytes, 7);
    assert.equal(p2.receivedChunks, 1);
    assert.deepEqual(p2.receivedChunkIndexes, [2]);
    assert.equal(p2.nextChunkIndex, 0);
    assert.equal(p2.receivedBytes, 7);
    assert.equal(p2.allChunksReceived, false);
    assert.equal(p2.completed, false);

    const p0 = await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 0,
      data: Buffer.from("hello "),
      totalChunks: 3,
    });
    assert.deepEqual(p0.receivedChunkIndexes, [0, 2]);
    assert.equal(p0.nextChunkIndex, 1);
    assert.equal(p0.receivedBytes, 13);

    // Idempotent retry of the same chunk leaves progress unchanged.
    const retry = await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 0,
      data: Buffer.from("hello "),
    });
    assert.deepEqual(retry.receivedChunkIndexes, [0, 2]);
    assert.equal(retry.receivedBytes, 13);
    assert.equal(retry.nextChunkIndex, 1);

    // Overwriting a chunk replaces its bytes and adjusts size accounting.
    const overwrite = await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 0,
      data: Buffer.from("HELLO "),
    });
    assert.equal(overwrite.receivedBytes, 13);
    assert.equal(overwrite.receivedChunks, 2);

    await assert.rejects(
      () =>
        uploadSessionChunk({
          uploadId: session.uploadId,
          chunkIndex: 1,
          totalChunks: 4,
          data: Buffer.from("x"),
        }),
      /does not match/,
    );
    await assert.rejects(
      () =>
        uploadSessionChunk({
          uploadId: session.uploadId,
          chunkIndex: 3,
          data: Buffer.from("x"),
        }),
      /out of range/,
    );
    await assert.rejects(
      () =>
        uploadSessionChunk({
          uploadId: session.uploadId,
          chunkIndex: -1,
          data: Buffer.from("x"),
        }),
      /non-negative integer/,
    );
    await assert.rejects(
      () =>
        uploadSessionChunk({
          uploadId: session.uploadId,
          chunkIndex: 1,
          data: Buffer.alloc(0),
        }),
      /Chunk is empty/,
    );
    await assert.rejects(
      () =>
        uploadSessionChunk({
          uploadId: session.uploadId,
          chunkIndex: 1,
          data: Buffer.alloc(MAX_CHUNK_BYTES + 1),
        }),
      /Chunk too large/,
    );
    await assert.rejects(
      () =>
        uploadSessionChunk({
          uploadId: "not-a-session",
          chunkIndex: 0,
          data: Buffer.from("x"),
        }),
      /Invalid uploadId/,
    );
    await assert.rejects(
      () =>
        uploadSessionChunk({
          uploadId: "0123456789abcdef0123456789abcdef",
          chunkIndex: 0,
          data: Buffer.from("x"),
        }),
      /Upload session not found/,
    );

    // Finishing early reports the missing chunk and keeps the session resumable.
    await assert.rejects(
      () => finishUploadSession(session.uploadId),
      /incomplete: missing 1 of 3 chunk\(s\) \[1\]/,
    );
    assert.ok(
      await fs.stat(path.join(MCP_UPLOADS_DIR, session.uploadId, "chunk-000000.part")),
    );

    const p1 = await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 1,
      data: Buffer.from("chunked "),
    });
    assert.equal(p1.receivedChunks, 3);
    assert.deepEqual(p1.receivedChunkIndexes, [0, 1, 2]);
    assert.equal(p1.nextChunkIndex, null);
    assert.equal(p1.allChunksReceived, true);
    assert.equal(p1.completed, true);

    await assert.rejects(() => finishUploadSession("bad id"), /Invalid uploadId/);
    await assert.rejects(
      () => finishUploadSession("0123456789abcdef0123456789abcdef"),
      /Upload session not found/,
    );

    // Incomplete sessions are still invisible to list_uploads.
    assert.equal((await listUploads()).length, beforeCount);

    const finished = await finishUploadSession(session.uploadId);
    record = finished.record;
    assert.equal(record.name, "notes.txt");
    assert.equal(record.extension, ".txt");
    assert.equal(record.size, 21);
    assert.equal(record.mime, "text/plain; charset=utf-8");
    assert.equal(
      await fs.readFile(uploadFilePath(record), "utf8"),
      "HELLO chunked upload!",
    );
    await assert.rejects(() => fs.access(path.join(MCP_UPLOADS_DIR, session.uploadId)));
    await assert.rejects(
      () => finishUploadSession(session.uploadId),
      /Upload session not found/,
    );

    const listed = await listUploads();
    assert.equal(listed.length, beforeCount + 1);
    assert.ok(listed.some((u) => u.id === record.id));
    assert.ok(listed.every((u) => !u.storedName.includes(".mcp-uploads")));
  } finally {
    if (record) await deleteUpload(record.id).catch(() => undefined);
    await abortUploadSession(session.uploadId).catch(() => undefined);
  }
});

test("binary chunks decoded from per-chunk base64 assemble byte-exact", async () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const chunks = [bytes.subarray(0, 100), bytes.subarray(100, 200), bytes.subarray(200)];
  const session = await beginUploadSession({
    filename: "blob.bin",
    totalChunks: chunks.length,
    sizeBytes: bytes.length,
  });
  let record;
  try {
    // Out of order, each chunk encoded independently.
    for (const index of [2, 0, 1]) {
      const data = decodeUploadChunkPayload({
        content_base64: chunks[index].toString("base64"),
      });
      await uploadSessionChunk({ uploadId: session.uploadId, chunkIndex: index, data });
    }
    record = (await finishUploadSession(session.uploadId)).record;
    assert.equal(record.name, "blob.bin");
    assert.equal(record.size, bytes.length);
    assert.equal(record.mime, "application/octet-stream");
    assert.deepEqual(await fs.readFile(uploadFilePath(record)), bytes);
  } finally {
    if (record) await deleteUpload(record.id).catch(() => undefined);
    await abortUploadSession(session.uploadId).catch(() => undefined);
  }
});

test("abortUploadSession discards partial chunks and rejects later operations", async () => {
  const beforeCount = (await listUploads()).length;
  const session = await beginUploadSession({ filename: "partial.epub", totalChunks: 2 });
  await uploadSessionChunk({
    uploadId: session.uploadId,
    chunkIndex: 0,
    data: Buffer.from("partial"),
  });
  const dir = path.join(MCP_UPLOADS_DIR, session.uploadId);
  assert.ok(await fs.stat(path.join(dir, "chunk-000000.part")));
  const aborted = await abortUploadSession(session.uploadId);
  assert.deepEqual(aborted, { uploadId: session.uploadId, aborted: true });
  await assert.rejects(() => fs.access(dir));
  await assert.rejects(() => abortUploadSession(session.uploadId), /Upload session not found/);
  await assert.rejects(
    () =>
      uploadSessionChunk({
        uploadId: session.uploadId,
        chunkIndex: 1,
        data: Buffer.from("x"),
      }),
    /Upload session not found/,
  );
  await assert.rejects(
    () => finishUploadSession(session.uploadId),
    /Upload session not found/,
  );
  await assert.rejects(() => abortUploadSession("../../etc"), /Invalid uploadId/);
  assert.equal((await listUploads()).length, beforeCount);
});

test("upload sessions enforce MAX_UPLOAD_BYTES and clean up on failure", async () => {
  const chunkA = Buffer.alloc(600 * 1024, 0x61);
  const session = await beginUploadSession({ filename: "large.bin", totalChunks: 2 });
  let record;
  try {
    await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 0,
      data: chunkA,
    });
    await assert.rejects(
      () =>
        uploadSessionChunk({
          uploadId: session.uploadId,
          chunkIndex: 1,
          data: Buffer.alloc(600 * 1024, 0x62),
        }),
      /File too large: max 1 MB/,
    );
    // The rejected oversized chunk was not stored.
    const listedChunks = (
      await fs.readdir(path.join(MCP_UPLOADS_DIR, session.uploadId))
    ).filter((name) => name.startsWith("chunk-"));
    assert.deepEqual(listedChunks, ["chunk-000000.part"]);
    // Shrinking an existing chunk via retry frees room for the rest.
    const shrunk = await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 0,
      data: Buffer.from("a"),
    });
    assert.equal(shrunk.receivedBytes, 1);
    await uploadSessionChunk({
      uploadId: session.uploadId,
      chunkIndex: 1,
      data: Buffer.from("b"),
    });
    record = (await finishUploadSession(session.uploadId)).record;
    assert.equal(await fs.readFile(uploadFilePath(record), "utf8"), "ab");
  } finally {
    if (record) await deleteUpload(record.id).catch(() => undefined);
    await abortUploadSession(session.uploadId).catch(() => undefined);
  }

  // If the assembled size exceeds the limit, finish fails and discards the session.
  const failing = await beginUploadSession({ filename: "tampered.bin", totalChunks: 1 });
  await uploadSessionChunk({
    uploadId: failing.uploadId,
    chunkIndex: 0,
    data: Buffer.from("ok"),
  });
  await fs.writeFile(
    path.join(MCP_UPLOADS_DIR, failing.uploadId, "chunk-000000.part"),
    Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x7a),
  );
  await assert.rejects(
    () => finishUploadSession(failing.uploadId),
    /File too large: max 1 MB/,
  );
  await assert.rejects(() => fs.access(path.join(MCP_UPLOADS_DIR, failing.uploadId)));
});

test("cleanupStaleUploadSessions removes stale sessions but keeps active ones", async () => {
  const active = await beginUploadSession({ filename: "active.txt", totalChunks: 1 });
  const stale = await beginUploadSession({ filename: "stale.txt", totalChunks: 2 });
  const orphan = await beginUploadSession({ filename: "orphan.txt", totalChunks: 1 });
  let record;
  try {
    await uploadSessionChunk({
      uploadId: stale.uploadId,
      chunkIndex: 0,
      data: Buffer.from("old"),
    });
    const orphanDir = path.join(MCP_UPLOADS_DIR, orphan.uploadId);
    await fs.rm(path.join(orphanDir, "session.json"));
    const old = new Date(Date.now() - STALE_UPLOAD_SESSION_MS - 60_000);
    await fs.utimes(orphanDir, old, old);

    const metaPath = path.join(MCP_UPLOADS_DIR, stale.uploadId, "session.json");
    const meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
    meta.updatedAt = new Date(
      Date.now() - STALE_UPLOAD_SESSION_MS - 60_000,
    ).toISOString();
    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2));

    const removed = await cleanupStaleUploadSessions();
    assert.ok(removed.includes(stale.uploadId));
    assert.ok(removed.includes(orphan.uploadId));
    assert.ok(!removed.includes(active.uploadId));
    await assert.rejects(() => fs.access(path.join(MCP_UPLOADS_DIR, stale.uploadId)));
    await assert.rejects(() => fs.access(orphanDir));
    assert.ok(await fs.stat(path.join(MCP_UPLOADS_DIR, active.uploadId)));

    // The active session still works after cleanup.
    await uploadSessionChunk({
      uploadId: active.uploadId,
      chunkIndex: 0,
      data: Buffer.from("still here"),
    });
    record = (await finishUploadSession(active.uploadId)).record;
    assert.equal(await fs.readFile(uploadFilePath(record), "utf8"), "still here");
  } finally {
    if (record) await deleteUpload(record.id).catch(() => undefined);
    await abortUploadSession(active.uploadId).catch(() => undefined);
    await abortUploadSession(stale.uploadId).catch(() => undefined);
    await abortUploadSession(orphan.uploadId).catch(() => undefined);
  }
});
