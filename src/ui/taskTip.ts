import { Task } from "../state/types";

/** One piece of a task's hover text: `md` is fixed Markdown of the extension's own, `text` is shown as plain text. */
export type TipPart = { md: string } | { text: string };

/**
 * A task's hover text in the run tree. Third audit of 0.7.0 (Gemini), F-09: the title, the error and the file names
 * were put in as Markdown. They are written by the model or come from a failing command's output, so an image link
 * there was fetched when the user hovered, and a link there opened without the chat's link check. Everything that
 * is not the extension's own wording is plain text now.
 */
export function taskTipParts(task: Task): TipPart[] {
  const parts: TipPart[] = [{ text: `${task.title} (${task.id})` }, { md: "\n\n" }, { text: task.instructions }];
  parts.push({ md: "\n\n**Status:** " }, { text: `${task.status} · attempts: ${task.attempts}` });
  parts.push({ md: "\n\n**Files:** " }, { text: task.fileScope.join(", ") });
  if (task.changedFiles?.length) parts.push({ md: "\n\n**Changed:** " }, { text: task.changedFiles.join(", ") });
  if (task.error) parts.push({ md: "\n\n**Error:** " }, { text: task.error.slice(0, 2000) });
  return parts;
}
