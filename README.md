# 书译 Shuyi

Astro + Cult UI 构建的图书翻译工作台：上传 EPUB / PDF / MOBI / AZW3，由大模型通过 MCP 翻译为中文，并在线浏览译文与插图。

## 功能

- 文件上传（`uploads/`）与 MCP 工具接口，供外部 LLM 主动读取分析
- EPUB / PDF / MOBI（含 KF8 / AZW3）整本中文翻译（`translations/`）与虚拟目录浏览（`/library`）
- PDF 版式保留翻译：复制原始 PDF 的每一页（图片、图表、分页、双栏排版保持不动），用采样背景色覆盖原文区域并在原位置绘制中文译文，输出 `translations/<bookId>/translated.pdf`；原始 PDF 保持不变，通过独立接口提供原文 / 译文两个版本
- 上传 EPUB / PDF / MOBI / AZW3 后自动启动翻译流程，由大模型通过 MCP 读取原文并写回译文；配置 `LIBREGET_NOTIFY_WEBHOOK` 时可选发送 `book.translate_requested` Webhook，未配置则完全由 MCP 驱动
- 前端「译书」标签页采用类似 Tiny Tiny RSS 的三栏布局：
  - 左栏：书库分类（「上传的书籍」/「翻译过的书籍」）与数量、刷新、复制 `/library` 路径
  - 中栏：当前分类下的书籍列表（封面、标题、作者、翻译状态与进度），点击书籍展开 / 折叠章节目录，点击章节在右栏阅读
  - 右栏：中文阅读区与书籍详情，支持阅读历史后退 / 前进（按钮或 `Alt + ←/→`）、全屏阅读（按钮或 `F`，`Esc` 退出）、上一章 / 下一章（全屏时 `←/→`）、复制虚拟路径与打开原文
  - 术语表 UI：阅读工具栏与书籍详情提供「术语表」入口（保存后显示条数），弹窗内可查看、添加、行内编辑、删除词条（原文术语 / 中文译名 / 备注 / 分类）并保存到 `translations/<bookId>/glossary.json`；支持空状态、加载 / 保存 / 错误反馈与重新加载，关闭后不打断阅读 / 目录 / 滚动位置
  - PDF 书籍书卡与目录提供「PDF」/「阅读版式译文 PDF」入口，打开内置 PDF 阅读器：原文 / 译文一键切换（有译文时默认显示译文）、上一页 / 下一页与页码跳转、适应宽度 / 放大 / 缩小、全屏（全屏时 `←/→` 翻页）、新窗口打开；Markdown 章节与目录仍可照常阅读
  - 响应式布局：宽屏保持三栏 / 两栏布局；窄屏（<1024px）隐藏侧栏，通过顶部栏的菜单 / 目录按钮打开抽屉（带遮罩，点击章节或遮罩自动收起），按钮具备 ≥40px 触控区域，弹窗适配小视口且页面无横向溢出
  - 目录搜索：左栏 / 中栏目录支持中文与 English 关键词过滤（不区分大小写，可按章节序号搜索），带清除按钮、结果统计与空状态，按 `Esc` 清空；不影响「打开书籍时仅自动滚动到上次阅读章节一次」与目录滚动位置
  - 全书正文搜索：目录栏可切换到「搜索正文」，搜索当前书已保存的章节译文（中文与英文，英文不区分大小写），显示章节序号、标题与命中片段（高亮关键词），点击结果打开对应章节并滚动 / 高亮命中位置；结果最多 50 条（超出提示缩小范围），请求防抖并自动取消过期响应，与目录搜索互不干扰
  - EPUB 下载：阅读工具栏与书籍详情提供「下载 EPUB」，导出标准 EPUB 3 文件（仅含已译章节、封面、可用插图与中文目录）
  - 上传进度：弹窗实时显示已上传 / 总字节数、平滑后的上传速度与预计剩余时间（基于滑动窗口计算，无轮询定时器），并保留上传完成后的解析阶段细分进度
  - 正文与插图分开进度：书卡、列表、详情与翻译任务浮层分别显示 `正文 x/y 章`（PDF 为 `页`）与 `插图 x/y`（无插图时不显示），后端 `GET /api/books` / `listBooks` 仅新增派生字段，不改变 MCP 行为
  - 快捷键与反馈：按 `?` 或帮助按钮打开快捷键面板（`Alt+←/→`、`F`、`Esc`、`←/→`），补充 `:focus-visible` 焦点环、aria 标签与列表加载 / 空状态反馈
- 阅读器支持中文字体切换（思源黑体 / 思源宋体 / 霞鹜文楷 / 系统默认）与字号调整（13–24px），偏好保存在浏览器 `localStorage`；阅读区与目录列表始终显示可见滚动条
- 每本书的阅读进度记录：按书保存当前章节 / 章节内滚动位置（Markdown 章节）或当前页码 / 原文译文版本（PDF）与整书百分比，写入 `translations/<bookId>/reading-progress.json`；书卡、左栏阅读信息、目录与详情页显示进度，点击「阅读」/「继续阅读」自动回到上次位置，目录中标记上次读到的章节
- 书籍封面：EPUB / MOBI 自动提取封面图，PDF 渲染首页为封面，结果缓存到 `translations/<bookId>/cover.*`；无封面时返回纯色扁平 SVG 兜底。封面接口：`GET /api/books/[id]/cover`
- 书籍插图：EPUB / MOBI 中的图片在解析阶段提取到 `translations/<bookId>/images/`，原文与译文用 `![说明](../images/img-0001.jpg)` 占位保留，阅读器通过 `GET /api/books/[id]/images/[name]` 展示（加载失败显示占位卡片）；保存译文时若模型漏掉图片占位会自动补回
- 插图文字翻译与重建：不使用 OCR 工具，而是通过 MCP `get_book_image`（或 `read_virtual_file` 读取 `/library/<bookId>/images/<name>`）把图片直接作为 MCP image content 喂给多模态大模型并附带提示词；模型识别外文文字、翻译为简体中文并重建图片（图像编辑/生成工具输出 base64，或生成完整 SVG），再用 `save_book_image` 提交。原图备份在 `translations/<bookId>/images/original/`，阅读器自动显示重建后的中文图片；无外文文字或已是中文的图片用 `mark_skipped: true` 标记
- 删除上传文件（前端或 `DELETE /api/uploads/[name]`、MCP `delete_upload`）时会同步清理对应的翻译记录与译文目录，不残留「正在翻译」的书籍
- MCP 大规模 / 长文本支持：每本书共享术语表 `translations/<bookId>/glossary.json`（`get_glossary` / `update_glossary`）；列表接口与翻译任务支持 `offset` / `limit` 分页（`total` / `hasMore` / `nextOffset`）；`read_virtual_file` 支持 `offset` + `max_chars` 分块读取；超长章节可用 `save_translation_chapter_chunk` 分块保存，全部到齐后按与 `save_translation_chapter` 相同逻辑合并落盘；大文件上传可用 MCP 分块 / 断点续传 `begin_upload` → `upload_file_chunk` → `finish_upload`（`abort_upload` 放弃），避免单个超大 base64 JSON 请求
- 单书导出（Markdown / JSON / ZIP / EPUB）与整站备份 / 安全恢复（ZIP）：支持 HTTP 下载与 MCP `export_book` / `create_backup`，以及 HTTP `POST /api/backup/restore` 与 MCP `restore_backup` 恢复备份，详见下方「导出与备份」
- 后台解析恢复：解析任务状态（`queued` / `reading` / `extracting` / `writing` / `done` / `error`）持久化在 `translations/<bookId>/.preprocess-job.json`；服务启动（含首次上传前，由中间件触发）会自动恢复可安全续跑的排队 / 非强制任务，无法恢复的旧任务、被删除 / 过期完成或中断的 `force` 重解析会明确标记为 `error` 并提供 `retryable` 提示，不会复活已删除或已取消的数据；同一时间只解析一个大文件（按队列串行），失败不会占用后续任务
- 译文内容质量校验：`verify_translation` 保留原有硬性检查与返回字段，额外对每章做覆盖率 / 中文字符占比（未翻译检测）、Markdown 标题 / 段落结构漂移、数字 / 百分比 / 年份一致性、术语表译名一致性与图片占位检查；内容问题默认仅作为 `warnings` 返回（不改变 `ok`），传 `strict: true` 时警告也会使 `ok: false`。返回 `quality` 汇总、`contentChecks`（支持 `offset` / `limit` 分页的每章统计）、`suspiciousChapters`、`missingNumbers`、`glossaryInconsistencies`
- 健康检查：`GET /api/health`

## 上传接口

- `POST /api/upload`：`multipart/form-data`（字段 `file`），或 JSON `{ "filename": "a.md", "content": "..." }` / `{ "filename": "a.png", "content_base64": "..." }`
  - `multipart/form-data` 采用流式写盘，不把整块文件读入内存；超过上限立即中止、清理临时文件并返回 413
  - 上传 `.epub` / `.pdf` / `.mobi` / `.azw3` 时立即返回，原文解析在后台进行；前端轮询 `GET /api/books/[id]` 的 `book.preprocess`（`stage` / `label` / `progress`）显示「读取 → 解压/解析 → 提取章节与图片 → 封面 → 写入 → 生成目录 → 完成」等细分阶段；解析完成后自动启动翻译流程（配置了 Webhook 时通知 Webhook，否则等待 MCP 驱动）
- MCP 大文件分块上传：`upload_file` 适合小文件（单次请求，文本 `content` 或二进制 `content_base64`）；大文件（如大体积 EPUB / PDF / MOBI）用 `begin_upload`（`filename`、`total_chunks`，可选 `mime_type` / `size_bytes`）→ 多次 `upload_file_chunk`（`uploadId`、从 0 开始的 `chunk_index`、每块单独编码的 `content_base64` 或 UTF-8 `content`，单块原始字节上限 16 MB、建议 ≤ 4 MB；支持乱序与幂等重试覆盖）→ `finish_upload`（`uploadId`，必须集齐全部块后按序流式合并，返回与 `upload_file` 相同的 `file` / `url` / `mcp_endpoint` / `translation`）。`finish_upload` 默认等待预处理（与 `upload_file` 一致）；传 `wait_for_processing: false` 或 `async: true` 则立即返回 `translation.processing: true` 与 `bookPath`，再轮询 `GET /api/books/<id>` 的 `book.preprocess` 或调用 `get_translation_job`。未完成会话存放在 `uploads/.mcp-uploads/<uploadId>/`（不出现在 `list_uploads`、不计入上传列表和备份），完成 / `abort_upload` / 失败时自动清理，超过 24 小时未活动的会话会被机会式清理；总大小仍受 `LIBREGET_MAX_UPLOAD_BYTES`（默认 1 GB）限制
- `GET /api/uploads`：列出上传文件
- `GET /api/uploads/[id-or-storedName]`：读取 / 下载文件（`?download=1` 强制附件下载）
- `DELETE /api/uploads/[id-or-storedName]`：删除上传文件

默认单文件上限 1 GB，可通过 `LIBREGET_MAX_UPLOAD_BYTES` 调整；上传目录可通过 `LIBREGET_UPLOAD_DIR` 调整。

## 书籍翻译与虚拟目录

翻译由大模型驱动，不使用机器翻译接口：

1. 上传 `.epub`、`.pdf` 或 `.mobi`（含 `.azw3`）后，包装器解析原文，按章节（PDF 按页 / 分块，MOBI 按 spine）拆分为 `translations/<uploadId>/source/NNNN.md`，写入 `book.json`；配置了 `LIBREGET_NOTIFY_WEBHOOK` 时发送 `book.translate_requested` Webhook（携带本批章节列表 `batchChapters`），未配置时书籍保持「等待大模型通过 MCP 翻译」，由 MCP 直接驱动。
2. 预处理会解析 EPUB/PDF/MOBI、提取封面与全部插图、写出 `source/NNNN.md`、`book.json`、`toc.md`、`README.md`；网页 `POST /api/upload` 立即返回并在后台预处理（可通过 `book.preprocess` 查看阶段与进度），MCP `upload_file` 与 `finish_upload` 默认等待预处理完成后再返回（`finish_upload` 可用 `wait_for_processing: false` / `async: true` 改为后台预处理），MCP `get_translation_job` 也会等待预处理结束。
3. 大模型调用 `get_translation_job` 获取任务、翻译提示词与插图选择，通过 `read_virtual_file` 读取原文，翻译为简体中文后用 `save_translation_chapter` 写回 `chapters/NNNN.md`；保存时同时传入中文 `title`，并调用 `update_translation_titles` 更新中文书名 `titleZh`、中文作者名 `authorZh` 与全部章节标题。正文和书籍信息可独立于插图选择处理，始终保留图片占位符和路径。
4. 有待处理插图且用户尚未决定时，主 Agent 在对话中询问是否一并处理，并用 `process_illustrations` 记录答复。仅在用户同意后，按下方“插图工作流”交给多模态模型直接看图，不使用 OCR。选择只译正文时，保留原图及待处理状态，之后仍可同意处理。
5. 每保存一章更新进度；配置了 Webhook 时，当前批次完成后发送下一批 `book.translate_requested`，全部完成后发送 `book.translated`；未配置 Webhook 时不会报错，全部由 MCP 驱动。

PDF 文本提取使用 `pdfjs-dist`（legacy build，纯 JS，无需系统 poppler）；扫描版 PDF 无可提取文本时会标记失败并发送 `book.failed`。MOBI / KF8 解析使用 `@lingo-reader/mobi-parser`，支持 MOBI6 与 KF8/AZW3，自动提取封面、插图与目录标题。

### PDF 版式保留翻译

- 解析阶段：`extractPdf` 记录每页尺寸 / 旋转与文本块（标题 / 段落）的坐标、字号、对齐方式，块 ID 形如 `p1-b0`（第 1 页第 0 块），写入 `translations/<bookId>/layout.json`；`layout.chapters` 记录每个 Markdown 章节块与 PDF 文本块的对应关系（跨章节拆分的块用 `parts` 保存）。没有文字的页面（纯图片 / 空白页）也会保留在版式中。
- 翻译阶段：`save_translation_chapter` 保存章节后，按段落 / 标题数量与顺序把 Markdown 译文映射回 PDF 块（忽略图片占位与 `> [图片占位]` 行），写入 `translations/<bookId>/pdf-translations.json`，并自动重建 `translations/<bookId>/translated.pdf`。也可用 MCP `save_pdf_page_translation` 或 CLI `save-pdf` 直接按 `blockId` 提交译文（数组 `[{ "blockId": "p1-b0", "text": "中文" }]`、映射 `{ "p1-b0": "中文" }`，或 `{ "page": 1, "rebuild": true, "blocks": ... }`；空字符串表示删除该块译文）。
- 重建方式：用 `pdf-lib` 复制原始 PDF 页面，用 `pdfjs-dist` 渲染原页采样文字区域背景色并覆盖原文，再用 `pdf-lib` + `@pdf-lib/fontkit` 嵌入 `assets/fonts/NotoSansSC-Regular.otf` / `NotoSansSC-Bold.otf`（先用 HarfBuzz `subset-font` 按实际用到的字符做子集化，避免大体积 CFF 字体子集化损坏字形），按块宽高自动换行、缩放并绘制中文；输出先写临时文件再原子重命名。
- 状态字段：`book.json` 记录 `pdfLayout`、`pdfPageCount`、`translatedPdfFile`、`translatedPdfUpdatedAt`、`pdfBuildError`。重建失败（如缺少字体、原始 PDF 丢失）不会让章节保存失败，错误写入 `pdfBuildError` 并在阅读器 / 目录中提示，已保存的译文仍保留；全部 PDF 文本块都有译文时书籍标记为 `done`。
- 接口：`GET /api/books/[id]/pdf`（默认 `?variant=original` 返回原始 PDF，`?variant=translated` 返回版式译文 PDF；`Content-Disposition: inline`、`Cache-Control: no-store`、支持 `HEAD` 与 `Range` 206/416；译文尚未生成时返回 `409` JSON 并附带 `pdfBuildError`）。
- 已知限制：译文 PDF 通过覆盖原文区域实现，原文字符仍留在页面内容流中（复制 / 搜索可能同时得到原文与译文）；极长译文会自动缩小字号以尽量不溢出，但仍可能超出原块高度；复杂排版（旋转文字、竖排、表格内文字、艺术字）只能按提取到的文本块近似替换；扫描版 / 加密 / 损坏 PDF 无法提取文本，会在上传预处理阶段给出中文错误提示；缺少中文字体时不会生成译文 PDF，但章节译文仍可正常保存与阅读。

接口：

- `GET /api/books`：列出译文书籍与进度
- `POST /api/books/translate`：`{ "id": "<uploadId>", "force": false }` 启动 / 继续 / 重新开始翻译；`force: true` 会先在 `translations/.preprocess/<bookId>-<token>/` 暂存重新解析结果，成功后再原子替换 `translations/<bookId>/`，失败或中断时保留原有译文、术语表、进度并在 `book.preprocess` 中标记 `stage: "error"`、`retryable: true`（可再次调用重试）；同一 bookId 正在解析时重复请求复用同一任务
- `GET /api/books/[id]`：书籍详情与章节目录
- `DELETE /api/books/[id]`：删除译文
- `GET /api/vfs?path=/library`：列出虚拟目录（书籍文件夹 → `source/`、`chapters/`、`images/`、`toc.md`、`README.md`、`book.json`）
- `GET /api/vfs/file?path=/library/<id>/chapters/0001.md`：读取虚拟文件（`?raw=1` 返回原始 Markdown）；PDF 书籍还可读取 `layout.json`、`pdf-translations.json`、`translated.pdf`
- `GET /api/books/[id]/pdf?variant=original|translated`：在线查看 / 下载原始或版式译文 PDF（支持 Range）
- `GET /api/reading-progress`：列出所有书籍的阅读进度
- `GET / PUT / DELETE /api/books/[id]/reading-progress`：读取 / 保存 / 清除单本书的阅读进度（`kind` 为 `chapter` 或 `pdf`）
- `GET /api/books/[id]/export?format=md|json|zip|epub`：导出单本书（默认 `md`，支持 `HEAD`；返回附件下载与 UTF-8 文件名）
- `GET /api/books/[id]/search?q=关键词`：搜索当前书已保存的章节译文正文（中文与英文，英文不区分大小写；`q` 长度 1–120），返回最多 50 条命中（`hits` 含 `chapterId` / `chapterIndex` / `chapterTitle` / `line` / `offset` / `before` / `match` / `after`，超出时 `truncated: true`）；支持通过请求中止取消扫描，无效参数返回 `400`，书籍不存在返回 `404`
- `GET / PUT /api/books/[id]/glossary`：读取 / 保存单本书的术语表（与 MCP `get_glossary` / `update_glossary` 共用同一套校验、`withBookLock` 锁与原子写入；`PUT` 支持 `entries`、`remove`、`replace`，无效 book id / 载荷返回 `400`，书籍不存在返回 `404`）
- `GET /api/backup`：下载整站备份 ZIP（可选 `?includeUploads=1` 同时备份上传文件；支持 `HEAD`）
- `POST /api/backup/restore`：恢复备份 ZIP（`multipart/form-data` 字段 `file`、原始 `application/zip` 请求体，或 JSON `{ "uploadId": "...", "conflict": "skip|overwrite" }`；超过恢复大小上限返回 `413`，无效归档 / 参数返回 `400`，上传不存在返回 `404`）

## 导出与备份

### 单书导出

`GET /api/books/[id]/export?format=md|json|zip|epub`（无效 book id / 格式返回 `400` JSON，书籍不存在返回 `404`，仍在预处理或尚无章节返回 `409`；`markdown` 视作 `md`；`HEAD` 返回相同响应头与 `Content-Length`）：

- `format=md`（默认）：按阅读顺序合并的 Markdown，包含中文书名、`原书名`、`原作者：中文名（原名）`、目录与各章译文；未翻译或译文文件缺失的章节会给出占位提示而不是报错。`Content-Type: text/markdown; charset=utf-8`
- `format=json`：结构化 JSON（`format: "shuyi-book-export"`、`version: 1`、`exportedAt`、`book` 元数据、`chapters` 译文内容、存在时的 `glossary` 与 `readingProgress`），不包含 `currentBatch`、`preprocess`、封面路径等内部临时字段。`Content-Type: application/json; charset=utf-8`
- `format=zip`：可移植书籍包，包含 `README.md`、`toc.md`、`book.json`（同 JSON 导出结构）、存在时的 `glossary.json` / `reading-progress.json`、`chapters/*.md`、`source/*.md`、`images/`（重建后的中文插图）、`images/original/`（原图备份，若存在）与 `translated.pdf`（若存在）。`Content-Type: application/zip`
- `format=epub`：标准 EPUB 3 电子书（`application/epub+zip`）。第一个条目为未压缩、无 data descriptor 的 `mimetype`（`application/epub+zip`），随后是 `META-INF/container.xml`、`EPUB/book.opf`（`zh-CN` 语言、中文书名 / 作者、`dcterms:modified`、manifest / spine）、中文 `nav.xhtml` 目录、`book.css`、合法 XHTML 章节（仅包含已保存译文的章节，按阅读顺序进入 spine）与封面；正文图片占位会嵌入可用的已译 / 原图插图（WebP / BMP / SVG 会经 `@napi-rs/canvas` 转为 PNG），缺失或损坏的图片显示为 `［插图不可用：…］` 占位；无封面时生成含中文书名与作者的 SVG 兜底封面；章节内相对链接会改写为书内章节链接，外部链接保留，脚本 / 危险链接被移除。没有已译章节时返回 `409`；完全使用内置 ZIP 写入器，不依赖外部工具

ZIP 由内置的无依赖流式写入器生成（UTF-8 文件名、store / deflate 自适应），图片与 PDF 直接从磁盘流式写入临时归档，不会整本读入内存。EPUB 导出复用同一写入器，并通过 `satteri` 将 Markdown 译文渲染为结构化 XHTML。

### 整站备份

`GET /api/backup`（可选 `?includeUploads=1` / `true`）返回 `shuyi-backup-YYYYMMDD-HHMMSS.zip`：

- `manifest.json`：`version`、`createdAt`、`books`（包含 `book.json` 的书籍目录数）、`files`（归档内除 `manifest.json` 外的文件数）、`includesUploads`
- `translations/**`：全部译文目录（`book.json`、章节目录、原文、插图、`layout.json`、`translated.pdf`、阅读进度、术语表等）
- 可选 `uploads/**` 与 `uploads.json` 上传元数据列表（仅在 `includeUploads=1` 时）
- 自动跳过临时 / 半成品文件（`*.tmp`、`*.part`、`.DS_Store` 等）与符号链接，写入过程中文件瞬时消失不会导致备份失败；归档同样流式写盘并在下载结束后清理临时文件
- ZIP 写入器生成标准 ZIP32 归档；当条目数或单文件 / 偏移超过 ZIP32 上限（4 GiB / 65535 条）时会在写入损坏归档前明确报错并清理半成品，不会静默生成坏包。内置读取器支持读取 ZIP64 归档（EOCD64 / locator / ZIP64 extra 字段）

### 备份恢复

`POST /api/backup/restore` 与 MCP `restore_backup` 使用同一套恢复服务，返回相同的 JSON 摘要。恢复前会先在临时目录完整解包、校验 CRC32 与结构，确认无误后才应用到 `translations/` / `uploads/`（遵循 `LIBREGET_TRANSLATION_DIR` / `LIBREGET_UPLOAD_DIR`）。

HTTP 方式（三种请求体任选其一）：

- `multipart/form-data`：字段 `file` 为备份 ZIP，可选表单字段 `conflict=skip|overwrite`（流式写入临时文件，不把整个 ZIP 读入内存）
- 原始请求体：`Content-Type: application/zip`，可选查询参数 `?conflict=skip|overwrite`
- 已上传的 ZIP：`Content-Type: application/json`，`{ "uploadId": "<上传 id / storedName / 文件名>", "conflict": "skip|overwrite" }`（例如先通过 `POST /api/upload` 上传备份 ZIP）

MCP 方式（不通过工具参数传整包 base64）：

1. 用 `upload_file`（小包）或分块 `begin_upload` → `upload_file_chunk` → `finish_upload`（大包）上传备份 ZIP，得到 `file.id` / `file.storedName` / `file.name`，也可用 `list_uploads` 查找
2. 调用 `restore_backup`：`uploadId` 传上传 id、`storedName` 或原文件名（也支持别名 `filename`），可选 `conflict`（默认 `skip`）

冲突策略：

- `skip`（默认）：已存在的书籍目录（`translations/<bookId>`）与上传文件（`uploads/<12hex>__<name>`）保持不变并在摘要中报告为 skipped；不存在的书籍 / 上传正常恢复
- `overwrite`：已存在的书籍目录通过临时目录原子替换（失败时回滚到原目录，不合并旧文件）；已存在的上传文件安全覆盖；不会删除备份外的其他书籍或上传文件

校验与安全限制：

- 仅允许 `manifest.json`、`translations/<12位hex bookId>/**`、`uploads/<12位hex id>__<name>`、`uploads.json`；未知顶层文件 / 非法路径 / 目录穿越 / 绝对路径 / 反斜杠 / NUL / 重复路径 / 符号链接或特殊文件条目一律拒绝
- `manifest.json` 必须为 `{ version: 1, createdAt, books, files, includesUploads }` 且 `books` / `files` 计数与归档一致；每个书目录必须包含可解析且 `id` 与目录名一致的 `book.json`；`uploads.json` 元数据会校验版本、数量、`storedName` / 大小等，缺失上传文件允许恢复并给出 warning
- 自动跳过瞬时 / 半成品条目（`*.tmp`、`*.part`、`.mcp-uploads/**`）并记录 warnings；旧备份中 `translations/` 下的零散非书文件也会被安全跳过
- 加密 / 不支持的压缩方法 / 分卷 / 损坏 / 截断 / CRC 不匹配的 ZIP 会以清晰错误拒绝；限制条目数、单条目解压大小、总解压大小与压缩比以防 zip-bomb；超过恢复请求大小上限返回 `413`（`LIBREGET_MAX_RESTORE_BYTES`，默认等于 `LIBREGET_MAX_UPLOAD_BYTES` 即 1 GB）
- 单书应用通过 `withBookLock` 串行化；临时 staging / 回滚目录无论成功失败都会清理
- 返回摘要包含 `manifest`、`conflict`、`restoredBookIds` / `skippedBookIds` / `overwrittenBookIds`、`restoredBooks` / `overwrittenBooks`、`restoredUploads` / `skippedUploads` / `overwrittenUploads`、`uploadFiles` / `uploadFilesRestored` / `uploadFilesSkipped` / `uploadFilesOverwritten`、`restoredFiles`、`bytesExtracted`、`archiveSize`、`durationMs`、`warnings`、合并后的 `uploadsMetadata`

HTTP 状态码：成功 `200`；无效请求 / 冲突策略 / 归档 / 清单 / 书籍 / 上传条目 `400`；超过大小上限 `413`；JSON `uploadId` 找不到对应上传 `404`。`GET` / `HEAD /api/backup` 行为不变。

MCP 工具：

- `export_book`：`bookId`、可选 `format`（`md` / `json` / `zip`，仅用于返回选中项）；返回书名 / 作者 / 章节统计与 `md`、`json`、`zip` 三种格式的绝对 / 相对下载 URL（基于请求的 `publicBaseUrl`）
- `create_backup`：可选 `includeUploads: true`；返回书籍数、上传数、`relativeUrl` 与绝对下载 `url`；备份内容本身通过 HTTP 下载 ZIP 获取
- `restore_backup`：`uploadId`（必填，上传 id / storedName / 原文件名，也支持 `filename` 别名）、可选 `conflict`（`skip` 默认 / `overwrite`）；先上传备份 ZIP 再调用，返回与 `POST /api/backup/restore` 相同的摘要

## MCP 接口

- Endpoint：`POST /api/mcp`（Streamable HTTP，JSON-RPC 2.0）
- 工具：
  - `upload_file`：`filename` + `content`（文本）或 `content_base64`（二进制），适合小文件单次上传；上传 EPUB / PDF / MOBI 会自动预处理并等待完成后返回翻译元数据；大文件请改用下方分块上传工具
  - `begin_upload`：`filename`、`total_chunks`（1..10000，可选 `mime_type`、`size_bytes`）创建分块上传会话，返回 `uploadId`、`totalChunks`、`maxChunkBytes`（16 MB）、`recommendedChunkBytes`（4 MB）、`maxUploadBytes`、当前进度（`receivedChunks`、`receivedChunkIndexes`、`nextChunkIndex`、`receivedBytes`、`allChunksReceived`、`completed`）；会话位于 `uploads/.mcp-uploads/<uploadId>/`，不进入 `list_uploads`，24 小时未活动自动清理
  - `upload_file_chunk`：`uploadId`、`chunk_index`（从 0 开始）、`content_base64`（仅本块原始字节单独 base64 编码，支持 data URL 前缀）或 `content`（UTF-8 文本），可选 `total_chunks` 一致性校验；单块原始字节上限 16 MB（建议 ≤ 4 MB），支持乱序到达，重发同一 `chunk_index` 会原子覆盖（幂等重试），累计超过上传上限会拒绝，不触发最终保存
  - `finish_upload`：`uploadId`；必须已收到全部 `0..total_chunks-1` 块（缺失时返回缺失索引并保留会话以便续传），随后按索引顺序流式合并为临时文件并 `saveUploadFromPath` 落盘（不全量 `Buffer.concat`），清理会话目录并返回与 `upload_file` 一致的 `file` / `url` / `mcp_endpoint` / `translation`；EPUB / PDF / MOBI 默认同步预处理并返回 `translation`（失败时返回 `ready: false` 与 `error`）；`wait_for_processing: false` 或 `async: true` 立即返回 `translation.processing: true`、`bookPath`，可用 `GET /api/books/<bookId>`（`book.preprocess` / `book.status`）或 `get_translation_job` 轮询预处理结果与错误；合并 / 保存失败会清理会话目录
  - `abort_upload`：`uploadId`；丢弃未完成会话并删除其临时分块，返回 `{ ok: true, uploadId, aborted: true }`；已完成文件用 `delete_upload` 删除
  - `list_uploads`：列出上传文件；支持 `offset` / `limit` 分页（返回 `total`、`offset`、`limit`、`hasMore`、`nextOffset`）
  - `get_upload`：按 `id` 读取文本（txt/md/json/csv/pdf/docx 等）或图片内容
  - `delete_upload`：按 `id` 删除上传文件
  - `list_virtual_files`：列出 `/library` 虚拟目录中的译书、原文与章节（含 `glossary.json`）；支持 `offset` / `limit` 分页（返回 `total`、`offset`、`limit`、`hasMore`、`nextOffset`）
  - `read_virtual_file`：读取虚拟目录中的原文或译文文件（Markdown / JSON）；长文件用 `offset` + `max_chars` 分块读取（返回 `totalChars`、`truncated`、`hasMore`、`nextOffset`，把 `nextOffset` 作为下一次 `offset` 直到为 `null`）；读取 `/library/<bookId>/images/<name>` 时直接返回 MCP image content 与插图翻译提示词
  - `get_translation_job`：`bookId`、可选 `process_illustrations`，返回 `ready`、`imageCount`、`imagesTranslated`、`imagesSkipped`、`pendingImages`、插图范围 `illustrations`、术语表 `glossary`、翻译提示词 `prompt`、进度、待译章节、当前批次 `batch`、`batchChapters`、作者翻译状态 `authorZhTranslated`、目录标题 `toc` 和 `tocTranslationRequired`。仅当插图已获同意且有待处理项时返回 `imagePrompt`。PDF 书籍额外返回 `pdf`（版式、页数、输出状态与按页分组的文本块）。大列表分页：`offset` / `limit` 控制 `toc` / `book.chapters`，`image_offset` / `image_limit` 控制 `pendingImages`，`page_offset` / `page_limit` 控制 `pdf.pages`；跟随 `hasMore` / `nextOffset` 及 `pagination` 明细
  - `get_glossary`：`bookId`；读取本书共享术语表 `/library/<bookId>/glossary.json`（`translations/<bookId>/glossary.json`，结构 `{ version, entries: [{ source, target, note?, category? }], updatedAt }`）
  - `update_glossary`：`bookId`，`entries`（`[{ source, target, note?, category?, remove? }]`）、可选 `remove`（待删除的 source 列表）、可选 `replace`（`true` 时整体替换）；`source` / `target` 去空白后不可为空，按 `source` 去重（不区分大小写），在 `withBookLock` 下原子写入，返回 `added`、`updated`、`removed`、`unchanged`、`count` 与完整 `entries`
  - `plan_translation`：`bookId`、可选 `parts`、`prompt` 与 `process_illustrations`；返回待译章节、每章字数 / 块数 / 图片数、插图范围 `illustrations`、共享术语表 `glossary`、并行分段建议（默认按约 6 万字分段）与 `dispatch`。并行子 Agent 只翻译分配的章节正文与标题，主 Agent 负责插图选择
  - `verify_translation`：`bookId`、可选 `require_image_completion`、`strict`、`offset` / `limit`（分页每章统计）。检查正文、书名、作者、目录、图片占位和 PDF 版式及产物；始终返回 `pendingImages` 与 `pendingImagesTotal`。只有明确选择只翻正文时，待处理插图才不影响 `ok`；传 `require_image_completion: true` 可强制检查插图是否全部处理。`strict: true` 单独控制内容质量警告是否令验收失败（字符覆盖率、中文占比、结构、数字、术语、图片占位顺序）
  - `get_pdf_chapter_blocks`：`bookId`、可选 `include_block_ids`；返回 PDF 每章对应的版式块数量（及可选 blockId 列表），供远程批量保存前校验段落数
  - `list_book_images`：`bookId`，列出插图文件名、URL、是否已翻译 / 跳过、工作流状态（`status`、`mode`、`attempts`、`claimedBy`、`leaseExpiry`、`lastError`、`note`、`updatedAt`、`width`、`height`、`originalBackup`、`originalUrl`、`thumbUrl`）、`pendingImages`、`workflow` 摘要（计数、活跃 / 过期租约、最近错误、模式统计）与提示词；支持 `offset` / `limit` 分页（返回 `total`、`offset`、`limit`、`hasMore`、`nextOffset`）
  - `get_book_image`：`bookId`、`name`，可选 `original: true` 查看 `images/original/<name>` 原图备份；直接返回图片内容（MCP image content）和提示词，要求多模态模型查看图片、翻译外文文字并重建图片（不使用 OCR）
  - `save_book_image`：`bookId`、`name`，提交重建后的 `image_base64`（PNG/JPEG/WebP/GIF）或完整 `svg`（服务端用 Noto Sans SC 渲染）；图注模式传 `caption: "中文图注"` 或 `mode: "caption"` + `caption_zh`（保留原图在上、下方用 Noto Sans SC 渲染干净中文图注栏，支持 PNG/JPEG/WebP，输出沿用目标扩展名格式并遵守最大尺寸）；`mark_skipped: true` / `mode: "skip"` 标记无需翻译的图片；原图备份到 `images/original/`，成功后写入 `translatedImages` 并更新工作流状态
  - `claim_book_images`：`bookId`、可选 `count`（默认 5，最大 50）、`worker`（Agent 标识）、`lease_seconds`（默认 1800，最大 86400）、`include_prompt`；为待处理图片创建带租约的领取记录（过期租约自动回收重用），返回 `claimedNames`、每张图片的 `prompt` / URL / 历史失败信息、租约到期时间、剩余待处理摘要与 `nextSteps`。**领取不会标记完成，也不会改变 `book.json` 的 `translatedImages`、`skippedImages`、`pendingImages`**
  - `release_book_images`：`bookId`、`names` 或 `all: true`、可选 `worker`；释放未完成的领取租约（仅清理 claim，不改完成状态），返回 `releasedNames` 与未释放原因
  - `save_book_images`：`bookId`、`items`（数组：`name` + `image_base64` / `svg` / `caption` / `caption_zh` / `mode` / `mark_skipped`，可带 `worker`）、可选 `worker`；在 `withBookLock` 下逐项复用 `save_book_image` 的校验 / 渲染 / 原图备份 / 保存逻辑，单项失败不影响其他项且失败项不会被标记完成；返回 `savedCount`、`failedCount`、`partial`、逐项 `results`（`ok` / `error`）、`pendingImages` 摘要与工作流计数
  - `restore_book_images`：`bookId`、`names` 或 `all: true`、可选 `mark_skipped` / `as_skipped`（恢复为 `skipped` 而非 `pending`）、可选 `worker`；从 `images/original/<name>` 回滚到 `images/<name>`，清理领取记录并从 `translatedImages` / `skippedImages` 移回待处理（或标记跳过），更新历史；原图备份缺失时明确返回逐项错误
  - `get_image_workflow`：`bookId`；读取持久化工作流 `translations/<bookId>/image-workflow.json`（`version`、`updatedAt`、`images`），返回 `counts`（`total` / `pending` / `rebuilt` / `skipped` / `claimed` / `failed`）、活跃 / 过期领取、受限长度的 `pendingNames`、最近错误与历史、模式统计
  - `audit_book_images`：`bookId`；审计并校正工作流：待处理图片、`translatedImages` 对应文件缺失、不可读 / 损坏 / 零字节图片、已重建图片原图备份缺失或存在、`translatedImages` / `skippedImages` 重叠、无效尺寸 / 大小、过期或悬挂领取（stale claims）、文件检查明细（尺寸 / 大小 / 有效性）与受限长度的问题列表
  - `save_translation_chapter`：`bookId`、`chapter`（序号或章节 id）、`title`（简体中文章节标题，必填）、`content`（中文 Markdown）；保存译文并推进进度 / 触发下一批；原文中的图片占位若缺失会自动补回译文末尾；PDF 书籍会同步映射到版式文本块并重建 `translated.pdf`
  - `save_translation_chapter_chunk`：`bookId`、`chapter`、`title`（首块必填）、`chunk_index`（从 0 开始）、`total_chunks`、`content`、可选 `reset`；超长章节分块保存，分块暂存于 `translations/<bookId>/partials/<chapterId>.json`（在 `withBookLock` 下串行写入，未到齐不计入已译 / 不通过 `verify_translation`）；按 `chunk_index` 顺序校验，重发同一块覆盖（幂等重试），`reset: true` + `chunk_index: 0` 可重来；最后一块到齐后拼接并复用 `save_translation_chapter` 的完全相同逻辑落盘（占位校验、标题、进度 / 状态、PDF 同步、Webhook、清理临时分块），返回 `receivedChunks`、`receivedChunkIndexes`、`totalChunks`、`nextChunkIndex`、`completed`
  - `save_pdf_page_translation`：`bookId`、`blocks`（或别名 `translations`，数组 `[{ blockId, text }]` 或映射 `{ blockId: text }`）、可选 `page`（校验 blockId 属于该页）、可选 `rebuild`（默认 `true`）；按块保存 PDF 译文并重建 `translated.pdf`，返回 `updated`、`translatedPdfFile`、`pdfBuildError`、`warnings`
  - `rebuild_translated_pdf`：`bookId`，从已保存的 `pdf-translations.json` 重新生成版式译文 `translated.pdf`（配合 `LIBREGET_DEFER_PDF_REBUILD=true` 批量保存后统一重建）
  - `update_translation_titles`：`bookId`、可选 `titleZh`（中文书名）、可选 `authorZh`（中文作者名）、可选 `titles`（`[{ chapter, title }]` 中文目录标题）；更新 `book.json` 并重新生成 `toc.md` / `README.md`
  - `export_book`：`bookId`、可选 `format`（`md` / `json` / `zip` / `epub`）；返回导出元数据与 Markdown / JSON / ZIP / EPUB 下载 URL
  - `create_backup`：可选 `includeUploads`（默认 `false`）；返回整站备份 ZIP 的摘要与下载 URL
  - `restore_backup`：`uploadId`（上传 id / storedName / 原文件名，也支持 `filename`）、可选 `conflict`（`skip` 默认 / `overwrite`）；恢复已上传的备份 ZIP（先用 `upload_file` 或分块上传，不要把整包 base64 放进工具参数），返回与 `POST /api/backup/restore` 相同的恢复摘要

### 标准 Runbook（纯 MCP）

翻译流程完全由 MCP 工具驱动，不需要任何本地脚本；`plan` / `verify` / PDF 块数校验都在服务端完成：

1. 上传 EPUB/PDF/MOBI：小文件用 `upload_file` 单次上传；大文件用分块上传 `begin_upload`（`filename`、`total_chunks`）→ 按建议 ≤ 4 MB（原始字节硬上限 16 MB）逐块调用 `upload_file_chunk`（每块单独 base64 编码，可乱序、可幂等重试）→ `finish_upload`（`uploadId`），默认同步完成预处理并返回 `bookId` / `translation`。需要立即返回时 `finish_upload` 传 `wait_for_processing: false` 或 `async: true`，随后轮询 `GET /api/books/<bookId>` 的 `book.preprocess` 或调用 `get_translation_job`；中途放弃调用 `abort_upload`。单文件总大小遵循上传上限（默认 1 GB）。
2. `get_translation_job` 获取 `prompt`、章节列表、术语表 `glossary` 与进度；`plan_translation`（可选 `parts`、`prompt`）获取分段建议与 `dispatch` 并行子 Agent 派遣说明。主 Agent 按下方“插图选择”检查 `illustrations`。列表较大时用 `offset` / `limit`（以及 `image_offset` / `page_offset` 等）翻页，跟随 `hasMore` / `nextOffset`。
3. 翻译前调用 `get_glossary` 读取本书共享术语表，严格遵循已有译名；翻译中发现重要人名、地名、术语时用 `update_glossary` 增量添加（`replace: true` 可整体替换，`remove` 或 `entries: [{ source, remove: true }]` 删除），让并行子 Agent 与后续章节保持一致。
4. `read_virtual_file` 读取 `/library/<bookId>/source/NNNN.md`（长文件用 `offset` + `max_chars` 分块，直到 `nextOffset` 为 `null`），模型翻译后调用 `save_translation_chapter` 写回中文标题与译文；单章过长时改用 `save_translation_chapter_chunk`（`chunk_index` / `total_chunks` / 首块 `title`，可 `reset: true` 重来，分块未到齐不会计入已译），最后一块到齐后与 `save_translation_chapter` 同样落盘；PDF 可用 `get_pdf_chapter_blocks` 校验块数，或用 `save_pdf_page_translation` 按块保存。
5. `update_translation_titles` 写入 `titleZh`、`authorZh` 与全部中文目录标题。主 Agent 仅在 `illustrations.shouldProcess` 为 `true` 时按下方“插图工作流”安排处理。
6. 延迟重建模式下调用 `rebuild_translated_pdf` 统一生成 `translated.pdf`。
7. `verify_translation` 验收：`ok: true` 表示选定的范围通过。即使只译正文，图片占位也必须保留，且应向用户报告 `pendingImagesTotal`。需要对插图完成情况做完整验收时传 `require_image_completion: true`，需要内容质量警告也算失败时传 `strict: true`。

### 插图选择（MCP）

`get_translation_job` 和 `plan_translation` 都返回 `illustrations`，其中 `decision` 为 `undecided`（未决定）、`accepted`（同意）或 `declined`（只译正文与书籍信息），`pendingCount` 是全书待处理插图数，不受分页影响。有待处理插图且 `illustrations.decisionRequired: true` 时，主 Agent 在对话中向用户展示 `illustrations.question.text`，在收到答复前不领取、处理或跳过插图。正文、书名、作者和目录可先译；没有待处理插图时不询问。问题及 `question.tool`、`question.choices[].arguments` 包在工具的 JSON 文本结果中；当前 HTTP 端点没有原生 MCP 弹窗。

用户已明确偏好时，可直接用 `get_translation_job` 或 `plan_translation` 传 `process_illustrations: true`（同意）或 `false`（只译正文与书籍信息），不必再次询问。无交互调用方可传入已获授权的明确选择；没有偏好则省略参数，保持未决定。选择按书保存到 `illustration-choice.json`，后续请求省略参数会沿用已保存的选择。拒绝不会覆盖原图、改变占位符或把待处理插图标为跳过；日后传 `true` 可继续处理剩余插图。专门的插图 API/MCP 工具仍支持直接管理单张或多张图片。

### 插图工作流（批处理、断点续跑、可审计、可回滚）

每本书的插图工作流状态持久化在 `translations/<bookId>/image-workflow.json`（带 `version`，在 `withBookLock` 下原子写入，删除书籍时随目录清理，且不进入备份 / 导出）；`book.json` 中的 `translatedImages` / `skippedImages` 仍是完成状态的唯一事实来源：

1. `claim_book_images`（`count` 默认 5、最大 50；`worker` 标识并行 Agent；`lease_seconds` 默认 1800、最大 86400；可选 `include_prompt: true`）领取待处理图片。领取只写租约，不标记完成；租约过期的图片会被下一个 worker 自动重新领取。用 `release_book_images`（`names` 或 `all: true`，可按 `worker` 过滤）释放未完成领取。
2. 逐张用 `get_book_image` 查看（`original: true` 可看 `images/original/` 备份；也可通过 `GET /api/books/<id>/images/<name>` 查看，支持 `?variant=original`）。模型翻译外文文字后，用图像工具重建（`image_base64`）或生成完整 SVG；截图 / 对话框 / 界面等难重建图片使用图注模式：
   - `save_book_image` / `save_book_images` 单项传 `caption: "中文图注"`，或 `mode: "caption"` + `caption_zh: "中文图注"`；
   - 服务端保留原图在上方，在下方绘制干净的中文图注栏（Noto Sans SC，按宽度自动换行、字号与留白自适应，输出格式沿用 PNG/JPEG/WebP，遵守 8192px 最大尺寸），并备份原图、更新 `translatedImages` 与工作流 `mode: "caption"`。
3. `save_book_images`（`bookId`、`items`、可选 `worker`）批量提交重建 / 图注 / 跳过结果：在 `withBookLock` 下串行复用单张保存、校验与备份逻辑；每项返回 `ok` / `error`，部分失败不会把失败项标记完成（仍留在 `pendingImages` 可重试），返回 `savedCount`、`pendingImages` 摘要。
4. `restore_book_images`（`names` 或 `all: true`，可选 `mark_skipped` / `as_skipped`）从 `images/original/` 回滚误改图片、清理领取并恢复为待处理（或标记跳过）；原图备份缺失时返回明确错误。
5. `get_image_workflow` 查看总览（总数 / 待处理 / 已重建 / 已跳过 / 已领取 / 失败、活跃与过期租约、最近错误与历史、模式统计）；`audit_book_images` 审计文件缺失、不可读 / 零字节、原图备份缺失、`translatedImages` / `skippedImages` 重叠、无效尺寸 / 大小与过期领取。
6. 图片路由 `GET /api/books/<id>/images/<name>`：
   - `?variant=original`：返回 `images/original/<name>` 原图备份（缺失 404）；
   - `?thumb=1&w=360`：返回缓存 WebP 缩略图（`w` 限定 64..960，默认 360，缓存在 `images/.thumb-cache/`，支持与 `variant=original` 组合；非法参数 400，缺失 404，损坏 400）；阅读器插图使用 `loading="lazy"`、`decoding="async"` 与缩略图 URL，加载失败自动回退原图。
7. 已选择处理插图的任务可继续领取 `pendingImages` 中的图片，完成后用 `verify_translation` 验收。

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

## Webhook 通知（可选）

Webhook 为可选项：不配置 `LIBREGET_NOTIFY_WEBHOOK` 时不会发送任何通知，也不会因为没有 Webhook 报错，翻译完全由大模型通过 MCP 驱动。配置后，翻译流程事件会向 `LIBREGET_NOTIFY_WEBHOOK` 发送 POST JSON，并附带 `x-signature: sha256=<HMAC-SHA256 hex>` 签名头（使用 `LIBREGET_WEBHOOK_SECRET` 对原始请求体签名）：

- `book.translate_requested`：`bookId`、`uploadId`、`title`、`sourceType`、`totalChapters`、`translatedChapters`、`pendingCount`、`batch`、`batchChapters`（`index`、`id`、`title`、`sourcePath`）、`sourceDir`、`tocPath`、`mcpEndpoint`
- `book.translated`：`bookId`、`uploadId`、`title`、`titleZh`、`author`、`authorZh`、`sourceType`、`chapters`、`charCount`、`libraryPath`、`tocPath`、`mcpEndpoint`、`translationMode`；PDF 书籍附带 `translatedPdfPath`
- `book.failed`：`bookId`、`uploadId`、`title`、`sourceType`、`error`

如需启用，在 `.env` 中配置（已 gitignore）：

```sh
LIBREGET_NOTIFY_WEBHOOK=https://<daex-webhook-url>
LIBREGET_WEBHOOK_SECRET=<signing-secret>
```

启动时加载：`node --env-file=.env dist/server/entry.mjs`（没有 `.env` 时可直接 `node dist/server/entry.mjs`）。启用 Webhook 后通知失败时书籍会标记为 `error` 并提示重试（可在前端或 `POST /api/books/translate` 重试）；也可用 `LIBREGET_WEBHOOK_BATCHES=false` 显式关闭批次通知。

## 开发

```sh
pnpm install
pnpm build
pnpm test
HOST=127.0.0.1 PORT=4321 node --env-file=.env dist/server/entry.mjs
```

`pnpm test` 使用 Node 内置测试运行器（`node --test`），通过 `tests/register.mjs` 解析 `@/*` 别名并把 `LIBREGET_TRANSLATION_DIR` / `LIBREGET_UPLOAD_DIR` 指向临时目录，不会读写真实的 `translations/` 与 `uploads/`；覆盖纯 JS ZIP 读写（store / deflate / data descriptor / UTF-8 文件名 / ZIP64 读取 / 路径安全攻击 / CRC 与截断损坏 / zip-bomb 限制）、导出 Markdown / JSON / ZIP、整站备份（含 `includeUploads` 与临时文件 / 符号链接 / `.mcp-uploads` 会话过滤）、备份恢复（roundtrip、skip / overwrite、缺失上传、清单与结构校验、失败回滚、staging 清理、HTTP 200/400/404/413 与 MCP `restore_backup`）、上传扩展名嗅探与文件名清理、MCP 分块上传会话（乱序 / 幂等重试 / 校验 / 大小上限 / 清理与过期回收）、增强验收检查与术语表、阅读进度校验、VFS 路径安全、章节保存与标题更新、PDF 版式块解析 / 映射、插图工作流（领取 / 租约过期续跑、批量保存与部分失败、图注渲染、回滚、审计、持久化与清理、原图 / 缩略图路由与参数校验），以及前端体验辅助函数（上传测速 / ETA、目录过滤、正文与插图进度）、后台解析恢复（持久化任务状态、启动自动恢复安全任务、中断的 `force` 重解析保留旧译本 / 术语表并标记可重试、删除取消后不复活、并发入队去重与暂存目录清理）、标准 EPUB 3 结构导出（mimetype 首条未压缩、container / OPF / nav、仅已译章节、封面与插图、链接与危险协议处理、HTTP GET / HEAD 与 MCP `export_book`）和全书正文搜索（中英文与大小写不敏感、片段与偏移、结果上限、请求取消与路由校验）。测试与运行时均不依赖系统 `unzip` CLI。

`pnpm dev` / `pnpm build` 会先执行 `scripts/prepare-pdfjs.mjs`，把 `pdfjs-dist` 的 worker、cmaps 与 standard_fonts 复制到 `public/pdfjs/`（已 gitignore），供浏览器端 PDF 阅读器离线加载。中文字体默认读取 `assets/fonts/NotoSansSC-Regular.otf` 与 `NotoSansSC-Bold.otf`，也可用 `LIBREGET_FONT_DIR` 指定字体目录。

批量翻译 PDF 书籍时，可设置 `LIBREGET_DEFER_PDF_REBUILD=true`：逐章保存只写入译文与 `pdf-translations.json`，跳过每章重建整本 `translated.pdf`，等最后一章保存完成后再统一重建一次，避免数百章串行重建导致保存排队。
