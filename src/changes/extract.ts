/**
 * Moves lines of a function into a new function of their own, for a sub-agent: the extension writes the new
 * function after the one the lines are in, at its indentation, and puts a call in their place, with the names
 * they share with the rest of the function passed in and given back. Counted from the text, never by a model.
 *
 * Comparison on tomlkit, attempts 17, 18, 20 and 21 (qwen3:8b at 8k): the sub-agents given one part of a long
 * function were told where a new function goes and at what indentation, and still wrote it in place of the lines,
 * inside the function they were in (IndentationError or SyntaxError in most of their test runs). In attempt 21 the
 * item() and _replace_at parts ran out of 30 turns that way, as five parts had in attempt 20. Moving the lines is a
 * mechanical step; here it is done the same way every time, and the sub-agent is left with the change it was asked
 * for. Lines it cannot move as they are (a return that not every path reaches, a loop jump, a yield) are refused,
 * with the reason and what can be moved instead.
 *
 * Python and JavaScript. Not TypeScript: a new function there needs the types of what it takes and gives back,
 * which only a reader of the code can give.
 */
import { declarationsOf } from "../context/facts";
import { bracesGroupIn, CLAUSE, codeOnly, firstStatement, lineStates, namesSet, namesUsed, parametersOf, PartMove, readFirst, Target } from "../coordinator/targets";

export interface ExtractEdit {
  /** The lines to move, as read_file numbers them, and the text of the first and the last of them. */
  from: number;
  to: number;
  first: string;
  last: string;
  /** The new function's name. */
  name: string;
}

export type ExtractResult =
  | {
      ok: true;
      edited: string;
      /** The lines that were moved, blank lines at their ends left out. */
      from: number;
      to: number;
      /** The call that stands in their place, at line `from`. */
      call: string;
      /** The function the lines were in, and where the new one is in the edited text. */
      enclosing: string;
      helperFrom: number;
      helperTo: number;
      passIn: string[];
      giveBack: string[];
      /** Lines in the edited text minus lines before. */
      delta: number;
      /**
       * The lines the call gave, when they did not read as its first and last line and the same two lines, as far
       * apart, were found at `from`-`to` (earlier moves had changed the numbers).
       */
      asked?: { from: number; to: number };
      /** Names passed in that have no type written, in a function whose own parameters or result have types. */
      untyped?: string[];
    }
  | { ok: false; why: string; show?: string; inside?: Movable };

/** Lines inside refused lines that extract_function can move as they are, and what moving them would do. */
export interface Movable {
  from: number;
  to: number;
  first: string;
  last: string;
  call: string;
  passIn: string[];
  giveBack: string[];
}

/** A refusal about the lines themselves, with the lines inside them in which to look for some that can move. */
type Refused = { ok: false; why: string; show?: string; lookIn?: LookIn };

/** Lines in which to look for some that can move, in the function from `fnLine` to `fnEnd`; `tried` when they were refused themselves. */
type LookIn = { from: number; to: number; fnLine: number; fnEnd: number; tried: boolean };

type Language = "python" | "javascript";

/** The language extract_function writes for a file, by its name. */
export function extractLanguage(path: string): Language | undefined {
  if (/\.pyi?$/i.test(path)) return "python";
  if (/\.(?:c|m)?jsx?$/i.test(path)) return "javascript";
  return undefined;
}

const KEYWORDS = new Set(
  "and as assert async await break case catch class const continue def default del delete do elif else except export extends false finally for from function global if import in instanceof is lambda let new nonlocal none not null or pass raise return self cls super switch this throw true try typeof undefined var void while with yield".split(" "),
);

const indentOf = (l: string) => l.length - l.trimStart().length;

/** Lines `a`-`b` numbered as read_file shows them, with one line either side. */
function numbered(lines: readonly string[], a: number, b: number): string {
  const from = Math.max(1, a - 1);
  const to = Math.min(lines.length, b + 1);
  const rows: string[] = [];
  for (let n = from; n <= to; n++) {
    if (to - from > 14 && n > from + 3 && n < to - 3) {
      if (n === from + 4) rows.push("   …");
      continue;
    }
    rows.push(`${String(n).padStart(4)}| ${lines[n - 1]}`);
  }
  return rows.join("\n");
}

/** Whether a line reads as `want`: the same text, spaces at its ends aside, or with a read's "  12| " in front. */
function reads(line: string | undefined, want: string, end = false): boolean {
  if (line === undefined) return false;
  const w = want.split("\n").map((l) => l.trim()).filter(Boolean);
  const one = (end ? w.at(-1) : w[0]) ?? "";
  const has = line.trim();
  return has === one || has === one.replace(/^\d+\|\s?/, "").trim();
}

/** Names a line binds in Python or JavaScript beyond an assignment: an import, a def, a class, a function. */
function bound(line: string): string[] {
  const code = codeOnly(line);
  const out = namesSet(line);
  const from = /^\s*from\s+\S+\s+import\s+\(?([^)]*)\)?/.exec(code);
  // "from m import a, b as c": a and c (the last word of each).
  if (from) out.push(...from[1]!.split(",").map((p) => /([A-Za-z_]\w*)\s*$/.exec(p)?.[1] ?? "").filter(Boolean));
  const imp = /^\s*import\s+([A-Za-z_][\w.]*)(?!.*\bas\b)/.exec(code);
  if (imp) out.push(imp[1]!.split(".")[0]!);
  // An annotated assignment: "result: Table | AoT = Null()".
  const annotated = /^\s*([A-Za-z_]\w*)\s*:[^=]+=(?![=>])/.exec(code);
  if (annotated && !/^\s*(?:if|elif|else|while|for|with|try|except|finally|def|class|return|lambda)\b/.test(code)) out.push(annotated[1]!);
  const decl = /^\s*(?:async\s+)?(?:def|class|function)\s+([A-Za-z_$][\w$]*)/.exec(code);
  if (decl) out.push(decl[1]!);
  return [...new Set(out)].filter((n) => !KEYWORDS.has(n.toLowerCase()));
}

/**
 * A line without the names of keyword arguments ("name=..." inside a call's brackets): they are neither a variable
 * the line reads nor one it sets. `inside`: the line begins inside brackets opened on a line before.
 */
function withoutKeywords(line: string, inside: boolean): string {
  const code = codeOnly(line);
  let depth = inside ? 1 : 0;
  let out = "";
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === "(" || c === "[") depth++;
    else if ((c === ")" || c === "]") && depth > 0) depth--;
    out += c;
    // Right after "(" or "," (or at the start of a line inside brackets), in brackets: "name =" but not "name ==".
    if (depth > 0 && (c === "(" || c === "," || (i === 0 && inside))) {
      const m = /^(\s*)[A-Za-z_]\w*\s*=(?![=>])/.exec(code.slice(c === "(" || c === "," ? i + 1 : i));
      if (m) {
        out += m[1]!;
        i += m[0].length - (c === "(" || c === "," ? 0 : 1);
      }
    }
  }
  return out;
}

/** Names a comprehension binds on a line: a "for ... in" that does not begin a statement. They live in it alone. */
function comprehensionNames(line: string, statementStart: boolean): string[] {
  const code = codeOnly(line);
  const out: string[] = [];
  for (const m of code.matchAll(/\bfor\s+\(?\s*([A-Za-z_][\w\s,()]*?)\s+in\b/g)) {
    if (statementStart && m.index === code.length - code.trimStart().length) continue;
    out.push(...m[1]!.split(/[\s,()]+/).filter(Boolean));
  }
  return out;
}

/** The names `lines` read: in a line of code, every word that is not a keyword and does not follow a dot. */
function usedIn(lines: readonly string[], skip: ReadonlySet<number>, first: number, free: ReadonlySet<number>): Set<string> {
  const out = new Set<string>();
  lines.forEach((l, i) => {
    if (!skip.has(first + i)) for (const n of [...namesUsed(withoutKeywords(l, !free.has(first + i))), ...interpolated(l)]) out.add(n);
  });
  return out;
}

/**
 * Names read inside the {...} of a Python f-string or the ${...} of a JavaScript template on a line: codeOnly blanks
 * every string, and these are code (tomlkit item(): `raise ConvertError(f"... {type(value)} ...")`).
 */
function interpolated(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/(?<!\w)[rRbB]?[fF][rRbB]?("""|'''|"|')(.*?)\1/g)) {
    for (const e of m[2]!.replace(/\{\{|\}\}/g, "").matchAll(/\{([^{}]*)\}/g)) out.push(...namesUsed(e[1]!.replace(/![rsa](?::.*)?$|:[^:]*$/, "")));
  }
  for (const m of line.matchAll(/`([^`]*)`/g)) for (const e of m[1]!.matchAll(/\$\{([^{}]*)\}/g)) out.push(...namesUsed(e[1]!));
  return out;
}

/**
 * Moves lines `from`-`to` of `text` (a file at `path`) into a new function `name`, as described at the top.
 * Refused, with the reason, when the lines are not whole statements of one function's body, or cannot work in a
 * function of their own.
 */
export function extractFunction(text: string, path: string, edit: ExtractEdit): ExtractResult {
  const lines = text.split("\n");
  let r = moveLines(text, path, edit);
  let asked: { from: number; to: number } | undefined;
  // Numbers from before an earlier move (a part's note gives them before the sub-agent's first step): the same
  // first and last line, as far apart, nearest to where the call said. Comparison on tomlkit, attempt 22: tasks on
  // later parts of a function named the lines as they were before the earlier parts moved, and were refused.
  if (!r.ok && r.why.startsWith(NOT_AS_READ)) {
    const at = sameLinesNear(text, lines, edit);
    if (at) {
      asked = { from: edit.from, to: edit.to };
      r = moveLines(text, path, { ...edit, from: at.from, to: at.to });
      if (!r.ok) r = { ...r, why: `Lines ${edit.from}-${edit.to} do not read as your "first" and "last"; lines ${at.from}-${at.to} do, ${at.from > edit.from ? `${at.from - edit.from} further down` : `${edit.from - at.from} further up`}, and were tried instead. ${r.why}` };
    }
  }
  if (r.ok) return asked ? { ...r, asked } : r;
  const { lookIn, ...refused } = r as Refused;
  if (!lookIn) return refused;
  const inside = longestMovable(text, path, lookIn, edit.name);
  return inside ? { ...refused, inside, show: numbered(lines, inside.from, inside.to) } : refused;
}

/** The start of a refusal for lines that do not read as the call's first and last line. */
const NOT_AS_READ = "Line numbers that do not read as given:";

/**
 * Where lines that read as `edit.first` and `edit.last`, as many lines apart as `edit.from` and `edit.to`, are
 * nearest to `edit.from`, in the function that line `edit.from` is in: undefined when none are, or two are as near.
 */
function sameLinesNear(text: string, lines: readonly string[], edit: ExtractEdit): { from: number; to: number } | undefined {
  if (!edit.first.trim() || !edit.last.trim() || edit.to < edit.from) return undefined;
  // Only in the function the call's first line is in now: lines it already moved are in another (the new one).
  const fn = declarationsOf(text)
    .filter((d) => d.kind === "function" && d.line < edit.from && d.end >= edit.from)
    .sort((a, b) => b.line - a.line)[0];
  if (!fn) return undefined;
  const span = edit.to - edit.from;
  let best: { from: number; d: number } | undefined;
  let tie = false;
  for (let i = fn.line + 1; i + span <= fn.end; i++) {
    if (!reads(lines[i - 1], edit.first) || !reads(lines[i + span - 1], edit.last, true)) continue;
    const d = Math.abs(i - edit.from);
    if (!best || d < best.d) {
      best = { from: i, d };
      tie = false;
    } else if (d === best.d) tie = true;
  }
  return best && !tie ? { from: best.from, to: best.from + span } : undefined;
}

/** Most runs of statements tried when looking for lines inside refused ones that can move. */
const MAX_TRIES = 60;

/**
 * The longest run of whole statements inside lines `look.from`-`look.to`, at any depth of blocks, that moves into a
 * new function by the same rule: what a refusal offers instead. Comparison on tomlkit, attempt 22: a refusal named
 * the first small block that ends in a return (two lines of 32), and the sub-agent moved exactly that; another
 * sub-agent sent the same refused lines 25 times.
 */
function longestMovable(text: string, path: string, look: LookIn, wanted: string): Movable | undefined {
  const lines = text.split("\n");
  const { free } = lineStates(lines, look.fnLine, look.fnEnd, bracesGroupIn(path));
  const isCode = (n: number) => free.has(n) && !!codeOnly(lines[n - 1] ?? "").trim();
  const decorator = (n: number) => /^\s*@/.test(lines[n - 1] ?? "");
  const prevCode = (n: number) => {
    for (let k = n - 1; k >= look.fnLine; k--) if (isCode(k)) return k;
    return undefined;
  };
  const isStart = (n: number) => {
    const l = lines[n - 1] ?? "";
    if (!isCode(n) || /^\s*[)\]}]/.test(l) || CLAUSE.test(l)) return false;
    const p = prevCode(n);
    return !(p !== undefined && decorator(p) && indentOf(lines[p - 1]!) === indentOf(l));
  };
  // The last line of the statement that begins at `s`: its branches and handlers too.
  const endOf = (s: number) => {
    const at = indentOf(lines[s - 1]!);
    let last = s;
    for (let n = s + 1; n <= look.fnEnd; n++) {
      const l = lines[n - 1]!;
      if (!l.trim()) continue;
      if (isCode(n) && (indentOf(l) < at || (indentOf(l) === at && isStart(n)))) break;
      if (!free.has(n) || isCode(n) || indentOf(l) > at) last = n;
    }
    return last;
  };
  const nextCode = (n: number) => {
    for (let k = n + 1; k <= look.to; k++) if (isCode(k)) return k;
    return undefined;
  };
  const runs: { from: number; to: number }[] = [];
  for (let s = look.from; s <= look.to; s++) {
    if (!isStart(s)) continue;
    let e = endOf(s);
    if (e > look.to) continue;
    runs.push({ from: s, to: e });
    for (let n = nextCode(e); n !== undefined && indentOf(lines[n - 1]!) === indentOf(lines[s - 1]!) && isStart(n); n = nextCode(e)) {
      const e2 = endOf(n);
      if (e2 > look.to) break;
      runs.push({ from: s, to: e2 });
      e = e2;
    }
  }
  runs.sort((a, b) => b.to - b.from - (a.to - a.from) || a.from - b.from);
  // A name the file does not have, so that only the lines decide.
  let name = /^[A-Za-z_$][\w$]*$/.test(wanted.trim()) ? wanted.trim() : "_moved_lines";
  while (new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(text)) name += "_";
  for (const r of runs.slice(0, MAX_TRIES)) {
    if (look.tried && r.from === look.from && r.to === look.to) continue;
    const m = moveLines(text, path, { from: r.from, to: r.to, first: lines[r.from - 1]!, last: lines[r.to - 1]!, name });
    if (m.ok) return { from: m.from, to: m.to, first: lines[m.from - 1]!.trim(), last: lines[m.to - 1]!.trim(), call: m.call.replace(name, wanted.trim() || name), passIn: m.passIn, giveBack: m.giveBack };
  }
  return undefined;
}

/** extractFunction without looking further: the lines as the call gives them. */
function moveLines(text: string, path: string, edit: ExtractEdit): Exclude<ExtractResult, { ok: false }> | Refused {
  const lang = extractLanguage(path);
  if (!lang) return { ok: false, why: `extract_function writes Python and JavaScript only${/\.tsx?$/i.test(path) ? ": a new function in TypeScript needs the types of what it takes and gives back" : ""}. Write the new function with insert_lines and the call with replace_lines.` };
  const name = edit.name.trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(name) || KEYWORDS.has(name.toLowerCase()) || (lang === "python" && name.includes("$"))) {
    return { ok: false, why: `"${name.slice(0, 60)}" is not a name a function can have. Give a plain name, such as _parse_header.` };
  }
  const lines = text.split("\n");
  if (edit.from < 1 || edit.to < edit.from || edit.to > lines.length) return { ok: false, why: `The file has ${lines.length} lines: "from" and "to" must be between 1 and ${lines.length}, and "from" not after "to".` };
  if (!reads(lines[edit.from - 1], edit.first) || !reads(lines[edit.to - 1], edit.last, true)) {
    const which = [reads(lines[edit.from - 1], edit.first) ? "" : `line ${edit.from} does not read as your "first"`, reads(lines[edit.to - 1], edit.last, true) ? "" : `line ${edit.to} does not read as your "last"`].filter(Boolean).join(" and ");
    return { ok: false, why: `${NOT_AS_READ} ${which}. Line numbers from before an earlier change? Read the lines again and take the numbers and texts from that read.`, show: numbered(lines, edit.from, edit.to) };
  }
  let from = edit.from;
  let to = edit.to;
  while (from < to && !lines[from - 1]!.trim()) from++;
  while (to > from && !lines[to - 1]!.trim()) to--;
  if (!lines[from - 1]!.trim()) return { ok: false, why: `Lines ${edit.from}-${edit.to} are empty: there is nothing to move.` };

  // The function the lines are in: the innermost one, which must not itself sit inside another function.
  const decls = declarationsOf(text);
  const around = decls.filter((d) => d.kind === "function" && d.line < from && d.end >= to).sort((a, b) => b.line - a.line);
  const fn = around[0];
  if (!fn) return { ok: false, why: `Lines ${from}-${to} are not inside one function. extract_function moves lines of a function's body.` };
  if (around.length > 1) return { ok: false, why: `Lines ${from}-${to} are in \`${fn.name}\`, a function inside the function \`${around[1]!.name}\`: a new function next to it would not see what that function has. Move lines of \`${around[1]!.name}\` itself, or write this change by hand.` };
  if (decls.some((d) => d.name.split(".").pop() === name)) return { ok: false, why: `The file already has a function or class named ${name}. Choose a name it does not have.` };
  const braces = bracesGroupIn(path);
  const body = firstStatement(lines, fn.line, fn.end, braces) ?? fn.line + 1;
  if (from < body) return { ok: false, why: `Lines ${from}-${to} begin before the body of \`${fn.name}\` (its body begins at line ${body}, after its first line${body - fn.line > 1 ? ", signature and docstring" : ""}). Move lines from line ${body} on.`, show: numbered(lines, fn.line, Math.min(fn.end, body + 1)), lookIn: { from: body, to: Math.min(to, fn.end), fnLine: fn.line, fnEnd: fn.end, tried: false } };
  const lookIn = { from, to, fnLine: fn.line, fnEnd: fn.end, tried: true };

  // Whole statements: the lines begin a statement and end where the next one begins, at one indentation.
  const { free, inString } = lineStates(lines, fn.line, fn.end, braces);
  const base = indentOf(lines[from - 1]!);
  const nextCode = (() => {
    for (let n = to + 1; n <= fn.end; n++) if (lines[n - 1]!.trim()) return n;
    return undefined;
  })();
  const firstLine = lines[from - 1]!;
  const notWhole =
    !free.has(from) ||
    CLAUSE.test(firstLine) ||
    /^\s*[)\]}]/.test(firstLine) ||
    (nextCode !== undefined && (!free.has(nextCode) || indentOf(lines[nextCode - 1]!) > base || (indentOf(lines[nextCode - 1]!) === base && CLAUSE.test(lines[nextCode - 1]!)))) ||
    lines.slice(from - 1, to).some((l, i) => free.has(from + i) && codeOnly(l).trim() && indentOf(l) < base);
  let depth = 0;
  if (lang === "javascript") {
    // Braces opened in the lines close in them.
    for (const l of lines.slice(from - 1, to)) {
      for (const c of codeOnly(l)) {
        if (c === "{") depth++;
        else if (c === "}" && --depth < 0) break;
      }
      if (depth < 0) break;
    }
  }
  if (notWhole || depth !== 0) {
    return { ok: false, why: `Lines ${from}-${to} are not whole statements of \`${fn.name}\`: they ${!free.has(from) || /^\s*[)\]}]/.test(firstLine) ? "begin inside a statement" : CLAUSE.test(firstLine) ? "begin with another branch of a statement" : "end inside a statement or a block, or go on with another branch of it"}. Choose lines that begin where a statement begins and end where one ends, at the same indentation.`, show: numbered(lines, from, to), lookIn };
  }

  // What leaves the lines: returns (outside a function defined in them), loop jumps, yields.
  const part = lines.slice(from - 1, to);
  const opened: { indent: number; kind: "def" | "loop" }[] = [];
  const returns: number[] = [];
  const jumps: number[] = [];
  let yields = false;
  let scoped = false;
  part.forEach((l, i) => {
    if (!l.trim() || inString.has(from + i)) return;
    const code = codeOnly(l);
    const at = indentOf(l);
    while (opened.length && at <= opened[opened.length - 1]!.indent && !/^\s*[)\]}]/.test(l)) opened.pop();
    const inDef = opened.some((o) => o.kind === "def");
    if (/(?<![\w.])return\b/.test(code) && !inDef) returns.push(from + i);
    if (/(?<![\w.])(?:yield)\b/.test(code) && !inDef) yields = true;
    if (/^\s*(?:nonlocal|global)\b/.test(code)) scoped = true;
    if (/(?<![\w.])(?:break|continue)\b/.test(code) && !opened.some((o) => o.kind === "loop")) jumps.push(from + i);
    if (/^\s*(?:async\s+)?(?:def|function)\b|=>\s*\{?\s*$|^\s*(?:lambda)\b/.test(code)) opened.push({ indent: at, kind: "def" });
    else if (/^\s*(?:for|while|do)\b/.test(code)) opened.push({ indent: at, kind: "loop" });
  });
  if (yields) return { ok: false, why: `Lines ${from}-${to} yield: moved into a new function they would make that function a generator, and \`${fn.name}\` would no longer yield those values.`, lookIn };
  if (scoped) return { ok: false, why: `Lines ${from}-${to} declare a name nonlocal or global: in a new function that would mean another variable.`, lookIn };
  if (jumps.length) return { ok: false, why: `Line ${jumps.join(", ")} has a break or continue for a loop that begins before line ${from}: it cannot work in a new function. Choose lines that hold the whole loop, or lines inside it without the jump.`, show: numbered(lines, from, to), lookIn };
  // The last statement at the lines' own indentation: a return or raise there means every path through them ends
  // in one, so the call can return what the new function returns.
  const lastStart = (() => {
    for (let n = to; n >= from; n--) {
      const l = lines[n - 1]!;
      if (free.has(n) && l.trim() && indentOf(l) === base && !/^\s*[)\]}]/.test(l) && !CLAUSE.test(l)) return n;
    }
    return from;
  })();
  const endsInExit = /^\s*(?:return|raise|throw)\b/.test(lines[lastStart - 1]!);
  if (returns.length && !endsInExit) {
    // What can be moved instead is looked for by extractFunction: the longest lines inside that move as they are.
    return {
      ok: false,
      why: `\`${fn.name}\` returns on line ${returns.slice(0, 6).join(", ")}, but not every path through lines ${from}-${to} ends in a return. In a new function such a return would only leave the new function. Choose lines whose last statement is a return (the call then returns what the new function returns), or lines without a return.`,
      show: numbered(lines, from, to),
      lookIn,
    };
  }
  const exits = returns.length > 0;

  // The names the lines share with the rest of the function.
  const sigEnd = (() => {
    for (let n = fn.line; n < body; n++) if (/[:{]\s*(?:#.*|\/\/.*)?$/.test(codeOnly(lines[n - 1]!)) || n === body - 1) return n;
    return fn.line;
  })();
  // The whole signature: tomlkit's SingleKey.__init__ takes `original` on its sixth line.
  const params = parametersOf(lines, fn.line, sigEnd - fn.line + 1);
  const after = lines.slice(to, fn.end);
  // parametersOf leaves self and cls out (they are never a value to pass on): the method's own first parameter.
  const self = lang === "python" ? /^\s*(?:async\s+)?def\s+\w+\s*\(\s*(self|cls)\b/.exec(lines.slice(fn.line - 1, body - 1).join(" "))?.[1] : undefined;
  // What a line binds in the function itself: not a comprehension's own names.
  const binds = (n: number) => {
    const l = withoutKeywords(lines[n - 1]!, !free.has(n));
    const local = new Set(comprehensionNames(l, free.has(n)));
    return bound(l).filter((x) => !local.has(x));
  };
  const skip = new Set<number>([...inString]);
  const leaves = (l: string) => /^\s*(?:raise|throw|return|continue|break)\b/.test(codeOnly(l));
  const isFor = (l: string) => /^\s*(?:async\s+)?for\b/.test(codeOnly(l));
  /**
   * Whether the if (with an else) or the try at line `h` sets `n` on every way through it, up to line `limit`: each
   * branch sets it at the branch's own indentation (or in such a statement there) or leaves (raise, return, a loop
   * jump). A try's else goes on from its body; a finally that sets it covers every way.
   */
  const covers = (h: number, n: string, limit: number): boolean => {
    const head = codeOnly(lines[h - 1]!);
    const at = indentOf(lines[h - 1]!);
    const isIf = /^\s*if\b/.test(head);
    const isTry = /^\s*try\b/.test(head);
    if (!isIf && !isTry) return false;
    let hasElse = false;
    let covered = false;
    let inner = -1;
    let all = true;
    let inFinally = false;
    let finallyCovers = false;
    for (let k = h + 1; k <= limit + 1; k++) {
      const m = k <= limit ? lines[k - 1]! : undefined;
      if (m !== undefined && (skip.has(k) || !codeOnly(m).trim())) continue;
      if (m === undefined || (free.has(k) && indentOf(m) <= at)) {
        const clause = m !== undefined && indentOf(m) === at && CLAUSE.test(m) ? m : undefined;
        const tryElse = isTry && !!clause && /^\s*(?:[)\]}]\s*)?else\b/.test(clause);
        if (inFinally) finallyCovers = covered;
        else if (!tryElse) all &&= covered;
        if (!clause) break;
        if (/^\s*(?:[)\]}]\s*)?finally\b/.test(clause)) {
          inFinally = true;
          covered = false;
        } else if (!tryElse) {
          hasElse ||= isIf && /^\s*(?:[)\]}]\s*)?else\b(?!\s*if)/.test(clause);
          covered = false;
        }
        inner = -1;
        continue;
      }
      if (inner < 0) inner = indentOf(m);
      if (!free.has(k) || indentOf(m) !== inner || isFor(m)) continue;
      if (binds(k).includes(n) || leaves(m) || covers(k, n, limit)) covered = true;
    }
    return finallyCovers || (all && (isTry || hasElse));
  };

  // Set before the lines, on the way to them: not in another branch of a statement they are in, which has not run
  // when theirs does (tomlkit Parser._parse_value sets `raw` in its `if` and again in the `elif` of the lines).
  // `sureBefore`: on every way to them (a statement of a block they are in, a header they are under, an if or a try
  // that sets it on every way through); the rest of `setBefore` only maybe (inside an earlier block or loop).
  const setBefore = new Set(params.filter((n) => n !== self));
  const sureBefore = new Set(setBefore);
  const elsewhere = new Set<string>();
  const maybeNames = new Map<string, number>();
  {
    let low = base;
    for (let k = from - 1; k > sigEnd; k--) {
      const l = lines[k - 1]!;
      if (inString.has(k) || !codeOnly(l).trim()) continue;
      const names = binds(k);
      for (const n of names) setBefore.add(n);
      // A statement of a block the lines are in, or a header they are under (not another branch of an earlier one).
      const onWay = free.has(k) && (indentOf(l) < low || (indentOf(l) === low && !CLAUSE.test(l)));
      if (onWay && (indentOf(l) < low || !isFor(l))) for (const n of names) sureBefore.add(n);
      else for (const n of names) if (!maybeNames.has(n)) maybeNames.set(n, k);
      if (free.has(k) && indentOf(l) === low && !CLAUSE.test(l)) {
        // An earlier if or try at this level that sets a name on every way through it.
        for (const n of maybeNames.keys()) if (!sureBefore.has(n) && covers(k, n, from - 1)) sureBefore.add(n);
      }
      if (!free.has(k) || indentOf(l) >= low) continue;
      low = indentOf(l);
      if (!CLAUSE.test(l)) continue;
      // The branches before this one, back to the statement's first line.
      let s = k - 1;
      let firstClause = k;
      for (; s > sigEnd; s--) {
        const h = lines[s - 1]!;
        if (inString.has(s) || !free.has(s) || !codeOnly(h).trim()) continue;
        if (indentOf(h) < low || (indentOf(h) === low && !CLAUSE.test(h))) break;
        if (indentOf(h) === low) firstClause = s;
      }
      // The else of a try or a loop runs after its body ran to its end: that body is on the way to the lines. A
      // handler (or finally) runs after some of the try's body: what that body sets may or may not have a value.
      // Another branch of an if leaves what it sets without a value here, in the function as in a new one.
      const opener = lines[s - 1] ?? "";
      const bodyRan = /^\s*(?:[)\]}]\s*)?else\b(?!\s*if)/.test(l) && /^\s*(?:try|for|while|async\s+for)\b/.test(opener);
      const bodyPartly = /^\s*(?:[)\]}]\s*)?(?:except|finally|catch)\b/.test(l) && /^\s*try\b/.test(opener);
      let bodyAt = -1;
      for (let h = s + 1; h < firstClause; h++) {
        if (inString.has(h) || !codeOnly(lines[h - 1]!).trim()) continue;
        if (bodyAt < 0) bodyAt = indentOf(lines[h - 1]!);
        const names = binds(h);
        if (bodyRan) {
          for (const n of names) setBefore.add(n);
          if (free.has(h) && indentOf(lines[h - 1]!) === bodyAt && !isFor(lines[h - 1]!)) for (const n of names) sureBefore.add(n);
          else for (const n of names) if (!maybeNames.has(n)) maybeNames.set(n, h);
        } else if (bodyPartly) for (const n of names) elsewhere.add(n);
      }
      k = s + 1;
    }
  }
  setBefore.delete("this");
  sureBefore.delete("this");
  const used = usedIn(part, skip, from, free);
  const setInPart = new Set(part.flatMap((_, i) => (skip.has(from + i) ? [] : binds(from + i))));
  const usedAfter = usedIn(after, skip, to + 1, free);
  // Set on every path through the lines: by a statement of their own indentation that is not a loop (a loop over
  // nothing sets nothing), or by an if or a try there that sets it on every way through it (tomlkit
  // Container._render_table: `_key` is set in both branches of `if table.display_name is not None`). One set
  // inside a block may not run. A set directly inside a try at the lines' indentation counts too: if it fails, the
  // handler runs instead.
  const inTry = (k: number) => {
    const at = indentOf(lines[k - 1]!);
    for (let h = k - 1; h >= from; h--) {
      const l = lines[h - 1]!;
      if (!free.has(h) || !codeOnly(l).trim() || indentOf(l) >= at) continue;
      return indentOf(l) === base && /^\s*try\s*:/.test(l);
    }
    return false;
  };
  const surelySet = (n: string) =>
    part.some((l, i) => {
      const k = from + i;
      if (skip.has(k) || !free.has(k) || isFor(l)) return false;
      if (indentOf(l) === base && covers(k, n, to)) return true;
      return (indentOf(l) === base || inTry(k)) && binds(k).includes(n);
    });
  // Read before the lines surely set it anew: it comes in. A name the lines set only on some paths keeps its value
  // from before on the others, so one given back comes in as well.
  // A line that sets it hides it from the lines after it in its own block (a loop's header, from the loop's body):
  // tomlkit Container._replace_at reads `i` only inside the `for i in range(...)` that sets it.
  const readIn = (n: string, a: number, b: number, sure: number) => {
    const word = new RegExp(`(?<![\\w.])${n}(?![\\w])`);
    let shadow: { indent: number; loop: boolean } | undefined;
    for (let k = a; k <= b; k++) {
      const l = lines[k - 1]!;
      if (skip.has(k) || !codeOnly(l).trim()) continue;
      const at = indentOf(l);
      if (shadow && free.has(k) && (shadow.loop ? at <= shadow.indent : at < shadow.indent)) shadow = undefined;
      if (shadow) continue;
      const code = codeOnly(withoutKeywords(l, !free.has(k)));
      const inText = interpolated(l).includes(n);
      if (!word.test(code) && !inText) continue;
      if (comprehensionNames(l, free.has(k)).includes(n) && !binds(k).includes(n)) continue;
      if (!binds(k).includes(n) || readFirst(n, [l]) || inText) return true;
      const loop = isFor(l);
      if (at <= sure && free.has(k) && !loop) return false;
      if (free.has(k)) shadow = { indent: at, loop };
    }
    return false;
  };
  const readBeforeSet = (n: string) => readIn(n, from, to, base);
  // Read after the lines before a line on every path sets it anew. Only a line at the lines' own indentation (or
  // further out) that comes before any other branch of an enclosing statement surely runs after them: a line that
  // sets it again inside a block may not run (comparison on tomlkit, Parser._parse_table: `values` is set again at
  // line 1123 only in one branch, and read at 1132 on every path).
  const neededAfter = (n: string) => {
    if (!usedAfter.has(n)) return false;
    const word = new RegExp(`(?<![\\w.])${n}(?![\\w])`);
    let low = base;
    // A later line that sets it again hides it from the lines in its own block after it (a loop, from its body).
    let shadow: { indent: number; loop: boolean } | undefined;
    for (let k = to + 1; k <= fn.end; k++) {
      const l = lines[k - 1]!;
      if (skip.has(k) || !codeOnly(l).trim()) continue;
      const at = indentOf(l);
      if (free.has(k) && at < low) {
        // Another branch of a statement the lines are in: from here on nothing is sure to run after them.
        if (CLAUSE.test(l)) low = -1;
        else low = at;
      }
      if (shadow && free.has(k) && (shadow.loop ? at <= shadow.indent : at < shadow.indent)) shadow = undefined;
      const code = codeOnly(withoutKeywords(l, !free.has(k)));
      const inText = interpolated(l).includes(n);
      if (shadow || !(word.test(code) || inText) || (comprehensionNames(l, free.has(k)).includes(n) && !binds(k).includes(n))) continue;
      const set = binds(k).includes(n);
      if (!set || readFirst(n, [l]) || inText) return true;
      if (free.has(k) && at <= low && low >= 0) return false;
      if (free.has(k)) shadow = { indent: at, loop: isFor(l) };
    }
    return false;
  };
  // A loop around the lines runs them again: a name they set that the loop's lines before them, or they themselves
  // before they set it, read is read after them too (tomlkit Parser._parse_string: `escaped` is set in one branch
  // and read at the top of the next round; InlineTable.as_string: `last_value_end` is read in the lines and set at
  // their end).
  const loopStart = (() => {
    let low = base;
    let found: number | undefined;
    for (let k = from - 1; k > sigEnd; k--) {
      const l = lines[k - 1]!;
      if (!free.has(k) || inString.has(k) || !codeOnly(l).trim() || indentOf(l) >= low) continue;
      low = indentOf(l);
      if (/^\s*(?:async\s+)?(?:for|while|do)\b/.test(codeOnly(l))) found = k;
    }
    return found;
  })();
  // Read in the next round before the round sets it: in the loop's header, or in its lines before these ones
  // without a set on the way (a set and a read in another branch, as tomlkit's `raw`, carry nothing over).
  const loopBody = (() => {
    if (loopStart === undefined) return -1;
    for (let k = loopStart + 1; k < from; k++) if (free.has(k) && codeOnly(lines[k - 1]!).trim()) return indentOf(lines[k - 1]!);
    return base;
  })();
  const carried = (n: string) => loopStart !== undefined && (usedIn([lines[loopStart - 1]!], skip, loopStart, free).has(n) || readIn(n, loopStart + 1, from - 1, loopBody) || readBeforeSet(n));
  const giveBack = exits ? [] : [...setInPart].filter((n) => n !== self && (neededAfter(n) || carried(n)));
  const unsure = giveBack.filter((n) => !setBefore.has(n) && !surelySet(n));
  if (unsure.length) {
    return { ok: false, why: `${unsure.map((n) => `\`${n}\``).join(", ")} ${unsure.length === 1 ? "is" : "are"} set in lines ${from}-${to} only on some paths (inside a block or a loop) and named again after line ${to}: a new function could not always give ${unsure.length === 1 ? "it" : "them"} back. Choose lines that set ${unsure.length === 1 ? "it" : "them"} on every path, or lines that hold every use.`, show: numbered(lines, from, to), lookIn };
  }
  // In the order the function first names them: its parameters as it takes them, then the others.
  const firstNamed = (n: string) => {
    const word = new RegExp(`(?<![\\w.])${n}(?![\\w])`);
    const k = lines.slice(fn.line - 1, from - 1).findIndex((l) => word.test(codeOnly(l)));
    return k < 0 ? Infinity : k;
  };
  const passIn = [...setBefore].filter((n) => (used.has(n) && readBeforeSet(n)) || (giveBack.includes(n) && !surelySet(n))).sort((a, b) => firstNamed(a) - firstNamed(b));
  // In Python a name that may have no value yet cannot be passed: the call would fail where the function did not.
  const mayBeUnset = lang === "python" ? passIn.filter((n) => !sureBefore.has(n)) : [];
  if (mayBeUnset.length) {
    const where = mayBeUnset.map((n) => `\`${n}\`${maybeNames.has(n) ? ` (line ${maybeNames.get(n)})` : ""}`).join(", ");
    return { ok: false, why: `Lines ${from}-${to} need ${where}, which ${mayBeUnset.length === 1 ? "is" : "are"} set before them only inside a block or a loop: on a path that skips it, the call could not pass ${mayBeUnset.length === 1 ? "it" : "them"} in. Choose lines that also hold that set, or lines without that use.`, show: numbered(lines, from, to), lookIn };
  }
  // Read by the lines in a try's handler and set before them only in the try's body: whether it has a value there
  // depends on how far the body ran.
  const otherBranch = [...elsewhere].filter((n) => !setBefore.has(n) && used.has(n) && readBeforeSet(n));
  if (otherBranch.length) {
    return { ok: false, why: `Lines ${from}-${to} read ${otherBranch.map((n) => `\`${n}\``).join(", ")}, set before them only in the body of the try they handle: a call could not always pass ${otherBranch.length === 1 ? "it" : "them"} in. Choose lines without that use, or write this change by hand.`, show: numbered(lines, from, to), lookIn };
  }
  const usesSelf = lang === "python" ? !!self && part.some((l, i) => !skip.has(from + i) && new RegExp(`(?<![\\w.])${self}(?!\\w)`).test(codeOnly(l))) : part.some((l, i) => !skip.has(from + i) && /(?<![\w.$])this(?![\w$])/.test(codeOnly(l)));
  const awaits = part.some((l, i) => !skip.has(from + i) && /(?<![\w.])await\b/.test(codeOnly(l)));

  // How the new function is declared and called, after the function the lines are in, at its indentation.
  const classOf = decls.filter((d) => d.kind === "class" && d.line < fn.line && d.end >= fn.end).sort((a, b) => b.line - a.line)[0];
  const head = codeOnly(lines.slice(fn.line - 1, body - 1).join(" "));
  const decorators: string[] = [];
  for (let n = fn.line - 1; n >= 1 && /^\s*@/.test(lines[n - 1]!); n--) decorators.unshift(lines[n - 1]!.trim());
  const pad = " ".repeat(fn.indent);
  const unit = Math.max(1, (lines[body - 1] ? indentOf(lines[body - 1]!) : fn.indent + 4) - fn.indent);
  const inner = " ".repeat(fn.indent + unit);
  let declLine: string;
  let callee: string;
  let untyped: string[] = [];
  if (lang === "python") {
    const isAsync = /^\s*async\s+def\b/.test(head);
    if (awaits && !isAsync) return { ok: false, why: `Lines ${from}-${to} await, and \`${fn.name}\` is not async.`, lookIn };
    let args = passIn;
    let deco = "";
    if (classOf && self === "self") {
      args = ["self", ...passIn];
      callee = `self.${name}`;
    } else if (classOf && self === "cls") {
      args = ["cls", ...passIn];
      deco = `${pad}@classmethod\n`;
      callee = `cls.${name}`;
    } else if (classOf) {
      deco = `${pad}@staticmethod\n`;
      callee = `${classOf.name}.${name}`;
    } else callee = name;
    if (usesSelf && !classOf) return { ok: false, why: `Lines ${from}-${to} use ${self}, but \`${fn.name}\` is not a method of a class.`, lookIn };
    // Types the function the lines were in writes for the same names, where it writes any (comparison on tomlkit,
    // attempt 22: four new functions without types gave 12 new errors in the project's strict type check).
    const types = signatureTypes(lines, fn.line, sigEnd);
    if (types.typed) {
      const result = exits ? types.returns : !giveBack.length ? "None" : giveBack.length === 1 ? types.params.get(giveBack[0]!) : undefined;
      args = args.map((a) => (types.params.get(a) ? `${a}: ${types.params.get(a)}` : a));
      untyped = [...passIn.filter((n) => !types.params.get(n)), ...(result ? [] : giveBack.filter((n) => !passIn.includes(n)))];
      declLine = `${deco}${pad}${awaits ? "async " : ""}def ${name}(${args.join(", ")})${result ? ` -> ${result}` : ""}:`;
    } else declLine = `${deco}${pad}${awaits ? "async " : ""}def ${name}(${args.join(", ")}):`;
    callee = `${awaits ? "await " : ""}${callee}(${passIn.join(", ")})`;
  } else {
    const isStatic = /^\s*static\b/.test(head);
    const isMethod = !!classOf && !/^\s*(?:export\s+)?(?:async\s+)?function\b|=>/.test(head);
    if (usesSelf && (!isMethod || isStatic)) return { ok: false, why: `Lines ${from}-${to} use this, and \`${fn.name}\` is ${isStatic ? "a static method" : "not a method of a class"}: a new function would have another this.`, lookIn };
    if (awaits && !/\basync\b/.test(head)) return { ok: false, why: `Lines ${from}-${to} await, and \`${fn.name}\` is not async.`, lookIn };
    const asyncWord = awaits ? "async " : "";
    if (isMethod) {
      declLine = `${pad}${isStatic ? "static " : ""}${asyncWord}${name}(${passIn.join(", ")}) {`;
      callee = `${isStatic ? classOf!.name.split(".").pop() : "this"}.${name}`;
    } else {
      declLine = `${pad}${asyncWord}function ${name}(${passIn.join(", ")}) {`;
      callee = name;
    }
    callee = `${awaits ? "await " : ""}${callee}(${passIn.join(", ")})`;
  }

  // What is given back, and how the call sets it.
  const callPad = " ".repeat(base);
  let callLine: string;
  let giveLine: string | undefined;
  if (exits) callLine = `${callPad}return ${callee}${lang === "javascript" ? ";" : ""}`;
  else if (!giveBack.length) callLine = `${callPad}${callee}${lang === "javascript" ? ";" : ""}`;
  else if (lang === "python") {
    callLine = `${callPad}${giveBack.join(", ")} = ${callee}`;
    giveLine = `${inner}return ${giveBack.join(", ")}`;
  } else {
    // In JavaScript a name declared in the lines is declared again by the call; one declared before is set.
    const declaredIn = giveBack.filter((n) => !setBefore.has(n));
    if (declaredIn.length && declaredIn.length !== giveBack.length) {
      return { ok: false, why: `Of the names these lines give back, ${declaredIn.join(", ")} ${declaredIn.length === 1 ? "is" : "are"} declared in them and ${giveBack.filter((n) => setBefore.has(n)).join(", ")} before them: one call cannot both declare and set them. Declare them before line ${from} first, or choose other lines.`, lookIn };
    }
    // const when the lines declare every one of them with const.
    const declaredWith = (n: string) => new RegExp(`\\b(const|let|var)\\s+(?:[[{][^\\]}]*(?<![\\w$])${n}(?![\\w$])|${n}(?![\\w$]))`).exec(part.map(codeOnly).join("\n"))?.[1];
    const kw = declaredIn.length ? `${declaredIn.every((n) => declaredWith(n) === "const") ? "const" : "let"} ` : "";
    callLine = giveBack.length === 1 ? `${callPad}${kw}${giveBack[0]} = ${callee};` : `${callPad}${kw}[${giveBack.join(", ")}] = ${callee};`;
    giveLine = `${inner}return ${giveBack.length === 1 ? giveBack[0] : `[${giveBack.join(", ")}]`};`;
  }

  // The lines themselves, at the new function's body indentation. Lines inside a string over several lines keep
  // their spaces: they are the string's text.
  const shift = base - (fn.indent + unit);
  const moved = part.map((l, i) => {
    if (inString.has(from + i)) return l;
    if (!l.trim()) return "";
    const cut = Math.min(shift, indentOf(l));
    return shift >= 0 ? l.slice(cut) : `${" ".repeat(-shift)}${l}`;
  });
  const helper = [...declLine.split("\n"), ...moved, ...(giveLine ? [giveLine] : []), ...(lang === "javascript" ? [`${pad}}`] : [])];
  // One blank line between methods and two between top-level functions, as most style guides of both languages.
  const gap = lang === "python" && fn.indent === 0 ? 2 : 1;
  const tail = lines.slice(fn.end);
  // No blank line before the closing brace of a class.
  const blankAfter = tail.length && tail[0]!.trim() && !/^\s*[}\])]/.test(tail[0]!) ? Array(gap).fill("") : [];
  const insert = [...Array(gap).fill(""), ...helper, ...blankAfter];
  const edited = [...lines.slice(0, from - 1), callLine, ...lines.slice(to, fn.end), ...insert, ...tail];
  const removed = to - from + 1;
  const helperFrom = fn.end - removed + 1 + gap + 1 + (declLine.includes("\n") ? 1 : 0);
  return {
    ok: true,
    edited: edited.join("\n"),
    from,
    to,
    call: callLine.trim(),
    enclosing: fn.name,
    helperFrom,
    helperTo: helperFrom + helper.length - 1 - (declLine.includes("\n") ? 1 : 0),
    passIn,
    giveBack,
    delta: edited.length - lines.length,
    ...(untyped.length ? { untyped } : {}),
  };
}

/**
 * The types a Python function's signature (lines `line`-`end`) writes: for each parameter by name, and for what it
 * returns. `typed` when it writes any beyond self and cls. Read from the characters, brackets and strings counted.
 */
function signatureTypes(lines: readonly string[], line: number, end: number): { typed: boolean; params: Map<string, string>; returns?: string } {
  const text = lines.slice(line - 1, end).join("\n");
  const params = new Map<string, string>();
  const open = /\bdef\s+[A-Za-z_]\w*\s*(?:\[[^\]]*\]\s*)?\(/.exec(text);
  if (!open) return { typed: false, params };
  // The parameters' text up to the matching bracket, cut at commas outside brackets and strings.
  const pieces: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let cur = "";
  let k = open.index + open[0].length;
  for (; k < text.length; k++) {
    const c = text[k]!;
    if (quote) {
      cur += c;
      if (c === "\\") cur += text[++k] ?? "";
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "#") {
      while (k < text.length && text[k] !== "\n") k++;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) break;
      depth--;
    } else if (c === "," && depth === 0) {
      pieces.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  pieces.push(cur);
  // A parameter's type: what comes after its name and a colon, up to its default.
  const topLevel = (p: string, ch: string) => {
    let d = 0;
    let q: string | undefined;
    for (let i = 0; i < p.length; i++) {
      const c = p[i]!;
      if (q) {
        if (c === "\\") i++;
        else if (c === q) q = undefined;
      } else if (c === '"' || c === "'") q = c;
      else if ("([{".includes(c)) d++;
      else if (")]}".includes(c)) d--;
      else if (c === ch && d === 0 && !(ch === "=" && (p[i + 1] === "=" || "<>!=".includes(p[i - 1] ?? "")))) return i;
    }
    return -1;
  };
  for (const piece of pieces) {
    const m = /^\s*\*{0,2}\s*([A-Za-z_]\w*)/.exec(piece);
    if (!m || /^\s*\*/.test(piece)) continue;
    const rest = piece.slice(m[0].length);
    const colon = topLevel(rest, ":");
    if (colon < 0 || rest.slice(0, colon).trim()) continue;
    const eq = topLevel(rest, "=");
    const type = (eq < 0 ? rest.slice(colon + 1) : rest.slice(colon + 1, eq)).replace(/\s+/g, " ").trim();
    if (type) params.set(m[1]!, type);
  }
  const after = /^\s*->\s*(.+?)\s*:\s*(?:#.*)?$/s.exec(text.slice(k + 1));
  const returns = after?.[1]?.replace(/\s+/g, " ").trim() || undefined;
  const typed = !!returns || [...params.keys()].some((n) => n !== "self" && n !== "cls");
  return { typed, params, ...(returns ? { returns } : {}) };
}

/**
 * What extract_function would do with the lines of a task on a part of a function (`within`), as the file is now:
 * for the part's note (coordinator/targets.ts partNote). Undefined for a language it does not write.
 */
export function tryMove(t: Target, text: string): PartMove | undefined {
  if (!t.within || !t.name || !extractLanguage(t.path)) return undefined;
  const lines = text.split("\n");
  const decl = declarationsOf(text).find((d) => d.name === t.name && d.line >= t.within!.from && d.line <= t.within!.to);
  if (!decl) return undefined;
  const from = Math.max(t.from, firstStatement(lines, decl.line, decl.end, bracesGroupIn(t.path)) ?? decl.line + 1);
  if (from > t.to || t.to > lines.length) return undefined;
  // A name the file does not have, so that only the lines decide.
  let name = "_moved_lines";
  while (new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(text)) name += "_";
  const r = extractFunction(text, t.path, { from, to: t.to, first: lines[from - 1]!, last: lines[t.to - 1]!, name });
  if (r.ok) return { ok: true, from: r.from, to: r.to, call: r.call, passIn: r.passIn, giveBack: r.giveBack };
  return r.inside ? { ok: false, why: r.why, inside: { from: r.inside.from, to: r.inside.to, call: r.inside.call, passIn: r.inside.passIn, giveBack: r.inside.giveBack } } : { ok: false, why: r.why };
}
