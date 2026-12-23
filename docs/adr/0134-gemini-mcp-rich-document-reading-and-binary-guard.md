# ADR-0134：Gemini MCP 多格式复杂文档读取工具（`read_document`）与二进制防乱码守卫

- 日期：2026-12-23（America/Los_Angeles）
- 状态：Implemented
- 关联：[ADR-0064](0064-protocol-compatibility.md)（线协议兼容边界）、[ADR-0101](0101-unified-skill-and-mcp-management.md)（统一 MCP 与技能管理）、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)（轻量级远程桌面与 Gemini MCP 隧道）、[ADR-0123](0123-skydive-inspired-desktop-control-mcp.md)（跨平台 `orbis-desktop-helper` 原生桥）、[ADR-0127](0127-freefall-aligned-desktop-control-mcp.md)（同轮次多模态融合与脱敏）、[ADR-0128](0128-host-package-footprint-and-self-verifying-pruning.md)（Host 发行包体积收敛与裁剪守卫）、[ADR-0129](0129-gemini-mcp-opt-in-agent-orchestration.md)（Gemini MCP 工具目录索引规范与进程路由隔离）

## 背景与问题归因

当外部多模态客户端（Gemini App / Web、Claude、ChatGPT 以及通过 `orbis-desktop-mcp` 本地 `stdio` 接入的编码助手）通过 Gemini MCP 访问用户本机文件时，PDF、Office 三件套（Word / Excel / PowerPoint）、开放文档（ODF）、Apple iWork、EPUB 电子书与科研笔记本（`.ipynb`）是最常见的高价值知识载体。经源码审计与主流 Agent（Claude Code、OpenAI Codex、`pi`）横向对比，当前 `packages/host/src/gemini-mcp/mcp-tools.ts` 存在 5 个结构性缺口：

1. **`read_file` 默认 UTF-8 路径缺少二进制与富文档拦截，静默输出乱码污染上下文**：
   - `mcp-tools.ts` 中的 `read_file` 在默认 `encoding: "utf8"` 下未做文件头魔数（Magic Bytes）或 `NUL` 字节检测，直接调用 `buf.toString("utf8")` 或 `StringDecoder("utf8")` 读取最多 `8 MiB`（`MAX_FULL_READ_BYTES`）。
   - 一旦模型对 `.pdf`（`%PDF-`）、`.docx`/`.xlsx`/`.pptx`/`.epub`（`PK\x03\x04` ZIP 容器）或 `.doc`/`.xls`/`.ppt`（`D0 CF 11 E0` OLE2 容器）误调 `read_file`，工具不会报错引导，而是直接把数兆 `U+FFFD` 替换符二进制乱码灌入大模型上下文并挤占 Relay 隧道带宽；同时，Windows 环境下常见的 UTF-16LE/BE（带 `FF FE` / `FE FF` BOM）日志与注册表导出文本也会因固定按 UTF-8 解码而混入空字节乱码。
2. **标准 MCP 工具返回协议仅通用承载 `text` 与 `image`，缺少面向复杂文档的只读原语**：
   - MCP `tools/call` 跨平台稳定支持的多模态内容块仅有 `{ type: "text" }` 与 `{ type: "image", data, mimeType }`（`McpContentBlock`），各宿主客户端无法在 `tools/call` 响应中直接消费原始 `.docx`、`.xlsx`、`.pptx` 或超大 `.pdf` 二进制流；而现有 `read_image` 仅支持 7 种光栅图像（`png`、`jpg`、`jpeg`、`webp`、`gif`、`heic`、`heif`）。
3. **退回 `run_command` 调外部脚本在纯净用户机器上开箱即败，且破坏只读权限语义**：
   - 主流 CLI Agent 依赖本地预装 `poppler-utils`（`pdftoppm`）、`pandoc`、`LibreOffice`（`soffice`）或 Python 第三方库（`pdfplumber`、`python-docx`、`openpyxl`、`python-pptx`）。在未安装上述工具链的普通 macOS 与 Windows 用户机器上，外部命令链路直接报 `command not found` 或 `ModuleNotFoundError`。
   - 更关键的是，`run_command` 标记为 `destructiveHint: true`、`openWorldHint: true`，客户端在仅需“读一份本地 PDF/Word”时不得不触发高危 Shell 执行确认框、写临时文件再多次往返调 `read_image`，交互延迟与打扰度极高。
4. **多页视觉渲染受 Relay 4 MiB 背压水位线与会话历史累积的双重约束**：
   - `packages/host/src/gemini-mcp/tunnel-framing.ts` 的 `VirtualTunnelSocket` 默认高水位线为 `DEFAULT_HIGH_WATER_BYTES = 4 * 1024 * 1024`（`4 MiB`），且多模态模型每次接收整本多页图片会在会话历史中线性累积每页 1,500–3,000+ tokens。无分页、无总字节预算的文档工具极易触发 `tunnel_write_backpressure_timeout` 或在数轮对话后打爆模型上下文窗口。
5. **`AdminWorker` 提权子进程安全边界与 `ADR-0128` 发行包体积红线**：
   - 开启管理员模式时，`packages/host/src/gemini-mcp/admin-worker.ts` 以 `root` / Windows Administrator 身份执行 `MCP_TOOL_DEFINITIONS`。若文档工具在提权态下从用户可写 `PATH` 搜索并执行第三方转换器（如 `soffice`、`pdftoppm`），将构成二进制劫持提权风险。
   - 同时，[ADR-0128](0128-host-package-footprint-and-self-verifying-pruning.md) 已将 `OrbisHost.app` 从 `520.13 MiB` 收敛至 `340.03 MiB`，严禁随包捆绑 LibreOffice、Poppler、Chromium 或平台耦合的 Node N-API `.node` 原生图像/渲染插件。

## 决策摘要

在不改变设备加密线协议（`PROTOCOL_VERSION = 19`）、不捆绑重型外部二进制、严守 [ADR-0128](0128-host-package-footprint-and-self-verifying-pruning.md) 体积门禁与开源中立边界的前提下，为 Gemini MCP（及 `orbis-desktop-mcp --include-workspace-tools`）新增零外部安装依赖的跨平台复杂文档只读工具 **`read_document`**，并为 **`read_file`** 补齐二进制防乱码路由守卫：

| 契约 ID | 行为契约 |
| --- | --- |
| `DOC-MCP-01` | **`read_file` 二进制防乱码守卫与 UTF-16 BOM 透明解码**：默认 `encoding: "utf8"` 读取前嗅探首 `8,192` 字节；识别到 `FF FE` / `FE FF` BOM 且无非法双字节截断时自动按 UTF-16LE/BE 解码为干净 UTF-8 文本；识别到复杂文档魔数（PDF、ZIP/OOXML/ODF/EPUB/iWork、OLE2、RTF）、光栅图像或含 `0x00` 的通用二进制流时立即拒绝输出乱码（`isError: true`），并按文件类型精确引导改调 `read_document`、`read_image` 或显式传 `encoding: "base64"`。 |
| `DOC-MCP-02` | **只读高内聚 `read_document` 工具契约与延迟目录防截断描述**：在 `MCP_TOOL_DEFINITIONS` 注册 `read_document`（`readOnlyHint: true`、`destructiveHint: false`、`idempotentHint: true`、`openWorldHint: false`）；`description` 首句严禁出现任何句内 `.` 字符（对齐 [ADR-0129](0129-gemini-mcp-opt-in-agent-orchestration.md) 宿主延迟工具目录索引规则）；统一支持 `mode: "auto" \| "toc" \| "text" \| "visual" \| "hybrid"` 与按页/按表/按章节分页读取。 |
| `DOC-MCP-03` | **6 大类 21 种复杂格式零外部安装开箱即读**：100% 纯进程内 TypeScript + Node 内置 `node:zlib` 自研只读解析管线（**零新增 npm 第三方依赖**）原生覆盖 **PDF**（`.pdf`）、**现代 Office OOXML**（`.docx`/`.docm`/`.dotx`、`.xlsx`/`.xlsm`/`.xltx`、`.pptx`/`.pptm`/`.potx`）、**开放文档 ODF**（`.odt`、`.ods`、`.odp`）、**传统 Office 与富文本**（`.doc`、`.xls`、`.ppt`、`.rtf`）、**Apple iWork**（`.pages`、`.numbers`、`.key` 单文件包与目录包）及 **电子书/笔记本/归档网页与邮件**（`.epub`、`.ipynb`、`.html`/`.htm`/`.xhtml`、`.mhtml`/`.eml`、`.csv`/`.tsv`）。 |
| `DOC-MCP-04` | **深层业务语义保真抽取（拒绝“只抽裸文字”）**：OOXML/ODF 解析器完整保留标题层级、Markdown 管道表格、超链接目标、Word 修订痕迹（`<w:ins>`/`<w:del>`）与批注、Excel 单元格**缓存计算值 `<v>` + 原始公式 `<f>`** 及 `numFmtId` ISO 日期还原、PowerPoint 真实放映顺序 + **内嵌图表（`chart*.xml`）序列数值表** + 演讲者备注、ODF `number-columns-repeated` 稀疏空列裁剪，以及正文内嵌图片的位置锚点 `[Embedded Image #k]`。 |
| `DOC-MCP-05` | **跨端零安装原生视觉光栅化与端侧 OCR 桥接**：macOS 复用随 Host 编译分发的原生辅助进程 `orbis-desktop-helper --pdf-op`（调用系统内置 `PDFKit` + `Vision` 框架）与系统内置 `/usr/bin/qlmanage`、`/usr/bin/sips`；Windows 10/11 直接通过内置 PowerShell 调用系统 WinRT `Windows.Data.Pdf.PdfDocument` + `Windows.Media.Ocr`，在不安装 Poppler/Python 的纯净机器上实现毫秒级 PDF 页面转图、iWork `Preview.pdf` 渲染与扫描件端侧 OCR；Office 文档在无 LibreOffice 时自动回退「结构化 Markdown + 图表数据表 + 内嵌原图 `media/*` / QuickLook 预览」混合输出，绝不因缺少 `soffice` 报错失败。 |
| `DOC-MCP-06` | **Relay 4 MiB 隧道预算与分页游标保护**：单次 `read_document` 返回的图像块默认不超过 `6` 张（硬上限 `10` 张），所有 `image` 块原始字节总和硬上限 `MAX_DOC_TOTAL_IMAGE_BYTES = 2.4 MiB`，且总序列化 UTF-8 JSON 响应硬上限 `3.75 MiB`（严格低于 `VirtualTunnelSocket` 的 `4 MiB` 高水位线），超预算时自适应阶梯降采样（`1568 -> 1280 -> 1024 -> 768`）或缩减当批页数/字符切片，并在 `_meta.next_pages` / `_meta.next_char_offset` / `_meta.next_row_offset` 返回确定性续读游标；单次文本输出默认上限 `48,000` 字符（硬上限 `200,000` 字符），元数据字段独立限长。 |
| `DOC-MCP-07` | **防压缩炸弹/XXE 安全沙盒与 `AdminWorker` 提权隔离**：源文件硬上限 `64 MiB`（目录型 `.pages`/`.numbers`/`.key` 包累计上限相同），单次调用全局总超时 `30,000 ms`；内置 ZIP 读取器与 PDF `FlateDecode` 流解码器强制校验条目数（`<= 4,096`）、单流/单条目解压大小（`<= 32 MiB`）、累计解压字节（`<= 96 MiB`）、ZIP 最大膨胀比（`<= 100:1`）、XRef/FAT 环路上限与零路径穿越；XML 解析禁用外部 DTD/XXE 与 `<!ENTITY>` 实体展开；当 `context.elevated === true`（`AdminWorker`）时，**严禁**信任环境变量覆盖（如 `ORBIS_DESKTOP_HELPER_PATH`、可变 `SystemRoot`）或用户可写目录/`.artifacts`/开发路径/第三方可选程序（`soffice`、`pdftoppm`、`mutool`），仅允许进程内纯 TS 解析、经非符号链接与权限校验的 `/Applications/OrbisHost.app` 捆绑 `orbis-desktop-helper` 及固定系统绝对路径工具。 |
| `DOC-MCP-08` | **Host 发行包零第三方依赖膨胀（对齐 ADR-0128）**：零新增 npm 运行时包（`packages/host/package.json` `dependencies` 净增 `0` 个包、`runtime/node_modules` 净体积增量 **`0 KiB`**）、零新增 `.node` 原生模块、零新增需签名动态库；PDF、ZIP、OOXML、ODF、EPUB、OLE2 CFB（DOC/XLS/PPT）、RTF、MHTML/EML、IPYNB 与 CSV/TSV 全部采用纯 TypeScript + Node 内置模块实现，100% 满足 MIT 开源许可证边界与 `scripts/package-host-runtime.test.mjs` 裁剪门禁。 |

## 详细设计与红线边界

### 1. `read_file` 二进制防乱码与智能路由守卫（`DOC-MCP-01`）

在 `packages/host/src/gemini-mcp/mcp-tools.ts` 的 `read_file` 分支中，`encoding === "base64"` 维持原样（`<= 8 MiB` 原字节返回）；当 `encoding === "utf8"`（默认）时，先读取前 `min(fileSize, 8192)` 字节执行 `classifyFileHeader(target, prefixBuf)`：

1. **UTF-16 文本透明支持**：
   - 若命中 UTF-16LE BOM（`0xFF 0xFE`，且非 UTF-32LE `0xFF 0xFE 0x00 0x00`）或 UTF-16BE BOM（`0xFE 0xFF`），自动按对应字节序解码为 UTF-8 字符串后再执行 `start_line` / `end_line` 行切片，并在 `_meta.detected_encoding` 标注 `"utf-16le"` 或 `"utf-16be"`，消除 Windows PowerShell 默认导出文件读取乱码问题。
2. **复杂文档与光栅图像的确定性路由拦截**：
   - 命中 `read_document` 支持的二进制/容器格式（`%PDF-`、`PK\x03\x04` 且归属 `.docx`/`.xlsx`/`.pptx`/`.odt`/`.ods`/`.odp`/`.epub`/`.pages`/`.numbers`/`.key`、`D0 CF 11 E0 A1 B1 1A E1` OLE2、或 `{\rtf1`）时，不再吐出 UTF-8 乱码，直接返回 `isError: true`：
     `"<path> is a <detectedFormat> rich document (<bytes> bytes), which cannot be decoded as raw UTF-8 text. Call read_document({ path: '<path>' }) to inspect its outline, structured text, tables, formulas, or rendered page images."`
   - 命中 `detectImageMime` 支持的光栅图像格式时，返回 `isError: true` 并引导调用 `read_image({ path })`。
   - 其余在首 `8,192` 字节内包含 `0x00` 字节或已知二进制魔数（Mach-O、PE `MZ`、ELF、SQLite、WASM、普通 `.zip`/`.tar.gz`/`.7z` 压缩包等）的文件，返回 `isError: true` 并提示使用 `read_file({ path, encoding: "base64" })` 或通过 `list_directory` / `run_command` 检查归档条目。
3. **纯文本型的结构化格式保持向后兼容**：
   - 本质为合法 UTF-8 文本的 `.ipynb`、`.html`、`.xhtml`、`.mhtml`、`.eml`、`.csv`、`.tsv` 在 `read_file` 下**继续允许按源码原样读取**（绝不破坏既有代码编辑 `read_file -> edit_file` 闭环），同时支持通过 `read_document` 获取清洗去噪后的高信噪比语义视图与内嵌图表。

### 2. `read_document` 工具定义与输入输出契约（`DOC-MCP-02`）

#### 2.1 工具 Schema 与首句防截断规范

为兼容 Gemini App 等延迟加载工具宿主在首句 `.` 处截断目录摘要的行为（见 [ADR-0129](0129-gemini-mcp-opt-in-agent-orchestration.md)），`description` 首句不出现扩展名点号：

```ts
{
  name: "read_document",
  description:
    "Read local PDF, Word (DOCX/DOC/RTF/ODT), Excel (XLSX/XLS/ODS/CSV/TSV), PowerPoint (PPTX/PPT/ODP), Apple iWork (Pages/Numbers/Keynote), EPUB, Jupyter Notebook (IPYNB), and HTML/MHTML/EML documents into structured Markdown, tables, formulas, outline metadata, and rendered visual page or embedded media images. Pass mode='toc' first on long documents (>15 pages or multi-sheet workbooks) to inspect outline/sheets cheaply, then fetch specific pages, sheets, or sections.",
  annotations: {
    title: "Read Rich Document (PDF, Office, ODF, iWork, EPUB)",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute or ~-prefixed path to the document file or iWork package bundle" },
      mode: {
        type: "string",
        enum: ["auto", "toc", "text", "visual", "hybrid"],
        description:
          "Reading mode: 'auto' (default: structured text + tables + auto-visual fallback on scanned/image-only pages), 'toc' (fast outline, page/slide count, sheet dimensions, and embedded media manifest only), 'text' (structured Markdown, tables, formulas, notes, and comments without images), 'visual' (rendered page/slide images), or 'hybrid' (interleaved per-page structured text + rendered page/embedded images)",
      },
      pages: {
        type: "string",
        description:
          "Optional 1-indexed page, slide, or chapter selector such as '1-5', '3', or '1-3,8,12-14' (applies to PDF, PPTX/PPT/ODP, EPUB, iWork, and visual Office rendering)",
      },
      sheets: {
        type: "array",
        items: { type: "string" },
        description: "Optional sheet names or 1-indexed sheet numbers (e.g. ['Summary', '2']) for XLSX/XLS/ODS workbooks",
      },
      row_offset: { type: "number", description: "Optional 1-indexed starting row per selected sheet (default 1)" },
      max_rows: { type: "number", description: "Max rows returned per sheet (default 200, range 1-2000)" },
      include_formulas: {
        type: "boolean",
        description: "Include raw Excel/Calc formulas alongside cached values as 'value [=FORMULA]' (default true)",
      },
      include_notes_and_comments: {
        type: "boolean",
        description: "Include Word tracked changes/comments, PPT speaker notes, and Excel cell comments (default true)",
      },
      include_embedded_images: {
        type: "boolean",
        description: "Attach key embedded images from DOCX/PPTX/XLSX/ODF/EPUB/IPYNB when in 'auto' or 'hybrid' mode (default false in 'auto' unless text is sparse, true in 'hybrid')",
      },
      ocr: {
        type: "string",
        enum: ["auto", "always", "off"],
        description: "On-device OS OCR for scanned PDF pages (default 'auto': runs Vision/WinRT OCR when a page has sparse selectable text)",
      },
      char_offset: { type: "number", description: "Optional character offset for paginating long flow documents (DOCX/ODT/RTF/DOC/HTML)" },
      max_chars: { type: "number", description: "Maximum Markdown text characters to return (default 48000, range 1000-200000)" },
      max_dimension: {
        type: "number",
        description: "Max width/height in pixels for rendered pages or embedded images (default 1568, range 256-3072)",
      },
      quality: { type: "number", description: "JPEG quality 1-100 for rendered page images (default 82)" },
    },
    required: ["path"],
  },
}
```

#### 2.2 统一返回结构（`McpToolResult`）

- `content` 数组按阅读顺序组织：
  1. 首块始终为 `{ type: "text", text }`，包含紧凑的 YAML/JSON 文档摘要头（格式、总页数/总表数、当前返回范围、是否截断、续读游标建议）以及结构化 Markdown 正文（标题、管道表格、公式、修订/批注、页码分隔符 `<!-- Page N / Total -->`）；
  2. 当处于 `visual` / `hybrid` 模式或 `auto` 模式命中扫描页/纯图幻灯片时，紧随其后按序附带 `{ type: "image", data, mimeType }` 内容块，每个图像块前或首块索引中明确标注对应的页码或内嵌媒体 ID（如 `Page 3` 或 `Embedded Image #2 (ppt/media/image2.png)`），杜绝多图张冠李戴。
- `_meta` 返回机器可读元数据：`{ path, sha256, format, mime_type, total_pages?, returned_pages?, sheets?, truncated, visual_mode, image_count, total_image_bytes, next_pages?, next_char_offset?, next_row_offset?, warnings? }`。

### 3. 全格式兼容矩阵与双轨解析架构（`DOC-MCP-03` / `DOC-MCP-04`）

通过文件头魔数优先、扩展名次之的两阶段嗅探器（`detectDocumentFormat`），统一调度 6 条解析管线：

| 文档家族 | 支持格式 | 进程内文本 / 结构 / 数据层（跨三端 100% 零外部安装） | 视觉版式 / 扫描页 / 图像层 |
| --- | --- | --- | --- |
| **PDF** | `.pdf` | 自研纯 TS PDF 1.4–2.0 解析器（支持传统 XRef 表、PDF 1.5+ XRef Stream + PNG Predictor、`/ObjStm` 压缩对象流、`FlateDecode`/`ASCIIHex`/`ASCII85`/`RunLength`、`ToUnicode` CMap 中日韩字形映射、大纲 TOC、按 `(y, x)` 基线聚类的多栏/表格文本行，自动识别 `<20` 字符扫描页） | macOS：`orbis-desktop-helper --pdf-op` `PDFKit` 光栅化 + `Vision` 端侧多语种 OCR（回退 `/usr/bin/sips`）；Windows：内置 PowerShell 调用系统 WinRT `Windows.Data.Pdf` 光栅化 + `Windows.Media.Ocr`；Linux：非提权探测固定路径 `/usr/bin/pdftoppm` / `/usr/bin/mutool`，缺失时返回文本并标注 `visual_mode: "unavailable"` |
| **现代 Office (OOXML)** | `.docx` `.docm` `.dotx` `.xlsx` `.xlsm` `.xltx` `.pptx` `.pptm` `.potx` | 内置 `node:zlib` 流式中央目录 ZIP 解包器 + 只读 OOXML 解析器：提取标题、页眉页脚、段落、合并单元格表格、超链接、修订（`<w:ins>`/`<w:del>`）、批注、Excel 缓存值+公式+1900/1904 日期格式、PPT 真实放映序+`<c:chart>` 图表缓存数值表+演讲者备注 | 默认提取 `word\|ppt\|xl/media/*` 关键内嵌图像（走 `sips`/PowerShell 缩放管线）；显式 `mode='visual'` 时非提权探测固定安装路径 LibreOffice 无头转 PDF 后渲染，未装时在 macOS 回退 `/usr/bin/qlmanage` QuickLook 缩略页或返回内嵌原图 |
| **开放文档 (ODF)** | `.odt` `.ods` `.odp` | 内置 ZIP 解包器解析 `mimetype`、`meta.xml` 与 `content.xml`：还原层级标题、段落、工作表、幻灯片与备注，内置 `table:number-columns-repeated` 与 `table:number-rows-repeated` 稀疏尾部空行列折叠守卫 | 提取 `Pictures/*` 内嵌图像；`mode='visual'` 时非提权可选调用固定路径 LibreOffice 或 macOS QuickLook |
| **传统二进制 Office 与 RTF** | `.doc` `.xls` `.ppt` `.rtf` | 自研纯 TS OLE2 Compound File Binary（CFB v3/v4，含 DIFAT/FAT/MiniFAT 环路保护）解析器（提取 `.doc` FIB/CLX Piece Table、`.xls` BIFF8 单元格与跨 `CONTINUE` SST、`.ppt` `Slide`/`SlideListWithText` 文本原子及加密流识别）+ 纯 TS RTF 控制字与 CJK 代码页（`GB18030`/`Big5`/`Shift_JIS`/`EUC-KR`/`Windows-1252` + `\ucN\uNNNN` + 表格）状态机；macOS 下对 `.doc` 额外提供 `/usr/bin/textutil` 兜底 | 非提权 macOS QuickLook（`/usr/bin/qlmanage`）或固定路径 LibreOffice 转 PDF 渲染；缺失时返回完整结构化文本 |
| **Apple iWork** | `.pages` `.numbers` `.key` | 自动兼容**单文件 ZIP 包**与 **macOS 目录型 Bundle** 两种落盘形态：优先从包内提取 `QuickLook/Preview.pdf` 直接送入 PDF 双轨管线（零 iWork 依赖即可跨 Windows/Linux/macOS 读取完整排版与文字）；无 `Preview.pdf` 时列出 `.iwa` 索引诊断与 `QuickLook/Thumbnail.jpg` | 直接光栅化包内 `QuickLook/Preview.pdf` 指定页，或返回包内高清 `Preview.jpg` / `Thumbnail.jpg`（macOS 下可调 `QLThumbnailGenerator`） |
| **电子书 / 笔记本 / 网页邮件归档** | `.epub` `.ipynb` `.html` `.htm` `.xhtml` `.mhtml` `.eml` `.csv` `.tsv` | `.epub` 解析 `container.xml -> .opf spine -> NCX/nav` 目录并按章节转 Markdown；`.ipynb` 按 Cell 序号输出 Markdown/Code 与执行输出摘要；`.mhtml`/`.eml` 解析 MIME `multipart`、Quoted-Printable/Base64 与邮件头并剥离 `<script>`/`<style>`/内联 SVG 噪音；`.csv`/`.tsv` 自动嗅探分隔符与 BOM 并按 `row_offset`/`max_rows` 分页 | `.epub` 提取章节引用插图；`.ipynb` 直接解码 Cell `outputs[].data["image/png" \| "image/jpeg"]`；`.mhtml`/`.eml` 提取 `cid:` 内联图片附件并缩放返回 |

#### 关键格式深水区细节（防失真规范）

1. **PDF `auto` 模式智能分页与扫描页自适应**：
   - 当未传 `pages` 参数时：若 PDF `<= 10` 页且文本可正常提取，`auto` 模式一次返回全部页的结构化文本；若 PDF `> 10` 页，`auto` 模式自动返回**文档书签目录（TOC）+ 前 5 页内容**，并在 `_meta.next_pages` 填入 `"6-15"` 引导模型按需精读，彻底避免百页论文一调打爆上下文。
   - 若某页可提取非空白字符 `< 20` 个（或私用区 PUA 乱码字符占比 `> 40%`）且页面包含图像/矢量绘制流，判定 `scannedLikely = true`：在 `auto` 模式下自动为该页（单次最多自动渲染前 `4` 个扫描页）触发原生光栅化 + 端侧 OCR（`ocr: "auto"`），无需客户端先碰壁再重调。
2. **Excel / Calc 数值、日期与公式双保真**：
   - OOXML 工作表仅在 `<v>` 中存储 IEEE-754 原始数值（例如日期 `2026-12-23` 存为序列值 `46379`）。解析器必须结合 `xl/styles.xml` 的 `cellXfs` 与内置/自定义 `numFmtId` 识别日期时间格式并还原为 ISO `YYYY-MM-DD`（同时兼容 `1900` 与 `1904` 日期系统），并在 `include_formulas: true`（默认）且存在 `<f>` 时输出 `12500 [=SUM(B2:B13)]`，防止财务/实验数据表丢失公式逻辑或把日期误读为金额。
   - 默认跳过全空尾部行列，单工作表默认最多输出 `200` 行、`32` 列（可通过 `row_offset` / `max_rows` 翻页），并在表头上方输出该 Sheet 真实非空维度（如 `rows: 1..4820, cols: A..N`）。
3. **Word 与 PowerPoint 隐藏高价值信息还原**：
   - `.docx` 在 `include_notes_and_comments: true` 时将 `<w:ins w:author="..." w:date="...">` 渲染为 `{++新增内容++}`、`<w:del>` 渲染为 `{--删除内容--}`，并在文末附上关联的批注线程（`comments.xml`），满足合同审阅与论文批改场景。
   - `.pptx` 严格按 `ppt/presentation.xml` 中 `<p:sldIdLst>` 经 `presentation.xml.rels` 映射的真实顺序输出（严禁按 `slide1.xml, slide10.xml, slide2.xml` 字典序排列），并将 `ppt/charts/chart*.xml` 中的 `<c:ser>` 序列名、`<c:cat>` 类目缓存与 `<c:val>` 数值缓存直接还原为幻灯片内嵌 Markdown 数据表，让模型在不依赖外部渲染器的情况下也能读准图表精确数值。
4. **加密文档的快速诚实诊断**：
   - 检测到加密 PDF（`/Encrypt` 字典且空密码无法打开）或加密 Office 文档（OLE2 容器内含 `EncryptedPackage` + `EncryptionInfo` 流，或 ZIP 条目加密标志位 bit 0 置位）时，立即失败并返回明确错误 `"Document is password-protected / encrypted (<format>); please provide an unprotected copy."`，绝不返回空文本误导模型。

### 4. 原生视觉桥与 Relay 4 MiB 传输预算（`DOC-MCP-05` / `DOC-MCP-06`）

#### 4.1 跨端零安装 PDF 光栅化与端侧 OCR

Orbis Host 在 macOS（`packages/windows-host/macos/orbis-desktop-helper.swift`）与 Windows 10/11 均直接调用操作系统自带原生框架，在**无需申请屏幕录制或辅助功能权限**的无头模式下完成本地文档光栅化与离线 OCR：

- **macOS 无头 CLI 模式 `orbis-desktop-helper --pdf-op <request.json>`**：
  - 在 `NSApplication.shared` 初始化前直接拦截 `--pdf-op` 请求文件并以纯无头工具进程执行后立即退出（0 常驻内存、0 Dock 图标闪烁）；
  - 导入系统内置 `PDFKit` 与 `Vision`（macOS 12+ 100% 自带，零额外动态库体积）。通过 `PDFDocument(url:)` 提取页数、元数据、书签大纲与可复制文本；按目标长边 `maxDimension`（默认 `1568 px`）创建白色底 RGB `CGContext` 渲染页面 JPEG/PNG；对稀疏扫描页或 `ocr: "always"` 页复用 `VNRecognizeTextRequest`（自动支持中英日韩多语种识别与基线行聚类）输出 `[OCR]` 识别文本。
- **Windows 系统内置 WinRT `Windows.Data.Pdf` + `Windows.Media.Ocr` 桥**：
  - 通过固定系统路径 `WindowsPowerShell\v1.0\powershell.exe`（所有参数均经 `ORBIS_PDF_*` 环境变量传入，零命令行拼接注入面）调用 Windows 10/11 内置 WinRT `Windows.Data.Pdf.PdfDocument::LoadFromFileAsync` 与 `PdfPage::RenderToStreamAsync`（白色背景）输出 JPEG，并在请求 OCR 时调用 `Windows.Media.Ocr.OcrEngine::TryCreateFromUserProfileLanguages()` 完成本地离线识别。
- **权限解耦**：PDF 光栅化仅读取调用方指定路径的本地文件，**不受** `remote-desktop-policy.json` 中 `mcpMode === "off"`（关闭桌面操控）的限制——用户即使关闭了桌面截屏与键鼠控制，依然可以安全使用 `read_document` 读取本地 PDF/Office 文档。

#### 4.2 Relay 隧道双层负载预算控制

为确保单次 JSON-RPC 响应稳定穿过 `VirtualTunnelSocket`（`4 MiB` 高水位线）与云端 MCP 网关：

- 单次调用返回图像上限：默认 `6` 张，硬上限 `10` 张（超出请求页范围时截断当批并在 `_meta.next_pages` 给出剩余区间）。
- 第一层原始图像字节预算：`MAX_DOC_TOTAL_IMAGE_BYTES = Math.floor(2.4 * 1024 * 1024)`（Base64 编码后约 `3.2 MiB`）。若当批图像超出预算，按 `[1280/q72 -> 1024/q62 -> 768/q52]` 自适应重压；仍超预算时自动延后尾部页面至 `next_pages`。
- 第二层最终序列化 JSON 帧预算：对标题、作者、大纲、工作表名、图像标签与告警字符串实施独立长度裁剪，并对最终 `{ content, _meta }` 的 UTF-8 JSON 字节长度强制施加 `MAX_DOC_SERIALIZED_RESPONSE_BYTES = 3.75 MiB` 门禁（超限时自动后移尾部图片或缩减 `markdown` 切片并更新 `next_pages` / `next_char_offset`），从根源杜绝超长元数据或控制字符转义导致的 `4 MiB` 帧溢出。

### 5. 安全防线、`AdminWorker` 提权隔离与零包体积膨胀（`DOC-MCP-07` / `DOC-MCP-08`）

1. **恶意归档与解析防线（`DOC-MCP-07`）**：
   - **源文件上限与全局总超时**：单文件或 iWork 目录包上限 `MAX_DOC_SOURCE_BYTES = 64 * 1024 * 1024`（`64 MiB`）；`readDocumentForMcp` 入口统一挂载 `AbortSignal.timeout(30_000)` 并与请求 `AbortSignal` 级联，任何子进程调用失败时优先检查并透传 `AbortError`。
   - **流式中央目录 ZIP 解包器（`packages/host/src/gemini-mcp/doc-readers/zip-reader.ts`）**：基于文件句柄按需定位 End of Central Directory（兼容 ZIP64），仅按需读取并 `inflateRawSync(..., { maxOutputLength })` 目标条目；强制执行条目上限 `4,096`、单条目解压上限 `32 MiB`、累计解压上限 `96 MiB`、最大压缩膨胀比 `100:1`，并拒绝任何含 `..`、绝对路径、加密位或符号链接属性的条目。
   - **XML、OLE2 与 PDF 执行隔离**：手写只读 XML 解析器仅展开标准 5 个预定义实体与数字字符引用，**严格拦截任何 `<!ENTITY>` 声明**，从根源免疫 XXE 与 Billion Laughs 攻击；OLE2 CFB 与 PDF XRef/`/XRefStm`/PageTree/Outline 解析器全部内置访问集合（`visited`）与深度上限防环路死循环，PDF `FlateDecode` 流同样施加单流 `32 MiB` 与累计 `96 MiB` `maxOutputLength` 解压硬上限。
2. **`AdminWorker` 提权进程严格零非授信路径信任**：
   - 当 `context.elevated === true` 时，`read_document` **完全忽略** `ORBIS_DESKTOP_HELPER_PATH`、`ORBIS_HOST_DIR`、可变 `SystemRoot`/`WINDIR`、`.artifacts/*` 及任何开发构建目录，且**一律跳过**对 `soffice`、`qlmanage`、`pdftoppm`、`mutool` 的探测与调用；macOS 下仅当 `/Applications/OrbisHost.app/Contents/MacOS/orbis-desktop-helper` 经 `lstat` + `realpath` 校验为非符号链接、无组/全局写权限（且 root 态下归属 `uid 0`）时才允许调用，否则回退纯 TS 解析与固定 `/usr/bin/sips`；Windows 下严格固定调用 `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` 并注入最小化干净环境变量。
3. **Host 发行包零第三方依赖膨胀（`DOC-MCP-08`）**：
   - 全部 21 种格式的解析器均以纯 TypeScript + Node 标准库（`node:zlib`、`node:crypto`、`node:fs`）与操作系统原生框架（macOS `PDFKit`/`Vision`、Windows WinRT `Windows.Data.Pdf`/`Windows.Media.Ocr`）实现，`packages/host/package.json` 零新增第三方依赖，`runtime/node_modules` 净增 **`0 KiB`**。

### 6. 经对抗审计明确否决的方案（禁止实施）

1. **禁止在 Windows 下调用 Microsoft Office COM 自动化（`Word.Application` / `Excel.Application` / `PowerPoint.Application`）**：后台 COM 实例遇到未激活提示、文档恢复向导、受保护视图或宏警告弹窗时会无界面永久挂死进程，且在 `AdminWorker` 提权会话下存在 DCOM 身份错位与僵尸 `WINWORD.EXE` 残留风险。
2. **禁止在 `OrbisHost` 发行包中捆绑 LibreOffice、Poppler（`pdftoppm`）、Ghostscript、Chromium 或原生 `sharp`/`canvas`（`.node`）**：违反 [ADR-0128](0128-host-package-footprint-and-self-verifying-pruning.md) 体积预算、跨架构交叉打包与 GPL/LGPL 合规边界。
3. **禁止将 `read_document` 加入 `BOT_FOREMAN_TOOL_NAMES`（`packages/host/src/bot-engine.ts`）**：内置 Orbis Bot 总管遵循 [ADR-0114](0114-bot-autonomous-control-and-workbench-decoupling.md) 的总管-工人职责分离（总管负责调度与审阅，底层工作区文件读写由工人或内置 Bot 独立工作区工具面按需复用解析模块），避免无谓增加总管常驻工具定义 Token 开销。

## 协议与合规影响（ADR-0064 / ADR-0128）

- **设备加密线协议零变更**：`PROTOCOL_VERSION = 19` 不变；iOS、Android 与桌面端客户端无需任何协议迁移。
- **MCP 协议全兼容**：`read_document` 仅使用 MCP `2024-11-05` 至 `2025-11-25` 全版本通用的 `text` 与 `image` 内容块及标准 `annotations`，同时兼容 Gemini MCP（`/mcp` 远程加密隧道）与 `orbis-desktop-mcp --include-workspace-tools`（本地 `stdio`）。
- **开源合规**：零新增第三方 npm 依赖，100% 为仓库内 MIT 自有源码与操作系统内置框架调用，`scripts/package-host-runtime.test.mjs` 打包与许可证完整性校验零改动直通。

## 代码指针（实施落点）

- `read_file` 二进制防乱码/UTF-16 守卫与 `read_document` MCP 工具注册、路由：`packages/host/src/gemini-mcp/mcp-tools.ts`
- 类型契约、魔数分类器与页范围解析：`packages/host/src/gemini-mcp/doc-readers/types.ts`
- 流式安全 ZIP/ZIP64 中央目录读取器（基于 `node:zlib`，含防炸弹预算）：`packages/host/src/gemini-mcp/doc-readers/zip-reader.ts`
- 防 XXE 只读 XML 解析器与 Markdown 表格/HTML 转换器：`packages/host/src/gemini-mcp/doc-readers/xml-utils.ts`
- 格式魔数嗅探、双层 `2.4 MiB` / `3.75 MiB` 负载预算与分页调度器：`packages/host/src/gemini-mcp/doc-readers/read-document.ts`
- 各文档家族解析器：
  - 纯 TS PDF 1.4–2.0 解析器 + macOS `orbis-desktop-helper --pdf-op` / Windows WinRT `Windows.Data.Pdf` 视觉与 OCR 桥：`packages/host/src/gemini-mcp/doc-readers/pdf-reader.ts`
  - OOXML（`.docx`/`.xlsx`/`.pptx`，含页眉页脚、修订、批注、公式+日期样式、图表序列缓存与内嵌媒体）：`packages/host/src/gemini-mcp/doc-readers/ooxml-reader.ts`
  - ODF（`.odt`/`.ods`/`.odp`）与 EPUB（`.epub`）：`packages/host/src/gemini-mcp/doc-readers/odf-epub-reader.ts`
  - 传统二进制 Office（`.doc`/`.xls`/`.ppt` OLE2 CFB）、`.rtf`、Apple iWork（`.pages`/`.numbers`/`.key`）及 `.ipynb`/`.mhtml`/`.eml`/`.html`/`.csv`/`.tsv`：`packages/host/src/gemini-mcp/doc-readers/legacy-and-web-reader.ts`
- macOS 原生无头 `PDFKit` + `Vision` CLI 子命令（`--pdf-op`）：`packages/windows-host/macos/orbis-desktop-helper.swift`
- 端到端与全格式单测套件：`packages/host/src/gemini-mcp/read-document.test.ts`、`packages/host/src/gemini-mcp/gemini-mcp.test.ts`

## 验证计划与门禁契约

1. **`read_file` 防乱码与 UTF-16 回归（`packages/host/src/gemini-mcp/gemini-mcp.test.ts`）**：
   - 验证对 `.pdf`、`.docx`、`.xlsx`、`.pptx`、`.png` 与含 `0x00` 的通用二进制调用默认 `read_file` 时 `isError === true` 且指向 `read_document` / `read_image` / `encoding: "base64"`，零 `U+FFFD` 乱码泄漏；
   - 验证带 BOM 的 UTF-16LE / UTF-16BE 文本与常规 UTF-8 `.ipynb`/`.html`/`.csv` 在 `read_file` 下按行精确切片无损返回。
2. **全格式矩阵与深层语义单测（`packages/host/src/gemini-mcp/read-document.test.ts`）**：
   - 构造最小真实字节样本覆盖 PDF（含书签、多栏表格、扫描纯图页、加密 PDF）、DOCX（含标题、合并表格、超链接、`<w:ins>`/`<w:del>` 修订、批注与内嵌 PNG）、XLSX（含多 Sheet、公式 `<f>` + 缓存值 `<v>`、`numFmtId` 日期序列值、超长行分页）、PPTX（乱序文件名 + `<p:sldIdLst>` 放映序、`<c:chart>` 图表缓存数值、演讲者备注）、ODT/ODS/ODP（含 `number-columns-repeated=65535` 稀疏行防爆）、DOC/XLS/PPT/RTF（含中文 GBK/Unicode 转义）、iWork `.pages`（单文件 ZIP 与目录包内 `QuickLook/Preview.pdf`）、EPUB、IPYNB（含 base64 输出图）与 MHTML/EML。
   - 验证 `description` 首句不含任何 `.` 字符，且 `tools/list` 在开启/关闭 `agentOrchestrationEnabled` 及 `AdminWorker` 模式下均稳定暴露 `read_document`（基础工具集从 20 个更新为 21 个）。
3. **安全防线与负载预算单测**：
   - 构造高膨胀比伪造 ZIP（`> 100:1`）、路径穿越条目（`../../etc/passwd`）、含 `<!ENTITY>` Billion Laughs 的恶意 `word/document.xml` 及超 `2.4 MiB` 多页高清图请求，验证 100% 确定性拦截或自适应降采样分页；
   - 验证 `context.elevated === true` 时绝不探测或执行模拟注入到 `PATH` 中的伪造 `soffice` / `pdftoppm`。
4. **跨端原生 Helper 实机级冒烟与发行包体积门禁**：
   - macOS（无 Poppler/LibreOffice/Python 第三方库环境）实跑 `orbis-desktop-helper --pdf-op` 页图像光栅化与中英双语 `Vision` 端侧 OCR；
   - 运行 `scripts/package-host-runtime.test.mjs` 验证 `runtime/node_modules` 第三方依赖净增量 `0 KiB` 且全部上游许可证文件 100% 保留。
