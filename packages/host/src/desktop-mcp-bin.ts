#!/usr/bin/env node
import { runDesktopMcpCli } from "./desktop-mcp-stdio.js";

runDesktopMcpCli(process.argv.slice(2)).catch((error) => {
  process.stderr.write(
    `[orbis-desktop-mcp] Fatal: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
