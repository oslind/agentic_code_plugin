/**
 * What a request has changed so far, measured by the extension from the drafts and the run's own log, with no model:
 * for each drafted file how many lines changed and which functions and classes were added, removed or changed, how
 * each command ended the last time it ran with the last line it printed, and how each task ended.
 *
 * Comparison on tomlkit, 2026-12-07 (qwen3:8b at 8k), the rerun after the first two changes: three tasks reported
 * "Split parser.py into tokenizer and parser", "Refactored container.py to use @dataclass with type hints" and
 * "Replaced generic exceptions with granular ones". Their drafts were a new file whose only function had the body
 * `pass`, an import nobody used, the bare name `dataclass` on a line of its own, and one changed `raise`. Every
 * review accepted the report. The sub-agent that then wrote CHANGES.md had only those reports to write from, so the
 * file said the three refactorings were done and listed `src/parser.py`, `src/container.py` and `src/exceptions.py`
 * as modified (there is no `src/` there, and exceptions.py was never touched); its review, the verification and
 * the final reply repeated it. Nobody who wrote or judged a sentence about the work had the work itself in a form
 * short enough to compare with: the diff of a 1,300-line file does not fit, and a report is a model's word.
 *
 * So the change of every draft is described by rule, in one or two lines, and that description goes wherever the
 * work is written about or judged: to a sub-agent whose task is a document, to its review, to the verification and
 * to the final reply. And two things a document says are looked up instead of read: a file path it names that the
 * project does not have (pathsNotThere), and a number it gives that no file and no command of the request printed
 * (coordinator/sourced.ts, which now also knows the commands' output).
 */
import { CODE_FILE, Declaration, declarationsOf, NOT_PROJECT_CODE } from "../context/facts";
import { PendingChange, Run, RunEvent } from "../state/types";
import { addedLines } from "./sourced";

type Change = Pick<PendingChange, "path" | "original" | "proposed">;

export interface Hollow {
  path: string;
  name: string;
  /** "only `pass`", "an empty body"… */
  why: string;
  /** True when the function is new with the draft; false when the draft emptied one that had a body. */
  fresh: boolean;
}

export interface ChangeFact {
  path: string;
  /** The measured change in one line, without the path: the line counts, then `detail`. Blank lines are not counted. */
  text: string;
  /** For code, which functions and classes are new, gone or different, or that the change is outside all of them; "" for other files and for code that declares none. */
  detail: string;
  /** The changed lines themselves, when they are few: "+ line" and "- line". */
  lines: string[];
  hollow: Hollow[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The lines `after` has that `before` does not, and the other way round, each line counted as often as it occurs. */
function lineDelta(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const left = new Map<string, number>();
  for (const l of before) if (l.trim()) left.set(l, (left.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of after) {
    if (!l.trim()) continue;
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else added.push(l);
  }
  const removed: string[] = [];
  for (const [l, n] of left) for (let i = 0; i < n; i++) removed.push(l);
  return { added, removed };
}

/** A changed line counts as one removed and one added, as in a diff. */
const delta = (d: { added: string[]; removed: string[] }) => `${plural(d.added.length, "line")} added, ${d.removed.length} removed`;

interface Measured {
  decl: Declaration;
  /** Its lines without those of the functions and classes declared inside it. */
  own: string[];
}

function measured(text: string): { decls: Measured[]; outside: string[]; lines: string[] } {
  const lines = text.split("\n");
  const all = declarationsOf(text);
  // Which declaration owns each line: the innermost one that covers it (declarations come in file order, so a
  // later one that covers the line sits inside an earlier one).
  const owner = new Array<number>(lines.length).fill(-1);
  all.forEach((d, i) => {
    for (let n = d.line; n <= d.end && n <= lines.length; n++) owner[n - 1] = i;
  });
  const decls: Measured[] = all.map((decl) => ({ decl, own: [] }));
  const outside: string[] = [];
  lines.forEach((l, i) => {
    const text = l.trimEnd();
    if (!text) return;
    if (owner[i]! < 0) outside.push(text);
    else decls[owner[i]!]!.own.push(text);
  });
  return { decls, outside, lines };
}

const BRACES = /\.(c|m)?[jt]sx?$|\.go$|\.rs$|\.java$|\.kt$|\.cs$|\.php$|\.swift$|\.c$|\.cc$|\.cpp$|\.h$|\.hpp$/i;

/**
 * Why a function does nothing when called, or undefined when it has a body: a Python body that is only `pass`, `...`,
 * a docstring or comments, or an empty pair of braces. A function marked as a signature only (`@overload`,
 * `@abstractmethod`, a .pyi file) is meant to have no body and is left out.
 */
export function hollowBody(path: string, lines: string[], d: Pick<Declaration, "line" | "end" | "kind">): string | undefined {
  if (d.kind !== "function") return undefined;
  if (/\.py$/i.test(path)) {
    for (let n = d.line - 2; n >= 0 && /^\s*@/.test(lines[n] ?? ""); n--) if (/@(?:\w+\.)*(overload|abstractmethod|abstractproperty)\b/.test(lines[n]!)) return undefined;
    const body: string[] = [];
    let n = d.line - 1;
    // The signature ends at the first line that ends with ":"; "def f(): pass" has its body on the same line.
    const oneLine = /^\s*(?:async\s+)?def\s+\w+\s*\(.*\)\s*(?:->[^:]+)?:\s*(\S.*)$/.exec(lines[n] ?? "");
    if (oneLine && !oneLine[1]!.startsWith("#")) body.push(oneLine[1]!.trim());
    else {
      while (n < d.end && !/:\s*(#.*)?$/.test(lines[n] ?? "")) n++;
      if (n >= d.end) return undefined;
      for (let i = n + 1; i < d.end; i++) body.push((lines[i] ?? "").trim());
    }
    const code = body.filter((l) => l && !l.startsWith("#"));
    let doc = false;
    const quote = /^[rRuUbB]{0,2}("""|''')/.exec(code[0] ?? "")?.[1];
    if (quote) {
      doc = true;
      const first = code.shift()!;
      const rest = first.slice(first.indexOf(quote) + 3);
      if (!rest.includes(quote)) while (code.length && !code.shift()!.includes(quote));
    } else if (/^[rRuU]?(["']).*\1$/.test(code[0] ?? "")) {
      doc = true;
      code.shift();
    }
    if (code.some((l) => l !== "pass" && l !== "...")) return undefined;
    return code.length ? `only \`${code[0]}\`` : doc ? "only a docstring" : "only comments";
  }
  if (!BRACES.test(path)) return undefined;
  const text = lines.slice(d.line - 1, d.end).join("\n");
  const sig = text.indexOf(")");
  const open = text.indexOf("{", sig < 0 ? 0 : sig);
  const close = text.lastIndexOf("}");
  if (sig < 0 || open < 0 || close <= open) return undefined;
  // Only what stands between the parameter list and the body's brace may be a return type or an arrow.
  if (!/^\)\s*(?::[^{;=]*)?(?:=>)?\s*$/.test(text.slice(sig, open))) return undefined;
  const body = text.slice(open + 1, close).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  return body.trim() ? undefined : "an empty body";
}

const names = (xs: string[], most = 6) => `${xs.slice(0, most).join(", ")}${xs.length > most ? ` and ${xs.length - most} more` : ""}`;

/**
 * What one draft changes, measured: lines added and removed, and for code the functions and classes that are new,
 * gone, different (each with its own lines only, so a class is not "changed" by a change inside one method) or the
 * same lines under another name.
 */
export function changeFact(c: Change): ChangeFact {
  const code = CODE_FILE.test(c.path);
  const after = measured(c.proposed);
  const hollow: Hollow[] = [];
  const size = (m: Measured) => plural(m.decl.end - m.decl.line + 1, "line");
  const shown = (m: Measured, fresh: boolean) => {
    const why = hollowBody(c.path, after.lines, m.decl);
    if (why) hollow.push({ path: c.path, name: m.decl.name, why, fresh });
    return why;
  };
  if (c.original === null) {
    const total = c.proposed.split("\n").length - (c.proposed.endsWith("\n") ? 1 : 0);
    const counts = `new file, ${plural(total, "line")}.`;
    if (!code) return { path: c.path, text: counts, detail: "", lines: [], hollow };
    const declared = after.decls.map((m) => {
      const why = shown(m, true);
      return `\`${m.decl.name}\` (${size(m)}${why ? `; no body, ${why}` : ""})`;
    });
    // A script or a test with nothing declared in it has nothing more to say here.
    if (!declared.length) return { path: c.path, text: `new file, ${plural(total, "line")}, with no function or class in it.`, detail: "", lines: [], hollow };
    const detail = `It declares ${names(declared, 8)}.`;
    return { path: c.path, text: `${counts} ${detail}`, detail, lines: [], hollow };
  }
  const before = measured(c.original);
  const whole = lineDelta(before.lines.map((l) => l.trimEnd()), after.lines.map((l) => l.trimEnd()));
  const few = whole.added.length + whole.removed.length;
  const lines = few > 0 && few <= 6 ? [...whole.removed.map((l) => `- ${l.trim().slice(0, 140)}`), ...whole.added.map((l) => `+ ${l.trim().slice(0, 140)}`)] : [];
  if (!code) return { path: c.path, text: `${delta(whole)}.`, detail: "", lines: [], hollow };
  // The same name twice in a file (two classes with an `append`) is matched in order.
  const was = new Map<string, Measured[]>();
  for (const m of before.decls) was.set(m.decl.name, [...(was.get(m.decl.name) ?? []), m]);
  const added: Measured[] = [];
  const changed: string[] = [];
  for (const m of after.decls) {
    const old = was.get(m.decl.name)?.shift();
    if (!old) {
      added.push(m);
      continue;
    }
    const d = lineDelta(old.own, m.own);
    if (!d.added.length && !d.removed.length) continue;
    const why = hollowBody(c.path, before.lines, old.decl) ? undefined : shown(m, false);
    changed.push(`\`${m.decl.name}\` (${delta(d)}${why ? `; it now has no body, ${why}` : ""})`);
  }
  // A function whose lines are all still there under another name was moved, not written: a class that is renamed
  // or split takes its methods with it (the first comparison run's draft put 45 methods of one class under another).
  const same = (m: Measured) => m.own.map((l) => l.trim()).join("\n");
  const left = new Map<string, Measured[]>();
  for (const m of [...was.values()].flat()) if (m.decl.kind === "function") left.set(same(m), [...(left.get(same(m)) ?? []), m]);
  const moved: string[] = [];
  const movedFrom = new Set<Measured>();
  const fresh: string[] = [];
  for (const m of added) {
    const from = m.decl.kind === "function" ? left.get(same(m))?.shift() : undefined;
    if (from) {
      movedFrom.add(from);
      moved.push(`\`${from.decl.name}\` (now \`${m.decl.name}\`)`);
      continue;
    }
    const why = shown(m, true);
    fresh.push(`\`${m.decl.name}\` (${size(m)}${why ? `; no body, ${why}` : ""})`);
  }
  const gone = [...was.values()].flat().filter((m) => !movedFrom.has(m)).map((m) => `\`${m.decl.name}\``);
  const out = lineDelta(before.outside, after.outside);
  const touched = fresh.length + changed.length + gone.length + moved.length > 0;
  const detail = [
    fresh.length ? `New: ${names(fresh)}.` : "",
    changed.length ? `Changed: ${names(changed)}.` : "",
    gone.length ? `Removed: ${names(gone)}.` : "",
    moved.length ? `Under another name with the same lines: ${names(moved, 3)}.` : "",
    // Said only of a file that has functions or classes: where the change is, never that it is nothing.
    !touched && (before.decls.length || after.decls.length) && few ? "Its changed lines are all outside any function or class." : "",
    touched && (out.added.length || out.removed.length) ? `Outside any function or class: ${delta(out)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return { path: c.path, text: `${delta(whole)}.${detail ? ` ${detail}` : ""}`, detail, lines, hollow };
}

/**
 * For the review of the drafts that hold them: functions a draft adds (or empties) that do nothing when called. A
 * hint and not a verdict, since a hook or a base class may be meant to be empty; the reader decides against the task.
 */
export function hollowHints(changes: Change[]): string[] {
  return changes
    .flatMap((c) => changeFact(c).hollow)
    .slice(0, 6)
    .map((h) => `\`${h.name}\` in ${h.path} ${h.fresh ? "is new and has" : "now has"} no body (${h.why}): calling it does nothing. If the task asked for what it is named after, that is not done, whatever the report says.`);
}

/**
 * The newest draft of each file that is not rejected or put back, against the file before the request's first change
 * of it (as verification sees a run: chat/verifier.ts wholeRun).
 */
export function keptDrafts(changes: PendingChange[]): PendingChange[] {
  const first = new Map<string, string | null>();
  const newest = new Map<string, PendingChange>();
  for (const c of changes) {
    if (!first.has(c.path)) first.set(c.path, c.original);
    if (c.status === "pending" || c.status === "accepted") newest.set(c.path, c);
  }
  return [...newest].map(([path, c]) => ({ ...c, original: first.get(path) ?? null }));
}

export interface CommandFact {
  line: string;
  /** The configured check it is, if it is one. */
  check?: string;
  how: string;
  /** The last line it printed. Printed by the project's own programs: data. */
  last: string;
}

export interface RunFacts {
  files: (ChangeFact & { state: string })[];
  /** Files whose drafts were taken back because their task failed. */
  setAside: string[];
  /** Files whose drafts were taken back where the run ended, because the project's tests failed with them (verifier.ts, takeBackWhatBrokeTheTests); left out when there are none. */
  testsFailed?: string[];
  commands: CommandFact[];
  /** How many command lines are left out because only a failed task ran them, with drafts that were taken back; left out when none. */
  staleCommands?: number;
  tasks: { title: string; how: string }[];
}

const lastLine = (output: string) => output.split("\n").map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 200) ?? "";

/** The output of every command the request ran, for looking a number or a quoted line up in. */
export function commandOutputs(events: Pick<RunEvent, "type" | "data">[]): string[] {
  return events.flatMap((e) => (e.type === "command" && typeof e.data?.output === "string" && e.data.output.trim() ? [e.data.output] : []));
}

/**
 * The facts of a run: its kept drafts measured, the commands as each last ran, and how each task ended. `except` is
 * the task the facts are for, whose own drafts and state are not news to it.
 */
export function measureRun(run: Pick<Run, "tasks" | "changes">, events: Pick<RunEvent, "type" | "taskId" | "message" | "data">[], except?: string): RunFacts {
  const changes = run.changes ?? [];
  const all = keptDrafts(changes);
  const files = all.filter((c) => c.taskId !== except).map((c) => ({ ...changeFact(c), state: c.status === "accepted" ? "accepted and written" : "waiting for review" }));
  const live = new Set(all.map((c) => c.path));
  const aside = (why: NonNullable<PendingChange["setAside"]>) => [...new Set(changes.filter((c) => c.setAside === why && !live.has(c.path)).map((c) => c.path))];
  const setAside = aside("task_failed");
  const testsFailed = aside("tests_failed").filter((p) => !setAside.includes(p));
  // A command a failed task ran with drafts that were then taken back says nothing about the project as it is.
  // Comparison attempt 6: the writer of CHANGES.md was given "11 errors" as how the tests last ran. That was a
  // failed task's own run, on a draft that was set aside; the project's tests passed. Such a run is left out,
  // and an earlier run of the same line by another task stands.
  // Attempt 8: the same of tasks that failed before any draft of theirs was put up for review (four gave the task
  // up, one with 218 tests failing on its own copy). What such a task had written when it failed is kept on it
  // (`unfinished`), and that it had written is what makes its own runs say nothing about the project.
  const tookBack = new Set(changes.filter((c) => c.setAside === "task_failed").map((c) => c.taskId));
  const stale = new Set(run.tasks.filter((t) => t.status === "failed" && (tookBack.has(t.id) || !!t.unfinished?.length)).map((t) => t.id));
  const left = new Set<string>();
  // The last run of each command line is what counts, in the order they last ran.
  const last = new Map<string, CommandFact>();
  const review = new Map<string, string>();
  for (const e of events) {
    if (e.type === "coordinator_review" && e.taskId) {
      if (e.message === "accept") review.set(e.taskId, "its review accepted it");
      else if (e.message === "not_accepted") review.set(e.taskId, "its review did NOT accept it");
      else if (e.message === "unavailable") review.set(e.taskId, "it was not reviewed");
      continue;
    }
    if (e.type !== "command") continue;
    const d = e.data ?? {};
    const line = String(d.command ?? e.message ?? "").replace(/\s+/g, " ").trim();
    if (!line) continue;
    if (e.taskId && stale.has(e.taskId)) {
      left.add(line);
      continue;
    }
    last.delete(line);
    last.set(line, {
      line: line.slice(0, 160),
      ...(typeof d.check === "string" ? { check: d.check } : {}),
      how: d.timedOut ? "timed out" : d.passed ? "exit code 0" : typeof d.code === "number" ? `failed, exit code ${d.code}` : "failed",
      last: lastLine(typeof d.output === "string" ? d.output : ""),
    });
  }
  const tasks = run.tasks
    .filter((t) => t.id !== except && (t.status === "done" || t.status === "failed" || t.status === "cancelled"))
    .map((t) => ({
      title: t.title.replace(/\s+/g, " ").slice(0, 100),
      how: t.status === "failed" ? `failed${t.error ? `: ${t.error.replace(/\s+/g, " ").slice(0, 120)}` : ""}. Its work was not done` : `${t.status.replace("_", " ")}${review.has(t.id) ? `, ${review.get(t.id)}` : ""}`,
    }));
  const staleCommands = [...left].filter((line) => !last.has(line)).length;
  return { files, setAside, ...(testsFailed.length ? { testsFailed } : {}), commands: [...last.values()], ...(staleCommands ? { staleCommands } : {}), tasks };
}

/** True when the facts hold something to write about or to check a document against. */
export function hasFacts(f: RunFacts): boolean {
  return f.files.length > 0 || f.setAside.length > 0 || !!f.testsFailed?.length || f.tasks.some((t) => t.how.startsWith("failed"));
}

/**
 * True when all the request has changed so far is documents and nothing failed: the code is as it was before the
 * request. A document written now is still about the project as it is. Comparison on tomlkit, attempt 6: the
 * report was planned as four tasks on ANALYSIS.md, one per section. The first section's draft counted as "what
 * the request has changed", so the writers of the other three were given a block of measured facts about
 * ANALYSIS.md itself in place of the survey: one got no function, one point and no file of it.
 */
export function onlyDocumentsSoFar(f: RunFacts): boolean {
  return f.files.every((x) => writesDocumentsOnly([x.path])) && f.setAside.length === 0 && !f.testsFailed?.length && !f.tasks.some((t) => t.how.startsWith("failed"));
}

/**
 * The facts as text, at most `maxChars` long: the changed lines themselves are left out first, then the tasks that
 * simply ended well and the older commands, then every command.
 */
export function runFactsText(f: RunFacts, maxChars = 2400): string {
  const build = (detail: boolean, commands: number, allTasks: boolean) => {
    const out: string[] = [];
    if (f.files.length) {
      out.push(`Files this request has changed so far (${f.files.length}):`);
      for (const c of f.files) {
        out.push(`- ${c.path} (${c.state}): ${c.text}`);
        if (detail) for (const l of c.lines) out.push(`    ${l}`);
      }
      out.push("No other file of the project was changed.");
    } else out.push("This request has changed no file so far.");
    if (f.setAside.length) out.push(`Drafts taken back because their task failed (not in the project; that work was not done): ${f.setAside.slice(0, 8).join(", ")}`);
    if (f.testsFailed?.length) out.push(`Drafts taken back because the project's tests failed with them (not in the project; that work was not done): ${f.testsFailed.slice(0, 8).join(", ")}`);
    // How the tasks ended comes before the commands: when room runs out, the end is what is lost.
    const tasks = allTasks ? f.tasks : f.tasks.filter((t) => t.how.startsWith("failed") || t.how.includes("NOT") || t.how.includes("not reviewed"));
    if (tasks.length) {
      out.push(allTasks ? "Tasks that have ended:" : "Tasks that did not end well:");
      for (const t of tasks) out.push(`- "${t.title}": ${t.how}.`);
    }
    const cmds = commands > 0 ? f.commands.slice(-commands) : [];
    if (cmds.length) {
      out.push(`Commands, as each last ran in this request${cmds.length < f.commands.length ? ` (the last ${cmds.length} of ${f.commands.length})` : ""}:`);
      for (const c of cmds) out.push(`- \`${c.line}\`${c.check ? ` (the "${c.check}" check)` : ""}: ${c.how}.${c.last ? ` Its last line: ${c.last}` : ""}`);
    }
    // Said even when no room is left for the commands: without it, "no command" would read as "none was run".
    if (f.staleCommands) {
      out.push(
        `${f.staleCommands === 1 ? "One command was" : `${f.staleCommands} commands were`} run only by a task that failed, with drafts that were taken back: ${f.staleCommands === 1 ? "its result is" : "their results are"} not given, because ${f.staleCommands === 1 ? "it says" : "they say"} nothing about the project as it is now.${f.commands.length ? "" : " No command of this request has run on the project as it is now: a result is known only from a command run now."}`,
      );
    }
    return out.join("\n");
  };
  for (const [detail, commands, allTasks] of [[true, 8, true], [false, 8, true], [false, 4, false], [false, 1, false], [false, 0, false]] as const) {
    const text = build(detail, commands, allTasks);
    if (text.length <= maxChars) return text;
  }
  const text = build(false, 0, false);
  return `${text.slice(0, Math.max(0, maxChars - 40))}\n[… cut: no room for the rest]`;
}

/** Whether a task's files are documents only: text to read, not code, configuration or tests. */
export function writesDocumentsOnly(fileScope: string[]): boolean {
  return fileScope.length > 0 && fileScope.every((p) => /\.(md|markdown|rst|txt|adoc)$/i.test(p) || /(^|\/)[A-Z][A-Z_-]+$/.test(p));
}

/**
 * Whether the planner said a task only reads ("changes": false) while giving it files that are not documents only:
 * the files are where it starts reading, and it runs read-only (Task.readOnly). A document planned as read-only is
 * not: run 4 planned "Write docs/usage.md" so, and the file was its writer's to write.
 */
export function readOnlyAsPlanned(t: { fileScope?: string[]; changes?: boolean }): boolean {
  const files = t.fileScope ?? [];
  return t.changes === false && files.length > 0 && !writesDocumentsOnly(files);
}

/** Shown where the user's message is longer than the room a document's writer has for it. */
export const MESSAGE_CUT = "\n[… the rest of the message is not shown: no room in the context window]";

/**
 * What a sub-agent that writes a document is told the document is for: the user's own message, word for word.
 * Comparison on tomlkit, attempt 5: the user's message said what each of the report's four sections holds ("its
 * public API in brief", "how they depend on each other", and for each opportunity where it is, the problem, the
 * proposed change, the expected benefit and the risk). The planner's task for it was one sentence, and a sub-agent
 * sees its task and nothing of the message. With the survey and 3,600 tokens of room for its reply, the writer
 * wrote 235 words: three opportunities of one line each, no risk, no public API. A researcher has been given the
 * user's message since run 55 (researchPurpose, chat/coordinatorChat.ts); a task on code is not, because its
 * files do not keep it to its own part of the request the way one document's path does. Empty when there are no
 * words of the user's to give, or when the task already holds them. At most `maxChars` of the message.
 */
export function documentPurpose(task: string, asked: string | undefined, maxChars = 3000): string {
  const words = asked?.trim();
  if (!words) return "";
  const flat = (t: string) => t.replace(/\s+/g, " ").trim();
  if (flat(task).includes(flat(words).slice(0, 600))) return "";
  const room = Math.max(400, maxChars);
  const given = words.length > room ? `${words.slice(0, room - MESSAGE_CUT.length).trimEnd()}${MESSAGE_CUT}` : words;
  return [
    "What your document is for. The user's own message, word for word:",
    given,
    "",
    "Your task above says which part of this message is yours: the files of your task, and nothing else. Where the message says what such a file must hold (its sections, what each item in it gives, how it ends), that is what the user asked for: what you write holds all of it, as the message says it. Your task's text is the planner's shorter note of the same thing; where the two differ on what the file holds, the user's message is right. Everything else in the message is other sub-agents' work, not yours to do: you write the document.",
  ].join("\n");
}

/** A relative file path as it stands in prose: at least one folder and a file name with an extension. */
const PATH = /(?<![\w./~@:-])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/-])/g;

/** The file paths a text names with a folder in front ("tests/test_api.py"), in order, each once. An address is not one, and neither is a path that leads out of the project. */
export function pathsNamed(text: string): string[] {
  const out: string[] = [];
  for (const m of text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ").matchAll(PATH)) {
    const path = m[1]!.replace(/^\.\//, "");
    if (!path.startsWith("../") && !out.includes(path)) out.push(path);
  }
  return out;
}

export interface PathNotThere {
  /** The document that names it. */
  in: string;
  path: string;
  /** Files of the project with the same file name, which the document may have meant. */
  there: string[];
}

/**
 * File paths a drafted document names that the project does not have, although it has a file of that name
 * elsewhere: `src/parser.py` where the file is `tomlkit/parser.py`. A lookup, like a quoted source line that is not
 * in the file named: only lines the draft adds, only paths with a folder, and only when a file of the same name
 * exists (a path of some other system, a URL or an output folder is nobody's claim about this project).
 */
export function pathsNotThere(changes: Change[], projectFiles: Iterable<string>): PathNotThere[] {
  const all = new Set<string>(projectFiles);
  for (const c of changes) all.add(c.path);
  const byName = new Map<string, string[]>();
  for (const p of all) {
    const name = p.slice(p.lastIndexOf("/") + 1);
    byName.set(name, [...(byName.get(name) ?? []), p]);
  }
  const out: PathNotThere[] = [];
  for (const c of changes) {
    if (!writesDocumentsOnly([c.path])) continue;
    const seen = new Set<string>();
    for (const line of addedLines(c.original, c.proposed)) {
      // An address is not a file of the project.
      for (const m of line.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ").matchAll(PATH)) {
        const path = m[1]!.replace(/^\.\//, "");
        if (seen.has(path) || path.startsWith("../") || all.has(path) || NOT_PROJECT_CODE.test(path)) continue;
        seen.add(path);
        // The document may name a file from inside its own folder.
        const dir = c.path.includes("/") ? c.path.slice(0, c.path.lastIndexOf("/") + 1) : "";
        if (dir && all.has(`${dir}${path}`)) continue;
        // Or leave out the folders above: "tomlkit/parser.py" for "src/tomlkit/parser.py" is the same file.
        if ([...all].some((p) => p.endsWith(`/${path}`))) continue;
        const there = byName.get(path.slice(path.lastIndexOf("/") + 1)) ?? [];
        if (there.length) out.push({ in: c.path, path, there: there.slice(0, 3) });
      }
    }
  }
  return out.slice(0, 8);
}

/**
 * One line per document, for whoever reviews it. A fact to look at and not a verdict: a report that proposes to move
 * a file names a path the project does not have yet, and only a reader can tell that from a wrong path.
 */
export function pathHints(found: PathNotThere[]): string[] {
  const by = new Map<string, PathNotThere[]>();
  for (const f of found) by.set(f.in, [...(by.get(f.in) ?? []), f]);
  return [...by].map(([doc, fs]) => `${doc} names ${fs.length === 1 ? "a file that is" : "files that are"} not in the project: ${fs.map((f) => `${f.path} (the project has ${f.there.join(", ")})`).join("; ")}. Where the document means a file of the project or says it was changed, the path is wrong: it must be written as it is in the project.`);
}
