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
import { lineMatches } from "../changes/merge";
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
  /**
   * The lines the task's text gives, when they are not `from`-`to`: they were this part of the function in the file
   * as it was before this run's earlier drafts changed it (targetsOf, `runStart`).
   */
  planned?: { from: number; to: number };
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

/**
 * Line ranges a text gives: "lines 299-380", "lines 299 to 380", "L299-L380". With `bare`, also a range in brackets
 * without the word, "(1010-1083)": only for the lines inside a function the text names, where nothing else is read
 * as one.
 * Comparison on tomlkit, attempt 17: the plan after the report gave the parts of `Parser._parse_table` as "the first
 * 74 lines (1010-1083)", which was not read as a part, so each task stayed the whole function, too large.
 */
function rangesIn(text: string, bare = false): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  // "lines 526-576, 577-591 and 593-597": every range of the list, not the first only (comparison on tomlkit,
  // attempt 22: a task on three parts of `Parser._parse_value` was measured, and told about, as its first part).
  const more = "((?:\\s*(?:,|;|and|&)\\s*\\d{1,6}\\s*(?:-|–|—)\\s*\\d{1,6}\\b)*)";
  const worded = new RegExp(`\\blines?\\s+(\\d{1,6})\\s*(?:-|–|—|to|through)\\s*(\\d{1,6})\\b${more}|\\bL(\\d{1,6})\\s*-\\s*L?(\\d{1,6})\\b`, "gi");
  const loose = new RegExp(`${worded.source}|\\((\\d{1,6})\\s*(?:-|–|—)\\s*(\\d{1,6})\\)`, "gi");
  const add = (from: number, to: number) => {
    if (from >= 1 && to >= from && !out.some((r) => r.from === from && r.to === to)) out.push({ from, to });
  };
  for (const m of text.matchAll(bare ? loose : worded)) {
    add(Number(m[1] ?? m[4] ?? m[6]), Number(m[2] ?? m[5] ?? m[7]));
    for (const n of (m[3] ?? "").matchAll(/(\d{1,6})\s*(?:-|–|—)\s*(\d{1,6})/g)) add(Number(n[1]), Number(n[2]));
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
export function targetsOf(taskText: string, files: ReadonlyMap<string, string>, room: number, runStart?: ReadonlyMap<string, string>): Target[] {
  const said = mentions(taskText);
  const ranges = rangesIn(taskText);
  const looseRanges = rangesIn(taskText, true);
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
        const parts = all.tokens > room ? looseRanges.flatMap((r) => partNow(r, d, from, lines, path, room, runStart?.get(path))) : [];
        if (parts.length) for (const r of parts) out.push(make(r.from, r.to, { name: d.name, kind: d.kind, within: { from, to: d.end }, ...(r.planned ? { planned: r.planned } : {}) }));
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

/**
 * Where lines `r` that a task gives inside the function `d` (from line `from`) are now. Lines that are not one of its
 * parts as they are listed now, but were one of them in `before` (the file before this run's drafts changed it),
 * are followed to the lines they are now: the part listed now that holds most of them. Lines that are neither, and
 * lie inside the function, stay as the task gives them; lines outside it are no part.
 *
 * Comparison on tomlkit, attempt 22: tasks on later parts of `Parser._parse_value` and `Container.append`, and a
 * fix-up task on `Parser._parse_table`, gave each part's lines from the listing made before any change; earlier
 * drafts had moved them by 2 to 4 lines, extract_function refused the lines as not whole statements, and one
 * sub-agent sent the same refused lines 25 times.
 */
function partNow(r: { from: number; to: number }, d: Declaration, from: number, lines: readonly string[], path: string, room: number, before: string | undefined): { from: number; to: number; planned?: { from: number; to: number } }[] {
  const inside = r.from >= from && r.to <= d.end && r.to - r.from < d.end - from;
  const braces = bracesGroupIn(path);
  const listed = partsOf(lines, from, d.end, room, 0, braces);
  if (listed.some((p) => p.from === r.from && p.to === r.to) || before === undefined) return inside ? [r] : [];
  const old = before.split("\n");
  const was = declarationsOf(before)
    .filter((o) => o.name === d.name)
    .sort((a, b) => b.end - b.line - (a.end - a.line))[0];
  if (!was || !partsOf(old, leadIn(old, was.line), was.end, room, 0, braces).some((p) => p.from === r.from && p.to === r.to)) return inside ? [r] : [];
  // Each line of the part as it was, to where that line is now (the lines both texts share, in order).
  const now = new Map(lineMatches(old, lines).map(([a, b]) => [a + 1, b + 1]));
  const moved = [...Array(r.to - r.from + 1).keys()].map((k) => now.get(r.from + k)).filter((n): n is number => n !== undefined && n >= from && n <= d.end);
  const held = (p: { from: number; to: number }) => moved.filter((n) => n >= p.from && n <= p.to).length;
  const best = [...listed].sort((a, b) => held(b) - held(a) || a.from - b.from)[0];
  // Most of the lines are in that part, and they are most of it: the same part, with the lines it has now.
  if (best && held(best) * 2 > moved.length && held(best) * 2 > span(best)) return best.from === r.from && best.to === r.to ? [r] : [{ from: best.from, to: best.to, planned: { from: r.from, to: r.to } }];
  return inside ? [r] : [];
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
const MAX_PARTS = 10;
const PART_DEPTH = 5;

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
 * The lines from `from` to `to` that begin outside a bracket ( or [ opened on an earlier line and outside a string
 * that runs over several lines (three quotes, or a backquote), reading from `from`. Counted from the characters,
 * never from what the code says. Comparison on tomlkit, attempt 17: `Parser._parse_table`'s signature runs over
 * three lines, and its second line, indented like the body, was counted as the body's first statement.
 */
function freeLines(lines: readonly string[], from: number, to: number, bracesGroup = false): Set<number> {
  return lineStates(lines, from, to, bracesGroup).free;
}

/**
 * freeLines, and also the lines that begin inside a string that runs over several lines: their text is the string's,
 * so moving the code they are in must leave their spaces as they are (changes/extract.ts).
 */
export function lineStates(lines: readonly string[], from: number, to: number, bracesGroup = false): { free: Set<number>; inString: Set<number> } {
  const free = new Set<number>();
  const inString = new Set<number>();
  let open = 0;
  let long: string | undefined;
  for (let i = from; i <= to; i++) {
    const l = lines[i - 1] ?? "";
    if (open === 0 && !long) free.add(i);
    if (long) inString.add(i);
    // A whole-line comment: nothing in it counts.
    if (!long && /^\s*(#|\/\/)/.test(l)) continue;
    for (let k = 0; k < l.length; k++) {
      if (long) {
        if (l[k] === "\\") k++;
        else if (l.startsWith(long, k)) {
          k += long.length - 1;
          long = undefined;
        }
        continue;
      }
      const c = l[k]!;
      // A comment after code: a # with a space before it.
      if (c === "#" && (k === 0 || /\s/.test(l[k - 1]!))) break;
      if (l.startsWith('"""', k) || l.startsWith("'''", k)) {
        long = l.slice(k, k + 3);
        k += 2;
      } else if (c === "`") long = "`";
      else if (c === '"' || c === "'") {
        let j = k + 1;
        while (j < l.length && l[j] !== c) j += l[j] === "\\" ? 2 : 1;
        k = j;
      } else if (c === "(" || c === "[" || (bracesGroup && c === "{")) open++;
      else if (c === ")" || c === "]" || (bracesGroup && c === "}")) open = Math.max(0, open - 1);
    }
  }
  return { free, inString };
}

/**
 * Whether a `{` in the file opens a group of values that can run over lines, like a bracket, and not a block of code:
 * in Python a dict or set literal (comparison on tomlkit, attempt 20: `Parser._parse_value`'s branch at line 500 has
 * a set over lines 500-507, and its lines inside were taken for the branch's statements).
 */
export function bracesGroupIn(path: string): boolean {
  return /\.pyi?$/i.test(path);
}

/**
 * A line that goes on with the compound statement before it at the same indent: another branch of an `if`, or the
 * handler or last part of a `try` ("elif", "else", "except", "finally", "catch", also after a closing bracket).
 */
export const CLAUSE = /^\s*(?:[)\]}]\s*)?(?:elif\b|else\b|except\b|finally\b|catch\s*[({])/;

/**
 * Where the statements directly inside a function or block begin: lines indented as far as its body's first
 * statement, that do not go on with the line before (open brackets, a long string, a line that starts with a
 * closing bracket, another branch or handler of the statement before, the line after a decorator). Its first line,
 * a signature on more lines and, with `top`, a docstring are not among them.
 */
function statementStarts(lines: readonly string[], from: number, to: number, top: boolean, bracesGroup = false): number[] {
  const head = indentOf(lines[from - 1] ?? "");
  const free = freeLines(lines, from, to, bracesGroup);
  let body = -1;
  for (let i = from + 1; i <= to; i++) {
    const l = lines[i - 1] ?? "";
    if (free.has(i) && l.trim() && indentOf(l) > head && (body < 0 || indentOf(l) < body)) body = indentOf(l);
  }
  if (body < 0) return [];
  const starts: number[] = [];
  for (let i = from + 1; i <= to; i++) {
    const l = lines[i - 1] ?? "";
    if (!free.has(i) || !l.trim() || indentOf(l) !== body || /^\s*[)\]}]/.test(l) || CLAUSE.test(l)) continue;
    if (starts.length && /^\s*@/.test(lines[starts[starts.length - 1]! - 1] ?? "") && /^\s*@/.test(lines[i - 2] ?? "")) continue;
    starts.push(i);
  }
  if (top && starts.length > 1 && /^\s*[rRbBuUfF]?(?:"""|'''|"|')/.test(lines[starts[0]! - 1] ?? "")) starts.shift();
  return starts;
}

/** The first line of a function's body that a part can begin with: after its signature and docstring. */
export function firstStatement(lines: readonly string[], from: number, to: number, bracesGroup = false): number | undefined {
  return statementStarts(lines, from, to, true, bracesGroup)[0];
}

/**
 * The parts of a function too large for one sub-agent, by the blocks of code directly inside it: runs of its
 * statements, in order, that fit `room` together; inside a statement too large on its own (a long branch or loop),
 * the same one block further in. Counted from the indentation, never from what the code says: a statement starts on
 * a line indented as far as the body's first line, and a line that starts with a closing bracket goes on with the
 * statement before it. `from` and `to` are the function's lines, its header included, counted from 1; the parts
 * leave out the header and a docstring.
 *
 * Comparison on tomlkit, attempt 16: the plan after the report had `Parser._parse_value` (120 lines),
 * `Container._replace_at` (110) and `item()` (163), against about 60 lines one sub-agent can hold. Sent back with
 * "a task on it names the lines of one part", the planner gave all three back whole: it had never seen inside them,
 * so it had no part to name. All three failed.
 */
export function partsOf(lines: readonly string[], from: number, to: number, room: number, depth = 0, bracesGroup = false): Part[] {
  // The closing bracket of the function or block itself (and blank lines before it) is in no part.
  const head = indentOf(lines[from - 1] ?? "");
  while (to > from && (!(lines[to - 1] ?? "").trim() || (/^\s*[)\]}]/.test(lines[to - 1] ?? "") && indentOf(lines[to - 1] ?? "") <= head))) to--;
  const starts = statementStarts(lines, from, to, depth === 0, bracesGroup);
  if (!starts.length) return [];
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
    // One statement too large on its own: its own blocks, one level further in. A statement with branches or
    // handlers is split in each of them, never across one: lines that end inside an if's branch and go on with the
    // next "elif" cannot move into a function (comparison on tomlkit, attempt 20: item()'s part 216-251 and
    // _parse_value's 484-517 ended before an "elif", and all their sub-agents ran out of turns on SyntaxErrors).
    const branches = clausesOf(lines, a, b, bracesGroup);
    const inner =
      depth + 1 < PART_DEPTH && b > a
        ? branches.length > 1
          ? branches
              .flatMap((c, i) => partsOf(lines, c, i + 1 < branches.length ? branches[i + 1]! - 1 : b, room, depth + 1, bracesGroup).map((p) => ({ ...p, block: p.block ?? c })))
              .filter((p) => p.to - p.from + 1 >= MIN_BRANCH_PART)
          : partsOf(lines, a, b, room, depth + 1, bracesGroup)
        : [];
    if (inner.length > 1 || (branches.length > 1 && inner.length === 1)) out.push(...inner.map((p) => ({ ...p, block: p.block ?? a })));
    else out.push({ from: a, to: b, tooLarge: true });
  }
  if (open) out.push(open);
  return out;
}

/** Fewest lines a part inside one branch of a statement has to be worth its own task: a one-line branch stays. */
const MIN_BRANCH_PART = 3;

/** Where the branches or handlers of the statement at `from` begin, its own first line first: one entry when it has none. */
function clausesOf(lines: readonly string[], from: number, to: number, bracesGroup = false): number[] {
  const head = indentOf(lines[from - 1] ?? "");
  const free = freeLines(lines, from, to, bracesGroup);
  const out = [from];
  for (let i = from + 1; i <= to; i++) {
    const l = lines[i - 1] ?? "";
    if (free.has(i) && indentOf(l) === head && CLAUSE.test(l)) out.push(i);
  }
  return out;
}

/** The first line from `from` to `to` that has code: not blank, not a whole-line comment. */
function firstCodeLine(lines: readonly string[], from: number, to: number): string {
  for (let n = from; n <= to; n++) if (codeOnly(lines[n - 1] ?? "").trim() && !/^\s*(?:#|\/\/)/.test(lines[n - 1]!)) return lines[n - 1]!;
  return lines[from - 1] ?? "";
}

/** A line of the project's code shown in a list, as code: spaces folded, no backquotes or hidden characters, cut short. */
function codeLine(line: string | undefined): string {
  const flat = (line ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, " ").replace(/\s+/g, " ").trim();
  return `\`${flat.length > 60 ? `${flat.slice(0, 59)}…` : flat}\``;
}

/** What is inside a place that is too large, largest first: the functions a task could name instead. */
function insideOf(t: Target, text: string, room: number): string {
  if (t.within || (!t.whole && !t.name)) return "";
  const lines = text.split("\n");
  const all = declarationsOf(text).filter((d) => d.kind === "function" && (t.whole || inside(d, { line: t.from, end: t.to })));
  // A function is split by its own blocks (a small helper defined inside it is one of them); a class or a file by
  // its functions.
  if (t.kind === "function") {
    const parts = partsOf(lines, t.from, t.to, room, 0, bracesGroupIn(t.path));
    if (parts.length > 1) {
      // Each part with its first line of code, and the first line of the block it is in: line numbers alone told the
      // planner nothing of what a part does (comparison on tomlkit, attempt 21: "extract boolean parsing" was put on
      // `_parse_value`'s part 484-487, `self.mark()` and two more lines, and the sub-agent copied the bool branches).
      const shown = parts.slice(0, MAX_PARTS).map((p) => `lines ${p.from}-${p.to} (${count(span(p))} line${span(p) === 1 ? "" : "s"}${p.tooLarge ? ", too large as a whole" : ""}${p.block !== undefined && p.block !== p.from ? `, inside ${codeLine(lines[p.block - 1])} at line ${p.block}` : ""}): ${codeLine(firstCodeLine(lines, p.from, p.to))}`);
      return ` Its parts, by the blocks of code directly inside it, each with its first line of code: ${shown.join("; ")}${parts.length > MAX_PARTS ? `; and ${parts.length - MAX_PARTS} more` : ""}. A task on it names one of these parts by its lines; a change that is in none of them goes in no task on it.`;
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
export function tooLarge(task: { id: string; title: string; instructions: string }, files: ReadonlyMap<string, string>, room: number, forPlan = false, runStart?: ReadonlyMap<string, string>): TooLarge | undefined {
  const targets = targetsOf(`${task.title}\n${task.instructions}`, files, room, runStart);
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

/** Words of the languages the extension reads that are never a variable's name. */
const NOT_NAMES = new Set(
  "and as assert async await break case catch class const continue def default del delete do elif else except export extends false finally for from function global if import in instanceof is lambda let new nonlocal none not null or pass raise return self cls super switch this throw true try typeof undefined var void while with yield".split(" "),
);

/** Text of a line without its strings and its comment, so a name in them is not read as code. */
export function codeOnly(line: string): string {
  return line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\s(#|\/\/).*$/, "").replace(/^\s*(#|\/\/).*$/, "");
}

/** Names a line uses: words that are not keywords and do not follow a dot (an attribute is not a variable). */
export function namesUsed(line: string): string[] {
  return [...codeOnly(line).matchAll(/(?<![\w.])([A-Za-z_]\w*)/g)].map((m) => m[1]!).filter((n) => !NOT_NAMES.has(n.toLowerCase()));
}

/** Names a line sets: the left side of an assignment, a loop variable, an `as` name, a declared variable. */
export function namesSet(line: string): string[] {
  const code = codeOnly(line);
  const out: string[] = [];
  const assign = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_][\w\s,*[\]]*?)\s*(?:[-+*/%&|^@]|\/\/|\*\*|<<|>>)?=(?![=>])/.exec(code);
  if (assign) out.push(...[...assign[1]!.matchAll(/(?<![\w.])([A-Za-z_]\w*)(?!\s*[.[(])/g)].map((m) => m[1]!));
  for (const m of code.matchAll(/\bfor\s+\(?\s*(?:(?:const|let|var)\s+)?([A-Za-z_][\w\s,()]*?)\s+(?:in|of)\b/g)) out.push(...m[1]!.split(/[\s,()]+/).filter(Boolean));
  for (const m of code.matchAll(/\bas\s+([A-Za-z_]\w*)/g)) out.push(m[1]!);
  return out.filter((n) => !NOT_NAMES.has(n.toLowerCase()));
}

/**
 * Whether `name` is read in `lines` before a line sets it anew. A line that sets it without reading it (a loop's own
 * variable, the left side of an assignment whose right side does not name it) ends the search: the value from
 * before is not what that code uses.
 */
export function readFirst(name: string, lines: readonly string[]): boolean {
  const word = new RegExp(`(?<![\\w.])${name}(?!\\w)`);
  for (const l of lines) {
    const code = codeOnly(l);
    if (!word.test(code)) continue;
    if (!namesSet(l).includes(name)) return true;
    if (new RegExp(`(?<![\\w.])${name}\\s*(?:[-+*/%&|^@]|//|\\*\\*|<<|>>)=`).test(code)) return true;
    const right = /^\s*for\b/.test(code) ? code.replace(/^.*?\b(?:in|of)\b/, "") : code.replace(/^[^=]*?=(?![=>])/, "");
    return word.test(right);
  }
  return false;
}

/** The names a function's first line takes as parameters. */
export function parametersOf(lines: readonly string[], line: number, span = 5): string[] {
  const head = codeOnly(lines.slice(line - 1, line - 1 + Math.max(1, span)).join(" "));
  const open = head.indexOf("(");
  if (open < 0) return [];
  // The parameters: split at the commas between them, not at those inside a type or a default ("Dict[str, Any]").
  const params: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = open; i < head.length; i++) {
    const c = head[i]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    if (depth === 0) break;
    if (c === "," && depth === 1) {
      params.push(cur);
      cur = "";
    } else if (i > open) cur += c;
  }
  params.push(cur);
  // Each parameter's own name: what comes before its type or its default.
  return params.map((p) => /^\s*[*]{0,2}\s*([A-Za-z_]\w*)/.exec(p)?.[1]).filter((n): n is string => !!n && !NOT_NAMES.has(n.toLowerCase()));
}

const MAX_SHARED = 10;

/**
 * For a task on a part of a function (`within`): where a new function for those lines goes, and the names they share
 * with the rest of the function, counted from the text. No model call. Comparison on tomlkit, attempt 17: the
 * sub-agents on the three parts of `Parser._parse_table` wrote their helpers inside the method at the wrong
 * indentation (an IndentationError in most of their test runs) or gave back other values than the lines after the
 * part read ("too many values to unpack"); all three failed twice.
 */
export function partNote(t: Target, text: string, move?: PartMove): string | undefined {
  if (!t.within || !t.name) return undefined;
  const lines = text.split("\n");
  const decl = declarationsOf(text).find((d) => d.name === t.name && d.line >= t.within!.from && d.line <= t.within!.to);
  if (!decl) return undefined;
  const indent = (l: string | undefined) => /^[ \t]*/.exec(l ?? "")![0].replace(/\t/g, "    ").length;
  // Lines given from the function's own first line on: the part begins with its body, the rest stays.
  const body = firstStatement(lines, decl.line, decl.end, bracesGroupIn(t.path)) ?? decl.line + 1;
  const from = Math.max(t.from, body);
  if (from > t.to) return undefined;
  const list = (names: string[]) => (names.length ? `${names.slice(0, MAX_SHARED).map((n) => `\`${n}\``).join(", ")}${names.length > MAX_SHARED ? ` and ${names.length - MAX_SHARED} more` : ""}` : "none found");
  const path = safeFileName(t.path);
  const head = [
    ...(t.planned
      ? [`Checked by rule: your task gives lines ${t.planned.from}-${t.planned.to} of \`${t.name}\`, as ${path} was before earlier drafts of this run changed it; the same lines are ${t.from}-${t.to} now, and every line number here is as the file is now.`]
      : []),
    `${t.planned ? "Lines" : "Checked by rule: lines"} ${t.from}-${t.to} are a part of \`${t.name}\` (lines ${decl.line}-${decl.end} of ${path}), whose first line is indented ${decl.indent} spaces.`,
    ...(from > t.from ? [`Its body begins at line ${body}: the lines above it (its first line${body - decl.line > 1 ? ", its signature and docstring" : ""}) stay where they are, and the part to move is lines ${from}-${t.to}.`] : []),
  ];
  // The extension's own extract_function, tried on these lines before the sub-agent starts: what one call would
  // do, or why it would refuse (comparison on tomlkit, attempts 17-21: told how, sub-agents still wrote the new
  // function in place of the lines).
  // The call that moves lines `m`, and what it does, as one sentence.
  const moving = (m: MoveOf) => {
    // Invisible and line-separator characters as JSON escapes: the call reads the same, the note shows no hidden text.
    const call = JSON.stringify({ tool: "extract_function", path: t.path, from: m.from, to: m.to, first: (lines[m.from - 1] ?? "").trim(), last: (lines[m.to - 1] ?? "").trim(), name: "NAME" })
      .replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""))
      .replace('"NAME"', '"<a name that says what they do>"');
    const shares = [m.passIn.length ? `passing in ${list(m.passIn)}` : "", m.giveBack.length ? `setting ${list(m.giveBack)} from what it gives back` : "", /^return\b/.test(m.call) ? "returning what it returns" : ""].filter(Boolean);
    return `It writes the new function after \`${t.name}\` and puts a call in their place${shares.length ? `, ${shares.join(" and ")}` : ""}. To move them, call: ${call}`;
  };
  if (move?.ok) {
    return [
      ...head,
      `Tried by the same rule as the extract_function tool: it can move lines ${move.from}-${move.to} into a new function as they are. ${moving(move)}`,
      `Then run the tests. Moving the lines is a whole change on its own: if the tests pass, you may finish with it. Only if your task asks for more than the move, read the new function (its line numbers are new) and make that change there, in small steps, running the tests after each. Do not write the new function yourself.`,
    ].join(" ");
  }
  if (move) {
    // Refused: what the tool would say, and the longest lines inside that it can move (comparison on tomlkit, attempt
    // 22: a refusal that named the first small block got exactly that block moved, two lines of 32). A new function
    // written by hand in place of the lines is what failed in attempts 17-21.
    return [
      ...head,
      `Tried by the same rule as the extract_function tool, lines ${from}-${t.to} cannot be moved into a new function as they are: ${move.why}`,
      move.inside
        ? `The longest lines inside them that it can move as they are: lines ${move.inside.from}-${move.inside.to}. ${moving(move.inside)} Then run the tests. Moving the lines is a whole change on its own: if the tests pass, you may finish with it. Only if your task asks for more than the move, read the new function and the lines left around the call (their line numbers are new) and make that change in place, in small steps, running the tests after each. Do not write a new function in place of these lines yourself.`
        : `It found no lines inside them that it can move as they are. Make your change in place, without a new function. Do not write a new function in place of these lines yourself.`,
    ].join(" ");
  }
  const firstCode = lines.slice(from - 1, t.to).find((l) => l.trim()) ?? "";
  const before = lines.slice(decl.line, from - 1);
  const part = lines.slice(from - 1, t.to);
  const after = lines.slice(t.to, decl.end);
  const setBefore = new Set([...parametersOf(lines, decl.line, body - decl.line), ...before.flatMap(namesSet)].filter((n) => n !== "self" && n !== "cls"));
  const used = new Set(part.flatMap(namesUsed));
  const setInPart = new Set(part.flatMap(namesSet));
  const usedAfter = new Set(after.flatMap(namesUsed));
  const passIn = [...setBefore].filter((n) => used.has(n) && readFirst(n, part));
  const giveBack = [...setInPart].filter((n) => usedAfter.has(n) && readFirst(n, after));
  // Lines that leave the function, or go on with a loop that is not in the part: they do something else once moved.
  const exits: number[] = [];
  const jumps: number[] = [];
  const opened: { indent: number; kind: "def" | "loop" }[] = [];
  part.forEach((l, i) => {
    if (!l.trim()) return;
    const at = indent(l);
    while (opened.length && at <= opened[opened.length - 1]!.indent) opened.pop();
    const inDef = opened.some((o) => o.kind === "def");
    if (/^\s*(?:return|yield)\b/.test(l) && !inDef) exits.push(from + i);
    if (/^\s*(?:break|continue)\b/.test(l) && !opened.some((o) => o.kind === "loop")) jumps.push(from + i);
    if (/^\s*(?:async\s+)?(?:def|function)\b/.test(l)) opened.push({ indent: at, kind: "def" });
    else if (/^\s*(?:for|while|do)\b/.test(l)) opened.push({ indent: at, kind: "loop" });
  });
  const lineList = (ns: number[]) => `${ns.length === 1 ? "line" : "lines"} ${ns.slice(0, 6).join(", ")}${ns.length > 6 ? ` and ${ns.length - 6} more` : ""}`;
  return [
    ...head,
    `To move these lines into a new function: write it after line ${decl.end}, where \`${t.name}\` ends, with its first line indented ${decl.indent} spaces like \`${t.name}\`'s own (never inside \`${t.name}\`); then replace lines ${from}-${t.to} with a call to it, indented ${indent(firstCode)} spaces like the lines it replaces. Work from the last lines up, so the line numbers above stay right.`,
    `Names these lines use that \`${t.name}\` sets or takes before them (pass them in): ${list(passIn)}.`,
    `Names these lines set that \`${t.name}\` uses after them (give them back, and set them from the call): ${list(giveBack)}.`,
    ...(exits.length ? [`On ${lineList(exits)} \`${t.name}\` returns. In a new function that would return from the new function only, so the call must return too when it does: for example the new function gives back what to return, and the call returns it.`] : []),
    ...(jumps.length ? [`On ${lineList(jumps)} a \`break\` or \`continue\` goes on with a loop that begins before these lines: it cannot work in a new function. Keep that line where it is, or choose lines that hold their whole loop.`] : []),
    `The names are found by matching words in the text: read the lines to be sure.`,
  ].join(" ");
}

/** What extract_function would do with a part's lines as they are now (changes/extract.ts), or why it would refuse. */
export type PartMove = ({ ok: true } & MoveOf) | { ok: false; why: string; inside?: MoveOf };

/** Lines extract_function can move as they are, the call that stands in their place, and what it passes and gives back. */
export interface MoveOf {
  from: number;
  to: number;
  call: string;
  passIn: string[];
  giveBack: string[];
}

/** What a sub-agent is told when its task is still larger than it can have in front of it. A counted fact and how to work with it. */
export function sizeNote(found: TooLarge, contextWindow: number, shown: boolean): string {
  const room = targetRoom(contextWindow);
  return `Checked by rule: ${found.fact}. That is more than you can have in front of you at once in this context window (about ${roomLines(room)} lines). Do not try to rewrite all of it.${shown ? " Its first lines are shown below your task." : ""} Read the part you need with read_file (startLine, endLine), make one small and complete change that the task asks for, and check it. Then finish, and say in your summary which lines you changed and what of the task is still to do.`;
}
