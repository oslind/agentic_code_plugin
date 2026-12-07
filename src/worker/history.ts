import { estimateTokens, truncateToTokens } from "../context/budget";
import { closeOpenFences, DATA_TAG } from "../context/untrusted";
import { ChatMessage } from "../providers/types";

const REMOVED = "[older tool output removed to save context]";
/** In place of the text of an earlier draft call of its own: the draft itself is in the files, where it can read it. */
const DRAFT_TEXT = "[not shown to save context: read the file to see what it holds now]";
const CUT = "\n[... the rest is not shown: it did not fit the model's context. Ask for a smaller part, for example fewer lines of a file]";

/**
 * Keeps a worker conversation inside its token budget. The system prompt, the
 * task and the most recent turns are kept whole. Older tool output is blanked
 * first, then the oldest turns are dropped.
 *
 * When that is not enough, the newest turns give way too, so that no request is ever larger than the budget:
 * comparison run 2026-12-07 (8k window), 35 of 319 sub-agent requests were larger than the model's whole
 * window (up to twice), because the first two and the last six messages were never touched, and the server
 * dropped part of each without saying so. In order: tool output among the newest turns except the last
 * message, the text of its own earlier draft calls, the end of the last message, and last the end of the
 * task message.
 */
export function compactHistory(messages: ChatMessage[], budgetTokens: number, keepHead = 2, keepRecent = 6): ChatMessage[] {
  const out = messages.map((m) => ({ ...m }));
  const total = () => out.reduce((n, m) => n + estimateTokens(m.content) + 4, 0);
  if (total() <= budgetTokens) return out;

  for (let i = keepHead; i < out.length - keepRecent && total() > budgetTokens; i++) {
    const m = out[i]!;
    if (m.role === "user" && m.content !== REMOVED) m.content = REMOVED;
  }
  while (total() > budgetTokens && out.length > keepHead + keepRecent) {
    // Drop an assistant/user pair so roles keep alternating.
    out.splice(keepHead, 2);
  }
  if (total() <= budgetTokens) return out;

  // The newest turns, oldest first. The last message is what the model answers next, so it goes last.
  const last = out.length - 1;
  for (let i = keepHead; i < last && total() > budgetTokens; i++) {
    const m = out[i]!;
    if (m.role === "user" && estimateTokens(m.content) > estimateTokens(REMOVED)) m.content = REMOVED;
  }
  for (let i = keepHead; i < last && total() > budgetTokens; i++) {
    const m = out[i]!;
    if (m.role === "assistant") m.content = withoutDraftText(m.content);
  }
  if (total() > budgetTokens && last >= keepHead) out[last]!.content = cutTo(out[last]!.content, estimateTokens(out[last]!.content) - (total() - budgetTokens));
  // Only a task message that was never fitted gets here (a conversation saved by an older version, a very small window).
  if (total() > budgetTokens && keepHead >= 2 && last >= 1) out[1]!.content = cutTo(out[1]!.content, estimateTokens(out[1]!.content) - (total() - budgetTokens));
  return out;
}

/** A step of its own with the text of a draft call taken out. The call stays valid JSON, and says which file it was. */
function withoutDraftText(content: string): string {
  try {
    const turn = JSON.parse(content) as { call?: Record<string, unknown> };
    const call = turn.call;
    if (!call || typeof call !== "object") return content;
    let changed = false;
    for (const key of ["content", "search", "replace", "text"]) {
      const v = call[key];
      if (typeof v === "string" && v.length > DRAFT_TEXT.length * 2) {
        call[key] = DRAFT_TEXT;
        changed = true;
      }
    }
    return changed ? JSON.stringify(turn) : content;
  } catch {
    return content;
  }
}

/** The start of a message that fits `tokens`, cut at a line and saying so. A fence the cut leaves open is closed. */
function cutTo(content: string, tokens: number): string {
  const room = Math.max(60, tokens - estimateTokens(CUT) - 40);
  const cut = truncateToTokens(content, room) ?? content.slice(0, Math.max(0, Math.floor(room * 3)));
  if (cut.length >= content.length) return content;
  const text = cut.replace(/\n\[\.\.\. truncated to fit the context window\]$/, "");
  return (text.includes(`<${DATA_TAG}`) ? closeOpenFences(text) : text) + CUT;
}
