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
  // Declarations of one name in one file (Python's @overload stubs, TypeScript's overload signatures, a name defined
  // again) are one place: the largest, where the body is. Comparison attempt 16: `item()` has thirteen @overload stubs
  // before its 163 lines, so the place was measured as the stubs, never sent back for size, and its sub-agent was
  // shown lines 56-57.
  const largest = (d: Declaration) => !list.some((o) => o !== d && o.name === d.name && (o.end - o.line > d.end - d.line || (o.end - o.line === d.end - d.line && o.line > d.line)));
  return list.filter((d) => largest(d) && !list.some((o) => o !== d && inside(o, d)));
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

/** Most parts listed for a function that is too large, and how many blocks deep they are looked for. */
const MAX_PARTS = 8;
const PART_DEPTH = 3;

export interface Part {
  from: number;
  to: number;
  /** The first line of the block this part is inside, when it is a part of one block that is too large on its own. */
  block?: number;
  /** More than `room` even so: a block with nothing further in it to split by. */
  tooLarge?: boolean;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/**
 * The parts of a function too large for one sub-agent, by the blocks of code directly inside it: runs of its
 * statements, in order, that fit `room` together; inside a statement too large on its own (a long branch or loop),
 * the same one block further in. Counted from the indentation, never from what the code says: a statement starts on
 * a line indented as far as the body's first line, and a line that starts with a closing bracket goes on with the
 * statement before it. `from` and `to` are the function's lines, its header included, counted from 1.
 *
 * Comparison on tomlkit, attempt 16: the plan after the report had `Parser._parse_value` (120 lines),
 * `Container._replace_at` (110) and `item()` (163), against about 60 lines one sub-agent can hold. Sent back with
 * "a task on it names the lines of one part", the planner gave all three back whole: it had never seen inside them,
 * so it had no part to name. All three failed.
 */
export function partsOf(lines: readonly string[], from: number, to: number, room: number, depth = 0): Part[] {
  const head = indentOf(lines[from - 1] ?? "");
  let body = -1;
  for (let i = from + 1; i <= to; i++) {
    const l = lines[i - 1] ?? "";
    if (l.trim() && indentOf(l) > head && (body < 0 || indentOf(l) < body)) body = indentOf(l);
  }
  if (body < 0) return [];
  const starts = [from];
  for (let i = from + 1; i <= to; i++) {
    const l = lines[i - 1] ?? "";
    if (l.trim() && indentOf(l) === body && !/^\s*[)\]}]/.test(l)) starts.push(i);
  }
  const tokensOf = (a: number, b: number) => shownTokens(lines.slice(a - 1, b).reduce((n, l) => n + l.length + 1, 0), b - a + 1);
  const out: Part[] = [];
  let open: Part | undefined;
  for (let k = 0; k < starts.length; k++) {
    const a = starts[k]!;
    const b = k + 1 < starts.length ? starts[k + 1]! - 1 : to;
    if (open && tokensOf(open.from, b) <= room) {
      open.to = b;
      continue;
    }
    if (open) out.push(open);
    open = undefined;
    if (tokensOf(a, b) <= room) {
      open = { from: a, to: b };
      continue;
    }
    // One statement too large on its own: its own blocks, one level further in.
    const inner = depth + 1 < PART_DEPTH && b > a ? partsOf(lines, a, b, room, depth + 1) : [];
    if (inner.length > 1) out.push(...inner.map((p) => ({ ...p, block: p.block ?? a })));
    else out.push({ from: a, to: b, tooLarge: true });
  }
  if (open) out.push(open);
  return out;
}

/** What is inside a place that is too large, largest first: the functions a task could name instead. */
function insideOf(t: Target, text: string, room: number): string {
  if (t.within || (!t.whole && !t.name)) return "";
  const lines = text.split("\n");
  const all = declarationsOf(text).filter((d) => d.kind === "function" && (t.whole || inside(d, { line: t.from, end: t.to })));
  // A function is split by its own blocks (a small helper defined inside it is one of them); a class or a file by
  // its functions.
  if (t.kind === "function") {
    const parts = partsOf(lines, t.from, t.to, room);
    if (parts.length > 1) {
      const shown = parts.slice(0, MAX_PARTS).map((p) => `lines ${p.from}-${p.to} (${count(span(p))} line${span(p) === 1 ? "" : "s"}${p.tooLarge ? ", too large as a whole" : ""}${p.block !== undefined && p.block !== p.from ? `, inside the block at line ${p.block}` : ""})`);
      return ` Its parts, by the blocks of code directly inside it: ${shown.join("; ")}${parts.length > MAX_PARTS ? `; and ${parts.length - MAX_PARTS} more` : ""}. A task on it names one of these parts by its lines.`;
    }
    if (!all.length) return " It has no smaller function inside it: a task on it names the lines of one part.";
  }
  if (!all.length) return "";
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

/** A reply task left out by partsOnly, and the place it was on: the project's own names, counted by the extension. */
export interface OffPlace {
  taskId: string;
  where: string;
}

/**
 * A reply to a size send-back without its tasks on other places than the ones sent back, for a plan that carries out
 * what finished work chose (chat/runLoop.ts planLater). A part of a place too large for one sub-agent is that place's
 * own lines, never another place.
 *
 * Comparison on tomlkit, attempt 15: the report chose `_parse_value`, `item()` and `_render_table`, and the plan made
 * from it had those three. Two were sent back for their size, with places the survey had pointed at offered instead.
 * The reply had ten tasks: the seven small places the first plan had chosen before the report existed, `_parse_table`,
 * `item()` again and a helper for `_render_table`. `_parse_table` took `_parse_value`'s place by its file
 * (putBackKeptTasks), so no task was left on `_parse_value`, and four of the tasks that ran changed code the report
 * never named.
 *
 * Measured from the files, never judged. A reply task that gives no code file stays. One that names a function,
 * class or lines in the files that were read stays when one of those places overlaps a place of a sent-back task,
 * and is left out when none does. One that names nothing there stays when it names a sent-back place by its name (a
 * part moved to a new file), or when each of its code files is a file of a sent-back task (it may add something
 * there); otherwise it is on another file, and is left out. `plan` is the plan that was sent back, `sentBackIds` its
 * tasks that were, `files` what was read to measure it. A reply that is not a list of well-formed tasks is returned
 * as it is.
 */
export function partsOnly(reply: unknown, plan: readonly SizedTask[], sentBackIds: ReadonlySet<string>, files: ReadonlyMap<string, string | null>, room: number): { reply: unknown; leftOut: OffPlace[] } {
  const value = reply as { tasks?: unknown };
  const sentBack = plan.filter((t) => sentBackIds.has(t.id));
  // The reply's copy of a task that was not sent back is not the reply's to place: putBackKeptTasks keeps the plan's own.
  const kept = new Set(plan.filter((t) => !sentBackIds.has(t.id)).map((t) => t.id));
  if (!value || typeof value !== "object" || !Array.isArray(value.tasks) || !sentBack.length) return { reply, leftOut: [] };
  type Raw = { id?: unknown; title?: unknown; instructions?: unknown; fileScope?: unknown };
  const raw = value.tasks as Raw[];
  if (!raw.every((t) => t && typeof t === "object" && typeof t.id === "string" && typeof t.instructions === "string" && Array.isArray(t.fileScope))) return { reply, leftOut: [] };
  const codeOf = (scope: unknown) =>
    (Array.isArray(scope) ? scope : [])
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.trim().replace(/^\.\//, ""))
      .filter((p) => CODE_FILE.test(p) && !/[*?[\]{}]/.test(p));
  const textsOf = (paths: string[]) => new Map(paths.flatMap((p) => (typeof files.get(p) === "string" ? [[p, files.get(p) as string] as const] : [])));
  const sentFiles = new Set(sentBack.flatMap((t) => codeOf(t.fileScope)));
  const places = sentBack.flatMap((t) => targetsOf(`${t.title}\n${t.instructions}`, textsOf(codeOf(t.fileScope)), room));
  const placeNames: Declaration[] = places.flatMap((p) => (p.name ? [{ name: p.name, kind: p.kind ?? "function", line: p.from, end: p.to, indent: 0 }] : []));
  const onPlace = (x: Target) => places.some((p) => p.path === x.path && p.from <= x.to && x.from <= p.to);
  const leftOut: OffPlace[] = [];
  const tasks = raw.filter((t) => {
    const code = codeOf(t.fileScope);
    if (kept.has(t.id as string) || !code.length) return true;
    const text = `${String(t.title ?? "")}\n${String(t.instructions)}`;
    // The places it names in the files that were read (a whole file is one in which it names nothing).
    const said = targetsOf(text, textsOf(code), room).filter((x) => !x.whole);
    if (said.some(onPlace)) return true;
    if (!said.length && (named(placeNames, mentions(text)).length || code.every((p) => sentFiles.has(p)))) return true;
    const other = said[0];
    const where = !other ? safeFileName(code.find((p) => !sentFiles.has(p))!) : other.name ? `\`${other.name}\` in ${safeFileName(other.path)}` : `lines ${other.from}-${other.to} of ${safeFileName(other.path)}`;
    leftOut.push({ taskId: t.id as string, where });
    return false;
  });
  return leftOut.length ? { reply: { ...value, tasks }, leftOut } : { reply, leftOut };
}

/**
 * What the planner is told about tasks that are too large, as the problem of its plan. Counted facts and one way out.
 * `fromFindings`: the plan carries out what finished work chose (chat/runLoop.ts planLater), so no other place is
 * offered, and the reply's tasks on other places are left out (partsOnly).
 */
export function sizeFeedback(found: TooLarge[], contextWindow: number, others = 0, fits: string[] = [], fromFindings = false): string {
  const room = targetRoom(contextWindow);
  const w = contextWindow > 0 ? contextWindow : WINDOW_WHEN_UNKNOWN;
  return [
    `Checked by rule against the project's files: a sub-agent works in a context window of ${count(w)} tokens and can have about ${roomLines(room)} lines of code in front of it while it changes them. ${found.length === 1 ? "This task gives" : "These tasks give"} it more:`,
    ...found.slice(0, MAX_LISTED).map((f) => `- ${f.taskId}: ${f.fact}.${f.inside}`),
    found.length > MAX_LISTED ? `- (${found.length - MAX_LISTED} more task(s) are too large as well.)` : "",
    `Plan ${found.length === 1 ? "this task" : "these tasks"} again, and only ${found.length === 1 ? "this one" : "these"}. Give each one place that fits: one function or method, written as above (its name in backticks with its class in front, its file, its lines). For a function that is too large as a whole, the task names one part of it by its lines. Several places are several tasks, and tasks on the same file depend on each other: plan the parts of one function from its last lines up, so that a change does not move the lines of a part still to do. Where the request asks for more than fits, plan the part of it that fits.`,
    // Comparison attempt 4: sent back for Container.append (194 lines) and Parser._parse_value (120), the planner
    // gave the same two tasks again; it had not seen inside either function, so it had no part to name. What it
    // can plan instead is counted for it: places the survey's readers pointed at that fit.
    fits.length && !fromFindings ? `Places the survey's readers pointed at that do fit one sub-agent, any of which a task can be planned on instead:\n${fits.map((f) => `- ${f}`).join("\n")}` : "",
    // Comparison attempt 15: in the plan made after the report, that list (and the tasks held from before the report)
    // took the place of two of the report's three items. What the finished work chose is the plan: its places are split.
    fromFindings
      ? `This plan carries out what the finished work chose, so each task is a part of ${found.length === 1 ? "this place" : "one of these places"}: its name and the lines of one part of it. The extension leaves out a task on any other place, and a place that gets no part stays one task, as large as it is.`
      : "",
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
