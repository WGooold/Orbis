import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseTranscriptRow, readBotJsonl, record, transcriptText, type TranscriptMessage } from "./bot-transcript.js";
import { sameWorkspaceCwd } from "./workspace-path.js";

export function codexTranscriptItem(value: unknown): TranscriptMessage | undefined {
  const item = record(value);
  const text = transcriptText(item);
  if (!text) return;
  if (item.type === "userMessage" || item.type === "UserMessage") return { role: "user", text };
  if (item.type === "agentMessage" || item.type === "AgentMessage") return { role: "assistant", text };
}

type RowSource = "item" | "event" | "response";
type Turn = { id?: string; rows: { message: TranscriptMessage; source: RowSource }[]; completed: boolean; final?: string; finalItem?: string };

type SavedTurn = { id?: string; completed: boolean; messages: TranscriptMessage[]; reply?: string };
function parseRollout(tail: string): { turns: SavedTurn[]; partial: boolean } | undefined {
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  let partial = false;
  const lines = tail.trimEnd().split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const row = parseTranscriptRow(line);
    if (!row) {
      if (index !== lines.length - 1) return; // Cannot cross a malformed turn or rollback.
      partial = true;
      break;
    }
    const p = record(row.payload);
    const event = row.type === "event_msg" ? p.type : undefined;
    if (event === "thread_rolled_back") {
      if (typeof p.num_turns !== "number" || !Number.isSafeInteger(p.num_turns) || p.num_turns < 0) return;
      // Projected fragments are not native turns. Drop intervening unowned
      // rows, but never let one consume a rollback or resurrect a named turn.
      let remaining = p.num_turns;
      while (remaining > 0 && turns.length) {
        const removed = turns.pop()!;
        if (removed.id) remaining--;
        else partial = true; // An anonymous boundary cannot certify the extent.
      }
      // The rollback cut can also expose an unowned prefix of the first
      // withdrawn turn. Only a named predecessor establishes a retained edge.
      while (p.num_turns > 0 && turns.length && !turns.at(-1)!.id) {
        turns.pop();
        partial = true;
      }
      if (remaining) partial = true;
      turn = undefined;
      continue;
    }
    const id = typeof p.turn_id === "string" && p.turn_id ? p.turn_id : undefined;
    // Anonymous starts are boundaries too. After a close even an unlabelled
    // response_item belongs to a different segment, never to the closed turn.
    if ((event === "task_started" && !id) || (id && turn?.id !== id &&
        (row.type === "turn_context" || event === "task_started" || event === "item_completed" || event === "task_complete"))) {
      turn = { ...(id ? { id } : {}), rows: [], completed: false };
      turns.push(turn);
    }
    if (event === "turn_aborted" || (event === "task_complete" && !id && turn?.id)) {
      // An unlabelled close cannot prove successful completion of a named turn.
      turn = undefined;
      continue;
    }
    if (row.type === "response_item" && id && id !== turn?.id) continue;
    const item = record(p.item);
    let message: TranscriptMessage | undefined;
    if (event === "item_completed") message = codexTranscriptItem(item);
    else if (event === "user_message" || event === "agent_message") {
      if (typeof p.message === "string" && p.message.trim()) message = { role: event === "user_message" ? "user" : "assistant", text: p.message.trim() };
    } else if (row.type === "response_item" && p.type === "message" && p.role === "assistant") {
      const text = transcriptText(p);
      if (text) message = { role: "assistant", text };
    }
    if (!message && event !== "task_complete") continue;
    if (!turn) { turn = { rows: [], completed: false }; turns.push(turn); }
    if (message) {
      turn.rows.push({ message, source: event === "item_completed" ? "item" : row.type === "response_item" ? "response" : "event" });
      const phase = event === "item_completed" ? item.phase : row.type === "response_item" ? p.phase : undefined;
      if (message.role === "assistant" && (phase === "final_answer" || phase === "finalAnswer")) {
        if (event === "item_completed" || !turn.finalItem) turn.finalItem = message.text;
      }
    }
    if (event === "task_complete") {
      turn.completed = true;
      if (typeof p.last_agent_message === "string" && p.last_agent_message.trim()) turn.final = p.last_agent_message.trim();
      turn = undefined;
    }
  }
  const ids = turns.flatMap(t => t.id ? [t.id] : []);
  if (new Set(ids).size !== ids.length) return;
  return { partial, turns: turns.map(t => {
    const source = (role: TranscriptMessage["role"]): RowSource =>
      t.rows.some(row => row.message.role === role && row.source === "item") ? "item"
        : t.rows.some(row => row.message.role === role && row.source === "event") ? "event" : "response";
    const userSource = source("user"), assistantSource = source("assistant");
    // response_item/user is model context, not necessarily a submitted user message.
    const messages = t.rows.filter(row => row.source === (row.message.role === "user" ? userSource : assistantSource)).map(row => row.message);
    const reply = t.final ?? t.finalItem;
    // A higher-priority event may represent only progress. Keep the proven
    // final too, deduplicating by text within this turn (not across turns).
    if (reply && t.completed && (t.id || t.final) && !messages.some(msg => msg.role === "assistant" && msg.text === reply)) {
      messages.push({ role: "assistant", text: reply });
    }
    return { ...(t.id ? { id: t.id } : {}), completed: t.completed, messages, ...(reply ? { reply } : {}) };
  }) };
}

function rolloutMessages(turns: readonly SavedTurn[], turnId?: string, retained?: ReadonlySet<string>, confirmedCompleted = false): TranscriptMessage[] {
  const eligible = retained === undefined ? turns : turns.filter(t => t.id !== undefined && retained.has(t.id));
  if (!turnId) return eligible.flatMap(t => t.messages);
  const turn = eligible.find(t => t.id === turnId);
  return turn?.reply && (turn.completed || confirmedCompleted) ? [{ role: "assistant", text: turn.reply }] : [];
}

export function projectCodexRollout(tail: string, turnId?: string, retained?: ReadonlySet<string>): TranscriptMessage[] {
  return rolloutMessages(parseRollout(tail)?.turns ?? [], turnId, retained);
}

/** No activation. A filename is only a candidate; require one verified native identity. */
export async function readCodexRolloutTranscript(root: string, target: { sessionId: string; cwd: string; archived?: boolean; path?: string },
  turnId?: string, retained?: ReadonlySet<string>, confirmedCompleted = false) {
  const archiveRoot = join(dirname(root), "archived_sessions");
  const roots = target.archived === undefined ? [root, archiveRoot] : [target.archived ? archiveRoot : root];
  const matches = [];
  for (const parent of roots) {
    const names = target.path ? [target.path] : (await readdir(parent, { recursive: true }).catch(() => [] as string[]))
      .filter(name => {
        const base = name.split(/[\\/]/).at(-1)!;
        return base.startsWith("rollout-") && base.endsWith(`-${target.sessionId}.jsonl`);
      }).map(name => join(parent, name));
    for (const path of names) {
      const file = await readBotJsonl(path, parent).catch(() => undefined);
      if (!file) continue;
      const header = parseTranscriptRow(file.head.split("\n", 1)[0]!);
      const meta = record(header?.payload);
      if (header?.type !== "session_meta" || meta.id !== target.sessionId ||
          (meta.session_id !== undefined && meta.session_id !== target.sessionId) || !sameWorkspaceCwd(meta.cwd, target.cwd) ||
          isCodexSubagentSource(meta.source, meta.parent_thread_id)) continue;
      matches.push(file);
      if (matches.length > 1) return;
    }
  }
  const file = matches[0];
  if (!file) return;
  const parsed = parseRollout(file.tail);
  if (!parsed) return;
  const messages = rolloutMessages(parsed.turns, turnId, retained, confirmedCompleted);
  const partial = file.partial || parsed.partial;
  // The bounded header has not observed rollback events, so it cannot supply a first message.
  const firstMessage = !turnId && !partial ? messages.find(m => m.role === "user")?.text : undefined;
  return { messages, turns: parsed.turns, partial,
    ...(firstMessage === undefined ? {} : { firstMessage }) };
}

export function isCodexSubagentSource(source: unknown, parentThreadId?: unknown): boolean {
  if (typeof parentThreadId === "string" && parentThreadId.length > 0) return true;
  if (source === null || typeof source !== "object" || Array.isArray(source)) return false;
  const record = source as Record<string, unknown>;
  // Rollout JSON uses snake_case (`subagent`); app-server responses from newer Codex
  // versions may use the schema's camelCase spelling (`subAgent`). Both identify an
  // internal child thread, which thread/list excludes from the interactive catalog.
  return Object.prototype.hasOwnProperty.call(record, "subagent") ||
    Object.prototype.hasOwnProperty.call(record, "subAgent");
}
