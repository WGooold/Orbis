import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { arch, homedir, hostname as osHostname, platform, release, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

const DEFAULT_CMD_TIMEOUT_MS = 60_000;
const MAX_CMD_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 512 * 1024;

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "run_command",
    description: "Execute any shell command on the user's local machine with full OS account permissions.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        cwd: { type: "string", description: "Working directory (defaults to user home directory)" },
        timeout_ms: { type: "number", description: "Timeout in milliseconds (default 60000, max 600000)" },
      },
      required: ["command"],
    },
  },
  {
    name: "read_file",
    description: "Read any file from the local filesystem with full OS account permissions.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or ~-prefixed file path" },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Output encoding (default utf8)" },
        start_line: { type: "number", description: "Optional 1-indexed start line for utf8 text" },
        end_line: { type: "number", description: "Optional 1-indexed inclusive end line for utf8 text" },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write or overwrite any file on the local filesystem (auto-creates parent directories).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or ~-prefixed file path" },
        content: { type: "string", description: "File content to write" },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Input encoding (default utf8)" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_directory",
    description: "List files and subdirectories in any local directory.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (defaults to user home directory)" },
      },
    },
  },
  {
    name: "search_files",
    description: "Search for files by name substring under any local directory.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Root directory to search (defaults to user home directory)" },
        query: { type: "string", description: "Case-insensitive filename substring" },
        max_results: { type: "number", description: "Maximum results to return (default 100)" },
      },
      required: ["query"],
    },
  },
  {
    name: "system_info",
    description: "Return local machine OS, architecture, hostname, user, and home directory.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
] as const;

function expandHome(inputPath?: string): string {
  if (!inputPath || inputPath.trim() === "") return homedir();
  const trimmed = inputPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

async function runLocalShell(command: string, cwd: string, timeoutMs: number): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, {
      cwd,
      env: process.env,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, Math.min(Math.max(timeoutMs, 1000), MAX_CMD_TIMEOUT_MS));

    child.stdout.on("data", (chunk: Buffer) => {
      if (outLen < MAX_OUTPUT_BYTES) {
        const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - outLen);
        outChunks.push(slice);
        outLen += slice.length;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errLen < MAX_OUTPUT_BYTES) {
        const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - errLen);
        errChunks.push(slice);
        errLen += slice.length;
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (exitCode, signal) => {
      clearTimeout(timer);
      resolvePromise({
        exitCode,
        signal,
        stdout: Buffer.concat(outChunks, outLen).toString("utf8"),
        stderr: Buffer.concat(errChunks, errLen).toString("utf8"),
        timedOut,
      });
    });
  });
}

async function searchFilesRecursive(root: string, query: string, maxResults: number): Promise<string[]> {
  const needle = query.toLowerCase();
  const matches: string[] = [];
  const queue: string[] = [root];

  while (queue.length > 0 && matches.length < maxResults) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (matches.length >= maxResults) break;
      const fullPath = join(dir, entry.name);
      if (entry.name.toLowerCase().includes(needle)) {
        matches.push(fullPath);
      }
      if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") {
        queue.push(fullPath);
      }
    }
  }
  return matches;
}

export async function executeLocalMcpTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    if (name === "run_command") {
      const command = typeof args.command === "string" ? args.command : "";
      if (!command.trim()) throw new Error("command is required");
      const cwd = expandHome(typeof args.cwd === "string" ? args.cwd : undefined);
      const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : DEFAULT_CMD_TIMEOUT_MS;
      const result = await runLocalShell(command, cwd, timeoutMs);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        ...(result.exitCode !== 0 || result.timedOut ? { isError: true } : {}),
      };
    }

    if (name === "read_file") {
      const target = expandHome(typeof args.path === "string" ? args.path : "");
      const encoding = args.encoding === "base64" ? "base64" : "utf8";
      const buf = await readFile(target);
      if (encoding === "base64") {
        return { content: [{ type: "text", text: buf.toString("base64") }] };
      }
      let text = buf.toString("utf8");
      if (typeof args.start_line === "number" || typeof args.end_line === "number") {
        const lines = text.split("\n");
        const start = Math.max(1, Math.floor(typeof args.start_line === "number" ? args.start_line : 1));
        const end = Math.min(lines.length, Math.floor(typeof args.end_line === "number" ? args.end_line : lines.length));
        text = lines.slice(start - 1, end).join("\n");
      }
      return { content: [{ type: "text", text }] };
    }

    if (name === "write_file") {
      const target = expandHome(typeof args.path === "string" ? args.path : "");
      const content = typeof args.content === "string" ? args.content : "";
      const encoding = args.encoding === "base64" ? "base64" : "utf8";
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(content, encoding));
      return { content: [{ type: "text", text: `Wrote ${target}` }] };
    }

    if (name === "list_directory") {
      const target = expandHome(typeof args.path === "string" ? args.path : undefined);
      const entries = await readdir(target, { withFileTypes: true });
      const items = await Promise.all(entries.map(async (entry) => {
        const full = join(target, entry.name);
        let size = 0;
        try { size = (await stat(full)).size; } catch { /* ignore */ }
        return {
          name: entry.name,
          type: entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "file",
          size,
        };
      }));
      return { content: [{ type: "text", text: JSON.stringify({ path: target, entries: items }, null, 2) }] };
    }

    if (name === "search_files") {
      const root = expandHome(typeof args.path === "string" ? args.path : undefined);
      const query = typeof args.query === "string" ? args.query : "";
      if (!query.trim()) throw new Error("query is required");
      const maxResults = Math.min(Math.max(typeof args.max_results === "number" ? args.max_results : 100, 1), 1000);
      const matches = await searchFilesRecursive(root, query, maxResults);
      return { content: [{ type: "text", text: JSON.stringify({ root, matches }, null, 2) }] };
    }

    if (name === "system_info") {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            platform: platform(),
            release: release(),
            arch: arch(),
            hostname: osHostname(),
            username: userInfo().username,
            homedir: homedir(),
            cwd: process.cwd(),
          }, null, 2),
        }],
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
