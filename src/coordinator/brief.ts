/**
 * The brief of a task: how a task of its kind is done, how it is checked, when to give up, and the form of the
 * report. One fixed text per kind, written by the extension.
 *
 * Why (Oskar, 2026-12-08, after six attempts at the comparison task on a model of 8B at 8k): "some part of the
 * problem might come from how the coordinator constructs its prompts. So if we create a few templates, that would
 * make it both easier for the model but also more deterministic". A task used to be a title and one free text
 * that the planner wrote. Attempt 6's brief for its largest task was "Split parser.py's Parser._parse_table (lines
 * 1010-1179) into _parse_table_header (lines 1010-1069), _parse_table_body (lines 1070-1129), and
 * _parse_table_footer (lines 1130-1179). Keep same logic but improve readability." The split points were round
 * line numbers that cut through statements; nothing said what a new function takes or returns, which command
 * shows that it works, or when to stop. The sub-agent replaced all 170 lines in one call and spent 60 steps on its
 * own syntax errors. The planner is the same small model and has not read the code, so asking it for more detail
 * gets more invented detail. It picks the kind of task and writes the goal; everything else here is the same
 * text for the same kind, with what the extension measured put in (the test command, how many lines fit).
 */
import { Task } from "../state/types";
import { TaskKind } from "./plan";
import { writesDocumentsOnly } from "./runFacts";

/** How a sub-agent says that it could not do its task: the first words of its finish summary. */
export const NOT_DONE = "NOT DONE:";

/** True when a finish summary gives the task up, as the brief of a task that changes files allows. */
export function givesUp(summary: string): boolean {
  return summary.trimStart().startsWith(NOT_DONE);
}

/**
 * The kind a task is: the planner's choice where the task's files allow it, else what the files say. Files are
 * looked up, not read from the task's words: a task whose files are all documents writes a document (one section
 * of it only when the planner said so), any other task changes code (one extraction only when the planner said
 * so), and a task that may change nothing finds out.
 */
export function kindOf(task: Pick<Task, "kind" | "fileScope">, readOnly = false): TaskKind {
  if (readOnly) return "find-out";
  if (writesDocumentsOnly(task.fileScope)) return task.kind === "write-section" ? "write-section" : "write-document";
  return task.kind === "extract-function" ? "extract-function" : "change-code";
}

export interface BriefFacts {
  /** The command that runs the project's tests, when the extension found one. */
  check?: string;
  /** Lines of code one sub-agent can have in front of it at once in this context window (coordinator/targets.ts). */
  roomLines?: number;
}

/** The longest block one extraction moves: half of what fits in front of the sub-agent, between 10 and 40 lines. */
export function blockLines(roomLines: number | undefined): number {
  return Math.max(10, Math.min(40, Math.floor((roomLines ?? 50) / 2)));
}

const REPORT_CODE = `Your finish summary has three lines:
Changed: <file>: <what changed, in one sentence>
Checked: <the command you ran>: <the last line it printed>
Left out: <what you did not do, or "nothing">`;

/** How a task on code says that it gave up, and what then happens (orchestrator, GaveUpError). */
const GIVE_UP = `Call finish with a summary that begins with ${NOT_DONE} and then the last line of the failing output.`;
const TAKEN_BACK = "The extension then takes your drafts back, so the project stays as it was. That is a complete result, and better than a draft that breaks the project.";

/**
 * The brief for a task of `kind`, as text for the sub-agent's first message. The same kind and the same facts
 * give the same text. Nothing in it comes from a model.
 */
export function briefOf(kind: TaskKind, facts: BriefFacts = {}): string {
  const run = facts.check ? `Run \`${facts.check}\` with run_command` : "Run the project's tests with run_command, if it has any";
  switch (kind) {
    case "extract-function":
      return [
        "How this task is done. It is one extraction: one block of one function becomes one new function, and the old function calls it. What the code does stays the same.",
        `1. ${run} before you change anything. Its last line is how the tests end now.`,
        `2. Read the function with read_file. Choose one block of whole statements, one after the other, that does one thing: at most ${blockLines(facts.roomLines)} lines. Never cut a statement in two.`,
        "3. Add the new function with insert_lines, at the line after the last line of the function the block comes from. Its parameters are the names the block reads; it returns what the lines after the block use. If the old function is a method, the new one is a method of the same class.",
        "4. Put one call to it in place of the block, with replace_lines for exactly the lines of the block. Their line numbers have not moved: the new function is below them.",
        `5. ${run} again. It must end as it did in step 1.`,
        'If your task names more than one new function, make the first one now, and name the others under "Left out".',
        // An extraction changes no behaviour, so the tests as they ended before it are the whole measure.
        `When to stop: if the tests end worse than in step 1 after your second try at fixing your change, do not try a third time. ${GIVE_UP} The same if the block cannot be moved without changing what the code does: ${NOT_DONE} and the line that shows why. ${TAKEN_BACK}`,
        REPORT_CODE,
      ].join("\n");
    case "change-code":
      return [
        "How this task is done.",
        "1. Read the lines your task is about with read_file before you change them.",
        "2. Make the change with the smallest edit that does it. Never send a whole function or a whole file again to change a few of its lines.",
        `3. ${run}.`,
        // A change that an old test pins, or a failure that was there before, keeps its draft (orchestrator:
        // checks_pinned, checks_preexisting): giving up is only for what the change itself broke.
        `When to stop: a failure your change caused is yours to fix. If it is still there after your second try at fixing it, do not try a third time. ${GIVE_UP} The same if you find that what the task asks cannot work in this code: ${NOT_DONE} and the line that shows why. ${TAKEN_BACK}`,
        'A test that fails only because it still expects what your task asked to change, or a failure that was there before your change, is no reason to stop: keep your change, finish as usual, and name it under "Left out".',
        REPORT_CODE,
      ].join("\n");
    case "write-section":
      return [
        "How this task is done. Your part is one section of the document, and nothing else in it.",
        "1. Lines the document already has are other tasks' sections: they stay as they are, word for word.",
        "2. Add your section after the last line with insert_lines: its heading first, then its text. Use write_file only when the file does not exist yet.",
        "3. State what you were given or have read in the files. What you could not find out, say so in the section instead of guessing.",
        `Your finish summary has two lines:\nAdded: <the heading of your section>\nLeft out: <what the section does not cover, or "nothing">`,
      ].join("\n");
    case "write-document":
      return [
        "How this task is done.",
        "1. Write the document under the headings your task and the user's message give, in their order, each with what they say it holds.",
        "2. State what you were given or have read in the files. What you could not find out, say so in the document instead of guessing.",
        "3. Write it once with write_file; change single lines afterwards with replace_lines.",
        `Your finish summary has two lines:\nWrote: <file>: <its headings>\nLeft out: <what the document does not cover, or "nothing">`,
      ].join("\n");
    case "find-out":
      return [
        "What to hand back. Your report is read by the coordinator and built on by other tasks, so it has this form:",
        "Answer: <the answer to the question, in one or two sentences>",
        "Then one finding per line, each followed by its source on a line of its own, written as path:line: the line of code.",
        'Not found: <what you looked for and could not find out, or "nothing">',
      ].join("\n");
  }
}

/** The name of the brief among the parts of a sub-agent's first message. */
export const BRIEF_NOTE = "how this kind of task is done";

/** What the brief of each kind holds, in a sub-agent's own words for its chat (chat/eventFeed.ts). */
export const BRIEF_HOLDS: Record<TaskKind, string> = {
  "extract-function": "the steps of one extraction, the tests before and after it, when to give the task up, and the three lines of my report",
  "change-code": "the steps of a small change, the tests after it, when to give the task up, and the three lines of my report",
  "write-section": "that the document's other lines stay as they are, where my section goes, and the two lines of my report",
  "write-document": "the headings to write under, to state only what I was given or have read, and the two lines of my report",
  "find-out": "the form of my report: the answer, each finding with its source, and what I could not find",
};
