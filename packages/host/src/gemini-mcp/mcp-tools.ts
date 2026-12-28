import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { arch, homedir, hostname as osHostname, platform, release, tmpdir, userInfo } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { readDocumentForMcp } from "./doc-readers/read-document.js";
import { classifyFileHeader, decodeUtf16Buffer } from "./doc-readers/types.js";
import {
  RemoteDesktopManager,
  type DesktopMcpAnnotateArgs,
  type DesktopMcpBatchArgs,
  type DesktopMcpClipboardArgs,
  type DesktopMcpController,
  type DesktopMcpInspectArgs,
  type DesktopMcpKeyboardArgs,
  type DesktopMcpMouseArgs,
  type DesktopMcpScreenshotArgs,
  type DesktopMcpStopArgs,
  type DesktopMcpWaitArgs,
  type DesktopMcpWindowsArgs,
} from "../remote-desktop-manager.js";

const execFileAsync = promisify(execFile);

const DEFAULT_CMD_TIMEOUT_MS = 120_000;
const MAX_CMD_TIMEOUT_MS = 3_600_000;
const DEFAULT_CMD_YIELD_MS = 15_000;
// Clamp inline command waits <=20s so MCP hosts with ~25-30s RPC timeouts (e.g. Gemini Web) always receive jobId cleanly.
const MAX_CMD_YIELD_MS = 20_000;
const MAX_CMD_JOB_WAIT_MS = 20_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_FULL_READ_BYTES = 8 * 1024 * 1024;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_SOURCE_BYTES = 32 * 1024 * 1024;
// Keep base64 JSON-RPC payload (~3.33 MiB max) safely below Relay's 4 MiB TCP backpressure cap.
const MAX_IMAGE_OUTPUT_BYTES = Math.floor(2.5 * 1024 * 1024);
const DEFAULT_IMAGE_MAX_DIMENSION = 1568;
const MIN_IMAGE_MAX_DIMENSION = 64;
const MAX_IMAGE_MAX_DIMENSION = 4096;
const DEFAULT_IMAGE_QUALITY = 85;
const MAX_RETAINED_JOBS = 48;
const JOB_RETENTION_TTL_MS = 30 * 60_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 12_000;
const MIN_SEARCH_TIMEOUT_MS = 200;
const MAX_SEARCH_TIMEOUT_MS = 20_000;
const DEFAULT_LIST_DIR_LIMIT = 1000;
const MAX_LIST_DIR_LIMIT = 5000;
const MAX_INLINE_IMAGE_BASE64_BYTES = 512 * 1024;

const IGNORED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  "target",
  "dist",
  "build",
  ".build",
  ".next",
  ".turbo",
  ".gradle",
  ".kotlin",
  ".dart_tool",
  ".cache",
  ".parcel-cache",
  "coverage",
  "CMakeFiles",
  "Pods",
  "DerivedData",
  "xcuserdata",
  ".artifacts",
  ".orbis-uploads",
  ".worktrees",
]);

const BINARY_GREP_SKIP_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".heic",
  ".heif",
  ".bmp",
  ".ico",
  ".icns",
  ".tiff",
  ".tif",
  ".avif",
  ".mp4",
  ".mov",
  ".m4v",
  ".avi",
  ".mkv",
  ".webm",
  ".mp3",
  ".wav",
  ".m4a",
  ".flac",
  ".ogg",
  ".aac",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".zst",
  ".dmg",
  ".pkg",
  ".iso",
  ".apk",
  ".aab",
  ".ipa",
  ".jar",
  ".war",
  ".class",
  ".dex",
  ".so",
  ".dylib",
  ".dll",
  ".exe",
  ".bin",
  ".o",
  ".a",
  ".lib",
  ".pdb",
  ".wasm",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".eot",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".epub",
  ".sqlite",
  ".sqlite3",
  ".db",
]);

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "run_command",
    description:
      "Execute a shell command on the local machine. Fast commands return immediately; commands still running after yield_ms continue in the background and return a jobId to poll or cancel via command_job.",
    annotations: {
      title: "Run Local Command",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        cwd: { type: "string", description: "Working directory (defaults to user home directory)" },
        timeout_ms: { type: "number", description: "Total execution timeout in ms (default 120000, max 3600000)" },
        yield_ms: { type: "number", description: "Max inline wait before returning jobId for polling (default 15000, max 20000)" },
        idempotency_key: { type: "string", description: "Optional key to deduplicate retried command submissions" },
      },
      required: ["command"],
    },
  },
  {
    name: "command_job",
    description: "Poll, wait on, or cancel a running or completed background command started by run_command.",
    annotations: {
      title: "Manage Background Command Job",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID returned by run_command" },
        action: { type: "string", enum: ["poll", "wait", "cancel"], description: "Operation to perform (default wait)" },
        wait_ms: { type: "number", description: "Milliseconds to wait when action=wait (default 10000, max 20000)" },
        stdout_offset: { type: "number", description: "Optional character offset for incremental stdout reading" },
        stderr_offset: { type: "number", description: "Optional character offset for incremental stderr reading" },
        output_offset: { type: "number", description: "Legacy alias for stdout_offset" },
      },
      required: ["job_id"],
    },
  },
  {
    name: "read_file",
    description:
      "Read a file from the local filesystem with optional 1-indexed line slicing and SHA-256 fingerprint metadata.",
    annotations: {
      title: "Read Local File",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or ~-prefixed file path" },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Output encoding (default utf8)" },
        start_line: { type: "number", description: "Optional 1-indexed start line for utf8 text" },
        end_line: { type: "number", description: "Optional 1-indexed inclusive end line for utf8 text" },
        include_metadata: { type: "boolean", description: "When true, wraps text in JSON including sha256, total_lines, and truncated" },
      },
      required: ["path"],
    },
  },
  {
    name: "read_document",
    description:
      "Read local PDF, Word (DOCX/DOC/RTF/ODT), Excel (XLSX/XLS/ODS/CSV/TSV), PowerPoint (PPTX/PPT/ODP), Apple iWork (Pages/Numbers/Keynote), EPUB, Jupyter Notebook (IPYNB), and HTML/MHTML/EML documents into structured Markdown, tables, formulas, outline metadata, and rendered visual page or embedded media images; pass mode='toc' first on long documents (>15 pages or multi-sheet workbooks) to inspect outline and sheets cheaply, then fetch specific pages, sheets, or sections.",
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
            "Reading mode: 'auto' (default: structured text + tables + auto-visual fallback on scanned/image-only pages), 'toc' (fast outline, page/slide count, sheet dimensions, and media manifest only), 'text' (structured Markdown, tables, formulas, notes, and comments without images), 'visual' (rendered page/slide images), or 'hybrid' (interleaved structured text + rendered page/embedded images)",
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
          description:
            "Attach key embedded images from DOCX/PPTX/XLSX/ODF/EPUB/IPYNB when in 'auto' mode (default false in 'auto', true in 'hybrid')",
        },
        ocr: {
          type: "string",
          enum: ["auto", "always", "off"],
          description: "On-device OS OCR for scanned PDF pages (default 'auto': runs Vision/WinRT OCR when a page has sparse selectable text)",
        },
        char_offset: { type: "number", description: "Optional character offset for paginating long flow documents" },
        max_chars: { type: "number", description: "Maximum Markdown text characters to return (default 48000, range 1000-200000)" },
        max_dimension: {
          type: "number",
          description: "Max width/height in pixels for rendered pages or embedded images (default 1568, range 256-3072)",
        },
        quality: { type: "number", description: "JPEG quality 1-100 for rendered page images (default 82)" },
      },
      required: ["path"],
    },
  },
  {
    name: "read_image",
    description:
      "Read a local image file (PNG, JPEG, WebP, GIF, HEIC/HEIF) and return it as a standard MCP image content block plus metadata (including a short-lived image_download_url over Gemini MCP HTTP for hosts that strip MCP image blocks). Images within max_dimension (default 1568) and <=2.5 MiB are passed through verbatim; larger images are auto-resized and JPEG-compressed. Platform note: macOS natively supports HEIC/HEIF transcoding; Windows (built-in System.Drawing) and Linux without image converters pass through WebP/GIF verbatim only when within thresholds—to resize/transcode HEIC/HEIF or WebP, convert to PNG/JPEG via run_command first, then call read_image.",
    annotations: {
      title: "Read Local Image",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or ~-prefixed path to the image file" },
        max_dimension: {
          type: "number",
          description: "Optional max width/height in pixels for aspect-ratio-preserving resize (default 1568, range 64-4096)",
        },
        quality: {
          type: "number",
          description: "Optional JPEG quality (1-100, default 85) when converting HEIC/HEIF or compressing oversized images",
        },
        include_base64: {
          type: "boolean",
          description: "Optional offline fallback: include raw base64 in metadata JSON when output image is <=512 KiB (default false)",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "edit_file",
    description:
      "Apply surgical, non-overlapping old_text -> new_text replacements to an existing file with optional expected_sha256 conflict validation and atomic write.",
    annotations: {
      title: "Edit Local File",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or ~-prefixed file path" },
        edits: {
          type: "array",
          description: "Ordered list of unique non-overlapping replacements",
          items: {
            type: "object",
            properties: {
              old_text: { type: "string" },
              new_text: { type: "string" },
            },
            required: ["old_text", "new_text"],
          },
        },
        expected_sha256: { type: "string", description: "Optional 64-hex SHA-256 of the file before editing" },
        dry_run: { type: "boolean", description: "Validate matches without modifying disk" },
      },
      required: ["path", "edits"],
    },
  },
  {
    name: "write_file",
    description:
      "Atomically create or overwrite a file on the local filesystem (auto-creates parent directories, supports optional expected_sha256 or 'new').",
    annotations: {
      title: "Write Local File",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or ~-prefixed file path" },
        content: { type: "string", description: "File content to write" },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Input encoding (default utf8)" },
        expected_sha256: { type: "string", description: "Optional 'new' or 64-hex SHA-256 conflict guard" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_directory",
    description: "List files and subdirectories in any local directory with optional offset/limit pagination for large directories.",
    annotations: {
      title: "List Local Directory",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (defaults to user home directory)" },
        offset: { type: "number", description: "Optional 0-indexed entry offset for paginating large directories (default 0)" },
        limit: { type: "number", description: "Optional max entries returned per call (default 1000, max 5000)" },
      },
    },
  },
  {
    name: "search_files",
    description:
      "Search for files by filename substring and/or grep file contents (regex or substring), automatically skipping heavy build/cache/artifact directories and returning partial matches cleanly if timeout_ms is reached.",
    annotations: {
      title: "Search Local Files",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Root directory to search (defaults to user home directory)" },
        query: { type: "string", description: "Optional case-insensitive filename substring filter" },
        content_pattern: { type: "string", description: "Optional regex or text pattern to search inside UTF-8 files" },
        max_results: { type: "number", description: "Maximum results to return (default 100, max 1000)" },
        timeout_ms: {
          type: "number",
          description: "Optional soft time budget in ms before returning partial matches (default 12000, range 200-20000)",
        },
      },
    },
  },
  {
    name: "system_info",
    description: "Return local machine OS, architecture, hostname, user, home directory and current elevated mode.",
    annotations: {
      title: "Get Local System Info",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "desktop_list_displays",
    description:
      "List local monitors/displays with logical bounds, physical pixel resolution, Retina/HiDPI scaleFactor, origin offsets, primary flag, and screen/accessibility permission status.",
    annotations: {
      title: "List Desktop Displays",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "desktop_screenshot",
    description:
      "Capture a screenshot of a local display (or logical rectangle region) as an MCP image content block (auto-scaled within max_dimension=1568 and <=2.5 MiB) alongside observation_id, frame_hash, logical bounds, 0..1000 coordinate mapping metadata, and optional on-device OCR blocks. Pass since_observation_id to skip re-sending unchanged images, or zoom=true for full physical-pixel inspection.",
    annotations: {
      title: "Capture Desktop Screenshot",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        display_id: { type: "string", description: "Optional target display ID (defaults to primary display)" },
        region: {
          type: "object",
          description: "Optional display-relative logical rectangle { x, y, width, height }",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        max_dimension: {
          type: "number",
          description: "Optional max output image width/height in pixels (default 1568, range 64-4096)",
        },
        format: { type: "string", enum: ["jpeg", "png"], description: "Output image format (default jpeg)" },
        quality: { type: "number", description: "Optional JPEG quality 1-100 (default 82)" },
        since_observation_id: {
          type: "string",
          description: "Optional prior observation_id; omits image payload when frame_hash is unchanged",
        },
        zoom: {
          type: "boolean",
          description: "When true, captures at full physical pixel resolution (up to 4096px PNG) for tiny UI text",
        },
        include_ocr: {
          type: "boolean",
          description: "When true, extracts visible text blocks with [0..1000] and logical bounding boxes",
        },
        include_elements: {
          type: "boolean",
          description:
            "When true (default), automatically attaches Freefall-style compact Accessibility element_table lines (#e1..#eN @normX,normY) and snapshot_id in the same response for 1-turn #eN targeting",
        },
        max_elements: {
          type: "number",
          description: "Max inline element_table entries to return (default 60, range 1-150)",
        },
        target_app: {
          type: "string",
          description: "Optional app name or bundle ID to scope the inline Accessibility element_table",
        },
        window_id: {
          type: "string",
          description: "Optional window_id to scope the inline Accessibility element_table",
        },
        pid: {
          type: "number",
          description: "Optional process ID to scope the inline Accessibility element_table",
        },
        exclude_apps: {
          type: "array",
          items: { type: "string" },
          description: "Optional app names or bundle IDs to hide from the screenshot (e.g. ['1Password', 'Keychain Access'])",
        },
        mask_secure_fields: {
          type: "boolean",
          description: "Black out visible password fields directly in the screenshot pixels before encoding (default true)",
        },
        show_cursor: {
          type: "boolean",
          description: "Include live system cursor in screenshot (default true)",
        },
      },
    },
  },
  {
    name: "desktop_mouse",
    description:
      "Perform mouse actions on a local display (move, click, double_click, down, up, drag, scroll). Supports #eN element_id targeting from desktop_screenshot / desktop_inspect, Freefall-style background=true non-intrusive execution (AX / PID-targeted without moving the physical cursor or stealing focus), Z-order occlusion protection, and [0..1000] or logical coordinates.",
    annotations: {
      title: "Control Desktop Mouse",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["move", "click", "double_click", "down", "up", "drag", "scroll"],
          description: "Mouse operation to execute",
        },
        display_id: { type: "string", description: "Optional target display ID (defaults to primary display)" },
        observation_id: {
          type: "string",
          description: "Optional observation_id from desktop_screenshot; auto-maps cropped-region [0..1000] coordinates",
        },
        snapshot_id: {
          type: "string",
          description: "Optional snapshot_id when targeting element_id (defaults to the latest active snapshot)",
        },
        element_id: {
          type: "string",
          description: "Optional Accessibility element ID (e.g. '#e1' or 'e1') from desktop_screenshot.element_table or desktop_inspect",
        },
        norm_x: { type: "number", description: "Normalized horizontal coordinate in [0..1000]" },
        norm_y: { type: "number", description: "Normalized vertical coordinate in [0..1000]" },
        x: { type: "number", description: "Display-relative logical horizontal coordinate in [0..width]" },
        y: { type: "number", description: "Display-relative logical vertical coordinate in [0..height]" },
        end_norm_x: { type: "number", description: "Drag end normalized horizontal coordinate in [0..1000]" },
        end_norm_y: { type: "number", description: "Drag end normalized vertical coordinate in [0..1000]" },
        end_x: { type: "number", description: "Drag end display-relative logical horizontal coordinate" },
        end_y: { type: "number", description: "Drag end display-relative logical vertical coordinate" },
        duration_ms: { type: "number", description: "Optional smooth drag duration in ms (24-5000)" },
        steps: { type: "number", description: "Optional smooth drag interpolation step count (4-48)" },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button (default left)" },
        scroll_x: { type: "number", description: "Horizontal scroll delta when action='scroll'" },
        scroll_y: { type: "number", description: "Vertical scroll delta when action='scroll'" },
        modifiers: {
          type: "array",
          items: { type: "string" },
          description: "Optional modifier keys held during mouse action (shift, ctrl, alt, meta/cmd/win)",
        },
        background: {
          type: "boolean",
          description: "When true, acts via AX or PID-targeted events without moving the physical cursor or stealing focus",
        },
        target_pid: {
          type: "number",
          description: "Optional expected owner PID for background delivery or foreground occlusion verification",
        },
        window_id: {
          type: "string",
          description: "Optional expected target window_id for foreground Z-order occlusion verification",
        },
        check_occlusion: {
          type: "boolean",
          description: "Refuse foreground clicks if another app's popup/window occludes the target point (default true when target window/element is known)",
        },
        dry_run: {
          type: "boolean",
          description: "Validate and return resolved coordinates without injecting OS input",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_keyboard",
    description:
      "Send keyboard input to the local desktop: type arbitrary Unicode text strings (refusing password fields by default), press a single key, or trigger hotkey chords (refusing lock-screen/logout chords), with optional #eN element_id focus, background=true PID-targeted non-intrusive typing, target_window guard, and dry_run.",
    annotations: {
      title: "Control Desktop Keyboard",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["type", "press", "hotkey"],
          description: "Keyboard action: type Unicode string, press single key, or hotkey chord",
        },
        text: { type: "string", description: "Unicode text string to type when action='type'" },
        key: { type: "string", description: "Single key name when action='press' (e.g. 'Enter', 'Escape', 'Tab', 'a')" },
        keys: {
          type: "array",
          items: { type: "string" },
          description: "Key combination when action='hotkey' (e.g. ['cmd', 'c'] or ['ctrl', 'shift', 'p'])",
        },
        modifiers: {
          type: "array",
          items: { type: "string" },
          description: "Optional modifier keys (shift, ctrl, alt/opt, meta/cmd/win)",
        },
        target_window: {
          type: "string",
          description: "Optional window title/app substring to focus (or target by PID in background mode) before sending keys",
        },
        snapshot_id: {
          type: "string",
          description: "Optional snapshot_id when focusing element_id before typing (defaults to latest snapshot)",
        },
        element_id: {
          type: "string",
          description: "Optional Accessibility element ID (e.g. '#e2') to focus before sending keys",
        },
        background: {
          type: "boolean",
          description: "When true, posts keystrokes directly to the target background process PID without stealing focus",
        },
        target_pid: {
          type: "number",
          description: "Optional target process PID when background=true",
        },
        allow_secure_field: {
          type: "boolean",
          description: "Allow typing into password fields (default false for safety)",
        },
        dry_run: {
          type: "boolean",
          description: "Validate keyboard payload without injecting OS keystrokes",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_clipboard",
    description: "Read or write text on the local system clipboard.",
    annotations: {
      title: "Read or Write Desktop Clipboard",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["read", "write"], description: "Clipboard operation" },
        text: { type: "string", description: "Text to copy to clipboard when action='write'" },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_windows",
    description:
      "List visible application windows (with window_id, pid, app_name, title, display_id, logical bounds, focus/minimized state) or activate, minimize, restore, close, move/resize a window, launch an application, or open an http(s) URL.",
    annotations: {
      title: "Inspect or Manage Desktop Windows",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "activate", "minimize", "restore", "close", "move_resize", "open_url", "launch_app"],
          description: "Window operation (default 'list')",
        },
        window_id: { type: "string", description: "Target window ID from desktop_windows list" },
        pid: { type: "number", description: "Target process ID" },
        app_name: { type: "string", description: "Target application name or bundle ID substring" },
        title: { type: "string", description: "Target window title substring" },
        include_minimized: { type: "boolean", description: "Include minimized/offscreen windows when listing" },
        bounds: {
          type: "object",
          description: "Target logical bounds { x, y, width, height } for action='move_resize'",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
        },
        url: { type: "string", description: "HTTP or HTTPS URL to open when action='open_url'" },
        app: { type: "string", description: "Application name, bundle ID, or executable path when action='launch_app'" },
        background: { type: "boolean", description: "Launch application in background without stealing foreground focus" },
        wait_for_window: {
          type: "boolean",
          description: "Wait briefly (~1.5s max) for the newly launched/reused window to appear and return its window metadata inline (default true)",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_inspect",
    description:
      "Inspect the native Accessibility / UI Automation tree of a window (returning compact e1..eN element IDs, roles, titles, redacted password flags, logical bounds, and [0..1000] coordinates with dialog-first pruning and Electron AX unlock), or press, focus, or set_value on an element by snapshot_id + element_id.",
    annotations: {
      title: "Inspect or Act on Accessibility UI Tree",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["tree", "press", "focus", "set_value"],
          description: "Inspect UI tree (default 'tree') or act on an inspected element",
        },
        window_id: { type: "string", description: "Optional target window ID (defaults to frontmost window)" },
        pid: { type: "number", description: "Optional target process ID" },
        app_name: { type: "string", description: "Optional target application name substring" },
        title: { type: "string", description: "Optional target window title substring" },
        max_depth: { type: "number", description: "Max accessibility tree depth (default 8, range 1-16)" },
        max_nodes: { type: "number", description: "Max elements returned (default 120, range 1-250)" },
        query: { type: "string", description: "Optional case-insensitive filter across role/title/value" },
        snapshot_id: { type: "string", description: "snapshot_id returned by action='tree' (valid 30s)" },
        element_id: { type: "string", description: "Element ID such as 'e1' from snapshot_id" },
        value: { type: "string", description: "Text value to set when action='set_value' (refuses password fields)" },
        fallback_click: {
          type: "boolean",
          description: "Fall back to clicking element center coordinates if native AX press is unsupported",
        },
        background: {
          type: "boolean",
          description: "Act on element without bringing its window to the foreground",
        },
      },
    },
  },
  {
    name: "desktop_annotate",
    description:
      "Draw Skydive-style click-through, capture-excluded visual annotations (circle, box, arrow, label) on top of the live desktop screen to guide the user or highlight UI targets without taking over the cursor. Works in both view_only and full_control modes; auto-fades after ttl_ms.",
    annotations: {
      title: "Draw Click-Through Desktop Annotations",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        display_id: { type: "string", description: "Optional target display ID" },
        observation_id: { type: "string", description: "Optional observation_id for cropped-region coordinate projection" },
        clear: { type: "boolean", description: "Clear all active screen annotations immediately" },
        ttl_ms: { type: "number", description: "Auto-hide duration in milliseconds (default 4000, range 250-30000)" },
        shapes: {
          type: "array",
          description: "Up to 24 annotation shapes to render on the click-through overlay",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["circle", "box", "arrow", "label"] },
              norm_x: { type: "number" },
              norm_y: { type: "number" },
              x: { type: "number" },
              y: { type: "number" },
              end_norm_x: { type: "number" },
              end_norm_y: { type: "number" },
              end_x: { type: "number" },
              end_y: { type: "number" },
              width: { type: "number" },
              height: { type: "number" },
              norm_width: { type: "number" },
              norm_height: { type: "number" },
              radius: { type: "number" },
              snapshot_id: { type: "string", description: "Optional snapshot_id to highlight an inspected UI element directly" },
              element_id: { type: "string", description: "Optional element_id (e.g. 'e3') from snapshot_id" },
              color: { type: "string", enum: ["blue", "red", "green", "amber", "purple", "white"] },
              label: { type: "string", description: "Optional caption pill shown beside the shape" },
            },
            required: ["kind"],
          },
        },
      },
    },
  },
  {
    name: "desktop_wait",
    description:
      "Wait for a desktop region to visually change ('changed') or finish animating ('stable'), wait for a native UI element/window matching text/role to appear ('ui_present') or disappear ('ui_absent'), or pause for a fixed delay ('delay' / duration_ms / seconds), optionally returning a fresh screenshot on completion.",
    annotations: {
      title: "Wait for Desktop Visual or UI State",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        condition: {
          type: "string",
          enum: ["changed", "stable", "ui_present", "ui_absent", "delay"],
          description: "Visual/UI condition to wait for, or 'delay' (optional when duration_ms or seconds is passed)",
        },
        duration_ms: { type: "number", description: "Fixed delay in ms when condition is 'delay' or omitted (0-25000)" },
        seconds: { type: "number", description: "Fixed delay in seconds when condition is 'delay' or omitted (0-25)" },
        display_id: { type: "string" },
        observation_id: { type: "string", description: "Optional baseline observation_id from desktop_screenshot" },
        region: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        timeout_ms: { type: "number", description: "Max wait timeout in ms (default 4000, max 25000)" },
        stable_ms: { type: "number", description: "Required quiet duration for 'stable' in ms (default 350)" },
        poll_ms: { type: "number", description: "Polling interval in ms (default 140)" },
        text: { type: "string", description: "Substring to match when condition is 'ui_present' or 'ui_absent'" },
        role: { type: "string", description: "Role substring to match when condition is 'ui_present' or 'ui_absent'" },
        app_name: { type: "string" },
        pid: { type: "number" },
        include_screenshot: { type: "boolean", description: "Include fresh screenshot image block (default true for visual waits)" },
      },
    },
  },
  {
    name: "desktop_batch",
    description:
      "Execute a validated 1-24 step desktop sequence in a single round-trip via compact Freefall-style commands (e.g. ['click #e1', 'type #e2 \"hello\"', 'press Enter', 'scroll down 3', 'next tab']) and/or structured steps. Supports mode='background' (or background=true) to act via AX/PID events without moving the user's cursor or stealing focus, mode='guide' for visual annotations only, wait_after UI/pixel settling, and observe_after=true to return a fresh screenshot + element_table.",
    annotations: {
      title: "Execute Multi-Step Desktop Batch & Observe",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        commands: {
          type: "array",
          minItems: 1,
          maxItems: 24,
          items: { type: "string" },
          description:
            "Freefall-style compact command lines or instant phrases: e.g. 'click #e1', 'set #e2 \"val\"', 'type #e2 \"search\"', 'press Enter', 'press cmd+k', 'click @480,220' (or 'click 480 220' normalized [0..1000]), 'click px 350 230' (logical pixels), 'scroll down 3', 'page down', 'next tab', 'zoom in', 'open \"Safari\"', 'point #e1 \"Click here\"', 'wait 250'",
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 24,
          description: "Ordered structured steps: each object specifies type ('mouse' | 'keyboard' | 'window' | 'inspect_action' | 'annotate' | 'wait') and its corresponding fields",
          items: { type: "object" },
        },
        mode: {
          type: "string",
          enum: ["drive", "background", "guide", "dry_run"],
          description: "Execution mode: 'background' (no cursor hijack/focus steal), 'drive' (foreground cursor), 'guide' (overlay annotations only), or 'dry_run'",
        },
        background: {
          type: "boolean",
          description: "Shorthand for mode='background': runs via AX/PID events without moving the real pointer or stealing window focus",
        },
        snapshot_id: { type: "string", description: "Optional snapshot_id for #eN commands (defaults to latest active snapshot)" },
        target_pid: { type: "number", description: "Optional default target process PID for background mode" },
        display_id: { type: "string", description: "Default display_id for steps in this batch" },
        observation_id: { type: "string", description: "Default observation_id for cropped-region coordinate projection" },
        interval_ms: { type: "number", description: "Delay between steps in ms (default 80, range 0-1000)" },
        dry_run: { type: "boolean", description: "Validate and plan all steps without sending OS input" },
        respect_human_input: {
          type: "boolean",
          description: "Pause/abort foreground batch if physical user mouse/keyboard input is detected (default true in drive mode, false in background mode)",
        },
        observe_after: {
          type: "boolean",
          description: "Capture and attach a fresh screenshot + element_table in the same response after steps finish",
        },
        wait_after: {
          type: "object",
          description: "Optional visual or UI settling condition before capturing the post-batch observation",
          properties: {
            condition: { type: "string", enum: ["changed", "stable", "ui_present", "ui_absent"] },
            timeout_ms: { type: "number" },
            stable_ms: { type: "number" },
            text: { type: "string" },
            role: { type: "string" },
          },
          required: ["condition"],
        },
      },
    },
  },
  {
    name: "desktop_stop",
    description:
      "Immediately preempt and cancel any in-flight desktop_batch or desktop_wait operation (<15ms), release all held mouse buttons and keyboard modifiers, and optionally clear screen annotations.",
    annotations: {
      title: "Emergency Stop Desktop Automation",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        clear_annotations: { type: "boolean", description: "Also clear screen overlay annotations (default true)" },
      },
    },
  },
] as const;

export const DESKTOP_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
  "desktop_list_displays",
  "desktop_screenshot",
  "desktop_mouse",
  "desktop_keyboard",
  "desktop_clipboard",
  "desktop_windows",
  "desktop_inspect",
  "desktop_annotate",
  "desktop_wait",
  "desktop_batch",
  "desktop_stop",
]);

export function isDesktopMcpToolName(name: string): boolean {
  return DESKTOP_MCP_TOOL_NAMES.has(name);
}

export const ABORT_SAFE_LOCAL_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read_file",
  "read_document",
  "read_image",
  "list_directory",
  "search_files",
  "system_info",
  "desktop_list_displays",
  "desktop_screenshot",
  "desktop_inspect",
  "desktop_wait",
]);

export function isAbortSafeLocalMcpToolName(name: string): boolean {
  return ABORT_SAFE_LOCAL_MCP_TOOL_NAMES.has(name);
}

let defaultDesktopController: DesktopMcpController | undefined;
function getFallbackDesktopController(): DesktopMcpController {
  defaultDesktopController ??= new RemoteDesktopManager();
  return defaultDesktopController;
}

let environmentAdoptedPromise: Promise<void> | undefined;

function ensureShellEnvironmentAdopted(): Promise<void> {
  if (!environmentAdoptedPromise) {
    environmentAdoptedPromise = (async () => {
      const { adoptLoginShellEnvironment, adoptWindowsEnvironment } = await import("../login-shell-env.js");
      if (process.platform === "darwin") {
        await adoptLoginShellEnvironment().catch(() => false);
      } else if (process.platform === "win32") {
        await adoptWindowsEnvironment().catch(() => false);
      }
    })();
  }
  return environmentAdoptedPromise;
}

// Keep the worker's sanitized environment separate from the desktop user's path base.
export function mcpPathBase() {
  return { homeDir: homedir(), cwd: process.cwd() };
}

function resolveToolPath({ homeDir, cwd }: ReturnType<typeof mcpPathBase>, input: unknown): string {
  const path = typeof input === "string" ? input.trim() : "";
  if (!path || path === "~") return homeDir;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homeDir, path.slice(2));
  return resolve(cwd, path);
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function atomicWriteBuffer(target: string, data: Buffer, signal?: AbortSignal): Promise<void> {
  let existingMode: number | undefined;
  try {
    existingMode = (await stat(target)).mode & 0o777;
  } catch {
    // Target does not exist yet.
  }
  signal?.throwIfAborted();
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.orbis-mcp.tmp`;
  signal?.throwIfAborted();
  const file = await open(tmp, "wx", existingMode ?? 0o666);
  try {
    try {
      await file.writeFile(data, { signal });
      if (existingMode !== undefined) await file.chmod(existingMode).catch(() => {});
    } finally { await file.close(); }
    signal?.throwIfAborted();
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(-pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function killProcessTree(job: CommandJobRecord): Promise<void> {
  const { child } = job;
  const pid = child.pid;
  if (!pid) return; // spawn failed
  const windows = process.platform === "win32";
  if (windows) {
    const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    try {
      await execFileAsync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 2_500 });
    } catch (error) {
      // Killing only the shell is a last resort, not proof of tree termination.
      if (job.running) child.kill();
      throw error;
    }
  } else if (signalGroup(pid, "SIGTERM")) {
    await delay(250);
    signalGroup(pid, "SIGKILL");
  }
  // A signal being accepted does not imply that the child was reaped or its group is gone.
  const deadline = Date.now() + (windows ? 500 : 2_500);
  while (job.running || (!windows && signalGroup(pid, 0))) {
    if (Date.now() >= deadline) throw new Error("MCP command tree did not exit");
    await delay(25);
  }
}

function terminateJob(job: CommandJobRecord): Promise<void> {
  // Timeout, explicit cancellation and a permission switch can all race the same process.
  return job.termination ??= killProcessTree(job);
}

interface CommandJobRecord {
  readonly jobId: string;
  readonly command: string;
  readonly cwd: string;
  readonly child: ChildProcess;
  termination?: Promise<void>;
  readonly startedAt: number;
  finishedAt?: number;
  running: boolean;
  timedOut: boolean;
  cancelled: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  outBytes: number;
  errBytes: number;
  readonly waiters: Set<() => void>;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

const commandJobs = new Map<string, CommandJobRecord>();
const idempotencyJobs = new Map<string, string>();

function pruneFinishedJobs(): void {
  const now = Date.now();
  for (const [id, job] of commandJobs) {
    if (!job.running && job.finishedAt && now - job.finishedAt > JOB_RETENTION_TTL_MS) {
      commandJobs.delete(id);
    }
  }
  while (commandJobs.size > MAX_RETAINED_JOBS) {
    const finishedEntry = [...commandJobs.entries()].find(([, j]) => !j.running);
    if (!finishedEntry) break;
    commandJobs.delete(finishedEntry[0]);
  }
}

/**
 * Terminates all in-flight MCP shell command trees (invoked when Gemini MCP is
 * disabled or a CT compromise alert disconnects the tunnel).
 */
export async function terminateAllMcpCommands(): Promise<void> {
  const running = [...commandJobs.values()].filter((j) => j.running || j.termination);
  // A job or idempotency key belongs to one permission session only.
  commandJobs.clear();
  idempotencyJobs.clear();
  const results = await Promise.allSettled(running.map(async (job) => {
    job.cancelled = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    await terminateJob(job);
  }));
  if (results.some(result => result.status === "rejected")) throw new Error("MCP command cleanup failed");
}

function formatJobSnapshot(
  job: CommandJobRecord,
  offsets?: { stdoutOffset?: number; stderrOffset?: number },
) {
  const safeStdoutOffset = Math.max(0, Math.floor(offsets?.stdoutOffset ?? 0));
  const safeStderrOffset = Math.max(0, Math.floor(offsets?.stderrOffset ?? 0));
  const stdoutSlice = safeStdoutOffset > 0 ? job.stdout.slice(safeStdoutOffset) : job.stdout;
  const stderrSlice = safeStderrOffset > 0 ? job.stderr.slice(safeStderrOffset) : job.stderr;
  return {
    jobId: job.jobId,
    status: job.running ? "running" : job.cancelled ? "cancelled" : job.timedOut ? "timed_out" : "completed",
    running: job.running,
    exitCode: job.exitCode,
    signal: job.signal,
    stdout: stdoutSlice,
    stderr: stderrSlice,
    nextStdoutOffset: job.stdout.length,
    nextStderrOffset: job.stderr.length,
    nextOffset: job.stdout.length,
    timedOut: job.timedOut,
    cancelled: job.cancelled,
  };
}

function waitForJob(job: CommandJobRecord, waitMs: number): Promise<void> {
  if (!job.running || waitMs <= 0) return Promise.resolve();
  return new Promise<void>((resolveWait) => {
    const onDone = () => {
      clearTimeout(t);
      job.waiters.delete(onDone);
      resolveWait();
    };
    const t = setTimeout(() => {
      job.waiters.delete(onDone);
      resolveWait();
    }, waitMs);
    t.unref?.();
    job.waiters.add(onDone);
  });
}

async function startOrReuseCommandJob(opts: {
  command: string;
  cwd: string;
  timeoutMs: number;
  yieldMs: number;
  idempotencyKey?: string;
}, context: McpToolContext): Promise<ReturnType<typeof formatJobSnapshot>> {
  // Never source a user's login scripts or import their environment as administrator.
  if (!context.elevated) await ensureShellEnvironmentAdopted();
  context.signal?.throwIfAborted();
  pruneFinishedJobs();

  if (opts.idempotencyKey) {
    const existingId = idempotencyJobs.get(opts.idempotencyKey);
    const existing = existingId ? commandJobs.get(existingId) : undefined;
    if (existing) {
      await waitForJob(existing, opts.yieldMs);
      return formatJobSnapshot(existing);
    }
  }

  const jobId = `job_${randomBytes(8).toString("hex")}`;
  const isPosix = process.platform !== "win32";
  const child = spawn(opts.command, {
    cwd: opts.cwd,
    env: process.env,
    shell: true,
    detached: isPosix,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const job: CommandJobRecord = {
    jobId,
    command: opts.command,
    cwd: opts.cwd,
    child,
    startedAt: Date.now(),
    running: true,
    timedOut: false,
    cancelled: false,
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    outBytes: 0,
    errBytes: 0,
    waiters: new Set(),
  };

  commandJobs.set(jobId, job);
  if (opts.idempotencyKey) {
    if (idempotencyJobs.size >= 256) {
      const oldest = idempotencyJobs.keys().next().value;
      if (oldest) idempotencyJobs.delete(oldest);
    }
    idempotencyJobs.set(opts.idempotencyKey, jobId);
  }

  const clampedTimeout = Math.min(Math.max(opts.timeoutMs, 1_000), MAX_CMD_TIMEOUT_MS);
  job.timer = setTimeout(() => {
    if (!job.running) return;
    job.timedOut = true;
    void terminateJob(job).catch(() => { /* drain joins the same promise */ });
  }, clampedTimeout);
  job.timer.unref?.();

  const outDecoder = new StringDecoder("utf8");
  const errDecoder = new StringDecoder("utf8");

  child.stdout?.on("data", (chunk: Buffer) => {
    if (job.outBytes < MAX_OUTPUT_BYTES) {
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - job.outBytes);
      job.stdout += outDecoder.write(slice);
      job.outBytes += slice.length;
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (job.errBytes < MAX_OUTPUT_BYTES) {
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - job.errBytes);
      job.stderr += errDecoder.write(slice);
      job.errBytes += slice.length;
    }
  });

  const settleJob = (exitCode: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
    if (!job.running) return;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    job.stdout += outDecoder.end();
    job.stderr += errDecoder.end();
    job.running = false;
    job.finishedAt = Date.now();
    job.exitCode = exitCode;
    job.signal = signal;
    if (spawnErr) {
      job.stderr = job.stderr ? `${job.stderr}\n${spawnErr.message}` : spawnErr.message;
      if (job.exitCode === null) job.exitCode = 1;
    }
    for (const waiter of [...job.waiters]) waiter();
    job.waiters.clear();
  };

  child.once("error", (err) => settleJob(1, null, err));
  child.once("close", (code, sig) => settleJob(code, sig));

  const clampedYield = Math.min(Math.max(opts.yieldMs, 50), MAX_CMD_YIELD_MS);
  await waitForJob(job, clampedYield);
  return formatJobSnapshot(job);
}

async function readLinesStreamed(
  target: string,
  startLine: number,
  endLine: number,
  signal?: AbortSignal,
): Promise<{ text: string; totalLines?: number; scannedLines: number; truncated: boolean; sha256?: string }> {
  const info = await stat(target);
  const hash = info.size <= 32 * 1024 * 1024 ? createHash("sha256") : undefined;
  const selected: string[] = [];
  let selectedChars = 0;
  let truncated = false;
  let stoppedEarly = false;
  let lineNo = 0;
  let currentLineBuf = "";
  let currentLineOverflowed = false;

  const appendToCurrentLine = (piece: string) => {
    if (piece.length === 0) return;
    const upcomingLineNo = lineNo + 1;
    if (upcomingLineNo < startLine || upcomingLineNo > endLine) {
      return;
    }
    if (currentLineOverflowed) return;
    if (selectedChars + currentLineBuf.length + piece.length <= MAX_FULL_READ_BYTES) {
      currentLineBuf += piece;
    } else {
      currentLineOverflowed = true;
      currentLineBuf = "";
      truncated = true;
    }
  };

  const flushCurrentLine = () => {
    lineNo += 1;
    if (lineNo >= startLine && lineNo <= endLine && !currentLineOverflowed) {
      selected.push(currentLineBuf);
      selectedChars += currentLineBuf.length + 1;
    }
    currentLineBuf = "";
    currentLineOverflowed = false;
  };

  const invalidUtf8Message = `${target} contains invalid UTF-8 byte sequences (${info.size} bytes) and cannot be read as UTF-8 text without corruption. Pass encoding='base64' (<=8 MiB) or inspect via run_command.`;
  await new Promise<void>((resolveStream, rejectStream) => {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    const stream = createReadStream(target, { highWaterMark: 64 * 1024, signal });
    let settled = false;
    let sawDecodedChars = false;
    const rejectInvalidUtf8 = () => {
      if (settled) return;
      settled = true;
      stream.destroy();
      rejectStream(new Error(invalidUtf8Message));
    };
    const consumeDecodedString = (str: string) => {
      if (str.length === 0) return;
      sawDecodedChars = true;
      let pos = 0;
      while (pos < str.length) {
        const nl = str.indexOf("\n", pos);
        if (nl === -1) {
          appendToCurrentLine(str.slice(pos));
          if (!hash && currentLineOverflowed && lineNo + 1 >= endLine) {
            stoppedEarly = true;
            settled = true;
            stream.destroy();
            resolveStream();
          }
          break;
        }
        appendToCurrentLine(str.slice(pos, nl));
        flushCurrentLine();
        if (!hash && lineNo > endLine) {
          stoppedEarly = true;
          truncated = true;
          settled = true;
          stream.destroy();
          resolveStream();
          return;
        }
        pos = nl + 1;
      }
    };
    stream.on("data", (rawChunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      hash?.update(buf);
      let chunkStr: string;
      try {
        chunkStr = decoder.decode(buf, { stream: true });
      } catch (err) {
        if (err instanceof TypeError) {
          rejectInvalidUtf8();
          return;
        }
        if (!settled) {
          settled = true;
          stream.destroy();
          rejectStream(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }
      consumeDecodedString(chunkStr);
    });
    stream.once("error", (err) => {
      if (settled) return;
      settled = true;
      rejectStream(err);
    });
    stream.once("end", () => {
      if (settled) return;
      let tailStr: string;
      try {
        tailStr = decoder.decode();
      } catch (err) {
        if (err instanceof TypeError) {
          rejectInvalidUtf8();
          return;
        }
        settled = true;
        rejectStream(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      consumeDecodedString(tailStr);
      if (settled) return;
      if (sawDecodedChars) {
        flushCurrentLine();
      }
      settled = true;
      resolveStream();
    });
    stream.once("close", () => {
      if (settled) return;
      settled = true;
      resolveStream();
    });
  });

  return {
    text: selected.join("\n"),
    ...(!stoppedEarly ? { totalLines: lineNo } : {}),
    scannedLines: lineNo,
    truncated,
    ...(hash ? { sha256: hash.digest("hex") } : {}),
  };
}

interface ContentMatch {
  path: string;
  line: number;
  preview: string;
}

async function searchFilesAndContents(opts: {
  root: string;
  query?: string;
  contentPattern?: string;
  maxResults: number;
  timeoutMs?: number;
}, signal?: AbortSignal): Promise<{
  matches: string[];
  contentMatches?: ContentMatch[];
  truncated?: boolean;
  timed_out?: boolean;
  scanned_entries?: number;
  hint?: string;
}> {
  const needle = opts.query?.trim().toLowerCase() || "";
  const hasContentPattern = Boolean(opts.contentPattern && opts.contentPattern.trim().length > 0);
  let regex: RegExp | undefined;
  if (hasContentPattern) {
    try {
      regex = new RegExp(opts.contentPattern!, "u");
    } catch {
      const escaped = opts.contentPattern!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      regex = new RegExp(escaped, "iu");
    }
  }

  const budgetMs = Math.min(
    Math.max(
      typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
        ? Math.floor(opts.timeoutMs)
        : DEFAULT_SEARCH_TIMEOUT_MS,
      MIN_SEARCH_TIMEOUT_MS,
    ),
    MAX_SEARCH_TIMEOUT_MS,
  );
  const deadline = Date.now() + budgetMs;

  const matches: string[] = [];
  const contentMatches: ContentMatch[] = [];
  const queue: string[] = [opts.root];
  let scanned = 0;
  let timedOut = false;

  while (
    queue.length > 0 &&
    matches.length < opts.maxResults &&
    contentMatches.length < opts.maxResults
  ) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    if ((++scanned & 63) === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
      signal?.throwIfAborted();
    }
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if ((++scanned & 63) === 0) {
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
      }
      if (matches.length >= opts.maxResults && contentMatches.length >= opts.maxResults) break;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_SEARCH_DIRS.has(entry.name)) {
          queue.push(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const nameMatches = !needle || entry.name.toLowerCase().includes(needle);
      if (!nameMatches) continue;

      if (!regex) {
        matches.push(fullPath);
        continue;
      }

      if (BINARY_GREP_SKIP_EXTS.has(extname(entry.name).toLowerCase())) {
        continue;
      }

      try {
        const info = await stat(fullPath);
        if (info.size === 0 || info.size > MAX_GREP_FILE_BYTES) continue;
        const buf = await readFile(fullPath, signal ? { signal } : undefined);
        // Skip binary files containing NUL bytes in the initial prefix.
        if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue;
        const lines = buf.toString("utf8").split("\n");
        let fileAdded = false;
        for (let idx = 0; idx < lines.length && contentMatches.length < opts.maxResults; idx++) {
          const lineText = lines[idx]!;
          regex.lastIndex = 0;
          if (regex.test(lineText)) {
            if (!fileAdded) {
              matches.push(fullPath);
              fileAdded = true;
            }
            contentMatches.push({
              path: fullPath,
              line: idx + 1,
              preview: lineText.slice(0, 240),
            });
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        continue;
      }
    }
    if (timedOut) break;
  }

  const base = hasContentPattern ? { matches, contentMatches } : { matches };
  if (!timedOut) return base;
  return {
    ...base,
    truncated: true,
    timed_out: true,
    scanned_entries: scanned,
    hint: "Search reached soft time budget before scanning all subdirectories; narrow path or add a query filename filter.",
  };
}

export interface McpToolContext {
  paths?: ReturnType<typeof mcpPathBase>;
  elevated?: boolean;
  signal?: AbortSignal;
  desktopControl?: DesktopMcpController;
}

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type McpToolResult = { content: McpContentBlock[]; _meta?: Record<string, unknown>; isError?: boolean };
export type McpToolExecutor = (name: string, args: Record<string, unknown>, requestSignal?: AbortSignal) => Promise<McpToolResult>;

const SUPPORTED_IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

interface ImageDimensions {
  width: number;
  height: number;
}

function detectImageMime(target: string, buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6) {
    const header = buf.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
    if (brand === "heic" || brand === "heix" || brand === "hevc" || brand === "hevx" ||
        brand === "heim" || brand === "heis" || brand === "hevm" || brand === "hevs" ||
        brand === "mif1" || brand === "msf1") {
      return brand === "mif1" && extname(target).toLowerCase() === ".heif" ? "image/heif" : "image/heic";
    }
  }
  return SUPPORTED_IMAGE_EXT_MIME[extname(target).toLowerCase()];
}

function parseImageDimensionsFromBuffer(buf: Buffer, mimeType: string): ImageDimensions | undefined {
  if (mimeType === "image/png" && buf.length >= 24 && buf.subarray(12, 16).toString("ascii") === "IHDR") {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  if (mimeType === "image/gif" && buf.length >= 10) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height };
  }
  if (mimeType === "image/jpeg") {
    let offset = 2;
    while (offset + 4 < buf.length && buf[offset] === 0xff) {
      const marker = buf[offset + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      const len = buf.readUInt16BE(offset + 2);
      if (len < 2 || offset + 2 + len > buf.length) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 9 <= buf.length) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { width, height };
      }
      offset += 2 + len;
    }
  }
  if (mimeType === "image/webp" && buf.length >= 30) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  return undefined;
}

async function querySipsDimensions(filePath: string, signal?: AbortSignal): Promise<ImageDimensions | undefined> {
  try {
    const { stdout } = await execFileAsync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", filePath], {
      timeout: 10_000,
      ...(signal ? { signal } : {}),
    });
    const wMatch = stdout.match(/pixelWidth:\s*(\d+)/);
    const hMatch = stdout.match(/pixelHeight:\s*(\d+)/);
    const width = wMatch ? Number(wMatch[1]) : 0;
    const height = hMatch ? Number(hMatch[1]) : 0;
    if (width > 0 && height > 0) return { width, height };
  } catch {
    // Ignore probe errors and fall back to buffer-based metadata.
  }
  return undefined;
}

async function transcodeImageWithSips(opts: {
  inputPath: string;
  outputPath: string;
  maxDimension?: number;
  format: "jpeg" | "png";
  quality: number;
  signal?: AbortSignal;
}): Promise<Buffer> {
  const sipsArgs: string[] = [];
  if (opts.maxDimension && opts.maxDimension > 0) {
    sipsArgs.push("-Z", String(Math.round(opts.maxDimension)));
  }
  sipsArgs.push("-s", "format", opts.format);
  if (opts.format === "jpeg") {
    sipsArgs.push("-s", "formatOptions", String(Math.min(100, Math.max(1, Math.round(opts.quality)))));
  }
  sipsArgs.push(opts.inputPath, "--out", opts.outputPath);
  await execFileAsync("/usr/bin/sips", sipsArgs, {
    timeout: 20_000,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return readFile(opts.outputPath);
}

async function transcodeImageWithPowerShell(opts: {
  inputPath: string;
  outputPath: string;
  maxDimension?: number;
  quality: number;
  signal?: AbortSignal;
}): Promise<Buffer> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Drawing",
    "$img = [System.Drawing.Image]::FromFile($env:ORBIS_IMG_IN)",
    "try {",
    "  $maxDim = [int]$env:ORBIS_IMG_MAX",
    "  $w = $img.Width; $h = $img.Height",
    "  if ($maxDim -gt 0 -and ($w -gt $maxDim -or $h -gt $maxDim)) {",
    "    $scale = [Math]::Min($maxDim / $w, $maxDim / $h)",
    "    $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))",
    "    $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))",
    "  } else { $nw = $w; $nh = $h }",
    "  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)",
    "  try {",
    "    $g = [System.Drawing.Graphics]::FromImage($bmp)",
    "    try {",
    "      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
    "      $g.DrawImage($img, 0, 0, $nw, $nh)",
    "    } finally { $g.Dispose() }",
    "    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1",
    "    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)",
    "    try {",
    "      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long][int]$env:ORBIS_IMG_Q)",
    "      $bmp.Save($env:ORBIS_IMG_OUT, $codec, $ep)",
    "    } finally { if ($ep.Param[0]) { $ep.Param[0].Dispose() }; $ep.Dispose() }",
    "  } finally { $bmp.Dispose() }",
    "} finally { $img.Dispose() }",
  ].join("; ");
  const pwsh = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  await execFileAsync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 20_000,
    env: {
      ...process.env,
      ORBIS_IMG_IN: opts.inputPath,
      ORBIS_IMG_OUT: opts.outputPath,
      ORBIS_IMG_MAX: String(opts.maxDimension ?? 0),
      ORBIS_IMG_Q: String(Math.min(100, Math.max(1, Math.round(opts.quality)))),
    },
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return readFile(opts.outputPath);
}

function extractErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
  if (stderr) return stderr;
  return error.message.trim();
}

export function formatImageTranscodeError(opts: {
  osPlatform: string;
  mimeType: string;
  target: string;
  maxDimension: number;
  bytes?: number;
  cause?: unknown;
}): string {
  const { osPlatform, mimeType, target, maxDimension, bytes, cause } = opts;
  const isHeic = mimeType === "image/heic" || mimeType === "image/heif";
  const isWebp = mimeType === "image/webp";
  const rawDetail = cause !== undefined ? extractErrorDetail(cause) : "";
  const detailSuffix = rawDetail ? ` Underlying error: ${rawDetail}` : "";

  if (osPlatform === "win32") {
    if (isHeic || isWebp) {
      return `Cannot decode ${mimeType} (${target}) on Windows: built-in System.Drawing cannot decode HEIC/HEIF or WebP for resizing/transcoding. Next step: convert it to PNG/JPEG first via run_command (e.g., Python Pillow, ffmpeg, or ImageMagick), or pass a PNG/JPEG file, then call read_image again.${detailSuffix}`;
    }
    return `Failed to resize/transcode ${mimeType} (${target}) on Windows via System.Drawing. Next step: convert it to a standard PNG/JPEG first via run_command (e.g., Python Pillow, ffmpeg, or ImageMagick), then call read_image again.${detailSuffix}`;
  }

  if (osPlatform !== "darwin") {
    if (isHeic) {
      return `HEIC/HEIF conversion is not supported on ${osPlatform} without a built-in image converter (${target}). Next step: convert it to PNG/JPEG first via run_command (e.g., heif-convert, ImageMagick, ffmpeg, or Python Pillow with pillow-heif), or pass a PNG/JPEG file, then call read_image again.`;
    }
    const sizeText = bytes !== undefined ? ` (${bytes} bytes)` : "";
    return `Cannot resize/transcode ${mimeType}${sizeText} (${target}) on ${osPlatform}: no built-in image converter is available. Next step: resize or convert it to PNG/JPEG (max_dimension ${maxDimension}, <=2.5 MiB) via run_command (e.g., Python Pillow, ffmpeg, or ImageMagick), then call read_image again.`;
  }

  return `Failed to resize/transcode ${mimeType} (${target}) on macOS via sips. Next step: convert it to PNG/JPEG via run_command (e.g., Python Pillow, ffmpeg, or ImageMagick), then call read_image again.${detailSuffix}`;
}

async function readImageForMcp(
  target: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<McpToolResult> {
  const info = await stat(target);
  if (!info.isFile()) {
    throw new Error(`Path is not a regular file: ${target}`);
  }
  if (info.size === 0) {
    throw new Error(`Image file is empty: ${target}`);
  }
  if (info.size > MAX_IMAGE_SOURCE_BYTES) {
    throw new Error(`Image size (${info.size} bytes) exceeds 32 MiB source cap`);
  }

  const rawMaxDim = typeof args.max_dimension === "number" && Number.isFinite(args.max_dimension)
    ? Math.floor(args.max_dimension)
    : DEFAULT_IMAGE_MAX_DIMENSION;
  const maxDimension = Math.min(Math.max(rawMaxDim, MIN_IMAGE_MAX_DIMENSION), MAX_IMAGE_MAX_DIMENSION);
  const rawQuality = typeof args.quality === "number" && Number.isFinite(args.quality)
    ? Math.floor(args.quality)
    : DEFAULT_IMAGE_QUALITY;
  const requestedQuality = Math.min(Math.max(rawQuality, 1), 100);

  const originalBuf = await readFile(target);
  signal?.throwIfAborted();
  const originalSha = sha256Buffer(originalBuf);
  const originalMime = detectImageMime(target, originalBuf);
  if (!originalMime) {
    throw new Error(`Unsupported image format for ${target}. Supported formats: png, jpg, jpeg, webp, heic, heif, gif.`);
  }

  let originalDims = parseImageDimensionsFromBuffer(originalBuf, originalMime);
  if (!originalDims && process.platform === "darwin") {
    originalDims = await querySipsDimensions(target, signal);
  }

  const needsFormatConvert = originalMime === "image/heic" || originalMime === "image/heif";
  const exceedsDimension = Boolean(
    originalDims && (originalDims.width > maxDimension || originalDims.height > maxDimension),
  );
  const exceedsOutputCap = originalBuf.length > MAX_IMAGE_OUTPUT_BYTES;

  let outBuf: Buffer = originalBuf;
  let outMime = originalMime;
  let outDims = originalDims;
  let resized = false;
  let reencoded = false;

  if (needsFormatConvert || exceedsDimension || exceedsOutputCap) {
    if (process.platform === "darwin" || process.platform === "win32") {
      const workDir = await mkdtemp(join(tmpdir(), "orbis-mcp-img-"));
      try {
        const outPath = join(workDir, "out.jpg");
        const runTranscode = (dim: number | undefined, quality: number) =>
          process.platform === "darwin"
            ? transcodeImageWithSips({ inputPath: target, outputPath: outPath, ...(dim ? { maxDimension: dim } : {}), format: "jpeg", quality, ...(signal ? { signal } : {}) })
            : transcodeImageWithPowerShell({ inputPath: target, outputPath: outPath, ...(dim ? { maxDimension: dim } : {}), quality, ...(signal ? { signal } : {}) });

        const targetDim = exceedsDimension ? maxDimension : undefined;
        outBuf = await runTranscode(targetDim, requestedQuality);
        outMime = "image/jpeg";
        reencoded = true;
        resized = exceedsDimension;

        const fallbackAttempts: Array<{ dim?: number; quality: number }> = [
          { ...(targetDim ? { dim: targetDim } : {}), quality: Math.min(requestedQuality, 70) },
          { dim: Math.min(targetDim ?? maxDimension, 1280), quality: 65 },
          { dim: Math.min(targetDim ?? maxDimension, 1024), quality: 55 },
          { dim: Math.min(targetDim ?? maxDimension, 768), quality: 45 },
        ];
        for (const attempt of fallbackAttempts) {
          if (outBuf.length <= MAX_IMAGE_OUTPUT_BYTES) break;
          signal?.throwIfAborted();
          outBuf = await runTranscode(attempt.dim, attempt.quality);
          if (attempt.dim && (!originalDims || originalDims.width > attempt.dim || originalDims.height > attempt.dim)) {
            resized = true;
          }
        }
        outDims = parseImageDimensionsFromBuffer(outBuf, outMime);
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new Error(formatImageTranscodeError({
          osPlatform: process.platform,
          mimeType: originalMime,
          target,
          maxDimension,
          bytes: originalBuf.length,
          cause: err,
        }));
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    } else if (needsFormatConvert) {
      throw new Error(formatImageTranscodeError({
        osPlatform: process.platform,
        mimeType: originalMime,
        target,
        maxDimension,
        bytes: originalBuf.length,
      }));
    }
  }

  if (outBuf.length > MAX_IMAGE_OUTPUT_BYTES) {
    if (process.platform !== "darwin" && process.platform !== "win32") {
      throw new Error(formatImageTranscodeError({
        osPlatform: process.platform,
        mimeType: originalMime,
        target,
        maxDimension,
        bytes: outBuf.length,
      }));
    }
    throw new Error(
      `Image output size (${outBuf.length} bytes) exceeds ${MAX_IMAGE_OUTPUT_BYTES} byte safe MCP transport cap. Next step: resize or compress it to PNG/JPEG (<=2.5 MiB) via run_command (e.g., Python Pillow, ffmpeg, or ImageMagick), then call read_image again.`,
    );
  }

  const includeBase64 = args.include_base64 === true;
  if (includeBase64 && outBuf.length > MAX_INLINE_IMAGE_BASE64_BYTES) {
    throw new Error(
      `include_base64 requires output image <=${MAX_INLINE_IMAGE_BASE64_BYTES} bytes (got ${outBuf.length} bytes). Pass a smaller max_dimension or lower quality, or omit include_base64 and use image_download_url.`,
    );
  }
  const encodedBase64 = outBuf.toString("base64");

  const meta = {
    path: target,
    sha256: originalSha,
    original_mime_type: originalMime,
    original_bytes: originalBuf.length,
    ...(originalDims ? { original_width: originalDims.width, original_height: originalDims.height } : {}),
    mime_type: outMime,
    bytes: outBuf.length,
    ...(outDims ? { width: outDims.width, height: outDims.height } : {}),
    resized,
    reencoded,
    max_dimension: maxDimension,
    ...(includeBase64 ? { image_base64: encodedBase64 } : {}),
  };

  return {
    content: [
      { type: "image", data: encodedBase64, mimeType: outMime },
      { type: "text", text: JSON.stringify(meta, null, 2) },
    ],
    _meta: meta,
  };
}

/** Register writes before yielding to another request, including the final atomic rename. */
export class LocalMcpTools {
  private readonly writes = new Set<Promise<McpToolResult>>();
  private draining: Promise<void> | undefined;
  private readonly desktopControl: DesktopMcpController | undefined;

  constructor(desktopControl?: DesktopMcpController) {
    this.desktopControl = desktopControl;
  }

  execute(name: string, args: Record<string, unknown>, context: McpToolContext): Promise<McpToolResult> {
    const mergedContext: McpToolContext =
      context.desktopControl === undefined && this.desktopControl !== undefined
        ? { ...context, desktopControl: this.desktopControl }
        : context;
    const task = executeLocalMcpTool(name, args, mergedContext);
    if (name !== "write_file" && name !== "edit_file") return task;
    this.writes.add(task);
    return task.finally(() => this.writes.delete(task));
  }

  drain(): Promise<void> {
    // Cancelling a prompt during pre-authorization cleanup must join the original tree kills.
    return this.draining ??= this.finishPending().finally(() => { this.draining = undefined; });
  }

  private async finishPending(): Promise<void> {
    const results = await Promise.allSettled([...this.writes, terminateAllMcpCommands()]);
    if (results.some(result => result.status === "rejected" || result.value?.isError)) {
      throw new Error("MCP command or write cleanup failed");
    }
  }
}

export async function executeLocalMcpTool(
  name: string,
  args: Record<string, unknown>,
  context: McpToolContext = {},
): Promise<McpToolResult> {
  try {
    context.signal?.throwIfAborted();
    const paths = context.paths ?? mcpPathBase();
    if (name === "run_command") {
      const command = typeof args.command === "string" ? args.command : "";
      if (!command.trim()) throw new Error("command is required");
      const cwd = resolveToolPath(paths, args.cwd);
      const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : DEFAULT_CMD_TIMEOUT_MS;
      const yieldMs = typeof args.yield_ms === "number" ? args.yield_ms : DEFAULT_CMD_YIELD_MS;
      const idempotencyKey = typeof args.idempotency_key === "string" && args.idempotency_key.trim()
        ? args.idempotency_key.trim()
        : undefined;
      const snapshot = await startOrReuseCommandJob({
        command,
        cwd,
        timeoutMs,
        yieldMs,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      }, context);
      const failed = !snapshot.running && (snapshot.exitCode !== 0 || snapshot.timedOut || snapshot.cancelled);
      return {
        content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }],
        ...(failed ? { isError: true } : {}),
      };
    }

    if (name === "command_job") {
      const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
      if (!jobId) throw new Error("job_id is required");
      const job = commandJobs.get(jobId);
      if (!job) throw new Error(`Unknown or expired job_id: ${jobId}`);
      const action = args.action === "poll" || args.action === "cancel" ? args.action : "wait";
      const stdoutOffset = typeof args.stdout_offset === "number"
        ? args.stdout_offset
        : (typeof args.output_offset === "number" ? args.output_offset : 0);
      const stderrOffset = typeof args.stderr_offset === "number" ? args.stderr_offset : 0;

      if (action === "cancel") {
        if (job.running) {
          job.cancelled = true;
          if (job.timer) {
            clearTimeout(job.timer);
            job.timer = undefined;
          }
          await terminateJob(job);
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify(formatJobSnapshot(job, { stdoutOffset, stderrOffset }), null, 2),
          }],
        };
      }

      if (action === "wait" && job.running) {
        const waitMs = Math.min(Math.max(typeof args.wait_ms === "number" ? args.wait_ms : 10_000, 50), MAX_CMD_JOB_WAIT_MS);
        await waitForJob(job, waitMs);
      }

      const snapshot = formatJobSnapshot(job, { stdoutOffset, stderrOffset });
      const failed = !snapshot.running && (snapshot.exitCode !== 0 || snapshot.timedOut || snapshot.cancelled);
      return {
        content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }],
        ...(failed ? { isError: true } : {}),
      };
    }

    if (name === "read_file") {
      const target = resolveToolPath(paths, args.path);
      const encoding = args.encoding === "base64" ? "base64" : "utf8";
      const includeMetadata = args.include_metadata === true;
      const hasLineSlice = typeof args.start_line === "number" || typeof args.end_line === "number";
      const info = await stat(target);

      if (info.isDirectory()) {
        if (/\.(?:pages|numbers|key)$/i.test(target)) {
          throw new Error(
            `${target} is an Apple iWork package bundle. Call read_document({ path: '${target}' }) to inspect its structured text and preview pages.`,
          );
        }
        throw new Error(`Path is a directory, not a regular file: ${target}. Use list_directory instead.`);
      }
      if (!info.isFile()) {
        throw new Error(`Path is not a regular file: ${target}`);
      }

      if (encoding === "base64") {
        if (info.size > MAX_FULL_READ_BYTES) {
          throw new Error(`File size (${info.size} bytes) exceeds 8 MiB single-read cap`);
        }
        const buf = await readFile(target, context.signal ? { signal: context.signal } : undefined);
        const sha256 = sha256Buffer(buf);
        return {
          content: [{ type: "text", text: buf.toString("base64") }],
          _meta: { sha256, bytes: buf.length },
        };
      }

      // DOC-MCP-01: Sniff initial 8 KiB before UTF-8 decoding to prevent binary/rich-document mojibake
      // and transparently decode UTF-16LE / UTF-16BE BOM text files.
      let prefixBuf = Buffer.alloc(0);
      if (info.size > 0) {
        const fh = await open(target, "r");
        try {
          const sniffLen = Math.min(info.size, 8192);
          prefixBuf = Buffer.allocUnsafe(sniffLen);
          const { bytesRead } = await fh.read(prefixBuf, 0, sniffLen, 0);
          prefixBuf = prefixBuf.subarray(0, bytesRead);
        } finally {
          await fh.close().catch(() => {});
        }
      }
      const headerKind = classifyFileHeader(target, prefixBuf);
      if (headerKind.kind === "rich_document") {
        throw new Error(
          `${target} is a ${headerKind.format.toUpperCase()} rich document (${info.size} bytes), which cannot be decoded as raw UTF-8 text. Call read_document({ path: '${target}' }) to inspect its outline, structured text, tables, formulas, or rendered page images.`,
        );
      }
      if (headerKind.kind === "image") {
        throw new Error(
          `${target} is a raster image (${headerKind.mimeType}, ${info.size} bytes). Call read_image({ path: '${target}' }) to inspect it visually, or pass encoding='base64' for raw bytes.`,
        );
      }
      if (headerKind.kind === "binary") {
        throw new Error(
          `${target} appears to be a binary file (${headerKind.reason}, ${info.size} bytes) and cannot be read as UTF-8 text without corruption. Pass encoding='base64' (<=8 MiB) or inspect via run_command.`,
        );
      }

      if (headerKind.kind === "utf16_text") {
        if (info.size > MAX_FULL_READ_BYTES) {
          throw new Error(`UTF-16 file size (${info.size} bytes) exceeds 8 MiB single-read cap`);
        }
        const buf = await readFile(target, context.signal ? { signal: context.signal } : undefined);
        if ((buf.length - headerKind.bomBytes) % 2 !== 0) {
          throw new Error(
            `Malformed UTF-16 file (${target}): odd byte length (${buf.length} bytes); pass encoding='base64' to inspect raw bytes`,
          );
        }
        const sha256 = sha256Buffer(buf);
        let fullText: string;
        try {
          fullText = decodeUtf16Buffer(buf, headerKind.encoding, true, true);
        } catch (err) {
          throw new Error(
            `Malformed UTF-16 file (${target}): ${err instanceof Error ? err.message : String(err)}; pass encoding='base64' to inspect raw bytes`,
          );
        }
        const allLines = fullText.length === 0 ? [] : fullText.split("\n");
        const totalLines = allLines.length;
        if (hasLineSlice) {
          const start = Math.max(1, Math.floor(typeof args.start_line === "number" ? args.start_line : 1));
          const end = typeof args.end_line === "number"
            ? Math.max(start, Math.floor(args.end_line))
            : start + 1999;
          const slicedText = allLines.slice(start - 1, end).join("\n");
          const meta = {
            path: target,
            sha256,
            detected_encoding: headerKind.encoding,
            total_lines: totalLines,
            start_line: start,
            end_line: Math.min(end, totalLines),
            bytes: buf.length,
            truncated: false,
          };
          return includeMetadata
            ? { content: [{ type: "text", text: JSON.stringify({ ...meta, content: slicedText }, null, 2) }], _meta: meta }
            : { content: [{ type: "text", text: slicedText }], _meta: meta };
        }
        const meta = {
          path: target,
          sha256,
          detected_encoding: headerKind.encoding,
          total_lines: totalLines,
          bytes: buf.length,
          truncated: false,
        };
        return includeMetadata
          ? { content: [{ type: "text", text: JSON.stringify({ ...meta, content: fullText }, null, 2) }], _meta: meta }
          : { content: [{ type: "text", text: fullText }], _meta: meta };
      }

      if (hasLineSlice || info.size > MAX_FULL_READ_BYTES) {
        const start = Math.max(1, Math.floor(typeof args.start_line === "number" ? args.start_line : 1));
        const end = typeof args.end_line === "number"
          ? Math.max(start, Math.floor(args.end_line))
          : start + 1999;
        const streamed = await readLinesStreamed(target, start, end, context.signal);
        const meta = {
          path: target,
          ...(streamed.sha256 ? { sha256: streamed.sha256 } : {}),
          ...(streamed.totalLines !== undefined ? { total_lines: streamed.totalLines } : { total_lines_complete: false }),
          start_line: start,
          end_line: Math.min(end, streamed.totalLines ?? Math.min(end, streamed.scannedLines)),
          bytes: info.size,
          truncated: streamed.truncated || info.size > MAX_FULL_READ_BYTES && typeof args.end_line !== "number",
        };
        if (includeMetadata) {
          return {
            content: [{ type: "text", text: JSON.stringify({ ...meta, content: streamed.text }, null, 2) }],
            _meta: meta,
          };
        }
        return {
          content: [{ type: "text", text: streamed.text }],
          _meta: meta,
        };
      }

      const buf = await readFile(target, context.signal ? { signal: context.signal } : undefined);
      const sha256 = sha256Buffer(buf);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      } catch (err) {
        if (err instanceof TypeError) {
          throw new Error(
            `${target} contains invalid UTF-8 byte sequences (${buf.length} bytes) and cannot be read as UTF-8 text without corruption. Pass encoding='base64' (<=8 MiB) or inspect via run_command.`,
          );
        }
        throw err;
      }
      const totalLines = text.length === 0 ? 0 : text.split("\n").length;
      const meta = { path: target, sha256, total_lines: totalLines, bytes: buf.length, truncated: false };
      if (includeMetadata) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...meta, content: text }, null, 2) }],
          _meta: meta,
        };
      }
      return {
        content: [{ type: "text", text }],
        _meta: meta,
      };
    }

    if (name === "read_document") {
      const target = resolveToolPath(paths, args.path);
      return await readDocumentForMcp(target, args, {
        ...(context.elevated !== undefined ? { elevated: context.elevated } : {}),
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      });
    }

    if (name === "read_image") {
      const target = resolveToolPath(paths, args.path);
      return await readImageForMcp(target, args, context.signal);
    }

    if (name === "edit_file") {
      const target = resolveToolPath(paths, args.path);
      const rawEdits = Array.isArray(args.edits) ? args.edits : [];
      if (rawEdits.length === 0 || rawEdits.length > 50) {
        throw new Error("edits must contain between 1 and 50 replacements");
      }
      const rawBuf = await readFile(target);
      const previousSha = sha256Buffer(rawBuf);
      const expectedSha = typeof args.expected_sha256 === "string" ? args.expected_sha256.trim().toLowerCase() : "";
      if (expectedSha && expectedSha !== previousSha) {
        throw new Error(`SHA-256 conflict on ${target}: expected ${expectedSha}, actual ${previousSha}`);
      }

      const hasUtf8Bom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
      const originalText = (hasUtf8Bom ? rawBuf.subarray(3) : rawBuf).toString("utf8");
      const dominantCrlf = originalText.includes("\r\n");

      interface LocatedSpan {
        start: number;
        end: number;
        replacement: string;
      }
      const spans: LocatedSpan[] = [];

      for (let i = 0; i < rawEdits.length; i++) {
        const item = rawEdits[i] as { old_text?: unknown; new_text?: unknown };
        if (!item || typeof item.old_text !== "string" || item.old_text.length === 0 || typeof item.new_text !== "string") {
          throw new Error(`Edit #${i + 1} requires non-empty old_text and string new_text`);
        }
        let needle = item.old_text;
        let replacement = item.new_text;
        let firstIdx = originalText.indexOf(needle);
        if (firstIdx === -1 && dominantCrlf && !needle.includes("\r\n") && needle.includes("\n")) {
          needle = needle.replace(/\n/g, "\r\n");
          replacement = replacement.replace(/\r?\n/g, "\r\n");
          firstIdx = originalText.indexOf(needle);
        }
        if (firstIdx === -1) {
          throw new Error(`Edit #${i + 1} old_text not found in ${target}`);
        }
        const secondIdx = originalText.indexOf(needle, firstIdx + 1);
        if (secondIdx !== -1) {
          throw new Error(`Edit #${i + 1} old_text is ambiguous (matches multiple locations in ${target})`);
        }
        spans.push({ start: firstIdx, end: firstIdx + needle.length, replacement });
      }

      spans.sort((a, b) => a.start - b.start);
      for (let i = 1; i < spans.length; i++) {
        if (spans[i]!.start < spans[i - 1]!.end) {
          throw new Error(`Overlapping edit spans detected in ${target}`);
        }
      }

      let updatedText = "";
      let cursor = 0;
      for (const span of spans) {
        updatedText += originalText.slice(cursor, span.start) + span.replacement;
        cursor = span.end;
      }
      updatedText += originalText.slice(cursor);

      const bodyBuf = Buffer.from(updatedText, "utf8");
      const finalBuf = hasUtf8Bom
        ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyBuf])
        : bodyBuf;
      const newSha = sha256Buffer(finalBuf);

      if (args.dry_run !== true) {
        await atomicWriteBuffer(target, finalBuf, context.signal);
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            path: target,
            previous_sha256: previousSha,
            sha256: newSha,
            applied_edits: spans.length,
            dry_run: args.dry_run === true,
          }, null, 2),
        }],
        _meta: { sha256: newSha, previous_sha256: previousSha },
      };
    }

    if (name === "write_file") {
      const target = resolveToolPath(paths, args.path);
      const content = typeof args.content === "string" ? args.content : "";
      const encoding = args.encoding === "base64" ? "base64" : "utf8";
      const expectedSha = typeof args.expected_sha256 === "string" ? args.expected_sha256.trim().toLowerCase() : "";

      if (expectedSha) {
        let existingBuf: Buffer | undefined;
        try {
          existingBuf = await readFile(target);
        } catch (err) {
          if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
        }
        if (expectedSha === "new") {
          if (existingBuf !== undefined) {
            throw new Error(`File already exists at ${target} (expected_sha256='new')`);
          }
        } else {
          const actualSha = existingBuf ? sha256Buffer(existingBuf) : "missing";
          if (actualSha !== expectedSha) {
            throw new Error(`SHA-256 conflict on ${target}: expected ${expectedSha}, actual ${actualSha}`);
          }
        }
      }

      const outBuf = Buffer.from(content, encoding);
      const newSha = sha256Buffer(outBuf);
      await atomicWriteBuffer(target, outBuf, context.signal);
      return {
        content: [{ type: "text", text: `Wrote ${target}` }],
        _meta: { path: target, sha256: newSha, bytes: outBuf.length },
      };
    }

    if (name === "list_directory") {
      const target = resolveToolPath(paths, args.path);
      const offset = Math.max(0, Math.floor(typeof args.offset === "number" && Number.isFinite(args.offset) ? args.offset : 0));
      const limit = Math.min(
        Math.max(
          Math.floor(typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : DEFAULT_LIST_DIR_LIMIT),
          1,
        ),
        MAX_LIST_DIR_LIMIT,
      );
      const entries = await readdir(target, { withFileTypes: true });
      const sliced = entries.slice(offset, offset + limit);
      const items: Array<{ name: string; type: "directory" | "symlink" | "file"; size: number }> = [];
      for (let i = 0; i < sliced.length; i += 64) {
        context.signal?.throwIfAborted();
        const batch = sliced.slice(i, i + 64);
        const resolvedBatch = await Promise.all(batch.map(async (entry) => {
          const entryType: "directory" | "symlink" | "file" =
            entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "file";
          if (entryType === "directory") {
            return { name: entry.name, type: entryType, size: 0 };
          }
          const full = join(target, entry.name);
          let size = 0;
          try {
            const st = await stat(full);
            size = st.isDirectory() ? 0 : st.size;
          } catch {
            /* ignore broken symlink or permission error */
          }
          return { name: entry.name, type: entryType, size };
        }));
        items.push(...resolvedBatch);
      }
      const nextOffset = offset + sliced.length;
      const truncated = nextOffset < entries.length;
      const payload = truncated || offset > 0
        ? {
            path: target,
            entries: items,
            total_entries: entries.length,
            offset,
            truncated,
            ...(truncated ? { next_offset: nextOffset } : {}),
          }
        : { path: target, entries: items };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    }

    if (name === "search_files") {
      const root = resolveToolPath(paths, args.path);
      const query = typeof args.query === "string" ? args.query : "";
      const contentPattern = typeof args.content_pattern === "string" ? args.content_pattern : "";
      if (!query.trim() && !contentPattern.trim()) {
        throw new Error("Provide query (filename filter) and/or content_pattern (content grep)");
      }
      const maxResults = Math.min(Math.max(typeof args.max_results === "number" ? args.max_results : 100, 1), 1000);
      const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : undefined;
      const found = await searchFilesAndContents({
        root,
        ...(query.trim() ? { query } : {}),
        ...(contentPattern.trim() ? { contentPattern } : {}),
        maxResults,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }, context.signal);
      return { content: [{ type: "text", text: JSON.stringify({ root, ...found }, null, 2) }] };
    }

    if (name === "system_info") {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            elevated: context.elevated === true,
            platform: platform(),
            release: release(),
            arch: arch(),
            hostname: osHostname(),
            username: userInfo().username,
            homedir: paths.homeDir,
            cwd: paths.cwd,
          }, null, 2),
        }],
      };
    }

    if (name === "desktop_list_displays") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      const result = await desktop.mcpListDisplays(context.signal);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        _meta: result,
      };
    }

    if (name === "desktop_screenshot") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      const regionRaw = args.region;
      const region =
        regionRaw && typeof regionRaw === "object" && !Array.isArray(regionRaw)
          ? (regionRaw as DesktopMcpScreenshotArgs["region"])
          : undefined;
      const shotArgs: DesktopMcpScreenshotArgs = {
        ...(typeof args.display_id === "string" ? { display_id: args.display_id } : {}),
        ...(region ? { region } : {}),
        ...(typeof args.max_dimension === "number" ? { max_dimension: args.max_dimension } : {}),
        ...(args.format === "png" || args.format === "jpeg" ? { format: args.format } : {}),
        ...(typeof args.quality === "number" ? { quality: args.quality } : {}),
        ...(typeof args.since_observation_id === "string" ? { since_observation_id: args.since_observation_id } : {}),
        ...(typeof args.zoom === "boolean" ? { zoom: args.zoom } : {}),
        ...(typeof args.include_ocr === "boolean" ? { include_ocr: args.include_ocr } : {}),
        ...(typeof args.include_elements === "boolean" ? { include_elements: args.include_elements } : {}),
        ...(typeof args.max_elements === "number" ? { max_elements: args.max_elements } : {}),
        ...(typeof args.target_app === "string" ? { target_app: args.target_app } : {}),
        ...(typeof args.window_id === "string" ? { window_id: args.window_id } : {}),
        ...(typeof args.pid === "number" ? { pid: args.pid } : {}),
        ...(Array.isArray(args.exclude_apps)
          ? { exclude_apps: args.exclude_apps.filter((a): a is string => typeof a === "string") }
          : {}),
        ...(typeof args.mask_secure_fields === "boolean" ? { mask_secure_fields: args.mask_secure_fields } : {}),
        ...(typeof args.show_cursor === "boolean" ? { show_cursor: args.show_cursor } : {}),
      };
      const shot = await desktop.mcpScreenshot(shotArgs, context.signal);
      if (shot.unchanged || !shot.imageBase64) {
        return {
          content: [{ type: "text", text: JSON.stringify(shot.metadata, null, 2) }],
          _meta: shot.metadata,
        };
      }
      return {
        content: [
          { type: "image", data: shot.imageBase64, mimeType: shot.mimeType },
          { type: "text", text: JSON.stringify(shot.metadata, null, 2) },
        ],
        _meta: shot.metadata,
      };
    }

    if (name === "desktop_mouse") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (typeof args.action !== "string") {
        throw new Error("desktop_mouse requires an action");
      }
      const regionRaw = args.region;
      const region =
        regionRaw && typeof regionRaw === "object" && !Array.isArray(regionRaw)
          ? (regionRaw as DesktopMcpMouseArgs["region"])
          : undefined;
      const mouseArgs: DesktopMcpMouseArgs = {
        action: args.action as DesktopMcpMouseArgs["action"],
        ...(typeof args.display_id === "string" ? { display_id: args.display_id } : {}),
        ...(typeof args.observation_id === "string" ? { observation_id: args.observation_id } : {}),
        ...(region ? { region } : {}),
        ...(typeof args.snapshot_id === "string" ? { snapshot_id: args.snapshot_id } : {}),
        ...(typeof args.element_id === "string" ? { element_id: args.element_id } : {}),
        ...(typeof args.norm_x === "number" ? { norm_x: args.norm_x } : {}),
        ...(typeof args.norm_y === "number" ? { norm_y: args.norm_y } : {}),
        ...(typeof args.x === "number" ? { x: args.x } : {}),
        ...(typeof args.y === "number" ? { y: args.y } : {}),
        ...(typeof args.end_norm_x === "number" ? { end_norm_x: args.end_norm_x } : {}),
        ...(typeof args.end_norm_y === "number" ? { end_norm_y: args.end_norm_y } : {}),
        ...(typeof args.end_x === "number" ? { end_x: args.end_x } : {}),
        ...(typeof args.end_y === "number" ? { end_y: args.end_y } : {}),
        ...(typeof args.duration_ms === "number" ? { duration_ms: args.duration_ms } : {}),
        ...(typeof args.steps === "number" ? { steps: args.steps } : {}),
        ...(args.button === "left" || args.button === "right" || args.button === "middle"
          ? { button: args.button }
          : {}),
        ...(typeof args.scroll_x === "number" ? { scroll_x: args.scroll_x } : {}),
        ...(typeof args.scroll_y === "number" ? { scroll_y: args.scroll_y } : {}),
        ...(Array.isArray(args.modifiers)
          ? { modifiers: args.modifiers.filter((m): m is string => typeof m === "string") }
          : {}),
        ...(typeof args.background === "boolean" ? { background: args.background } : {}),
        ...(typeof args.target_pid === "number" ? { target_pid: args.target_pid } : {}),
        ...(typeof args.window_id === "string" ? { window_id: args.window_id } : {}),
        ...(typeof args.check_occlusion === "boolean" ? { check_occlusion: args.check_occlusion } : {}),
        ...(typeof args.dry_run === "boolean" ? { dry_run: args.dry_run } : {}),
      };
      const result = await desktop.mcpMouse(mouseArgs, context.signal);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        _meta: result,
      };
    }

    if (name === "desktop_keyboard") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (typeof args.action !== "string") {
        throw new Error("desktop_keyboard requires an action");
      }
      const keyArgs: DesktopMcpKeyboardArgs = {
        action: args.action as DesktopMcpKeyboardArgs["action"],
        ...(typeof args.text === "string" ? { text: args.text } : {}),
        ...(typeof args.key === "string" ? { key: args.key } : {}),
        ...(Array.isArray(args.keys)
          ? { keys: args.keys.filter((k): k is string => typeof k === "string") }
          : {}),
        ...(Array.isArray(args.modifiers)
          ? { modifiers: args.modifiers.filter((m): m is string => typeof m === "string") }
          : {}),
        ...(typeof args.target_window === "string" ? { target_window: args.target_window } : {}),
        ...(typeof args.snapshot_id === "string" ? { snapshot_id: args.snapshot_id } : {}),
        ...(typeof args.element_id === "string" ? { element_id: args.element_id } : {}),
        ...(typeof args.background === "boolean" ? { background: args.background } : {}),
        ...(typeof args.target_pid === "number" ? { target_pid: args.target_pid } : {}),
        ...(typeof args.allow_secure_field === "boolean" ? { allow_secure_field: args.allow_secure_field } : {}),
        ...(typeof args.dry_run === "boolean" ? { dry_run: args.dry_run } : {}),
      };
      const result = await desktop.mcpKeyboard(keyArgs, context.signal);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        _meta: result,
      };
    }

    if (name === "desktop_clipboard") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (typeof args.action !== "string") {
        throw new Error("desktop_clipboard requires an action ('read' or 'write')");
      }
      const clipArgs: DesktopMcpClipboardArgs = {
        action: args.action as DesktopMcpClipboardArgs["action"],
        ...(typeof args.text === "string" ? { text: args.text } : {}),
      };
      const result = await desktop.mcpClipboard(clipArgs, context.signal);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        _meta: result,
      };
    }

    if (name === "desktop_windows") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (!desktop.mcpWindows) {
        throw new Error("desktop_windows is not available on this Host desktop controller");
      }
      if (typeof args.action !== "string") {
        throw new Error("desktop_windows requires an action");
      }
      const result = await desktop.mcpWindows(args as unknown as DesktopMcpWindowsArgs, context.signal);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        _meta: result,
      };
    }

    if (name === "desktop_inspect") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (!desktop.mcpInspect) {
        throw new Error("desktop_inspect is not available on this Host desktop controller");
      }
      const result = await desktop.mcpInspect(args as unknown as DesktopMcpInspectArgs, context.signal);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        _meta: result,
      };
    }

    if (name === "desktop_annotate") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (!desktop.mcpAnnotate) {
        throw new Error("desktop_annotate is not available on this Host desktop controller");
      }
      const result = await desktop.mcpAnnotate(args as unknown as DesktopMcpAnnotateArgs, context.signal);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        _meta: result,
      };
    }

    if (name === "desktop_wait") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (!desktop.mcpWait) {
        throw new Error("desktop_wait is not available on this Host desktop controller");
      }
      if (
        args.condition !== undefined &&
        typeof args.condition !== "string"
      ) {
        throw new Error("desktop_wait condition must be a string");
      }
      const waited = await desktop.mcpWait(args as unknown as DesktopMcpWaitArgs, context.signal);
      if (waited.imageBase64 && waited.mimeType) {
        return {
          content: [
            { type: "image", data: waited.imageBase64, mimeType: waited.mimeType },
            { type: "text", text: JSON.stringify(waited.metadata, null, 2) },
          ],
          _meta: waited.metadata,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(waited.metadata, null, 2) }],
        _meta: waited.metadata,
      };
    }

    if (name === "desktop_batch") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (!desktop.mcpBatch) {
        throw new Error("desktop_batch is not available on this Host desktop controller");
      }
      const batchOut = await desktop.mcpBatch(args as unknown as DesktopMcpBatchArgs, context.signal);
      const blocks: Array<{ type: "image"; data: string; mimeType: string } | { type: "text"; text: string }> = [];
      if (batchOut.imageBase64 && batchOut.mimeType) {
        blocks.push({ type: "image", data: batchOut.imageBase64, mimeType: batchOut.mimeType });
      }
      blocks.push({ type: "text", text: JSON.stringify(batchOut.summary, null, 2) });
      return {
        content: blocks,
        _meta: batchOut.summary,
        ...(!batchOut.ok ? { isError: true } : {}),
      };
    }

    if (name === "desktop_stop") {
      const desktop = context.desktopControl ?? getFallbackDesktopController();
      if (!desktop.mcpStop) {
        throw new Error("desktop_stop is not available on this Host desktop controller");
      }
      const result = await desktop.mcpStop(args as unknown as DesktopMcpStopArgs);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        _meta: result,
      };
    }

    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      isError: true,
    };
  }
}
