import * as nodeAssert from "node:assert";
import picomatch from "picomatch";
import { z } from "zod";
import { CheckResult } from "../checks/runner";
import { toPlainText } from "../checks/terminalText";
import { dataBlock, DATA_REMINDER, DATA_RULE } from "../context/untrusted";
import { callStructured, VERDICT_MAX_TOKENS } from "../llm/structured";
import { ChatMessage, ModelProvider } from "../providers/types";
import { AcceptanceCheck, Task } from "../state/types";

/**
 * "Done when": acceptance checks for a request, written from the user's own words before any work starts, and run
 * by the extension.
 *
 * Until 2026-12-01 a request counted as verified when a model that read the drafts said so, held to the facts by
 * some fifty rules, each added after a run where the reading went wrong. Runs 16 to 41 (1,098 attempts) stayed at
 * 92 to 95% that way: a model of this size reads a diff about as reliably as it writes one. A program that fails on
 * the project as it is and passes on the drafts does not read anything. So one model call, which sees no drafts
 * because there are none yet, turns the request into at most three checks. The extension runs each on the project
 * before the run and keeps only those that fail there for a reason of the request's (red before). A sub-agent whose
 * files a check is about has it as its exit condition, in its own conversation; verification runs all of them on
 * all drafts together, and only a check that was red and is green counts as verified by running.
 *
 * A check is a model's guess at what the user meant, and it can be wrong. A wrong check must never throw away
 * right work or turn into a false "done": one that cannot be made to pass ends the run as "not verified", with the
 * drafts kept for the user to judge.
 */

/** A check as the model proposes it. Fields the kind does not use are "". */
export const proposalSchema = z.object({
  checks: z
    .array(
      z.object({
        what: z.string().min(1).max(240).describe("What it shows once the request is done, in one plain sentence"),
        kind: z.enum(["script", "command"]).describe('"script": a short test script you write. "command": a program of the project that is run as it is'),
        language: z.enum(["javascript", "python", ""]).optional().describe('For a script: "javascript" (Node) or "python". "" for a command'),
        code: z.string().max(2400).optional().describe('For a script: its whole text. "" for a command'),
        command: z.string().max(200).optional().describe('For a command: the command line, such as "node src/index.js". "" for a script'),
        prints: z.string().max(160).optional().describe('For a command: text its output must contain, copied exactly from the user\'s words. "" when it only has to run without an error'),
      }),
    )
    .max(4)
    .describe("Empty when nothing the user asked for can be shown by running something"),
});
export type Proposal = z.infer<typeof proposalSchema>["checks"][number];

/** What the server is asked for: every field, since a small model leaves optional ones out (run 40). */
const proposalSendSchema = z.object({
  checks: z.array(proposalSchema.shape.checks.element.required()).max(3).describe("Empty when nothing the user asked for can be shown by running something"),
});

export const MAX_CHECKS = 3;
/** A check is a few asserts or one short program: one that runs longer than this is not a check. */
export const ACCEPTANCE_TIMEOUT_MS = 120_000;

const SYSTEM = `You write acceptance checks for a request to a coding assistant, before any work starts. A check is something to run that FAILS on the project as it is now and PASSES once the request is done. The assistant runs your checks itself: on the project now, and again on the finished work. You do not do the work.
- Write 1 to 3 checks, one for each thing the user asked for that running code can show. Fewer is better than a check that guesses.
- A "script" check is a short test script: it loads the project's own code from the project's root folder, calls it, and fails with an assert (or a thrown error) when the request is not done. Use the paths from the file list, the way of loading files the project uses, and only the language's built-in assert. It must not write files, start programs or use the network.
- A "command" check runs a program of the project as it is (a file with node or python, or a command from the list of the project's commands). With "prints" it passes only when the output contains that text. Use it when the user says what a program prints, or asks for a command such as the tests to pass.
- Take every expected value from the user's words. When the words give a formula, write the formula in the check; do not work out a number yourself. "prints" must be text from the user's words.
- Check only what the user asked for, and what is new: a check that already passes now shows nothing.
- For a new function or file, use the name and the path the user gave, and load it the way the project's other files are loaded.
- If nothing the user asked for can be shown by running something (documentation, comments, a rename with no new behaviour, a question), return no checks.
- A JavaScript script starts with the line that loads Node's assert: \`const assert = require('node:assert');\` in a project that uses require, \`import assert from 'node:assert';\` in a project of ES modules. Never write an assert of your own.

Example, for the request "Add slugify(title) to src/text.js: it lowercases and puts '-' between words, so slugify('Hello World') is 'hello-world'. Print the slug of the title in src/cli.js." in a project EXAMPLE_PROJECT:
{"checks":[{"what":"slugify('Hello World') returns 'hello-world'","kind":"script","language":"javascript","code":"EXAMPLE_CODE","command":"","prints":""},{"what":"node src/cli.js prints the slug hello-world","kind":"command","language":"","code":"","command":"node src/cli.js","prints":"hello-world"}]}

${DATA_RULE}`;

/**
 * The system prompt with its example script in the project's own way of loading files. Runs 49, 51 and 64 (esm-project,
 * new-module-esm): shown a require example for an ES module project, qwen3:8b left the assert line out of its .mjs script
 * or wrote an assert object of its own (`const assert = Object.assign({}, …)` with a method assert does not have), and
 * the check could not be used, so right work ended "not verified" with nothing left to fix.
 */
export function systemFor(moduleStyle: AcceptanceInput["moduleStyle"]): string {
  const esm = moduleStyle === "module";
  return SYSTEM.replace("EXAMPLE_PROJECT", esm ? "whose files are ES modules" : "that uses require").replace(
    "EXAMPLE_CODE",
    esm ? "import assert from 'node:assert';\\nimport { slugify } from './src/text.js';\\nassert.strictEqual(slugify('Hello World'), 'hello-world');\\n" : "const assert = require('node:assert');\\nconst { slugify } = require('./src/text');\\nassert.strictEqual(slugify('Hello World'), 'hello-world');\\n",
  );
}

export interface AcceptanceInput {
  /** The user's own messages for this request. Trusted. */
  words: string;
  /** The project's files, one path per line. Untrusted (file names). */
  fileTree?: string;
  /** How the project's JavaScript files load each other, when that is known. */
  moduleStyle?: "commonjs" | "module";
  /** Commands the project defines (its checks, its test command). Untrusted: a project's settings can propose them. */
  commands: string[];
  /** The files the user's words name, as they are now. Untrusted. */
  namedFiles?: string;
  /** Files the plan creates or changes. Untrusted (model-chosen paths). */
  planned: string[];
}

export function buildAcceptanceMessages(input: AcceptanceInput): ChatMessage[] {
  const parts = [`The user's request:\n${input.words.trim()}`];
  if (input.moduleStyle) parts.push(input.moduleStyle === "module" ? "The project's JavaScript files are ES modules: load them with import (with the file's .js ending), never require." : "The project's JavaScript files use require and module.exports: load them with require, never import.");
  if (input.fileTree?.trim()) parts.push(`The project's files:\n${dataBlock("the project's file list", input.fileTree.trim().slice(0, 3000))}`);
  if (input.planned.length) parts.push(`Files the plan for this request creates or changes:\n${dataBlock("the planned files", input.planned.slice(0, 20).join("\n"))}`);
  if (input.commands.length) parts.push(`The project's commands:\n${dataBlock("the project's commands", input.commands.slice(0, 8).join("\n"))}`);
  if (input.namedFiles?.trim()) parts.push(`The files the request names, as they are now:\n${dataBlock("the files the request names", input.namedFiles.trim().slice(0, 6000))}`);
  parts.push(`${DATA_REMINDER} Write the checks as JSON only.`);
  return [
    { role: "system", content: systemFor(input.moduleStyle) },
    { role: "user", content: parts.join("\n\n") },
  ];
}

const squeeze = (t: string) => t.replace(/\s+/g, "");

/**
 * What the user's words write out in quotes or backticks: text the user gave letter for letter. A quote mark inside
 * a word (an apostrophe) opens nothing.
 */
export function quotedPieces(words: string): string[] {
  const found = [...words.matchAll(/(?<!\w)"([^"\n]{2,120})"(?!\w)|(?<!\w)'([^'\n]{2,120})'(?!\w)|`([^`\n]{2,120})`|“([^”\n]{2,120})”|‘([^’\n]{2,120})’/g)];
  return [...new Set(found.map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5])!.trim()).filter((q) => squeeze(q).length >= 3))];
}

/** A relative path inside the project, with no way out of it. */
const SAFE_PATH = /^(?:\.\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const safePath = (p: string) => SAFE_PATH.test(p) && !p.split("/").includes("..");

/**
 * What a check script may not do. This is not a security boundary: a check runs as the user, in a copy of the
 * project, with the same approval as any command a sub-agent asks for. It only keeps a check to what a check is
 * for: load the project's code and assert.
 */
const SCRIPT_RULES: Record<"javascript" | "python", [RegExp, string][]> = {
  javascript: [
    [/(?:require\s*\(|from|import\s*\()\s*['"`](?:node:)?(?:child_process|https?|http2|net|dgram|tls|dns|worker_threads|cluster|vm|inspector|repl)['"`]/, "starts programs or uses the network"],
    [/\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b/, "uses the network"],
    [/\b(?:writeFile|appendFile|rm|rmdir|unlink|rename|copyFile|cp|mkdir|mkdtemp|chmod|chown|truncate|symlink|link|createWriteStream|open)(?:Sync)?\s*\(/, "writes or removes files"],
    [/\beval\s*\(|\bnew\s+Function\b|process\.(?:kill|chdir|binding|dlopen)\b/, "runs code it builds itself or changes the process"],
    [/(?:require\s*\(|from|import\s*\()\s*['"`](?:\.\.|\/|[A-Za-z]:|~|file:)/, "loads a file from outside the project folder"],
  ],
  python: [
    [/^\s*(?:import|from)\s+(?:subprocess|socket|urllib|requests|http|ftplib|smtplib|shutil|ctypes|multiprocessing|pty|webbrowser|importlib)\b/m, "starts programs, uses the network or changes files"],
    [/\bos\.(?:system|remove|unlink|rmdir|removedirs|rename|replace|popen|exec\w*|spawn\w*|kill|chdir|mkdir|makedirs|chmod|chown|symlink|link|truncate)\b/, "starts programs or changes files"],
    [/\bopen\s*\([^)]*,\s*['"][^'"]*[wax+]/, "writes files"],
    // Second audit of 0.7.0, F1: open(..., mode='w') and pathlib's writers were missed.
    [/\bopen\s*\([^)]*\bmode\s*=\s*['"][^'"]*[wax+]|\.(?:write_text|write_bytes|unlink|rmdir|touch|mkdir|rename|chmod|symlink_to|hardlink_to)\s*\(/, "writes files"],
    [/\beval\s*\(|\bexec\s*\(|__import__|\bcompile\s*\(/, "runs code it builds itself"],
    [/\.\.\/|sys\.path\.(?:insert|append)\s*\([^)]*['"](?:\/|\.\.|~)/, "loads a file from outside the project folder"],
  ],
};

/**
 * What a check script may use, on top of SCRIPT_RULES (second audit of 0.7.0, F1: the rules missed
 * `require('child_' + 'process')`, `Function('return process')()`, `process.getBuiltinModule`, reading
 * `os.homedir()` files, `import os, subprocess` and `from os import system`). An allowlist: modules named by a
 * plain string, from a short list or the project's own relative files; no way to reach the process, the global
 * object or a constructor; no path that starts outside the project. Still not a security boundary (a project file a
 * check loads runs as the user): the user is shown the whole script before it runs.
 */
const JS_MODULES = new Set(["assert", "assert/strict", "fs", "path", "util"].flatMap((m) => [m, `node:${m}`]));
// `process` only to end the script or print: process.exit(1) after a failed comparison is how small models write a check.
const JS_FORBIDDEN = /\bprocess\b(?!\.(?:exit\s*\(|exitCode\b|stdout\.write\s*\(|stderr\.write\s*\(|cwd\s*\(\s*\)|argv\b))|\b(?:globalThis|global|Function|constructor|prototype|__proto__|Reflect|Proxy|module|exports|os|homedir|Buffer|WebAssembly|getBuiltinModule|setTimeout|setInterval|setImmediate|queueMicrotask)\b/;
const PY_MODULES = new Set(["math", "json", "re", "decimal", "fractions", "statistics", "datetime", "collections", "itertools", "functools", "string", "typing", "dataclasses", "enum", "unittest", "contextlib", "io", "sys", "os", "os.path", "pathlib"]);
const PY_FORBIDDEN = /\b(?:getattr|setattr|delattr|globals|locals|vars|__builtins__|__import__|__class__|__subclasses__|__globals__|__dict__|__code__|breakpoint|input|environ|getenv|expanduser|home)\b|\bsys\.(?!path\b|argv\b|exit\b|stdout\b|stderr\b)\w+|\bos\.(?!path\b|getcwd\b|sep\b)\w+/;
/** A string that names a place outside the project: absolute, the home folder, a drive, or a step up. */
const OUTSIDE_STRING = /(['"`])(?:\/|~|[A-Za-z]:[\\/]|\\\\)|\.\.[\\/]|[\\/]\.\.(?![\w.])/;

export function scriptOutsideAllowlist(language: "javascript" | "python", code: string, known: ReadonlySet<string>): string | undefined {
  if (OUTSIDE_STRING.test(code)) return "names a place outside the project folder";
  if (language === "javascript") {
    const forbidden = JS_FORBIDDEN.exec(code);
    if (forbidden) return `uses ${forbidden[0]}, which a check does not need`;
    // Every load names its module with one plain string: no joined or built names, no template with ${}.
    const loads = [...code.matchAll(/\brequire\s*\(|\bimport\s*\(|\bimport\b[^;\n]*?\bfrom\s*|^\s*import\s*(?=['"`])/gm)];
    for (const m of loads) {
      const rest = code.slice(m.index! + m[0].length);
      const spec = /^\s*(['"])([^'"`$\\\n]+)\1/.exec(rest);
      const closed = !/\(\s*$/.test(m[0]) || (spec && /^\s*\)/.test(rest.slice(spec[0].length)));
      if (!spec || !closed) return "loads a module by a name it builds, not a plain string";
      const name = spec[2]!;
      if (name.startsWith("./")) continue;
      if (!JS_MODULES.has(name)) return `loads ${name}; a check may load only assert, fs, path, util and the project's own files`;
    }
    if (/\brequire\b(?!\s*\()/.test(code)) return "uses require other than to load a module by name";
    return undefined;
  }
  const forbidden = PY_FORBIDDEN.exec(code);
  if (forbidden) return `uses ${forbidden[0]}, which a check does not need`;
  for (const m of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/gm)) {
    for (const name of (m[1] ?? m[2] ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
      if (!PY_MODULES.has(name) && !pythonResolved(name, known)) return `imports ${name}; a check may import only the project's own modules and a few plain ones such as math and json`;
    }
  }
  if (/^\s*from\s+os\s+import\b(?!\s+path\s*$)/m.test(code)) return "imports from os other than os.path";
  // An import after ";" on a line is not seen by the list above.
  if (/;\s*(?:import|from)\b/.test(code)) return "imports a module in a way a check does not need";
  return undefined;
}

/** The relative files a JavaScript check loads ("./src/format", "./src/math.js"). */
export function loadedFiles(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/(?:require\s*\(|from|import\s*\(|import)\s*['"`](\.\/[^'"`]+)['"`]/g)) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

/** The modules a Python check imports ("calc", "pkg.mod"). */
export function importedModules(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/gm)) {
    for (const name of (m[1] ?? m[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean)) if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** The file of the project, or one the plan creates, that a relative file a check loads is (with the endings Node tries). */
function resolved(spec: string, known: ReadonlySet<string>): string | undefined {
  const p = spec.replace(/^\.\//, "");
  return [p, `${p}.js`, `${p}.cjs`, `${p}.mjs`, `${p}.json`, `${p}/index.js`].find((c) => known.has(c));
}

/** The project's file a Python module is, when it is one of the project's. */
function pythonResolved(module: string, known: ReadonlySet<string>): string | undefined {
  const p = module.replace(/\./g, "/");
  return [`${p}.py`, `${p}/__init__.py`].find((c) => known.has(c)) ?? [...known].find((f) => f.startsWith(`${p}/`));
}

/** `node` or `python` on a file inside the project, with plain arguments: the only command a check may run that the project does not define. */
const PROGRAM = /^(node|python3?|py)\s+(\S+)((?:\s+[A-Za-z0-9_.:=,@%+-]+){0,4})$/;

export interface ProposalContext {
  /** The user's own words: "prints" must be in them. */
  words: string;
  /** Every file of the project, relative paths. */
  files: string[];
  /** Files the plan creates or changes (no patterns). */
  planned: string[];
  /** Command lines the project defines: these may run as they are. */
  commands: string[];
  /** "win32" runs Python as `python`. */
  platform?: NodeJS.Platform;
}

/**
 * A script whose line breaks arrived escaped one time too many, with one level of escaping taken off; any other
 * script as it is. Run 45, python-project: all three checks came as `import calc\nassert calc.mean([1, 2]) == 1.5`
 * with a backslash and an "n" where the line break belongs, and were dropped as not parsing. A backslash-n outside a
 * string is code in neither language, so the script is read as what was meant. Only a script with no line break at
 * all is touched, and only when its first backslash-n is outside quotes: a one-line script that has "\n" inside a
 * string is left alone.
 */
export function withLineBreaks(code: string): string {
  if (code.includes("\n")) return code;
  const at = code.indexOf("\\n");
  if (at < 0) return code;
  const before = code.slice(0, at);
  const inString = ['"', "'", "`"].some((q) => before.split(q).length % 2 === 0);
  if (inString) return code;
  return code.replace(/\\(r\\n|[nrt"'\\])/g, (_, c: string) => (c === "n" || c === "r\\n" ? "\n" : c === "r" ? "" : c === "t" ? "\t" : c));
}

/**
 * A JavaScript check script with the built-in assert loaded, when it uses assert and never loads it, or loads it by
 * a name the module does not have. Runs 49 and 51, esm-project and new-module-esm: three scripts for ES module
 * projects came as `import { assert } from 'assert'` or with no line for assert at all. Such a script fails before
 * the work for the request's own reason (the function is not there yet), so it was kept, and after the work it could
 * never pass: right work was sent back up to six times and ended as "not verified". assert is the one thing a check
 * script is told to use, so the extension supplies it. Any other script is returned as it is.
 */
export function withAssert(code: string): string {
  const out = code.replace(/^([ \t]*)import\s*\{\s*assert\s*\}\s*from\s*(['"])(?:node:)?assert(?:\/strict)?\2[ \t]*;?/m, "$1import assert from 'node:assert';");
  // Read without its comments: run 64, esm-project, "console.log(multiply); // Should log a function" above a line
  // starting with assert read as `function assert`, and the script ran without assert.
  const plain = out.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  const uses = /(?<![\w$.])assert\s*[.(]/.test(plain);
  const loads = /\b(?:const|let|var)\s+assert\b|\b(?:const|let|var)\s*\{[^}]*\bassert\b[^}]*\}|\bimport\s+assert\b|\bimport\s*\*\s*as\s+assert\b|\bimport\s*\{[^}]*\bassert\b[^}]*\}|\bfunction\s+assert\b/.test(plain);
  if (!uses || loads) return out;
  // By what the code itself uses, as scriptFile() decides its ending.
  const esm = /^\s*(?:import\s[^(]|export\s)/m.test(out);
  return `${esm ? "import assert from 'node:assert';" : "const assert = require('node:assert');"}\n${out}`;
}

/**
 * The first function a JavaScript script calls on the built-in assert that assert does not have. Run 51,
 * rename-with-old-failure: `assert.property(module.exports, 'fahrenheitToCelsius')`, from another test library, is
 * "TypeError: assert.property is not a function" whatever the work does. The sub-agents were sent back until the
 * scenario's 60 minutes were over. Undefined when every call is a real one, or when the script's assert is not the
 * built-in (it never loads it).
 */
export function unknownAssertCall(code: string): string | undefined {
  if (!/(?:require\s*\(\s*|from\s*)['"](?:node:)?assert(?:\/strict)?['"]/.test(code)) return undefined;
  const has = nodeAssert as unknown as Record<string, unknown>;
  for (const m of code.matchAll(/(?<![\w$.])assert\.(\w+)\s*\(/g)) if (typeof has[m[1]!] !== "function") return m[1];
  return undefined;
}

/** The numbers a text writes out ("273.15", "21"), as written. Digits inside a name (f23, utf8) or a version (1.2.3) are not numbers. */
export function numbersIn(text: string): string[] {
  return [...text.matchAll(/(?<![\w.])\d+(?:\.\d+)?(?![\w]|\.\d)/g)].map((m) => m[0]);
}

/** One typing slip apart: one character more, less or different, or two neighbours swapped. */
function oneSlipApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}

/**
 * A number in a check's script that is a miscopy of a number in the user's words: the same digits with the point
 * somewhere else (21 written as 2.1), or a number of four digits or more that is one typing slip away (273.15
 * written as 273.13, or as 2373.15). A number the user's words hold, however it is written (21 and 21.0), is the
 * user's own, and a number that is not close to any of theirs is the model's own choice of input or of result. So
 * is a close one that the check's own description names (`what`: "toKelvin(100) returns 373.15" is a result the
 * model worked out, not a miscopy of 273.15). In every miscopy seen, the description had the user's number and the
 * script had another.
 *
 * Runs 49 to 51: five of some 55 checks held such a number. Right work fails a check like that, and four times a
 * sub-agent wrote the check's number into right code (`return celsius + 2373.15`). Three of those times the check
 * then passed, and only a review's reading stood between wrong code and "verified by running". A check is the
 * request as a program, so a value in it that contradicts the user's words is not the user's request.
 */
export function miscopiedNumber(script: string, words: string, what = ""): { got: string; meant: string } | undefined {
  const said = [...new Set(numbersIn(words))];
  const own = new Set([...said, ...numbersIn(what)].map(Number));
  const digits = (n: string) => n.replace(".", "").replace(/^0+(?=\d)/, "");
  for (const got of new Set(numbersIn(script))) {
    if (own.has(Number(got))) continue;
    const g = digits(got);
    const meant = said.find((u) => {
      const m = digits(u);
      return (g === m && m.length >= 2) || (Math.min(g.length, m.length) >= 4 && oneSlipApart(got, u));
    });
    if (meant) return { got, meant };
  }
  return undefined;
}

/** The file a check's script is written to, in copies of the project only. A dot-file, so test runners and linters do not pick it up. */
export function scriptFile(id: number, language: "javascript" | "python", code: string): string {
  if (language === "python") return `.agentic-check-${id}.py`;
  // By what the code itself uses, so it loads whatever the project's package.json says about .js files.
  return `.agentic-check-${id}.${/^\s*(?:import\s[^(]|export\s)/m.test(code) ? "mjs" : "cjs"}`;
}

/** Whether a command line runs a check's script (scriptFile): such a file exists only in the copies made for the checks. */
export function runsCheckScript(line: string): boolean {
  return /(?:^|[\s/\\'"=])\.agentic-check-\d+\.(?:cjs|mjs|py)(?![\w.-])/.test(line);
}

/**
 * The proposals that are worth running, as checks without their result on the project yet, and why each other one
 * was left out. Nothing here is taken on trust: a script may only load the project's own files and assert, a
 * command must be one the project defines or `node`/`python` on a file of the project, "prints" must be in the
 * user's words, and a script may not hold a miscopy of a number the user's words give or call a function assert
 * does not have.
 */
export function checkedProposals(proposals: Proposal[], ctx: ProposalContext): { checks: Omit<AcceptanceCheck, "before">[]; dropped: { what: string; why: string }[]; restored: string[]; narrowed: string[]; assertAdded: string[] } {
  const known = new Set([...ctx.files, ...ctx.planned].map((f) => f.replace(/^\.\//, "")));
  const said = squeeze(ctx.words);
  const python = ctx.platform === "win32" ? "python" : "python3";
  const checks: Omit<AcceptanceCheck, "before">[] = [];
  const dropped: { what: string; why: string }[] = [];
  // Scripts whose line breaks were restored (withLineBreaks), named for the log: how often this happens is measured.
  const restored: string[] = [];
  // Command checks whose expected output was cut down to what the user's words quote, named for the log.
  const narrowed: string[] = [];
  // JavaScript scripts that used assert without loading it and were given the line for it (withAssert), named for the log.
  const assertAdded: string[] = [];
  for (const p of proposals) {
    const what = p.what.replace(/\s+/g, " ").trim();
    const drop = (why: string) => void dropped.push({ what, why });
    if (checks.length >= MAX_CHECKS) {
      drop(`more than ${MAX_CHECKS} checks`);
      continue;
    }
    const id = checks.length + 1;
    if (p.kind === "script") {
      const given = (p.code ?? "").replace(/\r\n/g, "\n").trim();
      const lined = withLineBreaks(given).trim();
      if (lined !== given) restored.push(what);
      const language = p.language === "python" || (!p.language && /^\s*(?:def |from \w+ import |import \w+\s*$)/m.test(lined) && !/\brequire\s*\(|;\s*$/m.test(lined)) ? "python" : "javascript";
      if (!lined) {
        drop("a script check with no code");
        continue;
      }
      const code = language === "javascript" ? withAssert(lined) : lined;
      if (code !== lined) assertAdded.push(what);
      const broken = SCRIPT_RULES[language].find(([re]) => re.test(code));
      if (broken) {
        drop(`its script ${broken[1]}`);
        continue;
      }
      const slip = miscopiedNumber(code, ctx.words, what);
      if (slip) {
        drop(`its script holds ${slip.got} where your words say ${slip.meant}`);
        continue;
      }
      const outside = scriptOutsideAllowlist(language, code, known);
      if (outside) {
        drop(`its script ${outside}`);
        continue;
      }
      const unknown = language === "javascript" ? unknownAssertCall(code) : undefined;
      if (unknown) {
        drop(`its script calls assert.${unknown}, which assert does not have`);
        continue;
      }
      let files: string[];
      if (language === "javascript") {
        const loads = loadedFiles(code);
        if (!loads.length) {
          drop("its script does not load any of the project's files");
          continue;
        }
        const missing = loads.find((l) => !safePath(l) || !resolved(l, known));
        if (missing) {
          drop(`its script loads ${missing}, which is neither a file of the project nor one the plan creates`);
          continue;
        }
        files = loads.map((l) => resolved(l, known)!);
      } else {
        files = importedModules(code).flatMap((m) => pythonResolved(m, known) ?? []);
        if (!files.length) {
          drop("its script does not import any of the project's files");
          continue;
        }
      }
      if (checks.some((c) => c.script && squeeze(c.script.code) === squeeze(code))) {
        drop("the same script twice");
        continue;
      }
      const file = scriptFile(id, language, code);
      checks.push({ id, what, command: `${language === "python" ? python : "node"} ${file}`, script: { file, code: `${code}\n` }, files: [...new Set(files)] });
      continue;
    }
    const command = (p.command ?? "").replace(/\s+/g, " ").trim().replace(/^`|`$/g, "");
    let prints = (p.prints ?? "").trim().replace(/^['"`“‘]+|['"`”’]+$/g, "");
    if (!command) {
      drop("a command check with no command");
      continue;
    }
    const program = PROGRAM.exec(command);
    const defined = ctx.commands.some((c) => squeeze(c) === squeeze(command));
    if (!defined) {
      if (!program) {
        drop(`\`${command.slice(0, 80)}\` is neither a command the project defines nor node or python on one of its files`);
        continue;
      }
      const file = program[2]!.replace(/^\.\//, "");
      if (!safePath(file) || !known.has(file)) {
        drop(`\`${command.slice(0, 80)}\` runs ${file}, which is neither a file of the project nor one the plan creates`);
        continue;
      }
    }
    if (prints && (squeeze(prints).length < 2 || !said.includes(squeeze(prints)))) {
      // Runs 45 to 47: five of five command checks came with a whole output line the model made up around the user's
      // value ("Target: 21.0 °C (21.0 °C is 70 F)" for a request that quotes '21.0 °C'), and each was dropped whole.
      // In run 47 the part it was about then had no check, was wrong, and the work was still called verified. What
      // the user wrote out in quotes, and the made-up line contains, is from the user's words: the check is kept with
      // that as what the output must contain. It asks for less than the model did, and for nothing the user did not.
      const own = quotedPieces(ctx.words)
        .filter((q) => squeeze(prints).includes(squeeze(q)))
        .sort((a, b) => squeeze(b).length - squeeze(a).length)[0];
      if (!own) {
        drop(`it expects the output ${JSON.stringify(prints.slice(0, 60))}, which is not in your words`);
        continue;
      }
      narrowed.push(what);
      prints = own;
    }
    if (checks.some((c) => !c.script && squeeze(c.command) === squeeze(command) && squeeze(c.prints ?? "") === squeeze(prints))) {
      drop("the same command twice");
      continue;
    }
    const runs = program?.[2]?.replace(/^\.\//, "");
    checks.push({ id, what, command, ...(prints ? { prints } : {}), files: runs && known.has(runs) ? [runs] : [] });
  }
  return { checks, dropped, restored, narrowed, assertAdded };
}

/**
 * The proposals left out that leave a part of the request with nothing run for it: all of them but one that only
 * repeats a check that is kept. Verification is told, and a result with one of these is never called verified whole.
 */
export function partsLeftOut(dropped: { what: string; why: string }[]): { what: string; why: string }[] {
  return dropped.filter((d) => !/^the same (?:script|command) twice$/.test(d.why));
}

/** One model call: the checks proposed for the request, unchecked. */
export async function proposeAcceptance(provider: ModelProvider, input: AcceptanceInput, opts: { signal?: AbortSignal; onThinking?: (t: string) => void } = {}): Promise<Proposal[]> {
  const res = await callStructured({ maxTokens: VERDICT_MAX_TOKENS, provider, messages: buildAcceptanceMessages(input), schema: proposalSchema, sendSchema: proposalSendSchema, schemaName: "acceptance_checks", signal: opts.signal, onThinking: opts.onThinking });
  return res.checks;
}

/** Whether a check's run counts as passed: it ran to the end without an error and printed what it must. */
export function passes(check: Pick<AcceptanceCheck, "prints">, result: Pick<CheckResult, "passed" | "skipped" | "timedOut" | "output">): boolean {
  if (result.skipped || result.timedOut || !result.passed) return false;
  return !check.prints || squeeze(toPlainText(result.output)).includes(squeeze(check.prints));
}

/** The file an uncaught error was raised in: Node names it on the first line, Python in the last frame. */
export function raisedIn(output: string): string | undefined {
  const text = toPlainText(output);
  const python = [...text.matchAll(/^\s*File "([^"]+)", line \d+/gm)].at(-1)?.[1];
  if (python) return python;
  const node = /^(?:file:\/\/)?((?:\/|[A-Za-z]:[\\/]).+?):\d+\s*$/m.exec(text)?.[1];
  return node;
}

/**
 * Why a check that fails on the project before the run is no use: it did not run here, or it fails because of its
 * own code and would fail whatever the sub-agents do. Undefined for a failure that the request can turn green: an
 * assert, a missing function or export, a file that does not exist yet.
 */
export function uselessBefore(check: Pick<AcceptanceCheck, "script" | "prints">, result: Pick<CheckResult, "passed" | "skipped" | "timedOut" | "notFound" | "output">): string | undefined {
  if (result.notFound) return "its program is not installed here";
  if (result.skipped) return "it was not allowed to run";
  if (result.timedOut) return "it did not end in time";
  if (passes(check, result)) return "it already passes on the project as it is, so it would not show the change";
  return brokenCheck(check, result.output);
}

/**
 * Why a check's failure is its own and not the project's: its script loads the project the wrong way (require
 * against import), or raised an error inside its own file, a name it never defines or code that does not parse.
 * Undefined for a failure the request can turn green: an assert, a missing function or export, a file that does not
 * exist yet.
 */
export function brokenCheck(check: Pick<AcceptanceCheck, "script">, output: string): string | undefined {
  if (!check.script) return undefined;
  const out = toPlainText(output);
  if (/ERR_REQUIRE_ESM|require\(\) of ES Module|require is not defined in ES module scope|Cannot use import statement outside a module|exports is not defined in ES module scope/.test(out)) return "it loads the project's files the wrong way for this project (require against import)";
  const mine = (raisedIn(out) ?? "").replace(/\\/g, "/").endsWith(`/${check.script.file}`);
  // A name the project does not export yet is what the request adds: that failure is the check working.
  const missingExport = /does not provide an export named|Named export .* not found/.test(out);
  if (mine && /\b(?:SyntaxError|IndentationError|TabError)\b/.test(out) && !missingExport) return "its own code does not parse";
  if (mine && /\b(?:ReferenceError|NameError)\b/.test(out)) return "it uses a name it never defines";
  // The same for a call on assert that this Node does not have (seen from the run, whatever the extension's own Node has).
  if (mine && /\bTypeError: assert\.\w+ is not a function\b/.test(out)) return "it calls a function assert does not have";
  return undefined;
}

/**
 * Why a check that fails on the drafts could not be used, the same way as before the work. Before the work the
 * project's missing file or export fails the check first, and hides what its own code does once the file is there:
 * run 61, esm-project (assert used in a .mjs file without an import) and new-module-esm (require in a .mjs file),
 * each "still fails" on right work after fix rounds that could change nothing. Undefined for a failure that is the
 * project's.
 */
export function uselessAfter(check: Pick<AcceptanceCheck, "script" | "prints">, result: Pick<CheckResult, "passed" | "skipped" | "timedOut" | "notFound" | "output">): string | undefined {
  if (result.skipped || result.timedOut || passes(check, result)) return undefined;
  if (result.notFound) return "its program is not installed here";
  return brokenCheck(check, result.output);
}

/**
 * A check's output as plain text, sized for a prompt. An error is at the top of what a crashed program prints and a
 * test runner's count at the end, so both ends are kept. Node's own stack frames say nothing about the project and
 * are left out, and the copy's folder (`root`) is taken out of paths, so a file reads as it does in the project.
 */
export function checkOutput(output: string, max = 900, root?: string): string {
  let plain = toPlainText(output);
  const folder = root?.replace(/[\\/]+$/, "");
  if (folder) for (const sep of ["/", "\\"]) plain = plain.split(`${folder}${sep}`).join("");
  plain = plain
    .split("\n")
    .filter((l) => !/^\s+at .*\bnode:|^Node\.js v\d/.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const head = Math.floor(max / 3);
  return plain.length > max ? `${plain.slice(0, head)}\n[… output cut …]\n${plain.slice(-(max - head))}` : plain || "(no output)";
}

/** Whether a check is about a file of a task: one of the check's files is it, or matches it when it is a pattern. */
export function checkMentions(check: Pick<AcceptanceCheck, "files">, scope: string): boolean {
  const s = scope.replace(/^\.\//, "");
  if (!/[*?[\]{}]/.test(s)) return check.files.includes(s);
  const matches = picomatch(s, { dot: true });
  return check.files.some((f) => matches(f));
}

/**
 * The checks a task has as its exit condition. The only task of a run has all of them. In a run of several, a check
 * belongs to the task whose files it is about; when it is about the files of several tasks still at work, to the one
 * that runs after the others (it depends on them), and to none when they run side by side. Tasks that have ended do
 * not count: a fix-up task for a file takes over the checks about it. A check that is nobody's is left to
 * verification, which runs every check on all drafts together.
 */
export function checksForTask<T extends Pick<AcceptanceCheck, "files">>(checks: T[], task: Pick<Task, "id" | "fileScope" | "dependsOn">, active: Pick<Task, "id" | "fileScope" | "dependsOn">[], total = active.length): T[] {
  if (total <= 1) return checks;
  const others = active.filter((t) => t.id !== task.id);
  const byId = new Map([...others, task].map((t) => [t.id, t]));
  const dependsOn = (a: string, b: string, seen = new Set<string>()): boolean => {
    if (seen.has(a)) return false;
    seen.add(a);
    return (byId.get(a)?.dependsOn ?? []).some((d) => d === b || dependsOn(d, b, seen));
  };
  return checks.filter((c) => {
    if (!task.fileScope.some((f) => checkMentions(c, f))) return false;
    const also = others.filter((t) => t.fileScope.some((f) => checkMentions(c, f)));
    return also.every((t) => dependsOn(task.id, t.id));
  });
}

/**
 * One line per check for the chat: what it shows and what runs. `what` is a model's words about the user's own
 * request. Each keeps its own number (a check that was dropped leaves a gap), since later entries name checks by it.
 */
export function doneWhenLines(checks: Pick<AcceptanceCheck, "id" | "what" | "command" | "prints">[]): string[] {
  return checks.map((c) => `- Check ${c.id}: ${c.what} (\`${c.command}\`${c.prints ? `, must print ${JSON.stringify(c.prints)}` : ""})`);
}

/** A code block for the chat that the code inside cannot close: its fence is longer than any run of backticks in it. */
export function fenced(code: string): string {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${code.replace(/\s+$/, "")}\n${fence}`;
}

/** How one acceptance check ended on all drafts together, run by the extension. Everything but `passed` is untrusted in a prompt. */
export interface AcceptanceRun {
  id: number;
  what: string;
  command: string;
  /** Its script, when it has one. */
  code?: string;
  /** The project's files it is about. */
  files: string[];
  prints?: string;
  /** Whether it passes on the drafts. It failed on the project before the run, or it would not be a check of the run. */
  passed: boolean;
  /** The end of its output on all drafts together. */
  output: string;
  /** The end of its output on the project before the run. */
  before: string;
  /** True when a sub-agent was already sent back for it as often as allowed, or ran out of steps on it, and it still failed. */
  spent?: boolean;
  /** Why it could not be used on the drafts (uselessAfter): its failure is its own, not the project's. Then it is neither met nor unmet. */
  unusable?: string;
}

/** `root` is the folder of the copy it ran in. */
export function acceptanceRun(check: AcceptanceCheck, result: Pick<CheckResult, "passed" | "skipped" | "timedOut" | "notFound" | "output">, root?: string): AcceptanceRun {
  const ok = passes(check, result);
  const output = checkOutput(result.output, 700, root);
  const unusable = ok ? undefined : uselessAfter(check, result);
  return {
    ...(unusable ? { unusable } : {}),
    id: check.id,
    what: check.what,
    command: check.command,
    ...(check.script ? { code: check.script.code } : {}),
    files: check.files,
    ...(check.prints ? { prints: check.prints } : {}),
    passed: ok,
    output: !ok && result.passed && check.prints ? `${output}\n[The output does not contain ${JSON.stringify(check.prints)}]` : result.timedOut ? `${output}\n[It did not end within ${ACCEPTANCE_TIMEOUT_MS / 1000} seconds]` : output,
    before: check.before,
  };
}

/** Why a check does not pass, in one line: the error it raised, or the text its output lacks. */
export function unmetWhy(run: Pick<AcceptanceRun, "output" | "prints">): string {
  const lines = run.output.split("\n").map((l) => l.trim()).filter(Boolean);
  const marked = lines.find((l) => /^\[(?:The output does not contain|It did not end within)/.test(l));
  if (marked) return marked.slice(1, -1).replace(/^The output/, "its output").replace(/^It did/, "it did");
  const at = lines.findIndex((l) => /^(?:Uncaught\s+)?\w*(?:Error|Exception)\b/.test(l));
  if (at < 0) return (lines.at(-1) ?? "it failed without output").replace(/\s+/g, " ").slice(0, 200);
  // An assert's message ends with ":" and the two values follow, as "a !== b" or as "+ actual" and "- expected" lines.
  const values = lines[at]!.endsWith(":")
    ? lines
        .slice(at + 1)
        .filter((l) => l !== "+ actual - expected")
        .slice(0, 2)
        .filter((l) => !/^at /.test(l))
        .map((l) => l.replace(/^\+ /, "actual ").replace(/^- /, "expected "))
    : [];
  return [lines[at]!, values.join(", ")].filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 240);
}

/** The checks as a sub-agent is shown them with its task. Everything a model wrote is fenced. */
export function acceptanceNote(checks: AcceptanceCheck[]): string {
  if (!checks.length) return "";
  const blocks = checks.map((c) => dataBlock(`check ${c.id}`, `${c.what}\n$ ${c.command}${c.prints ? `\nIts output must contain: ${c.prints}` : ""}${c.script ? `\n--- ${c.script.file}\n${c.script.code.trim()}` : ""}`));
  return [
    `Done when: ${checks.length === 1 ? "this check passes" : "these checks pass"}. ${checks.length === 1 ? "It was" : "They were"} written from the user's request before you started, and ${checks.length === 1 ? "fails" : "fail"} on the project as it is. The extension runs ${checks.length === 1 ? "it" : "them"} on your drafts when you call finish, and you can run ${checks.length === 1 ? "it" : "them"} yourself with run_command (the script files are in the folder where your commands run; you cannot change them).`,
    ...blocks,
    "A check shows what the user's request needs: use the names, paths and values it uses. Make your change so the checks pass; never change a check's file or a test to get there.",
  ].join("\n");
}

/** Told to a sub-agent that called finish while a check of its own still fails. `output` is what the check printed, from checkOutput(). */
export function unmetNote(unmet: { check: AcceptanceCheck; output: string }[], roundsLeft: number): string {
  const blocks = unmet.map(({ check, output }) => dataBlock(`check ${check.id}: its output on your drafts`, `${check.what}\n$ ${check.command}${check.prints ? `\nIts output must contain: ${check.prints}` : ""}\n${output.trim() || "(no output)"}`));
  return [
    `Your work is not done: ${unmet.length === 1 ? "a check" : `${unmet.length} checks`} written from the user's request still ${unmet.length === 1 ? "fails" : "fail"} on your drafts. The extension ran ${unmet.length === 1 ? "it" : "them"} just now:`,
    ...blocks,
    `Read the output, fix your change, and call finish again${roundsLeft > 0 ? "" : " (this is the last time the checks are run for you)"}. Only if you are sure a check asks for something the user's request does not: keep your change as it is, finish, and say in your summary which check is wrong and why.`,
  ].join("\n");
}
