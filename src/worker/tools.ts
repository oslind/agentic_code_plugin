import { docInsideBody, droppedCalls, duplicateDeclarations, duplicateFunctions, unusedImportNames, exportStyleHints, halfIndexHints, ModuleStyle, moduleStyleOf, importProblems, moduleStyleProblems, unexportedProblems } from "../changes/moduleStyle";
import { CommandSink } from "../checks/commandTerminal";
import { CheckConfig, CheckResult, runCheck } from "../checks/runner";
import { withAssertNotes } from "../checks/failures";
import { ProjectFiles, readIfThere } from "../tools/sandbox";
import { ToolCall } from "../tools/protocol";
import { isSecretPath } from "../tools/policy";
import { DATA_REMINDER, neutralize, restoreNeutralized, safeFileName, toolDataBlock } from "../context/untrusted";
import { codeRate, tokenRate } from "../context/budget";
import { renameLeftovers } from "../coordinator/review";
import { extractFunction } from "../changes/extract";

const MAX_READ_LINES = 300;
/** Characters read_files shows in all, shared out over its files. */
const MAX_READ_FILES_CHARS = 24_000;
const MAX_LIST = 200;
const MAX_MATCHES = 40;
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
/** Most bytes of a file read_file looks at. Larger files are read from the start only. */
const MAX_READ_BYTES = 2 * 1024 * 1024;
/** Most bytes one search reads across all files, so a search over a huge project stays cheap. */
const MAX_SEARCH_TOTAL_BYTES = 64 * 1024 * 1024;

export interface ToolContext {
  sandbox: ProjectFiles;
  checks: CheckConfig[];
  signal?: AbortSignal;
  /** Where checks run: a scratch copy that holds the pending changes. */
  checkDir?: () => Promise<string>;
  /** The extension's terminal, where commands are shown as they run. */
  terminal?: CommandSink;
  /** Called after a command ran, so the chat can show it with its output. */
  onCommand?: (command: string, result: CheckResult) => void;
  /** The task's instructions, for rule checks that compare a draft with what was asked. */
  said?: string;
  /**
   * Most tokens one result may take: a share of the model's context window. A read then shows the lines that
   * fit and says where to read on. Comparison run 2026-12-07 (8k window): a read of 300 lines was up to 3.7k
   * tokens, nearly half the window, whatever else the conversation held. Unset: only the fixed limits apply.
   */
  maxResultTokens?: number;
}

/**
 * Characters a result's project text may take under `maxResultTokens`, or `fixed` when that is smaller or nothing
 * is set. `numbered`: the text is code shown with its line numbers, which takes more tokens per character.
 */
export function resultChars(maxResultTokens: number | undefined, fixed: number, numbered = false): number {
  if (!(maxResultTokens && maxResultTokens > 0)) return fixed;
  // The fence, the header line and the note on where to read on take a little of the same room.
  return Math.max(400, Math.min(fixed, Math.floor(maxResultTokens * (numbered ? codeRate() : tokenRate())) - 300));
}

/** The lines of a file a read actually showed the model, so coverage counts what was seen, not what was asked for. */
export interface FileRead {
  path: string;
  /** First and last line shown, from 1. */
  from: number;
  to: number;
  /** Lines in the part of the file that could be read. */
  total: number;
  /** True when the file was too large to read to its end, so no read of it is ever complete. */
  cut: boolean;
}

export interface ToolOutcome {
  ok: boolean;
  output: string;
  /** Set when the call changed a file. */
  wrote?: string;
  /** Set when the call showed (part of) files. */
  read?: FileRead[];
}

/** Longest line a read shows; the rest of a longer line is cut (second audit of PR #55, F2). */
export const MAX_LINE_CHARS = 2000;

/** A line as a read shows it: cut at MAX_LINE_CHARS, saying how much is left out. */
function shownLine(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} [… line cut: ${line.length - MAX_LINE_CHARS} more characters]` : line;
}

/** Text read from the project (file lines, file names, search hits, check output), with where it came from. */
interface Data {
  data: string;
  source: string;
}

/** A tool result as runTool builds it: the extension's own text, and project text that executeTool fences. */
type Part = string | Data;

interface RawOutcome extends Omit<ToolOutcome, "output"> {
  output: string | Part[];
}

/**
 * Runs an already policy-checked call. Every file access goes through the sandbox. Every result, errors and
 * file names included, is neutralized here, the one place all tool output passes (second audit of PR #55, F4):
 * project text can never carry a live chat-template token or a data fence to the model. Text read from the
 * project is also fenced in <untrusted_data> tags labelled with its source, like the files given before the
 * first step (external audit of 0.7.0, finding 2). The extension's own notes stay outside the fence.
 */
export async function executeTool(call: ToolCall, ctx: ToolContext, options: { fence?: boolean } = {}): Promise<ToolOutcome> {
  const out = await runTool(call, ctx);
  return { ...out, output: renderParts(out.output, options.fence ?? true) };
}

/** `fence: false` is for a caller that fences the whole result itself (prepare.ts), so it is not fenced twice. */
function renderParts(output: string | Part[], fence: boolean): string {
  if (typeof output === "string") return neutralize(output);
  if (!fence) return neutralize(output.map((p) => (typeof p === "string" ? p : p.data)).join(""));
  const text = output.map((p) => (typeof p === "string" ? neutralize(p) : toolDataBlock(p.source, p.data))).join("");
  return output.some((p) => typeof p !== "string") ? `${text}\n${DATA_REMINDER}` : text;
}

async function runTool(call: ToolCall, ctx: ToolContext): Promise<RawOutcome> {
  try {
    switch (call.tool) {
      case "read_file": {
        // Never more than MAX_READ_BYTES is read, however large the file is.
        const got = await ctx.sandbox.readHead(call.path, MAX_READ_BYTES).catch((err: Error) => ({ error: err.message }));
        if ("error" in got) return { ok: false, output: `${got.error}${await samePathHint(ctx, call.path)}` };
        const head = got;
        const lines = head.text.split("\n");
        // The last line of a cut file may be cut too.
        if (head.truncated && lines.length > 1) lines.pop();
        const start = Math.max(1, call.startLine ?? 1);
        const wanted = Math.min(lines.length, call.endLine ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1);
        // As many of the lines asked for as fit the result's share of the context, and always the first one.
        const room = resultChars(ctx.maxResultTokens, Number.MAX_SAFE_INTEGER, true);
        const shown: string[] = [];
        let used = 0;
        for (let n = start; n <= wanted; n++) {
          const line = `${String(n).padStart(4)}| ${shownLine(lines[n - 1]!)}`;
          if (used + line.length > room && shown.length) break;
          shown.push(line);
          used += line.length + 1;
        }
        const end = start + shown.length - 1;
        const body = shown.join("\n");
        const more = end < lines.length ? `\n[lines ${end + 1}-${lines.length} not shown; read again with startLine=${end + 1}]` : "";
        const big = head.truncated ? `\n[the file is ${Math.round(head.size / (1024 * 1024))} MB; only its first ${lines.length} lines can be read. Use search to find something further on]` : "";
        const read: FileRead[] = end >= start ? [{ path: call.path, from: start, to: end, total: lines.length, cut: head.truncated }] : [];
        // File text is shown with chat-template tokens and data fences broken (neutralize), and the name escaped,
        // so a file cannot fake a turn or a fence (security audit of PR #55). Writes put such tokens back.
        const name = safeFileName(call.path);
        return { ok: true, output: [`${name} (${head.truncated ? `first ${lines.length}` : lines.length} lines)\n`, { source: `file ${name}`, data: body }, `${more}${big}`], read };
      }
      case "read_files": {
        // Benchmark pass 1, find-throwing: a researcher given 15 files spent a model call (about 30 s) on each.
        // One call reads them all, each cut to its share of a fixed budget so the reply stays small.
        const paths = call.paths.map((x) => x.trim()).filter(Boolean);
        const share = Math.max(400, Math.floor(resultChars(ctx.maxResultTokens, MAX_READ_FILES_CHARS, true) / Math.max(1, paths.length)));
        const parts: Part[] = [];
        const read: FileRead[] = [];
        for (const p of paths) {
          const head = await ctx.sandbox.readHead(p, MAX_READ_BYTES).catch((err: Error) => ({ error: err.message }));
          if ("error" in head) {
            parts.push(`${parts.length ? "\n\n" : ""}${safeFileName(p)}: could not be read (${head.error}).${await samePathHint(ctx, p)}`);
            continue;
          }
          const lines = head.text.split("\n");
          if (head.truncated && lines.length > 1) lines.pop();
          const shown: string[] = [];
          let used = 0;
          for (const [i, l] of lines.slice(0, MAX_READ_LINES).entries()) {
            const line = `${String(i + 1).padStart(4)}| ${shownLine(l)}`;
            if (used + line.length > share && shown.length) break;
            shown.push(line);
            used += line.length + 1;
          }
          const more = shown.length < lines.length ? `\n[lines ${shown.length + 1}-${lines.length} not shown; read them with read_file and startLine=${shown.length + 1}]` : "";
          const big = head.truncated ? `\n[the file is too large to read to its end; only its first ${lines.length} lines can be read]` : "";
          const name = safeFileName(p);
          parts.push(`${parts.length ? "\n\n" : ""}${name} (${lines.length} lines)\n`, { source: `file ${name}`, data: shown.join("\n") }, `${more}${big}`);
          read.push({ path: p, from: 1, to: shown.length, total: lines.length, cut: head.truncated });
        }
        return { ok: true, output: parts, read };
      }
      case "list_files": {
        const files = await ctx.sandbox.listFiles(call.glob, MAX_LIST + 1);
        if (files.length === 0) {
          // Check 2026-11-09: list_files "mod_002.js" (no folder) found nothing, and the file was reported missing.
          const elsewhere = /[*?[{]/.test(call.glob) ? [] : await ctx.sandbox.listFiles(`**/${call.glob.split("/").pop()}`, 5).catch(() => [] as string[]);
          return {
            ok: true,
            output: elsewhere.length
              ? [`No files match "${call.glob}" exactly, but the project has:\n`, { source: "file names", data: elsewhere.filter((f) => !isSecretPath(f)).map(safeFileName).join("\n") }, "\nPaths start at the project root."]
              : "No files match.",
          };
        }
        // Secret files are never readable; their names are left out too (second audit of PR #55).
        const names = fitLines(files.slice(0, MAX_LIST).filter((f) => !isSecretPath(f)).map(safeFileName), resultChars(ctx.maxResultTokens, Number.MAX_SAFE_INTEGER));
        const more = files.length > MAX_LIST || names.left ? "\n[more files not shown; use a narrower glob]" : "";
        return { ok: true, output: [{ source: "file names", data: names.lines.join("\n") }, more] };
      }
      case "search": {
        const files = await ctx.sandbox.listFiles(call.glob ?? "**", 5000);
        const hits: string[] = [];
        let scanned = 0;
        let stoppedEarly = false;
        for (const f of files) {
          if (hits.length >= MAX_MATCHES) break;
          if (scanned >= MAX_SEARCH_TOTAL_BYTES) {
            stoppedEarly = true;
            break;
          }
          // Secret files cannot be read, so they cannot be searched either.
          if (isSecretPath(f)) continue;
          let text: string;
          try {
            // Large files are skipped without being read: at most the limit plus one byte is read to find out.
            const head = await ctx.sandbox.readHead(f, MAX_SEARCH_FILE_BYTES);
            if (head.truncated) continue;
            text = head.text;
          } catch {
            continue;
          }
          scanned += Buffer.byteLength(text, "utf8");
          if (text.includes("\u0000")) continue;
          text.split("\n").forEach((line, i) => {
            if (hits.length < MAX_MATCHES && line.includes(call.query)) hits.push(`${safeFileName(f)}:${i + 1}: ${line.trim().slice(0, 200)}`);
          });
        }
        const partial = stoppedEarly ? `\n[search stopped after reading ${MAX_SEARCH_TOTAL_BYTES / (1024 * 1024)} MB; use a narrower glob]` : "";
        const fit = fitLines(hits, resultChars(ctx.maxResultTokens, Number.MAX_SAFE_INTEGER));
        const cut = fit.left ? `\n[${fit.left} more matches not shown; add a "glob" or search for something more specific]` : "";
        return { ok: true, output: hits.length ? [{ source: "search results", data: fit.lines.join("\n") }, `${cut}${partial}`] : `No matches for '${call.query}'.${partial}` };
      }
      case "write_file": {
        // Null only when no file is there: one that cannot be read whole must not be replaced unseen (Gemini audit, F-11).
        const existing = await readIfThere(ctx.sandbox, call.path);
        const before = /\.(c|m)?js$/i.test(call.path) ? existing : null;
        // Run 13, new-module-used: qwen wrote "\\n" in its JSON, so src/format.js became one line starting with
        // "//": the whole module was a comment, exported nothing, and the next task failed for 30 minutes.
        const { text: content, note } = realBreaks(restoreNeutralized(call.content, existing));
        await ctx.sandbox.writeFile(call.path, content);
        return { ok: true, output: draftNote(call.path, `${content.split("\n").length} lines`) + note + (await writeWarning(ctx, call.path, before, content)), wrote: call.path };
      }
      case "insert_lines": {
        // Run 11, use-strict-everywhere: "add a line at the top" was a fight with exact matching in every file.
        const text = await ctx.sandbox.readFile(call.path);
        const lines = text.split("\n");
        if (call.line > lines.length + 1) return { ok: false, output: `${call.path} has ${lines.length} lines; line must be between 1 and ${lines.length + 1}.` };
        const { text: inserted, note } = realBreaks(restoreNeutralized(call.text, text));
        const added = inserted.replace(/\n$/, "").split("\n");
        lines.splice(call.line - 1, 0, ...added);
        const edited = lines.join("\n");
        await ctx.sandbox.writeFile(call.path, edited);
        return { ok: true, output: draftNote(call.path, `${added.length} line(s) inserted at line ${call.line}`) + note + (await writeWarning(ctx, call.path, text, edited)), wrote: call.path };
      }
      case "replace_lines": {
        const text = await ctx.sandbox.readFile(call.path);
        const { text: written, note } = realBreaks(restoreNeutralized(call.text, text));
        const r = replaceLines(text, { from: call.from, to: call.to, first: restoreNeutralized(call.first, text), last: call.last === undefined ? undefined : restoreNeutralized(call.last, text), text: written });
        if (!r.ok) {
          const name = safeFileName(call.path);
          return { ok: false, output: r.show ? [`Nothing was changed in ${name}. ${r.why} The file has these lines there now:\n`, { source: `file ${name}`, data: r.show }, `\nTake the line numbers and the two texts from these lines and send the call again.`] : `Nothing was changed in ${name}. ${r.why}` };
        }
        await ctx.sandbox.writeFile(call.path, r.edited);
        const what = r.added ? `lines ${r.from}-${r.to} replaced with ${r.added} line(s)` : `lines ${r.from}-${r.to} deleted`;
        const moved = r.block
          ? ` Your "first" held the whole block of old lines, and the file has them at ${r.from}-${r.to}, not at ${call.from}-${call.to}: those lines were replaced.`
          : r.moved
            ? ` Your line numbers were from before an earlier change: the lines that read as your "first" and "last" are at ${r.from}-${r.to} now, and were replaced there.`
            : r.blank
              ? ` Line ${r.to !== call.to ? call.to : call.from} of the file is empty: the lines that read as your "first" and "last" are ${r.from} and ${r.to}, so lines ${r.from}-${r.to} were replaced.`
              : "";
        const delta = r.added - (r.to - r.from + 1);
        const shift = delta && r.to < r.total ? ` The lines that were after line ${r.to} are now ${Math.abs(delta)} line(s) further ${delta > 0 ? "down" : "up"}: read them again before you use their line numbers.` : "";
        return { ok: true, output: draftNote(call.path, what) + moved + shift + note + (await writeWarning(ctx, call.path, text, r.edited)), wrote: call.path };
      }
      case "extract_function": {
        const text = await ctx.sandbox.readFile(call.path);
        const name = safeFileName(call.path);
        const r = extractFunction(text, call.path, { from: call.from, to: call.to, first: restoreNeutralized(call.first, text), last: restoreNeutralized(call.last, text), name: call.name });
        const names = (list: string[]) => (list.length ? list.map((n) => `\`${n}\``).join(", ") : "nothing");
        if (!r.ok) {
          // The longest lines inside that it can move, as numbers and a fenced read of them: never the same refused call again.
          const inside = r.inside
            ? ` The longest lines inside them that it can move as they are: lines ${r.inside.from}-${r.inside.to}, shown below (passed in: ${names(r.inside.passIn)}; given back: ${names(r.inside.giveBack)}). To move those, call extract_function with from ${r.inside.from}, to ${r.inside.to}, and their first and last line as they read below; then make in place what else your task asks for.`
            : "";
          const lead = `Nothing was changed in ${name}. ${r.why}${inside}`;
          return { ok: false, output: r.show ? [`${lead} ${r.inside ? "Those lines" : "The file has these lines there"} now:\n`, { source: `file ${name}`, data: r.show }] : lead };
        }
        await ctx.sandbox.writeFile(call.path, r.edited);
        const shift = r.delta ? ` The lines that were after line ${r.to} have moved: read the file again before you use a line number from an earlier read.` : "";
        const found = r.asked ? ` Lines ${r.asked.from}-${r.asked.to} did not read as your "first" and "last", and lines ${r.from}-${r.to} do: an earlier change had moved them, so those were moved.` : "";
        const untyped = r.untyped?.length ? ` \`${r.enclosing}\` has types written, and these names passed in have none that it gives: ${names(r.untyped)}. Write their types in the new function if the project's type check needs them.` : "";
        return {
          ok: true,
          output:
            draftNote(call.path, `lines ${r.from}-${r.to} moved into a new function`) +
            `${found} The new function \`${call.name}\` is at lines ${r.helperFrom}-${r.helperTo}, after \`${r.enclosing}\`, and line ${r.from} now calls it: \`${r.call}\`. Passed in: ${names(r.passIn)}. Given back: ${names(r.giveBack)}.${untyped}${shift} Run the tests now. Moving lines out is a whole change on its own: if the tests pass, you may finish with it. Only if your task asks for more than this move, make that change next, in small steps, and run the tests after each.` +
            (await writeWarning(ctx, call.path, text, r.edited)),
          wrote: call.path,
        };
      }
      case "replace_in_file": {
        const text = await ctx.sandbox.readFile(call.path);
        // Text the model copied from a neutralized read gets the file's own tokens back, so it still matches.
        // A rename: every occurrence at once (run 10: a rename cost 9 minutes of exact-match retries).
        const every = call.all === true;
        const { search, replace, count, note } = searchAsRead(text, restoreNeutralized(call.search, text), restoreNeutralized(call.replace, text), every);
        if (count === 0 || (count > 1 && !every)) {
          // Run 10: the hint about written-out \n came three times although the text with real line breaks did
          // not match either; the hint now only comes when real line breaks would have matched.
          const unescaped = writtenOutBreaks(search) ? unescapeBreaks(search) : undefined;
          const breaksHint = unescaped && occurrences(text, unescaped) > 0 ? " Your search text has the two characters \\n where the file has line breaks: put real line breaks in it (one \\n in the JSON string, not two)." : "";
          return {
            ok: false,
            output:
              count === 0
                ? `The search text was not found in ${call.path}.${breaksHint}${patternHint(search)}${nearestMatch(text, unescaped ?? withoutPatternEscapes(search)) ??" Read the file again and copy the text exactly, including indentation."}${
                    // Final rerun of the 2026-12-07 comparison: 20 of one sub-agent's 30 edit calls were refused here,
                    // on blocks of 10 to 40 lines copied nearly right, until its steps ran out.
                    search.includes("\n") ? ` For a change of several lines, replace_lines needs no exact copy of them: it takes their line numbers and the text of the first and the last line.` : ""
                  }${
                    // Run 10B, parallel-changes: the median task timed out re-reading a 20-line file to get a replace right.
                    text.split("\n").length <= 60 ? ` ${call.path} is short: you can also read it once and write it whole with write_file, keeping every line you do not need to change exactly as it is.` : ""
                  }`
                : `The search text occurs ${count} times in ${call.path}. Include more surrounding lines so it matches once, or add "all": true to replace every occurrence (for a rename).${
                    // Run 14: the duplicate was the sub-agent's own second copy of a function, and it never noticed.
                    [...duplicateDeclarations(text)].map(([name, lines]) => ` The file declares ${name} ${lines.length} times (lines ${lines.join(", ")}): if that is a copy you made, delete the extra one first.`).join("")
                  }`,
          };
        }
        // Run 16, old-test-pins-value: "18" -> "17" with all: true also changed the inputs [18,20,22] of another test.
        // "all" is for renaming names; a bare number or symbol occurs in unrelated places.
        if (every && count > 1 && !/[A-Za-z_$]/.test(search)) {
          return { ok: false, output: `"all": true is for renaming a name, and "${search.slice(0, 40)}" is not one: it occurs ${count} times in ${call.path}, also where it means something else. Include the surrounding text of the one place to change so it matches once, without "all".` };
        }
        const edited = every ? text.split(search).join(replace) : text.replace(search, () => replace);
        await ctx.sandbox.writeFile(call.path, edited);
        return { ok: true, output: draftNote(call.path, every ? `${count} replacement(s)` : "edit") + note + (await writeWarning(ctx, call.path, text, edited)), wrote: call.path };
      }
      case "run_check": {
        const check = ctx.checks.find((c) => c.name === call.name);
        if (!check) return { ok: false, output: `Unknown check '${call.name}'.` };
        const res = await runCheck(check, ctx.checkDir ? await ctx.checkDir() : ctx.sandbox.root, ctx.signal, ctx.maxResultTokens ? resultChars(ctx.maxResultTokens, 4000) : undefined, ctx.terminal);
        ctx.onCommand?.(check.command, res);
        if (res.notFound) return { ok: false, output: `${check.name}: could not run, its command does not exist in this project (${res.output}). It is not a check of your work; do not run it again.` };
        return { ok: res.passed, output: [`${check.name}: ${res.passed ? "passed" : "FAILED"}\n`, { source: `output of check ${check.name}`, data: withAssertNotes(res.output) }] };
      }
      case "finish":
        return { ok: true, output: call.summary };
      case "ask_user":
      case "ask_coordinator":
      case "load_skill":
      case "request_check":
      case "run_command":
        // The worker handles these itself; they never reach here.
        return { ok: false, output: `${call.tool} is handled by the worker.` };
    }
  } catch (err) {
    return { ok: false, output: (err as Error).message };
  }
}

/** The first lines that fit `chars` (always the first one), and how many were left out. */
function fitLines(lines: string[], chars: number): { lines: string[]; left: number } {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length > chars && out.length) break;
    out.push(l);
    used += l.length + 1;
  }
  return { lines: out, left: lines.length - out.length };
}

/**
 * Project files with the same name as a path that could not be read. Check 2026-11-09: a researcher looked for
 * mod_002.js without its folder, reported "file not found", and the answer repeated it as a fact.
 */
async function samePathHint(ctx: ToolContext, p: string): Promise<string> {
  const base = p.split("/").pop()!;
  const found = (await ctx.sandbox.listFiles(`**/${base}`, 5).catch(() => [] as string[])).filter((f) => f !== p);
  return found.length ? ` The project has ${found.map(safeFileName).join(", ")}: use that path. Never report a file as missing before you have tried it.` : "";
}

/** loadWarning(), plus names the draft takes from a project module that does not export them (read through the sandbox). */
async function writeWarning(ctx: ToolContext, path: string, before: string | null, after: string): Promise<string> {
  const imports = await importProblems([{ path, proposed: after }], (p) => ctx.sandbox.readFile(p));
  return loadWarning(path, before, after, await moduleStyleOf(ctx.sandbox.root), ctx.said) + (imports.length ? `\nWarning: ${imports.join(" ")}` : "");
}

/**
 * A warning when a JavaScript draft can no longer load and could before. Run 6 left half of an old
 * function after the closing brace of a replace_in_file edit; nothing told the sub-agent until review.
 */
export function loadWarning(path: string, before: string | null, after: string, style?: ModuleStyle, said?: string): string {
  const unexported = [...unexportedProblems([{ path, original: before, proposed: after }], said), ...docInsideBody([{ path, original: before, proposed: after }]), ...duplicateFunctions([{ path, original: before, proposed: after }])];
  const problems = moduleStyleProblems([{ path, original: before, proposed: after }], style);
  const hints = halfIndexHints(path, after).filter((h) => !before || !halfIndexHints(path, before).includes(h));
  // Not a warning here: the import usually comes one edit before the call, and "remove the import" right after adding
  // it made the model flip a require back and forth (run 13). The review and verification hold it as a problem.
  const notUsedYet = unusedImportNames([{ path, original: before, proposed: after }]).map((n) => `${path} imports ${n.name} now and does not use it yet: call ${n.name} where the request needs it before you finish.`);
  const exportsHint = [...exportStyleHints(path, before, after), ...droppedCalls([{ path, original: before, proposed: after }], said), ...notUsedYet];
  const hint = `${hints.length ? `\nCheck: ${hints.join(" ")} Try the function on an odd-length input with run_command (node -e) before you finish.` : ""}${exportsHint.length ? `\nCheck: ${exportsHint.join(" ")}` : ""}`;
  const leftovers = renameLeftovers([{ path, text: after }], said);
  const exportNote = [...unexported, ...leftovers].length ? `\nWarning: ${[...unexported, ...leftovers].join(" ")}` : "";
  if (!problems.length) return hint + exportNote;
  // Run 6H: a 15-line stats.js got seven replace_in_file patches, each making it worse. A small file is easier to write whole.
  const small = after.split("\n").length <= 80;
  return `${hint}\nWarning: ${problems.join(" ")} ${small ? `Read the whole file with read_file, then write it again whole with write_file, correct from top to bottom, instead of patching it further.` : "Read the file and fix it before you finish."}${exportNote}`;
}

/** A replace_lines call as the tool reads it. */
export interface LineEdit {
  from: number;
  to: number;
  /** The text of line `from`, and of line `to` (needed when `to` is after `from`). Compared without the spaces at their ends. */
  first: string;
  last?: string;
  /** The new lines; empty deletes the range. */
  text: string;
}

export type LineEditResult =
  | {
      ok: true;
      edited: string;
      from: number;
      to: number;
      added: number;
      total: number;
      moved: boolean;
      /** The whole old block stood in "first", and it is these lines, not the range of the call. */
      block?: boolean;
      /** A number of the call was on an empty line beside the line whose text it gave: these are the lines with text. */
      blank?: boolean;
    }
  | { ok: false; why: string; show?: string };

/** Lines `from`-`to` as a read shows them, with one line either side; of a long range only its two ends. */
function numberedAround(lines: string[], from: number, to: number): string {
  const row = (n: number) => `${String(n).padStart(4)}| ${shownLine(lines[n - 1]!)}`;
  const span = (a: number, b: number) => Array.from({ length: Math.max(0, Math.min(lines.length, b) - Math.max(1, a) + 1) }, (_, i) => row(Math.max(1, a) + i));
  return to - from <= 12 ? span(from - 1, to + 1).join("\n") : [...span(from - 1, from + 2), "   …", ...span(to - 2, to + 1)].join("\n");
}

/**
 * Replaces lines by their numbers, for a model that cannot copy a block of lines exactly (final rerun of the
 * 2026-12-07 comparison: 20 of one sub-agent's 30 replace_in_file calls were refused on a search text that was
 * nearly right, and the task ran out of steps). The numbers alone would be unsafe: they go stale with every
 * earlier change to the file. So the call also gives the text of the first and of the last line, compared
 * without the spaces at their ends, and nothing is replaced unless both lines read as it says:
 * - at the numbers given, or
 * - at the one other place where both read so, the same distance apart: numbers from before an earlier change
 *   that moved the lines as a block. More than one such place, or a range that grew or shrank, is refused.
 * A refusal says which line differs and where the two texts are, and shows the lines as they are now.
 *
 * Comparison attempt 4 (2026-12-07): of 70 calls 25 were refused because "last" was left out, and in 13 of
 * those the model had put the whole old block in "first". A block of lines given whole is a stronger guard
 * than its two ends, so it is taken as one: when "last" is not given and the lines of "first" stand in the
 * file one after another (blank lines aside) from line `from`, or at one other place, those lines are
 * replaced. If they end before line `to`, "first" was only the start of the range, and the call is refused
 * as before. For one line (`to` equal to `from`) an empty "last" is the same as none.
 */
export function replaceLines(text: string, edit: LineEdit): LineEditResult {
  const lines = text.split("\n");
  const { from, to } = edit;
  if (to < from || to > lines.length) return { ok: false, why: `The file has ${lines.length} lines: "from" and "to" must be between 1 and ${lines.length}, and "from" not after "to".` };
  // One line of text each: the first line with text of "first", the last of "last", as a read shows a line
  // (a "  12| " in front of it is the read's line number, not the line's text).
  const oneLine = (s: string, end: boolean) => {
    const rows = s.split("\n").map((l) => l.trim()).filter(Boolean);
    return (end ? rows.at(-1) : rows[0]) ?? "";
  };
  const first = oneLine(edit.first, false);
  const given = edit.last !== undefined && (to > from || edit.last.trim() !== "");
  const last = given ? oneLine(edit.last!, true) : to === from ? first : undefined;
  const reads = (n: number, want: string) => {
    const line = lines[n - 1];
    if (line === undefined) return false;
    const has = shownLine(line).trim();
    return has === want || has === want.replace(/^\d+\|\s?/, "").trim();
  };
  const added = edit.text === "" ? [] : edit.text.replace(/\n$/, "").split("\n");
  const replace = (at: number, end: number, moved: boolean, block?: boolean): LineEditResult => {
    const old = lines.slice(at - 1, end);
    if (added.length === old.length && added.every((l, i) => l === old[i])) return { ok: false, why: `Your text is the same as lines ${at}-${end} are now, so there is nothing to change.` };
    const edited = [...lines.slice(0, at - 1), ...added, ...lines.slice(end)].join("\n");
    return { ok: true, edited, from: at, to: end, added: added.length, total: lines.length, moved, ...(block ? { block } : {}) };
  };
  if (to > from && !edit.last?.trim()) {
    // No "last" (or an empty one), and "first" holds several lines: the old block given whole.
    const rows = edit.first.split("\n").map((l) => l.trim()).filter(Boolean);
    if (rows.length >= 2) {
      /** The line where the block that starts at line `start` ends, when the file has the rows there one after another. */
      const blockEnd = (start: number): number | undefined => {
        let n = start;
        for (const [i, row] of rows.entries()) {
          if (i > 0) {
            n++;
            while (n <= lines.length && !lines[n - 1]!.trim()) n++;
          }
          if (!reads(n, row)) return undefined;
        }
        return n;
      };
      let at = from;
      let end = blockEnd(from);
      if (end === undefined) {
        const places = lines.map((_, i) => i + 1).filter((n) => blockEnd(n) !== undefined);
        if (places.length === 1) {
          at = places[0]!;
          end = blockEnd(at);
        }
      }
      // As long as the range of the call, or longer: the lines to replace are the ones it wrote out.
      if (end !== undefined && end - at >= to - from) return replace(at, end, at !== from, end - at !== to - from);
    }
  }
  // An empty "last" may still be right: the range can end at an empty line.
  if (last === undefined || (to > from && !last && lines[to - 1]!.trim() !== "")) {
    return { ok: false, why: `"last" is missing: give the text of line ${to}, the last line you replace, so that a line number from before an earlier change is caught.`, show: numberedAround(lines, from, to) };
  }
  if (!first && !last) {
    return { ok: false, why: `"first" and "last" are both empty, and an empty line cannot show that the line numbers are right. Start or end the range at a line with text, or add lines with insert_lines.` };
  }
  const span = to - from;
  const fits = (at: number) => at >= 1 && at + span <= lines.length && reads(at, first) && reads(at + span, last);
  let at = from;
  let moved = false;
  if (!fits(from)) {
    const places = lines.map((_, i) => i + 1).filter(fits);
    // An end of the range given on an empty line next to the line whose text was given (attempt 6: lines
    // 1010-1067 with the text of line 1066, where 1067 is the empty line after the function). Only empty lines
    // lie between the number and the text, so the two say the same lines: the ones with text are replaced.
    if (places.length !== 1) {
      const start = acrossBlank(lines, from, (n) => reads(n, first), 1);
      const end = acrossBlank(lines, to, (n) => reads(n, last), -1);
      if (start !== undefined && end !== undefined && start <= end && (start !== from || end !== to)) {
        const r = replace(start, end, false);
        return r.ok ? { ...r, blank: true } : r;
      }
    }
    if (places.length !== 1) {
      const where = (want: string) => {
        const found = lines.map((_, i) => i + 1).filter((n) => reads(n, want));
        return found.length === 0 ? "at no line" : `at line ${found.slice(0, 6).join(", ")}${found.length > 6 ? " and more" : ""}`;
      };
      const differs = [reads(from, first) ? "" : `line ${from} does not read as your "first"`, reads(to, last) ? "" : `line ${to} does not read as your "last"`].filter(Boolean).join(" and ");
      const found = `Your "first" is ${where(first)} of the file${to === from ? "" : `, your "last" ${where(last)}`}.`;
      return { ok: false, why: `${differs.charAt(0).toUpperCase()}${differs.slice(1)}. ${found}`, show: numberedAround(lines, from, to) };
    }
    at = places[0]!;
    moved = true;
  }
  return replace(at, at + span, moved);
}

/**
 * The line that `is` true of, reached from line `n` over empty lines only: line `n` itself, or the first line
 * with text in direction `dir`, or else in the other direction. Undefined when a line with other text is nearer.
 */
function acrossBlank(lines: string[], n: number, is: (n: number) => boolean, dir: 1 | -1): number | undefined {
  if (is(n)) return n;
  if (lines[n - 1] === undefined || lines[n - 1]!.trim()) return undefined;
  for (const d of [dir, -dir]) {
    let at = n + d;
    while (at >= 1 && at <= lines.length && !lines[at - 1]!.trim()) at += d;
    if (at >= 1 && at <= lines.length && is(at)) return at;
  }
  return undefined;
}

/**
 * What a sub-agent is told after a write. Small models repeat this back to the
 * user, so it must not say the file was written: it is only a draft.
 */
export function draftNote(filePath: string, what: string): string {
  return `Drafted ${filePath} (${what}). This is a draft, not in the project yet: the user reviews it and decides whether to accept it. Do not say the file was created or updated; say it is ready for review.`;
}

function occurrences(text: string, search: string): number {
  return search ? text.split(search).length - 1 : 0;
}

/**
 * Where a missed search nearly matches, and the first line that differs, so
 * the model copies the real text. Run 9: told only "not found", qwen kept
 * guessing at line breaks (and wrote that belief into its step notes) while
 * the real difference was a changed line.
 */
export function nearestMatch(text: string, search: string): string | undefined {
  const want = search.split("\n");
  const first = want.findIndex((l) => l.trim().length > 0);
  if (first < 0) return undefined;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trim() === want[first]!.trim());
  if (at < 0) return undefined;
  const start = at - first;
  const shown = lines.slice(Math.max(0, start), Math.max(0, start) + want.length);
  const differs = want.findIndex((l, i) => l !== (lines[start + i] ?? ""));
  const diff =
    differs >= 0
      ? ` Line ${differs + 1} of your search differs: you wrote ${JSON.stringify(want[differs]!.slice(0, 160))}, the file has ${lines[start + differs] === undefined ? "nothing (the file ends)" : JSON.stringify(lines[start + differs]!.slice(0, 160))}.`
      : "";
  return `${diff} The file has these lines there (line ${Math.max(0, start) + 1} on); copy them exactly:\n${shown.join("\n").slice(0, 2000)}`;
}

/**
 * The two texts of a replace_in_file call as the tool takes them, and how often the search is in the file. A
 * search that is in the file as written is taken as written. One that is not is read two ways, each only when
 * the file then has it exactly once (or at all, for "all"), and the model is told:
 * - Line breaks written out. Without structured output, qwen3:8b wrote "\\n" in its JSON, so the search had the
 *   two characters backslash and n where the file has line breaks, and never matched (e2e run 5: 30 minutes of
 *   retries).
 * - A regular expression's backslashes. Comparison attempt 6 (2026-12-08): 20 of the 28 searches that were not
 *   found were written as a regular expression of the text (`def _group_values\(self, value: list\[Item\]\)`),
 *   one of them twelve times in a row. The tool takes text, never a pattern; a search with wildcards in it
 *   cannot be read so, and is told (patternHint).
 * The approval's preview reads a call the same way, so that it shows what will be drafted.
 */
export function searchAsRead(text: string, search: string, replace: string, every: boolean): { search: string; replace: string; count: number; note: string } {
  const count = occurrences(text, search);
  if (count > 0) return { search, replace, count, note: "" };
  const fits = (found: number) => found === 1 || (every && found > 0);
  if (writtenOutBreaks(search)) {
    const unescaped = unescapeBreaks(search);
    const found = occurrences(text, unescaped);
    if (fits(found)) return { search: unescaped, replace: unescapeBreaks(replace), count: found, note: " Your search and replace text had \\n written out instead of line breaks; they were read as line breaks." };
  }
  if (patternEscapes(search)) {
    // With its line breaks written out as well, it is read without both.
    const bare = withoutPatternEscapes(search);
    const breaks = writtenOutBreaks(bare) && occurrences(text, bare) === 0;
    const plain = breaks ? unescapeBreaks(bare) : bare;
    const found = occurrences(text, plain);
    if (fits(found)) {
      return {
        search: plain,
        replace: breaks ? unescapeBreaks(withoutPatternEscapes(replace)) : withoutPatternEscapes(replace),
        count: found,
        note: " Your search text had a backslash before characters such as ( ) [ ] and . as a regular expression has, and the file has the text without them. replace_in_file takes the text itself, never a pattern, so both of your texts were read without those backslashes.",
      };
    }
  }
  return { search, replace, count, note: "" };
}

/** A backslash before a character that only a regular expression escapes. Never before a letter: \n and \t are not these. */
const PATTERN_ESCAPE = /\\([()[\]{}.*+?|^$])/;

/** True when a text has such escapes: a search written as a regular expression of the text it means. */
export function patternEscapes(text: string): boolean {
  return PATTERN_ESCAPE.test(text);
}

/** The text without the backslashes a regular expression would need: `list\[Item\]` is `list[Item]`. */
export function withoutPatternEscapes(text: string): string {
  return text.replace(new RegExp(PATTERN_ESCAPE.source, "g"), "$1");
}

/**
 * Said when a search that was not found reads as a pattern: wildcards, or the escapes of one. Only a few
 * unmistakable forms are looked for (`.*`, `.+`, `\s`, `\d`, `\w`, an escaped bracket or dot). The search was
 * not in the file as written, which is what makes them a pattern and not code.
 */
export function patternHint(search: string): string {
  const sign = search.match(/\.[*+]\??|\\[sdwSDW][*+]?/)?.[0] ?? search.match(PATTERN_ESCAPE)?.[0];
  if (!sign) return "";
  return ` Your search text is written as a pattern (it has ${sign}): replace_in_file takes the text itself, character for character as the file has it, never a pattern.${search.includes("\n") ? "" : " Where you cannot copy a line exactly, replace_lines takes line numbers and the text of the first and the last line."}`;
}

/** True when a text has line breaks written out as backslash-n and no real ones. */
export function writtenOutBreaks(text: string): boolean {
  return /\\n/.test(text) && !text.includes("\n");
}

/**
 * Text for a whole file or new lines with its line breaks written out (two or more "\\n" and no real line
 * break) is read as having line breaks, and the model is told: a file of one line that holds "\\n" twice is far
 * more often a JSON slip than intended. Anything else is left as it is.
 */
export function realBreaks(text: string): { text: string; note: string } {
  if (!writtenOutBreaks(text) || (text.match(/\\n/g) ?? []).length < 2) return { text, note: "" };
  const fixed = unescapeBreaks(text);
  return {
    text: fixed,
    note: ` Your text had \\n written out instead of line breaks (one line in all), so they were read as line breaks: ${fixed.split("\n").length} lines. Next time put real line breaks in it (one \\n in the JSON string, not two). If you meant the two characters \\n inside a string, read the file and fix it.`,
  };
}

/** Turns written-out \\n, \\r\\n and \\t into the characters they stand for. */
export function unescapeBreaks(text: string): string {
  return text.replace(/\\r\\n|\\n/g, "\n").replace(/\\t/g, "\t");
}
