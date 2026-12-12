/**
 * The two task skills: research and change. A sub-agent's task is handed to it as one of them: what kind of task
 * this is, the task itself (as the coordinator's plan wrote it), how to work, and the form of the report. A task
 * skill is a skill like the others (skills/builtin.ts): a name, a description, a text, shown under Settings >
 * Skills, and replaced by a skill of the user's own with the same name.
 *
 * Why (Oskar, 2026-12-08, after six attempts at the comparison task on a model of 8B at 8k): "some part of the
 * problem might come from how the coordinator constructs its prompts. So if we create a few templates, that would
 * make it both easier for the model but also more deterministic". Of a first version whose kinds and steps
 * followed that one task: "these seem quite specific to the current situation? I was thinking something like:
 * Perform research on X for me and report back. Report in the format of (some kind of format that would be good
 * for an llm)." Of a second with three kinds, shown without the task in them: "Just research and change, remove
 * write. And the prompts has no info about what shall be done", "Change shall be for both code and text", "Think
 * of the template as an agent skill".
 *
 * So there are two, and which one a task gets is looked up, never chosen by a model: a task that may change
 * nothing is research, any other is a change, of code or of text alike. The skill's text holds the task under
 * "Your task", so it reads as one request from its first line to the report form. Nothing in the built-in texts
 * names a language, a tool of one project or a kind of refactoring.
 *
 * The report is labelled lines and not JSON: a report is itself a string inside the JSON of a reply, and a small
 * model breaks JSON nested in JSON. What it starts with is what a reader with little room still gets: how the
 * task ended, then the answer or what changed. What was not found or not done has a line of its own, so that
 * saying so is part of the form and a guess is not needed to fill it.
 */
import { builtinSkills } from "../skills/builtin";
import { SkillCatalog } from "../skills/catalog";
import { Skill, TASK_SKILLS, TaskSkill } from "../skills/skill";
import { Task } from "../state/types";
import { writesDocumentsOnly } from "./runFacts";

/** The kinds of task there are: one task skill each. */
export const TASK_KINDS = TASK_SKILLS;
export type TaskKind = TaskSkill;

/** The kind a task is, by what it may do: read only, or change files (code or text). */
export function kindOf(readOnly: boolean | undefined): TaskKind {
  return readOnly ? "research" : "change";
}

/** How a task ended, as the first line of its report says it. */
export const RESULTS = ["done", "partly done", "not done"] as const;
export type ReportResult = (typeof RESULTS)[number];

/** The labelled lines a report has after its Result line, in their order. */
export const REPORT_LABELS: Record<TaskKind, readonly string[]> = {
  research: ["Answer", "Findings", "Not found"],
  change: ["Changed", "Checked", "Left out"],
};

/** What the extension knows and writes into a task skill. */
export interface BriefFacts {
  /** The command that runs the project's tests, when the extension found one. */
  check?: string;
}

/** True when a change has something to run: not every file of the task is text. Looked up from the task's files. */
export function hasCodeToRun(task: Pick<Task, "fileScope">): boolean {
  return !writesDocumentsOnly(task.fileScope);
}

/**
 * The task skill of a kind: the user's own skill of that name where the catalog has one, else the built-in one.
 * Never a project's file: a repository does not get to write how every task is given (the catalog renames such a
 * file, and a skill that came from the project is not taken here whatever its name).
 */
export function taskSkill(kind: TaskKind, catalog?: SkillCatalog): Skill {
  const own = catalog?.get(kind);
  return own && own.source !== "project" ? own : builtinSkills().find((s) => s.name === kind)!;
}

/**
 * A task as its task skill gives it to a sub-agent: the start of its first message. The title and what stands
 * for {{task}} are the plan's, a model's text, as a task has always been given; {{files}} and {{check}} are
 * looked up; every other word is the skill's. What the skill has between {{#code}} and {{/code}} (lines of their
 * own) is given only when the task has code to run. Each place is filled once, so a task whose own text holds
 * "{{…}}" changes nothing. A skill of the user's own that has no {{task}} gets the task in front of it: the task is never
 * left out. The same skill, task and facts give the same text.
 */
export function templateOf(kind: TaskKind, task: Pick<Task, "title" | "instructions" | "fileScope">, facts: BriefFacts = {}, catalog?: SkillCatalog): string {
  const body = taskSkill(kind, catalog).body;
  // A research task the planner gave files to (Task.readOnly) may not write them: they are where it starts reading.
  const startAt = kind === "research" && task.fileScope.length ? `\n\nWhere to start reading: ${task.fileScope.join(", ")}` : "";
  const given: Record<string, string> = {
    task: `${task.instructions}${startAt}`,
    files: task.fileScope.join(", ") || "none",
    check: facts.check ? `\`${facts.check}\`` : "the project's tests (if it has any)",
  };
  // What is only for a task with code to run is kept or left out first, on the skill's own text, so that nothing
  // in the task's text can open or close such a part.
  const runs = kind === "change" && hasCodeToRun(task);
  const forThis = body.replace(/^\{\{#code\}\}[ \t]*\n([\s\S]*?)^\{\{\/code\}\}[ \t]*\n?/gm, (_all, part: string) => (runs ? part : ""));
  const filled = forThis.replace(/\{\{\s*(task|files|check)\s*\}\}/g, (_all, name: string) => given[name]!);
  const asked = /\{\{\s*task\s*\}\}/.test(body) ? "" : `${given.task}\n\n`;
  return `Task: ${task.title}\n\n${asked}${filled}`;
}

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
 * True when the report of a change gives the task up: its first line is "Result: not done", as the change skill says
 * for a change that still fails after the second try at fixing it, or that cannot work in this code.
 */
export function givesUp(summary: string): boolean {
  return reportOf("change", summary).result === "not done";
}

/**
 * Put in front of the report of a task that was given up, wherever that report is kept: the review of another
 * task, the verification, the fix-up plan and the final reply all read it. Comparison on tomlkit, attempt 8: a
 * report said "Checked: python -m pytest -q (last line: 218 failed, 583 passed ...)" of drafts that were taken
 * back. Another task's review and two verifications quoted it as "tests passed (218 failed, 583 passed ...)";
 * a second such report's "IndentationError ... container.py line 568" was in the last verification and in the
 * final reply as something still to fix, after the run's own last test run on all drafts gave 801 passed.
 * The extension's own words, in front of the model's.
 */
export const GAVE_UP_LEAD =
  "This task was given up and its drafts were taken back. Nothing its report says it changed is in the project, and what it says it ran, it ran on those drafts: a result or an error in it says nothing about the project as it is now. Its report:";

