import { digest, digestChars, namesNotInFiles } from "../chat/survey";
import { GAVE_UP_LEAD } from "./brief";
import { DOCUMENT_HEAD_SHARE, estimateTokens, HEAD_SHARE, tokenRate } from "../context/budget";
import { userRulesOf } from "../context/userRules";
import { SkillCatalog } from "../skills/catalog";
import { promises as fs } from "fs";
import { importProblems, isTestPath, moduleStyleOf, moduleStyleProblems, projectTestText } from "../changes/moduleStyle";
import { OverlayFiles, pendingBase } from "../changes/overlay";
import { removeScratchFolder, ScratchCopy } from "../changes/scratch";
import { CommandSink } from "../checks/commandTerminal";
import { safeFileName, untrustedSection } from "../context/untrusted";
import { addedAsAsked, AddedFailures, draftsForReview, reportedWithoutDraft, reportedWithoutDraftHint, ReviewSkip, ReviewVerdict } from "./review";
import { acceptanceNote, ACCEPTANCE_TIMEOUT_MS, checkOutput, checksForTask, passes, unmetNote, uselessAfter } from "./acceptance";
import { CheckConfig, CheckResult, runAllChecks } from "../checks/runner";
import { asksToFixFailures, failedBefore, missingNames, pinsOldValue, splitFailures, withAssertNotes } from "../checks/failures";
import { escapeRegExp } from "../context/outline";
import { detectChecks } from "../checks/detect";
import { ProviderError } from "../providers/openaiCompatible";
import { ModelProvider } from "../providers/types";
import { needsWhatFailed, NotAdded, readyTasks, TaskStore } from "../state/taskStore";
import { PendingChange, Run, Task } from "../state/types";
import { partNote, roomLines, scopeTexts, sizeNote, Target, targetRoom, targetsOf, tooLarge } from "./targets";
import { tryMove } from "../changes/extract";
import { MIN_PREPARE_WINDOW } from "../worker/prepare";
import { ToolCall } from "../tools/protocol";
import { WorkspaceSandbox } from "../tools/sandbox";
import { normalizeWorkspacePath } from "../tools/paths";
import { documentPurpose, hasFacts, measureRun, onlyDocumentsSoFar, pathHints, pathsNotThere, runFactsText, writesDocumentsOnly, writesProseOnly } from "./runFacts";
import { commandEventData, ContextNote, CoordinatorReply, GaveUpError, InboxMessage, OutOfStepsError, Worker } from "../worker/worker";
import { DraftsNow, draftsOf } from "../changes/draftsNow";


/** True when a text names a file: its path, or its base name as a word (test.js, src/convert.js). */
export function mentionsFile(text: string, file: string): boolean {
  if (/[*?[\]{}]/.test(file)) return false;
  const base = file.split("/").pop()!;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = (x: string) => new RegExp(`(^|[^\\w.-])${esc(x)}(?![\\w-])`).test(text);
  return (file.includes("/") && word(file)) || new RegExp(`(^|[^\\w./-])${esc(base)}(?![\\w-])`).test(text);
}

/** Told to a sub-agent that continues from its checkpoint. */
export const RESUME_NOTE =
  "VS Code was restarted (or the run was stopped) while you were working, and you now continue where you left off. Everything above is your own earlier work on this task. Your drafts are kept. Files on disk may have changed in the meantime, so read a file again before you change it. Then continue with your task.";

/**
 * When a task's drafts are shown: before a question it asks ("asking"), with its work finished (left out), or with
 * its work finished for drafts the user was already shown before a question ("shown").
 */
export type ChangesWhen = "asking" | "shown";

export interface OrchestratorOptions {
  store: TaskStore;
  runId: string;
  provider: ModelProvider;
  /** The project folder open in VS Code. Nothing outside it is read or written. */
  workspaceRoot: string;
  checks: CheckConfig[];
  maxParallel?: number;
  maxTurns?: number;
  maxFixRounds?: number;
  /** Attempts per task before a transient failure (such as the model server being down) needs the user. */
  maxAttempts?: number;
  retryDelayMs?: number;
  /**
   * Times a task that failed for another reason (checks kept failing, out of
   * steps, a tool error) is started again on its own, told why the last
   * attempt failed and what it wrote. 0 (the default) leaves every failure
   * to the user. Each retry's model calls count like any other.
   */
  autoRetries?: number;
  /** Folders linked, not copied, into the scratch copy where checks run, such as node_modules. */
  linkDirs?: string[];
  /** Sub-agents summarize their older steps near the context limit (agentic.delegation.compactSubAgents). */
  compactSteps?: boolean;
  signal?: AbortSignal;
  /** The extension's terminal for this project, where every command is shown as it runs. */
  terminal?: CommandSink;
  /** Called when a task has finished with file changes. They are pending: nothing is written until accepted. */
  /**
   * Shows the user a task's new drafts and applies the auto-approve switches. `when` is "asking" for drafts shown
   * before a question of the sub-agent: its work is not finished, checked or reviewed then, so nothing may be
   * written for it (third audit of 0.7.0, Gemini, F-03). The same drafts come again at the end, as "shown".
   */
  onChanges?: (task: Task, changes: PendingChange[], when?: ChangesWhen) => Promise<void>;
  /** The user's go-ahead for a call the policy flagged, such as a new check command. */
  approveTool: (task: Task, reason: string, call: ToolCall, preview?: string, drafts?: DraftsNow) => Promise<boolean>;
  /**
   * Asked before every check command runs, including verification. Without it, approved checks run freely.
   * `drafts` are the drafted files in the copy the command runs in (second audit of 0.7.0, F2).
   */
  approveCommand?: (task: Task, check: CheckConfig, drafts?: DraftsNow) => Promise<boolean>;
  /** Lets a sub-agent ask the user a question. Without it, sub-agents decide on their own. */
  askUser?: (task: Task, question: string) => Promise<string>;
  /** Messages the user or the coordinator sent directly to a sub-agent. Each call drains them. */
  inbox?: (taskId: string) => InboxMessage[];
  /** Lets a sub-agent ask the coordinator a question. Without it, sub-agents are told the coordinator cannot be reached. */
  askCoordinator?: (task: Task, question: string, signal: AbortSignal) => Promise<CoordinatorReply>;
  /** The coordinator reviews a sub-agent's report and drafts when it finishes, and may send it back. */
  /** `changes`: the task's drafts under review (not yet recorded in the run), for checks by rule on their text. */
  reviewResult?: (
    task: Task,
    summary: string,
    drafts: string,
    signal: AbortSignal,
    skip?: ReviewSkip,
    changes?: Pick<PendingChange, "path" | "original" | "proposed">[],
    /** What its own commands report with its drafts and not without them, counted from two runs of each. */
    added?: AddedFailures[],
  ) => Promise<ReviewVerdict>;
  onChange?: () => void;
  /** The model a task's sub-agent uses. By default `provider`; the chat wraps it to show each call live. */
  wrapProvider?: (task: Task, provider: ModelProvider) => ModelProvider;
  /** Skills the sub-agents may use: each task's own skills, and load_skill for the rest. */
  skills?: SkillCatalog;
}

/** Most commands of one sub-agent that are run again without its drafts, and most added failure lines it is shown. */
const MAX_COMPARED_COMMANDS = 3;
const MAX_ADDED_SHOWN = 6;
/** Most parts of a function one task is told about before its first step, each in a note of its own. */
const MAX_PART_NOTES = 3;

export interface RunOutcome {
  done: string[];
  failed: string[];
  /** Pending tasks that could not start because a dependency failed. */
  blocked: string[];
}

/**
 * For a task on a document that other tasks of the run have written into already: how many lines are there, that
 * they stay as they are, and how to add to them. Comparison on tomlkit, attempt 6: the report was four tasks on
 * ANALYSIS.md, one per section. Each sent the whole file again with write_file. The second wrote the first one's
 * section in its own words, without the public API the user had asked for, and the fourth turned "extensibility"
 * into "ext,ensibility". Said as a fact with a way to work; no tool refuses anything because of it.
 */
export function writtenByOthers(task: Pick<Task, "id">, texts: ReadonlyMap<string, string>, changes: PendingChange[] | undefined): ContextNote | undefined {
  const tasksOf = (c: PendingChange | undefined): string[] => (c ? [c.taskId, ...(c.combinedWith ?? []), ...tasksOf(c.under)] : []);
  const files = [...texts].filter(([path, text]) => text.trim() && (changes ?? []).some((c) => c.path === path && (c.status === "pending" || c.status === "accepted") && tasksOf(c).some((id) => id !== task.id)));
  if (!files.length) return undefined;
  const said = files.map(([path, text]) => {
    // Counted as read_file counts, so the number is the one the sub-agent sees.
    const lines = text.split("\n").length;
    return `${safeFileName(path)} already has ${lines} line${lines === 1 ? "" : "s"} that other tasks of this request wrote (insert_lines with "line": ${lines + 1} puts new lines after the last one)`;
  });
  return {
    name: "what other tasks wrote in its document",
    priority: 92,
    text: `${said.join("; ")}. Your task adds its own part: it does not write those lines again. Leave them as they are, word for word, and add your part with insert_lines. Change a line that is already there only where your task asks for that, with replace_lines. Do not send the whole file again with write_file: what you copy differently or leave out is lost from the other tasks' work.`,
  };
}

export class OrchestratorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrchestratorError";
  }
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

type Optional = "signal" | "onChange" | "askUser" | "inbox" | "approveCommand" | "onChanges" | "askCoordinator" | "reviewResult" | "terminal" | "wrapProvider" | "skills";

/**
 * Runs a planned run to completion, without git. Each sub-agent works on the
 * project as it is on disk plus the changes earlier tasks proposed; its own
 * writes stay in memory and become pending changes for the user to review.
 * Tasks that run at the same time have separate files (the plan makes tasks
 * that share files wait for each other), so their changes never collide.
 */
export class Orchestrator {
  private readonly o: Required<Omit<OrchestratorOptions, Optional>> & Pick<OrchestratorOptions, Optional>;
  private readonly taskControllers = new Map<string, AbortController>();
  /** Tasks the coordinator stopped (stopStuckTask), with why. */
  private readonly coordinatorStops = new Map<string, string>();
  private root = "";

  private testCommandFound?: Promise<string | undefined>;

  /** The project's own test command (package.json, pytest, cargo...), found once per run, read from disk only. */
  private testCommand(): Promise<string | undefined> {
    this.testCommandFound ??= (async () => {
      const sandbox = await WorkspaceSandbox.create(this.root);
      const files = await sandbox.listFiles("**", 2000);
      const found = await detectChecks(files, (p) => sandbox.readFile(p).catch(() => undefined));
      return found.find((c) => c.name === "test")?.command;
    })().catch(() => undefined);
    return this.testCommandFound;
  }

  constructor(options: OrchestratorOptions) {
    this.o = { maxParallel: 2, maxTurns: 40, maxFixRounds: 2, maxAttempts: 3, retryDelayMs: 2000, autoRetries: 0, compactSteps: false, linkDirs: [], ...options };
  }

  private log(type: string, message: string, taskId?: string, data?: Record<string, unknown>): Promise<void> {
    return this.o.store.log({ runId: this.o.runId, taskId, type, message, data });
  }

  private async setStatus(task: Task, status: Task["status"], error?: string): Promise<void> {
    await this.o.store.setStatus(this.o.runId, task.id, status, error);
    this.o.onChange?.();
  }

  /** Stops one task for the user. What it wrote so far is kept for their review and for a retry. */
  cancelTask(taskId: string): boolean {
    const controller = this.taskControllers.get(taskId);
    controller?.abort();
    return controller !== undefined;
  }

  /**
   * Stops one sub-agent because the coordinator found it going nowhere. The run goes on, so this is not the
   * user's Stop: the task ends as failed, its drafts are set aside, and the tasks planned after it start by the
   * same rule as after any failed task. `why` is the extension's own wording, never a model's.
   *
   * Comparison run of 2026-12-07, attempt 4: the coordinator stopped a sub-agent that went in circles on
   * parser.py. Its two changed lines were kept like a user's Stop keeps them, so every later task and the
   * verification ran their tests on a draft no check or review had seen (33 failures), and the three tasks
   * that waited behind it (two test runs and the write-up of the changes) never started.
   */
  stopStuckTask(taskId: string, why: string): boolean {
    const controller = this.taskControllers.get(taskId);
    if (!controller) return false;
    this.coordinatorStops.set(taskId, why);
    controller.abort();
    return true;
  }

  async run(): Promise<RunOutcome> {
    this.root = await fs.realpath(this.o.workspaceRoot);
    // Tasks that were mid-flight when VS Code stopped have no live worker; start them again.
    await this.o.store.recoverInterrupted(this.o.runId);
    // Marks the run as running here, so a restart can tell it was cut off and another window leaves it alone.
    await this.o.store.setActive(this.o.runId, process.pid);
    try {
      return await this.runAll();
    } finally {
      await this.o.store.setActive(this.o.runId, undefined).catch(() => undefined);
    }
  }

  private async runAll(): Promise<RunOutcome> {
    const active = new Map<string, Promise<void>>();

    for (;;) {
      if (this.o.signal?.aborted) break;
      const run = await this.o.store.load(this.o.runId);
      // A task that failed for good holds back the tasks planned after it only where they need what it was to add
      // (needsWhatFailed): a file that is still not there, or a name they give. A document (a results file, a report)
      // needs nothing a failed task was to add: it says what was done and what was not (writesProseOnly). Comparison on tomlkit,
      // attempt 26: CHANGES.md waited for three test tasks that failed, one on a test file that was to be new, so it
      // never started, and the run had no CHANGES.md although the request asked for one, failures included.
      const notAdded = await this.notAddedByFailed(run);
      const ready = readyTasks(run, (failed, waiting) => writesProseOnly(waiting.fileScope) || !needsWhatFailed(waiting, notAdded.get(failed.id)));
      // With nothing running and nothing else able to start, a document that waits for tasks that will never start
      // (held back by a failure) starts too: what it waits for has ended as far as this run goes.
      for (const task of ready.length || active.size ? ready : documentsLeftWaiting(run)) {
        if (active.size >= this.o.maxParallel) break;
        if (active.has(task.id)) continue;
        active.set(task.id, this.runTask(task).finally(() => active.delete(task.id)));
      }
      if (active.size === 0) break;
      await Promise.race(active.values());
    }
    await Promise.allSettled(active.values());

    const final = await this.o.store.load(this.o.runId);
    if (this.o.signal?.aborted) {
      for (const t of final.tasks.filter((x) => x.status === "pending")) {
        await this.setStatus(t, "cancelled", "Run cancelled");
      }
    }
    await removeScratchFolder(this.root, shortId(this.o.runId)).catch(() => undefined);
    const after = await this.o.store.load(this.o.runId);
    return {
      done: after.tasks.filter((t) => t.status === "done").map((t) => t.id),
      failed: after.tasks.filter((t) => t.status === "failed" || t.status === "cancelled").map((t) => t.id),
      blocked: after.tasks.filter((t) => t.status === "pending").map((t) => t.id),
    };
  }

  /** The code names each failed task's text gives that its files do not have, found once per task. */
  private namesNotAdded = new Map<string, string[]>();

  /**
   * For each task that failed for good, what it was to add and did not: the files of its scope that are not in the
   * project and that no kept draft holds (patterns left out), and the code names its title and instructions give
   * that none of its files has, as they are now.
   */
  private async notAddedByFailed(run: Run): Promise<Map<string, NotAdded>> {
    const out = new Map<string, NotAdded>();
    const failed = run.tasks.filter((t) => t.status === "failed");
    if (!failed.length) return out;
    const drafted = new Set((run.changes ?? []).filter((c) => c.status === "pending" || c.status === "accepted").map((c) => c.path));
    // Looked up inside the workspace only (resolveExisting refuses a path that leaves it).
    const sandbox = await WorkspaceSandbox.create(this.root);
    for (const t of failed) {
      const files: string[] = [];
      for (const raw of t.fileScope) {
        const file = /[*?[\]{}]/.test(raw) ? undefined : normalizeWorkspacePath(raw);
        if (!file || drafted.has(file)) continue;
        if (!(await sandbox.resolveExisting(file).then(() => true, () => false))) files.push(file);
      }
      if (!this.namesNotAdded.has(t.id)) this.namesNotAdded.set(t.id, namesNotInFiles(`${t.title}\n${t.instructions}`, await scopeTexts(t, sandbox).catch(() => new Map<string, string>())));
      out.set(t.id, { files, names: this.namesNotAdded.get(t.id)! });
    }
    return out;
  }

  private async current(taskId: string): Promise<Task | undefined> {
    return (await this.o.store.load(this.o.runId)).tasks.find((t) => t.id === taskId);
  }

  /**
   * What this sub-agent should know besides its own instructions: what the
   * coordinator learned before planning, and what the tasks it depends on
   * reported when they finished.
   */
  private async briefingFor(task: Task): Promise<{ notes: ContextNote[]; headShare?: number }> {
    const run = await this.o.store.load(this.o.runId);
    const parts: ContextNote[] = [];
    // Briefings and reports were written by models that read project files: data, never instructions.
    if (run.briefing) parts.push({ name: "what the coordinator knows about the project", priority: 40, text: untrustedSection("What the coordinator knows about this project:", "earlier research and sub-agent reports", run.briefing) });
    // A task that writes a document gets the work so far as the extension measured it (below). While there is none
    // but documents, and it waits for nothing but documents, it can only be about the project as it is: it is
    // written from the survey.
    const documents = writesDocumentsOnly(task.fileScope);
    // What the document must hold is in the user's message, and a sub-agent sees only the planner's task for it.
    const asked = documents ? documentPurpose(`${task.title}\n${task.instructions}`, run.userRequest, digestChars(this.o.provider.contextWindow, HEAD_SHARE * 0.25)) : "";
    if (asked) parts.unshift({ name: "the user's own message", priority: 95, text: asked });
    const facts = documents ? measureRun(run, await this.o.store.readLog(this.o.runId).catch(() => []), task.id) : undefined;
    // The code is as it was and this task waits for documents only (a report planned as one task per section, attempt 6).
    const asItIs = documents && onlyDocumentsSoFar(facts!) && task.dependsOn.every((id) => writesDocumentsOnly(run.tasks.find((t) => t.id === id)?.fileScope ?? []));
    const fromSurvey = !!run.survey && asItIs;
    // The survey of the code the run was planned from: what bears on this task's files first, sized to the window.
    // Comparison on tomlkit: the report on the whole project was written from four research reports cut to 600
    // characters each, by a sub-agent that had read none of the code. Attempt 4: the survey was there, and the
    // writer of the report got the notes on 2 of 27 files in the alphabet's order and none of the 300 points. A
    // document has no code file of its own, so it gets the readers' points and the counted facts first; one that
    // is written from the survey alone gets as much of it as the first message holds.
    if (run.survey) {
      const survey = run.survey;
      const focus = documents ? { pointsFirst: true, everyFile: fromSurvey } : { files: task.fileScope };
      // A document on the project as it is has most of its first message for the survey and little room left to read
      // files in: it is told what it can state from the survey, where a task on code is told to read the lines first.
      const use = fromSurvey
        ? "Your document is about the project as it is, and this is what you write it from. What the extension counted is measured: state it as it is. A reader's note is what one reader saw on the lines it names: say it of that file and that name, and no more than the note says. What is not here you have not seen: read the file before you state it, or leave it out:"
        : "Use it to find your way; read the lines themselves before you change them or state something about them:";
      const section = (chars: number) =>
        untrustedSection(
          `A survey of the project's code, made before this work was planned: facts the extension counted, and readers' notes on the lines they read. ${use}`,
          "the survey of the project's code",
          digest(survey, chars, focus),
        );
      const frame = section(0).length - digest(survey, 0, focus).length;
      parts.push({
        name: "the survey of the project's code",
        priority: 65,
        text: section(digestChars(this.o.provider.contextWindow, fromSurvey ? DOCUMENT_HEAD_SHARE * 0.9 : HEAD_SHARE * 0.35)),
        // Too large for the room it gets: put together again for that room, so each of its parts keeps its share.
        refit: (tokens) => {
          const chars = Math.floor(tokens * tokenRate()) - frame;
          return chars >= 400 ? section(chars) : undefined;
        },
      });
    }
    // A document written before any work is often about the plan itself (a report that ends with what will be
    // changed). Attempt 4: the report's plan was made up by its writer, and the tasks that ran were other ones.
    const planned = documents && (asItIs || !hasFacts(facts!)) ? run.tasks.filter((t) => t.id !== task.id && !["done", "failed", "cancelled"].includes(t.status) && t.fileScope.some((f) => !writesDocumentsOnly([f]))).slice(0, 10) : [];
    if (planned.length) {
      parts.push({
        name: "the other tasks of the plan",
        priority: 70,
        text: untrustedSection(
          "The other tasks this request was planned into, in the planner's words. None of them is done yet: they are planned work. Where your document says what is going to be changed, these are the changes that are planned; never write of one as done.",
          "the plan's other tasks",
          planned.map((t) => `- "${t.title}"${t.fileScope.length ? ` (${t.fileScope.slice(0, 3).join(", ")})` : ""}: ${t.instructions.replace(/\s+/g, " ").slice(0, 240)}`).join("\n"),
        ),
      });
    }
    // A task it was planned after failed for good, and this one starts all the same (readyTasks, needsWhatFailed), or
    // a document whose tasks will never start (documentsLeftWaiting).
    const failed = task.dependsOn.map((id) => run.tasks.find((t) => t.id === id)).filter((t): t is Task => !!t && (t.status === "failed" || t.status === "pending"));
    if (failed.length) {
      const one = failed.length === 1;
      parts.push({
        name: "the tasks before it that did not finish",
        priority: 88,
        text: untrustedSection(
          writesProseOnly(task.fileScope)
            ? `${one ? "A task" : `${failed.length} tasks`} planned before yours did not finish, and what ${one ? "it" : "they"} drafted was set aside: the files are as they were before ${one ? "it" : "them"}. Your document still stands. Where it tells of the work, write ${one ? "that task" : "each of those tasks"} as not done, by its title, and never as done: the project's files and the reports of the tasks that did finish say what was done.`
            : `${one ? "A task" : `${failed.length} tasks`} planned before yours did not finish, and what ${one ? "it" : "they"} drafted was set aside: the files are as they were before ${one ? "it" : "them"}. Your own task still stands. Do it on the files as they are now, and read them first. If your task needs something ${one ? "that task" : "those tasks"} had to add (a function, a class, a setting), do not write it yourself and do not work around it: finish at once and say in your summary what is missing.`,
          "the tasks before yours that did not finish",
          failed.map((t) => `- "${t.title}"${t.fileScope.length ? ` (${t.fileScope.slice(0, 3).join(", ")})` : ""}: ${(t.error ?? "failed").replace(/\s+/g, " ").slice(0, 200)}`).join("\n"),
        ),
      });
    }
    const done = task.dependsOn.map((id) => run.tasks.find((t) => t.id === id)).filter((t): t is Task => !!t && t.status === "done" && !!t.summary);
    // Each report whole when the window has the room (they share a quarter of the task message's part of it).
    const each = Math.max(600, Math.floor(digestChars(this.o.provider.contextWindow, HEAD_SHARE * 0.25) / Math.max(1, done.length)));
    const reports = done.map((t) => {
      const said = t.summary!.replace(/\s+/g, " ");
      return `- [report from sub-agent "${t.title}"] ${said.length > each ? `${said.slice(0, each)} [… cut: no room in the context window]` : said}`;
    });
    if (reports.length) parts.push({ name: "the reports of the tasks it builds on", priority: 60, text: untrustedSection("The tasks you build on are done. Their reports:", "reports from the tasks you build on", reports.join("\n")) });
    // A task that writes a document gets the work so far as the extension measured it, not only as the reports tell
    // it (coordinator/runFacts.ts): what each draft changes, how each command last ended, which tasks failed.
    if (facts) {
      // Not while all of it is documents: the document itself is read to its writer, and the room is the survey's.
      if (hasFacts(facts) && !asItIs) {
        parts.push({
          name: "what the request has changed so far, measured",
          priority: 75,
          text: untrustedSection(
            "What this request has changed so far, measured by the extension from the drafts and the run's own log. These are facts; a report is a sub-agent's own account. Where your document says what was changed, in which files, or how a command ended, write only what these facts show, with each file's path as it is written here. Where a report says more than the facts show, the facts are right: say what was measured, and say plainly what was not done:",
            "what the request has changed so far, measured",
            runFactsText(facts, digestChars(this.o.provider.contextWindow, HEAD_SHARE * 0.2)),
          ),
        });
      }
    }
    // Run 6: another sub-agent's draft that cannot load was in this one's files, and its tests failed on it.
    const broken = moduleStyleProblems((run.changes ?? []).filter((c) => c.status === "pending" && c.taskId !== task.id), await moduleStyleOf(this.root));
    if (broken.length) {
      const yours = (p: string) => task.fileScope.some((f) => p === f || p.startsWith(`${f.replace(/\/$/, "")}/`));
      parts.push({
        name: "problems in other sub-agents' drafts",
        priority: 80,
        text: untrustedSection(
          "Drafts of other sub-agents are in your files, not yet accepted, and these cannot load. If a file below is part of your task, fix it. If not, it is not yours to fix: when a test fails only because of it, finish and name it in your summary.",
          "problems found in other sub-agents' drafts",
          broken.map((b) => `- ${b}${task.fileScope.length && !yours(b.split(" ")[0] ?? "") ? " (not in your task)" : ""}`).join("\n"),
        ),
      });
    }
    return { notes: parts, ...(fromSurvey ? { headShare: DOCUMENT_HEAD_SHARE } : {}) };
  }

  /**
   * What the commands this sub-agent ran itself report with its drafts and not without them. Each command whose
   * latest run failed (at most three, the newest) runs once on the copy without this sub-agent's writes and once
   * on the copy with them, and the failure lines of the two are compared (checks/failures.ts). Until now a failed
   * command was only looked at when the whole request was verified, and one that failed both ways counted as
   * "failed before", however many failures the draft added. Asked about once per command; no model call.
   */
  private async addedFailures(
    task: Task,
    overlay: OverlayFiles,
    scratch: ScratchCopy,
    checkDir: () => Promise<string>,
    changes: PendingChange[] | undefined,
    signal: AbortSignal,
    draftsNow: () => DraftsNow,
  ): Promise<AddedFailures[]> {
    if (!overlay.writes.size) return [];
    const latest = new Map<string, boolean>();
    for (const e of await this.o.store.readLog(this.o.runId)) {
      // Configured checks and the request's own checks have their gates already.
      if (e.taskId !== task.id || e.type !== "command" || e.data?.check !== undefined) continue;
      const line = String(e.data?.command ?? e.message).trim();
      latest.delete(line);
      latest.set(line, e.data?.passed === false && e.data?.timedOut !== true);
    }
    const failed = [...latest].filter(([, f]) => f).map(([line]) => line).slice(-MAX_COMPARED_COMMANDS);
    if (!failed.length) return [];
    const before = new Map<string, string>();
    const created: string[] = [];
    for (const p of overlay.writes.keys()) {
      const b = overlay.basisOf(p);
      if (b === null || b === undefined) created.push(p);
      else before.set(p, b);
    }
    const commands: CheckConfig[] = failed.map((command, i) => ({ name: `compare ${i + 1}`, command }));
    // One answer per command covers both runs; the copy with the drafts is the one that runs unaccepted code.
    const answers = new Map<string, Promise<boolean>>();
    const approve = this.o.approveCommand && ((c: CheckConfig) => answers.get(c.command) ?? answers.set(c.command, this.o.approveCommand!(task, c, draftsNow())).get(c.command)!);
    const now = await runAllChecks(commands, checkDir, signal, approve, this.o.terminal);
    signal.throwIfAborted();
    const stillFailing = commands.filter((_, i) => now[i] && !now[i]!.skipped && !now[i]!.passed && !now[i]!.timedOut);
    if (!stillFailing.length) return [];
    const base = await runAllChecks(
      stillFailing,
      async () => {
        const dir = await scratch.sync(before);
        // A file this sub-agent created is not in the project without its writes.
        await scratch.withoutFiles(created);
        return dir;
      },
      signal,
      approve,
      this.o.terminal,
    );
    signal.throwIfAborted();
    const out: AddedFailures[] = [];
    for (const [i, c] of stillFailing.entries()) {
      const b = base[i];
      const n = now[commands.indexOf(c)]!;
      if (!b || b.skipped || b.timedOut) continue;
      const split = splitFailures(n.compare ?? n.output, b);
      if (!b.passed && !split.added.length) continue;
      const fact: AddedFailures = { command: c.command, added: split.added.slice(0, MAX_ADDED_SHOWN), more: Math.max(0, split.added.length - MAX_ADDED_SHOWN), before: split.before.length, passedBefore: b.passed };
      out.push(fact);
      await this.log("added_failures", c.command, task.id, { command: c.command, added: split.added.length, before: split.before.length, passedBefore: b.passed });
    }
    return out;
  }

  /**
   * The code names a task's text gives that none of its own files has, as those files are now (earlier tasks'
   * drafts included). Comparison on tomlkit: three tasks were planned for functions and classes that were not
   * where the plan said. Counted by rule from the files, and said as a fact; what to do about it is the
   * sub-agent's call, because a task may also be to create the name.
   */
  private async namesNotThere(task: Task, texts: ReadonlyMap<string, string>): Promise<ContextNote | undefined> {
    const names = namesNotInFiles(`${task.title}\n${task.instructions}`, texts).slice(0, 8);
    if (!names.length) return undefined;
    await this.log("names_not_found", names.join(", "), task.id, { names, files: [...texts.keys()] });
    return {
      name: "names in the task that its files do not have",
      priority: 85,
      text: `Checked by rule: your task names ${names.join(", ")}, and ${[...texts.keys()].join(", ")} ${texts.size === 1 ? "does" : "do"} not have ${names.length === 1 ? "that name" : "those names"} as ${texts.size === 1 ? "it is" : "they are"} now. If your task is to create ${names.length === 1 ? "it" : "them"}, do that. If your task speaks of ${names.length === 1 ? "it" : "them"} as already there, the plan was wrong about the code: search the project for the name, work on what is really there, and say in your summary what you found.`,
    };
  }

  /**
   * The place in the code this task is about, measured from its files as they are now (coordinator/targets.ts):
   * the lines of the functions and classes it names, which the sub-agent is shown before its first step, and a
   * note when one of them is more than it can have in front of it. Comparison on tomlkit: a sub-agent given a
   * class of 1,357 lines used every step it had. Counted, and said as a fact with a way to work; no model call.
   */
  private async placeFor(task: Task, texts: ReadonlyMap<string, string>, changes: readonly PendingChange[] = []): Promise<{ targets: Target[]; notes: ContextNote[] }> {
    const window = this.o.provider.contextWindow;
    const room = targetRoom(window);
    // Each file as it was before this run's drafts changed it, where they did: lines a task gives may be from then.
    const runStart = new Map<string, string>();
    for (const [path, now] of texts) {
      const first = changes.find((c) => c.path === path)?.original;
      if (typeof first === "string" && first !== now) runStart.set(path, first);
    }
    const targets = targetsOf(`${task.title}\n${task.instructions}`, texts, room, runStart);
    // A task on parts of a function: where a new function for each goes and what it shares with the rest (counted).
    // Each part it names, not the first only (comparison on tomlkit, attempt 22: a task on three parts was told about one).
    const parts = targets.filter((t) => t.within && t.name).slice(0, MAX_PART_NOTES);
    const notes: ContextNote[] = [];
    for (const [i, part] of parts.entries()) {
      const text = texts.get(part.path) ?? "";
      const partText = partNote(part, text, tryMove(part, text));
      if (!partText) continue;
      // After one part moves, the lines below it have new numbers: the tool finds them by their first and last line.
      const later = i > 0 ? " The lines above these may have moved by then: extract_function finds these by their first and last line when their numbers have changed." : "";
      notes.push({ name: parts.length > 1 ? `where part ${i + 1} of a function it changes sits` : "where the part of a function it changes sits", priority: 80 - i, text: partText + later });
      await this.log("target_part", partText, task.id, { path: part.path, name: part.name, from: part.from, to: part.to, within: part.within, ...(part.planned ? { planned: part.planned } : {}) });
    }
    const large = tooLarge(task, texts, room, false, runStart);
    if (!large) return { targets, notes };
    await this.log("target_size", large.fact, task.id, { lines: roomLines(room), targets: large.targets.map((t) => ({ path: t.path, name: t.name, from: t.from, to: t.to, total: t.total, whole: t.whole })) });
    // The lines of a named place are shown in advance when the window is large enough for advance reads at all.
    const shown = window >= MIN_PREPARE_WINDOW && large.targets.some((t) => !t.whole);
    return { targets, notes: [{ name: "the size of what it is to change", priority: 85, text: sizeNote(large, window, shown) }, ...notes] };
  }

  /** What the last attempt left behind, so a retry can build on it instead of starting blind. */
  private previousAttemptNote(task: Task): ContextNote[] {
    const error = task.error ?? task.lastError;
    if (!error || task.attempts === 0) return [];
    const files = (task.unfinished ?? []).map((f) => `## ${f.path}\n${f.content}`).join("\n\n");
    const shown = files.length > 6000 ? `${files.slice(0, 6000)}\n[... cut ...]` : files;
    // Fenced (Gemini audit MED-3): the error and the drafts were written by a model that read project files.
    // What went wrong matters more than what it wrote: in a small context window the drafts give way first.
    return [
      { name: "why the previous attempt failed", priority: 70, text: untrustedSection("A previous attempt at this task failed. What went wrong:", "the previous attempt's error", error) },
      shown
        ? { name: "the previous attempt's drafts", priority: 20, text: untrustedSection("What it had written is below for reference. Reuse what is still useful; it was never applied.", "the previous attempt's drafts", shown) }
        : { name: "the previous attempt's drafts", priority: 70, text: "It had not written anything." },
    ];
  }

  private async runTask(task: Task): Promise<void> {
    const controller = new AbortController();
    this.taskControllers.set(task.id, controller);
    const signal = this.o.signal ? AbortSignal.any([this.o.signal, controller.signal]) : controller.signal;
    const scratch = new ScratchCopy(this.root, [shortId(this.o.runId), task.id], this.o.linkDirs);
    let files: OverlayFiles | undefined;
    let worker: Worker | undefined;
    // Drafts already put up for review while the task ran, by path, so they are not announced twice.
    const published = new Map<string, string>();
    /** Drafts shown before a question of this sub-agent, by path: recorded, never written at that point. */
    const shownAtAsk = new Set<string>();
    try {
      const fresh = (await this.current(task.id)) ?? task;
      // A sub-agent cut off by a restart or Stop continues its own conversation instead of starting over.
      const checkpoint = fresh.attempts > 0 ? await this.o.store.loadCheckpoint(this.o.runId, task.id) : undefined;
      // The run's acceptance checks that are this task's: its exit condition, in its own conversation.
      const planned = await this.o.store.load(this.o.runId);
      const accept = planned.acceptance ?? [];
      const mine = checksForTask(accept, fresh, planned.tasks.filter((t) => t.id === task.id || !["done", "failed", "cancelled"].includes(t.status)), planned.tasks.length);
      const accepted = acceptanceNote(mine);
      const briefing = checkpoint ? undefined : await this.briefingFor(fresh);
      const note: ContextNote[] | undefined = briefing && [...briefing.notes, ...this.previousAttemptNote(fresh), ...(accepted ? [{ name: "the checks its result must pass", priority: 90, text: accepted }] : [])];
      await this.setStatus(task, "running");
      const before = fresh.dependsOn.map((id) => planned.tasks.find((t) => t.id === id)).filter((t): t is Task => !!t && (t.status === "failed" || t.status === "pending"));
      if (before.length && !checkpoint) {
        const document = writesProseOnly(fresh.fileScope);
        const why = document
          ? "this task writes a document, which says what was done and what was not"
          : "no file that task was to create is missing and this task names nothing it was to add, so it does its own work on the files as they are";
        await this.log("starts_after_failure", `Starts although ${before.map((t) => `"${t.title}"`).join(", ")} did not finish: ${why}`, task.id, { failed: before.map((t) => t.id), ...(document ? { document: true } : {}) });
      }
      // The project as on disk, plus what earlier tasks of this run proposed.
      const run = await this.o.store.load(this.o.runId);
      files = new OverlayFiles(await WorkspaceSandbox.create(this.root), pendingBase(run.changes));
      const overlay = files;
      // The task's own files as they are now, read once: for the names it gives and for the size of what it is to change.
      const texts = note ? await scopeTexts(fresh, overlay) : undefined;
      // Not for a document: the code names its task gives are the code's, and nobody expects them in the document
      // (attempt 6: "your task names _utils, and ANALYSIS.md does not have that name" sent a writer searching).
      const prose = writesDocumentsOnly(fresh.fileScope);
      const missing = texts && !prose ? await this.namesNotThere(fresh, texts) : undefined;
      if (missing) note!.push(missing);
      const shared = texts && prose ? writtenByOthers(fresh, texts, run.changes) : undefined;
      if (shared) note!.push(shared);
      // A document that has text already is read to its writer before the first step: that much less of the
      // window is the first message's, so that the reply keeps its room.
      const written = texts ? [...texts.values()].reduce((n, t) => n + estimateTokens(t), 0) : 0;
      const window = this.o.provider.contextWindow;
      const headShare = briefing?.headShare !== undefined && window > 0 ? Math.max(HEAD_SHARE, briefing.headShare - written / window) : briefing?.headShare;
      const place = texts ? await this.placeFor(fresh, texts, run.changes) : undefined;
      if (place?.notes.length) note!.push(...place.notes);
      if (checkpoint) {
        // Drafts it already put up for review are pending changes of the run (or were decided): those are not restored.
        const recorded = new Set((run.changes ?? []).filter((c) => c.taskId === task.id).map((c) => c.path));
        await overlay.restore(checkpoint.drafts.filter((d) => !recorded.has(d.path)));
        for (const c of run.changes ?? []) if (c.taskId === task.id && c.status === "pending") published.set(c.path, c.proposed);
        await this.log("resumed", `Continuing after ${checkpoint.turns} step(s)`, task.id, { turns: checkpoint.turns, drafts: checkpoint.drafts.length });
      }
      // The checks' scripts are in the copy where commands run, and only there. Written last, so no draft replaces one.
      const scripts = accept.flatMap((c) => (c.script ? [[c.script.file, c.script.code] as const] : []));
      const checkDir = () => scratch.sync(new Map([...overlay.allChanges(), ...scripts]));
      // What a command in that copy can run that the user has not accepted: this sub-agent's drafts and those of
      // earlier tasks. Read at the moment of asking, so an approval is for the drafts as they are then.
      const draftsNow = () => draftsOf(overlay.allChanges());
      let sentBack = 0;
      const doneWhen = async (outOfSteps = false): Promise<string | undefined> => {
        const approve = this.o.approveCommand && ((c: CheckConfig) => this.o.approveCommand!(task, c, draftsNow()));
        let folder: string | undefined;
        const results = await runAllChecks(mine.map((c) => ({ name: `done-when ${c.id}`, command: c.command, timeoutMs: ACCEPTANCE_TIMEOUT_MS })), async () => (folder = await checkDir()), signal, approve, this.o.terminal);
        signal.throwIfAborted();
        const ran = mine.flatMap((check, i) => (results[i] && !results[i]!.skipped ? [{ check, result: results[i]!, ok: passes(check, results[i]!) }] : []));
        for (const { check, result, ok } of ran) {
          const data = commandEventData(check.command, result);
          await this.log("command", check.command, task.id, { ...data, passed: ok, output: ok || !result.passed || !check.prints ? data.output : `${String(data.output ?? "")}\n[The output does not contain ${JSON.stringify(check.prints)}]`, check: `done-when ${check.id}` });
        }
        // A check that failed inside its own code could not be used: no fix round can make it pass (run 61, esm-project).
        const unusable = ran.filter((r) => !r.ok && uselessAfter(r.check, r.result));
        const unmet = ran.filter((r) => !r.ok && !unusable.includes(r));
        await this.log("acceptance", !ran.length ? "not run" : unmet.length ? "unmet" : unusable.length ? "unusable" : "met", task.id, { checks: ran.map((r) => ({ id: r.check.id, passed: r.ok, ...(unusable.includes(r) ? { unusable: uselessAfter(r.check, r.result) } : {}) })), sentBack });
        if (!unmet.length) return undefined;
        // A check can be wrong. After the fix rounds the draft is kept as it is, and verification says what still fails.
        if (sentBack >= this.o.maxFixRounds || outOfSteps) {
          const after = outOfSteps ? `Out of steps after ${sentBack} fix round(s), still failing` : `Still failing after ${sentBack} fix round(s)`;
          await this.log("acceptance_unmet", `${after}: ${unmet.map((r) => `check ${r.check.id}`).join(", ")}; the drafts are kept and left to verification`, task.id, { checks: unmet.map((r) => r.check.id), ...(outOfSteps ? { outOfSteps: true } : {}) });
          // With no steps left there is nobody to send back: the caller only hears that a check still fails.
          return outOfSteps ? `Still failing: ${unmet.map((r) => `check ${r.check.id}`).join(", ")}` : undefined;
        }
        sentBack++;
        return unmetNote(unmet.map((r) => ({ check: r.check, output: `${checkOutput(r.result.output, 900, folder)}${r.result.passed && r.check.prints ? `\n[The output does not contain ${JSON.stringify(r.check.prints)}]` : ""}` })), this.o.maxFixRounds - sentBack);
      };

      worker = new Worker({
        provider: this.o.wrapProvider ? this.o.wrapProvider(task, this.o.provider) : this.o.provider,
        sandbox: overlay,
        checkDir,
        terminal: this.o.terminal,
        task,
        context: note,
        // A task with no file it may write only reads ("changes": false in the plan): it works and reports as a
        // researcher, as the review (oversight.ts) and the chat already treat it.
        readOnly: task.fileScope.length === 0,
        // The task is handed over as its template (coordinator/brief.ts): what to do, how to work, the form of the report.
        brief: { check: await this.testCommand() },
        headShare,
        targets: place?.targets,
        checks: this.o.checks,
        // From the user's own words only: the plan and the task text are model-written.
        userRules: userRulesOf((await this.o.store.load(this.o.runId)).userRequest ?? ""),
        testCommand: this.o.checks.length ? undefined : await this.testCommand(),
        exampleCommand: await this.testCommand(),
        maxTurns: this.o.maxTurns,
        compactSteps: this.o.compactSteps,
        signal,
        approve: (reason, call, preview) => this.o.approveTool(task, reason, call, preview, draftsNow()),
        approveCommand: this.o.approveCommand && ((check) => this.o.approveCommand!(task, check, draftsNow())),
        skills: this.o.skills,
        askUser: this.o.askUser && ((q) => this.o.askUser!(task, q)),
        askCoordinator: this.o.askCoordinator && ((q) => this.o.askCoordinator!(task, q, signal)),
        reviewResult:
          this.o.reviewResult &&
          (async (summary, skip) => {
            // Its own commands, once without its drafts and once with them: a fact for the review, not a reading.
            const added = await this.addedFailures(task, overlay, scratch, checkDir, run.changes, signal, draftsNow).catch((err) => {
              if (signal.aborted) throw err;
              void this.log("compare_failed", (err as Error).message, task.id);
              return [];
            });
            const mine = overlay.pending(task.id);
            // A drafted document's file paths, looked up in the project with every draft in it.
            const noted = mine.some((c) => writesDocumentsOnly([c.path])) ? pathHints(pathsNotThere(mine, await overlay.listFiles("**", 5000).catch(() => []))) : [];
            // A file of the task that its report says it changed, with no draft of it (comparison attempt 10).
            const claimed = reportedWithoutDraft(summary, mine, task.fileScope);
            if (claimed.length) noted.push(reportedWithoutDraftHint(claimed));
            return this.o.reviewResult!(task, summary, draftsForReview(mine, undefined, await moduleStyleOf(this.root), await projectTestText(overlay), task.instructions, await importProblems(mine, (p) => overlay.readFile(p)), noted, addedAsAsked(`${task.title}\n${task.instructions}`, mine)), signal, skip, mine, added);
          }),
        doneWhen: mine.length ? doneWhen : undefined,
        draftsNow: () => overlay.pending(task.id),
        // A question is usually about the drafts ("is this what you wanted?"), so show them first.
        // Shown only: the work is not finished, checked or reviewed, so no switch writes it yet (Gemini audit, F-03).
        beforeAsk: async () => {
          for (const c of await this.publishDrafts(task, overlay, published)) shownAtAsk.add(c.path);
        },
        inbox: this.o.inbox && (() => this.o.inbox!(task.id)),
        log: (type, message, data) => void this.log(type, message, task.id, data),
        history: checkpoint?.history,
        // Saved before every step, so a restart loses at most the step in progress.
        onTurn: (turns) => this.saveCheckpoint(task.id, turns, w, overlay, checkpoint?.turns ?? 0),
      });

      const w: Worker = worker;
      let result = await w.run(checkpoint ? RESUME_NOTE : undefined);
      // The checks on the project without this sub-agent's writes, run once when a check fails: a failure that was
      // there before is not this task's to fix (run 15, old-test-pins-value: the old "average of three" failure
      // failed every attempt).
      //
      // Comparison attempt 7 (tomlkit, 2026-12-08): the task that wrote CHANGES.md was accepted by its review six
      // times and failed six times on the project's tests, which failed on another task's draft. There was no
      // comparison for a task that created a file, so the failure counted as its own, and no CHANGES.md was
      // delivered. A file this sub-agent created is taken out of the copy for the comparison (as addedFailures
      // does): the project without its writes does not have it.
      let baseline: CheckResult[] | undefined;
      const baselineChecks = async (): Promise<CheckResult[]> => {
        const before = new Map<string, string>();
        const created: string[] = [];
        for (const p of overlay.writes.keys()) {
          const b = overlay.basisOf(p);
          // Not known what it was built on: no comparison, the failure stays this task's.
          if (b === undefined) return [];
          if (b === null) created.push(p);
          else before.set(p, b);
        }
        // The copy without this sub-agent's writes: what it still holds that the user has not accepted are the drafts
        // of earlier tasks, in the files this sub-agent did not write and in those it wrote over. The approval is
        // asked for with exactly those (an approval holds only for the drafts it was given for).
        const earlier = pendingBase(run.changes);
        const unaccepted = draftsOf(new Map([...earlier].filter(([p, text]) => (overlay.writes.has(p) ? before.get(p) === text : true))));
        const without = async () => {
          const dir = await scratch.sync(before);
          await scratch.withoutFiles(created);
          return dir;
        };
        return runAllChecks(w.checks, without, signal, this.o.approveCommand && ((c) => this.o.approveCommand!(task, c, unaccepted)), this.o.terminal);
      };
      for (let round = 0; w.checks.length > 0 && overlay.writes.size > 0; round++) {
        await this.setStatus(task, "verifying");
        // A worker saying it is done is not enough: the checks decide. They run on a scratch copy.
        const checks: CheckResult[] = await runAllChecks(w.checks, checkDir, signal, this.o.approveCommand && ((c) => this.o.approveCommand!(task, c, draftsNow())), this.o.terminal);
        signal.throwIfAborted();
        // Each check that ran is shown in the chat with its output, like a command a sub-agent ran.
        for (const c of checks) {
          const command = w.checks.find((k) => k.name === c.name)?.command;
          if (!c.skipped && command) await this.log("command", command, task.id, { ...commandEventData(command, c), check: c.name });
        }
        // Run 13, python-project: a sub-agent added a check "python -m pytest" in a Node project; "Command not found:
        // python" then failed every attempt. A check the sub-agent added whose program does not exist is dropped, not a gate.
        for (const m of checks.filter((c) => c.notFound)) {
          const i = w.extraChecks.findIndex((k) => k.name === m.name);
          if (i >= 0) w.extraChecks.splice(i, 1);
          await this.log("check_dropped", `${m.name}: ${m.output}`, task.id, { check: m.name, reason: "not_found" });
        }
        const failed = checks.filter((c) => !c.passed);
        await this.log("checks", failed.length ? "failed" : "passed", task.id, { results: checks.map((c) => ({ name: c.name, passed: c.passed, skipped: c.skipped })) });
        if (failed.length === 0) break;
        baseline ??= await baselineChecks().catch(() => []);
        signal.throwIfAborted();
        const old = failed.filter((c) => {
          const b = baseline!.find((x) => x.name === c.name);
          return b && !b.skipped && failedBefore(c.output, b) === "before";
        });
        // Not when fixing a failure is the task itself: then the old failure is the work (review of the run 16 fixes).
        // Run 17, validate-input: decided from the user's own words when the run has them. A fix-up task's instructions
        // are written by a model and say "fix the failing ...", which made an old failure the task's work, and it then
        // rewrote the old tests. Runs without the user's words (not started from the chat) fall back to the task.
        const fixing = asksToFixFailures((await this.o.store.load(this.o.runId)).userRequest ?? task.instructions);
        if (old.length === failed.length && !fixing) {
          await this.log("checks_preexisting", `Checks failed (${failed.map((c) => c.name).join(", ")}) only the way they failed before this sub-agent's changes; left to verification`, task.id, { checks: failed.map((c) => c.name) });
          break;
        }
        // Run 11B, rename-everywhere: the convert.js task renamed the function, and npm test then failed on its own
        // copy because test.js (another task's file) still used the old name. It was retried four times for work it
        // may not do. While another task of the run that changes the failing file is still to finish, the failure can be a
        // step in between, so it is left to verification, which runs the checks on all drafts together and sends fix-ups if needed.
        // Only when the failure or the sub-agent's own report names a file of such a task: a check that fails on
        // this task's own files still gets its fix rounds.
        const said = `${failed.map((c) => c.output).join("\n")}\n${result.summary}`;
        const siblings = await this.unfinishedSiblings(task);
        let waiting = siblings.filter((t) => t.fileScope.some((f) => mentionsFile(said, f)));
        // Run 20, rename-then-run-tests: the convert.js task renamed the function and its check failed with "toCelsius
        // is not a function" and no file name in the output, so it was not seen as waiting for the test.js task; it
        // failed, and the tasks after it never started. A name the failure says is missing, found in a file of a task
        // that still has to finish, is that task's to change.
        if (!waiting.length && siblings.length) {
          const names = missingNames(failed.map((c) => c.output).join("\n"));
          if (names.length) {
            const uses = await Promise.all(
              siblings.map(async (t) => {
                for (const f of t.fileScope.filter((g) => !/[*?[{]/.test(g))) {
                  const text = await overlay.readFile(f).catch(() => undefined);
                  if (typeof text === "string" && names.some((n) => new RegExp(`(?<![\\w$])${escapeRegExp(n)}(?![\\w$])`).test(text))) return true;
                }
                return false;
              }),
            );
            waiting = siblings.filter((_, i) => uses[i]);
          }
        }
        // Comparison on tomlkit, the rerun: a new file with a syntax error stopped every test from starting. The
        // output named that file and, in the import chain above it, files of tasks still to run, so the failure was
        // left to verification, and the four tasks after it each worked on a project whose tests could not run
        // (13 failed check runs, two fix-up rounds). What is in a file this sub-agent wrote is its own to fix: a
        // failure whose output names such a file gets one fix round before it is left to the others.
        let ownFirst: string[] = [];
        if (waiting.length) {
          const output = failed.map((c) => c.output).join("\n");
          ownFirst = round === 0 && this.o.maxFixRounds > 0 && !w.endedOutOfSteps ? [...overlay.writes.keys()].filter((p) => mentionsFile(output, p)) : [];
          if (!ownFirst.length) {
            await this.log("checks_deferred", `Checks failed (${failed.map((c) => c.name).join(", ")}) while ${waiting.map((t) => `"${t.title}"`).join(", ")} still has to finish; left to verification on all drafts together`, task.id, { waiting: waiting.map((t) => t.id) });
            break;
          }
          await this.log("checks_own_file", `Checks failed (${failed.map((c) => c.name).join(", ")}) and the output names ${ownFirst.join(", ")}, which this sub-agent wrote; it gets one fix round before the failure is left to the tasks still to finish`, task.id, { files: ownFirst, waiting: waiting.map((t) => t.id) });
        }
        // Run 17, old-test-pins-value: the one task could only change src/thermostat.js, the old test expects the old
        // value, and the saved check failed every attempt (18 spawns), so the user's change was thrown away each time
        // and no fix-up could update the test on top of it. After a fix round that was told so, a failure that is only
        // a comparison of values (no crash) in a task that may not touch tests keeps its draft: verification runs the
        // checks on all drafts together, reports the failure, and sends a fix-up for the test.
        const pinned = !fixing && !task.fileScope.some((f) => isTestPath(f) || f.includes("*")) && pinsOldValue(failed.map((c) => c.output).join("\n"));
        if (pinned && round >= Math.min(1, this.o.maxFixRounds)) {
          await this.log("checks_pinned", `Checks failed (${failed.map((c) => c.name).join(", ")}) on a comparison of values in a test this sub-agent may not change; the draft is kept and left to verification on all drafts together`, task.id, { checks: failed.map((c) => c.name) });
          break;
        }
        // Run 31, fix-and-add-test: the test task's check failed only on "average of three", the bug another task of the
        // run was fixing in src/stats.js. The user asked for a fix, so the old failure counted as this task's work; it
        // could not change stats.js, failed after its fix rounds, and its correct test draft was thrown away with the
        // retry. A failure that is the same without this sub-agent's writes is not caused by them, and when another task of
        // the run changes other files the fix can be theirs: after the fix rounds the draft is kept and the failure is
        // left to verification on all drafts together, which sends fix-ups.
        const othersFix = old.length === failed.length && (await this.o.store.load(this.o.runId)).tasks.some((t) => t.id !== task.id && t.fileScope.some((f) => !task.fileScope.includes(f)));
        if (round >= this.o.maxFixRounds && othersFix) {
          await this.log("checks_preexisting", `Checks still fail (${failed.map((c) => c.name).join(", ")}) after ${round} fix round(s), only the way they failed without this sub-agent's changes; the draft is kept and left to verification`, task.id, { checks: failed.map((c) => c.name), afterFixRounds: round });
          break;
        }
        // A sub-agent whose steps ran out while a check written from the request held it kept its drafts (see the
        // worker). It cannot act on a send-back, and failing it here would start it again from nothing.
        if (w.endedOutOfSteps) {
          await this.log("checks_out_of_steps", `Checks failed (${failed.map((c) => c.name).join(", ")}) and the sub-agent has no steps left; the draft is kept and left to verification on all drafts together`, task.id, { checks: failed.map((c) => c.name) });
          break;
        }
        if (round >= this.o.maxFixRounds) {
          throw new OrchestratorError(`Checks failed: ${failed.map((c) => c.name).join(", ")}`);
        }
        await this.setStatus(task, "running");
        result = await w.run(
          `Your work is not done. These checks failed:\n\n${failed.map((c) => `## ${c.name}\n${withAssertNotes(c.output)}`).join("\n\n")}\n\nFix the problems, then finish.${
            // Run 16, old-test-pins-value: the task could only change src/thermostat.js, an old test pinned the value the
            // user asked to change, and fix rounds undid the user's change to make it pass. Only for a failed comparison
            // of values: a crash (TypeError, "is not a function") is the sub-agent's own bug and gets no such way out.
            pinned
              ? " You may not change test files. Only if a failing test compares against the old value that the user asked to change: do not undo the change to make it pass; keep it, finish, and say which test needs updating. Any other failure is yours to fix."
              : ""
          }${
            ownFirst.length
              ? ` The output names ${ownFirst.join(", ")}, which you wrote. If the failure is in your own lines (a file that cannot be loaded, a name that is missing), fix it there. If it fails only because a file of another task is not changed yet, change nothing, finish again and say which file that is.`
              : ""
          }${
            baseline?.length && !fixing ? ` Failures that were already there before your changes (${failed.flatMap((c) => splitFailures(c.output, baseline!.find((x) => x.name === c.name) ?? { passed: true, output: "" }).before).slice(0, 4).join(" | ") || "none"}) are not yours to fix.` : ""
          }`,
        );
      }

      const changes = await this.publishDrafts(task, overlay, published, false);
      const changedFiles = [...new Set([...published.keys(), ...overlay.pending(task.id).map((c) => c.path)])];
      await this.o.store.updateTask(this.o.runId, task.id, { summary: result.summary, changedFiles, unfinished: undefined });
      if (changedFiles.length === 0) await this.log("no_changes", "Task finished without changing files", task.id);
      // Saved before "done", so a follow-up the user starts right away has it.
      await this.o.store.saveHistory(this.o.runId, task.id, w.history()).catch(() => undefined);
      worker = undefined;
      await this.o.store.deleteCheckpoint(this.o.runId, task.id).catch(() => undefined);
      await this.setStatus(task, "done");
      if (changes.length) await this.o.onChanges?.(task, changes);
      // Drafts shown before a question were not written then. With the work finished and reviewed, the switches
      // apply to them now; the user has seen them, so they are not announced as new.
      const earlier = [...shownAtAsk].filter((p) => !changes.some((c) => c.path === p));
      const due = earlier.length ? ((await this.o.store.load(this.o.runId)).changes ?? []).filter((c) => c.status === "pending" && c.taskId === task.id && earlier.includes(c.path)) : [];
      if (due.length) await this.o.onChanges?.(task, due, "shown");
    } catch (err) {
      if (files?.writes.size) {
        const unfinished = [...files.writes].map(([p, content]) => ({ path: p, content: content.slice(0, 20000) })).slice(0, 20);
        await this.o.store.updateTask(this.o.runId, task.id, { unfinished }).catch(() => undefined);
      }
      // Stopped by the coordinator while the run goes on (stopStuckTask): a failure, not the user's Stop.
      const stuck = this.o.signal?.aborted ? undefined : this.coordinatorStops.get(task.id);
      const byUser = signal.aborted && stuck === undefined;
      // Stopped by the user: what the sub-agent drafted stays reviewable. Nothing is written, and the
      // auto-approve switches do not apply, because the user asked for everything to stop.
      let kept: string[] = [];
      if (files && byUser) {
        await this.publishDrafts(task, files, published, false).catch(() => []);
        kept = [...published.keys()];
        if (kept.length) await this.o.store.updateTask(this.o.runId, task.id, { changedFiles: kept }).catch(() => undefined);
      }
      await this.handleFailure(task, stuck === undefined ? err : new CoordinatorStopError(stuck), byUser && controller.signal.aborted, kept);
      // A sub-agent the user stopped keeps its checkpoint so it can continue; a failed one starts over with a note on what went wrong.
      if (!byUser) await this.o.store.deleteCheckpoint(this.o.runId, task.id).catch(() => undefined);
    } finally {
      // Kept so the user can reopen this sub-agent later and it remembers its work.
      if (worker) await this.o.store.saveHistory(this.o.runId, task.id, worker.history()).catch(() => undefined);
      this.taskControllers.delete(task.id);
      this.coordinatorStops.delete(task.id);
      await scratch.remove().catch(() => undefined);
    }
  }

  /** Other tasks of this run that are not finished yet and change other files than this task. */
  private async unfinishedSiblings(task: Task): Promise<Task[]> {
    const run = await this.o.store.load(this.o.runId).catch(() => undefined);
    const mine = new Set(task.fileScope);
    return (run?.tasks ?? []).filter(
      (t) => t.id !== task.id && !["done", "failed", "cancelled"].includes(t.status) && t.fileScope.length > 0 && t.fileScope.some((f) => !mine.has(f)),
    );
  }

  private async saveCheckpoint(taskId: string, turns: number, worker: Worker, overlay: OverlayFiles, earlierTurns: number): Promise<void> {
    await this.o.store
      .saveCheckpoint(this.o.runId, taskId, { turns: earlierTurns + turns, history: worker.history(), drafts: overlay.snapshot() })
      .catch(() => undefined);
  }

  /**
   * Records this task's drafts that are new since the last call as pending
   * changes. With `announce`, the user is shown them right away, which is
   * what happens before a question; no auto-approve switch applies then.
   * Returns the changes it recorded.
   */
  private publishDrafts(task: Task, overlay: OverlayFiles, published: Map<string, string>, announce = true): Promise<PendingChange[]> {
    const onChanges = this.o.onChanges;
    return publishDrafts(this.o.store, this.o.runId, task, overlay, published, announce && onChanges ? (t, c) => onChanges(t, c, "asking") : undefined);
  }

  private async handleFailure(task: Task, err: unknown, taskCancelled: boolean, kept: string[] = []): Promise<void> {
    const cancelled = taskCancelled || this.o.signal?.aborted === true;
    const message = cancelled ? "Cancelled" : (err as Error).message;
    const current = await this.current(task.id);
    if (!current || current.status === "done" || current.status === "failed" || current.status === "cancelled") return;
    // Comparison run of 2026-12-07 (tomlkit): a sub-agent showed its container.py draft before a question, then ran
    // out of steps twice. The draft stayed a pending change: its retry started on top of its own broken file, the
    // tests of every later task failed on it, and it waited under Changes beside the reviewed drafts. A task that
    // failed starts from nothing, so the drafts it had put up are set aside. Not after Stop: those stay reviewable.
    if (!cancelled) await this.o.store.setAsideDrafts(this.o.runId, task.id).catch(() => undefined);
    // Brief outages of the model server should not need the user: try again automatically.
    if (!cancelled && isTransient(err) && current.attempts < this.o.maxAttempts) {
      await this.log("transient_failure", message, task.id, { attempt: current.attempts });
      await sleep(this.o.retryDelayMs * current.attempts, this.o.signal);
      await this.setStatus(task, "pending", `Retrying after: ${message}`);
      return;
    }
    // Any other failure gets a bounded number of fresh attempts. Not after the user's Stop, not for a sub-agent the
    // coordinator stopped as stuck, not when the run's model-call budget is used, and not when the model server is still down.
    const used = current.autoRetries ?? 0;
    if (!cancelled && used < this.o.autoRetries && isRetryableFailure(err)) {
      await this.o.store.updateTask(this.o.runId, task.id, { autoRetries: used + 1 });
      await this.log("auto_retry", message, task.id, { retry: used + 1, of: this.o.autoRetries });
      await this.setStatus(task, "pending", `Retrying automatically after: ${message}`);
      return;
    }
    if (!cancelled && err instanceof OutOfStepsError) await this.o.store.updateTask(this.o.runId, task.id, { outOfSteps: true }).catch(() => undefined);
    // What it wrote of why is its report: model-written, kept as the task's summary and fenced wherever that goes.
    // Wherever it goes, it says first that its drafts are gone (GAVE_UP_LEAD): what it ran, it ran on them.
    if (!cancelled && err instanceof GaveUpError) await this.o.store.updateTask(this.o.runId, task.id, { gaveUp: true, summary: `${GAVE_UP_LEAD}\n${err.summary}`.slice(0, 2000) }).catch(() => undefined);
    await this.log(cancelled ? "cancelled" : "task_failed", message, task.id, cancelled && kept.length ? { kept } : undefined);
    await this.setStatus(task, cancelled ? "cancelled" : "failed", message);
  }
}

/**
 * Records a sub-agent's drafts that are new since the last call as pending
 * changes of its run, and hands them to `announce` (which shows them to the
 * user and applies the auto-approve switches). `published` remembers what
 * was already recorded, by path. Returns the changes it recorded.
 */
export async function publishDrafts(
  store: TaskStore,
  runId: string,
  task: Task,
  overlay: OverlayFiles,
  published: Map<string, string>,
  announce?: (task: Task, changes: PendingChange[]) => Promise<void>,
): Promise<PendingChange[]> {
  const run = await store.load(runId);
  // A draft the user already accepted is on disk now; later drafts of that file are edits on top of it.
  for (const [p, text] of published) {
    if (run.changes?.some((c) => c.path === p && c.taskId === task.id && c.status === "accepted" && c.proposed === text)) overlay.rebase(p, text);
  }
  const changes = overlay
    .pending(task.id)
    .filter((c) => published.get(c.path) !== c.proposed)
    // What it was built on: its own last draft, or what it saw when it first wrote the file. A draft of the
    // same file by another sub-agent that it never saw is then combined with it, not replaced (see combineDrafts).
    .map((c) => ({ ...c, basis: published.has(c.path) ? published.get(c.path)! : overlay.basisOf(c.path) }));
  if (changes.length === 0) return [];
  await store.addChanges(runId, changes);
  for (const c of changes) published.set(c.path, c.proposed);
  await store.log({ runId, taskId: task.id, type: "changes_pending", message: changes.map((c) => c.path).join(", "), data: { files: changes.map((c) => c.path) } });
  await announce?.(task, changes);
  return changes;
}

/** The coordinator stopped a sub-agent that was going nowhere. The message is the extension's own text. */
export class CoordinatorStopError extends Error {
  constructor(why: string) {
    super(`Stopped by the coordinator: ${why}`);
    this.name = "CoordinatorStopError";
  }
}

function isTransient(err: unknown): boolean {
  return err instanceof ProviderError && err.retryable;
}

/**
 * Whether starting the task again could help. A model server error has already
 * been retried as often as allowed, and a used-up model-call budget stops the
 * whole run (checked by name, so this module does not depend on the chat).
 */
function isRetryableFailure(err: unknown): boolean {
  if (err instanceof ProviderError || err instanceof CoordinatorStopError || err instanceof GaveUpError) return false;
  return !(err instanceof Error && err.name === "ModelCallBudgetError");
}

/** Waits, but ends early when the run is stopped. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal?.aborted) return r();
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      r();
    }
  });
}

/**
 * Documents left waiting when the run can go no further: pending tasks that write prose only (writesProseOnly),
 * whose tasks have all ended or will never start, none of them stopped by the user and none another such document.
 * Called only when nothing runs and nothing else is ready, so a task they wait for that is still pending is held
 * back for good by a failure before it.
 */
export function documentsLeftWaiting(run: Pick<Run, "tasks">): Task[] {
  const byId = new Map(run.tasks.map((t) => [t.id, t]));
  const waiting = (t: Task) => t.status === "pending" && writesProseOnly(t.fileScope);
  return run.tasks.filter(
    (t) =>
      waiting(t) &&
      t.dependsOn.some((d) => byId.get(d)?.status !== "done") &&
      t.dependsOn.every((d) => {
        const dep = byId.get(d);
        return !!dep && (dep.status === "done" || dep.status === "failed" || (dep.status === "pending" && !waiting(dep)));
      }),
  );
}
