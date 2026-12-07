/**
 * The place in the code a task is about, measured: the functions and classes its text names in the files it may
 * change, with their lines and their size next to what one sub-agent can have in front of it.
 *
 * Comparison on tomlkit, 2026-12-07 (qwen3:8b at 8k): one task was to split a class of 1,357 lines. Its sub-agent
 * used all 30 steps and five reviews, a fix-up plan gave the same task again, and 206 of the run's 454 model calls
 * (41 minutes) went into it. Nothing told the planner that the class was sixteen times what a sub-agent could see.
 * Here that is counted from the files before the work starts: the planner is shown the sizes of what it planned
 * and plans again, and the sub-agent is shown the lines of its target before its first step.
 */
import { codeRate, HEAD_SHARE, PREPARE_SHARE, stepReplyReserve } from "../context/budget";
import { CODE_FILE, Declaration, declarationsOf, isTestPath } from "../context/facts";
import { safeFileName } from "../context/untrusted";
import { namesNotInFiles } from "../chat/survey";
import { isSecretPath } from "../tools/policy";
import { ProjectFiles } from "../tools/sandbox";

export interface Target {
  path: string;
  /** The function or class, by its full name ("Container.append"), when the task names one the file has. */
  name?: string;
  kind?: Declaration["kind"];
  /** First and last line, from 1. */
  from: number;
  to: number;
  /** Lines in the file. */
  total: number;
  /** Tokens these lines take when shown numbered, as read_file shows them. */
  tokens: number;
  /** A part of a function or class that the task gave by its lines: the lines of the whole of it. */
  within?: { from: number; to: number };
  /** The whole file: the task names nothing in it that it has. */
  whole?: boolean;
  /**
   * Whether a plan is held to this size. Not for a whole file the task adds to (a test file, or a file the task
   * gives a new name for): no plan can name a smaller place in it, and the sub-agent needs only the part it adds to.
   */
  sized: boolean;
}

const WINDOW_WHEN_UNKNOWN = 32768;
/** Tokens the header, the fence and the note around lines shown in advance take. */
const FRAMING = 150;
/** Most targets looked at per task, and most lines listed in one note. */
const MAX_TARGETS = 12;
const MAX_LISTED = 4;
/** Most files of one task that are read to measure it, and the most bytes of each. */
const MAX_TASK_FILES = 8;
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * Tokens of code a sub-agent can have in front of it while it changes it: what the extension can show before its
 * first step (worker/prepare.ts), which is a fifth of the window and at most half of what the rules, the task
 * message and the reply leave free. About 1,280 tokens at 8k (some 110 lines of code), 6,400 at 32k.
 */
export function targetRoom(contextWindow: number): number {
  const w = contextWindow > 0 ? contextWindow : WINDOW_WHEN_UNKNOWN;
  const free = w - stepReplyReserve(w) - Math.floor(w * HEAD_SHARE);
  return Math.max(200, Math.min(Math.floor(w * PREPARE_SHARE), Math.floor(free / 2)) - FRAMING);
}

/** Tokens it takes to show lines numbered as read_file shows them ("  12| text"). */
export function shownTokens(chars: number, lines: number): number {
  return Math.ceil((chars + 6 * lines) / codeRate());
}

/** About how many lines of code fit in `tokens`, at 38 characters a line (tomlkit: 30; this repository: 46). */
export function roomLines(tokens: number): number {
  return Math.max(10, Math.floor((tokens * codeRate()) / 44 / 10) * 10);
}

interface Mention {
  name: string;
  /** The name in front of it, as in "Container.append". */
  parent?: string;
}

const WORD = "[A-Za-z_$][\\w$]*";
/** Names a text gives as code: in backticks, with a dot, beside the word class, method or function, called, or shaped like code. */
const MENTION = new RegExp(
  [
    `\`(${WORD}(?:\\.${WORD})*)(?:\\([^\`]*\\))?\``,
    `\\b(${WORD}(?:\\.${WORD})+)\\b`,
    `\\b(?:class|def|function|method|func|fn)\\s+\`?(${WORD})`,
    `\\b(${WORD})\\s+(?:class|method|function)\\b`,
    `\\b(${WORD})(?=\\()`,
    `\\b(_?[a-z]+[A-Z][\\w$]*|_?[a-z]+(?:_[a-z\\d]+)+|_[A-Za-z]\\w+|[A-Z][a-z\\d]+(?:[A-Z][a-z\\d]+)+)\\b`,
  ].join("|"),
  "g",
);
const NOT_A_PARENT = new Set(["self", "this", "cls", "super"]);

function mentions(text: string): Mention[] {
  const out = new Map<string, Mention>();
  for (const m of text.matchAll(MENTION)) {
    const parts = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6])!.split(".");
    const name = parts.pop()!;
    if (name.length < 2) continue;
    const before = parts.pop();
    const parent = before && !NOT_A_PARENT.has(before) ? before : undefined;
    out.set(`${parent ?? ""}.${name}`, { name, parent });
  }
  return [...out.values()];
}

const lastOf = (d: Declaration) => d.name.slice(d.name.lastIndexOf(".") + 1);
const parentOf = (d: Declaration) => {
  const parts = d.name.split(".");
  return parts.length > 1 ? parts[parts.length - 2] : undefined;
};
const inside = (inner: { line: number; end: number }, outer: { line: number; end: number }) => inner.line >= outer.line && inner.end <= outer.end && (inner.line > outer.line || inner.end < outer.end);

/** The declarations of a file that a text names, the innermost only: a class named beside one of its methods is where the method is. */
function named(declarations: Declaration[], said: Mention[]): Declaration[] {
  const saidNames = new Set(said.map((m) => m.name));
  const found = new Set<Declaration>();
  for (const m of said) {
    const same = declarations.filter((d) => lastOf(d) === m.name);
    // "Container.append" is that one when the file has it.
    const exact = m.parent ? same.filter((d) => parentOf(d) === m.parent) : [];
    // "the append method of Container": a name several classes have is the one in a class the text names too.
    const byParent = !exact.length && same.length > 1 ? same.filter((d) => saidNames.has(parentOf(d) ?? "")) : [];
    for (const d of exact.length ? exact : byParent.length ? byParent : same) found.add(d);
  }
  const list = [...found];
  return list.filter((d) => !list.some((o) => o !== d && inside(o, d)));
}

/** Line ranges a text gives: "lines 299-380", "lines 299 to 380", "L299-L380". */
function rangesIn(text: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const m of text.matchAll(/\blines?\s+(\d{1,6})\s*(?:-|–|—|to|through)\s*(\d{1,6})\b|\bL(\d{1,6})\s*-\s*L?(\d{1,6})\b/gi)) {
    const from = Number(m[1] ?? m[3]);
    const to = Number(m[2] ?? m[4]);
    if (from >= 1 && to >= from) out.push({ from, to });
  }
  return out.sort((a, b) => a.from - b.from);
}

/** Decorators and comments right above a declaration go with it. */
function leadIn(lines: string[], line: number): number {
  let from = line;
  while (from > 1 && line - from < 12 && /^\s*(@|#|\/\/|\/\*|\*)/.test(lines[from - 2] ?? "")) from--;
  return from;
}

/**
 * The places a task is about, in the files it may change (`files`: those that exist, with their text). For each
 * code file: the functions and classes the task's text names that the file has; a function too large for `room`
 * is narrowed to the lines the text gives inside it. A file in which the text names nothing is one place, whole,
 * unless the task has one code file and gives lines in it. Counted from the files; the text only says where to look.
 * Each place counts alone, never their sum: a sub-agent works through several one after the other.
 */
export function targetsOf(taskText: string, files: ReadonlyMap<string, string>, room: number): Target[] {
  const said = mentions(taskText);
  const ranges = rangesIn(taskText);
  const code = [...files].filter(([p]) => CODE_FILE.test(p));
  // A code name the text gives that none of its files has: the task is to add it.
  const adds = namesNotInFiles(taskText, files).length > 0;
  const out: Target[] = [];
  for (const [path, text] of code) {
    const lines = text.split("\n");
    const make = (from: number, to: number, more: Partial<Target> = {}): Target => {
      const chars = lines.slice(from - 1, to).reduce((n, l) => n + l.length + 1, 0);
      return { path, from, to, total: lines.length, tokens: shownTokens(chars, to - from + 1), sized: true, ...more };
    };
    const found = named(declarationsOf(text), said);
    if (found.length) {
      for (const d of found) {
        const from = leadIn(lines, d.line);
        const all = make(from, d.end, { name: d.name, kind: d.kind });
        const parts = all.tokens > room ? ranges.filter((r) => r.from >= from && r.to <= d.end && r.to - r.from < d.end - from) : [];
        if (parts.length) for (const r of parts) out.push(make(r.from, r.to, { name: d.name, kind: d.kind, within: { from, to: d.end } }));
        else out.push(all);
      }
      continue;
    }
    const given = code.length === 1 ? ranges.filter((r) => r.to <= lines.length) : [];
    if (given.length) for (const r of given) out.push(make(r.from, r.to));
    else out.push(make(1, lines.length, { whole: true, sized: !adds && !isTestPath(path) }));
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.from - b.from).slice(0, MAX_TARGETS);
}

const count = (n: number) => n.toLocaleString("en-US");
const span = (t: { from: number; to: number }) => t.to - t.from + 1;

/** "`Container.append` in tomlkit/container.py is lines 299-492 (194 lines)". Names are the file's own, shown as code. */
export function targetLine(t: Target): string {
  const path = safeFileName(t.path);
  if (t.whole) return `${path} is ${count(t.total)} lines, and the task names no function or class that the file has`;
  if (!t.name) return `lines ${t.from}-${t.to} of ${path} are ${count(span(t))} lines`;
  if (t.within) return `lines ${t.from}-${t.to} of \`${t.name}\` in ${path} are ${count(span(t))} lines`;
  return `\`${t.name}\` in ${path} is lines ${t.from}-${t.to} (${count(span(t))} lines)`;
}

/** What is inside a place that is too large, largest first: the functions a task could name instead. */
function insideOf(t: Target, text: string, room: number): string {
  if (t.within || (!t.whole && !t.name)) return "";
  const lines = text.split("\n");
  const all = declarationsOf(text).filter((d) => d.kind === "function" && (t.whole || inside(d, { line: t.from, end: t.to })));
  if (!all.length) return t.kind === "function" ? " It has no smaller function inside it: a task on it names the lines of one part." : "";
  const sized = all
    .map((d) => ({ d, lines: d.end - d.line + 1, tokens: shownTokens(lines.slice(d.line - 1, d.end).reduce((n, l) => n + l.length + 1, 0), d.end - d.line + 1) }))
    .sort((a, b) => b.lines - a.lines || a.d.line - b.d.line);
  const shown = sized.slice(0, MAX_LISTED).map((x) => `\`${x.d.name}\` lines ${x.d.line}-${x.d.end} (${x.lines} lines${x.tokens > room ? ", too large as a whole" : ""})`);
  return ` Its ${sized.length > MAX_LISTED ? `${MAX_LISTED} largest functions of ${sized.length}` : "functions"}: ${shown.join("; ")}.`;
}

export interface TooLarge {
  taskId: string;
  /** What was measured, as one sentence without the task's id. */
  fact: string;
  /** What the place holds that would fit, for the planner. */
  inside: string;
  /** The places that are too large, largest first. */
  targets: Target[];
}

/**
 * The measured size of what a task is to change, when one place of it is more than a sub-agent can have in front
 * of it. Each place counts alone: a sub-agent works through several one after the other. `forPlan` leaves out
 * what a new plan could not make smaller: a file the task only adds to.
 */
export function tooLarge(task: { id: string; title: string; instructions: string }, files: ReadonlyMap<string, string>, room: number, forPlan = false): TooLarge | undefined {
  const targets = targetsOf(`${task.title}\n${task.instructions}`, files, room);
  const over = targets.filter((t) => t.tokens > room && (!forPlan || t.sized)).sort((a, b) => b.tokens - a.tokens);
  if (!over.length) return undefined;
  const fact = `${over.slice(0, 2).map(targetLine).join("; ")}${over.length > 2 ? `; and ${over.length - 2} more place(s) that large` : ""}`;
  return { taskId: task.id, fact, inside: insideOf(over[0]!, files.get(over[0]!.path) ?? "", room), targets: over };
}

export interface SizedTask {
  id: string;
  title: string;
  instructions: string;
  fileScope: string[];
  /** False for a task that only reads. */
  changes?: boolean;
}

/** The text of the files a task may change that exist: no globs, no secret files, at most eight, each up to 1 MB. `seen` keeps what was read. */
export async function scopeTexts(task: Pick<SizedTask, "fileScope">, project: Pick<ProjectFiles, "readFile">, seen = new Map<string, string | null>()): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const raw of task.fileScope.filter((f) => !/[*?[\]{}]/.test(f)).slice(0, MAX_TASK_FILES)) {
    const path = raw.replace(/^\.\//, "");
    if (isSecretPath(path)) continue;
    if (!seen.has(path)) seen.set(path, await project.readFile(path, MAX_FILE_BYTES).catch(() => null));
    const text = seen.get(path);
    if (typeof text === "string") out.set(path, text);
  }
  return out;
}

/** The tasks of a plan that give a sub-agent more than it can have in front of it, measured from the project's files. Tasks that only read are left out. */
export async function oversizedTasks(tasks: SizedTask[], project: Pick<ProjectFiles, "readFile">, contextWindow: number, seen = new Map<string, string | null>()): Promise<TooLarge[]> {
  const room = targetRoom(contextWindow);
  const out: TooLarge[] = [];
  for (const t of tasks) {
    if (t.changes === false) continue;
    const found = tooLarge(t, await scopeTexts(t, project, seen), room, true);
    if (found) out.push(found);
  }
  return out;
}

/** What the planner is told about tasks that are too large, as the problem of its plan. Counted facts and one way out. */
export function sizeFeedback(found: TooLarge[], contextWindow: number, others = 0, fits: string[] = []): string {
  const room = targetRoom(contextWindow);
  const w = contextWindow > 0 ? contextWindow : WINDOW_WHEN_UNKNOWN;
  return [
    `Checked by rule against the project's files: a sub-agent works in a context window of ${count(w)} tokens and can have about ${roomLines(room)} lines of code in front of it while it changes them. ${found.length === 1 ? "This task gives" : "These tasks give"} it more:`,
    ...found.slice(0, MAX_LISTED).map((f) => `- ${f.taskId}: ${f.fact}.${f.inside}`),
    found.length > MAX_LISTED ? `- (${found.length - MAX_LISTED} more task(s) are too large as well.)` : "",
    `Plan ${found.length === 1 ? "this task" : "these tasks"} again, and only ${found.length === 1 ? "this one" : "these"}. Give each one place that fits: one function or method, written as above (its name in backticks with its class in front, its file, its lines). For a function that is too large as a whole, the task names one part of it by its lines. Several places are several tasks, and tasks on the same file depend on each other. Where the request asks for more than fits, plan the part of it that fits.`,
    // Comparison attempt 4: sent back for Container.append (194 lines) and Parser._parse_value (120), the planner
    // gave the same two tasks again; it had not seen inside either function, so it had no part to name. What it
    // can plan instead is counted for it: places the survey's readers pointed at that fit.
    fits.length ? `Places the survey's readers pointed at that do fit one sub-agent, any of which a task can be planned on instead:\n${fits.map((f) => `- ${f}`).join("\n")}` : "",
    // Comparison run of 2026-12-07, the final rerun: "Keep the other tasks as they are" was answered with a plan that
    // had lost the four tasks for the report. The other tasks are kept by rule (putBackKeptTasks), and the reply is
    // shorter without them.
    others > 0 ? `The plan's other ${others === 1 ? "task stays as it is and is" : `${others} tasks stay as they are and are`} put back by the extension: do not write ${others === 1 ? "it" : "them"} again. A new task may wait for ${others === 1 ? "it" : "one of them"} by its id.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** What a sub-agent is told when its task is still larger than it can have in front of it. A counted fact and how to work with it. */
export function sizeNote(found: TooLarge, contextWindow: number, shown: boolean): string {
  const room = targetRoom(contextWindow);
  return `Checked by rule: ${found.fact}. That is more than you can have in front of you at once in this context window (about ${roomLines(room)} lines). Do not try to rewrite all of it.${shown ? " Its first lines are shown below your task." : ""} Read the part you need with read_file (startLine, endLine), make one small and complete change that the task asks for, and check it. Then finish, and say in your summary which lines you changed and what of the task is still to do.`;
}
