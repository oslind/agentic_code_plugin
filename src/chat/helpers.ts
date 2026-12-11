import { Run } from "../state/types";
import { ChatEntry } from "./types";
import { safeFileName } from "../context/untrusted";

/** Thinking can be long; keep enough to follow along. */
export function clip(text: string | undefined, max = 4000): string | undefined {
  text = text?.trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}\n[… cut]` : text;
}

export function title(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat || "New task";
}

export function describePlan(run: Run): string {
  const later = (run.later?.tasks ?? []).map((t, i) => `${run.tasks.length + i + 1}. ${t.title} (files: ${t.fileScope.join(", ")}; planned again once the work it waits for is done)`);
  return [...run.tasks.map((t, i) => `${i + 1}. ${t.title} (files: ${t.fileScope.join(", ")})`), ...later].join("\n");
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function clipLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** An entry that waits for the user to decide. */
export function isCard(e: ChatEntry): boolean {
  return e.kind === "checks" || e.kind === "approval" || e.kind === "question";
}

export function isUnstarted(run: Run): boolean {
  return run.tasks.length > 0 && run.tasks.every((t) => t.status === "pending" && t.attempts === 0);
}

/** A model-written reason as a sentence of its own: capital first letter, full stop at the end. */
/**
 * A sub-agent's reason for a command, as an approval card shows it: one line, in a quote block of its own and
 * labelled as the sub-agent's words, with control and invisible characters escaped. Second audit of 0.7.0, F8: joined
 * into the card's paragraph, a reason with line breaks could add lines that read as the extension's own
 * ("The coordinator already reviewed this command.").
 */
export function agentReason(reason: string | undefined): string {
  const flat = safeFileName((reason ?? "").replace(/\s+/g, " ").trim());
  return flat ? `\n\n> The sub-agent's own reason (its words, not checked): ${flat}\n\n` : " ";
}

export function asSentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const s = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}
