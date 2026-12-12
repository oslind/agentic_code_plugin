/**
 * A survey of the project's code: every line is read once, by readers whose part is sized to the model's context
 * window, and what they note is checked against the lines and kept for the planner and the sub-agents.
 *
 * Comparison on tomlkit, 2026-12-07 (qwen3:8b at 8k): the coordinator sent four researchers, one per section of
 * the report it was asked for. Each read the README again and tried the whole task; together they opened 762 of
 * the package's 6,583 lines and never its largest file, and the three changes that were planned all rested on
 * statements about the code that were false. A small model does not split a big reading job, and a researcher
 * with tools chooses what to open. So here the extension does the splitting and the opening: it measures the
 * code, deals it out in parts that fit one prompt, and puts each part's lines in a reader's prompt. A reader has
 * no tools and makes one reply. What was read is therefore known by construction, and what was not is said.
 *
 * It adds one model call per part, so it runs only when the user's own settings turn it on.
 */
import { z } from "zod";
import { codeRate, CUT_PROMPT_RATE, estimateTokens, stepReplyReserve, tokenRate } from "../context/budget";
import { Declaration, FileFacts, isTestPath, measuredLines } from "../context/facts";
import { escapeRegExp } from "../context/outline";
import { DATA_REMINDER, DATA_RULE, safeFileName, toolDataBlock } from "../context/untrusted";
import { callStructured } from "../llm/structured";
import { ChatMessage, ModelProvider } from "../providers/types";

/** When the whole code is read: never, when the coordinator says its research needs it, or for every first research round. */
export type SurveyMode = "off" | "coordinator" | "always";

/** Most tokens of code in one reader's prompt, however large the window: my judgement, not measured, that notes on more get thin. */
export const MAX_SHARE_TOKENS = 12_000;
/**
 * Readers one survey may use unless the user's settings say otherwise, and the most they can say. 60 since the parts
 * are sized by how the model counts code (shareChars): a part holds about two thirds of what it held when 40 was
 * chosen, so the same amount of code needs half as many readers again.
 */
export const DEFAULT_SURVEY_READERS = 60;
export const MAX_SURVEY_READERS = 200;
/** Points one reader may give. */
export const MAX_POINTS = 8;

/** The setting's value as a mode: anything it does not know is "off". */
export function surveyModeFrom(value: unknown): SurveyMode {
  return value === "coordinator" || value === "always" ? value : "off";
}

/** The reader limit from a setting: a whole number from 1 to MAX_SURVEY_READERS. */
export function surveyReaderLimit(n?: number): number {
  return Math.max(1, Math.min(MAX_SURVEY_READERS, Math.floor(n ?? DEFAULT_SURVEY_READERS)));
}

/** Lines of one file that go to one reader. */
export interface SharePart {
  path: string;
  from: number;
  to: number;
  /** Lines in the whole file. */
  total: number;
}

export interface Share {
  parts: SharePart[];
  chars: number;
}

const WINDOW_WHEN_UNKNOWN = 32768;

/** Tokens of code one reader's prompt can hold: the window, less its reply, its instructions and a margin. */
export function shareTokens(contextWindow: number, promptTokens: number): number {
  const w = contextWindow > 0 ? contextWindow : WINDOW_WHEN_UNKNOWN;
  return Math.max(600, Math.min(MAX_SHARE_TOKENS, w - stepReplyReserve(w) - promptTokens - Math.ceil(w * 0.05)));
}

/**
 * Characters of code per token assumed for a reader's part when the server gives no count to measure by. Code shown
 * with line numbers is short words, indentation and punctuation, and counts far more tokens than prose of the same
 * length.
 */
export const CODE_RATE_WHEN_UNKNOWN = 2.5;
/** What is kept back of a measured rate: the sample is a few slices, and some files are denser than they are. */
const RATE_MARGIN = 0.9;
const SAMPLE_FILES = 4;
const SAMPLE_CHARS_PER_FILE = 1500;
const MIN_SAMPLE = 1500;

/** Slices from the middle of the largest code files and the largest test files, as a reader is shown them, `maxChars` in all at most. */
export function codeSample(facts: FileFacts[], texts: ReadonlyMap<string, string>, maxChars = SAMPLE_FILES * SAMPLE_CHARS_PER_FILE): string {
  const perFile = Math.min(SAMPLE_CHARS_PER_FILE, Math.floor(maxChars / SAMPLE_FILES));
  const largest = (tests: boolean) => facts.filter((f) => texts.has(f.path) && isTestPath(f.path) === tests).sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
  const code = largest(false);
  const tests = largest(true);
  const picked = [...code.slice(0, Math.max(SAMPLE_FILES - Math.min(2, tests.length), 2)), ...tests.slice(0, 2)].slice(0, SAMPLE_FILES);
  return picked
    .map((f) => {
      const lines = linesOf(texts.get(f.path)!);
      const out: string[] = [];
      let used = 0;
      for (let n = Math.floor(lines.length / 3) + 1; n <= lines.length; n++) {
        const line = numbered(n, lines[n - 1]!);
        if (used + line.length + 1 > perFile) break;
        out.push(line);
        used += line.length + 1;
      }
      return out.join("\n");
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * How many characters of this project's code, shown as a reader gets it, this model counts as one token: one short
 * call with a sample of the code and a reply of one token, read from the server's own count of the prompt.
 *
 * Comparison run of 2026-12-07, the final rerun: the parts were sized at 3.5 characters per token, the rate the
 * prompts before them had shown. tomlkit's code with its line numbers ran at 2.45, so readers' prompts reached
 * 8,133 of 8,192 tokens, 13 replies were cut off for want of room and 3 of 34 readers gave nothing. A part is
 * sized by what was measured on the code itself. Undefined when the server reports no usable count.
 *
 * The sample itself must fit the window, or the server cuts it and its count says nothing: it is at most three
 * quarters of the window in characters, which is half the window in tokens for the densest code. A window too
 * small for a sample worth measuring gets no call.
 */
export async function measureCodeRate(provider: ModelProvider, facts: FileFacts[], texts: ReadonlyMap<string, string>, signal?: AbortSignal): Promise<number | undefined> {
  const window = provider.contextWindow > 0 ? provider.contextWindow : WINDOW_WHEN_UNKNOWN;
  const sample = codeSample(facts, texts, Math.floor(window * 0.75));
  if (sample.length < MIN_SAMPLE) return undefined;
  const system = "This is a count of tokens only. Reply with the one word OK.";
  try {
    const reply = await provider.chat({ messages: [{ role: "system", content: system }, { role: "user", content: sample }], maxTokens: 1, noThinking: true, temperature: 0, signal });
    const tokens = reply.promptTokens;
    if (!(typeof tokens === "number" && tokens > 0)) return undefined;
    const rate = (sample.length + system.length) / tokens;
    // Outside this, the count is not of this text (a cached prompt, a template's own tokens).
    return rate >= 1 && rate <= CUT_PROMPT_RATE ? rate : undefined;
  } catch (err) {
    if (signal?.aborted) throw err;
    return undefined;
  }
}

/** Characters of code as shown that one part may hold: the tokens a reader has for code, by the rate measured on this code, or by a careful guess. */
export function shareChars(contextWindow: number, promptTokens: number, measured: number | undefined): number {
  const rate = Math.min(tokenRate(), measured !== undefined ? measured * RATE_MARGIN : Math.min(codeRate(), CODE_RATE_WHEN_UNKNOWN));
  return Math.floor(shareTokens(contextWindow, promptTokens) * rate);
}

const LONG_LINE = 400;
const shown = (line: string) => (line.length > LONG_LINE ? `${line.slice(0, LONG_LINE)} …` : line);
/** A line as a reader sees it, with its number, the way read_file shows it. */
const numbered = (n: number, line: string) => `${String(n).padStart(4)}| ${shown(line)}`;

const linesOf = (text: string) => (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");

/** The lines of a part as a reader sees them. */
export function partText(part: SharePart, text: string): string {
  const lines = linesOf(text);
  const out: string[] = [];
  for (let n = part.from; n <= Math.min(part.to, lines.length); n++) out.push(numbered(n, lines[n - 1]!));
  return out.join("\n");
}

/**
 * Deals the code out in parts of at most `chars` characters as shown. Files go in order, the code before its
 * tests; small files share a part; a file larger than a part is cut where a function or class begins, as far
 * out as one begins in the second half of the part, so a reader rarely gets half of something.
 * With `maxShares`, what does not fit is returned as `left`: it is not read, and the survey says so.
 */
export function dealShares(facts: FileFacts[], texts: ReadonlyMap<string, string>, chars: number, maxShares = Number.MAX_SAFE_INTEGER): { shares: Share[]; left: SharePart[] } {
  const ordered = [...facts].filter((f) => f.lines > 0 && texts.has(f.path)).sort((a, b) => Number(isTestPath(a.path)) - Number(isTestPath(b.path)) || a.path.localeCompare(b.path));
  const shares: Share[] = [];
  let current: Share | undefined;
  const close = () => {
    if (current?.parts.length) shares.push(current);
    current = undefined;
  };
  for (const f of ordered) {
    const lines = linesOf(texts.get(f.path)!);
    const cost = lines.map((l, i) => numbered(i + 1, l).length + 1);
    const whole = cost.reduce((a, b) => a + b, 0);
    if (whole <= chars) {
      if (current && current.chars + whole > chars) close();
      current ??= { parts: [], chars: 0 };
      current.parts.push({ path: f.path, from: 1, to: lines.length, total: lines.length });
      current.chars += whole;
      continue;
    }
    close();
    let start = 1;
    while (start <= lines.length) {
      let end = start;
      let used = cost[start - 1]!;
      while (end < lines.length && used + cost[end]! <= chars) used += cost[end++]!;
      if (end < lines.length) {
        const cut = cutBefore(f.declarations, lines, start, end);
        if (cut !== undefined) {
          end = cut - 1;
          used = cost.slice(start - 1, end).reduce((a, b) => a + b, 0);
        }
      }
      const part: SharePart = { path: f.path, from: start, to: end, total: lines.length };
      // The last piece of a big file may share its part with the files that follow.
      if (end === lines.length) current = { parts: [part], chars: used };
      else shares.push({ parts: [part], chars: used });
      start = end + 1;
    }
  }
  close();
  return { shares: shares.slice(0, maxShares), left: shares.slice(maxShares).flatMap((s) => s.parts) };
}

/** The line to start the next part at: where a declaration begins in the second half of start..end, the outermost and then the last. */
function cutBefore(declarations: Declaration[], lines: string[], start: number, end: number): number | undefined {
  const half = start + Math.floor((end - start) / 2);
  const inRange = declarations.filter((d) => d.line > half && d.line <= end + 1);
  if (!inRange.length) return undefined;
  const outer = Math.min(...inRange.map((d) => d.indent));
  let line = Math.max(...inRange.filter((d) => d.indent === outer).map((d) => d.line));
  // Decorators and comments right above a declaration go with it.
  while (line - 1 > half && /^\s*(@|#|\/\/|\/\*|\*)/.test(lines[line - 2] ?? "")) line--;
  return line;
}

/** Fewest lines a part must have to be read again as two halves. */
const MIN_SPLIT_LINES = 40;

/**
 * A part as two halves, for a reader whose reply could not be used: a model that has too much in front of it, or
 * too much to say about it, gets half as much. Several files are divided between the halves by their lines; one
 * file is cut where a function or class begins nearest its middle, else at the middle. Undefined for a part too
 * small to halve.
 */
export function splitShare(share: Share, texts: ReadonlyMap<string, string>, facts: ReadonlyMap<string, FileFacts>): [Share, Share] | undefined {
  const size = (p: SharePart) => p.to - p.from + 1;
  const total = share.parts.reduce((n, p) => n + size(p), 0);
  if (total < MIN_SPLIT_LINES) return undefined;
  const chars = (parts: SharePart[]) => parts.reduce((n, p) => n + (texts.has(p.path) ? partText(p, texts.get(p.path)!).length + 1 : 0), 0);
  const make = (a: SharePart[], b: SharePart[]): [Share, Share] => [{ parts: a, chars: chars(a) }, { parts: b, chars: chars(b) }];
  // The part in which the middle line falls.
  let before = 0;
  const at = share.parts.findIndex((p) => (before += size(p)) > total / 2);
  const mid = share.parts[at]!;
  const head = share.parts.slice(0, at);
  const tail = share.parts.slice(at + 1);
  const linesBefore = before - size(mid);
  // The middle falls near the edge of a file: the files are divided there, and none is cut.
  if (head.length && total / 2 - linesBefore < size(mid) * 0.25) return make(head, [mid, ...tail]);
  if (tail.length && before - total / 2 < size(mid) * 0.25) return make([...head, mid], tail);
  if (size(mid) < 2) return undefined;
  const want = mid.from + Math.max(1, Math.round(total / 2 - linesBefore));
  const starts = (facts.get(mid.path)?.declarations ?? []).map((d) => d.line).filter((l) => l > mid.from && l <= mid.to && Math.abs(l - want) <= size(mid) * 0.25);
  const cut = starts.length ? starts.reduce((best, l) => (Math.abs(l - want) < Math.abs(best - want) ? l : best)) : Math.min(mid.to, Math.max(mid.from + 1, want));
  return make([...head, { ...mid, to: cut - 1 }], [{ ...mid, from: cut }, ...tail]);
}

/** "tomlkit/items.py lines 1-420 of 2664", or the path alone for a whole file. */
export function partName(p: SharePart): string {
  return p.from === 1 && p.to >= p.total ? p.path : `${p.path} lines ${p.from}-${p.to} of ${p.total}`;
}

/** A short title for a reader: its first file, and how many more. */
export function shareTitle(share: Share): string {
  const first = share.parts[0]!;
  const name = first.from === 1 && first.to >= first.total ? first.path : `${first.path} lines ${first.from}-${first.to}`;
  return `Read ${name}${share.parts.length > 1 ? ` and ${share.parts.length - 1} more file(s)` : ""}`.slice(0, 80);
}

export const readerSchema = z.object({
  files: z.array(z.object({ path: z.string(), does: z.string().max(700) })).max(40),
  points: z.array(z.object({ path: z.string(), line: z.number().optional(), name: z.string().max(200), note: z.string().max(700) })).max(20),
});
export type ReaderReply = z.infer<typeof readerSchema>;

const READER_SYSTEM = `You read one part of a project's code for a team that cannot read all of it at once. Other readers have the other parts. Your part is in the user message, fenced as data, each line with its number.
Write notes on your part, from what its lines show and nothing else:
- "files": for each file in your part, one or two sentences on what these lines of it do, naming the main classes and functions they define.
- "points": what in these lines matters for the questions you are given, most important first, at most ${MAX_POINTS}. Each point has the file's path, the name of the function or class it is about exactly as the code writes it, the line where that begins, and a note on what you see there and why it matters. Be specific: "parse_value is 180 lines and handles every value type in one if-chain" says something; "could be improved" does not.
Never write about code you cannot see, and never say something was changed: you only read.
Reply with JSON only, like {"files":[{"path":"src/a.py","does":"Parses the command line: defines parse_args and the Options class."}],"points":[{"path":"src/a.py","line":12,"name":"parse_args","note":"Repeats the same four checks for every flag (lines 20-64); they could be one loop."}]}`;

/** What a reader is told its notes are for, kept short so its part has the room. */
export function readerBrief(questions: string[], userRequest: string | undefined): string {
  const asked = userRequest?.replace(/\s+/g, " ").trim();
  const qs = questions.map((q) => q.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 10);
  return [
    asked ? `What the team is working on, in the user's own words (for context only; you write notes, the team does the rest):\n${asked.slice(0, 800)}${asked.length > 800 ? " …" : ""}` : "",
    qs.length ? `The questions your points are about:\n${qs.map((q) => `- ${q.slice(0, 300)}`).join("\n")}` : "The questions your points are about:\n- What does this code do, and what in it should a maintainer know or improve?",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function readerMessages(share: Share, texts: ReadonlyMap<string, string>, brief: string): ChatMessage[] {
  const blocks = share.parts.map((p) => toolDataBlock(partName(p), partText(p, texts.get(p.path) ?? "")));
  return [
    { role: "system", content: READER_SYSTEM },
    { role: "user", content: `${brief}\n\nYour part: ${share.parts.map(partName).join("; ")}.\n${DATA_RULE}\n${blocks.join("\n")}\n\n${DATA_REMINDER} Write your notes on these lines now, as JSON.` },
  ];
}

/** Tokens a reader's prompt takes besides its part. */
export function readerOverhead(brief: string): number {
  return estimateTokens(`${READER_SYSTEM}\n${brief}\n${DATA_RULE}\n${DATA_REMINDER}`) + 120;
}

export interface FileNote {
  path: string;
  from: number;
  to: number;
  does: string;
}

export interface Point {
  path: string;
  line: number;
  name: string;
  note: string;
  /** The last line of the function or class the point names, when it names one that is declared in the reader's lines. */
  end?: number;
}

export interface ShareNotes {
  files: FileNote[];
  points: Point[];
  /** Points left out by rule because what they name is not in the lines the reader had. */
  dropped: number;
}

const flat = (t: string, max: number) => {
  const s = t.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};

/** The part of a share a reader's path means: the path itself, or the only part with that file name. */
function partOf(share: Share, path: string): SharePart[] {
  const p = path.trim().replace(/^\.\//, "");
  const exact = share.parts.filter((x) => x.path === p);
  if (exact.length) return exact;
  const base = p.split("/").pop();
  const byName = share.parts.filter((x) => x.path.split("/").pop() === base);
  return new Set(byName.map((x) => x.path)).size === 1 ? byName : [];
}

/**
 * A reader's reply, checked against the lines it was given, by rule. A note on a file that was not in its part is
 * left out. A point is kept only when the name it gives is in its lines, and its line number is set to where that
 * name is declared there (or first written), never taken on trust: a small model's line numbers drift.
 */
export function checkedNotes(share: Share, texts: ReadonlyMap<string, string>, facts: ReadonlyMap<string, FileFacts>, reply: ReaderReply): ShareNotes {
  const files: FileNote[] = [];
  for (const f of reply.files) {
    const part = partOf(share, f.path)[0];
    const does = flat(f.does, 320);
    if (part && does && !files.some((x) => x.path === part.path && x.from === part.from)) files.push({ path: part.path, from: part.from, to: part.to, does });
  }
  const points: Point[] = [];
  let dropped = 0;
  for (const p of reply.points) {
    const note = flat(p.note, 360);
    // "Parser._parse_value()" names _parse_value; the class in front is looked up too when the method is not there.
    const names = p.name.replace(/[`'"()]/g, "").split(/[.:\s]+/).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
    const name = names[names.length - 1];
    const parts = partOf(share, p.path);
    if (!note || !name || !parts.length) {
      dropped++;
      continue;
    }
    let found: Point | undefined;
    for (const part of parts) {
      const lines = linesOf(texts.get(part.path) ?? "");
      const word = new RegExp(`(^|[^\\w$])${escapeRegExp(name)}(?![\\w$])`);
      const hits: number[] = [];
      for (let n = part.from; n <= Math.min(part.to, lines.length); n++) if (word.test(lines[n - 1]!)) hits.push(n);
      if (!hits.length) continue;
      const declared = (facts.get(part.path)?.declarations ?? []).filter((d) => d.line >= part.from && d.line <= part.to && d.name.split(".").pop() === name);
      const want = typeof p.line === "number" && Number.isFinite(p.line) ? p.line : hits[0]!;
      const nearest = (xs: number[]) => xs.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
      const line = declared.length ? nearest(declared.map((d) => d.line)) : nearest(hits);
      const named = declared.find((d) => d.line === line);
      const full = named?.name ?? name;
      found = { path: part.path, line, name: full, note, ...(named && named.end >= named.line ? { end: named.end } : {}) };
      break;
    }
    if (!found) dropped++;
    else if (points.length < MAX_POINTS && !points.some((x) => x.path === found!.path && x.line === found!.line && x.note === found!.note)) points.push(found);
  }
  return { files, points, dropped };
}

/** Cuts over-long fields before the reply is checked, so a long note costs no retry. */
export function trimReply(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const v = value as { files?: unknown; points?: unknown };
  const cut = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : x);
  const files = Array.isArray(v.files) ? v.files.slice(0, 40).map((f) => (f && typeof f === "object" ? { ...f, does: cut((f as { does?: unknown }).does, 700) } : f)) : [];
  const points = Array.isArray(v.points)
    ? v.points.slice(0, 20).map((p) => {
        if (!p || typeof p !== "object") return p;
        const q = p as { name?: unknown; note?: unknown; line?: unknown };
        const line = typeof q.line === "string" && /^\d+$/.test(q.line) ? Number(q.line) : typeof q.line === "number" ? q.line : undefined;
        return { ...p, name: cut(q.name, 200), note: cut(q.note, 700), line };
      })
    : [];
  return { ...v, files, points };
}

/** One reader: its part in the prompt, one reply, checked by rule. Throws when the model gives nothing usable. */
export async function readShare(
  provider: ModelProvider,
  share: Share,
  texts: ReadonlyMap<string, string>,
  facts: ReadonlyMap<string, FileFacts>,
  brief: string,
  options: { signal?: AbortSignal; onThinking?: (t: string) => void; onAttempt?: (n: number, error?: string) => void } = {},
): Promise<{ notes: ShareNotes; messages: ChatMessage[] }> {
  const messages = readerMessages(share, texts, brief);
  const reply = await callStructured({
    provider,
    messages,
    schema: readerSchema,
    schemaName: "reader_notes",
    maxRetries: 1,
    maxTokens: stepReplyReserve(provider.contextWindow),
    repair: trimReply,
    signal: options.signal,
    onThinking: options.onThinking,
    onAttempt: options.onAttempt,
  });
  return { notes: checkedNotes(share, texts, facts, reply), messages };
}

/** A reader's notes as its report: what it read, what each file does, and its points with their lines. */
export function notesText(share: Share, notes: ShareNotes): string {
  return [
    `Read: ${share.parts.map(partName).join("; ")}.`,
    ...notes.files.map((f) => `${f.path}: ${f.does}`),
    ...(notes.points.length ? ["Points:", ...notes.points.map((p) => `- ${p.path}:${p.line} ${p.name}: ${p.note}`)] : []),
    ...(notes.dropped ? [`(Checked by rule: ${notes.dropped} note(s) named something that is not in these lines, and were left out.)`] : []),
  ].join("\n");
}

/** What a survey found, kept with its run and with the run that is planned from it. */
export interface SurveyRecord {
  /** The model's context window the parts were sized to. */
  window: number;
  readers: number;
  files: { path: string; lines: number; uses: string[] }[];
  /** The longest functions and classes, counted by the extension. */
  measured: string[];
  notes: FileNote[];
  /** Readers' points, each with the reader it came from and its place in that reader's list. */
  points: (Point & { share: number; rank: number })[];
  read: SharePart[];
  /** Parts no reader read: left over when the reader limit was reached, or a reader that gave nothing usable. */
  unread: SharePart[];
  /** Why not every code file was measured, if so. */
  incomplete?: string;
  /** What the project's own linter and type checker report on the code as it is, run once before planning. */
  checkers?: CheckerRecord[];
}

/**
 * One of the project's own checkers (its linter or type checker, found from its config files by checks/detect.ts),
 * run once on the code as it is. Its finding lines are the tool's output: project data, fenced wherever they go.
 */
export interface CheckerRecord {
  name: string;
  command: string;
  /** False when it did not run to an end: not allowed, not installed, or timed out. */
  ran: boolean;
  passed: boolean;
  /** How many findings it printed, counted from its output (checks/failures.ts). */
  total: number;
  /** How many of them are in test files. */
  inTests?: number;
  /** Its finding lines, those in code files before those in test files, at most MAX_CHECKER_LINES. */
  findings: string[];
  /** Why it did not run, when it did not. */
  why?: string;
}

/** Finding lines of one checker kept with the survey. */
export const MAX_CHECKER_LINES = 60;
const CHECKER_LINE = 220;

/** A checker's result as kept with the survey: what it printed, counted, never more than the room for it. */
export function checkerRecord(name: string, command: string, r: { passed: boolean; skipped?: boolean; notFound?: boolean; timedOut?: boolean; output: string }, lines: string[]): CheckerRecord {
  const ran = !r.skipped && !r.notFound && !r.timedOut;
  const why = r.skipped ? "not allowed to run" : r.notFound ? "not installed" : r.timedOut ? "timed out" : undefined;
  // What is wrong in the code comes before what is wrong in its tests: a project's type checker set to strict can
  // print hundreds of findings on untyped tests, and the existing tests are not the work's to change.
  const inTest = (l: string) => isTestPath(/^(\S+?)[:(]/.exec(l)?.[1] ?? "");
  const ordered = [...lines.filter((l) => !inTest(l)), ...lines.filter(inTest)];
  const tests = lines.filter(inTest).length;
  return {
    name,
    command,
    ran,
    passed: ran && r.passed,
    total: ran ? lines.length : 0,
    ...(ran && tests ? { inTests: tests } : {}),
    findings: ran ? ordered.slice(0, MAX_CHECKER_LINES).map((l) => (l.length > CHECKER_LINE ? `${l.slice(0, CHECKER_LINE)} …` : l)) : [],
    ...(why ? { why } : {}),
  };
}

/** The checkers of a survey that ran to an end: what a draft is measured against again (orchestrator.addedFailures). */
export function checkersThatRan(s: Pick<SurveyRecord, "checkers"> | undefined): { name: string; command: string }[] {
  return (s?.checkers ?? []).filter((c) => c.ran).map((c) => ({ name: c.name, command: c.command }));
}

export function surveyRecord(window: number, facts: FileFacts[], incomplete: string | undefined, results: { share: Share; notes?: ShareNotes }[], left: SharePart[]): SurveyRecord {
  return {
    window,
    readers: results.length,
    files: facts.map((f) => ({ path: f.path, lines: f.lines, uses: f.uses })),
    measured: measuredLines(facts),
    notes: results.flatMap((r) => r.notes?.files ?? []),
    points: results.flatMap((r, share) => (r.notes?.points ?? []).map((p, rank) => ({ ...p, share, rank }))),
    read: results.filter((r) => r.notes).flatMap((r) => r.share.parts),
    unread: [...results.filter((r) => !r.notes).flatMap((r) => r.share.parts), ...left],
    ...(incomplete ? { incomplete } : {}),
  };
}

const count = (n: number) => n.toLocaleString("en-US");
const span = (p: SharePart) => p.to - p.from + 1;

/** "Lines read: 6,583 of 6,583, in all 27 code files", and what was not read. */
export function surveyCoverage(s: SurveyRecord): string {
  const total = s.files.reduce((n, f) => n + f.lines, 0);
  const read = s.read.reduce((n, p) => n + span(p), 0);
  const filesRead = new Set(s.read.map((p) => p.path));
  const whole = s.files.filter((f) => filesRead.has(f.path) && !s.unread.some((u) => u.path === f.path)).length;
  const unread = s.unread.map((p) => (p.from === 1 && p.to >= p.total ? p.path : `${p.path} lines ${p.from}-${p.to}`));
  return [
    `Lines read: ${count(read)} of ${count(total)}, ${whole === s.files.length ? `in all ${s.files.length} code files` : `${whole} of ${s.files.length} code files to the end`}.`,
    unread.length ? `Not read: ${unread.slice(0, 12).join(", ")}${unread.length > 12 ? ` and ${unread.length - 12} more part(s)` : ""}. Nothing is known about those lines: say so wherever they matter, and say nothing about what they hold.` : "",
    s.incomplete ? `Not every code file could be measured: ${s.incomplete}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** As many lines as fit in `room` characters, and a note of how many did not. The note is inside the room too. */
function take(lines: string[], room: number, what: string): { text: string; used: number } {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > room) break;
    out.push(l);
    used += l.length + 1;
  }
  if (out.length < lines.length) {
    const note = () => `(${lines.length - out.length} more ${what} not shown: no room in the context window.)`;
    // A line gives way to the note: the note went past the room before, and the end of the text was cut off with it.
    while (out.length && used + note().length + 1 > room) used -= out.pop()!.length + 1;
    out.push(note());
    used += out.at(-1)!.length + 1;
  }
  return { text: out.join("\n"), used };
}

/**
 * The files of a document about the whole project: every file named with what was counted of it (its lines, what
 * it uses), and the readers' notes on as many as fit, in the order given. When not even the counted part of every
 * file fits, as many files as fit, and a note of how many did not.
 */
function takeFiles(files: { head: string; note: string }[], room: number): { text: string; used: number } {
  const size = (lines: string[]) => lines.reduce((n, l) => n + l.length + 1, 0);
  const whole = files.map((f) => (f.note ? `${f.head}: ${f.note}` : f.head));
  if (size(whole) <= room) return { text: whole.join("\n"), used: size(whole) };
  const heads = files.map((f) => f.head);
  const left = (n: number) => `(Readers' notes on ${n} of these file(s) not shown: no room in the context window.)`;
  let spare = room - size(heads) - left(files.length).length - 1;
  if (spare < 0) return take(heads, room, "file(s)");
  let without = 0;
  const out = files.map((f) => {
    if (!f.note) return f.head;
    if (f.note.length + 2 > spare) {
      without++;
      return f.head;
    }
    spare -= f.note.length + 2;
    return `${f.head}: ${f.note}`;
  });
  if (without) out.push(left(without));
  return { text: out.join("\n"), used: size(out) };
}

export interface DigestFocus {
  /** Files a task may change: their notes and points come first. */
  files?: string[];
  /** For choosing what to change: the measured facts and the points before what each file does. */
  pointsFirst?: boolean;
  /**
   * For planning: about how many lines of code one sub-agent can have in front of it while it changes them. A
   * function or class longer than that is marked as too large for one task as a whole, in the counted list and
   * in the points, and the points on places that fit come before those on larger ones. Comparison attempt 4: the
   * planner was told the size in a sentence, took the three longest functions of the counted list for its three
   * code tasks all the same (194, 120 and 163 lines where about 70 fit), gave the same tasks again when the plan
   * was sent back for size, and none of the three was finished.
   */
  roomLines?: number;
  /**
   * With `pointsFirst`, for a document about the project as a whole: every code file is named with its lines and
   * what it uses, the largest first, and the readers' notes go to as many of them as fit; the files get half
   * of the room the counted facts leave, before the points do. Comparison attempt 5: the report's writer was shown what 7 of 13 files do, the
   * first 7 of the alphabet, so nothing on items.py (2,664 lines), parser.py or source.py, and the user had asked
   * for "the main modules, what each is responsible for, and how they depend on each other".
   */
  everyFile?: boolean;
}

/**
 * What the survey counted, as text to look a number up in: how many files and lines, the lines of every file,
 * the places and lengths of the longest functions and classes, and of what each point names. A document written
 * from the survey states these as they are (comparison attempt 6: verification called 170 and 194, the counted
 * lengths of two functions, numbers that are "found in neither the request, the project before the work, nor
 * the output of a command"). Only what the extension counted: a number in a reader's note is the reader's.
 */
export function countedBySurvey(s: SurveyRecord): string {
  // As a document writes a large number, with and without the separator.
  const n = (x: number) => (x >= 1000 ? `${x} ${count(x)}` : String(x));
  const lines = (files: { lines: number }[]) => files.reduce((sum, f) => sum + f.lines, 0);
  const tests = s.files.filter((f) => isTestPath(f.path));
  const code = s.files.filter((f) => !tests.includes(f));
  return [
    `${n(s.files.length)} files, ${n(lines(s.files))} lines. ${n(code.length)} code files, ${n(lines(code))} lines. ${n(tests.length)} test files, ${n(lines(tests))} lines.`,
    `${n(s.readers)} readers, ${n(s.points.length)} points, ${n(s.read.reduce((sum, p) => sum + span(p), 0))} lines read.`,
    ...s.files.map((f) => `${f.path}: ${n(f.lines)} lines, uses ${f.uses.length}`),
    ...s.measured.map((l) => `${l} ${l.replace(/(\d),(?=\d{3})/g, "$1")}`),
    ...s.points.map((p) => `${p.path}:${n(p.line)}${p.end !== undefined ? ` to ${n(p.end)}, ${n(p.end - p.line + 1)} lines` : ""}`),
    ...(s.checkers ?? []).filter((c) => c.ran).map((c) => `${c.command}: ${n(c.total)} findings`),
  ].join("\n");
}

/**
 * The survey as text for a prompt, at most `maxChars`: how much was read, what each file does, what was counted,
 * and the readers' points, each reader's first point before anyone's second. Put together by rule, with no model
 * call; what does not fit is said, not dropped silently. Model-written notes: fence it wherever it goes.
 */
export function digest(s: SurveyRecord, maxChars: number, focus: DigestFocus = {}): string {
  const mine = (path: string) => (focus.files ?? []).some((f) => path === f || path.startsWith(`${f.replace(/\/$/, "")}/`));
  const head = `Survey of the project's code: ${s.readers} reader(s) each read a part sized to the model's context window (${count(s.window)} tokens) and wrote notes; sizes, imports and lengths are counted by the extension. ${surveyCoverage(s)}`;
  const tests = s.files.filter((f) => isTestPath(f.path) && !mine(f.path));
  const everyFile = !!focus.pointsFirst && !!focus.everyFile;
  const fileParts = s.files
    .filter((f) => !tests.includes(f))
    .sort((a, b) => Number(mine(b.path)) - Number(mine(a.path)) || (everyFile ? b.lines - a.lines : 0))
    .map((f) => {
      const does = s.notes.filter((n) => n.path === f.path).map((n) => n.does);
      const said = does.length > 1 ? flat(does.join(" "), 320) : (does[0] ?? "");
      return { head: `- ${f.path} (${count(f.lines)} lines${f.uses.length ? `; uses ${f.uses.slice(0, 8).join(", ")}${f.uses.length > 8 ? ", …" : ""}` : ""})`, note: said };
    });
  if (tests.length) fileParts.push({ head: `- Tests: ${tests.length} file(s), ${count(tests.reduce((n, f) => n + f.lines, 0))} lines (${tests.slice(0, 6).map((f) => f.path).join(", ")}${tests.length > 6 ? ", …" : ""}).`, note: "" });
  const fileLines = fileParts.map((f) => (f.note ? `${f.head}: ${f.note}` : f.head));
  const size = (p: Point) => (p.end !== undefined ? p.end - p.line + 1 : undefined);
  // With a room given: a place that fits one sub-agent before one that does not; a point with no size is neither.
  const tooLarge = (p: Point) => Number(focus.roomLines !== undefined && (size(p) ?? 0) > focus.roomLines);
  const sorted = [...s.points].sort((a, b) => Number(mine(b.path)) - Number(mine(a.path)) || Number(isTestPath(a.path)) - Number(isTestPath(b.path)) || tooLarge(a) - tooLarge(b) || a.rank - b.rank || a.share - b.share);
  const pointLines = (everyFile ? acrossFiles(sorted, s.files) : sorted).map(
    (p) => `- ${p.path}:${p.line} ${p.name}${size(p) !== undefined && size(p)! > 1 ? ` (${count(size(p)!)} lines${tooLarge(p) ? `, ${TOO_LARGE}` : ""})` : ""}: ${p.note}`,
  );
  const filesBlock = { title: everyFile ? EVERY_FILE : "What each file does (readers' notes):", lines: fileLines, what: "file(s)" };
  // The longest functions are the first thing a planner reads here, and each of them may be more than one sub-agent can hold.
  const whole = (line: string) => {
    const lines = Number(/\(([\d,]+) lines\)$/.exec(line)?.[1]?.replace(/,/g, ""));
    return focus.roomLines !== undefined && lines > focus.roomLines ? `${line}: ${TOO_LARGE}` : line;
  };
  const measuredBlock = { title: "Counted by the extension, not by a model:", lines: s.measured.map(whole), what: "line(s)" };
  const pointsBlock = { title: "Readers' points, each with the line where what it names begins:", lines: pointLines, what: "point(s)" };
  // What the project's own checkers report: every finding for the plan and a document, a task's own files' only for a
  // task on code (those are the ones it can fix, or must not add to).
  const checkerLines = (s.checkers ?? []).flatMap((c) => {
    if (!c.ran) return focus.files ? [] : [`- ${c.command}: did not run (${c.why ?? "no result"})`];
    const found = focus.files ? c.findings.filter((l) => (focus.files ?? []).some((f) => l.startsWith(f.replace(/\*.*$/, "")))) : c.findings;
    if (focus.files && !found.length) return [];
    const more = c.total - c.findings.length;
    const where = focus.files ? `, ${found.length} of them in this task's files` : c.inTests ? `, ${c.inTests} of them in test files` : "";
    return [`- ${c.command}: ${c.passed ? "passes" : `${c.total} finding(s)${where}`}${more > 0 && !focus.files ? ` (the first ${c.findings.length} below, those in code files first)` : ""}`, ...found.map((l) => `  ${l}`)];
  });
  const checkersBlock = { title: "Run by the extension before the work: the project's own checkers on the code as it is (their output, as printed):", lines: checkerLines, what: "line(s)" };
  // Each block may use a share of the room that is left when its turn comes; the last one gets all of it.
  // A document about the whole project is as much about its files as about the points: the files take half of what
  // the counted facts leave, the points the other half, and the files stand after the points as everywhere else.
  const shown: (typeof filesBlock)[] = focus.pointsFirst ? [measuredBlock, checkersBlock, pointsBlock, filesBlock] : [checkersBlock, filesBlock, measuredBlock, pointsBlock];
  const order: [typeof filesBlock, number][] = everyFile
    ? [[measuredBlock, 0.25], [checkersBlock, 0.15], [filesBlock, 0.5], [pointsBlock, 1]]
    : focus.pointsFirst
      ? [[measuredBlock, 0.25], [checkersBlock, 0.15], [pointsBlock, 0.7], [filesBlock, 1]]
      : [[checkersBlock, 0.2], [filesBlock, 0.45], [measuredBlock, 0.35], [pointsBlock, 1]];
  let room = Math.max(0, maxChars - head.length - 2);
  const out = new Map<typeof filesBlock, string>();
  for (const [i, [b, share]] of order.entries()) {
    if (!b.lines.length) continue;
    const last = order.slice(i + 1).every(([x]) => !x.lines.length);
    const budget = Math.floor(room * (last ? 1 : share)) - b.title.length - 2;
    if (budget < 80) continue;
    const t = everyFile && b === filesBlock ? takeFiles(fileParts, budget) : take(b.lines, budget, b.what);
    out.set(b, `${b.title}\n${t.text}`);
    room -= t.used + b.title.length + 2;
  }
  return [head, ...shown.filter((b) => out.has(b)).map((b) => out.get(b)!)].join("\n\n").slice(0, Math.max(maxChars, head.length));
}

const TOO_LARGE = "too large for one task as a whole";

/**
 * The points for a document about the whole project (DigestFocus.everyFile): every code file's first point before
 * any file's second, the largest file first, and the tests' points after the code's. The order within a file is
 * kept. Comparison on tomlkit, attempt 8: the report's writer had room for 6 of 306 points, and they were the
 * first points of the first six readers, who had read `__init__.py`, `api.py` and the start of `container.py`:
 * nothing on `items.py` (2,664 lines) or `parser.py`, and three of the report's four opportunities came from them.
 *
 * Within a file, a point on a larger function or class comes first, by the size the extension counted; a point
 * whose size is not counted keeps its place after those. Attempt 10: the writer had room for one point of each
 * file and got whichever came first in the reader's order: a 3-line `_is_empty_aot`, a module constant in
 * `api.py`, the typing overloads of `item()`, while `Container.append` (194 lines) and `item()` itself (163)
 * were in the counted list of the same message with no reader's note shown on them. The report's opportunities
 * were those first points, and none of them was a real problem.
 */
function acrossFiles(points: Point[], files: { path: string; lines: number }[]): Point[] {
  const lines = new Map(files.map((f) => [f.path, f.lines]));
  const size = (p: Point) => (p.end !== undefined ? p.end - p.line + 1 : 0);
  const spread = (group: Point[]) => {
    const byFile = new Map<string, Point[]>();
    for (const p of [...group].sort((a, b) => size(b) - size(a))) byFile.set(p.path, [...(byFile.get(p.path) ?? []), p]);
    const queues = [...byFile.entries()].sort((a, b) => (lines.get(b[0]) ?? 0) - (lines.get(a[0]) ?? 0)).map(([, q]) => q);
    const out: Point[] = [];
    for (let i = 0; queues.some((q) => i < q.length); i++) for (const q of queues) if (i < q.length) out.push(q[i]!);
    return out;
  };
  return [...spread(points.filter((p) => !isTestPath(p.path))), ...spread(points.filter((p) => isTestPath(p.path)))];
}

/** The files block of a document about the whole project (DigestFocus.everyFile). */
export const EVERY_FILE = "The code files, the largest first. Lines and what a file uses are counted; what it does is a reader's note:";

/**
 * Places the survey's points name that one sub-agent can have in front of it whole: a function or class of at
 * most `roomLines` lines, the code before its tests, each reader's first point before anyone's second. For the
 * planner whose task was too large: something that fits to plan instead.
 */
export function fittingPlaces(s: SurveyRecord, roomLines: number, max = 8): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...s.points].sort((a, b) => Number(isTestPath(a.path)) - Number(isTestPath(b.path)) || a.rank - b.rank || a.share - b.share)) {
    if (p.end === undefined) continue;
    const lines = p.end - p.line + 1;
    const key = `${p.path}:${p.line}`;
    if (lines < 3 || lines > roomLines || seen.has(key)) continue;
    seen.add(key);
    // Outside a fence in the planner's feedback: the name is a declaration's, found in the file by rule, and the path is escaped.
    out.push(`\`${p.name}\` in ${safeFileName(p.path)}, lines ${p.line}-${p.end} (${count(lines)} lines)`);
    if (out.length >= max) break;
  }
  return out;
}

/** Characters of digest a prompt with this context window is given: `share` of the window. */
export function digestChars(contextWindow: number, share: number): number {
  const w = contextWindow > 0 ? contextWindow : WINDOW_WHEN_UNKNOWN;
  return Math.max(1500, Math.min(60_000, Math.floor(w * share * tokenRate())));
}

/** Names a task's text gives as code: called like a function, in backticks, or written in camelCase, snake_case or PascalCase with two humps. */
export function codeNames(text: string): string[] {
  const out = new Set<string>();
  const pattern = /`([A-Za-z_$][\w$.]*)(?:\(\))?`|\b([A-Za-z_$][\w$]*)(?=\()|\b(_?[a-z]+[A-Z][\w$]*|_?[a-z]+(?:_[a-z\d]+)+|_[A-Za-z]\w+|[A-Z][a-z\d]+(?:[A-Z][a-z\d]+)+)\b/g;
  for (const m of text.matchAll(pattern)) {
    const name = (m[1] ?? m[2] ?? m[3])!.split(".").pop()!;
    if (name.length >= 3 && !/^(e\.g|i\.e)$/.test(name)) out.add(name);
  }
  return [...out];
}

/**
 * The code names in a task's text that are in none of the files the task may change, as those files are now.
 * Comparison on tomlkit: tasks were planned for functions that the files they named did not have. Only files
 * that exist are looked at, and only names the task itself gives: a name the task is to create is not there
 * either, which the note to the sub-agent says.
 */
export function namesNotInFiles(taskText: string, files: ReadonlyMap<string, string>): string[] {
  if (!files.size) return [];
  const all = [...files.values()].join("\n");
  const pathWords = new Set([...files.keys()].flatMap((p) => p.split(/[/.]/)));
  return codeNames(taskText).filter((n) => !pathWords.has(n) && !new RegExp(`(^|[^\\w$])${escapeRegExp(n)}(?![\\w$])`).test(all));
}
