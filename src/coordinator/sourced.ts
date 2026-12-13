import { PendingChange } from "../state/types";

/**
 * Numbers in the drafts that come from nowhere: in neither the user's words nor any file of the project before the
 * work. Run 57, readme-section: asked to list each mode with its target temperature, a sub-agent found no code (it
 * searched for a literal phrase and listed `src/**\/*.ts` in a project of .js files), wrote "Heating (22°C), Cooling
 * (18°C), Eco (15°C)", said so only in its thinking, and the review and the verification, which had no code in front
 * of them, passed it. Nothing compared the numbers in the document with the code.
 *
 * This is a lookup, not a reading and not a rule about documents: every number a draft adds is looked for in the
 * user's words, in the project as it was, and in what the request's own commands printed (comparison on tomlkit,
 * 2026-12-07: a results file may quote "801 passed, 1 skipped", which is in no file; without the commands' output
 * as a source the honest count was "from nowhere" and "all tests passed" was not). A number found in neither is a fact for the reader ("the drafts hold
 * 22 and 15, which are in neither your request nor the project") and must be accounted for like a behaviour
 * difference; one the verifier cannot tie to the request is missing work. A number the request implies (17 for
 * "4 degrees instead of 3" below 21) is for the verifier to tie to the request; the lookup does not guess.
 *
 * Single digits are everywhere in code (indexes, 0 and 1, `n / 2`) and are left out; so are numbers inside a word
 * (utf8, f23, sha256) and version-like runs (1.0.0).
 *
 * Where it looks: documents and text, and test files, whose expected values are claims about what the code does.
 * Not source code: the offline score over 285 saved attempts (2026-12-03) found every number it raised in code to
 * be arithmetic or a constant the request implied (16 in randomBytes(16), hex.slice(8, 12), a hard-coded 16 for
 * "returns 16"), and none of the wrong results had a number in code that was not also in the project (the fixed
 * 21.0 of new-module-used is DEFAULT_TARGET; the 70 of rename-then-run-tests is in src/index.js).
 */

const CODE = /\.(c|m)?[jt]sx?$|\.(py|go|java|rs|rb|php|cs|kt|swift|c|h|cpp|hpp|sh|ps1)$/i;
const TEST = /(^|\/)(test|tests|__tests__|spec)(\/|\.[cm]?[jt]sx?$|\.py$)|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/i;
/** Generated, versioned or configuration files: their numbers are nobody's claim about the request. */
const GENERATED = /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.(lock|toml)|.*\.min\.js|.*\.map|.*\.svg|.*\.snap|.*\.ya?ml|.*\.toml|.*\.json|.*\.ini|.*\.lock)$/i;

/** Whether the lookup reads a file: text and documents, and test code; not other source code and not configuration. */
export function lookedUp(path: string): boolean {
  if (GENERATED.test(path)) return false;
  return !CODE.test(path) || TEST.test(path);
}

/**
 * A number as it stands in text, not part of a word or a longer number. A full stop after it is the end of a sentence
 * ("returns 16."), not a decimal point: only a digit after the point continues the number (1.0.0 is left out whole).
 */
const NUMBER = /(?<![\w.$-])-?(\d+\.\d+|\d{2,})(?!\w|\.\d)/g;

/** The numbers in a text, as canonical strings (21.0 and 21 are both "21"). */
export function numbersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(NUMBER)) {
    const n = Number(m[0]);
    if (Number.isFinite(n)) out.add(String(n));
  }
  return out;
}

/** The lines `proposed` has that `original` does not (or every line of a new file). */
export function addedLines(original: string | null, proposed: string): string[] {
  const had = new Set((original ?? "").split("\n").map((l) => l.trim()));
  return proposed.split("\n").filter((l) => l.trim() && !had.has(l.trim()));
}

export interface Unsourced {
  path: string;
  /** The numbers as the draft writes them, in order of appearance, each once. */
  numbers: string[];
  /** The added lines that hold them, for the reader. */
  lines: string[];
}

/**
 * For each drafted file the lookup reads (lookedUp), the numbers its added lines hold that are in none of the sources
 * (the user's words and the project's files before the work, including each drafted file's original text).
 */
export function unsourcedNumbers(changes: Pick<PendingChange, "path" | "original" | "proposed">[], sources: string[], maxPerFile = 6): Unsourced[] {
  const known = new Set<string>();
  for (const s of [...sources, ...changes.map((c) => c.original ?? "")]) for (const n of numbersIn(s)) known.add(n);
  const out: Unsourced[] = [];
  for (const c of changes) {
    if (!lookedUp(c.path)) continue;
    const numbers: string[] = [];
    const lines: string[] = [];
    for (const line of addedLines(c.original, c.proposed)) {
      let hit = false;
      for (const m of line.matchAll(NUMBER)) {
        const n = String(Number(m[0]));
        if (known.has(n) || numbers.includes(m[0])) continue;
        numbers.push(m[0]);
        hit = true;
      }
      if (hit && lines.length < maxPerFile) lines.push(line.trim().slice(0, 160));
      if (numbers.length >= maxPerFile) break;
    }
    if (numbers.length) out.push({ path: c.path, numbers: numbers.slice(0, maxPerFile), lines });
  }
  return out;
}

/** One line per file, for the reader and the user. */
export function unsourcedLine(u: Unsourced): string {
  return `${u.path} has ${u.numbers.length === 1 ? "the number" : "the numbers"} ${u.numbers.join(", ")}, found in neither the request, the project before the work, nor the output of a command of this request (in: ${u.lines.slice(0, 3).join(" | ")})`;
}

const squeeze = (t: string) => t.replace(/\s+/g, "").toLowerCase();

/**
 * The numbers the verifier did not account for: none of its parts or missing items holds the number (or the file
 * and the number). Fail closed: a number nobody tied to the request is a value nobody asked for.
 */
export function unaccountedNumbers(found: Unsourced[], parts: { asked: string; found: string }[], missing: string[]): Unsourced[] {
  const texts = [...parts.flatMap((p) => [p.asked, p.found]), ...missing].map(squeeze);
  return found
    .map((u) => ({ ...u, numbers: u.numbers.filter((n) => !texts.some((t) => new RegExp(`(?<![\\d.])${String(Number(n)).replace(".", "\\.")}(?:\\.0+)?(?![\\d])`).test(t) || new RegExp(`(?<![\\d.])${n.replace(".", "\\.")}(?![\\d])`).test(t))) }))
    .filter((u) => u.numbers.length > 0);
}
