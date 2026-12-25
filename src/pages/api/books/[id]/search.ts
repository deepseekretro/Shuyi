import type { APIRoute } from "astro";
import { searchTranslatedBook } from "@/lib/book-search";
import { BOOK_SEARCH_QUERY_LIMIT } from "@/lib/reader-search";
import { getBook } from "@/lib/translations";

export const prerender = false;

export const GET: APIRoute = async ({ params, request, url }) => {
  const id = String(params.id ?? "");
  const query = (url.searchParams.get("q") ?? "").trim();
  const headers = { "Cache-Control": "no-store" };
  if (!/^[a-f0-9]{12}$/i.test(id)) {
    return Response.json({ ok: false, error: "书籍编号无效。" }, { status: 400, headers });
  }
  if (!query || query.length > BOOK_SEARCH_QUERY_LIMIT) {
    return Response.json({ ok: false, error: `请输入 1 至 ${BOOK_SEARCH_QUERY_LIMIT} 个字符的搜索词。` }, { status: 400, headers });
  }
  const book = await getBook(id);
  if (!book) return Response.json({ ok: false, error: "未找到书籍。" }, { status: 404, headers });
  try {
    const result = await searchTranslatedBook(book, query, request.signal);
    return Response.json({ ok: true, ...result }, { headers });
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 408, headers });
    console.error("[book search]", error);
    return Response.json({ ok: false, error: "正文搜索失败，请稍后重试。" }, { status: 500, headers });
  }
};
