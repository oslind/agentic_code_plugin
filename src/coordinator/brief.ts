/**
 * The brief of a task: what kind of task it is, how such a task is done, and the form of the report. One fixed
 * text per kind, written by the extension, the same for every project.
 *
 * Why (Oskar, 2026-12-08, after six attempts at the comparison task on a model of 8B at 8k): "some part of the
 * problem might come from how the coordinator constructs its prompts. So if we create a few templates, that would
 * make it both easier for the model but also more deterministic", and, of a first version whose kinds and steps
 * followed that one task: "these seem quite specific to the current situation? I was thinking something like:
 * Perform research on X for me and report back. Report in the format of (some kind of format that would be good
 * for an llm)."
 *
 * So a template is general and has two parts. The request: one sentence that says what kind of task this is, and
 * X, which is the task as the coordinator's plan wrote it. The report: labelled lines in a fixed order, the same
 * for every task of the kind. There are three kinds, and a task's kind is looked up, never chosen by a model: a
 * task that may change nothing is research, a task whose files are all documents is writing, any other is a
 * change. Nothing here names a language, a tool of one project or a kind of refactoring.
 *
 * The report is labelled lines and not JSON: a report is itself a string inside the JSON of a reply, and a small
 * model breaks JSON nested in JSON. What it starts with is what a reader with little room still gets: how the
 * task ended, then the answer or what changed. What was not found or not done has a line of its own, so that
 * saying so is part of the form and a guess is not needed to fill it.
 */
import { Task } from "../state/types";
import { writesDocumentsOnly } from "./runFacts";

/** The kinds of task there are templates for. */
export const TASK_KINDS = ["research", "change", "write"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** The kind a task is, by what it may do: read only, write documents only, or change code. */
export function kindOf(task: Pick<Task, "fileScope">, readOnly = false): TaskKind {
  if (readOnly) return "research";
  return writesDocumentsOnly(task.fileScope) ? "write" : "change";
}

/** How a task ended, as the first line of its report says it. */
export const RESULTS = ["done", "partly done", "not done"] as const;
export type ReportResult = (typeof RESULTS)[number];

/** The labelled lines a report has after its Result line, in their order. */
export const REPORT_LABELS: Record<TaskKind, readonly string[]> = {
  research: ["Answer", "Findings", "Not found"],
  change: ["Changed", "Checked", "Left out"],
  write: ["Wrote", "Left out"],
};

const FORM = "Report in exactly this form (your finish summary). The coordinator and later tasks read it as it is:";
const RESULT_LINE = "Result: <done, partly done or not done>";

/** What the extension knows and puts into a brief. */
export interface BriefFacts {
  /** The command that runs the project's tests, when the extension found one. */
  check?: string;
}

/**
 * The brief for a task of `kind`, as text for the sub-agent's first message, right after the task itself. The
 * same kind and the same facts give the same text. Nothing in it comes from a model.
 */
export function briefOf(kind: TaskKind, facts: BriefFacts = {}): string {
  switch (kind) {
    case "research":
      return [
        "This is a research task: find out what the task asks, and report back. You change nothing.",
        "How:",
        "1. Read what the question is about in the project's files. Run a command when running tells you more than reading.",
        '2. Report only what you read or ran. What you could not find out goes under "Not found", never a guess.',
        FORM,
        RESULT_LINE,
        "Answer: <the answer, in one or two sentences>",
        "Findings: one per line, each followed by its source on a line of its own, written as path:line: the line of code",
        'Not found: <what you looked for and could not find out, or "nothing">',
      ].join("\n");
    case "change":
      return [
        "This is a change task: make the change the task asks for in your files, and report back.",
        "How:",
        "1. Read the lines you are going to change with read_file first.",
        "2. Make the change with the smallest edit that does it. Never send a whole function or a whole file again to change a few of its lines.",
        `3. ${facts.check ? `Run \`${facts.check}\` with run_command` : "Run the project's tests with run_command, if it has any,"} after your last change.`,
        // The extension takes the drafts of such a report back (worker: GaveUpError).
        'When to stop: a failure your change caused is yours to fix. If it is still there after your second try at fixing it, do not try a third time: report "Result: not done", with the last line of the failing output under "Checked". The same if what the task asks cannot work in this code. The extension then takes your drafts back, so the project stays as it was. That is a complete result, and better than a draft that breaks the project.',
        // A change that an old test pins, or a failure that was there before, keeps its draft (orchestrator:
        // checks_pinned, checks_preexisting): "not done" is only for what the change itself broke.
        'A test that fails only because it still expects what your task asked to change, or a failure that was there before your change, is no reason to stop: keep your change, and name it under "Left out".',
        FORM,
        RESULT_LINE,
        "Changed: <file>: <what is different now, in one sentence>",
        "Checked: <the command you ran>: <the last line it printed>",
        'Left out: <what the task asked that you did not do, or "nothing">',
      ].join("\n");
    case "write":
      return [
        "This is a writing task: write what the task asks into your file, and report back.",
        "How:",
        "1. Use the headings your task and the user's message give, in their order, each with what they say it holds.",
        "2. State only what you were given or have read in the files. What you could not find out, say so in the document instead of guessing.",
        "3. A file that does not exist yet is written once with write_file. A file that has text in it is never written again as a whole: change or add only your part, with replace_lines or insert_lines.",
        FORM,
        RESULT_LINE,
        "Wrote: <file>: <the headings you wrote>",
        'Left out: <what the task asked that the document does not cover, or "nothing">',
      ].join("\n");
  }
}

/** The name of the brief among the parts of a sub-agent's first message. */
export const BRIEF_NOTE = "how this kind of task is done";

/** A line of a report without what a model puts around a label: list marks, heading marks, bold. */
function plain(line: string): string {
  return line.replace(/^[\s>#*-]+/, "").replace(/\*\*/g, "").trim();
}

export interface ReportRead {
  /** How the task ended, when the report's first line says so in one of the three fixed phrases. */
  result?: ReportResult;
  /** The labels of the form that no line of the report starts with, "Result" first. */
  missing: string[];
}

/**
 * A report read against the form of its kind: its Result, and the labels it leaves out. Read by rule from the
 * starts of its lines. The Result counts only on the first line that has text, and only as one of the three
 * phrases: the form's own line copied out ("done, partly done or not done"), or two of them side by side, says
 * nothing.
 */
export function reportOf(kind: TaskKind, summary: string): ReportRead {
  const lines = summary.split("\n").map(plain).filter(Boolean);
  const said = /^result\s*:\s*(not done|partly done|done)\b(?!\s*(?:[|,/]|or\b))/i.exec(lines[0] ?? "")?.[1]?.toLowerCase() as ReportResult | undefined;
  const has = (label: string) => lines.some((l) => l.toLowerCase().startsWith(`${label.toLowerCase()}:`));
  return { ...(said ? { result: said } : {}), missing: [...(said ? [] : ["Result"]), ...REPORT_LABELS[kind].filter((l) => !has(l))] };
}

/**
 * True when the report of a change task gives the task up: its first line is "Result: not done", as its brief
 * says for a change that still fails after the second try at fixing it, or that cannot work in this code.
 */
export function givesUp(summary: string): boolean {
  return reportOf("change", summary).result === "not done";
}

/** What the brief of each kind holds, in a sub-agent's own words for its chat (chat/eventFeed.ts). */
export const BRIEF_HOLDS: Record<TaskKind, string> = {
  research: "that I find out and change nothing, that what I could not find is said and not guessed, and the form of my report (result, answer, findings with their sources, not found)",
  change: "to read first, make the smallest edit and run the tests, when to give the task up, and the form of my report (result, changed, checked, left out)",
  write: "the headings to write under, to state only what I was given or have read, and the form of my report (result, wrote, left out)",
};
