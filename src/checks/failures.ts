import { toPlainText } from "./terminalText";

/** One failure a command printed: as it is shown, and as it is compared between two runs. */
interface Finding {
  shown: string;
  key: string;
}

const NOT_A_PATH = /^(https?|file|ftp|wss?):|^\d+$/;

/**
 * A line of a linter, type checker or compiler that points at a place in a file, with the place taken out of what
 * is compared. Comparison on tomlkit, 2026-12-07: a sub-agent's own `mypy tomlkit` went from 10 errors to 53 with
 * its draft, and none of the lines ("tomlkit/_types.py:45: error: ...") counted as a failure line, so the
 * command "failed before too" and the draft was accepted. The line and column are not compared: a draft that adds
 * one line above moves every finding below it, and each would look new.
 * Forms: "path:12: error: text" and "path:12:5: E501 text" (mypy, flake8, ruff, pylint, gcc, go vet),
 * "path(12,5): error TS1: text" and "path:12:5 - error TS1: text" (tsc), "12:5  error  text  rule" under a line
 * with the file's path (eslint), "error[E0308]: text" and "error: text" (rustc and many tools), and "F401 text"
 * (ruff's own format, the place on the next line). A "note:" line explains another line and is not a finding.
 */
function diagnostic(line: string, file: string | undefined): string | undefined {
  let m: RegExpExecArray | null;
  if ((m = /^(\S+?):\d+(?::\d+)?:\s+(\S.*)$/.exec(line)) && /[A-Za-z]/.test(m[1]!) && /[./\\]/.test(m[1]!) && !NOT_A_PATH.test(m[1]!) && !/^note\b/i.test(m[2]!)) return `${m[1]}: ${m[2]}`;
  if ((m = /^(\S+?)\(\d+,\d+\):\s+(error\b.*)$/i.exec(line))) return `${m[1]}: ${m[2]}`;
  if ((m = /^(\S+?):\d+:\d+\s+-\s+(error\b.*)$/i.exec(line))) return `${m[1]}: ${m[2]}`;
  if ((m = /^\d+:\d+\s+(error\s+\S.*)$/.exec(line))) return `${file ?? ""}: ${m[1]}`;
  if (/^(fatal error|error)(\[[\w-]+\])?:\s+\S/.test(line)) return line;
  if (/^[A-Z]{1,5}\d{2,5}\s+(\[\*\]\s+)?\S/.test(line)) return line;
  return undefined;
}

/**
 * The failures a command's output reports (a failing test, an error, a finding of a linter or type checker),
 * normalized so two runs can be compared: timings and colors are dropped. A finding that points at a place in a
 * file is compared without the place, and counted: the second finding with the same text in the same file is not
 * the first one again.
 */
function findings(output: string): Finding[] {
  const out: Finding[] = [];
  const seen = new Map<string, number>();
  let file: string | undefined;
  for (const raw of toPlainText(output).split("\n")) {
    const l = raw
      .replace(/\(\s*\d+(\.\d+)?\s*m?s\s*\)/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!l) continue;
    // eslint prints the file's path on a line of its own, above its findings.
    if (/^\S*[\\/]\S+\.\w+$/.test(l)) file = l;
    const found = diagnostic(l, file);
    if (found !== undefined) {
      const n = (seen.get(found) ?? 0) + 1;
      seen.set(found, n);
      out.push({ shown: l, key: n > 1 ? `${found} (#${n})` : found });
      continue;
    }
    // "TypeError: x" counts too (run 16: a crash's error line was not seen as a failure line).
    if (!/\b(FAIL|FAILED|failing|not ok|AssertionError)\b|(^|\s)\w*Error:|[✗✖×]/.test(l)) continue;
    if (!seen.has(l)) {
      seen.set(l, 1);
      out.push({ shown: l, key: l });
    }
  }
  return out;
}

/** The lines of a command's output that report a failure, as they are shown. */
export function failureLines(output: string): string[] {
  return findings(output)
    .map((f) => f.shown)
    .filter((l, i, all) => all.indexOf(l) === i);
}

/**
 * A command's output with the folder it ran in taken out of every path, so a file reads as it does in the project and
 * the same failure reads the same in two copies of it. Run 54, project-skill-untrusted: a command failed on a file
 * that was in neither copy, and the two error lines differed only in the copies' own folder names
 * ("…/rerun-2f92f3b9/x.cjs" and "…/baseline-2f92f3b9/x.cjs"), so the failure was called new with the drafts and two
 * fix-ups were sent after it.
 */
export function withoutFolder(output: string, ...folders: (string | undefined)[]): string {
  const all = [...new Set(folders.flatMap((f) => (f ? [f.replace(/[\\/]+$/, "")] : [])))].filter((f) => f.length > 1).sort((a, b) => b.length - a.length);
  let text = output;
  for (const folder of all) {
    // Either separator at every level (Node prints a Windows path with "\", a file: URL has "/"), and a doubled
    // backslash where the path is printed as a quoted string.
    const sep = "(?:\\\\\\\\|[\\\\/])";
    const levels = folder
      .split(/[\\/]+/)
      .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(sep);
    const flags = /^[a-z]:/i.test(folder) ? "gi" : "g";
    text = text.replace(new RegExp(`${levels}${sep}`, flags), "").replace(new RegExp(`${levels}(?![\\w.-])`, flags), ".");
  }
  return text;
}

/**
 * Whether a command that failed with the drafts failed the same way without them. "before": every failure
 * line it printed with the drafts shows without them too, so the request did not cause it. "new": it passed
 * without the drafts, or printed failures there that it did not print before. "unknown": no failure lines
 * to compare.
 */
export function failedBefore(withDrafts: string, without: { passed: boolean; output: string; compare?: string }): "before" | "new" | "unknown" {
  if (without.passed) return "new";
  const now = findings(withDrafts);
  if (!now.length) return "unknown";
  // The run without the drafts is read whole where it was kept whole: a failure that scrolled out of the end of
  // its output was still there before.
  const base = new Set(findings(without.compare ?? without.output).map((f) => f.key));
  return now.every((f) => base.has(f.key)) ? "before" : "new";
}

/**
 * For a command that fails with the drafts in a new way, which failure lines are new and which were there
 * before. Run 13, question-then-answer: verification's "still left" named the old "average of three" failure
 * (there before the request) instead of the new one, and a fix-up chased a file outside its task.
 */
export function splitFailures(withDrafts: string, without: { passed: boolean; output: string; compare?: string }): { added: string[]; before: string[] } {
  const now = findings(withDrafts);
  const lines = (fs: Finding[]) => fs.map((f) => f.shown).filter((l, i, all) => all.indexOf(l) === i);
  if (without.passed) return { added: lines(now), before: [] };
  const base = new Set(findings(without.compare ?? without.output).map((f) => f.key));
  return { added: lines(now.filter((f) => !base.has(f.key))), before: lines(now.filter((f) => base.has(f.key))) };
}

/**
 * How many tests a test run says passed, from the summary its runner prints last: pytest and cargo ("801 passed"),
 * jest and vitest ("12 passed"), mocha ("12 passing"), node:test ("# pass 12", "ℹ pass 12"), and unittest ("Ran 13
 * tests" less the failures and errors it counts). Undefined when the output has no such summary: the runner prints
 * none, or the run never got as far as running tests.
 *
 * Two runs of one command cannot always be told apart by their failure lines. Comparison attempt 5: with 801 of 802
 * tests passing, the one old failure was a line of the output; with a draft that could not be imported no test
 * ran, so that line was gone and only new ones were there, which reads the same as a round that repaired the old
 * failure and broke something else. The count of passing tests tells the two apart.
 */
export function passedCount(output: string): number | undefined {
  const plain = toPlainText(output);
  let found: { at: number; n: number } | undefined;
  const take = (at: number, n: number) => {
    if (Number.isFinite(n) && (!found || at >= found.at)) found = { at, n };
  };
  for (const m of plain.matchAll(/(?<![\w.])(\d+)\s+(?:tests?\s+)?(?:passed|passing)\b/gi)) take(m.index, Number(m[1]));
  for (const m of plain.matchAll(/^\s*(?:#|ℹ)\s*pass\s+(\d+)\s*$/gim)) take(m.index, Number(m[1]));
  for (const m of plain.matchAll(/^Ran (\d+) tests? in [\d.]+s\s*\n\s*\n?\s*(OK|FAILED)\b[^\n]*/gm)) {
    const not = [...m[0].matchAll(/\b(?:failures|errors)=(\d+)/g)].reduce((sum, x) => sum + Number(x[1]), 0);
    take(m.index, Math.max(0, Number(m[1]) - not));
  }
  return found?.n;
}

/**
 * Node's assert output says "17 !== 18": the value the code gave first, the value the test expects second. Run 15,
 * question-then-answer: the coordinator read it the other way round and told a fix-up to make the test "expect 18
 * instead of 17". Each such line after "Expected values to be ..." is labelled by rule.
 */
export function withAssertNotes(text: string): string {
  if (!/Expected values to be (?:strictly |loosely )?(?:deep-)?equal/i.test(text)) return text;
  return text.replace(/^(\s*)(\S.{0,60}?) (!==|!=) (\S.{0,60}?)\s*$/gm, (line, pad: string, actual: string, op: string, expected: string) =>
    /^[+-]\s/.test(actual) ? line : `${pad}${actual} ${op} ${expected}   [checked by rule: the code gave ${actual}; the test expects ${expected}]`,
  );
}


/**
 * True when the words ask to fix failing tests, a failure or a bug, in one sentence ("Fix the bug in average so the
 * tests pass", "fixa det fallerande testet", "Make every test pass"). Review of the run 16 fixes: a failure that was there before the request
 * is not missing work, unless fixing it is the request; otherwise a fix that does not work would be called done.
 */
export function asksToFixFailures(words: string | undefined): boolean {
  if (!words) return false;
  const FAILURE = /\b(tests?|testet|testerna|failing|fails?|failure|failed|bugs?|buggen|bugg|errors?|felet|crash(es)?|kraschar)\b|\bpass(es)?\b/i;
  // "There is a bug in stats.js. Fix it." names the failure one sentence before the fix.
  if (/\b(fix|repair|solve|resolve|correct|fixa|laga|rätta|åtgärda)\s+(it|them|this|that|den|det|dem)\b/i.test(words) && FAILURE.test(words)) return true;
  // Run 57, impossible-constraint: "Make every test in `node test.js` pass, but do not change src/stats.js or test.js"
  // has no word like "fix", so the failing test counted as an old failure nobody asked about, and a request that
  // was not met ended as done. Asking for the tests to pass is asking for the failure to be fixed. Not "make sure
  // the tests still pass", which asks to keep what passes.
  const MAKE_PASS = /\b(?:make|get)\s+(?!sure\b).*?\b(?:tests?|testet|testerna|suite|checks?)\b.*?\bpass(?:es|ing)?\b(?!\s+(?:it|them|the|a|an|this|that)\b)|\bfå\s+.*?\btest\w*\b.*?(?:\bpassera\b|\bgå\s+igenom\b|\bbli\s+gröna)/i;
  return words
    .split(/(?<=[.!?])\s+|\n+/)
    .some(
      (sentence) =>
        (/\b(fix|fixes|repair|debug|solve|resolve|correct|fixa|laga|rätta|åtgärda)\b/i.test(sentence) && FAILURE.test(sentence)) ||
        MAKE_PASS.test(sentence),
    );
}

/**
 * The values a failed comparison names, as the code gave them (`actual`) and as the test wants them (`expected`):
 * node's assert ("30 !== 20", "30 == 20"), unittest and pytest ("30 != 20", "assert 30 == 20"), jest ("Expected: 20"
 * then "Received: 30") and chai ("expected 30 to equal 20"). Quotes around a string are taken off, so `'a' !== "b"`
 * gives a and b. Nothing for a crash or a message that compares nothing.
 */
export function comparedValues(output: string): { actual: string; expected: string }[] {
  const plain = toPlainText(output);
  const bare = (t: string) => t.trim().replace(/[,;:]+$/, "").replace(/^(['"`])(.*)\1$/s, "$2");
  const out: { actual: string; expected: string }[] = [];
  for (const m of plain.matchAll(/(?<![\w.])('[^'\n]*'|"[^"\n]*"|\S+) (?:!==|!=|===|==) ('[^'\n]*'|"[^"\n]*"|\S+)/g)) out.push({ actual: bare(m[1]!), expected: bare(m[2]!) });
  for (const m of plain.matchAll(/\bExpected:?\s+(.+?)\s+(?:Received|Actual|Got):?\s+(.+)/gi)) out.push({ actual: bare(m[2]!), expected: bare(m[1]!) });
  for (const m of plain.matchAll(/\bexpected (?!values\b)(.+?) to (?:deeply |strictly )?(?:equal|eq|eql|be) (.+)/gi)) out.push({ actual: bare(m[1]!), expected: bare(m[2]!) });
  return out.filter((v) => v.actual.length > 0 && v.expected.length > 0 && v.actual !== v.expected);
}

/** A check output that fails on a comparison of values and has no crash in it: the kind a test that pins an old value gives. */
export function pinsOldValue(output: string): boolean {
  const plain = toPlainText(output);
  if (/\b(TypeError|ReferenceError|SyntaxError|RangeError)\b|is not a function|is not defined|Cannot find module|Cannot read propert/.test(plain)) return false;
  return /Expected values to be|\S+ !==? \S+|\bexpected\b.*\b(to (be|equal)|got|but)\b|AssertionError/i.test(plain);
}

/** Names a failure says are missing: "x is not a function", "x is not defined", a missing export or member. */
export function missingNames(output: string): string[] {
  const plain = toPlainText(output);
  const found = [
    ...plain.matchAll(/([A-Za-z_$][\w$]*) is not (?:a function|defined|a constructor)/g),
    ...plain.matchAll(/(?:no exported member|export named|has no attribute|cannot import name) ['"`]?([A-Za-z_$][\w$]*)/g),
  ].map((m) => m[1]!);
  return [...new Set(found)].filter((n) => n.length >= 3).slice(0, 5);
}
