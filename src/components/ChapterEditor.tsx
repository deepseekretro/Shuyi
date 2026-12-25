import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/lib/client-api";
import type { ChapterHistoryEntry, ChapterVersion } from "@/lib/translations";

interface ChapterResponse {
  version: ChapterVersion;
  history: ChapterHistoryEntry[];
}

export function ChapterEditor({ bookId, chapterId, onClose, onSaved }: {
  bookId: string;
  chapterId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const url = `/api/books/${encodeURIComponent(bookId)}/chapters/${encodeURIComponent(chapterId)}`;
  const [base, setBase] = useState<ChapterResponse | null>(null);
  const [preview, setPreview] = useState<{ kind: "latest" | "history"; data: ChapterResponse } | null>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const dirty = base !== null && (title !== base.version.title || content !== (base.version.content ?? ""));

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    const controller = new AbortController();
    void api<ChapterResponse>(url, { signal: controller.signal }).then((data) => {
      setBase(data);
      setTitle(data.version.title);
      setContent(data.version.content ?? "");
    }).catch((err: Error) => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => {
      controller.abort();
      dialog?.close();
    };
  }, [url]);

  const close = () => {
    if (!busy && (!dirty || window.confirm("放弃未保存的章节修改？"))) onClose();
  };

  const inspect = async (revision?: string) => {
    setBusy(true);
    setError("");
    try {
      const data = await api<ChapterResponse>(revision ? `${url}?revision=${encodeURIComponent(revision)}` : url);
      setPreview({ kind: revision ? "history" : "latest", data });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const useLatest = (keepDraft: boolean) => {
    if (!base || preview?.kind !== "latest") return;
    if (!keepDraft && dirty && !window.confirm("放弃未保存的草稿并采用最新版本？")) return;
    if (!keepDraft || title === base.version.title) setTitle(preview.data.version.title);
    if (!keepDraft || content === (base.version.content ?? "")) setContent(preview.data.version.content ?? "");
    setBase(preview.data);
    setPreview(null);
    setStale(false);
  };

  const save = async (restoreRevision?: string) => {
    if (!base || busy || stale) return;
    if (restoreRevision && !window.confirm(dirty
      ? "恢复此版本并放弃未保存的草稿？当前已保存的版本会保留在历史中。"
      : "恢复此版本？当前版本会保留在历史中。")) return;
    setBusy(true);
    setError("");
    try {
      await api(url, {
        method: restoreRevision ? "POST" : "PUT",
        body: JSON.stringify({
          expectedRevision: base.version.revision,
          ...(restoreRevision ? { revision: restoreRevision } : { title, content }),
        }),
      });
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setStale(true);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog ref={dialogRef} aria-label="编辑章节" onCancel={(event) => { event.preventDefault(); close(); }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto rounded-2xl border border-border bg-card text-foreground shadow-2xl backdrop:bg-foreground/25 backdrop:backdrop-blur-sm">
      <div className="space-y-4 p-4">
        <header className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <h2 className="font-semibold">编辑章节 {chapterId}</h2>
          <Button type="button" size="sm" variant="outline" onClick={close} disabled={busy}>关闭</Button>
        </header>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        {stale ? (
          <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
            <p role="alert">章节已被其他编辑者修改。草稿已保留，请查看最新版本后再继续。</p>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void inspect()}>查看最新版本</Button>
          </div>
        ) : null}
        {!base && !error ? <p role="status" className="text-sm text-muted-foreground">正在加载章节…</p> : null}
        {base ? (
          <>
            {preview ? (
              <p className="text-sm text-muted-foreground">{preview.kind === "latest" ? "最新版本（只读）" : "历史版本（只读）"}</p>
            ) : (
              <p className="text-xs text-muted-foreground">保留图片占位符；PDF 章节请保持标题与段落的数量和顺序。</p>
            )}
            <label className="block space-y-1 text-sm">
              <span>章节标题</span>
              <input className="block w-full rounded-lg border border-border bg-background px-3 py-2"
                value={preview?.data.version.title ?? title} readOnly={busy || !!preview} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <label className="block space-y-1 text-sm">
              <span>章节 Markdown</span>
              <textarea className="block min-h-36 w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-sm"
                rows={12} value={preview ? preview.data.version.content ?? "" : content} readOnly={busy || !!preview} onChange={(event) => setContent(event.target.value)} />
            </label>
            <div className="flex flex-wrap gap-2">
              {preview ? (
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setPreview(null)}>返回草稿</Button>
              ) : (
                <Button type="button" size="sm" disabled={busy || stale || !dirty || !title.trim() || !content.trim()} onClick={() => void save()}>保存章节</Button>
              )}
              {preview?.kind === "latest" ? (
                <>
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => useLatest(false)}>采用最新版本</Button>
                  {dirty ? (
                    <Button type="button" size="sm" disabled={busy} onClick={() => useLatest(true)}>保留我的修改，以此版本为基准</Button>
                  ) : null}
                </>
              ) : null}
              {preview?.kind === "history" ? (
                <Button type="button" size="sm" disabled={busy || stale} onClick={() => void save(preview.data.version.revision)}>恢复此版本</Button>
              ) : null}
            </div>
            <section className="space-y-2 border-t border-border pt-3" aria-label="章节修订历史">
              <h3 className="text-sm font-medium">修订历史</h3>
              {base.history.length ? (
                <ul className="space-y-1">
                  {base.history.map((item) => (
                    <li key={item.revision} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span>{item.title} · 替换于 {new Date(item.archivedAt).toLocaleString("zh-CN")}</span>
                      <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void inspect(item.revision)}>查看此版本</Button>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-xs text-muted-foreground">暂无历史版本</p>}
            </section>
          </>
        ) : null}
      </div>
    </dialog>
  );
}
