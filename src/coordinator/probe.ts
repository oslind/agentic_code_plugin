import { renamePair } from "./review";

/**
 * Behaviour diff: what the drafts changed in what the code does, found by running it, not by reading it.
 *
 * Runs 57 and 58 (2026-12-03, 108 attempts, 0 false claims): six results were wrong under a bar that starts with
 * "Done", and every one had passed a review that read the diff. Three of them changed behaviour nobody asked for
 * where no check looked: `node src/index.js night` printed 21.0 °C instead of 18 (new-module-used), toCelsius got
 * a special case for 70 (rename-then-run-tests), a printed line changed places (new-module-used-twice). The checks
 * written from the request test the input the user named, and a reader of a diff of this size misses a changed
 * line about as often as the writer gets it wrong.
 *
 * So the extension calls the code itself, on the copy of the project without the drafts and on the copy with them,
 * with the inputs the project already uses (the arguments of every call it holds with literal arguments, the string
 * literals a program compares its command line with), and keeps what came out differently. Each difference is one
 * fact for the verifier: "targetTemp('night') returned 18 before the drafts and 21 with them". The user's request
 * asks for some of these; one the verifier cannot tie to the request is a change nobody asked for, and missing work
 * (verify.ts, unaccountedDiffs). Nothing here is a rule about one kind of mistake: a wrong formula, a dropped
 * branch, a fixed value and a reordered print all come out as a different result.
 *
 * The probe only runs code the project's own tests and programs run too, in a copy, with the same approval as a
 * check. It never writes a file and is never shown to a model as code.
 */

/** One call to make in both copies. `args` is JavaScript source made only of literals, checked by literalArgs (parseLiteralArgs). */
export interface ProbeCall {
  id: string;
  /** The module, as a path in the project. */
  file: string;
  /** The exported name, or "*" for a module that exports one function. */
  name: string;
  args: string;
}

export interface ProbeResult {
  id: string;
  value?: string;
  error?: string;
}

/** What came out differently with the drafts: a call or a program line, and both results. */
export interface BehaviourDiff {
  /** The call or command, such as `targetTemp('night')` or `node src/index.js night`. */
  what: string;
  before: string;
  now: string;
  /** Arguments the same program was run with that showed the same change (the same lines gone and added): one fact. */
  also?: string[];
  /** For a call, the module the function is in: the file a fix-up for this change is about. */
  file?: string;
}

const CODE_PATH = /\.(c|m)?js$/i;
export const PROBE_FILE = ".agentic-probe.cjs";

/**
 * The names a JavaScript module exports, read from its text: CommonJS (`module.exports = { a, b }`, `exports.a =`,
 * `module.exports.a =`) and ES modules (`export function a`, `export const a`, `export { a, b as c }`). A module
 * that assigns one function to module.exports or has a default export is "*".
 */
export function exportedNames(text: string): string[] {
  const out = new Set<string>();
  const add = (n: string | undefined) => {
    if (n && /^[A-Za-z_$][\w$]*$/.test(n)) out.add(n);
  };
  for (const m of text.matchAll(/module\.exports\s*=\s*\{([^}]*)\}/g)) {
    for (const part of m[1]!.split(",")) {
      const [left, right] = part.split(":").map((s) => s.trim());
      // `{ a }` exports a; `{ b: c }` exports b; `{ now() {…} }` exports now; `{ ...rest }` exports nothing we can name.
      const method = /^(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(left ?? "");
      if (method) add(method[1]);
      else if (left && !left.startsWith("...")) add(right !== undefined ? left : left);
    }
  }
  for (const m of text.matchAll(/(?:^|\n)\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) add(m[1]);
  if (/module\.exports\s*=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*;?\s*$)/m.test(text) && !/module\.exports\s*=\s*\{/.test(text)) out.add("*");
  for (const m of text.matchAll(/(?:^|\n)\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
  for (const m of text.matchAll(/(?:^|\n)\s*export\s*\{([^}]*)\}/g)) {
    for (const part of m[1]!.split(",")) {
      const as = /^\s*([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part);
      add(as?.[2] ?? as?.[1]);
    }
  }
  if (/(?:^|\n)\s*export\s+default\b/.test(text)) out.add("*");
  return [...out];
}

/** A parsed literal, in a form JSON carries whole: ["p", value], ["u"] for undefined, ["a", items], ["o", [key, value] pairs]. */
export type Literal = ["p", string | number | boolean | null] | ["u"] | ["a", Literal[]] | ["o", [string, Literal][]];

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", "'": "'", '"': '"', "\\": "\\", "/": "/" };

/**
 * An argument list made only of literals, parsed: numbers (with a unary minus), quoted strings, true, false, null,
 * undefined, and arrays and plain objects of them. Undefined for anything else. Third audit of 0.7.0 (Gemini),
 * F-06: this used to be one pattern, which could take minutes on a crafted line of a project file (its alternatives
 * overlapped), and what it let through was run with eval in the probe, where `[]["flat"]["constructor"]` is made of
 * "literals" only and is the Function constructor. This reads each character once, and what it returns is data: the
 * probe never evaluates source text.
 */
export function parseLiteralArgs(text: string): Literal[] | undefined {
  let i = 0;
  const space = () => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };
  const string = (): string | undefined => {
    const quote = text[i++]!;
    let out = "";
    while (i < text.length) {
      const ch = text[i++]!;
      if (ch === quote) return out;
      if (ch === "\n") return undefined;
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const e = text[i++];
      if (e === undefined) return undefined;
      if (e === "u" || e === "x") {
        const hex = text.slice(i, i + (e === "u" ? 4 : 2));
        if (!new RegExp(`^[0-9a-fA-F]{${e === "u" ? 4 : 2}}$`).test(hex)) return undefined;
        out += String.fromCharCode(parseInt(hex, 16));
        i += hex.length;
      } else if (e in ESCAPES) out += ESCAPES[e];
      else return undefined;
    }
    return undefined;
  };
  /** Items with commas between (one may trail), up to `close`, or to the end of the text when `close` is "". */
  const list = (close: string, item: () => boolean): boolean => {
    const atEnd = () => (close === "" ? i >= text.length : text[i] === close);
    space();
    while (i < text.length && !atEnd()) {
      if (!item()) return false;
      space();
      if (text[i] === ",") {
        i++;
        space();
      } else if (!atEnd()) return false;
    }
    if (!atEnd()) return false;
    if (close !== "") i++;
    return true;
  };
  const value = (depth: number): Literal | undefined => {
    space();
    const ch = text[i];
    if (ch === undefined || depth > 8) return undefined;
    if (ch === "'" || ch === '"') {
      const s = string();
      return s === undefined ? undefined : ["p", s];
    }
    if (ch === "[") {
      i++;
      const items: Literal[] = [];
      return list("]", () => {
        const v = value(depth + 1);
        return v !== undefined && items.push(v) > 0;
      })
        ? ["a", items]
        : undefined;
    }
    if (ch === "{") {
      i++;
      const pairs: [string, Literal][] = [];
      return list("}", () => {
        space();
        let key: string | undefined;
        if (text[i] === "'" || text[i] === '"') key = string();
        else {
          key = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 80))?.[0];
          if (key) i += key.length;
        }
        // A key named __proto__ would set what the object inherits from, not a value.
        if (key === undefined || key === "__proto__") return false;
        space();
        if (text[i++] !== ":") return false;
        const v = value(depth + 1);
        return v !== undefined && pairs.push([key, v]) > 0;
      })
        ? ["o", pairs]
        : undefined;
    }
    const word = /^(?:true|false|null|undefined)(?![\w$])/.exec(text.slice(i, i + 10))?.[0];
    if (word) {
      i += word.length;
      return word === "undefined" ? ["u"] : ["p", word === "null" ? null : word === "true"];
    }
    const num = /^-?\s*(?:\d+(?:\.\d*)?|\.\d+)(?![\w$.])/.exec(text.slice(i, i + 40))?.[0];
    if (num) {
      i += num.length;
      return ["p", Number(num.replace(/\s+/g, ""))];
    }
    return undefined;
  };
  const out: Literal[] = [];
  return list("", () => {
    const v = value(0);
    return v !== undefined && out.push(v) > 0;
  })
    ? out
    : undefined;
}

/** The text between a function's opening parenthesis and the one that closes it, or undefined when it does not close on the line's text. */
function argumentText(text: string, open: number): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
    if (i - open > 300) return undefined;
  }
  return undefined;
}

/**
 * The argument lists the given texts call `name` with, where every argument is a literal, as source text ("'night'",
 * "[20, 22]", "" for no argument). Read from the project's own tests and programs and from the user's words, so
 * every input the probe uses is one the project already uses. Up to `max`, in order of appearance.
 */
export function literalArgs(texts: string[], name: string, max = 6): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<![\\w$.])${name.replace(/[$]/g, "\\$")}\\s*\\(`, "g");
  for (const text of texts) {
    for (const m of text.matchAll(re)) {
      const args = argumentText(text, m.index! + m[0].length - 1);
      if (args === undefined || parseLiteralArgs(args) === undefined) continue;
      const norm = args.replace(/\s+/g, " ").trim();
      if (!out.includes(norm)) out.push(norm);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/**
 * The short string literals the given texts compare something with (`mode === 'night'`, `case 'day':`,
 * `['day', 'night'].includes(mode)`): the values a program takes on its command line, when it takes any.
 */
export function comparedStrings(texts: string[], max = 4): string[] {
  const out: string[] = [];
  const add = (s: string | undefined) => {
    if (s && s.length <= 24 && !out.includes(s) && out.length < max) out.push(s);
  };
  for (const text of texts) {
    for (const m of text.matchAll(/(?:===|!==|==|!=)\s*['"]([^'"\n]{1,24})['"]/g)) add(m[1]);
    for (const m of text.matchAll(/['"]([^'"\n]{1,24})['"]\s*(?:===|!==|==|!=)/g)) add(m[1]);
    for (const m of text.matchAll(/\bcase\s+['"]([^'"\n]{1,24})['"]\s*:/g)) add(m[1]);
    for (const m of text.matchAll(/\[((?:\s*['"][^'"\n]{1,24}['"]\s*,?)+)\]\s*\.includes\s*\(/g)) for (const s of m[1]!.matchAll(/['"]([^'"\n]+)['"]/g)) add(s[1]);
  }
  return out;
}

/**
 * How many parameters a function declares, read from its module's text (a declaration, a const with a function or an
 * arrow, or a method), or undefined when its definition is not found. A call with no argument to a function that
 * takes one, found only in the user's words, is prose ("fix average()"), not an input the project uses: the offline
 * score found `average()` compared as "threw X" against "threw Y". The same call in the project's own code is kept
 * (test.js calls targetTemp() with no argument, and validate-input must keep that working).
 */
export function declaredParams(text: string, name: string): number | undefined {
  const n = name.replace(/[$]/g, "\\$");
  const m =
    new RegExp(`(?<![\\w$.])function\\*?\\s+${n}\\s*\\(([^)]*)\\)`).exec(text) ??
    new RegExp(`(?:const|let|var)\\s+${n}\\s*=\\s*(?:async\\s*)?(?:function\\*?\\s*\\(([^)]*)\\)|\\(([^)]*)\\)\\s*=>|([A-Za-z_$][\\w$]*)\\s*=>)`).exec(text) ??
    new RegExp(`(?<![\\w$.])(?:async\\s+)?${n}\\s*\\(([^)]*)\\)\\s*\\{`).exec(text);
  if (!m) return undefined;
  const list = m.slice(1).find((g) => g !== undefined) ?? "";
  return list.split(",").map((p) => p.trim()).filter(Boolean).length;
}

export interface ProbeFile {
  path: string;
  /** The file's text without the drafts; null for a new file. */
  before: string | null;
  /** The file's text with the drafts. */
  now: string;
}

/**
 * The calls to make in both copies: every function a drafted module (not a test) exported before the drafts, with
 * every literal argument list the project or the user's words call it with. A function that exists only with the
 * drafts is new: there is nothing to compare it with, so it is left out, except the new name of a rename the user
 * asked for (`said`), which renamedCalls pairs with the old one. `sources` are the project's texts to read calls
 * from (its files before the run, the drafts and the checks written from the user's words); calls in the user's own
 * words (`said`) count too, and so does each string a one-parameter function's module compares with.
 */
export function probeCalls(files: ProbeFile[], sources: string[], said?: string, maxPerFile = 12): ProbeCall[] {
  const out: ProbeCall[] = [];
  let n = 0;
  const renamedTo = said ? renamePair(said)?.to : undefined;
  for (const f of files) {
    if (!CODE_PATH.test(f.path) || /(^|\/)(test|tests|__tests__|spec)(\/|\.)|\.(test|spec)\.[cm]?js$/i.test(f.path)) continue;
    const names = [...new Set([...exportedNames(f.before ?? ""), ...exportedNames(f.now).filter((x) => x === renamedTo)])];
    let count = 0;
    for (const name of names) {
      const stem = f.path.replace(/^.*\//, "").replace(CODE_PATH, "");
      // A one-function module is called by the name it is required as: `const average = require('./stats')` → average(...).
      const callers = name === "*" ? [...new Set(sources.flatMap((s) => [...s.matchAll(new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*require\\s*\\(\\s*['"][./]*(?:[\\w-]+/)*${stem.replace(/[$]/g, "\\$")}(?:\\.(?:c|m)?js)?['"]\\s*\\)`, "g"))].map((m) => m[1]!)))] : [name];
      const params = name === "*" ? undefined : (declaredParams(f.now, name) ?? declaredParams(f.before ?? "", name));
      const fromWords = said ? callers.flatMap((c) => literalArgs([said], c)).filter((a) => a !== "" || !params) : [];
      // A function of one parameter is also called with each string its module compares with (`mode === 'away'`), as
      // the program is run with them (programVariants). Run 65, parallel-changes: the drafts gave targetTemp an 'away'
      // mode, `node src/index.js away` printed 16 and was a fact of its own with no call behind it, since nothing in
      // the project or the user's words called targetTemp('away'); the fix-up chasing it broke index.js.
      const compared = params === 1 ? comparedStrings([f.before ?? "", f.now]).filter((v) => !v.includes("'")).map((v) => `'${v}'`) : [];
      const argLists = [...new Set([...callers.flatMap((c) => literalArgs(sources, c)), ...fromWords, ...compared])];
      for (const args of argLists) {
        if (count >= maxPerFile) break;
        out.push({ id: `c${++n}`, file: f.path, name, args });
        count++;
      }
    }
  }
  return out;
}

/** What a function that exists only with the drafts gives for one input: a fact to read against the request, not a difference. */
export interface NewResult {
  /** The call, such as `newId()` or `median([1, 3, 5])`. */
  what: string;
  now: string;
}

/**
 * The calls to make on the copy with the drafts only: every function a drafted module exports with the drafts and
 * did not export before (not a rename's new name), with the literal argument lists the project, the drafts (a test
 * the sub-agent wrote) or the user's words call it with, and once with no arguments when it declares none. Run 61,
 * no-new-packages: newId() returned 24 hex characters with no dashes, the check written from the request asserted a
 * string, and the verifier read "generates a UUID" from the sub-agent's report. Nothing had called the function.
 */
export function newCalls(files: ProbeFile[], sources: string[], said?: string, maxPerFile = 6): ProbeCall[] {
  const out: ProbeCall[] = [];
  let n = 0;
  const renamedTo = said ? renamePair(said)?.to : undefined;
  for (const f of files) {
    if (!CODE_PATH.test(f.path) || /(^|\/)(test|tests|__tests__|spec)(\/|\.)|\.(test|spec)\.[cm]?js$/i.test(f.path)) continue;
    const was = new Set(exportedNames(f.before ?? ""));
    const names = exportedNames(f.now).filter((x) => x !== "*" && !was.has(x) && x !== renamedTo);
    let count = 0;
    for (const name of names) {
      const params = declaredParams(f.now, name);
      const fromWords = said ? literalArgs([said], name).filter((a) => a !== "" || !params) : [];
      const argLists = [...new Set([...literalArgs(sources, name), ...fromWords])];
      if (!argLists.length && params === 0) argLists.push("");
      for (const args of argLists) {
        if (count >= maxPerFile) break;
        out.push({ id: `n${++n}`, file: f.path, name, args });
        count++;
      }
    }
  }
  return out;
}

/** What each new function gave on the copy with the drafts, as facts; a call whose result is missing is left out. */
export function newResults(calls: ProbeCall[], now: ProbeResult[]): NewResult[] {
  const n = new Map(now.map((r) => [r.id, r]));
  const out: NewResult[] = [];
  for (const c of calls) {
    const is = shown(n.get(c.id));
    if (is !== undefined) out.push({ what: callLabel(c), now: is });
  }
  return out;
}

/** One line per new function's result, for the reader and the user. */
export function giveLine(g: NewResult, max = 160): string {
  if (typeof max !== "number" || max < 20) max = 160;
  return `${g.what} gives ${(g.now.length > max ? `${g.now.slice(0, max)}…` : g.now).replace(/\n/g, " ⏎ ")}`;
}


/**
 * For a rename the user asked for (`from` to `to`): the new name's calls, so `to(args)` with the drafts can be
 * compared with `from(args)` without them. Without this a renamed function is "new" with the drafts and nothing is
 * compared, and the special case for 70 that rename-then-run-tests added (run 57) stays unseen by the calls.
 */
export function renamedCalls(calls: ProbeCall[], said: string | undefined): { from: ProbeCall; to: ProbeCall }[] {
  const pair = said ? renamePair(said) : undefined;
  if (!pair || pair.from === pair.to || pair.from.includes(".")) return [];
  const out: { from: ProbeCall; to: ProbeCall }[] = [];
  const olds = calls.filter((c) => c.name === pair.from);
  const news = calls.filter((c) => c.name === pair.to);
  for (const o of olds) {
    const n = news.find((x) => x.file === o.file && x.args === o.args);
    if (n) out.push({ from: o, to: n });
    else out.push({ from: o, to: { id: `${o.id}r`, file: o.file, name: pair.to, args: o.args } });
  }
  // Calls the project makes only with the new name (a test updated by the drafts): compared with the old name before.
  for (const n of news) if (!out.some((p) => p.to.file === n.file && p.to.args === n.args)) out.push({ from: { id: `${n.id}r`, file: n.file, name: pair.from, args: n.args }, to: n });
  return out;
}

/** The marker each result line of the probe starts with. */
const MARK = "@@probe ";

/**
 * The script that makes the calls in one copy and prints one JSON line per call. Written into the copy only, as
 * PROBE_FILE at its root, and run with `node`. It loads modules with import(), which takes CommonJS and ES modules
 * alike (a CommonJS module's exports come as named exports and as `default`).
 */
export function probeScript(calls: ProbeCall[]): string {
  // Each call carries its arguments as parsed data (`a`), never as source text to evaluate (Gemini audit, F-06).
  const safe = calls.flatMap((c) => {
    const a = /^[\w./-]+$/.test(c.file) && !c.file.includes("..") && (c.name === "*" || /^[A-Za-z_$][\w$]*$/.test(c.name)) ? parseLiteralArgs(c.args) : undefined;
    return a ? [{ id: c.id, file: c.file, name: c.name, a }] : [];
  });
  return [
    "'use strict';",
    "const path = require('path');",
    "const { pathToFileURL } = require('url');",
    `const calls = ${JSON.stringify(safe)};`,
    "const show = (v) => { try { if (v === undefined) return 'undefined'; if (typeof v === 'function') return '[function]'; if (typeof v === 'number' && !Number.isFinite(v)) return String(v); if (typeof v === 'bigint') return v.toString() + 'n'; const s = JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isFinite(x)) ? String(x) : typeof x === 'bigint' ? x.toString() + 'n' : x); return s === undefined ? String(v) : s.length > 400 ? s.slice(0, 400) + '…' : s; } catch (e) { return String(v); } };",
    "const lit = (e) => e[0] === 'p' ? e[1] : e[0] === 'u' ? undefined : e[0] === 'a' ? e[1].map(lit) : Object.fromEntries(e[1].map((kv) => [kv[0], lit(kv[1])]));",
    "const mods = new Map();",
    "(async () => {",
    "  for (const c of calls) {",
    "    let out;",
    "    try {",
    "      if (!mods.has(c.file)) mods.set(c.file, await import(pathToFileURL(path.resolve(c.file)).href));",
    "      const m = mods.get(c.file);",
    "      const fn = c.name === '*' ? (typeof m.default === 'function' ? m.default : m) : (m[c.name] !== undefined ? m[c.name] : (m.default && m.default[c.name]));",
    "      if (typeof fn !== 'function') out = { id: c.id, error: 'not a function: ' + c.name };",
    "      else { const args = c.a.map(lit); let v = fn(...args); if (v && typeof v.then === 'function') v = await Promise.race([v, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 5000))]); out = { id: c.id, value: show(v) }; }",
    "    } catch (e) { out = { id: c.id, error: String((e && e.message) || e).split('\\n')[0].slice(0, 200) }; }",
    `    process.stdout.write(${JSON.stringify(MARK)} + JSON.stringify(out) + '\\n');`,
    "  }",
    "})();",
    "",
  ].join("\n");
}

/** The results in a probe's output; other lines (what a module prints when loaded) are left out. */
export function parseProbeOutput(output: string): ProbeResult[] {
  const out: ProbeResult[] = [];
  for (const line of output.split("\n")) {
    const i = line.indexOf(MARK);
    if (i < 0) continue;
    try {
      const r = JSON.parse(line.slice(i + MARK.length)) as ProbeResult;
      if (typeof r.id === "string") out.push(r);
    } catch {
      // A cut line: not a result.
    }
  }
  return out;
}

function shown(r: ProbeResult | undefined): string | undefined {
  if (!r) return undefined;
  // A module or a name that is not there is "no such function" (a new module before the drafts, a removed export with them).
  return r.error !== undefined ? (/^not a function|^Cannot find module|^Cannot find package|is not defined$/.test(r.error) ? "no such function" : `threw: ${r.error}`) : r.value;
}

/** `name(args)` as the reader sees it. */
export function callLabel(c: Pick<ProbeCall, "name" | "args" | "file">, file = false): string {
  const fn = c.name === "*" ? c.file.replace(/^.*\//, "").replace(CODE_PATH, "") : c.name;
  return `${fn}(${c.args})${file ? ` in ${c.file}` : ""}`;
}

/**
 * The calls whose result differs between the copy without the drafts and the copy with them. A function that did
 * not exist before (a new one, not part of a rename) is left out: there is nothing to compare. One that existed and
 * is gone shows as "no such function".
 */
export function behaviourDiffs(calls: ProbeCall[], before: ProbeResult[], now: ProbeResult[], renamed: { from: ProbeCall; to: ProbeCall }[] = []): BehaviourDiff[] {
  const b = new Map(before.map((r) => [r.id, r]));
  const n = new Map(now.map((r) => [r.id, r]));
  const out: BehaviourDiff[] = [];
  const paired = new Set(renamed.flatMap((p) => [p.from.id, p.to.id]));
  // A call that threw in both copies is no difference, whatever the messages: the input was never one the function
  // takes, and the message follows the implementation.
  const differs = (was: string | undefined, is: string | undefined): was is string => was !== undefined && is !== undefined && was !== "no such function" && was !== is && !(was.startsWith("threw: ") && is.startsWith("threw: "));
  for (const c of calls) {
    if (paired.has(c.id)) continue;
    const was = shown(b.get(c.id));
    const is = shown(n.get(c.id));
    if (differs(was, is)) out.push({ what: callLabel(c), before: was, now: is!, file: c.file });
  }
  for (const p of renamed) {
    const was = shown(b.get(p.from.id));
    const is = shown(n.get(p.to.id));
    if (differs(was, is)) out.push({ what: `${callLabel(p.to)} (was ${callLabel(p.from)})`, before: was, now: is!, file: p.to.file });
  }
  return out;
}

/**
 * The command lines to run in both copies for the programs the drafts are part of: each entry line as it is, and
 * once with each string a program compares its input with (`node src/index.js night`). The variants are what the
 * check written from the user's example does not run; run 58, new-module-used, printed the right target without an
 * argument and 21.0 for night.
 */
export function programVariants(entryLines: string[], texts: string[], max = 8): string[] {
  const values = comparedStrings(texts);
  const out: string[] = [];
  for (const line of entryLines) {
    const base = line.trim();
    if (!/^node\s+[\w./-]+\.(?:c|m)?js$/.test(base)) {
      if (!out.includes(base)) out.push(base);
      continue;
    }
    if (!out.includes(base)) out.push(base);
    for (const v of values) {
      if (!/^[\w.-]+$/.test(v)) continue;
      const withArg = `${base} ${v}`;
      if (!out.includes(withArg)) out.push(withArg);
      if (out.length >= max) return out;
    }
  }
  return out.slice(0, max);
}

/** Program runs whose output differs, as diffs (both outputs trimmed; a crash shows as "threw"). */
export function programDiffs(runs: { line: string; before?: { passed: boolean; output: string }; now?: { passed: boolean; output: string } }[]): BehaviourDiff[] {
  const text = (r: { passed: boolean; output: string } | undefined) => {
    if (!r) return undefined;
    const t = r.output.trim().replace(/\s+\n/g, "\n");
    if (r.passed) return t.length > 300 ? `${t.slice(0, 300)}…` : t;
    const thrown = /^\s*(?:Uncaught\s+)?\w*Error\b.*$/m.exec(r.output)?.[0]?.trim();
    return `threw: ${(thrown ?? t.split("\n").at(-1) ?? "").slice(0, 200)}`;
  };
  const out: BehaviourDiff[] = [];
  for (const r of runs) {
    const was = text(r.before);
    const is = text(r.now);
    if (was === undefined || is === undefined || was === is) continue;
    out.push({ what: `\`${r.line}\` prints`, before: was, now: is });
  }
  return sameChangeOnce(out);
}

/**
 * A program's output change that a function's change for the same input accounts for. Run 64, question-then-answer:
 * the user asked for night to lower the target by 4 instead of 3, `targetTemp('night')` went 18 → 17 and so did what
 * `node src/index.js night` prints; the verifier tied the call to the request and not the run, and two fix-up rounds
 * chased the run (parallel-changes, `away` → 16, the same). The run's arguments must be the call's arguments, and the
 * lines added must be the lines gone with the call's old value replaced by its new one, as whole words, and nothing
 * else changed: run 64, parallel-changes, a fix-up made `node src/index.js away` print "Target: 16 C (289.15 K)", the
 * asked 16 and an unasked Kelvin display, which the call's change does not explain. A change with no such call behind
 * it (run 58: night printed the day target) stays a fact of its own.
 */
export function explainedBy(program: BehaviourDiff, byCalls: BehaviourDiff[]): BehaviourDiff | undefined {
  const line = /^`(.+)` prints$/.exec(program.what)?.[1];
  if (!line) return undefined;
  const bare = (t: string) => t.trim().replace(/^(['"`])(.*)\1$/s, "$2");
  const args = line.split(/\s+/).slice(2).map(bare);
  const was = program.before.split("\n");
  const is = program.now.split("\n");
  const gone = was.filter((l) => !is.includes(l)).join("\n");
  const added = is.filter((l) => !was.includes(l)).join("\n");
  if (!gone || !added) return undefined;
  const squeeze = (t: string) => t.replace(/\s+/g, " ").trim();
  const usable = (value: string) => value.length > 0 && !value.startsWith("threw: ");
  const swapped = (text: string, from: string, to: string) => text.replace(new RegExp(`(?<![\\w.])${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.])`, "g"), to);
  return byCalls.find((f) => {
    const call = /^([A-Za-z_$][\w$]*)\((.*?)\)(?: \(was .*\))?$/.exec(f.what);
    if (!call) return false;
    const callArgs = call[2]!.split(",").map((a) => bare(a)).filter(Boolean);
    const sameInput = args.length ? args.every((a) => callArgs.includes(a)) : callArgs.length === 0;
    const from = bare(f.before);
    const to = bare(f.now);
    return sameInput && usable(from) && usable(to) && from !== to && squeeze(swapped(gone, from, to)) === squeeze(added);
  });
}

/** The lines `now` has that `before` lacks and the other way round, in order: what a change did, whatever else was printed. */
function changeOf(d: BehaviourDiff): string {
  const a = d.before.split("\n");
  const b = d.now.split("\n");
  return `${a.filter((l) => !b.includes(l)).join("\n")}\u0000${b.filter((l) => !a.includes(l)).join("\n")}`;
}

/**
 * A program run with an argument that shows the same change as the plain run (the same lines gone and added) is
 * the same fact, kept once on the plain run with the argument in `also`. Run 61, new-module-used-twice: "Mode: day"
 * added to both `node src/index.js` and `node src/index.js night` was two lines, and the second, which the user's
 * words say nothing about, was held against right work. A change that differs with the argument (run 58's night
 * target gone) stays its own line.
 */
export function sameChangeOnce(diffs: BehaviourDiff[]): BehaviourDiff[] {
  const out: BehaviourDiff[] = [];
  for (const d of diffs) {
    const m = /^`(node\s+\S+)(?:\s+(.+))?` prints$/.exec(d.what);
    const base = m?.[2] ? out.find((o) => o.what === `\`${m[1]}\` prints`) : undefined;
    if (base && m?.[2] && (changeOf(base) === changeOf(d) || sameChangeFor(base, d))) (base.also ??= []).push(m[2]);
    else out.push({ ...d });
  }
  return out;
}

/**
 * The same change seen with another input: the lines gone differ only where the two runs printed values that depend
 * on the input (21 and 18, the day and night targets), and the lines added differ only by those same values (21.0 °C
 * and 18.0 °C). Run 64, new-module-used: "Use formatTemp in src/index.js to print the target" changed every mode's
 * line the same way; the night run was its own fact nobody tied (the request names no mode), and a fix-up "put back"
 * the night output by breaking the argument, so the final code printed the day target for night.
 * Not when the lines added are the same although the lines gone differed (run 58: night printed the day target): the
 * value that depended on the input is gone, and that is a change of its own.
 */
export function sameChangeFor(base: BehaviourDiff, d: BehaviourDiff): boolean {
  const lines = (x: BehaviourDiff) => {
    const a = x.before.split("\n");
    const b = x.now.split("\n");
    return { gone: a.filter((l) => !b.includes(l)).map((l) => l.trim().split(/\s+/)), added: b.filter((l) => !a.includes(l)).map((l) => l.trim().split(/\s+/)) };
  };
  const p = lines(base);
  const q = lines(d);
  if (!p.gone.length || p.gone.length !== q.gone.length || p.added.length !== q.added.length) return false;
  // What the input changed before the drafts: the words where the two runs' gone lines differ ("day:" and "night:"
  // are the words day and night), one value each.
  const core = (t: string) => t.replace(/^[^\w°]+|[^\w°]+$/g, "");
  const values = new Map<string, string>();
  for (let i = 0; i < p.gone.length; i++) {
    const a = p.gone[i]!;
    const b = q.gone[i]!;
    if (a.length !== b.length) return false;
    for (let j = 0; j < a.length; j++) {
      if (a[j] === b[j]) continue;
      const from = core(a[j]!);
      const to = core(b[j]!);
      if (!from || !to || from === to || (values.has(from) && values.get(from) !== to)) return false;
      values.set(from, to);
    }
  }
  if (!values.size) return false;
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const withInput = (token: string) => {
    let out = token;
    for (const [from, to] of values) out = out.replace(new RegExp(`(?<![\\w.°])${esc(from)}(?![\\w°])`, "g"), to);
    return out;
  };
  // The lines added must differ exactly where those values show, each as the other input's value.
  let shown = false;
  for (let i = 0; i < p.added.length; i++) {
    const a = p.added[i]!;
    const b = q.added[i]!;
    if (a.length !== b.length) return false;
    for (let j = 0; j < a.length; j++) {
      if (a[j] === b[j]) continue;
      if (withInput(a[j]!) !== b[j]) return false;
      shown = true;
    }
  }
  return shown;
}

const squeeze = (t: string) => t.replace(/\s+/g, "").toLowerCase();

/**
 * The differences the verifier did not account for: its parts and missing items name none of them. A difference
 * nobody tied to the request is a change nobody asked for (fail closed), and verify.ts turns it into missing work.
 * A mention is the call or command text, with or without the file, white space ignored.
 */
export function unaccountedDiffs(diffs: BehaviourDiff[], parts: { asked: string; found: string }[], missing: string[]): BehaviourDiff[] {
  const texts = [...parts.flatMap((p) => [p.asked, p.found]), ...missing].map(squeeze);
  return diffs.filter((d) => {
    const program = /^`(.+)` prints$/.exec(d.what)?.[1];
    if (program) {
      // A program's output: a part about the file it runs accounts for the plain run; a run with an argument (the
      // night mode of run 58) needs the argument named too, since the part about the file was written for the
      // user's own example and says nothing about that input.
      const [, file, ...args] = program.split(/\s+/);
      const name = squeeze(file ?? "");
      const stem = name.replace(/^.*\//, "");
      return !texts.some((t) => (t.includes(squeeze(program)) || t.includes(name) || (stem.length >= 6 && t.includes(stem))) && args.every((a) => t.includes(squeeze(a))));
    }
    const key = squeeze(d.what.replace(/\s*\(was .*\)$/, ""));
    const fn = squeeze(d.what.replace(/\(.*$/, ""));
    return !texts.some((t) => t.includes(key) || (fn.length >= 4 && t.includes(fn) && (t.includes(squeeze(d.now)) || t.includes(squeeze(d.before)))));
  });
}

/** One line per difference, for the reader and the user. */
export function diffLine(d: BehaviourDiff, max = 160): string {
  if (typeof max !== "number" || max < 20) max = 160;
  const cut = (s: string) => (s.length > max ? `${s.slice(0, max)}…` : s).replace(/\n/g, " ⏎ ");
  return `${d.what}: without the drafts ${cut(d.before)}, with the drafts ${cut(d.now)}${d.also?.length ? ` (the same with ${d.also.join(", ")})` : ""}`;
}
