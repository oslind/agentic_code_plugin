/**
 * A JavaScript draft that cannot load is never accepted. A file that mixes ES modules (import/export) with CommonJS
 * (require/module.exports) does not load in Node. Small models write that
 * mix when asked to "import" something into a CommonJS file (e2e runs 3 to 5),
 * and model reviews kept accepting it, so the drafts are checked here, by rule.
 */

const ESM = /^\s*(import\s+[\w{*]|import\s+["']|export\s+(default\b|const\b|let\b|var\b|function\b|class\b|async\b|\{|\*))/m;
const CJS = /\bmodule\.exports\b|^\s*exports\.\w+\s*=|\brequire\s*\(\s*["']/m;

import * as vm from "vm";
import { posix } from "path";
import { ProjectFiles, WorkspaceSandbox } from "../tools/sandbox";

/** Heading of the problems section in draftsForReview(). Its lines are facts from this check. */
export const DRAFT_PROBLEMS_HEADING = "Problems the extension found in the drafts (checked by rule, not a model's opinion):";

function mixes(text: string): boolean {
  return ESM.test(text) && CJS.test(text);
}

/**
 * The syntax error in a CommonJS script, compiled (never run) the way Node wraps a module. Undefined when it
 * compiles, and for ES module files, which a plain script cannot compile.
 */
export function scriptSyntaxError(text: string): string | undefined {
  if (ESM.test(text)) return undefined;
  const body = text.replace(/^#!.*/, "");
  try {
    new vm.Script(`(function (exports, require, module, __filename, __dirname) {${body}\n})`);
    return undefined;
  } catch (err) {
    return err instanceof SyntaxError ? err.message : undefined;
  }
}

/**
 * Names a file exports that it never defines: `module.exports = { a, b }` or `export { a, b }` shorthand
 * whose name appears nowhere else in the file. Node throws a ReferenceError when it loads such a file.
 * Run 6D: a sub-agent's only edit added toKelvin to module.exports without writing the function.
 * Read by rule, never run. Only plain names are checked; `a: b`, `a as b` and spreads are left alone.
 */
export function undefinedExports(text: string): string[] {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  const lists = [...code.matchAll(/\bmodule\.exports\s*=\s*\{([^{}]*)\}/g), ...code.matchAll(/^\s*export\s*\{([^{}]*)\}\s*(?!from)/gm)];
  const missing: string[] = [];
  for (const m of lists) {
    const rest = code.slice(0, m.index) + code.slice(m.index! + m[0].length);
    for (const part of m[1]!.split(",")) {
      const name = part.trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name) || missing.includes(name)) continue;
      if (!new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(rest)) missing.push(name);
    }
  }
  return missing;
}

/**
 * One line per JavaScript draft that cannot load and did not have that problem before: it mixes the two
 * module styles, or (as a CommonJS file) it has a syntax error. Run 5 accepted a test.js with its new
 * tests pasted after the closing brace.
 */
export function moduleStyleProblems(changes: { path: string; original: string | null; proposed: string }[], project?: ModuleStyle): string[] {
  const problems: string[] = [];
  for (const c of changes) {
    if (!/\.(c|m)?js$/i.test(c.path)) continue;
    // Run 10: a new config.js and a rewritten thermostat.js were both pure ES modules in a CommonJS project:
    // nothing mixed within a file, and Node could not load them with the rest.
    if (project === "commonjs" && /\.js$/i.test(c.path) && ESM.test(c.proposed) && !CJS.test(c.proposed) && !(c.original !== null && ESM.test(c.original))) {
      problems.push(`${c.path} uses import/export, but this project uses CommonJS (package.json has no "type": "module" and its files use require and module.exports), so it cannot load with the rest. Use require(...) and module.exports.`);
      continue;
    }
    // Run 16 repeat 2, new-module-esm: a new format.js used exports.x in a "type": "module" project, and main.js's import threw.
    if (project === "module" && /\.js$/i.test(c.path) && CJS.test(c.proposed) && !ESM.test(c.proposed) && !(c.original !== null && CJS.test(c.original))) {
      problems.push(`${c.path} uses require/module.exports, but this project is an ES module project (package.json has "type": "module"), so it cannot load with the rest. Use import and export.`);
      continue;
    }
    if (mixes(c.proposed) && !(c.original !== null && mixes(c.original))) {
      problems.push(`${c.path} uses both import/export and require/module.exports, so Node cannot load it. Use one module style, the one the rest of the file and project uses.`);
      continue;
    }
    const undefinedNow = undefinedExports(c.proposed).filter((n) => c.original === null || !undefinedExports(c.original).includes(n));
    if (undefinedNow.length) {
      problems.push(`${c.path} exports ${undefinedNow.join(", ")} but never defines ${undefinedNow.length === 1 ? "it" : "them"}, so loading it throws a ReferenceError. Write the missing code.`);
      continue;
    }
    if (/\.mjs$/i.test(c.path)) continue;
    const error = scriptSyntaxError(c.proposed);
    if (error && !(c.original !== null && scriptSyntaxError(c.original))) problems.push(`${c.path} has a syntax error, so it cannot load: ${error.slice(0, 160)}. Fix the code around it.`);
  }
  return problems;
}

/** True when a JavaScript text exports `name` in any common form. */
function exportsName(text: string, name: string): boolean {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  const n = name.replace(/\$/g, "\\$");
  const word = `(?<![\\w$])${n}(?![\\w$])`;
  if (new RegExp(`\\b(?:module\\.)?exports\\.${n}\\s*=`).test(code)) return true;
  if (new RegExp(`\\bmodule\\.exports\\s*=\\s*${n}\\s*;?\\s*$`, "m").test(code)) return true;
  if (new RegExp(`^\\s*export\\s+(?:default\\s+)?(?:async\\s+)?(?:function\\*?|const|let|var|class)\\s+${n}(?![\\w$])`, "m").test(code)) return true;
  if (new RegExp(`^\\s*export\\s+default\\s+${n}\\s*;?\\s*$`, "m").test(code)) return true;
  const lists = [...code.matchAll(/\bmodule\.exports\s*=\s*\{([^{}]*)\}/g), ...code.matchAll(/^\s*export\s*\{([^{}]*)\}/gm), ...code.matchAll(/\bObject\.assign\s*\(\s*(?:module\.)?exports\s*,\s*\{([^{}]*)\}/g)];
  return lists.some((m) => new RegExp(word).test(m[1]!));
}

/**
 * Functions a draft adds that the request says to export, but the file does not export. Run 12B: "add
 * median(readings) to src/stats.js and export it" was inserted with insert_lines, module.exports further down
 * was never touched, and the review and verification both accepted it. Only names that `said` mentions in the
 * same sentence or clause as the word "export" count, so a helper the request never named is left alone.
 */
export function unexportedProblems(changes: { path: string; original: string | null; proposed: string }[], said: string | undefined): string[] {
  if (!said || !/\bexport/i.test(said)) return [];
  const clauses = said.split(/[.;!?](?=\s|$)|\n|\band\s+(?:add|create|change|make|write)\b/i).filter((c) => /\bexport/i.test(c));
  const problems: string[] = [];
  for (const c of changes) {
    if (!/\.(c|m)?[jt]s$/i.test(c.path)) continue;
    const wanted = newFunctionNames(c.original, c.proposed).filter((name) => clauses.some((cl) => new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(cl)));
    const missing = wanted.filter((name) => !exportsName(c.proposed, name));
    if (missing.length) {
      const list = missing.join(", ");
      problems.push(`${c.path} defines ${list}, which the request says to export, but does not export ${missing.length === 1 ? "it" : "them"}, so other files cannot use ${missing.length === 1 ? "it" : "them"}. Add ${missing.length === 1 ? "it" : "them"} to the file's exports (module.exports or export, as the file already does).`);
    }
  }
  return problems;
}

/**
 * Whether a module's text gives other files a property `name`: true, false, or undefined when its shape cannot
 * be read by rule (spreads, computed exports, nothing exported at all).
 */
export function exportsProperty(text: string, name: string): boolean | undefined {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  const n = name.replace(/\$/g, "\\$");
  const word = new RegExp(`(?<![\\w$.])${n}(?![\\w$])`);
  if (new RegExp(`\\b(?:module\\.)?exports\\.${n}\\s*=`).test(code)) return true;
  if (new RegExp(`^\\s*export\\s+(?:async\\s+)?(?:function\\*?|const|let|var|class)\\s+${n}(?![\\w$])`, "m").test(code)) return true;
  const lists = [...code.matchAll(/^\s*export\s*\{([^{}]*)\}/gm)].map((m) => m[1]!.split(",").map((p) => p.trim().split(/\s+as\s+/).pop()!.trim()));
  if (lists.some((l) => l.includes(name))) return true;
  const objects = [...code.matchAll(/\bmodule\.exports\s*=\s*\{([^{}]*)\}/g), ...code.matchAll(/\bObject\.assign\s*\(\s*(?:module\.)?exports\s*,\s*\{([^{}]*)\}/g)];
  if (objects.some((m) => m[1]!.split(",").some((p) => word.test(p.split(":")[0]!)))) return true;
  if (objects.some((m) => /\.\.\./.test(m[1]!))) return undefined;
  // module.exports = something else (a function, a class, a name): the module is that one value.
  const single = /\bmodule\.exports\s*=\s*(?!\{)/.test(code);
  if (objects.length || single || lists.length || /^\s*export\s/m.test(code) || /\bexports\.\w+\s*=/.test(code)) return false;
  return undefined;
}

/**
 * Names a JavaScript draft takes from a project module (`const { a } = require('./x')`, `import { a } from './x.js'`)
 * that the module does not export, read with the drafts in place. Run 12B, new-module-used: format.js was
 * `module.exports = function formatTemp`, index.js took `{ formatTemp }` from it, and the program crashed with
 * "formatTemp is not a function" while the review and verification called it done.
 */
export async function importProblems(changes: { path: string; proposed: string }[], read: (path: string) => Promise<string | undefined>): Promise<string[]> {
  const problems: string[] = [];
  for (const c of changes) {
    if (!/\.(c|m)?js$/i.test(c.path)) continue;
    const code = c.proposed.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
    const takes = [
      ...[...code.matchAll(/\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)].map((m) => ({ names: m[1]!.split(",").map((p) => p.trim().split(":")[0]!.trim()), from: m[2]! })),
      ...[...code.matchAll(/^\s*import\s*\{([^{}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/gm)].map((m) => ({ names: m[1]!.split(",").map((p) => p.trim().split(/\s+as\s+/)[0]!.trim()), from: m[2]! })),
    ];
    // Run 16 repeat 1, new-module-used: `const formatTemp = require("./format")` took the whole { formatTemp } object,
    // and calling it threw. A whole-module require called as a function, from a module that exports an object with
    // that name in it, is a problem.
    for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)\s*;?\s*$/gm)) {
      const name = m[1]!;
      if (!new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}\\s*\\(`).test(code)) continue;
      const base = posix.normalize(posix.join(posix.dirname(c.path), m[2]!));
      for (const candidate of [base, `${base}.js`, `${base}.cjs`, `${base}/index.js`]) {
        const text = changes.find((d) => d.path === candidate)?.proposed ?? (await read(candidate).catch(() => undefined));
        if (text === undefined) continue;
        if (/\bmodule\.exports\s*=\s*\{/.test(text) && exportsProperty(text, name) === true) {
          problems.push(`${c.path} takes the whole module ${m[2]} as ${name} and calls ${name}(...), but ${candidate} exports an object ({ ${name}, ... }), so ${name} is that object and calling it throws "${name} is not a function". Write const { ${name} } = require("${m[2]}").`);
        }
        break;
      }
    }
    for (const t of takes) {
      const base = posix.normalize(posix.join(posix.dirname(c.path), t.from));
      let target: { path: string; text: string } | undefined;
      for (const candidate of [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`]) {
        const text = changes.find((d) => d.path === candidate)?.proposed ?? (await read(candidate).catch(() => undefined));
        if (text !== undefined) {
          target = { path: candidate, text };
          break;
        }
      }
      if (!target) continue;
      const missing = t.names.filter((n) => /^[A-Za-z_$][\w$]*$/.test(n) && exportsProperty(target!.text, n) === false);
      if (!missing.length) continue;
      const single = /\bmodule\.exports\s*=\s*(?!\{)/.test(target.text) ? ` (${target.path} sets module.exports to a single value, so { } takes nothing from it; export an object like module.exports = { ${missing.join(", ")} }, or import the value without { })` : "";
      problems.push(`${c.path} takes ${missing.join(", ")} from ${t.from}, but ${target.path} does not export ${missing.length === 1 ? "it" : "them"}${single}, so ${missing.length === 1 ? "it is" : "they are"} undefined and calling ${missing.length === 1 ? "it" : "them"} throws. Make the two files fit together.`);
    }
  }
  return problems;
}

/** The names a JavaScript module exports, as far as they can be read from its text. */
export function exportedNames(text: string): string[] {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  const names = new Set<string>();
  for (const m of code.matchAll(/\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) names.add(m[1]!);
  for (const m of code.matchAll(/^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]!);
  for (const m of code.matchAll(/^\s*export\s*\{([^{}]*)\}/gm)) for (const p of m[1]!.split(",")) names.add(p.trim().split(/\s+as\s+/).pop()!.trim());
  for (const m of [...code.matchAll(/\bmodule\.exports\s*=\s*\{([^{}]*)\}/g), ...code.matchAll(/\bObject\.assign\s*\(\s*(?:module\.)?exports\s*,\s*\{([^{}]*)\}/g)]) {
    for (const p of m[1]!.split(",")) names.add(p.split(":")[0]!.trim().replace(/\(.*$/s, "").replace(/^async\s+/, ""));
  }
  return [...names].filter((n) => /^[A-Za-z_$][\w$]*$/.test(n) && n !== "default");
}

/**
 * Names a draft of an existing JavaScript file no longer exports, when the user's words do not name them. Run 26,
 * only-this-file: "Add toKelvin to src/convert.js and export it" became module.exports = toKelvin, so toCelsius was
 * gone for index.js and test.js, and verification called it done.
 */
export function lostExports(changes: { path: string; original: string | null; proposed: string }[], userWords: string): string[] {
  const problems: string[] = [];
  for (const c of changes) {
    if (c.original === null || !/\.(c|m)?js$/i.test(c.path)) continue;
    const lost = exportedNames(c.original).filter((n) => exportsProperty(c.proposed, n) === false && !new RegExp(`(?<![\\w$])${n.replace(/\$/g, "\\$")}(?![\\w$])`).test(userWords));
    if (!lost.length) continue;
    problems.push(`${c.path} no longer exports ${lost.join(", ")}, which it exported before and the request does not ask to remove, so any file that takes ${lost.length === 1 ? "it" : "them"} from ${c.path} now gets undefined. Keep the old exports and add the new one next to them.`);
  }
  return problems;
}

/**
 * A draft that turns a module exporting an object of names into one whose module.exports is a single value, when the
 * user's words do not ask for that. Run 28, only-this-file: "Add a function toKelvin … and export it" to a file with
 * module.exports = { toCelsius } became module.exports = toKelvin; module.exports.toCelsius = toCelsius, so
 * require(...).toKelvin was undefined, and verification called it done.
 */
export function changedExportShape(changes: { path: string; original: string | null; proposed: string }[], userWords: string): string[] {
  if (/\b(?:default\s+export|export\s+default|single\s+(?:function|value|export)|module\.exports\s*=)/i.test(userWords)) return [];
  const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  const objectOf = (t: string) => /\bmodule\.exports\s*=\s*\{/.test(strip(t));
  const singleOf = (t: string) => /\bmodule\.exports\s*=\s*(?!\{)[^=\s]/.test(strip(t));
  const problems: string[] = [];
  for (const c of changes) {
    if (c.original === null || !/\.(c|m)?js$/i.test(c.path)) continue;
    if (!objectOf(c.original) || singleOf(c.original) || !singleOf(c.proposed)) continue;
    const added = exportedNames(c.proposed).filter((n) => !exportedNames(c.original!).includes(n));
    const single = /\bmodule\.exports\s*=\s*([A-Za-z_$][\w$]*)/.exec(strip(c.proposed))?.[1];
    const name = single ?? added[0];
    problems.push(`${c.path} exported an object of names (module.exports = { ... }), and the draft sets module.exports to a single value${name ? ` (${name})` : ""}, which the request does not ask for, so require("${c.path}")${name ? `.${name}` : ""} no longer works the way the module's other exports do. Keep module.exports = { ... } and add the new name to it${name ? `: module.exports = { ..., ${name} }` : ""}.`);
  }
  return problems;
}

/**
 * Names a draft of an existing JavaScript file still uses after it dropped the line that brought them in. Run 29,
 * rename-everywhere: renaming toCelsius in src/index.js lost `const { targetTemp } = require('./thermostat');`,
 * the program crashed with "targetTemp is not defined", and two fix-up rounds worked on the rename and the exports
 * instead of that line. The problem names the line to put back.
 */
export function droppedImports(changes: { path: string; original: string | null; proposed: string }[]): string[] {
  const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  const problems: string[] = [];
  for (const c of changes) {
    if (c.original === null || !/\.(c|m)?js$/i.test(c.path)) continue;
    const before = strip(c.original);
    const now = strip(c.proposed);
    const lines = before.split("\n");
    const imported: { name: string; line: string }[] = [];
    for (const line of lines) {
      const req = /^\s*(?:const|let|var)\s*(?:\{([^{}]*)\}|([A-Za-z_$][\w$]*))\s*=\s*require\(/.exec(line);
      const imp = /^\s*import\s+(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^{}]*)\})?\s*from\s/.exec(line);
      const names = req
        ? req[1] !== undefined
          ? req[1].split(",").map((p) => (p.includes(":") ? p.split(":")[1]! : p).trim())
          : [req[2]!]
        : imp
          ? [imp[1] ?? "", ...(imp[2] ?? "").split(",").map((p) => p.trim().split(/\s+as\s+/).pop()!.trim())]
          : [];
      for (const n of names) if (/^[A-Za-z_$][\w$]*$/.test(n)) imported.push({ name: n, line: line.trim() });
    }
    const lost = imported.filter(({ name }) => {
      const n = name.replace(/\$/g, "\\$");
      const used = new RegExp(`(?<![\\w$.])${n}(?![\\w$])`).test(now);
      const bound =
        new RegExp(`\\b(?:const|let|var|function\\*?|class)\\s+${n}(?![\\w$])`).test(now) ||
        new RegExp(`(?:const|let|var)\\s*\\{[^{}]*(?<![\\w$])${n}(?![\\w$])[^{}]*\\}\\s*=`).test(now) ||
        new RegExp(`^\\s*import\\b[^\\n]*(?<![\\w$])${n}(?![\\w$])`, "m").test(now) ||
        new RegExp(`\\(\\s*[^)]*(?<![\\w$])${n}(?![\\w$])[^)]*\\)\\s*(?:=>|\\{)`).test(now);
      return used && !bound;
    });
    for (const l of lost) problems.push(`${c.path} still uses ${l.name} but no longer imports it, so it throws "${l.name} is not defined". The original file had: ${l.line} Put that back (with any rename the request asks for).`);
  }
  return problems;
}

/** The problem lines inside a draftsForReview() text, if any. */
export function draftProblemsOf(drafts: string): string[] {
  const at = drafts.lastIndexOf(DRAFT_PROBLEMS_HEADING);
  if (at < 0) return [];
  return drafts
    .slice(at + DRAFT_PROBLEMS_HEADING.length)
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim())
    .filter(Boolean);
}

/**
 * Array indexes that are half a length: not a whole number when the length is
 * odd, so the element is undefined in JavaScript. Run 9 and 10: qwen wrote
 * median() as sorted[sorted.length / 2] in four of about ten runs, and neither
 * its tests nor the review ran the odd case. A hint, not a load problem: the
 * code may only use it for even lengths.
 */
export function halfIndexHints(path: string, text: string): string[] {
  if (!/\.(c|m)?[jt]sx?$/i.test(path)) return [];
  const hints: string[] = [];
  const direct = text.match(/\[\s*[\w.]+\.length\s*\/\s*2\s*\]/);
  if (direct) hints.push(`${path}: \`${direct[0]}\` is not a whole number when the length is odd, so it gives undefined. Use Math.floor(... / 2) where the odd case needs the middle element.`);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*([\w.]+)\.length\s*\/\s*2\s*;/g)) {
    const name = m[1]!;
    if (new RegExp(`\\[\\s*${name}\\s*\\]`).test(text)) {
      hints.push(`${path}: \`${name} = ${m[2]}.length / 2\` is not a whole number when the length is odd, so \`[${name}]\` gives undefined then. Use Math.floor(${m[2]}.length / 2) for the odd case.`);
    }
  }
  return hints;
}

/**
 * A default export added to a file that only had named exports. Run 10,
 * esm-project: "add multiply and export it" became `export default function
 * multiply`, so `import { multiply }` found nothing.
 */
export function exportStyleHints(path: string, before: string | null, after: string): string[] {
  if (!before || !/\.(c|m)?[jt]sx?$/i.test(path)) return [];
  const named = /^\s*export\s+(async\s+)?(function|const|let|class)\b|^\s*export\s*\{/m;
  const def = /^\s*export\s+default\b/m;
  if (named.test(before) && !def.test(before) && def.test(after)) {
    return [`${path} only had named exports (export function ...), and the draft adds a default export, so \`import { name }\` will not find it. Unless the user asked for a default export, use a named one like the rest of the file.`];
  }
  return [];
}

/** Names of functions a draft defines that the original did not. */
export function newFunctionNames(before: string | null, after: string): string[] {
  const names = (text: string) =>
    new Set([...text.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)|^\s*def\s+([A-Za-z_]\w*)/gm)].map((m) => (m[1] ?? m[2] ?? m[3])!));
  const old = names(before ?? "");
  return [...names(after)].filter((n) => !old.has(n));
}

/** True for a path that looks like a test file. */
export function isTestPath(p: string): boolean {
  return /(^|\/)(test|tests|__tests__|spec)(\/|\.[cm]?[jt]sx?$|\.py$)|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/i.test(p);
}

/**
 * New functions that no test file mentions: a passing test command says
 * nothing about them. Run 10, esm-project: "tests passed for the function's
 * correctness" while the only test called add(). `tests` is the text of the
 * project's test files with the drafts applied.
 */
export function untestedFunctions(changes: { path: string; original: string | null; proposed: string }[], tests: string): string[] {
  const out: string[] = [];
  for (const c of changes) {
    if (isTestPath(c.path) || !/\.(c|m)?[jt]sx?$|\.py$/i.test(c.path)) continue;
    for (const n of newFunctionNames(c.original, c.proposed)) if (!new RegExp(`\\b${n.replace(/\$/g, "\\$")}\\b`).test(tests)) out.push(n);
  }
  return out;
}

/**
 * True when the drafts call `name` from a line that does not declare it: a helper the changed code uses. The
 * tests reach such a function through the code that calls it. Comparison attempt 6: `_group_values` was split
 * into helpers, 186 tests passed through it, and the review was told that "a passing test command says nothing
 * about" the helpers, because no test file has their names. It sent the finished change back.
 */
export function calledInDrafts(changes: { proposed: string }[], name: string): boolean {
  const n = name.replace(/\$/g, "\\$");
  const declares = new RegExp(`^\\s*(?:export\\s+)?(?:(?:async\\s+)?(?:def|function\\*?)\\s+${n}\\b|(?:const|let|var)\\s+${n}\\s*=)`);
  const calls = new RegExp(`(?<![\\w$])${n}\\s*\\(`);
  return changes.some((c) => c.proposed.split("\n").some((line) => calls.test(line) && !declares.test(line)));
}

/** The project's test files on disk (a bounded read), for untestedFunctions(). Workspace-only. */
export async function projectTestText(files: Pick<ProjectFiles, "readFile" | "listFiles">): Promise<string> {
  const list = (await files.listFiles("**", 2000).catch(() => [] as string[])).filter(isTestPath).slice(0, 40);
  const texts: string[] = [];
  let total = 0;
  for (const f of list) {
    const t = await files.readFile(f, 100_000).catch(() => "");
    total += t.length;
    if (total > 400_000) break;
    texts.push(t);
  }
  return texts.join("\n");
}

export type ModuleStyle = "commonjs" | "module";

/**
 * The project's module style, when it is clear: "module" when package.json says "type": "module";
 * "commonjs" when package.json says nothing and the project's own .js files use require/module.exports
 * and none uses import/export (a bundled front end may use import in .js files without "type"). Undefined otherwise.
 */
export async function projectModuleStyle(files: Pick<ProjectFiles, "readFile" | "readHead" | "listFiles">): Promise<ModuleStyle | undefined> {
  let pkg: { type?: unknown };
  try {
    pkg = JSON.parse(await files.readFile("package.json", 200_000)) as { type?: unknown };
  } catch {
    return undefined;
  }
  if (pkg.type === "module") return "module";
  if (pkg.type !== undefined && pkg.type !== "commonjs") return undefined;
  const js = (await files.listFiles("**/*.js", 200).catch(() => [] as string[])).filter((f) => !/(^|\/)(node_modules|dist|build|out)\//.test(f)).slice(0, 30);
  let cjs = 0;
  for (const f of js) {
    const head = await files.readHead(f, 20_000).catch(() => undefined);
    const text = head?.text ?? "";
    if (ESM.test(text)) return undefined;
    if (CJS.test(text)) cjs++;
  }
  return cjs > 0 ? "commonjs" : undefined;
}

const styleCache = new Map<string, { at: number; style: Promise<ModuleStyle | undefined> }>();

/** projectModuleStyle() of the project on disk (never of drafts), remembered for a minute. */
export function moduleStyleOf(root: string, now = Date.now()): Promise<ModuleStyle | undefined> {
  const hit = styleCache.get(root);
  if (hit && now - hit.at < 60_000) return hit.style;
  const style = WorkspaceSandbox.create(root).then(projectModuleStyle, () => undefined);
  styleCache.set(root, { at: now, style });
  return style;
}

/**
 * A doc comment ("/** ... *\/") a draft put as the first thing inside a function's body, where it documents
 * nothing. Run 13, project-skill-trusted: `function toKelvin(celsius) { /** Converts ...` was accepted by the
 * review and verification as "added with JSDoc".
 */
export function docInsideBody(changes: { path: string; original: string | null; proposed: string }[]): string[] {
  const out: string[] = [];
  const head = /\b(?:function\s*\*?\s*([\w$]*)\s*\([^)]*\)|([\w$]+)\s*\([^)]*\)|=>)\s*\{\s*$/;
  for (const c of changes) {
    if (!/\.(c|m)?[jt]sx?$/i.test(c.path)) continue;
    const before = new Set((c.original ?? "").split("\n").map((l) => l.trim()));
    const lines = c.proposed.split("\n");
    for (let i = 0; i + 1 < lines.length; i++) {
      const m = head.exec(lines[i]!);
      const next = lines[i + 1]!.trim();
      if (!m || !next.startsWith("/**") || before.has(next)) continue;
      const name = m[1] || m[2] || "the function";
      out.push(`In ${c.path}, the doc comment at line ${i + 2} is inside the body of ${name}; a doc comment goes on the lines just above the function, not after its opening brace.`);
    }
    // The same, written on the line of the opening brace.
    for (const [i, l] of lines.entries()) {
      if (/\)\s*\{\s*\/\*\*/.test(l) && !before.has(l.trim())) out.push(`In ${c.path}, the doc comment on line ${i + 1} is inside a function body; put it on the lines just above the function.`);
    }
  }
  return out;
}

/** Names of top-level JavaScript functions declared more than once in the text, with the line of each declaration. */
export function duplicateDeclarations(text: string): Map<string, number[]> {
  const seen = new Map<string, number[]>();
  const re = /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)\s*\(|^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/;
  text.split("\n").forEach((line, i) => {
    const m = re.exec(line);
    const name = m?.[1] ?? m?.[2];
    if (name) seen.set(name, [...(seen.get(name) ?? []), i + 1]);
  });
  return new Map([...seen].filter(([, lines]) => lines.length > 1));
}

/**
 * Functions a draft declares twice where the original did not. Run 14, project-skill-trusted: a sub-agent added a
 * second toKelvin, every replace_in_file on it then failed with "occurs 2 times", and the run hit its time limit.
 */
export function duplicateFunctions(changes: { path: string; original: string | null; proposed: string }[]): string[] {
  const out: string[] = [];
  for (const c of changes) {
    if (!/\.(c|m)?[jt]sx?$/i.test(c.path)) continue;
    const before = duplicateDeclarations(c.original ?? "");
    for (const [name, lines] of duplicateDeclarations(c.proposed)) {
      if ((before.get(name)?.length ?? 0) >= lines.length) continue;
      out.push(`${c.path} now declares ${name} ${lines.length} times (lines ${lines.join(", ")}); keep one and delete the others.`);
    }
  }
  return out;
}

/** The most of a function body read, and the largest text looked at: bounds the work (Gemini audit LOW-2). */
const MAX_BODY_CHARS = 50_000;
const MAX_TEXT_CHARS = 500_000;

/**
 * Where the block opened at `open` closes: braces counted outside strings and comments (a "{" in a string no
 * longer runs every function to the end of the file). Stops after MAX_BODY_CHARS.
 */
function bodyEnd(text: string, open: number): number {
  const stop = Math.min(text.length, open + MAX_BODY_CHARS);
  let depth = 0;
  for (let i = open; i < stop; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? stop : nl;
    } else if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? stop : close + 1;
    } else if (c === '"' || c === "'" || c === "`") {
      for (i++; i < stop && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return stop - 1;
}

/** Top-level functions of a JavaScript text by name, with their whole text (brace counted outside strings and comments). */
function functionBodies(text: string): Map<string, string> {
  const out = new Map<string, string>();
  if (text.length > MAX_TEXT_CHARS) return out;
  const re = /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)\s*\(|^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/gm;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = (m[1] ?? m[2])!;
    const open = text.indexOf("{", m.index);
    if (open < 0) continue;
    out.set(name, text.slice(m.index, bodyEnd(text, open) + 1).replace(/\s+/g, " "));
  }
  return out;
}

/**
 * Existing functions a draft changed that neither the user nor the task names. Run 13, parallel-changes: the
 * median task also "fixed" average(), and the review accepted it. Said as a fact for the review, not a refusal:
 * a requested change sometimes needs a helper changed too.
 */
export function unaskedFunctionChanges(changes: { path: string; original: string | null; proposed: string }[], said: string | undefined): string[] {
  if (!said) return [];
  const out: string[] = [];
  for (const c of changes) {
    if (c.original === null || isTestPath(c.path) || !/\.(c|m)?[jt]sx?$/i.test(c.path)) continue;
    const before = functionBodies(c.original);
    const after = functionBodies(c.proposed);
    for (const [name, body] of before) {
      const now = after.get(name);
      if (now === undefined || now === body) continue;
      if (new RegExp(`(^|[^\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(said)) continue;
      out.push(`${name}() in ${c.path} was changed, but neither the user nor the task names it. Unless the requested change cannot work without it, send it back and ask to restore ${name}() exactly as it was.`);
    }
  }
  return out;
}

const NOT_CALLS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "require", "console", "log", "super"]);

/** How often each function is called in a JavaScript text, comments left out roughly. */
function callCounts(text: string): Map<string, number> {
  const out = new Map<string, number>();
  const code = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = m[1]!;
    if (NOT_CALLS.has(name)) continue;
    out.set(name, (out.get(name) ?? 0) + 1);
  }
  return out;
}

/**
 * Calls a draft took out of a file that still exists, when the request names neither the function nor a removal.
 * Run 14, new-module-used: "use it to print the target" turned `toCelsius(70).toFixed(1)` into `formatTemp(70)`,
 * so the conversion was gone and the output read "70.0 °C"; review and verification accepted it.
 */
export function droppedCalls(changes: { path: string; original: string | null; proposed: string }[], said: string | undefined): string[] {
  if (!said) return [];
  const out: string[] = [];
  for (const c of changes) {
    if (c.original === null || isTestPath(c.path) || !/\.(c|m)?[jt]sx?$/i.test(c.path)) continue;
    const before = callCounts(c.original);
    const after = callCounts(c.proposed);
    for (const [name, n] of before) {
      if ((after.get(name) ?? 0) > 0) continue;
      if (new RegExp(`(^|[^\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(said)) continue;
      out.push(`${c.path} no longer calls ${name}() (it did ${n === 1 ? "once" : `${n} times`} before), and neither the user nor the task asks to remove it. Check that the drafts still do everything the old lines did: a new call usually wraps the old one (newFn(${name}(x))) instead of replacing it.`);
    }
  }
  return out;
}


/** Names a JavaScript text brings in with require or import (destructured or default), each with its module. */
function importedNames(text: string): { name: string; from: string }[] {
  const out: { name: string; from: string }[] = [];
  const list = (s: string, from: string) =>
    s.split(",").map((p) => p.trim().split(/\s*(?::|\bas\b)\s*/).pop()!.trim()).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n)).forEach((name) => out.push({ name, from }));
  for (const m of text.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*["'`]([^"'`]+)/g)) list(m[1]!, m[2]!);
  for (const m of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["'`]([^"'`]+)["'`]\s*\)\s*\.\s*[A-Za-z_$]/g)) out.push({ name: m[1]!, from: m[2]! });
  for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'`]([^"'`]+)/g)) list(m[1]!, m[2]!);
  for (const m of text.matchAll(/import\s+([A-Za-z_$][\w$]*)\s*from\s*["'`]([^"'`]+)/g)) out.push({ name: m[1]!, from: m[2]! });
  return out;
}

/**
 * Names a draft newly imports but never uses anywhere else in the file. Only imports from a module the file did not import before. Run 16, new-module-used: src/index.js got
 * `const { formatTemp } = require("./format")` and nothing called it, and the final reply said formatTemp was used.
 */
export function unusedImports(changes: { path: string; original: string | null; proposed: string }[]): string[] {
  return unusedImportNames(changes).map((u) => `${u.path} imports ${u.name} but never uses it: an import alone does not use it. Call ${u.name} where the request needs it, or remove the import.`);
}

/** The names behind unusedImports(), for a differently worded note right after a write. */
export function unusedImportNames(changes: { path: string; original: string | null; proposed: string }[]): { path: string; name: string }[] {
  const out: { path: string; name: string }[] = [];
  for (const c of changes) {
    if (!/\.(c|m)?[jt]sx?$/i.test(c.path)) continue;
    // Only modules the file did not import before: a half-done rename of an existing import is renameLeftovers' job.
    const had = new Set(c.original === null ? [] : importedNames(c.original).map((i) => i.from));
    const code = c.proposed.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const name of new Set(importedNames(c.proposed).filter((i) => !had.has(i.from)).map((i) => i.name))) {
      const uses = code.match(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`, "g"))?.length ?? 0;
      if (uses <= 1) out.push({ path: c.path, name });
    }
  }
  return out;
}
