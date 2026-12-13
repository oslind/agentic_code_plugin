import { z } from "zod";
import { ChatMessage, ModelProvider } from "../providers/types";

/**
 * Pulls a JSON value out of a model reply. Small models often wrap JSON in
 * reasoning blocks, code fences or prose, so this strips those before parsing.
 */
export function extractJson(raw: string): unknown {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  // An unclosed <think> means the model ran out of tokens while reasoning.
  if (/<think>/i.test(text)) {
    throw new SyntaxError("Reply ended inside a <think> block");
  }

  // A reply that is already valid JSON may itself contain ``` inside a string.
  try {
    return JSON.parse(text);
  } catch {
    // Not plain JSON; look for a fenced block next.
  }

  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    text = fence[1].trim();
  }

  try {
    return JSON.parse(text);
  } catch {
    // Fall back to the outermost object or array in the text.
  }
  const start = text.search(/[{[]/);
  if (start === -1) {
    throw new SyntaxError("No JSON found in reply");
  }
  // The first complete value, so text or stray closing braces after it do not matter: run 6 without
  // structured output got a valid plan followed by one "}" too many, four times in a row.
  const first = firstValueEnd(text, start);
  if (first !== undefined) {
    try {
      return JSON.parse(text.slice(start, first + 1));
    } catch {
      // Not valid after all; try the widest span below.
    }
  }
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  const end = text.lastIndexOf(close);
  if (end <= start) {
    throw new SyntaxError("Unterminated JSON in reply");
  }
  return JSON.parse(text.slice(start, end + 1));
}

/** Index of the bracket that closes the JSON value opening at `start`, skipping strings; undefined if it never closes. */
function firstValueEnd(text: string, start: number): number | undefined {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return undefined;
}

/** The model's thinking: what the server returned separately, or the text of <think> blocks in the reply. */
export function extractThinking(content: string, reasoning?: string): string | undefined {
  if (reasoning?.trim()) return reasoning.trim();
  const blocks = [...content.matchAll(/<think>([\s\S]*?)(?:<\/think>|$)/gi)].map((m) => m[1]!.trim()).filter(Boolean);
  return blocks.length ? blocks.join("\n\n") : undefined;
}

const CUT_OFF = "Your reply was cut off at the length limit before the JSON was complete. Think briefly and keep every field short.";

export interface StructuredCallOptions<T> {
  provider: ModelProvider;
  messages: ChatMessage[];
  schema: z.ZodType<T>;
  schemaName: string;
  /** Extra attempts after the first one. Each retry tells the model what was wrong. */
  maxRetries?: number;
  signal?: AbortSignal;
  onAttempt?: (attempt: number, error?: string) => void;
  /** Called with the model's thinking for each reply that has any. */
  onThinking?: (thinking: string) => void;
  /** Longest reply, in tokens, for this call (the provider's own caps still apply). */
  maxTokens?: number;
  /** Repairs the parsed JSON before it is validated, for slips that have one safe fix (a retry costs a model call). */
  repair?: (value: unknown) => unknown;
  /**
   * The schema sent to the server, when it should be narrower than the one the reply is checked
   * against: a sub-agent's role offers only some tools, but a model that ignores the format and
   * names another still gets a normal answer from the caller instead of a retry.
   */
  sendSchema?: z.ZodType;
  /**
   * A check of a valid reply against something the reply cannot show by itself, such as the project's files. What
   * it returns goes back to the model once as the problem of its reply, within the same retries (no call is added
   * to the most a caller already allows). A reply it sent back is still used when no later reply is valid, and the
   * last attempt is never checked: the caller decides what to do with what is left.
   */
  recheck?: (value: T) => Promise<string | undefined>;
}

/**
 * Token cap for the coordinator's short verdicts (review, supervision, verification, consults). Their JSON
 * is a few hundred tokens; in e2e runs 5 and 6, qwen3:8b sometimes thought until the 8192-token cap
 * (about 6 minutes) and gave nothing. With this cap such a call ends sooner and is retried without thinking.
 */
export const VERDICT_MAX_TOKENS = 3072;

/** Token cap for plans: a plan's JSON is longer than a verdict (run 6E: a plan call thought for 354 s and gave nothing; 6F: 266 s at a 6144 cap). */
export const PLAN_MAX_TOKENS = 4096;

/**
 * Most characters a structured call may think before it answers; past it the call is asked again without
 * thinking. Run 14 (827 calls): answered calls thought 1.5k characters at the median and 12.7k at p99 (max
 * 21.5k); the 14 runaways that gave nothing thought 17-38k (161-360 s each, over 4,000 s in all).
 */
export const THINKING_BUDGET_CHARS = 16_000;

export class StructuredOutputError extends Error {
  constructor(
    message: string,
    readonly attempts: number,
    readonly lastReply: string,
  ) {
    super(message);
    this.name = "StructuredOutputError";
  }
}

/**
 * Asks the model for JSON matching `schema`, validates it, and retries with
 * the validation error as feedback. This is the main guard that lets small
 * models drive tools reliably.
 */
export async function callStructured<T>(options: StructuredCallOptions<T>): Promise<T> {
  const { provider, schema, schemaName, signal } = options;
  const maxRetries = options.maxRetries ?? 2;
  const jsonSchema = z.toJSONSchema(options.sendSchema ?? schema) as Record<string, unknown>;
  const messages = [...options.messages];
  let lastReply = "";
  let lastError = "";

  // A valid reply that the caller's own check sent back: used if nothing valid follows it.
  let sentBack: { value: T } | undefined;
  // After a reply that thought until the length limit, the retries ask the server not to think.
  let thinkingCutOff = false;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    options.onAttempt?.(attempt, attempt > 0 ? lastError : undefined);
    const reply = await provider.chat({
      messages,
      jsonSchema: { name: schemaName, schema: jsonSchema },
      signal,
      maxTokens: options.maxTokens,
      noThinking: thinkingCutOff || undefined,
      thinkingBudget: thinkingCutOff ? undefined : THINKING_BUDGET_CHARS,
    });
    lastReply = reply.content;
    const thinking = extractThinking(reply.content, reply.reasoning);
    if (thinking) options.onThinking?.(thinking);
    let problem: string | undefined;

    try {
      // A reply stopped at the length limit is never used, even if what arrived happens to parse:
      // a string in it (the reply to the user) may end mid-sentence.
      if (reply.truncated) {
        thinkingCutOff = true;
        throw new SyntaxError(CUT_OFF);
      }
      const raw = extractJson(reply.content);
      const parsed = schema.safeParse(options.repair ? options.repair(raw) : raw);
      if (parsed.success) {
        // A check that cannot be made (a file that cannot be read) finds nothing.
        const found = options.recheck && !sentBack && attempt < maxRetries ? await options.recheck(parsed.data).catch(() => undefined) : undefined;
        signal?.throwIfAborted();
        if (!found) return parsed.data;
        sentBack = { value: parsed.data };
        problem = found;
      } else lastError = z.prettifyError(parsed.error);
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = (err as Error).message;
    }
    if (problem) lastError = problem;

    messages.push(
      // A cut-off reply is long by definition; sent back whole it would leave even less room for the next one.
      { role: "assistant", content: reply.truncated ? `${reply.content.slice(0, 1000)} …(cut off)` : reply.content },
      {
        role: "user",
        // After a cut-off, "/no_think" asks Qwen3 models to answer without thinking (other models read it as plain text).
        // In the e2e runs, qwen3:8b sometimes thought until the 8192-token cap (about 6 minutes on Oskar's GPU) and gave nothing.
        content: `${problem ?? `Your reply was not valid. Problem:\n${lastError}`}\n\nReply again with only the corrected JSON object. No prose, no code fences.${reply.truncated ? " /no_think" : ""}`,
      },
    );
  }
  if (sentBack) return sentBack.value;

  throw new StructuredOutputError(
    `Model did not return valid ${schemaName} after ${maxRetries + 1} attempts: ${lastError}`,
    maxRetries + 1,
    lastReply,
  );
}
