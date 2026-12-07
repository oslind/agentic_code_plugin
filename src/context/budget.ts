import { closeOpenFences, DATA_TAG, safeFileName } from "./untrusted";

/** Characters per token until the server's own counts say otherwise: a safe overestimate for Qwen-family models. */
export const DEFAULT_CHARS_PER_TOKEN = 3.5;
/** Fewest counted prompts of one model before its own rate replaces the default. */
const MIN_SAMPLES = 8;
/** Only the newest counts of a model are kept, so the rate follows what is sent now. */
const MAX_SAMPLES = 50;
/** A shorter prompt is mostly the chat template's own tokens, and says little about the text. */
const MIN_SAMPLE_CHARS = 4000;
/** No tokenizer reads code or prose this fast: a count this low means the server read only part of the prompt. */
export const CUT_PROMPT_RATE = 6;

/**
 * How many times a character of code shown with its line numbers ("  12| text", as read_file and the survey show
 * it) counts against a character of other text. Comparison runs of 2026-12-07 (qwen3:8b): ordinary prompts ran at
 * about 4.2 characters per token, numbered code at 2.45 to 2.77. One rate for both is wrong either way round. In
 * attempt 4 the 47 survey readers' prompts, which are numbered code, set the rate to 2.59 for every prompt after
 * them: the first sub-agent's rules and task message were counted as 40% of an 8k window when they were 25%, so
 * its notes were cut to 1,572 characters, and each sub-agent worked in about half of the window.
 */
export const CODE_WEIGHT = 1.6;

const NUMBERED_LINE = /^ {0,8}\d{1,7}\|(?: .*)?$/gm;

/** A text's length as the token estimate counts it: lines shown with their number count CODE_WEIGHT times. */
export function weighedLength(text: string): number {
  if (!text.includes("|")) return text.length;
  let code = 0;
  for (const m of text.matchAll(NUMBERED_LINE)) code += m[0].length;
  return text.length + Math.round(code * (CODE_WEIGHT - 1));
}

const counted = new Map<string, number[]>();
let charsPerToken = DEFAULT_CHARS_PER_TOKEN;

/** Characters of ordinary text per token as estimateTokens counts them now. */
export function tokenRate(): number {
  return charsPerToken;
}

/** Characters of code shown with its line numbers per token, as estimateTokens counts them now. */
export function codeRate(): number {
  return charsPerToken / CODE_WEIGHT;
}

/**
 * Takes in what the server counted for a prompt (usage.prompt_tokens), so the estimate follows the model in
 * use instead of a fixed guess. Comparison run 2026-12-07: qwen3:8b read about 4.2 characters per token where
 * 3.5 was assumed, so a sixth of an 8k window was never used, while 35 requests were larger than the window
 * and the server dropped part of them without a word. The rate is the low tenth of a model's newest counts
 * (most prompts are then estimated a little too large, never too small), and the lowest across the models in
 * use. Returns "cut" when the count is so low for the text that the server cannot have read all of it; such a
 * count is never used. `weighed` is the prompt's length with numbered code counted as estimateTokens counts it
 * (weighedLength), so a prompt of code and a prompt of prose give the same rate.
 */
export function recordTokenCount(model: string, chars: number, promptTokens: number | undefined, weighed: number = chars): "cut" | undefined {
  if (!(typeof promptTokens === "number" && promptTokens > 0) || chars < MIN_SAMPLE_CHARS) return undefined;
  const rate = chars / promptTokens;
  if (rate > CUT_PROMPT_RATE) return "cut";
  // Between a plausible rate and a cut prompt nothing is certain, and below one character per token the count is not of this text.
  if (rate > 5 || rate < 1) return undefined;
  const list = counted.get(model) ?? [];
  list.push(Math.max(weighed, chars) / promptTokens);
  if (list.length > MAX_SAMPLES) list.shift();
  counted.set(model, list);
  const rates = [...counted.values()].filter((l) => l.length >= MIN_SAMPLES).map((l) => [...l].sort((a, b) => a - b)[Math.floor(l.length * 0.1)]!);
  charsPerToken = rates.length ? Math.min(4.5, Math.max(1, Math.min(...rates))) : DEFAULT_CHARS_PER_TOKEN;
  return undefined;
}

/** Forgets every count, back to the default rate. For tests, and when the model settings change. */
export function resetTokenCounts(): void {
  counted.clear();
  charsPerToken = DEFAULT_CHARS_PER_TOKEN;
}

/**
 * Token estimate. Real tokenizers vary by model: the rate starts at 3.5 characters per token and follows
 * the server's own counts once it has enough of them (recordTokenCount). Code shown with its line numbers
 * takes more tokens per character than other text (CODE_WEIGHT).
 */
export function estimateTokens(text: string): number {
  return Math.ceil(weighedLength(text) / charsPerToken);
}

/** Share of the context window the fixed start of a sub-agent's conversation (its rules and its task message) may take. */
export const HEAD_SHARE = 0.4;
/**
 * HEAD_SHARE for a sub-agent that writes a document from the survey of the code and nothing else (no code of its
 * own to read, no earlier task's work to describe). What it is given is its material, and its own steps are few:
 * the write, and the finish. Comparison attempt 4: the report on the whole project was written from 1,572
 * characters of the survey.
 */
export const DOCUMENT_HEAD_SHARE = 0.6;
/** Share of the context window one tool result (a file read, a search, a command's output) may take. */
export const RESULT_SHARE = 0.16;
/** Share of the context window the reads the extension makes for a sub-agent before its first step may take (worker/prepare.ts). */
export const PREPARE_SHARE = 0.2;

/**
 * Tokens a sub-agent's conversation leaves free for the reply: a quarter of the window, at most the 4096 that
 * windows of 16k and up always had. Comparison run 2026-12-07, 8k window: a fixed 4096 left half the window
 * for the conversation, which its fixed start alone filled, so notes were written 78 times in 319 steps.
 * Replies that had room were 601 tokens at the median and 2168 at the 95th percentile.
 */
export function stepReplyReserve(contextWindow: number): number {
  return Math.min(4096, Math.max(1024, Math.floor((contextWindow > 0 ? contextWindow : 0) / 4)));
}

export interface ContextSection {
  name: string;
  text: string;
  /** Higher is kept first. Sections with `required` are never dropped. */
  priority: number;
  required?: boolean;
  /**
   * Puts the text in its frame, such as an untrusted-data fence. A section
   * that must be cut is cut inside the frame, so the fence always closes.
   */
  wrap?: (text: string) => string;
  /**
   * The section written again for a smaller room, in tokens: a text put together from parts (the survey of the
   * code) keeps the parts that matter in the room it gets, instead of losing whatever stood last. Used when the
   * section does not fit whole; what it returns is still cut if it is too large.
   */
  refit?: (tokens: number) => string | undefined;
}

export interface FittedContext {
  text: string;
  tokens: number;
  dropped: string[];
  truncated: string[];
}

/**
 * Packs sections into a token budget. Required sections always go in.
 * Others are added by priority; the first one that doesn't fit is cut at a
 * line boundary, and the rest are dropped. Output keeps the original order.
 */
export function fitToBudget(sections: ContextSection[], budgetTokens: number): FittedContext {
  const order = new Map(sections.map((s, i) => [s, i]));
  const kept = new Map<ContextSection, string>();
  let used = 0;
  const framed = (s: ContextSection, text: string) => (s.wrap ? s.wrap(text) : text);
  for (const s of sections.filter((x) => x.required)) {
    kept.set(s, framed(s, s.text));
    used += estimateTokens(framed(s, s.text));
  }
  const dropped: string[] = [];
  const truncated: string[] = [];
  const optional = sections.filter((x) => !x.required).sort((a, b) => b.priority - a.priority);
  for (const s of optional) {
    const full = framed(s, s.text);
    const cost = estimateTokens(full);
    if (used + cost <= budgetTokens) {
      kept.set(s, full);
      used += cost;
      continue;
    }
    const room = budgetTokens - used - (s.wrap ? estimateTokens(s.wrap("")) : 0);
    const again = room > 0 ? s.refit?.(room) : undefined;
    if (again && estimateTokens(framed(s, again)) <= budgetTokens - used) {
      kept.set(s, framed(s, again));
      used += estimateTokens(framed(s, again));
      truncated.push(s.name);
      continue;
    }
    const text = again ?? s.text;
    // A section whose text holds its own fences (skills, fenced findings) is closed again after the cut.
    const ownFences = !s.wrap && text.includes(`<${DATA_TAG}`);
    const cutText = truncateToTokens(text, ownFences ? room - 40 : room);
    const cut = cutText && ownFences ? closeOpenFences(cutText) : cutText;
    if (cut) {
      kept.set(s, framed(s, cut));
      used += estimateTokens(framed(s, cut));
      truncated.push(s.name);
    } else {
      dropped.push(s.name);
    }
  }
  const text = [...kept]
    .sort(([a], [b]) => order.get(a)! - order.get(b)!)
    .map(([, t]) => t)
    .join("\n\n");
  return { text, tokens: used, dropped, truncated };
}

const MARKER = "\n[... truncated to fit the context window]";

export function truncateToTokens(text: string, tokens: number): string | undefined {
  const room = Math.floor(tokens * charsPerToken) - MARKER.length;
  if (room < 80) return undefined;
  const weighed = weighedLength(text);
  if (weighed <= room) return text;
  // Numbered code counts for more than its length, so fewer characters of it fit; the start of a text can be
  // denser than the whole, so the cut is checked and taken in again.
  let maxChars = Math.floor((room * text.length) / weighed);
  for (let i = 0; i < 4; i++) {
    const over = weighedLength(text.slice(0, maxChars)) / room;
    if (over <= 1) break;
    maxChars = Math.floor(maxChars / over);
  }
  if (maxChars < 80) return undefined;
  const slice = text.slice(0, maxChars);
  const lastLine = slice.lastIndexOf("\n");
  return (lastLine > maxChars / 2 ? slice.slice(0, lastLine) : slice) + MARKER;
}

/** A compact, indented listing of workspace files, cheaper in tokens than full paths. */
export function fileTree(files: string[]): string {
  const sorted = [...files].sort();
  const lines: string[] = [];
  let prev: string[] = [];
  for (const f of sorted) {
    const parts = f.split("/");
    let common = 0;
    while (common < parts.length - 1 && common < prev.length - 1 && parts[common] === prev[common]) common++;
    for (let i = common; i < parts.length; i++) {
      // Names are escaped: a name with a line break must not start a line of its own.
      lines.push("  ".repeat(i) + safeFileName(parts[i]!) + (i < parts.length - 1 ? "/" : ""));
    }
    prev = parts;
  }
  return lines.join("\n");
}

/** The file paths of a tree written by fileTree(): two spaces per level, folders end in "/". */
export function pathsOfTree(tree: string | undefined): string[] {
  const out: string[] = [];
  const stack: string[] = [];
  for (const line of (tree ?? "").split("\n")) {
    const name = line.trimStart();
    if (!name) continue;
    const depth = Math.floor((line.length - name.length) / 2);
    stack.length = depth;
    if (name.endsWith("/")) stack.push(name.slice(0, -1));
    else out.push([...stack, name].join("/"));
  }
  return out;
}
