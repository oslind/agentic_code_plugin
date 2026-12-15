/**
 * Changes a draft makes that a behaviour-preserving change never makes, found by rule for the review: lines that
 * can never run, and public functions whose parameters change.
 *
 * Comparison on tomlkit, attempt 24 (2026-12-15): a sub-agent moved the cache branch of
 * `Container._validate_out_of_order_table` into a helper by hand, and the method's last line
 * `OutOfOrderTableProxy.validate(self, current_idx)` ended up after the helper's `return`: outside parsing an
 * out-of-order table was no longer validated (attempt 12 lost the same line the same way). A fix-up changed
 * `DateTime.__new__` from twelve named parameters to `*args, **kwargs` "keeping the same behavior". No test caught
 * either, and both reviews accepted them. Both are read from the text, with no model call.
 */
import { CLAUSE, lineStates } from "../coordinator/targets";
import { safeFileName } from "../context/untrusted";

type Draft = { path: string; original: string | null; proposed: string };

const PYTHON = /\.pyi?$/i;
const SCRIPT = /\.(?:[cm]?[jt]sx?)$/i;

const indentOf = (l: string) => /^[ \t]*/.exec(l)![0].replace(/\t/g, "    ").length;

/** One line that comes after a return (or raise, throw) in the same block, so it never runs. */
interface Unreachable {
  line: number;
  text: string;
  exit: number;
  word: string;
}

/**
 * Lines of a Python or JavaScript file that come right after a `return`, `raise` or `throw` statement in the same
 * block: the next statement, indented as far as the exit, that does not go on with it (another branch or handler,
 * a closing bracket, a `case`). A function declared after a return in JavaScript is hoisted, so it is left out, and
 * in JavaScript only an exit that ends on its own line counts.
 */
export function unreachableLines(path: string, text: string): Unreachable[] {
  const py = PYTHON.test(path);
  if (!py && !SCRIPT.test(path)) return [];
  const lines = text.split("\n");
  const { free } = lineStates(lines, 1, lines.length, py);
  const exit = py ? /^(return|raise)\b/ : /^(return|throw)\b/;
  const out: Unreachable[] = [];
  for (let i = 1; i <= lines.length; i++) {
    const l = lines[i - 1]!;
    const word = exit.exec(l.trim())?.[1];
    if (!free.has(i) || !word) continue;
    // JavaScript: only an exit that ends on its own line. A template literal can hold lines of code-like text and
    // other templates, which the line reading does not follow.
    if (!py && !/;\s*(?:\/\/.*)?$/.test(l) && !/^\s*return\s*$/.test(l)) continue;
    // A Python line that ends with a backslash goes on; so does one whose brackets are still open (not free next).
    let n = i + 1;
    while (n <= lines.length && (!free.has(n) || !lines[n - 1]!.trim() || /^\s*(#|\/\/)/.test(lines[n - 1]!) || /\\\s*$/.test(lines[n - 2] ?? ""))) n++;
    if (n > lines.length) continue;
    const next = lines[n - 1]!;
    if (indentOf(next) !== indentOf(l)) continue;
    if (CLAUSE.test(next) || /^\s*[)\]}]/.test(next)) continue;
    if (!py && /^\s*(?:case\b|default\s*:|(?:export\s+)?(?:async\s+)?function\b)/.test(next)) continue;
    out.push({ line: n, text: next.trim(), exit: i, word });
  }
  return out;
}

/** For the review: lines the drafts put after a return in the same block, which the original ran. Problems by rule. */
export function unreachableProblems(changes: Draft[]): string[] {
  const out: string[] = [];
  for (const c of changes) {
    const before = new Set(c.original === null ? [] : unreachableLines(c.path, c.original).map((u) => u.text));
    for (const u of unreachableLines(c.path, c.proposed)) {
      if (before.has(u.text)) continue;
      const ran = c.original !== null && c.original.split("\n").some((l) => l.trim() === u.text);
      out.push(
        `${safeFileName(c.path)} line ${u.line} (\`${u.text.slice(0, 80)}\`) comes right after the \`${u.word}\` on line ${u.exit} in the same block, so it never runs.${ran ? " The original file runs this line: what it does is lost." : ""}`,
      );
      if (out.length >= 5) return out;
    }
  }
  return out;
}

/** A Python function or method of the public API, with its parameters as written. */
interface Signature {
  key: string;
  params: string;
}

/** The parameter list after `def name(` up to its closing bracket, over as many lines as it takes. */
function paramsFrom(lines: readonly string[], i: number, at: number): string | undefined {
  let depth = 0;
  let out = "";
  for (let n = i; n < lines.length && n < i + 60; n++) {
    const l = lines[n]!;
    for (let k = n === i ? at : 0; k < l.length; k++) {
      const c = l[k]!;
      if (c === "#") break;
      if (c === "(" || c === "[" || c === "{") depth++;
      if (c === ")" || c === "]" || c === "}") {
        depth--;
        if (depth === 0) return out.slice(1);
      }
      out += c;
    }
    out += " ";
  }
  return undefined;
}

/** Splits at the commas outside brackets. */
function topLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const c of text) {
    if (c === "(" || c === "[" || c === "{") depth++;
    if (c === ")" || c === "]" || c === "}") depth--;
    if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** A parameter as a caller sees it: its name with any `*` or `**`, and its default. Types are left out. */
function asCalled(param: string): string {
  const eq = (() => {
    let depth = 0;
    for (let k = 0; k < param.length; k++) {
      const c = param[k]!;
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      else if (c === "=" && depth === 0 && param[k + 1] !== "=" && param[k - 1] !== "=" && param[k - 1] !== "!" && param[k - 1] !== "<" && param[k - 1] !== ">") return k;
    }
    return -1;
  })();
  const head = (eq < 0 ? param : param.slice(0, eq)).split(":")[0]!.replace(/\s+/g, "");
  return eq < 0 ? head : `${head}=${param.slice(eq + 1).replace(/\s+/g, "")}`;
}

/**
 * The public functions and methods of a Python module with their parameters as a caller sees them: module-level
 * functions and methods of module-level classes whose names do not start with `_` (dunder methods count). A module
 * whose own name starts with `_` is private. Where a name has several definitions (overload stubs), the last one,
 * which has the body, is kept.
 */
export function publicSignatures(path: string, text: string): Map<string, Signature> {
  const out = new Map<string, Signature>();
  if (!PYTHON.test(path) || /(^|\/)_(?!_init__$)[^/]*$/.test(path.replace(/\.pyi?$/i, ""))) return out;
  const lines = text.split("\n");
  let cls: { name: string; indent: number } | undefined;
  let fn: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const ind = indentOf(l);
    if (cls && ind <= cls.indent) cls = undefined;
    if (fn !== undefined && ind <= fn) fn = undefined;
    const c = /^class\s+(\w+)/.exec(l);
    if (c) {
      cls = { name: c[1]!, indent: 0 };
      continue;
    }
    const d = /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/.exec(l);
    if (!d) continue;
    const name = d[2]!;
    const inClass = cls && ind > cls.indent && fn === undefined;
    const top = ind === 0;
    if (fn === undefined) fn = ind;
    if (!top && !inClass) continue;
    const owner = inClass ? cls!.name : undefined;
    const isPublic = (n: string) => !n.startsWith("_") || /^__\w+__$/.test(n);
    if (!isPublic(name) || (owner && owner.startsWith("_"))) continue;
    const params = paramsFrom(lines, i, l.indexOf("(", d[0].length - 1));
    if (params === undefined) continue;
    const key = owner ? `${owner}.${name}` : name;
    out.set(key, { key, params: topLevel(params).map(asCalled).join(", ") });
  }
  return out;
}

/**
 * For the review: public Python functions and methods whose parameters the drafts change or that they remove.
 * Hints by rule: the user may have asked for it, and the review reads the user's words.
 */
export function signatureHints(changes: Draft[]): string[] {
  const out: string[] = [];
  for (const c of changes) {
    if (c.original === null) continue;
    const before = publicSignatures(c.path, c.original);
    if (!before.size) continue;
    const after = publicSignatures(c.path, c.proposed);
    const file = safeFileName(c.path);
    for (const [key, sig] of before) {
      const now = after.get(key);
      if (!now) {
        out.push(`The drafts remove the public \`${key}\` from ${file}. Code that uses it breaks. A change that keeps the library's behaviour keeps it; unless the user's own words ask to remove it, ask to put it back.`);
      } else if (now.params !== sig.params) {
        out.push(
          `The drafts change the parameters of the public \`${key}\` in ${file}: (${sig.params.slice(0, 160)}) becomes (${now.params.slice(0, 160)}). A call made the old way (by a parameter's name, or relying on a default) can now fail or do something else. A change that keeps the library's behaviour keeps a public function's parameters; unless the user's own words ask for this, ask to restore them.`,
        );
      }
      if (out.length >= 5) return out;
    }
  }
  return out;
}
