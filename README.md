# 书译 Shuyi

Astro + Cult UI 构建的图书翻译工作台：上传 EPUB / PDF / MOBI，由大模型通过 MCP 翻译为中文，并在线浏览译文与插图。

## 功能

- 文件上传（`uploads/`）与 MCP 工具接口，供外部 LLM 主动读取分析
- EPUB / PDF / MOBI（含 KF8 / AZW3）整本中文翻译（`translations/`）与虚拟目录浏览（`/library`）
- 上传 EPUB / PDF / MOBI 后自动启动翻译流程并发送 `book.translate_requested` Webhook，由大模型通过 MCP 读取原文并写回译文
- 前端「译书」标签页采用类似 Tiny Tiny RSS 的三栏布局：
  - 左栏：书库分类（「上传的书籍」/「翻译过的书籍」）与数量、刷新、复制 `/library` 路径
  - 中栏：当前分类下的书籍列表（封面、标题、作者、翻译状态与进度），点击书籍展开 / 折叠章节目录，点击章节在右栏阅读
  - 右栏：中文阅读区与书籍详情，支持阅读历史后退 / 前进（按钮或 `Alt + ←/→`）、全屏阅读（按钮或 `F`，`Esc` 退出）、上一章 / 下一章（全屏时 `←/→`）、复制虚拟路径与打开原文
- 阅读器支持中文字体切换（思源黑体 / 思源宋体 / 霞鹜文楷 / 系统默认）与字号调整（13–24px），偏好保存在浏览器 `localStorage`；阅读区与目录列表始终显示可见滚动条
- 书籍封面：EPUB / MOBI 自动提取封面图，PDF 渲染首页为封面，结果缓存到 `translations/<bookId>/cover.*`；无封面时返回纯色扁平 SVG 兜底。封面接口：`GET /api/books/[id]/cover`
- 书籍插图：EPUB / MOBI 中的图片在解析阶段提取到 `translations/<bookId>/images/`，原文与译文用 `![说明](../images/img-0001.jpg)` 占位保留，阅读器通过 `GET /api/books/[id]/images/[name]` 展示（加载失败显示占位卡片）；保存译文时若模型漏掉图片占位会自动补回
- 插图文字翻译与重建：不使用 OCR 工具，而是通过 MCP `get_book_image`（或 `read_virtual_file` 读取 `/library/<bookId>/images/<name>`）把图片直接作为 MCP image content 喂给多模态大模型并附带提示词；模型识别外文文字、翻译为简体中文并重建图片（图像编辑/生成工具输出 base64，或生成完整 SVG），再用 `save_book_image` 提交。原图备份在 `translations/<bookId>/images/original/`，阅读器自动显示重建后的中文图片；无外文文字或已是中文的图片用 `mark_skipped: true` 标记
- 删除上传文件（前端或 `DELETE /api/uploads/[name]`、MCP `delete_upload`）时会同步清理对应的翻译记录与译文目录，不残留「正在翻译」的书籍
- 健康检查：`GET /api/health`

## 上传接口

- `POST /api/upload`：`multipart/form-data`（字段 `file`），或 JSON `{ "filename": "a.md", "content": "..." }` / `{ "filename": "a.png", "content_base64": "..." }`
  - 上传 `.epub` / `.pdf` / `.mobi` / `.azw3` 时自动启动翻译流程并通知 Webhook
- `GET /api/uploads`：列出上传文件
- `GET /api/uploads/[id-or-storedName]`：读取 / 下载文件（`?download=1` 强制附件下载）
- `DELETE /api/uploads/[id-or-storedName]`：删除上传文件

默认单文件上限 50 MB，可通过 `LIBREGET_MAX_UPLOAD_BYTES` 调整；上传目录可通过 `LIBREGET_UPLOAD_DIR` 调整。

## 书籍翻译与虚拟目录

翻译由大模型驱动，不使用机器翻译接口：

1. 上传 `.epub`、`.pdf` 或 `.mobi`（含 `.azw3`）后，包装器解析原文，按章节（PDF 按页 / 分块，MOBI 按 spine）拆分为 `translations/<uploadId>/source/NNNN.md`，写入 `book.json`，并发送 `book.translate_requested` Webhook（携带本批章节列表 `batchChapters`）。
2. 上传（`POST /api/upload` 或 MCP `upload_file`）时会先同步完成预处理：解析 EPUB/PDF/MOBI、提取封面与全部插图、写出 `source/NNNN.md`、`book.json`、`toc.md`、`README.md`，完成后才返回；MCP `get_translation_job` 也会等待预处理结束。
3. 大模型只需调用 `get_translation_job` 获取任务与 `prompt`（已包含整书翻译、图片占位保留、插图文字翻译重建、书名、作者名与目录标题翻译要求），通过 `read_virtual_file` 读取原文，翻译为简体中文后用 `save_translation_chapter` 写回 `chapters/NNNN.md`；保存时必须同时传入中文 `title`，并调用 `update_translation_titles` 更新中文书名 `titleZh`、中文作者名 `authorZh` 与全部章节标题，确保 `toc.md`、`README.md` 与界面书名、作者、目录均为中文。
4. 插图处理：逐张调用 `get_book_image` 把图片直接交给多模态模型查看（不要使用 OCR 工具），将图中外文文字翻译为简体中文并重建图片，再调用 `save_book_image` 提交 `image_base64` 或 `svg`；没有外文文字或已是中文的图片传 `mark_skipped: true`。`get_translation_job` 返回 `pendingImages`，全部处理完后为空。
5. 每保存一章更新进度；当前批次完成后自动发送下一批 `book.translate_requested`；全部完成后发送 `book.translated`。

PDF 文本提取使用 `pdfjs-dist`（legacy build，纯 JS，无需系统 poppler）；扫描版 PDF 无可提取文本时会标记失败并发送 `book.failed`。MOBI / KF8 解析使用 `@lingo-reader/mobi-parser`，支持 MOBI6 与 KF8/AZW3，自动提取封面、插图与目录标题。

接口：

- `GET /api/books`：列出译文书籍与进度
- `POST /api/books/translate`：`{ "id": "<uploadId>", "force": false }` 启动 / 继续 / 重新开始翻译
- `GET /api/books/[id]`：书籍详情与章节目录
- `DELETE /api/books/[id]`：删除译文
- `GET /api/vfs?path=/library`：列出虚拟目录（书籍文件夹 → `source/`、`chapters/`、`images/`、`toc.md`、`README.md`、`book.json`）
- `GET /api/vfs/file?path=/library/<id>/chapters/0001.md`：读取虚拟文件（`?raw=1` 返回原始 Markdown）

## MCP 接口

- Endpoint：`POST /api/mcp`（Streamable HTTP，JSON-RPC 2.0）
- 工具：
  - `upload_file`：`filename` + `content`（文本）或 `content_base64`（二进制）；上传 EPUB / PDF / MOBI 会自动启动翻译
  - `list_uploads`：列出上传文件
  - `get_upload`：按 `id` 读取文本（txt/md/json/csv/pdf/docx 等）或图片内容
  - `delete_upload`：按 `id` 删除上传文件
  - `list_virtual_files`：列出 `/library` 虚拟目录中的译书、原文与章节
  - `read_virtual_file`：读取虚拟目录中的原文或译文文件（Markdown / JSON）；读取 `/library/<bookId>/images/<name>` 时直接返回 MCP image content 与插图翻译提示词
  - `get_translation_job`：`bookId`，返回 `ready`、`imageCount`、`imagesTranslated`、`imagesSkipped`、`pendingImages`、`imagePrompt`、可直接使用的翻译提示词 `prompt`（含整书翻译、图片占位保留 `![说明](../images/xxx.jpg)`、插图文字翻译重建、书名、作者名与目录翻译要求）、进度、待译章节、当前批次 `batch`、`batchChapters`、作者翻译状态 `authorZhTranslated`，以及目录标题 `toc` 与 `tocTranslationRequired`
  - `list_book_images`：`bookId`，列出插图文件名、URL、是否已翻译 / 跳过、`pendingImages` 与提示词
  - `get_book_image`：`bookId`、`name`，直接返回图片内容（MCP image content）和提示词，要求多模态模型查看图片、翻译外文文字并重建图片（不使用 OCR）
  - `save_book_image`：`bookId`、`name`，提交重建后的 `image_base64`（PNG/JPEG/WebP/GIF）或完整 `svg`（服务端用 Noto Sans SC 渲染）；`mark_skipped: true` 标记无需翻译的图片；原图备份到 `images/original/`
  - `save_translation_chapter`：`bookId`、`chapter`（序号或章节 id）、`title`（简体中文章节标题，必填）、`content`（中文 Markdown）；保存译文并推进进度 / 触发下一批；原文中的图片占位若缺失会自动补回译文末尾
  - `update_translation_titles`：`bookId`、可选 `titleZh`（中文书名）、可选 `authorZh`（中文作者名）、可选 `titles`（`[{ chapter, title }]` 中文目录标题）；更新 `book.json` 并重新生成 `toc.md` / `README.md`

辅助脚本 `scripts/shuyi-mcp.mjs` 封装了常用 MCP 调用（供自动化 Agent 使用）：

```sh
node scripts/shuyi-mcp.mjs job <bookId>
node scripts/shuyi-mcp.mjs read /library/<bookId>/source/0001.md
node scripts/shuyi-mcp.mjs save <bookId> 1 "第一章 中文标题" /tmp/opencode/chapter-0001.md
node scripts/shuyi-mcp.mjs titles <bookId> /tmp/opencode/titles.json
node scripts/shuyi-mcp.mjs images <bookId>
node scripts/shuyi-mcp.mjs image <bookId> img-0001.jpg /tmp/opencode/img-0001.jpg
node scripts/shuyi-mcp.mjs save-image <bookId> img-0001.jpg /tmp/opencode/rebuilt.png
node scripts/shuyi-mcp.mjs save-image <bookId> img-0002.jpg --skip
```

MCP 客户端配置示例（Streamable HTTP）：

```json
{
  "mcpServers": {
    "shuyi": {
      "type": "http",
      "url": "https://<your-domain>/api/mcp"
    }
  }
}
```

## Webhook 通知

翻译流程事件会向 `LIBREGET_NOTIFY_WEBHOOK` 发送 POST JSON，并附带 `x-signature: sha256=<HMAC-SHA256 hex>` 签名头（使用 `LIBREGET_WEBHOOK_SECRET` 对原始请求体签名）：

- `book.translate_requested`：`bookId`、`uploadId`、`title`、`sourceType`、`totalChapters`、`translatedChapters`、`pendingCount`、`batch`、`batchChapters`（`index`、`id`、`title`、`sourcePath`）、`sourceDir`、`tocPath`、`mcpEndpoint`
- `book.translated`：`bookId`、`uploadId`、`title`、`titleZh`、`author`、`authorZh`、`sourceType`、`chapters`、`charCount`、`libraryPath`、`tocPath`、`mcpEndpoint`、`translationMode`
- `book.failed`：`bookId`、`uploadId`、`title`、`sourceType`、`error`

当前配置在 `.env` 中（已 gitignore）：

```sh
LIBREGET_NOTIFY_WEBHOOK=https://<daex-webhook-url>
LIBREGET_WEBHOOK_SECRET=<signing-secret>
```

启动时加载：`node --env-file=.env dist/server/entry.mjs`。通知失败时书籍会标记为 `error` 并提示重试（可在前端或 `POST /api/books/translate` 重试）。

## 开发

```sh
pnpm install
pnpm build
HOST=127.0.0.1 PORT=4321 node --env-file=.env dist/server/entry.mjs
```
