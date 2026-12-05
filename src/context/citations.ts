import { dataBlock } from "./untrusted";
/**
 * Sources of research findings, looked up by code. A report is text a small model wrote, so a finding counts for
 * more when it names where it comes from as `path:line: the line of code`, and the extension finds that line in
 * that file. This catches code that was made up, a wrong file, and a file that was never opened, without reading
 * anything again with a model (Oskar, 2026-11-24: "verify that what it states seems legit, without having to
 * re-analyse the files completely"). It does not catch a real line that was misread.
 */

export interface Citation {
  path: string;
  line: number;
  /** The code as the report quoted it. */
  quote: string;
  /** Everything the report wrote after `path:line:`, when that is more than the quote (a quote in backticks). */
  said?: string;
  /** For a citation not found in a file that could be read: the file's line most like the quote, as it really is. */
  real?: { line: number; text: string };
}

export interface CitationCheck {
  found: Citation[];
  /** Quoted lines that are not in the file named, or whose file could not be read. */
  missing: Citation[];
}

const CITED = /(?:^|[\s(`"'*>-])`?((?:[\w.-]+[\\/])*[\w-]+(?:\.[\w-]+)*\.[A-Za-z][A-Za-z0-9]{0,5})`?(?::|\s*,?\s*\(?\s*lines?\s+)(\d{1,6})(?:\s*-\s*\d{1,6})?\)?`?\s*(?::|-|–|—)\s*(\S.*)$/;

const squeeze = (t: string) => t.replace(/\s+/g, "");

/** The quoted code of a cited line: the longest part in backticks, or else all of it without wrapping quote marks. */
function quoteOf(rest: string): string {
  const ticks = [...rest.matchAll(/`([^`]+)`/g)].map((m) => m[1]!).sort((a, b) => b.length - a.length);
  return (ticks[0] ?? rest).trim().replace(/^["'“”]+|["'“”]+$/g, "").trim();
}

/** Where a citation starts: a file name followed by ":9" or " (line 9)". */
const START = /(?:^|[\s(`"'*>-])`?(?:[\w.-]+[\\/])*[\w-]+(?:\.[\w-]+)*\.[A-Za-z][A-Za-z0-9]{0,5}`?(?::|\s*,?\s*\(?\s*lines?\s+)\d{1,6}/g;

/** A line of a report cut where each citation starts, so two citations on one line are read as two (run 26). */
function pieces(line: string): string[] {
  const starts = [...line.matchAll(START)].map((m) => m.index!);
  if (starts.length < 2) return [line];
  return starts.map((at, i) => line.slice(at, starts[i + 1]).trim());
}

/** Every `path:line: code` (also "path (line 9): code") in a report, also several on one line. */
export function citationsIn(report: string): Citation[] {
  const out: Citation[] = [];
  // Run 28: line breaks written out ("\\n", "/n/n") glued words onto paths: `function./n/nsrc/thermostat.js:4`.
  const text = report.replace(/\\n/g, "\n").replace(/(?:\/n){2,}/g, "\n").replace(/(?<=\p{L})\.\/n(?=\p{L})/gu, ".\n");
  for (const raw of text.split("\n").flatMap((l) => pieces(l.trim()))) {
    const m = CITED.exec(raw.trim());
    if (!m) continue;
    const quote = quoteOf(m[3]!);
    // A few characters ("}", "else") are in every file and prove nothing.
    if (squeeze(quote).length < 6) continue;
    const said = m[3]!.trim().replace(/^["'“”]+|["'“”]+$/g, "").trim();
    out.push({ path: m[1]!.replace(/\\/g, "/").replace(/^\.\//, ""), line: Number(m[2]), quote, ...(said.replace(/`/g, "").trim() !== quote ? { said } : {}) });
  }
  return out;
}

/**
 * Looks each cited line up in its file, compared without white space. The line number is not held against a
 * finding: small models count lines badly, and the code being in the file is what matters.
 */
export async function checkCitations(report: string, read: (path: string) => Promise<string | undefined>, list?: () => Promise<string[]>): Promise<CitationCheck> {
  const files = new Map<string, Source | undefined>();
  const result: CitationCheck = { found: [], missing: [] };
  let all: string[] | undefined;
  for (const c of citationsIn(report)) {
    if (!files.has(c.path)) {
      let text = await read(c.path).catch(() => undefined);
      // Run 28: `thermostat.js:4` for src/thermostat.js. A path not in the project is looked up by its end, when
      // exactly one file of the project ends that way.
      if (text === undefined && list) {
        all ??= await list().catch(() => []);
        const end = `/${c.path.replace(/^\/+/, "")}`;
        const matches = all.filter((f) => `/${f}`.endsWith(end));
        if (matches.length === 1) text = await read(matches[0]!).catch(() => undefined);
      }
      files.set(c.path, sourceOf(text));
    }
    const file = files.get(c.path);
    if (file !== undefined && quoted(file, c.quote) && !misquoted(file, c.said, c.quote)) result.found.push(c);
    else result.missing.push(file ? { ...c, real: closestLine(file, c) } : c);
  }
  return result;
}

interface Source {
  /** The whole file without white space. */
  all: string;
  /** Each line of it without white space. */
  lines: string[];
  /** Each line as it is. */
  raw: string[];
}

const sourceOf = (t: string | undefined): Source | undefined => (t === undefined ? undefined : { all: squeeze(t), lines: t.split("\n").map(squeeze), raw: t.split("\n") });

/**
 * The file's line that a quote not found in it most likely meant: the one that starts the same way for longest (12
 * characters or more, without white space or backticks), else the line number given, when the file has it.
 */
function closestLine(file: Source, c: Citation): { line: number; text: string } | undefined {
  const s = plain(c.said ?? c.quote);
  let best = -1;
  let most = 11;
  file.lines.forEach((raw, i) => {
    const l = raw.replace(/`/g, "");
    let n = 0;
    while (n < s.length && n < l.length && s[n] === l[n]) n++;
    if (n > most) [best, most] = [i, n];
  });
  if (best < 0 && c.line >= 1 && c.line <= file.raw.length && file.lines[c.line - 1]) best = c.line - 1;
  return best < 0 ? undefined : { line: best + 1, text: file.raw[best]!.trim().slice(0, 300) };
}

/**
 * Whether a quote is code from the file: part of the file, or a whole line of it with words added after it (a
 * full stop, "(the average is wrong)"). Run 26: `const DEFAULT_TARGET = 21;.` and `return sum / 2; (the average
 * function …)` were real lines reported as not found, and the researchers argued with the check.
 */
function quoted(file: Source, quote: string): boolean {
  const q = squeeze(quote);
  if (file.all.includes(q)) return true;
  const trimmed = q.replace(/[.,:;!?]+$/, "");
  if (trimmed.length >= 6 && file.all.includes(trimmed)) return true;
  return file.lines.some((l) => l.length >= 6 && q.startsWith(l));
}

const plain = (t: string) => squeeze(t.replace(/`/g, "")).replace(/[.,:;!?]+$/, "");

/**
 * Whether the whole text after `path:line:` starts like a line of the file and then says something else. Run 30,
 * research-sed: `README.md:3: A small heating controller. Run the tests with \`node test.js\`.` was found by its
 * backticked part, though the file says "controler": the report had quoted the line with the typo corrected. Words
 * after a whole line ("… (returns the sum)") and part of a line are still fine.
 */
function misquoted(file: Source, said: string | undefined, quote: string): boolean {
  if (!said) return false;
  const s = plain(said);
  // The quoted code comes first and words about it follow: "`A small heating controler.` (the typo)".
  if (s.length < 12 || s.startsWith(plain(quote))) return false;
  return file.lines.some((raw) => {
    const l = raw.replace(/`/g, "").replace(/[.,:;!?]+$/, "");
    if (l.length < 12 || s.startsWith(l) || l.includes(s)) return false;
    let n = 0;
    while (n < s.length && s[n] === l[n]) n++;
    return n >= 12;
  });
}

// Run 35, research-sed: the quote shown was the backticked "node test.js", which is in the file, and not the line
// around it that was misquoted, so the researcher never saw what was wrong. The whole text is shown, with the line.
const show = (c: Citation) => `${c.path}:${c.line}: ${(c.said ?? c.quote).replace(/\s+/g, " ").slice(0, 160)}${c.real ? `\n  The file's line ${c.real.line} reads: ${c.real.text.replace(/\s+/g, " ").slice(0, 160)}` : ""}`;

/** What a researcher is told when lines it quoted are not in the files. Fixed wording around its own quotes. */
export function citationFeedback(missing: Citation[]): string {
  return `Checked by rule: ${missing.length} line(s) you gave as a source are not in the file named:\n${missing.slice(0, 6).map((c) => `- ${show(c)}`).join("\n")}\nOpen the file again and copy the line exactly as it is there, or take the finding out of your report. Do not guess what a line says.`;
}

/**
 * Said by rule to whoever writes or checks the answer: each quoted source that is not in its file, with the file's
 * own line. The file's text is project data, so it is fenced. Run 35, research-sed: the reports quoted README.md's
 * line with its typo corrected, twice, and the answer "no spelling mistakes" rested on exactly that quote.
 */
export function misquoteFacts(checks: CitationCheck[]): string | undefined {
  const real = checks.flatMap((c) => c.missing).filter((c) => c.real).slice(0, 5);
  if (!real.length) return undefined;
  const lines = real.map((c) => `${c.path}:${c.line} was quoted as: ${(c.said ?? c.quote).replace(/\s+/g, " ").slice(0, 160)}\n${c.path} line ${c.real!.line} really reads: ${c.real!.text}`).join("\n\n");
  return `Checked by rule: ${real.length} line(s) the reports quote are not in the files as quoted. Here is what each file really says there. Where the two differ, the file is right and the report is wrong: answer from the file's line, never from the quote.\n${dataBlock("quoted lines and the files' real lines", lines)}`;
}

/**
 * The quotes not found in their files that the answer repeats (compared without white space and backticks, 12
 * characters or more): the answer rests on a line that is not in the project.
 */
export function repeatsMisquote(checks: CitationCheck[], answer: string): Citation[] {
  const a = plain(answer);
  return checks.flatMap((c) => c.missing).filter((c) => {
    if (!c.real) return false;
    const q = plain(c.said ?? c.quote);
    const real = plain(c.real.text);
    // Only the part that differs from the file counts: a shared start is in the file too.
    let n = 0;
    while (n < q.length && q[n] === real[n]) n++;
    const piece = q.slice(Math.max(0, n - 12), n + 12);
    return piece.length >= 12 && q !== real && a.includes(piece);
  });
}

/**
 * The project's own lines around the places a report cites (two before and two after each), as the files hold them,
 * read by the extension, within `maxChars`. Run 37c, readme-section (and run 24): the research report cited
 * `return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;` and listed one mode, the section listed one mode,
 * and verification, which saw only the report, called "list each mode" done. Counting the cases needs the code.
 */
export async function citedCode(report: string, read: (path: string) => Promise<string | undefined>, maxChars = 1500): Promise<string | undefined> {
  const texts = new Map<string, string[] | undefined>();
  const spans = new Map<string, Set<number>>();
  for (const c of citationsIn(report)) {
    if (!texts.has(c.path)) texts.set(c.path, (await read(c.path).catch(() => undefined))?.split("\n"));
    const lines = texts.get(c.path);
    if (!lines) continue;
    // Small models count lines badly: the line that holds the quote is the one meant.
    const q = squeeze(c.quote);
    const at = q.length >= 6 ? lines.findIndex((l) => squeeze(l).length > 0 && squeeze(l).includes(q)) + 1 : 0;
    const line = at > 0 ? at : c.line;
    const set = spans.get(c.path) ?? new Set<number>();
    for (let n = line - 2; n <= line + 2; n++) if (n >= 1) set.add(n);
    spans.set(c.path, set);
  }
  const parts: string[] = [];
  let used = 0;
  for (const [path, set] of spans) {
    const lines = texts.get(path)!;
    const nums = [...set].filter((n) => n <= lines.length).sort((a, b) => a - b);
    if (!nums.length) continue;
    const body = nums.map((n, i) => `${i > 0 && n !== nums[i - 1]! + 1 ? "…\n" : ""}${n}: ${lines[n - 1]!.slice(0, 200)}`).join("\n");
    const block = `## ${path}\n${body}`;
    if (used + block.length > maxChars) break;
    parts.push(block);
    used += block.length;
  }
  return parts.length ? parts.join("\n\n") : undefined;
}

/** One line for the answer: how many quoted sources the extension found in the files. Undefined when no report gave any. */
export function sourcesNote(checks: CitationCheck[]): string | undefined {
  const found = checks.reduce((n, c) => n + c.found.length, 0);
  const missing = checks.flatMap((c) => c.missing);
  if (!found && !missing.length) return undefined;
  const not = missing.length ? ` ${missing.length} could not be found, so what rests on them is not confirmed: ${missing.slice(0, 5).map((c) => `\`${c.path}:${c.line}\``).join(", ")}.` : "";
  return `Sources checked by rule: ${found} of the ${found + missing.length} line(s) of code the sub-agents quoted are in the files they named.${not} This shows the code is there, not that it was read correctly.`;
}
