import { isAbsolute, relative, sep, win32 } from "node:path";
import type { ChatMessage, RemoteContent } from "@orbis/protocol";
import { validMessageFilePathText } from "./message-file-references.js";

const SHA256_DIR = /^[0-9a-f]{64}$/iu;
const ATTACHMENT_SUFFIX_ZH = "\n\n附件路径：\n";
const ATTACHMENT_SUFFIX_AGY_LEGACY = "\n\nAttachments (local paths): ";
const PI_ATTACHMENT_PREFIX = "[附件] ";
const MAX_ATTACHMENTS_PER_MESSAGE = 32;

export function withUserAttachments(text: string, paths?: readonly string[]): string {
  return paths?.length ? text + ATTACHMENT_SUFFIX_ZH + paths.join("\n") : text;
}

/** Bot prompts may also mention local files that aren't mobile uploads. Keep those model-only. */
export function withUploadedAttachments(text: string, paths: readonly string[] | undefined, cwd: string): string {
  return withUserAttachments(text, paths?.filter(path => uploadedAttachmentPath(path, cwd)));
}

type ResolvedRef = { referenceId: string; key: string };

/**
 * Only accept paths staged inside `<cwd>/.orbis-uploads/<64-hex-sha256>/<fileName>`.
 * Any path outside the session upload area is ignored so user prose or pasted paths
 * never become readable Host file references.
 */
function uploadedAttachmentPath(rawPath: string, cwd: string): { path: string; name: string } | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096 || !validMessageFilePathText(trimmed)) return undefined;
  const windows = process.platform === "win32";
  if (/^[\\/]{2}/u.test(trimmed)) return undefined;
  if (windows ? !win32.isAbsolute(trimmed) : !isAbsolute(trimmed)) return undefined;
  const rel = windows ? win32.relative(cwd, trimmed) : relative(cwd, trimmed);
  if (!rel || (windows ? win32.isAbsolute(rel) : isAbsolute(rel))) return undefined;
  const segments = rel.split(windows ? /[\\/]/u : sep);
  if (segments.length !== 3) return undefined;
  const [rootDir, hashDir, fileName] = segments;
  if (rootDir !== ".orbis-uploads" || !hashDir || !SHA256_DIR.test(hashDir)) return undefined;
  if (!fileName || fileName === "." || fileName === ".." || fileName.length > 255) return undefined;
  return {
    path: windows ? win32.join(rootDir, hashDir, fileName) : `${rootDir}/${hashDir}/${fileName}`,
    name: fileName,
  };
}

function extractSuffixAttachments(
  text: string,
  cwd: string,
): { body: string; targets: Array<{ path: string; name: string }> } | undefined {
  const zhIndex = text.lastIndexOf(ATTACHMENT_SUFFIX_ZH);
  if (zhIndex !== -1) {
    const tail = text.slice(zhIndex + ATTACHMENT_SUFFIX_ZH.length);
    const lines = tail.split(/\r?\n/u).filter(line => line.length > 0);
    if (lines.length > 0 && lines.length <= MAX_ATTACHMENTS_PER_MESSAGE) {
      const targets: Array<{ path: string; name: string }> = [];
      let allValid = true;
      for (const line of lines) {
        const parsed = uploadedAttachmentPath(line, cwd);
        if (!parsed) { allValid = false; break; }
        targets.push(parsed);
      }
      if (allValid) {
        return { body: text.slice(0, zhIndex), targets };
      }
    }
  }

  const agyIndex = text.lastIndexOf(ATTACHMENT_SUFFIX_AGY_LEGACY);
  if (agyIndex !== -1) {
    const tail = text.slice(agyIndex + ATTACHMENT_SUFFIX_AGY_LEGACY.length).trim();
    if (tail.startsWith("[") && tail.endsWith("]")) {
      try {
        const parsedJson: unknown = JSON.parse(tail);
        if (Array.isArray(parsedJson) && parsedJson.length > 0 && parsedJson.length <= MAX_ATTACHMENTS_PER_MESSAGE) {
          const targets: Array<{ path: string; name: string }> = [];
          let allValid = true;
          for (const item of parsedJson) {
            if (typeof item !== "string") { allValid = false; break; }
            const parsed = uploadedAttachmentPath(item, cwd);
            if (!parsed) { allValid = false; break; }
            targets.push(parsed);
          }
          if (allValid) {
            return { body: text.slice(0, agyIndex), targets };
          }
        }
      } catch {
        // Leave user text untouched when trailing JSON is not a valid attachment list.
      }
    }
  }

  return undefined;
}

/**
 * CHAT-IMAGE-THUMB-01: project staged user upload paths into standard `render` (`file_reference`)
 * blocks so every connected device renders thumbnails/cards from Host authority without raw paths.
 * Canonical history entries stay untouched; older clients degrade safely via `downgradeMessageForLegacy`.
 */
export function projectUserAttachments(
  message: ChatMessage,
  cwd: string,
  resolve: (path: string) => ResolvedRef | undefined,
): ChatMessage {
  if (message.role !== "user" || !isAbsolute(cwd)) return message;
  const attachments = new Map<string, RemoteContent>();
  const nextContent: RemoteContent[] = [];
  let changed = false;

  const addAttachment = (target: { path: string; name: string }): boolean => {
    if (attachments.size >= MAX_ATTACHMENTS_PER_MESSAGE) return false;
    const resolved = resolve(target.path);
    if (!resolved) return false;
    if (!attachments.has(resolved.key)) {
      attachments.set(resolved.key, {
        type: "render",
        renderKind: "file_reference",
        text: target.name,
        file: { fileName: target.name, referenceId: resolved.referenceId },
      });
    }
    return true;
  };

  for (const block of message.content) {
    if (block.type !== "text" || block.truncated) {
      nextContent.push(block);
      continue;
    }

    // Pi sends each uploaded attachment as its own `[附件] <absPath>` text part.
    if (block.text.startsWith(PI_ATTACHMENT_PREFIX) && !block.text.includes("\n")) {
      const target = uploadedAttachmentPath(block.text.slice(PI_ATTACHMENT_PREFIX.length), cwd);
      if (target && addAttachment(target)) {
        changed = true;
        continue;
      }
    }

    // Codex, Claude, DSH, and AGY append attachment paths at the end of the user text block.
    const extracted = extractSuffixAttachments(block.text, cwd);
    if (extracted) {
      const staged = extracted.targets.map(target => ({ target, resolved: resolve(target.path) }));
      if (staged.every(item => item.resolved !== undefined)) {
        for (const item of staged) {
          if (attachments.size >= MAX_ATTACHMENTS_PER_MESSAGE) break;
          const resolved = item.resolved!;
          if (!attachments.has(resolved.key)) {
            attachments.set(resolved.key, {
              type: "render",
              renderKind: "file_reference",
              text: item.target.name,
              file: { fileName: item.target.name, referenceId: resolved.referenceId },
            });
          }
        }
        changed = true;
        if (extracted.body.trim().length > 0) {
          nextContent.push({ ...block, text: extracted.body });
        }
        continue;
      }
    }

    nextContent.push(block);
  }

  if (!changed || attachments.size === 0) return message;
  return { ...message, content: [...nextContent, ...attachments.values()] };
}
