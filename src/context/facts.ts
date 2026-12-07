/**
 * Facts about a project's code that the extension measures itself, with no model: how long each file is, which
 * functions and classes it defines and how long each is, and which of the project's other files it uses.
 *
 * Comparison on tomlkit, 2026-12-07 (qwen3:8b at 8k): four researchers read 12% of the package, never opened its
 * largest file, and every change that was planned rested on a statement about the code that was false. A model
 * that cannot read all the code can still be told what is in it: these numbers are counted, never guessed, and
 * every prompt that gets them says so.
 */
import { ProjectFiles } from "../tools/sandbox";
import { isSecretPath } from "../tools/policy";

export interface Declaration {
  /** The name with the classes and functions it sits in, such as "Parser._parse_value". */
  name: string;
  kind: "class" | "function";
  /** First and last line, counted from 1. */
  line: number;
  end: number;
  /** How far in the declaration starts: 0 for the top level of the file. */
  indent: number;
}

export interface FileFacts {
  path: string;
  lines: number;
  chars: number;
  declarations: Declaration[];
  /** The project's own files this file imports, by path. */
  uses: string[];
}

export interface ProjectFacts {
  files: FileFacts[];
  /** Why not every code file was measured, in plain words; undefined when all of them were. */
  incomplete?: string;
}

/** The file types measured: source code a model is asked to read and change. */
export const CODE_FILE = /\.(c|m)?[jt]sx?$|\.py$|\.rb$|\.go$|\.rs$|\.java$|\.kt$|\.cs$|\.php$|\.swift$|\.c$|\.cc$|\.cpp$|\.h$|\.hpp$/i;
/** Folders that hold other people's code or build output. */
export const NOT_PROJECT_CODE = /(^|\/)(node_modules|\.git|dist|out|build|coverage|vendor|\.venv|venv|__pycache__|\.tox|\.mypy_cache|\.pytest_cache)\//;
/** Most code files measured, and most bytes read for it. */
export const FACTS_MAX_FILES = 5000;
const FACTS_MAX_BYTES = 64 * 1024 * 1024;

const NOT_A_NAME = new Set(["if", "for", "while", "switch", "catch", "return", "else", "function", "do", "try", "with", "await", "new", "typeof", "super", "constructor"]);

/** The name and kind a line declares, if it declares a function or a class. */
function declared(line: string): { name: string; kind: Declaration["kind"] } | undefined {
  const text = line.trim();
  let m: RegExpExecArray | null;
  if ((m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(text))) return { name: m[1]!, kind: "function" };
  if ((m = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:public\s+|private\s+|final\s+|static\s+)*class\s+([A-Za-z_$][\w$]*)/.exec(text))) return { name: m[1]!, kind: "class" };
  if ((m = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*[(<]/.exec(text))) return { name: m[1]!, kind: "function" };
  if ((m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.exec(text))) return { name: m[1]!, kind: "function" };
  if ((m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)\s*[(<]/.exec(text))) return { name: m[1]!, kind: "function" };
  if ((m = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*[([]/.exec(text))) return { name: m[1]!, kind: "function" };
  // A method in a class body of a brace language: "name(args) {" or "async name(args): Type {".
  if (/^\s/.test(line) && (m = /^(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*([A-Za-z_$#][\w$]*)\s*(?:<[^>()]*>)?\([^)]*\)\s*(?::\s*[^{;=]+)?\{\s*$/.exec(text)) && !NOT_A_NAME.has(m[1]!)) {
    return { name: m[1]!, kind: "function" };
  }
  return undefined;
}

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].replace(/\t/g, "    ").length;

/**
 * Every function and class a file declares, at any depth, with the lines it covers. A declaration ends before the
 * next line that is indented no deeper than its first line; a line at the same depth that only closes a bracket
 * ("}", ")", "):") still belongs to it. Counted from the layout, so code that is not indented is not measured well:
 * such a declaration is given one line, never a made-up length.
 */
export function declarationsOf(text: string): Declaration[] {
  const lines = text.split("\n");
  const out: Declaration[] = [];
  const open: Declaration[] = [];
  let lastCode = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const indent = indentOf(line);
    const closes = /^[)\]}]/.test(line.trim());
    while (open.length && (indent < open[open.length - 1]!.indent || (indent === open[open.length - 1]!.indent && !closes))) {
      open.pop()!.end = lastCode;
    }
    if (closes && open.length && indent === open[open.length - 1]!.indent) {
      lastCode = i + 1;
      // "}" ends a block; "):" or ") {" only ends the signature, and the body follows.
      if (/^[)\]}]+[;,]?\s*$/.test(line.trim()) && line.trim().startsWith("}")) open.pop()!.end = i + 1;
      continue;
    }
    const d = declared(line);
    if (d) {
      const parent = open[open.length - 1];
      const decl: Declaration = { name: parent ? `${parent.name}.${d.name}` : d.name, kind: d.kind, line: i + 1, end: i + 1, indent };
      out.push(decl);
      open.push(decl);
    }
    lastCode = i + 1;
  }
  for (const d of open) d.end = Math.max(d.end, lastCode);
  return out;
}

const JS_ENDINGS = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"];

function join(dir: string, rel: string): string | undefined {
  const parts = dir ? dir.split("/") : [];
  for (const p of rel.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else parts.push(p);
  }
  return parts.join("/");
}

/** The project's own files a file imports: Python "import" and "from … import", and relative imports of JavaScript and TypeScript. */
export function usesOf(path: string, text: string, projectFiles: ReadonlySet<string>): string[] {
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const found = new Set<string>();
  const add = (p: string | undefined) => {
    if (p && p !== path && projectFiles.has(p)) found.add(p);
  };
  if (/\.py$/i.test(path)) {
    // "a.b" is a/b.py or a/b/__init__.py, from the project root or from a folder the file sits in (a src/ layout).
    const roots = ["", ...dir.split("/").map((_, i, all) => all.slice(0, i + 1).join("/")).filter(Boolean)];
    const module = (name: string, from: string[]) => {
      const rel = name.replace(/\./g, "/");
      for (const r of from) {
        const base = r ? `${r}/${rel}` : rel;
        if (projectFiles.has(`${base}.py`)) return `${base}.py`;
        if (projectFiles.has(`${base}/__init__.py`)) return `${base}/__init__.py`;
      }
      return undefined;
    };
    for (const m of text.matchAll(/^[ \t]*(?:from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+([^\n#]+)|import[ \t]+([^\n#]+))/gm)) {
      if (m[4]) {
        for (const name of m[4].split(",")) add(module(name.trim().split(/\s+as\s+/)[0]!.trim(), roots));
        continue;
      }
      const dots = m[1]!.length;
      let from = roots;
      if (dots) {
        const up = join(dir, "../".repeat(dots - 1));
        if (up === undefined) continue;
        from = [up];
      }
      const base = m[2]!;
      if (base) add(module(base, from));
      // "from pkg import items" can name a file of the package.
      for (const name of m[3]!.replace(/[()]/g, "").split(",")) {
        const n = name.trim().split(/\s+as\s+/)[0]!.trim();
        if (/^\w+$/.test(n)) add(module(base ? `${base}.${n}` : n, from));
      }
    }
  } else if (/\.(c|m)?[jt]sx?$/i.test(path)) {
    for (const m of text.matchAll(/(?:from\s+|require\(\s*|import\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = join(dir, m[1]!);
      if (base === undefined) continue;
      for (const end of JS_ENDINGS) {
        // "./a.js" in TypeScript source means a.ts.
        const p = `${base}${end}`;
        if (projectFiles.has(p)) {
          add(p);
          break;
        }
        const ts = end === "" && /\.js$/.test(base) ? base.replace(/\.js$/, ".ts") : undefined;
        if (ts && projectFiles.has(ts)) {
          add(ts);
          break;
        }
      }
    }
  }
  return [...found].sort();
}

export function measureFile(path: string, text: string, projectFiles: ReadonlySet<string>): FileFacts {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return { path, lines: text.length ? body.split("\n").length : 0, chars: text.length, declarations: declarationsOf(text), uses: usesOf(path, text, projectFiles) };
}

/** True for a path that holds tests, by where it is: such files are read after the code they test. */
export function isTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec|specs|e2e)\//i.test(path) || /(^|\/)(test_[^/]+|[^/]+[._-](test|spec)\.[^/]+|conftest\.py)$/i.test(path);
}

/**
 * Measures every code file of the project (or of `only`), and hands back each file's text so a caller that reads
 * the code next does not read it twice. Workspace-only: it reads through the project's own file view. Secret files
 * are never read. Whatever could not be measured is said in `incomplete`.
 */
export async function measureProject(
  files: Pick<ProjectFiles, "readFile" | "listFiles">,
  only?: (path: string) => boolean,
): Promise<{ facts: ProjectFacts; texts: Map<string, string> }> {
  const reasons: string[] = [];
  let listed: string[];
  const skipped: string[] = [];
  try {
    listed = await files.listFiles("**", FACTS_MAX_FILES + 1, (rel) => skipped.push(rel));
  } catch (err) {
    return { facts: { files: [], incomplete: `the project's files could not be listed (${(err as Error).message})` }, texts: new Map() };
  }
  if (listed.length > FACTS_MAX_FILES) reasons.push(`the project has more than ${FACTS_MAX_FILES} files, and only the first ${FACTS_MAX_FILES} were looked at`);
  if (skipped.length) reasons.push(`${skipped.length} linked file(s) or folder(s) could not be followed`);
  const all = new Set(listed.slice(0, FACTS_MAX_FILES));
  const code = [...all].filter((p) => CODE_FILE.test(p) && !NOT_PROJECT_CODE.test(p) && !isSecretPath(p) && (!only || only(p))).sort();
  const texts = new Map<string, string>();
  const out: FileFacts[] = [];
  const unread: string[] = [];
  let bytes = 0;
  for (const [i, p] of code.entries()) {
    if (bytes > FACTS_MAX_BYTES) {
      reasons.push(`measuring stopped after ${i} of ${code.length} code files (over ${FACTS_MAX_BYTES / (1024 * 1024)} MB read)`);
      break;
    }
    const text = await files.readFile(p, 1024 * 1024).catch(() => undefined);
    if (text === undefined) {
      unread.push(p);
      continue;
    }
    bytes += text.length;
    texts.set(p, text);
    out.push(measureFile(p, text, all));
  }
  if (unread.length) reasons.push(`${unread.length} code file(s) could not be read or are over 1 MB (${unread.slice(0, 5).join(", ")}${unread.length > 5 ? ", …" : ""})`);
  return { facts: { files: out, incomplete: reasons.length ? reasons.join("; ") : undefined }, texts };
}

/** The longest declarations of one kind, longest first. A class is not counted as a long function. */
export function longest(facts: FileFacts[], kind: Declaration["kind"], max: number, minLines = 1): { path: string; d: Declaration; lines: number }[] {
  return facts
    .flatMap((f) => f.declarations.filter((d) => d.kind === kind).map((d) => ({ path: f.path, d, lines: d.end - d.line + 1 })))
    .filter((x) => x.lines >= minLines)
    .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path) || a.d.line - b.d.line)
    .slice(0, max);
}

/** A function this long is listed as long: longer than a screen and a half. */
export const LONG_FUNCTION_LINES = 60;

/** "tomlkit/parser.py Parser._parse_value, lines 500-640 (141 lines)". */
export function declarationLine(path: string, d: Declaration): string {
  return `${path} ${d.name}, lines ${d.line}-${d.end} (${d.end - d.line + 1} lines)`;
}

/** The measured facts as lines of text, for a prompt: the longest functions and classes, said to be counted. */
export function measuredLines(all: FileFacts[], maxFunctions = 12, maxClasses = 6): string[] {
  // The code before its tests: a long test is rarely what a reader of these lines is after.
  const code = all.filter((f) => !isTestPath(f.path));
  const facts = code.length ? code : all;
  const fns = longest(facts, "function", maxFunctions, LONG_FUNCTION_LINES);
  const classes = longest(facts, "class", maxClasses, 150);
  const over = facts.reduce((n, f) => n + f.declarations.filter((d) => d.kind === "function" && d.end - d.line + 1 >= LONG_FUNCTION_LINES).length, 0);
  const out: string[] = [];
  if (fns.length) {
    out.push(`Functions of ${LONG_FUNCTION_LINES} lines or more: ${over}. The longest:`);
    for (const x of fns) out.push(`- ${declarationLine(x.path, x.d)}`);
  }
  if (classes.length) {
    out.push("The largest classes:");
    for (const x of classes) out.push(`- ${declarationLine(x.path, x.d)}`);
  }
  return out;
}
