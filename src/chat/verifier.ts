import { toPlainText } from "../checks/terminalText";
import { planRequest } from "../coordinator/planner";
import { RunOutcome } from "../coordinator/orchestrator";
import { changedExportShape, droppedImports, importProblems, isTestPath, lostExports, moduleStyleOf, projectTestText } from "../changes/moduleStyle";
import { escapeRegExp } from "../context/outline";
import { OverlayFiles, pendingBase, pendingWithout } from "../changes/overlay";
import { WorkspaceSandbox } from "../tools/sandbox";
import { citedCode } from "../context/citations";
import { ScratchCopy } from "../changes/scratch";
import { TaskStore } from "../state/taskStore";
import { AcceptanceCheck, PendingChange, Run, Task } from "../state/types";
import { mentionsFile } from "./coverage";
import { ApproveCommand, CheckConfig, CheckResult, checkStatus, runAllChecks } from "../checks/runner";
import { CommandSink } from "../checks/commandTerminal";
import { detectChecks } from "../checks/detect";
import { Expectation, expectedOutput, printingFiles, ProgramRun, programFile, quotesSomething, unmetExpectations } from "../coordinator/expectedOutput";
import { BrokenCommand, Cause, causeLine, diagnose, Diagnosis, diagnosisNote, DraftFile, keptLine, namedPaths, patchedFile, RelatedFile } from "../coordinator/diagnose";
import { isCheckAutoApproved, isProtectedPath, isSecretPath, isSensitivePath } from "../tools/policy";
import { isKept, userRulesOf } from "../context/userRules";
import { safeFileName } from "../context/untrusted";
import { COMMAND_RISK, COMMAND_RISK_PLAIN, commandLeavesProject } from "../tools/commandGuard";
import { ConversationStore } from "./conversationStore";
import { mergeSameFileTasks, offTargetTasks } from "../coordinator/plan";
import { isReadOnlyPlan } from "./coordinatorChat";
import { commandEventData } from "../worker/worker";
import { draftsForReview, leftoverRename, renameLeftovers, renamesEverywhere } from "../coordinator/review";
import { filesMentioning } from "../context/outline";
import { conventionFilesOf, conventionsText } from "../skills/catalog";
import { commandOutputs, pathHints, pathsNotThere, writesDocumentsOnly } from "../coordinator/runFacts";
import { aboutOldFailures, AnswerCheck, checkAnswer, claimOf, factsOnlyVerification, fixUpNotes, fixUpRequest, MANUAL_REVIEW, asksForFix, renameChecks, stillUnknown, taskFacts, unmetVerification, Verification, VerifyContext, verifyRoundLimit, verifyRun, VerifyTask } from "../coordinator/verify";
import { behaviourDiffs, newCalls, newResults, PROBE_FILE, probeCalls, ProbeFile, probeScript, programDiffs, programVariants, parseProbeOutput, renamedCalls } from "../coordinator/probe";
import { unsourcedNumbers } from "../coordinator/sourced";
import { ACCEPTANCE_TIMEOUT_MS, AcceptanceRun, acceptanceRun, checkedProposals, checkOutput, doneWhenLines, fenced, partsLeftOut, Proposal, proposeAcceptance, runsCheckScript, uselessBefore } from "../coordinator/acceptance";
import { ChatHost, RunHooks } from "./host";
import { ChatSession } from "./session";
import { clip } from "./helpers";
import { FailedCommand, failedCommandsOf } from "./synthesis";
import { asksToFixFailures, failedBefore, failureLines, passedCount, splitFailures, withAssertNotes, withoutFolder } from "../checks/failures";
import { researchEntries, researchFindings, runScope, userMessagesOf, userRequestOf } from "./scope";
import { promises as fs } from "fs";
import * as path from "path";
import { normalizeWorkspacePath } from "../tools/paths";
import { DraftsNow, draftsLine, draftsOf, NO_DRAFTS } from "../changes/draftsNow";
import { COORDINATOR, REMEMBER_NOTE } from "./runApprovals";
import { codeNames, countedBySurvey, digest, digestChars, fittingPlaces } from "./survey";
import { roomLines, targetRoom } from "../coordinator/targets";

/** Whether a workspace-relative file exists. Never looks outside the workspace. */
async function fileExists(root: string, rel: string): Promise<boolean> {
  const p = normalizeWorkspacePath(rel);
  if (!p) return false;
  return fs.stat(path.join(root, p)).then((st) => st.isFile(), () => false);
}

/**
 * The coordinator verifying a request before it calls it done: the approved
 * checks on all drafts together, a judge call, and fix-up rounds in the same
 * run for what is left. After research, a check that the answer covers the
 * question.
 */
/** The places a task's text names in its files: code names (a path's own words left out) and "lines a-b". */
function placesOf(t: { title?: string; instructions?: string; fileScope: string[] }): { names: Set<string>; ranges: [number, number][] } {
  const text = `${t.title ?? ""}\n${t.instructions ?? ""}`;
  const pathWords = new Set(t.fileScope.flatMap((p) => p.split(/[/.]/)));
  const ranges = [...text.matchAll(/\blines?\s+(\d+)\s*(?:-|–|to|and)\s*(\d+)/gi)].map((m) => [Number(m[1]), Number(m[2])] as [number, number]).filter(([a, b]) => a <= b);
  // "Container.append" written plainly is a name too: its last part, as codeNames gives a name in backticks.
  const dotted = [...text.matchAll(/\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+\b/g)].map((m) => m[0].split(".").pop()!);
  return { names: new Set([...codeNames(text), ...dotted].filter((n) => n.length >= 3 && !pathWords.has(n))), ranges };
}

/**
 * Fix-up tasks that would only repeat a task of the run that failed because its sub-agent ran out of steps (after
 * its automatic retries): every file of the task's scope is a file of such a task, no draft of it is kept
 * (waiting or accepted), and it is about the same place. A scope with a pattern, or with any other file, is other
 * work and is not one of these.
 *
 * The same place: the fix-up task names no function, class or lines at all (the file again, from nothing), or it
 * names one that a spent task of that file names too, or lines that overlap its lines. Comparison attempt 4: after
 * "Split Container.append" (container.py lines 299-492) ran out of steps, the fix-up plans named four other
 * functions of container.py, three of them small (lines 494-517, 748-766, 265-322). All were left out as the
 * same task again, by the file's name alone, and the run ended with nothing changed there.
 */
export function repeatsSpentTask<T extends { title?: string; instructions?: string; fileScope: string[] }>(planned: T[], run: Pick<Run, "tasks" | "changes">): T[] {
  // A task its sub-agent gave up is spent like one out of steps: the same task again ends the same way.
  const spentTasks = run.tasks.filter((t) => t.status === "failed" && (t.outOfSteps || t.gaveUp));
  const spent = new Set(spentTasks.flatMap((t) => t.fileScope));
  if (!spent.size) return [];
  const kept = new Set((run.changes ?? []).filter((c) => c.status === "pending" || c.status === "accepted").map((c) => c.path));
  return planned.filter((t) => {
    if (!(t.fileScope.length > 0 && t.fileScope.every((f) => !/[*?[{]/.test(f) && spent.has(f) && !kept.has(f)))) return false;
    const mine = placesOf(t);
    if (!mine.names.size && !mine.ranges.length) return true;
    return spentTasks
      .filter((s) => s.fileScope.some((f) => t.fileScope.includes(f)))
      .some((s) => {
        const theirs = placesOf(s);
        return [...mine.names].some((n) => theirs.names.has(n)) || mine.ranges.some(([a, b]) => theirs.ranges.some(([c, d]) => a <= d && c <= b));
      });
  });
}

/** What each file a run changed held before the run's first change to it (new files are left out). */
export function beforeTheRun(changes: Pick<PendingChange, "path" | "original">[]): Map<string, string> {
  const out = new Map<string, string>();
  const seen = new Set<string>();
  for (const c of changes) {
    if (seen.has(c.path)) continue;
    seen.add(c.path);
    if (c.original !== null) out.set(c.path, c.original);
  }
  return out;
}

/** A command that fails on one state of the drafts in ways it did not on another: the failure lines that are new, and the tests that passed (then, now) where both are counted. */
export interface FailsMore {
  name: string;
  lines: string[];
  passed?: [before: number, now: number];
}

/**
 * Which commands clearly fail more on one state of the drafts than on another (`ref`). A command does when it
 * passed there and fails here. When it failed there too: when fewer tests pass here than there (passedCount; a run
 * that prints no count where the other printed one got as far as none), or, with as many passing or nothing
 * counted, when every failure it printed there is still printed here and new ones are. A run that fixed one failure
 * and brought another is not clearly worse, and neither is one that got further than the other (it counts passing
 * tests where the other printed no count): comparison attempt 5 shows why the lines alone cannot say (passedCount).
 *
 * Undefined when nothing can be said: a command that did not run to an end in either state (not approved, timed
 * out, its program missing) gives no answer, and nothing is decided on part of the commands.
 */
export function failsMoreThan(now: CheckResult[], ref: CheckResult[]): FailsMore[] | undefined {
  const ended = (r: CheckResult | undefined): r is CheckResult => !!r && !r.skipped && !r.timedOut && !r.notFound;
  if (!now.length) return undefined;
  const out: FailsMore[] = [];
  for (const n of now) {
    const r = ref.find((x) => x.name === n.name);
    if (!ended(n) || !ended(r)) return undefined;
    if (n.passed) continue;
    const text = n.compare ?? n.output;
    const added = splitFailures(text, r).added;
    if (r.passed) {
      out.push({ name: n.name, lines: added });
      continue;
    }
    // Every failure of the other run is still here, and there are new ones.
    const strictlyMore = added.length > 0 && splitFailures(r.compare ?? r.output, { passed: false, output: text }).added.length === 0;
    const then = passedCount(r.compare ?? r.output);
    const here = passedCount(text);
    if (then !== undefined ? (here ?? 0) < then || ((here ?? 0) === then && strictlyMore) : here === undefined && strictlyMore) {
      out.push({ name: n.name, lines: added, ...(then !== undefined ? { passed: [then, here ?? 0] as [number, number] } : {}) });
    }
  }
  return out;
}

/**
 * Which commands no longer get one test to pass on one state of the drafts where some passed on another (`ref`),
 * by the runner's own count (passedCount): the project cannot be loaded, or every test fails. A run that prints no
 * count where the other counted passing tests got as far as none. This is narrower than failsMoreThan on purpose:
 * a draft that makes a test fail on a comparison of values can be the change the user asked for under a test that
 * still pins the old value, and with such a draft the other tests still pass. Nothing where the other run counted
 * no passing test (a runner that counts nothing cannot tell the two apart).
 *
 * Undefined when a command did not run to an end in either state, as in failsMoreThan.
 */
export function passesNoTestWhere(now: CheckResult[], ref: CheckResult[]): FailsMore[] | undefined {
  const ended = (r: CheckResult | undefined): r is CheckResult => !!r && !r.skipped && !r.timedOut && !r.notFound;
  if (!now.length) return undefined;
  const out: FailsMore[] = [];
  for (const n of now) {
    const r = ref.find((x) => x.name === n.name);
    if (!ended(n) || !ended(r)) return undefined;
    if (n.passed) continue;
    const text = n.compare ?? n.output;
    const then = passedCount(r.compare ?? r.output);
    if (then && !passedCount(text)) out.push({ name: n.name, lines: splitFailures(text, r).added, passed: [then, 0] });
  }
  return out;
}

/**
 * The sets of tasks whose waiting drafts are tried without, one after the other, each holding the ones before it.
 * For the fix-up rounds: first their tasks whose result no review accepted (`refused`), then round by round from
 * the newest back to the first; a refused draft of an older round is tried before a newer round's accepted drafts,
 * which worked in the copy it was in. `oneByOne` are tasks tried one at a time, in the order given, after the
 * refused fix-up tasks and before the rounds (used alone for the drafts no review accepted, the newest first).
 * Only tasks with a draft that waits, or one under a draft that waits. The last set is every such task.
 */
export function takeBackSteps(changes: PendingChange[] | undefined, fixUps: ReadonlySet<string>[], refused: ReadonlySet<string>, oneByOne: readonly string[] = []): Set<string>[] {
  const drafted = new Set<string>();
  for (const c of changes ?? []) {
    if (c.status !== "pending") continue;
    for (let d: PendingChange | undefined = c; d; d = d.under) drafted.add(d.taskId);
  }
  const rounds = [...fixUps].reverse().map((round) => [...round].filter((id) => drafted.has(id)));
  const steps: Set<string>[] = [];
  const gone = new Set<string>();
  for (const part of [rounds.flat().filter((id) => refused.has(id)), ...oneByOne.filter((id) => drafted.has(id)).map((id) => [id]), ...rounds]) {
    const more = part.filter((id) => !gone.has(id));
    if (!more.length) continue;
    for (const id of more) gone.add(id);
    steps.push(new Set(gone));
  }
  return steps;
}

/**
 * Run 41, new-module-used: src/index.js printed "21.0 °C °C", verification said in all three rounds that "Use it in
 * src/index.js to print the target" was not met, and three fix-ups ("Fix extra space in temperature output") never
 * removed the second " °C". No diagnosis ran, since no command failed. A part not met that names a program that ran
 * is now evidence for the investigator like a failing command: the part, and what the program printed with the drafts
 * and without them. Passing says nothing here, so no fix is tried on a copy (printsWrong).
 */
export function programPartsUnmet(missing: string[], runs: ProgramRun[]): BrokenCommand[] {
  const out: BrokenCommand[] = [];
  for (const r of runs) {
    const file = programFile(r.line);
    if (!file) continue;
    const parts = missing.filter((m) => /^Not (?:as asked|shown):/.test(m) && mentionsFile(m, file, runs.map((x) => programFile(x.line) ?? "")));
    if (!parts.length) continue;
    out.push({ line: r.line, output: `Verification found this part of the user's request not met:\n${parts.slice(0, 2).join("\n")}\n\nWith the changes it printed:\n${r.now}`, before: r.before, printsWrong: true });
  }
  return out.slice(0, 2);
}

/**
 * What the run changed in each file: its newest draft that is not rejected, compared with what the file held before
 * the run's first change of it. Run 34, same-file-parallel: the first task's draft (with toFahrenheit) was accepted
 * during the run, so the second task's draft had that as its original, and verification saw only a one-line rename
 * as "all drafts of the run": the new functions were not new to it, and no rule looked at them.
 */
export function wholeRun(changes: PendingChange[]): Map<string, PendingChange> {
  const first = new Map<string, string | null>();
  const newest = new Map<string, PendingChange>();
  for (const c of changes) {
    if (!first.has(c.path)) first.set(c.path, c.original);
    if (c.status !== "rejected" && c.status !== "reverted") newest.set(c.path, c);
  }
  return new Map([...newest].map(([path, c]) => [path, { ...c, original: first.get(path) ?? null }]));
}

/** The last lines a command printed, as plain text. */
export function outputTail(output: string, lines = 12): string {
  return toPlainText(output).trim().split("\n").slice(-lines).join("\n").slice(0, 800);
}

/** What programs printed on all drafts together, for the "how it was verified" line the user and the final reply see. */
export function printedEvidence(outputs: { line: string; now: string }[] | undefined): string {
  return (outputs ?? [])
    .slice(0, 2)
    .map((p) => ` With the drafts, \`${p.line.replace(/\s+/g, " ").slice(0, 80)}\` printed: ${JSON.stringify(p.now.slice(0, 300))}.`)
    .join("");
}

/**
 * Whether a command's output says the command line itself is wrong: an unknown option, a usage message, a path
 * given where a module name goes, a program that is not installed. Such a failure is not the drafts' doing.
 */
export function misusedCommand(output: string): boolean {
  const t = toPlainText(output);
  return (
    /\berror: unrecognized arguments?\b|\bunknown (?:option|flag|argument)\b|\bunrecognized option\b|^usage: /im.test(t) ||
    /\bNo module named '[^']*[\\/][^']*'/.test(t) ||
    /\bcommand not found\b|\bis not recognized as an internal or external command\b|No module named (?:pytest|unittest)\b/.test(t)
  );
}

/**
 * Runs commands on a copy of the project. What they print reads as it would in the project: the copy's own folder is
 * taken out of every path (withoutFolder), so two copies print the same failure the same way and no prompt or chat
 * entry names a folder that is gone a moment later.
 */
export async function runOnCopy(checks: CheckConfig[], copy: () => Promise<string>, signal?: AbortSignal, approve?: ApproveCommand, terminal?: CommandSink): Promise<CheckResult[]> {
  let folder: string | undefined;
  const results = await runAllChecks(checks, async () => (folder = await copy()), signal, approve, terminal);
  // What two runs are compared by (`compare`, the longer end of a long output) reads the same way, or a finding with
  // a path in it would look new in every copy.
  return folder ? results.map((r) => ({ ...r, output: withoutFolder(r.output, folder), ...(r.compare !== undefined ? { compare: withoutFolder(r.compare, folder) } : {}) })) : results;
}

/** The sub-agents' failed commands, plus each program the drafts are part of that is not among them (run 16). */
export function withEntryPoints(failed: FailedCommand[], programs: string[], testCommand?: string): FailedCommand[] {
  // The programs go first: only the first few commands are run again, and the program is the one that shows the request working.
  // Then the project's own test suite (Oskar, 2026-11-26: the coordinator runs the complete test suite when the software was
  // modified), so it runs on all drafts together and without them even when no sub-agent ran it and no check is saved.
  const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
  // Run 32: a sub-agent's made-up `npm test -- --testMatch 'average of three'` was a second "broken" command next to
  // `npm test`; the test command with arguments added is the same suite, run once as the project's own command.
  if (testCommand) failed = failed.filter((f) => !(f.line.replace(/\s+/g, " ").trim().startsWith(`${testCommand.replace(/\s+/g, " ").trim()} `)));
  const extra = [...programs.slice(0, 2), ...(testCommand ? [testCommand] : [])];
  const added = extra.filter((line, i) => !failed.some((f) => same(f.line, line)) && extra.findIndex((x) => same(x, line)) === i);
  return [...added.map((line) => ({ line, output: "" })), ...failed];
}

/**
 * When the user asked to fix a failure, a command that still fails the way it did before is missing work, not an old
 * problem. It is marked as failing the way it did before (`asBefore`), so nobody is told the drafts caused it.
 *
 * Not a command whose own invocation is wrong. Run 57, python-project: a sub-agent ran `python3 -m unittest
 * tests/test_calc.py`, a path that is not in the project; it failed the same way with and without the drafts, the
 * request was a fix, and "Make it pass again: it fails with the drafts and not without them" was the one thing left
 * over right work whose real check passed. Such a command fails whatever the code does, so it says nothing about the fix.
 */
export function fixIsTheRequest<T extends Pick<VerifyContext, "failedCommands" | "preexistingFailures" | "uncomparedFailures">>(compared: T, said: string): T {
  if (!asksToFixFailures(said) || !compared.preexistingFailures?.length) return compared;
  const real = compared.preexistingFailures.filter((f) => !misusedCommand(f.output));
  if (!real.length) return compared;
  return { ...compared, failedCommands: [...(compared.failedCommands ?? []), ...real.map((f) => ({ ...f, asBefore: true }))], preexistingFailures: compared.preexistingFailures.filter((f) => misusedCommand(f.output)) };
}

/**
 * A path that can be put after `node ` as it is: letters, digits, `_`, `.`, `/`
 * and `-` only, not starting with `-` or `/`, no `..`, ending in .js/.cjs/.mjs.
 * Gemini audit MED-1: a drafted file or package.json "main" named
 * "--import=./x.mjs" or "a.js; curl …" became node flags or a shell command.
 */
export function isSafeScriptPath(p: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:c|m)?js$/.test(p) && !p.split("/").includes("..") && !p.includes("//");
}

/** The same command line, whatever the spacing. */
const sameLine = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/**
 * The acceptance checks that still fail, with what each printed: two verifications in a row with the same value
 * mean a fix-up round changed nothing a check can see.
 */
export function unmetSignature(v: Pick<Verification, "acceptance">): string {
  return (v.acceptance ?? [])
    .filter((a) => !a.passed)
    .map((a) => `${a.id}:${a.output.replace(/\s+/g, " ").trim()}`)
    .join("\n");
}


/**
 * Why a diagnosed one-line fix is not tried in this file, or undefined when it may be. Third audit of 0.7.0
 * (Gemini), F-01: the trial patched any file the failing output named, so a line the model wrote could stand in
 * package.json or a test set-up file and run, though a sub-agent's write there is asked about first; and it could
 * stand in a file the user said to leave alone.
 */
export function fixTrialBarred(file: string, rules: { keep: string[]; only: string[]; sensitiveFiles: boolean }): string | undefined {
  if (isSecretPath(file) || isProtectedPath(file)) return "the file is protected";
  if (isSensitivePath(file) && !rules.sensitiveFiles) return "changes to it need your approval (it can run code or change how the project builds)";
  if (rules.keep.length && isKept(file, rules.keep)) return "you said not to change it";
  if (rules.only.length && !isKept(file, rules.only)) return "you named the only files to change, and it is not one of them";
  return undefined;
}

/**
 * The drafts a probe runs on, with the probe's own script counted in what a remembered approval is for: the script
 * is written from the drafts and the project's texts, so it can differ between rounds while the drafts stay.
 */
export function withProbeScript(drafts: DraftsNow, script: string): DraftsNow {
  return { ...drafts, fingerprint: draftsOf(new Map([["drafts", drafts.fingerprint], ["probe", script]])).fingerprint };
}

/** What a fix-trial card shows of the patch: the file, the line that goes, the line that comes. Each cut to stay readable. */
export function fixTrialPreview(file: string, c: Cause): string {
  const one = (t: string) => safeFileName(t.trim()).slice(0, 2000);
  return `${safeFileName(file)}\n- ${one(c.quote.replace(/^[+-]\s?/, ""))}\n+ ${one(c.line ?? "")}`;
}

export class Verifier {
  private readonly host: ChatHost;
  private readonly tasks: TaskStore;
  private readonly conversations: ConversationStore;

  constructor(
    private readonly s: ChatSession
  ) {
    this.host = s.host;
    this.tasks = s.tasks;
    this.conversations = s.conversations;
  }

  /** Does the combined answer cover the question? Undefined when the check itself failed; the answer is then sent as it is. */
  async checkResearchAnswer(workspaceRoot: string, question: string, answer: string, signal: AbortSignal): Promise<AnswerCheck | undefined> {
    try {
      let res = await checkAnswer(this.s.verifierProvider(workspaceRoot), question, answer, { signal });
      // An answer that names what it does not know is not complete, whatever the check says: researchers go after it.
      const unknown = res.answered ? stillUnknown(answer) : [];
      if (unknown.length) res = { answered: false, missing: unknown, thought: res.thought };
      this.host.log("info", `Checked the research answer: ${res.answered ? "it answers the question" : res.missing.length ? `still open: ${res.missing.join(" | ")}` : "not confirmed, nothing named (manual review required)"}.`);
      return res;
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `Could not check the research answer: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * The coordinator keeps going until it can verify the request is done.
   * After the sub-agents finish, it runs the approved checks on all drafts
   * together and reads the drafts against the request. If something is left,
   * it plans fix-up tasks for exactly that, runs them in the same run (so
   * they build on the drafts), and verifies again, at most
   * as many times as the oversight level allows. Every write and command still
   * needs the same approval as before, and drafts stay pending.
   */
  async verifyUntilDone(
    conversationId: string,
    workspaceRoot: string,
    runId: string,
    hooks: RunHooks,
    first: RunOutcome,
  ): Promise<{ outcome: RunOutcome; verification?: Verification }> {
    const limits = this.host.delegationLimits();
    if (!limits.verify) return { outcome: first };
    const maxRounds = verifyRoundLimit(limits.verifyRounds);
    let outcome = first;
    let verification: Verification | undefined;
    // Tasks of the latest round: one of them not finishing means the request is not done.
    let latest = new Set((await this.tasks.load(runId)).tasks.map((t) => t.id));
    // The tasks of each round so far: the plan's own first, then each fix-up round's.
    const rounds: Set<string>[] = [latest];
    let unmetBefore = "";
    for (let round = 0; ; round++) {
      if (this.s.stopping) return { outcome, verification };
      const abort = new AbortController();
      this.s.abort = abort;
      this.s.runningRunId = undefined;
      try {
        // A run must not end on drafts that broke the project's tests: fix-up rounds' drafts with which they fail more
        // than before those rounds, and drafts no review accepted with which no test passes (takeBackWhatBrokeTheTests).
        // When no round can follow this verification, that is looked at first, so the verification reads what is
        // left. Where the run turns out to end here for another reason, it is looked at then, and if drafts were
        // taken back the work is verified once more, so that what is said last is about the drafts that are left.
        // With no fix-up round run and no draft that a review did not accept, nothing is run for it.
        let compared = false;
        const takeBack = () => {
          compared = true;
          return this.takeBackWhatBrokeTheTests(conversationId, workspaceRoot, runId, hooks.checks, rounds, abort.signal);
        };
        const endsOnFewerDrafts = async (): Promise<boolean> => {
          if (compared || !(await takeBack())) return false;
          verification = await this.verifyOnce(conversationId, workspaceRoot, runId, hooks.checks, latest, round, abort.signal);
          return true;
        };
        if (round >= maxRounds || this.s.budget.exhausted(runId)) await takeBack();
        verification = await this.verifyOnce(conversationId, workspaceRoot, runId, hooks.checks, latest, round, abort.signal);
        if (verification.verified) return { outcome, verification };
        // Nothing specific to fix: no fix-up tasks are invented, the user reviews the work.
        if (verification.manualReview && verification.missing.length === 0) {
          await endsOnFewerDrafts();
          return { outcome, verification };
        }
        // Runs 51 and 53: a check that no right code could pass (assert.property, a pattern no UUID matches) took
        // the sub-agent's fix rounds, then a fix-up task and its fix rounds, until the scenario's hour was gone, and
        // the code was bent toward the check on the way. Over runs 49 to 51, whenever a review accepted the drafts
        // while a check stayed unmet, the check was the wrong one. When the only thing against "done" is a check the
        // sub-agents already spent their fix rounds on, and a review accepted the drafts, nobody is sent back for it
        // again. Not verified, and it says so.
        if (verification.onlySpentChecks) {
          if (await endsOnFewerDrafts()) return { outcome, verification };
          const unmet = (verification.acceptance ?? []).filter((a) => !a.passed);
          const still = `${unmet.map((a) => `check ${a.id}`).join(" and ")} still fail${unmet.length === 1 ? "s" : ""}`;
          await this.s.append(conversationId, {
            author: "coordinator",
            runId,
            tone: "warning",
            tag: "not verified",
            text: `${still[0]!.toUpperCase()}${still.slice(1)} after the sub-agent's own fix rounds, and the review of the drafts accepted them, so I am not sending sub-agents back for ${unmet.length === 1 ? "it" : "them"}. Either the work does not do what the check asks, or the check asks for something your request did not: I wrote the checks from your request, and they can be wrong. The drafts are kept as they are. What each check runs is under "Done when" above.`,
          });
          return { outcome, verification };
        }
        // A check is a model's reading of the request and can be wrong. When the checks fail exactly as they did
        // before the last fix-up round, no further round is started: the drafts stay, and the user judges the check.
        const unmetNow = unmetSignature(verification);
        if (round > 0 && unmetNow && unmetNow === unmetBefore) {
          if (await endsOnFewerDrafts()) return { outcome, verification };
          const unmet = (verification.acceptance ?? []).filter((a) => !a.passed);
          const still = `${unmet.map((a) => `check ${a.id}`).join(" and ")} still fail${unmet.length === 1 ? "s" : ""}`;
          await this.s.append(conversationId, {
            author: "coordinator",
            runId,
            tone: "warning",
            tag: "not verified",
            text: `After the last fix-up, ${still} exactly as before, so I am not sending sub-agents back again. Either the work does not do what the check asks, or the check asks for something your request did not: I wrote the checks from your request, and they can be wrong. The drafts are kept as they are. What each check runs is under "Done when" above.`,
          });
          return { outcome, verification };
        }
        unmetBefore = unmetNow;
        if (round >= maxRounds) {
          await this.s.append(conversationId, {
            author: "coordinator",
            runId,
            tone: "warning",
            tag: "not verified",
            text: maxRounds
              ? `I sent sub-agents back ${maxRounds} time(s) and still cannot verify that the request is done, so I stopped here. Tell me how to go on, or set agentic.delegation.oversight to "thorough" to allow more rounds.`
              : "Fix-up rounds are off at this oversight level, so I did not send sub-agents back for what is left.",
          });
          return { outcome, verification };
        }
        if (verification.missing.length === 0) {
          await endsOnFewerDrafts();
          return { outcome, verification };
        }
        if (this.s.budget.exhausted(runId)) {
          if (await endsOnFewerDrafts()) return { outcome, verification };
          await this.s.append(conversationId, {
            author: "coordinator",
            runId,
            tone: "warning",
            tag: "not verified",
            text: "This run used its model-call limit (agentic.delegation.maxModelCallsPerRun), so I did not send sub-agents back for what is left. Raise the limit or tell me how to go on.",
          });
          return { outcome, verification };
        }
        const added = await this.planFixUp(conversationId, workspaceRoot, runId, verification, round + 1, abort.signal);
        if (added.length === 0) {
          await endsOnFewerDrafts();
          return { outcome, verification };
        }
        latest = new Set(added.map((t) => t.id));
        rounds.push(latest);
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          tag: `fix-up ${round + 1} of ${maxRounds}`,
          text: `The work is not done yet, so I am sending ${added.length} sub-agent(s) back for what is left: ${added.map((t) => `"${t.title}"`).join(", ")}. They start from the drafts already made, and you still review every change.`,
        });
      } catch (err) {
        if (abort.signal.aborted || this.s.stopping) return { outcome, verification };
        throw err;
      } finally {
        if (this.s.abort === abort) this.s.abort = undefined;
      }
      this.s.busy = `Sub-agents are working on what is left (fix-up round ${round + 1})…`;
      this.s.runningRunId = runId;
      this.s.changed();
      outcome = (await this.host.runPlan(runId, hooks)) ?? outcome;
      await this.s.settle();
    }
  }

  /** One verification: the checks on all drafts together, then one model call. The result is shown in the chat. */
  async verifyOnce(
    conversationId: string,
    workspaceRoot: string,
    runId: string,
    checks: CheckConfig[],
    latest: ReadonlySet<string>,
    round: number,
    signal: AbortSignal,
  ): Promise<Verification> {
    this.s.busy = "Coordinator is verifying the work…";
    this.s.changed();
    const doneWhen = ((await this.tasks.load(runId)).acceptance ?? []).length;
    await this.s.append(conversationId, {
      author: "coordinator",
      runId,
      tag: "verifying",
      text: checks.length + doneWhen
        ? `Verifying the work before I call it done: running ${[doneWhen ? `${doneWhen} check(s) written from your request` : "", checks.length ? `${checks.length} check(s) of the project` : ""].filter(Boolean).join(" and ")} on a copy of the project with all drafts together, then reading the drafts against your request.`
        : "Verifying the work before I call it done: reading the drafts against your request. No checks are set up for this project, so nothing is run.",
    });
    const c = await this.conversations.load(conversationId);
    const results = await this.runVerifyChecks(conversationId, workspaceRoot, runId, checks, signal, userMessagesOf(runScope(c.entries, runId)).join("\n"));
    signal.throwIfAborted();
    const ranChecks = await this.runAcceptance(conversationId, workspaceRoot, runId, signal);
    signal.throwIfAborted();
    const run = await this.tasks.load(runId);
    // The latest review of each task: one that ended "not accepted" (sent back as often as allowed) holds "done".
    const reviews = new Map<string, string>();
    // And the tasks whose latest review accepted the result.
    const accepted = new Set<string>();
    const events = await this.tasks.readLog(runId).catch(() => []);
    for (const e of events) {
      if (e.type !== "coordinator_review" || !e.taskId) continue;
      if (e.message === "not_accepted") reviews.set(e.taskId, typeof e.data?.feedback === "string" ? e.data.feedback : "");
      else reviews.delete(e.taskId);
      if (e.message === "accept") accepted.add(e.taskId);
      else accepted.delete(e.taskId);
    }
    // Tasks none of whose drafts is left because the project's tests failed with them where the run ended (takeBackWhatBrokeTheTests).
    const kept = new Set((run.changes ?? []).filter((ch) => ch.status !== "rejected" && ch.status !== "reverted").flatMap((ch) => [ch.taskId, ...(ch.combinedWith ?? [])]));
    const takenBack = new Set((run.changes ?? []).filter((ch) => ch.setAside === "tests_failed" && !kept.has(ch.taskId)).map((ch) => ch.taskId));
    const tasks: VerifyTask[] = run.tasks.map((t) => {
      const notStarted = t.status === "pending";
      return {
        title: t.title,
        status: notStarted ? "did not start" : t.status.replace("_", " "),
        summary: t.summary ?? (t.error ? `No report: ${t.error}` : ""),
        facts: taskFacts(t.id, run.changes ?? [], events),
        unfinished:
          latest.has(t.id) && t.status !== "done"
            ? notStarted
              ? "a task it depends on did not finish"
              : (t.error ?? t.status)
            : takenBack.has(t.id)
              ? "its drafts were taken back, because the project's tests failed with them in ways they do not fail without them"
              : undefined,
        ...(t.fileScope.length ? { scope: t.fileScope } : {}),
        // Run 8 left this out for tasks that changed nothing (a fix-up for a file that did not exist); such
        // fix-ups are now dropped before they run. Run 10: the only task never wrote its file, its review said
        // so twice, and verification still called the request done. A task not accepted holds "done" either way.
        notAccepted: latest.has(t.id) ? reviews.get(t.id) : undefined,
        ...(accepted.has(t.id) ? { accepted: true } : {}),
        files: [...new Set((run.changes ?? []).filter((ch) => (ch.taskId === t.id || (ch.combinedWith ?? []).includes(t.id)) && ch.status !== "rejected" && ch.status !== "reverted").map((ch) => ch.path))],
      };
    });
    // The newest draft of each file that is not rejected (what the user would get), against the file before the run.
    const newest = wholeRun(run.changes ?? []);
    const said = userMessagesOf(runScope(c.entries, runId)).join("\n");
    const catalog = await this.host.skills?.(workspaceRoot).catch(() => undefined);
    // What the code does differently with the drafts, found by calling it (coordinator/probe.ts), and the numbers
    // the drafts add from nowhere (coordinator/sourced.ts). Runs 57 and 58: six wrong results passed a reading.
    // What the request's own commands printed is a source for a number too: a results file that quotes the tests'
    // real summary line is not making the count up, and one whose count no command printed is.
    const printed = [...commandOutputs(events), ...results.filter((r) => !r.skipped).map((r) => r.output), ...ranChecks.map((a) => a.output ?? "")].filter((t) => t.trim());
    const probed = await this.behaviourOf(conversationId, workspaceRoot, runId, run, newest, said, signal, printed);
    // A passing check that asks a renamed function for a new value asked for what a rename does not change (run 64,
    // rename-everywhere): it is set aside for this round and the ones after, and its part is read only.
    const acceptance = renameChecks(ranChecks, probed.behaviour);
    const setAside = acceptance.filter((a, i) => a.unusable && !ranChecks[i]?.unusable);
    if (setAside.length) {
      this.host.log("info", `${setAside.length === 1 ? "A check" : `${setAside.length} checks`} written from the request cannot be used: ${setAside.map((a) => `check ${a.id} ${a.unusable}`).join("; ")}.`);
      await this.tasks.setAcceptance(runId, (run.acceptance ?? []).filter((a) => !setAside.some((x) => x.id === a.id)), [...(run.acceptanceLeftOut ?? []), ...setAside.map((a) => ({ what: a.what, why: a.unusable! }))]);
    }
    const ctx = {
      userMessages: userMessagesOf(runScope(c.entries, runId)),
      request: run.request,
      tasks,
      drafts: draftsForReview([...newest.values()], undefined, await moduleStyleOf(workspaceRoot), await this.testText(workspaceRoot, run.changes ?? []), said, [...(await this.renameLeftovers(workspaceRoot, run.changes ?? [], said, newest)), ...(await this.importProblems(workspaceRoot, run.changes ?? [], newest)), ...lostExports([...newest.values()], said), ...changedExportShape([...newest.values()], said), ...droppedImports([...newest.values()])], await this.pathHints(workspaceRoot, newest)),
      checks: results,
      round,
      ...([...newest.keys()].some((f) => !writesDocumentsOnly([f])) && [...newest.keys()].some((f) => writesDocumentsOnly([f])) ? { documents: [...newest.keys()].filter((f) => writesDocumentsOnly([f])) } : {}),
      fileTree: await this.host.fileTree(workspaceRoot, signal).catch(() => undefined),
      findings: researchFindings(runScope(c.entries, runId)),
      findingsCode: await this.findingsCode(workspaceRoot, researchEntries(runScope(c.entries, runId)).map((e) => e.text).join("\n")),
      conventions: conventionsText(catalog),
      ...(await this.unchanged(workspaceRoot, newest, said)),
      // The acceptance checks are judged by their own runs above. Their script files exist only in those copies, so
      // run anywhere else they would fail on a missing file. The same holds for any other command a sub-agent ran
      // on a check's script (run 54, project-skill-untrusted: `node .agentic-check-1.cjs && node .agentic,2.cjs`,
      // a slip of the keyboard, failed on the missing script in both copies and was counted against the drafts).
      // Every command that failed during the run, as the chat shows it: where a fix request's failure is seen
      // (fixOfFailure). A sub-agent's `node test.js` before its edits names the value the failing test wants.
      failedOutputs: runScope(c.entries, runId).filter((e) => e.kind === "command" && e.command && e.tone === "warning").map((e) => e.command!.output.slice(-1500)),
      ...fixIsTheRequest(await this.compareWithProject(conversationId, workspaceRoot, runId, withEntryPoints(failedCommandsOf(runScope(c.entries, runId)).filter((f) => !runsCheckScript(f.line) && !(run.acceptance ?? []).some((a) => sameLine(a.command, f.line))), await this.entryPoints(workspaceRoot, run.changes ?? [], newest, said), checks.length || !newest.size ? undefined : await this.testCommand(workspaceRoot)), checks, signal), said),
      ...(acceptance.length ? { acceptance } : {}),
      ...probed,
      // What the checks that ran say nothing about: a drafted file none of the passing ones is about, and a check
      // that was written for the request and could not be used. A result with either is not verified as a whole.
      ...(acceptance.length ? { unchecked: [...newest.keys()].filter((path) => !acceptance.some((a) => a.passed && !a.unusable && a.files.includes(path))), leftOut: [...(run.acceptanceLeftOut ?? []), ...acceptance.filter((a) => a.unusable).map((a) => ({ what: a.what, why: a.unusable! }))] } : {}),
      // And the project's trusted conventions, which the drafts have to follow and no check written from the user's
      // words is about (run 49, project-skill-trusted).
      ...(acceptance.length && newest.size ? { conventionFiles: conventionFilesOf(catalog) } : {}),
    };
    let v: Verification;
    if (acceptance.some((a) => !a.passed)) {
      // A check written from the request fails on the drafts: not done, by rule, and nobody is asked to read.
      v = unmetVerification(ctx);
    } else {
      try {
        // Counted against the run's model-call budget, like every other coordinator call about its sub-agents.
        v = await verifyRun(this.s.verifierProvider(workspaceRoot, runId), ctx, { signal });
      } catch (err) {
        if (signal.aborted) throw err;
        this.host.log("warn", `The coordinator could not verify the run: ${(err as Error).message}`);
        v = factsOnlyVerification(ctx, "the model call failed");
      }
    }
    // By rule, not from the model: the final reply then has the real output in front of it.
    v = { ...v, evidence: `${v.evidence}${printedEvidence(ctx.programOutputs)}` };
    // What the drafts broke, with the output with and without them: the diagnosis before a fix-up works from this.
    const broken: BrokenCommand[] = [
      // With what the check runs, since its command line names only a file the diagnosis cannot read. A check that
      // must print something does not show a fix by passing or failing, so no fix is tried for it.
      ...acceptance.filter((a) => !a.passed).map((a) => ({ line: a.command, output: `${a.code ? `The check's script:\n${a.code.trim()}\n\n` : ""}${a.prints ? `Its output must contain: ${a.prints}\n` : ""}Its output with all drafts:\n${a.output}`, before: a.before, ...(a.prints ? { printsWrong: true } : {}) })),
      ...(ctx.failedCommands ?? []).map((f) => ({ line: f.line, output: f.output, before: f.before })),
      ...results.filter((r) => !r.passed && !r.skipped && r.failedBefore === "new").map((r) => ({ line: checks.find((k) => k.name === r.name)?.command ?? r.name, output: r.output })),
    ];
    // What the user's words say the program prints, checked by code against what it printed with the drafts.
    for (const { expectation: e, run } of unmetExpectations(await this.expectations(workspaceRoot, runId, said, ctx.programRuns, signal), ctx.programRuns ?? [])) {
      const note = `Checked by rule: \`${e.command}\` should print ${JSON.stringify(e.shows)} (from your request), but with the drafts it printed: ${run.now.replace(/\s+/g, " ").trim().slice(0, 200)}`;
      v = { ...v, verified: false, missing: [...v.missing, `Make \`${e.command}\` print ${JSON.stringify(e.shows)} as the user asked; with the drafts it printed: ${run.now.replace(/\s+/g, " ").trim().slice(0, 160)}`], adjusted: v.adjusted ? `${v.adjusted} ${note}` : note };
      broken.push({ line: e.command, output: `It should print ${JSON.stringify(e.shows)} (from the user's request), and it printed:\n${run.now}`, before: run.before, printsWrong: true });
    }
    if (!v.verified && !broken.length) broken.push(...programPartsUnmet(v.missing, ctx.programRuns ?? []));
    if (!v.verified && broken.length) v = { ...v, broken };
    signal.throwIfAborted();
    // What may be said about the work is decided in one place (claimOf): "verified" is for what a program showed.
    const claim = claimOf(v);
    this.host.log("info", `Verification ${round + 1}: ${claim.level.replace("_", " ")}${claim.level === "partly_verified" ? ` (no check was run for ${[...(v.unchecked ?? []), ...(v.leftOut ?? []).map((d) => `"${d.what}"`), ...(v.conventionFiles ?? []).map((f) => `the conventions in ${f}`)].join(", ")})` : ""}.${v.adjusted ? ` ${v.adjusted}` : ""}`);
    const left = v.missing.length ? `\n\nStill left:\n${v.missing.map((m) => `- ${m}`).join("\n")}` : "";
    await this.s.append(conversationId, {
      author: "coordinator",
      runId,
      tag: claim.tag,
      tone: v.verified ? "success" : "warning",
      text: `${claim.lead} ${v.evidence}${v.summary ? ` ${v.summary}` : ""}${left}${v.manualReview && !v.missing.length ? `\n\n${MANUAL_REVIEW}` : ""}`,
      thought: v.thought,
      thinking: clip(v.thinking),
    });
    return v;
  }

  /**
   * "Done when": before the sub-agents start, one model call turns the user's words into at most three checks, and
   * the extension runs each on a copy of the project as it is. Only a check that fails there for a reason the work
   * can change is kept (coordinator/acceptance.ts). The kept checks are shown to the user, are the exit condition of
   * the sub-agents whose files they are about, and run on all drafts together at verification.
   *
   * A check is a command: it needs "Run commands" on, or the user's yes on a card that shows what it runs. The yes
   * holds for the rest of the run, since the same check runs again on the drafts.
   */
  async prepareAcceptance(conversationId: string, workspaceRoot: string, runId: string, checks: CheckConfig[], signal: AbortSignal): Promise<void> {
    try {
      await this.writeAcceptance(conversationId, workspaceRoot, runId, checks, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      // The run goes on without checks, and its result is then checked by reading.
      this.host.log("warn", `Could not prepare the checks for the request: ${(err as Error).message}`);
    }
  }

  private async writeAcceptance(conversationId: string, workspaceRoot: string, runId: string, checks: CheckConfig[], signal: AbortSignal): Promise<void> {
    const limits = this.host.delegationLimits();
    if (!limits.verify || !limits.acceptance) return;
    const run = await this.tasks.load(runId);
    // Written before any work, or not at all: a run that already has drafts has no "before" for a check to fail on.
    if (run.acceptance !== undefined || (run.changes ?? []).length || this.s.budget.exhausted(runId)) return;
    const root = await this.host.openFolder(workspaceRoot);
    const words = userRequestOf(run, (await this.conversations.load(conversationId)).entries);
    if (!root || !words) return;
    this.s.busy = "Coordinator is writing checks that show when the request is done…";
    this.s.changed();
    const project = await WorkspaceSandbox.create(workspaceRoot);
    const files = (await project.listFiles("**", 2000).catch(() => [] as string[])).filter((f) => !f.includes("node_modules/"));
    const planned = [...new Set(run.tasks.flatMap((t) => t.fileScope).filter((f) => !/[*?[\]{}]/.test(f)))];
    const test = await this.testCommand(workspaceRoot);
    const commands = [...new Set([...checks.map((k) => k.command), ...(test ? [test] : [])])];
    // The files the request is about, as they are: the names they export are what a check has to load.
    const texts: string[] = [];
    for (const f of [...new Set([...files.filter((x) => mentionsFile(words, x, files)), ...planned.filter((x) => files.includes(x))])].slice(0, 3)) {
      const text = await project.readFile(f, 64 * 1024).catch(() => undefined);
      if (text !== undefined) texts.push(`--- ${f}\n${text.slice(0, 2500)}`);
    }
    // Checks whose script arrived with its line breaks escaped twice and was read as meant (run 45).
    let restored: string[] = [];
    // Checks whose expected output was cut down to what the user's words quote (runs 45 to 47).
    let narrowed: string[] = [];
    // Checks whose script used assert without loading it and was given the line for it (runs 49 and 51).
    let assertAdded: string[] = [];
    const none = async (why: string, dropped: { what: string; why: string }[] = []) => {
      await this.tasks.setAcceptance(runId, [], partsLeftOut(dropped));
      await this.tasks.log({ runId, type: "acceptance_planned", message: `no checks: ${why}`, data: { kept: [], dropped, ...(restored.length ? { restored } : {}), ...(narrowed.length ? { narrowed } : {}), ...(assertAdded.length ? { assertAdded } : {}) } });
      this.host.log("info", `Done when: no checks (${why}).${dropped.length ? ` Left out: ${dropped.map((d) => `${d.what} (${d.why})`).join("; ")}.` : ""}`);
      await this.s.append(conversationId, { author: "coordinator", runId, tag: "done when", text: `I have no check to run that shows when this request is done (${why}), so the result will be checked by reading the drafts against your request.` });
    };
    let proposals: Proposal[];
    try {
      // Counted against the run's model-call budget. The model that verifies writes the checks, when one is set.
      proposals = await proposeAcceptance(this.s.verifierProvider(workspaceRoot, runId), { words, fileTree: await this.host.fileTree(workspaceRoot, signal).catch(() => undefined), moduleStyle: await moduleStyleOf(workspaceRoot), commands, namedFiles: texts.join("\n\n"), planned }, { signal });
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `Could not write the checks for the request: ${(err as Error).message}`);
      await none("I could not write one");
      return;
    }
    const checked = checkedProposals(proposals, { words, files, planned, commands, platform: process.platform });
    const dropped = [...checked.dropped];
    restored = checked.restored;
    narrowed = checked.narrowed;
    assertAdded = checked.assertAdded;
    if (restored.length) this.host.log("info", `Done when: restored the line breaks of ${restored.length} check script(s) that arrived on one line with "\\n" written out.`);
    if (narrowed.length) this.host.log("info", `Done when: ${narrowed.length} command check(s) expected an output line that is not in your words; kept with the part of it your words quote.`);
    if (assertAdded.length) this.host.log("info", `Done when: ${assertAdded.length} check script(s) used assert without loading it; the line that loads it was added.`);
    // The same rule as for any command a sub-agent asks for: nothing that points out of the project.
    const proposed = checked.checks.filter((k) => {
      const leaves = commandLeavesProject(k.command);
      if (leaves) dropped.push({ what: k.what, why: leaves });
      return !leaves;
    });
    if (!proposed.length) {
      await none(proposals.length ? "what I wrote could not be run as a check" : "nothing in it can be shown by running a program", dropped);
      return;
    }
    const allowed = this.s.allowedFor(runId);
    const approve = async (k: (typeof proposed)[number]): Promise<boolean> => {
      if (!this.host.permissions().commands && !allowed.allows(COORDINATOR, k.command, NO_DRAFTS)) {
        const { decision } = await this.s.waitFor(conversationId, {
          author: "coordinator",
          kind: "approval",
          runId,
          text: `I'd like to run \`${k.command}\` (check "done-when ${k.id}"), which I wrote from your request to show when it is done: ${k.what.replace(/[.\s]+$/, "")}. It runs now on a copy of your project as it is, where it should fail. Before it runs on drafts during this run, I ask again.${k.script ? `\n\n${k.script.file}, which is written into the copies only:\n${fenced(k.script.code)}\n\n` : " "}${COMMAND_RISK_PLAIN} Turn on "Run commands" to stop being asked.`,
        });
        if (decision?.kind !== "allow") return false;
      }
      // Second audit of 0.7.0, F2: this yes is for the project as it is. The sub-agents and verification ask again
      // before the same check runs on drafts, unless "Run commands" is on.
      if (this.host.permissions().commands) allowed.rememberSwitch(k.command);
      else allowed.remember(COORDINATOR, k.command, NO_DRAFTS);
      return true;
    };
    const scratch = new ScratchCopy(root, [`accept-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    const kept: AcceptanceCheck[] = [];
    try {
      const scripts = new Map(proposed.flatMap((k) => (k.script ? [[k.script.file, k.script.code] as const] : [])));
      let folder: string | undefined;
      const results = await runAllChecks(proposed.map((k) => ({ name: `done-when ${k.id}`, command: k.command, timeoutMs: ACCEPTANCE_TIMEOUT_MS })), async () => (folder = await scratch.sync(scripts)), signal, (cfg) => approve(proposed.find((k) => `done-when ${k.id}` === cfg.name)!), this.host.terminal?.(workspaceRoot));
      signal.throwIfAborted();
      for (const [i, k] of proposed.entries()) {
        const r = results[i];
        const useless = r ? uselessBefore(k, r) : "it was not run";
        if (useless) dropped.push({ what: k.what, why: useless });
        else kept.push({ ...k, before: checkOutput(r!.output, 600, folder) });
      }
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `Could not run the checks on the project as it is: ${(err as Error).message}`);
      await none("they could not be run on a copy of the project", dropped);
      return;
    } finally {
      await scratch.remove().catch(() => undefined);
    }
    if (!kept.length) {
      const declined = proposed.every((k) => dropped.some((d) => d.what === k.what && d.why === "it was not allowed to run"));
      await none(declined ? "you did not allow the one I wrote to run" : "none of the checks I wrote fails on the project as it is, or could be run", dropped);
      return;
    }
    const leftOut = partsLeftOut(dropped);
    await this.tasks.setAcceptance(runId, kept, leftOut);
    await this.tasks.log({ runId, type: "acceptance_planned", message: `${kept.length} check(s)`, data: { kept: kept.map((k) => ({ id: k.id, what: k.what, command: k.command, prints: k.prints, script: k.script?.code })), dropped, ...(restored.length ? { restored } : {}), ...(narrowed.length ? { narrowed } : {}), ...(assertAdded.length ? { assertAdded } : {}) } });
    this.host.log("info", `Done when: ${kept.map((k) => `check ${k.id} \`${k.command}\` (${k.what})`).join("; ")}.${dropped.length ? ` Left out: ${dropped.map((d) => `${d.what} (${d.why})`).join("; ")}.` : ""}`);
    const scriptsShown = kept.filter((k) => k.script).map((k) => `${k.script!.file}:\n${fenced(k.script!.code)}`);
    const conventionFiles = conventionFilesOf(await this.host.skills?.(workspaceRoot).catch(() => undefined));
    await this.s.append(conversationId, {
      author: "coordinator",
      runId,
      tag: "done when",
      text: [
        `Done when ${kept.length === 1 ? "this check passes" : "these checks pass"}. I wrote ${kept.length === 1 ? "it" : "them"} from your request and ran ${kept.length === 1 ? "it" : "them"} on a copy of your project as it is, where ${kept.length === 1 ? "it fails" : "they fail"}, as ${kept.length === 1 ? "it" : "they"} should before the work is done. The sub-agents work until ${kept.length === 1 ? "it passes" : "they pass"}, and I run ${kept.length === 1 ? "it" : "them"} again on all drafts together before I call the request done.`,
        doneWhenLines(kept).join("\n"),
        ...scriptsShown,
        // Said up front: what these checks will not show, so "verified" later is not read as more than it is.
        ...(leftOut.length ? [`I also wrote ${leftOut.length === 1 ? "a check" : `${leftOut.length} checks`} that I cannot use, so no check will be run for ${leftOut.length === 1 ? "that part" : "those parts"} of your request and ${leftOut.length === 1 ? "it" : "they"} will be checked by reading only:\n${leftOut.map((d) => `- ${d.what} (${d.why})`).join("\n")}`] : []),
        ...(conventionFiles.length ? [`The checks are written from your words only. Whether the drafts follow the project's conventions in ${conventionFiles.join(" and ")} will be checked by reading.`] : []),
        "A check is my reading of your request and can be wrong. If one asks for something you did not, say so.",
      ].join("\n\n"),
    });
  }

  /**
   * The run's acceptance checks on a copy of the project with every draft of the run, each shown in the chat. A
   * check the user does not allow now is left out: it then shows nothing either way.
   */
  private async runAcceptance(conversationId: string, workspaceRoot: string, runId: string, signal: AbortSignal): Promise<AcceptanceRun[]> {
    const run = await this.tasks.load(runId);
    const accept = run.acceptance ?? [];
    const root = accept.length ? await this.host.openFolder(workspaceRoot) : undefined;
    if (!root) return [];
    const scratch = new ScratchCopy(root, [`accept-all-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    try {
      // The scripts last, so no draft stands in for a check.
      const files = new Map([...pendingBase(run.changes), ...accept.flatMap((a) => (a.script ? [[a.script.file, a.script.code] as const] : []))]);
      let folder: string | undefined;
      const results = await runAllChecks(accept.map((a) => ({ name: `done-when ${a.id}`, command: a.command, timeoutMs: ACCEPTANCE_TIMEOUT_MS })), async () => (folder = await scratch.sync(files)), signal, (check) => this.approveVerifyCheck(conversationId, runId, check, new Set(), draftsOf(pendingBase(run.changes))), this.host.terminal?.(workspaceRoot));
      signal.throwIfAborted();
      const out: AcceptanceRun[] = [];
      // The checks a sub-agent already had its fix rounds for (or its last steps), with the check still failing.
      const spent = new Set((await this.tasks.readLog(runId)).filter((e) => e.type === "acceptance_unmet").flatMap((e) => (Array.isArray(e.data?.checks) ? (e.data.checks as unknown[]) : [])));
      for (const [i, a] of accept.entries()) {
        const r = results[i];
        if (!r || r.skipped) continue;
        const ended: AcceptanceRun = { ...acceptanceRun(a, r, folder), ...(spent.has(a.id) ? { spent: true } : {}) };
        out.push(ended);
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          kind: "command",
          tag: `check done-when ${a.id}`,
          tone: ended.passed ? "success" : "warning",
          text: `Check ${a.id} from your request (${a.what}) on all drafts together: ${ended.passed ? "it passes now, and failed before the work" : ended.unusable ? `it could not be used, ${ended.unusable}, so that part is checked by reading only` : "it still fails"}. The full output is in the Agentic Code terminal.`,
          command: { line: a.command, output: ended.output },
        });
      }
      return out;
    } finally {
      await scratch.remove().catch(() => undefined);
    }
  }

  /**
   * A run must not end on drafts that broke the project's tests when it has drafts they are not broken with. Before
   * a run ends without "verified", two things are looked at, each by running the project's checks (with none saved,
   * its own test command) on copies with different drafts. Counted from the commands' own output and measured
   * twice; no model call. Nothing is taken back where two states could not be compared (a command not approved,
   * timed out, or not there). Resolves true when drafts were taken back.
   *
   * 1. The fix-up rounds (comparison attempt 5, tomlkit, 2026-12-08): after the plan's own tasks, 801 of 802 tests
   *    passed. The second fix-up round left a container.py draft that did not parse, which its review had refused
   *    three times by rule, and a parser.py draft that broke 114 tests and was accepted by reading, because with the
   *    first one in the shared copy its own test run "failed the way it failed before". No round was left; the run
   *    ended "not verified" with both drafts waiting, and with them nothing of the project could be imported.
   *    When the commands clearly fail more with the fix-up rounds' drafts than on the drafts as they were before
   *    those rounds (failsMoreThan), drafts of those rounds are taken back: first the ones no review accepted, then
   *    round by round from the newest, until the commands fail no more than before the rounds.
   *
   * 2. Drafts that no review accepted, of any round (comparison attempt 7, the same day): the draft that did not
   *    parse was the plan's own (container.py, refused by its review), so the tests failed before the fix-up round
   *    as much as after it and nothing was taken back. The run ended at its model-call limit with that draft, and a
   *    cut-off fix-up task's on top of it, waiting; nothing of the project could be imported. When no test passes
   *    any more with all drafts, and some do without the drafts that no review accepted (passesNoTestWhere), those
   *    are taken back one task at a time, the newest first, until tests pass again. Only that: a refused draft
   *    with which some tests fail and the others pass stays for the user, because it can be the change they asked
   *    for under a test that still pins the old value (runs 16 and 17, old-test-pins-value).
   *
   * In both, a task tried on the way whose drafts turn out not to matter keeps them.
   *
   * Only where the run ends: while a round is left, a failure the drafts cause is diagnosed and repaired on top of
   * them. Only drafts that wait: an accepted draft is in the project already. A draft of the plan's own round that
   * its review accepted is never taken back, and with review switched off none of that round is.
   */
  async takeBackWhatBrokeTheTests(conversationId: string, workspaceRoot: string, runId: string, checks: CheckConfig[], rounds: ReadonlySet<string>[], signal: AbortSignal): Promise<boolean> {
    if (!rounds.length) return false;
    try {
      const first = await this.tasks.load(runId);
      // The tasks whose result no review accepted: the latest review sent it back, did not accept it or could not
      // be made, or the run cut the task off (its model-call limit), so nothing checked or reviewed what it drafted.
      const refused = new Set<string>();
      const reviewedAt = new Map<string, number>();
      for (const [i, e] of (await this.tasks.readLog(runId).catch(() => [])).entries()) {
        if (e.type !== "coordinator_review" || !e.taskId) continue;
        reviewedAt.set(e.taskId, i);
        if (e.message === "accept") refused.delete(e.taskId);
        else refused.add(e.taskId);
      }
      const cutOff = new Set(first.tasks.filter((t) => t.status === "cancelled").map((t) => t.id));
      for (const id of cutOff) refused.add(id);
      // The newest first: a task that was cut off is the newest, then by the latest review.
      const at = (id: string) => (cutOff.has(id) ? Number.MAX_SAFE_INTEGER : (reviewedAt.get(id) ?? -1));
      const newestFirst = [...refused].sort((a, b) => at(b) - at(a));
      if (!takeBackSteps(first.changes, rounds.slice(1), refused).length && !takeBackSteps(first.changes, [], refused, newestFirst).length) return false;

      const root = await this.host.openFolder(workspaceRoot);
      if (!root) return false;
      const test = checks.length ? undefined : await this.testCommand(workspaceRoot);
      const commands: CheckConfig[] = checks.length ? checks : test ? [{ name: "tests", command: test }] : [];
      if (!commands.length) return false;
      const trusted = new Set(checks.map((c) => c.command));
      // Each copy is asked about with the drafts it holds: an approval for a command holds only for the drafts it was
      // given for (second audit of 0.7.0, F2), and a copy here can hold a draft that waited before a fix-up round's
      // draft took its place. A yes for all drafts together holds for the verification that follows too, which runs
      // the same command on the same drafts (compareWithProject).
      const earlier = this.comparedApproved.get(runId) ?? new Map<string, string>();
      this.comparedApproved.set(runId, earlier);
      let copies = 0;
      const measure = async (state: Map<string, string>, whole: boolean, where: string): Promise<CheckResult[]> => {
        const drafts = draftsOf(state);
        const approve = async (check: CheckConfig) => {
          if (whole && earlier.get(check.command) === drafts.fingerprint) return true;
          const ok = await this.approveVerifyCheck(conversationId, runId, check, trusted, drafts, { where });
          if (ok && whole) earlier.set(check.command, drafts.fingerprint);
          return ok;
        };
        const scratch = new ScratchCopy(root, [`rounds-${++copies}-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
        try {
          const results = await runOnCopy(commands, () => scratch.sync(state), signal, approve, this.host.terminal?.(workspaceRoot));
          signal.throwIfAborted();
          return results;
        } finally {
          await scratch.remove().catch(() => undefined);
        }
      };

      /**
       * One look: the commands on all drafts and without the last of `steps`; when `worseThan` says they are worse
       * with all drafts (twice), the fewest of the steps' tasks are taken back. Resolves what was taken back and
       * what was measured, or undefined when nothing was. `known` is a run on all drafts that is still good.
       */
      const look = async (
        steps: Set<string>[],
        worseThan: (now: CheckResult[], ref: CheckResult[]) => FailsMore[] | undefined,
        words: { why: string; ref: string; part: string; busy: string },
        known?: CheckResult[],
      ): Promise<{ taken: Map<string, string[]>; worse: FailsMore[]; everything: boolean } | { now: CheckResult[] } | undefined> => {
        if (!steps.length) return undefined;
        const run = await this.tasks.load(runId);
        const all = pendingBase(run.changes);
        this.s.busy = words.busy;
        this.s.changed();
        const now = known ?? (await measure(all, true, `on all drafts together, ${words.why}`));
        // Nothing fails with all drafts (or nothing was allowed to run): there is nothing to compare.
        if (now.every((r) => r.passed)) return { now };
        const before = await measure(pendingWithout(run.changes, steps.at(-1)!), false, `${words.ref}, ${words.why}`);
        if (!worseThan(now, before)?.length) return { now };
        // Measured twice before anything is taken back: a test that fails now and then must not cost a round's work.
        const again = await measure(all, true, `on all drafts together, ${words.why}`);
        const worse = worseThan(again, before);
        if (!worse?.length) return { now: again };
        const noWorse = async (without: ReadonlySet<string>): Promise<boolean> => {
          const still = worseThan(await measure(pendingWithout(run.changes, without), false, `${words.part}, ${words.why}`), before);
          return !!still && !still.length;
        };
        // The first set without which the commands are no worse than without all of them.
        let reached = steps.length - 1;
        for (let i = 0; i < steps.length - 1; i++) {
          if (await noWorse(steps[i]!)) {
            reached = i;
            break;
          }
        }
        // The fewest drafts to take back: what an earlier step added is kept where the commands are no worse with
        // it back. The step that made the difference is needed, so it is never tried.
        let gone = new Set(steps[reached]!);
        for (let i = reached - 1; i >= 0; i--) {
          const added = [...steps[i]!].filter((id) => i === 0 || !steps[i - 1]!.has(id));
          const fewer = new Set([...gone].filter((id) => !added.includes(id)));
          if (fewer.size && (await noWorse(fewer))) gone = fewer;
        }
        // A draft under one that is taken back waits again, and is taken back too when it is one of these tasks'.
        const taken = new Map<string, string[]>();
        for (let pass = 0; pass < 50; pass++) {
          const waiting = ((await this.tasks.load(runId)).changes ?? []).filter((c) => c.status === "pending" && gone.has(c.taskId));
          if (!waiting.length) break;
          for (const id of new Set(waiting.map((c) => c.taskId))) taken.set(id, [...new Set([...(taken.get(id) ?? []), ...(await this.tasks.setAsideDrafts(runId, id, "tests_failed"))])]);
        }
        return taken.size ? { taken, worse, everything: gone.size === steps.at(-1)!.size } : { now: again };
      };

      const title = (id: string) => first.tasks.find((t) => t.id === id)?.title ?? id;
      const END = "Nothing was written to your project. What I took back is under Changes as set aside, and that part of the work is not done.";
      /** What was measured, in the commands' own numbers and words, and what was taken back, for the chat and the log. */
      const said = (found: { taken: Map<string, string[]>; worse: FailsMore[] }, counted: (w: FailsMore) => string[]) => {
        const files = [...found.taken.values()].flat();
        const lines = found.worse.flatMap((w) => w.lines);
        const shown = [...found.worse.flatMap(counted).slice(0, 2), ...(lines.length ? [`${lines.length} new failure line${lines.length === 1 ? "" : "s"}, the first: ${toPlainText(lines[0]!).replace(/\s+/g, " ").trim().slice(0, 200)}`] : [])].join("; ");
        return {
          files,
          shown,
          one: found.worse.length === 1,
          names: found.worse.map((w) => `\`${commands.find((k) => k.name === w.name)?.command ?? w.name}\``).join(" and "),
          list: [...found.taken].map(([id, f]) => `"${title(id)}" (${f.map(safeFileName).join(", ")})`).join("; "),
          plain: [...found.taken].map(([id, f]) => `"${title(id)}" (${f.join(", ")})`).join("; "),
          these: files.length === 1 ? "this draft" : "these drafts",
          them: files.length === 1 ? "it" : "them",
          data: { tasks: [...found.taken.keys()], files, commands: found.worse.map((w) => ({ name: w.name, added: w.lines.length, ...(w.passed ? { passed: w.passed } : {}) })) },
        };
      };
      let took = false;
      let known: CheckResult[] | undefined;

      // 1. The fix-up rounds' drafts, against the drafts as they were before those rounds.
      const fixUps = rounds.length > 2 ? "the fix-up rounds" : "the fix-up round";
      const WHY = "to see whether the fix-up rounds left it failing in ways it did not fail before them";
      const byRounds = await look(takeBackSteps(first.changes, rounds.slice(1), refused), failsMoreThan, {
        why: WHY,
        ref: "on the drafts as they were before the fix-up rounds",
        part: "on the drafts without part of the fix-up rounds' drafts",
        busy: "Coordinator is comparing the tests with and without the fix-up rounds' drafts…",
      });
      if (byRounds && "taken" in byRounds) {
        took = true;
        const t = said(byRounds, (w) => (w.passed ? [`${w.passed[1]} test${w.passed[1] === 1 ? "" : "s"} pass${w.passed[1] === 1 ? "es" : ""}, ${w.passed[0]} did before`] : []));
        await this.tasks.log({ runId, type: "fixups_taken_back", message: t.files.join(", "), data: { ...t.data, copies } }).catch(() => undefined);
        this.host.log("info", `${t.names} fail${t.one ? "s" : ""} more with the drafts of ${fixUps} than before${t.shown ? ` (${t.shown})` : ""}. Taken back: ${t.plain}.`);
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          tone: "warning",
          tag: "set aside",
          text: `With the drafts of ${fixUps}, ${t.names} fail${t.one ? "s" : ""} in ways ${t.one ? "it" : "they"} did not before ${rounds.length > 2 ? "those rounds" : "that round"}${t.shown ? ` (${t.shown})` : ""}. No further fix-up round follows, so I took back ${t.these}: ${t.list}. Without ${t.them}, ${t.one ? "the command fails" : "the commands fail"} no more than before ${fixUps}${byRounds.everything ? "" : `; the other drafts of ${fixUps} are kept`}. ${END}`,
        });
      } else if (byRounds) known = byRounds.now;

      // 2. The drafts no review accepted, of any round, that are still waiting: with them no test passes any more.
      const left = await this.tasks.load(runId);
      const unaccepted = await look(
        takeBackSteps(left.changes, [], refused, newestFirst),
        passesNoTestWhere,
        {
          why: "to see whether drafts that no review accepted are why no test passes any more",
          ref: "on the drafts without those that no review accepted",
          part: "on the drafts without part of those that no review accepted",
          busy: "Coordinator is comparing the tests with and without the drafts that no review accepted…",
        },
        known,
      );
      if (unaccepted && "taken" in unaccepted) {
        took = true;
        const t = said(unaccepted, (w) => (w.passed ? [`${w.passed[0]} test${w.passed[0] === 1 ? "" : "s"} pass${w.passed[0] === 1 ? "es" : ""} without them`] : []));
        await this.tasks.log({ runId, type: "unaccepted_taken_back", message: t.files.join(", "), data: { ...t.data, copies } }).catch(() => undefined);
        this.host.log("info", `No test of ${t.names} passes with all drafts, and some do without the drafts that no review accepted${t.shown ? ` (${t.shown})` : ""}. Taken back: ${t.plain}.`);
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          tone: "warning",
          tag: "set aside",
          text: `With all drafts together, no test of ${t.names} passes any more, and without the drafts that no review accepted some do${t.shown ? ` (${t.shown})` : ""}. No further fix-up round follows, so I took back ${t.these}: ${t.list}. Without ${t.them}, tests pass again${unaccepted.everything ? "" : "; the other drafts that no review accepted are kept"}. ${END}`,
        });
      }
      return took;
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `Could not compare the tests with and without the drafts that may have broken them: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * The run's approved checks, on a scratch copy of the project with every
   * pending draft of the run written in. Accepted drafts are already on disk.
   * Each one needs the same approval as a sub-agent's check.
   */
  async runVerifyChecks(conversationId: string, workspaceRoot: string, runId: string, checks: CheckConfig[], signal: AbortSignal, said?: string): Promise<CheckResult[]> {
    if (checks.length === 0) return [];
    const root = await this.host.openFolder(workspaceRoot);
    if (!root) throw new Error(`${workspaceRoot} is not open in VS Code, so the work cannot be verified.`);
    const run = await this.tasks.load(runId);
    const scratch = new ScratchCopy(root, [`verify-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    const trusted = new Set(checks.map((c) => c.command));
    try {
      // The copy is made only once a check is approved, so nothing is copied for a check the user rejects.
      const drafts = draftsOf(pendingBase(run.changes));
      const results = await runOnCopy(checks, () => scratch.sync(pendingBase(run.changes)), signal, (check) => this.approveVerifyCheck(conversationId, runId, check, trusted, drafts), this.host.terminal?.(workspaceRoot));
      for (const r of results) {
        const command = checks.find((k) => k.name === r.name)?.command;
        if ((r.skipped && !r.notFound) || !command) continue;
        const data = commandEventData(command, r);
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          kind: "command",
          tag: `check ${r.name}`,
          tone: r.passed && !r.skipped ? "success" : "warning",
          text: `Check "${r.name}" on all drafts together: ${checkStatus(r)}. The full output is in the Agentic Code terminal.`,
          command: { line: command, output: String(data.output ?? "") },
        });
      }
      // When fixing a failure is the request itself, a check that still fails the old way is exactly what is missing,
      // and a check that passes now shows the failure it fixed on the project without the drafts (failuresBeforeTheFix).
      if (asksForFix(said)) return await this.failuresBeforeTheFix(root, workspaceRoot, runId, checks, results, signal, (check) => this.approveVerifyCheck(conversationId, runId, check, trusted, drafts));
      return await this.compareChecksWithProject(root, workspaceRoot, runId, checks, results, signal, (check) => this.approveVerifyCheck(conversationId, runId, check, trusted, drafts));
    } finally {
      await scratch.remove().catch(() => undefined);
    }
  }

  /**
   * When fixing a failure is the request, each check that passes with the drafts runs once on the project as it was
   * before the run (the same approval), and the output it failed with there is kept as the failure the request is
   * about. Run 66, fix-and-add-test: "Fix average() in src/stats.js…", the project's test compared 30 with 20 before
   * the work and passed with the drafts, no command failed during the work, so no failure named the values and the
   * asked fix (average([18, 20, 22]): 30 → 20) stood as "Not tied to the request" through two fix-up rounds. In run
   * 65 the same request was tied only because a sub-agent happened to run the tests before its edit.
   */
  private async failuresBeforeTheFix(
    root: string,
    workspaceRoot: string,
    runId: string,
    checks: CheckConfig[],
    results: CheckResult[],
    signal: AbortSignal,
    approve: (check: CheckConfig) => Promise<boolean>,
  ): Promise<CheckResult[]> {
    const passed = results.filter((r) => r.passed && !r.skipped);
    if (!passed.length) return results;
    const run = await this.tasks.load(runId);
    if (!run.changes?.length) return results;
    const scratch = new ScratchCopy(root, [`verify-base-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    try {
      const again = checks.filter((k) => passed.some((r) => r.name === k.name));
      const base = await runOnCopy(again, () => scratch.sync(beforeTheRun(run.changes ?? [])), signal, approve, this.host.terminal?.(workspaceRoot));
      const fixed = base.filter((b) => !b.passed && !b.skipped && !b.timedOut && !b.notFound);
      if (fixed.length) this.host.log("info", `Failed without the drafts and passes with them, the failure the request asks to fix: ${fixed.map((b) => `"${b.name}"`).join(", ")}.`);
      return results.map((r) => {
        const b = fixed.find((x) => x.name === r.name);
        return b && passed.includes(r) ? { ...r, fixedBefore: b.output.slice(-1500) } : r;
      });
    } catch (err) {
      signal.throwIfAborted();
      this.host.log("warn", `Could not run the passing checks on the project without the drafts: ${(err as Error).message}`);
      return results;
    } finally {
      await scratch.remove().catch(() => undefined);
    }
  }

  /**
   * Each failed check runs again on the project as it was before the run (one more run with the same approval), and is
   * marked by whether it failed that way already. Run 16, old-test-pins-value: the saved "tests" check failed on the
   * "average of three" test that had always failed, verification asked to make it pass, and a fix-up rewrote that
   * test's inputs and expected value until the run timed out. The sub-agents' own commands already had this rule.
   */
  private async compareChecksWithProject(
    root: string,
    workspaceRoot: string,
    runId: string,
    checks: CheckConfig[],
    results: CheckResult[],
    signal: AbortSignal,
    approve: (check: CheckConfig) => Promise<boolean>,
  ): Promise<CheckResult[]> {
    const failed = results.filter((r) => !r.passed && !r.skipped && !r.timedOut && !r.notFound);
    if (!failed.length) return results;
    const run = await this.tasks.load(runId);
    const scratch = new ScratchCopy(root, [`verify-base-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    try {
      const again = checks.filter((k) => failed.some((r) => r.name === k.name));
      const base = await runOnCopy(again, () => scratch.sync(beforeTheRun(run.changes ?? [])), signal, approve, this.host.terminal?.(workspaceRoot));
      return results.map((r) => {
        const b = base.find((x) => x.name === r.name);
        if (!failed.includes(r) || !b || b.skipped || b.timedOut || b.notFound) return r;
        const verdict = failedBefore(r.output, b);
        if (verdict === "unknown") return r;
        if (verdict === "before") return { ...r, failedBefore: "before" as const };
        const split = splitFailures(r.output, b);
        return { ...r, failedBefore: "new" as const, ...(split.added.length && split.before.length ? { newFailures: split.added, oldFailures: split.before } : {}) };
      });
    } catch (err) {
      signal.throwIfAborted();
      this.host.log("warn", `Could not run the failed checks on the project without the drafts: ${(err as Error).message}`);
      return results;
    } finally {
      await scratch.remove().catch(() => undefined);
    }
  }

  /**
   * Commands the sub-agents ran that failed, split by whether the drafts caused the failure. Each one runs
   * again on a copy of the project without the drafts (with the same approval as a check): the failures that
   * show there too were there before the request. Run 6 sent fix-ups after a test that had always failed,
   * outside the request, until it timed out. Commands that are also checks are left out: the checks cover them.
   */
  /** The project's lines around the places the research findings cite, as the files are on disk (before the drafts). */
  private async findingsCode(workspaceRoot: string, findings: string | undefined): Promise<string | undefined> {
    if (!findings?.trim()) return undefined;
    const files = await WorkspaceSandbox.create(workspaceRoot).catch(() => undefined);
    return files ? citedCode(findings, (p) => files.readFile(p).catch(() => undefined)).catch(() => undefined) : undefined;
  }

  /** The project's test files with the pending drafts applied, for the "no test mentions it" fact. Undefined when unreadable. */
  /**
   * For a rename the user asked for everywhere: project files no draft touched that still use the old name,
   * read with the drafts in place. Run 12B called a rename done while src/index.js still called the old name.
   */
  private async renameLeftovers(workspaceRoot: string, changes: PendingChange[], said: string, drafted: Map<string, PendingChange>): Promise<string[]> {
    const pair = leftoverRename(said);
    if (!pair || !renamesEverywhere(said)) return [];
    try {
      const files = new OverlayFiles(await WorkspaceSandbox.create(workspaceRoot), pendingBase(changes));
      const search = await filesMentioning(files, pair.from);
      const found = search.files.filter((p) => !drafted.has(p));
      const texts = await Promise.all(found.map(async (p) => ({ path: p, text: (await files.readFile(p, 1024 * 1024).catch(() => undefined)) ?? "" })));
      // Audit of PR #54: a search that left files out cannot show the rename is complete, so that is a problem too.
      const gap = search.incomplete ? [`The search for other uses of ${pair.from} did not cover the whole project (${search.incomplete}), so it is not known whether every file was renamed. The rename is not complete until the user has checked those files.`] : [];
      return [...renameLeftovers(texts, said), ...gap];
    } catch (err) {
      return [`The search for other uses of ${pair.from} failed (${(err as Error).message}), so it is not known whether every file was renamed.`];
    }
  }

  /** The project's own test command (package.json, pytest, cargo...), found the way suggested checks are. */
  /** File paths the run's drafted documents name that the project (with the drafts) does not have: for the reader. */
  private async pathHints(workspaceRoot: string, newest: Map<string, PendingChange>): Promise<string[]> {
    const drafts = [...newest.values()];
    if (!drafts.some((c) => writesDocumentsOnly([c.path]))) return [];
    try {
      const project = await WorkspaceSandbox.create(workspaceRoot);
      return pathHints(pathsNotThere(drafts, await project.listFiles("**", 5000)));
    } catch {
      return [];
    }
  }

  private async testCommand(workspaceRoot: string): Promise<string | undefined> {
    try {
      const sandbox = await WorkspaceSandbox.create(workspaceRoot);
      const files = await sandbox.listFiles("**", 2000);
      return (await detectChecks(files, (p) => sandbox.readFile(p).catch(() => undefined))).find((c) => c.name === "test")?.command;
    } catch {
      return undefined;
    }
  }

  /** Names the newest drafts take from project modules that do not export them, read with the drafts in place. */
  private async importProblems(workspaceRoot: string, changes: PendingChange[], drafted: Map<string, PendingChange>): Promise<string[]> {
    try {
      const files = new OverlayFiles(await WorkspaceSandbox.create(workspaceRoot), pendingBase(changes));
      return await importProblems([...drafted.values()], (p) => files.readFile(p));
    } catch {
      return [];
    }
  }

  /**
   * The programs the drafts are part of, to run once on all drafts and once without them. Run 16: three final replies
   * said "done" while `node src/index.js` crashed or printed nothing new (a whole-module require called as a function,
   * CommonJS in an ES module project); verification only read the drafts. A program is a drafted script, or a common
   * entry file that loads a drafted module: a JavaScript file with no exports that does not wait for input or serve.
   */
  private async entryPoints(workspaceRoot: string, changes: PendingChange[], drafted: Map<string, PendingChange>, said = ""): Promise<string[]> {
    const js = [...drafted.values()].filter((d) => /\.(c|m)?js$/i.test(d.path) && !isTestPath(d.path));
    if (!js.length) return [];
    // Run 38, new-module-used: the file the user's words say prints is run first, whether or not it loads the new
    // code (a named file that does not use it must show up as printing the wrong thing, not be skipped).
    const named = printingFiles(said).filter((p) => /\.(c|m)?js$/i.test(p));
    try {
      const files = new OverlayFiles(await WorkspaceSandbox.create(workspaceRoot), pendingBase(changes));
      const read = async (p: string) => (await files.readFile(p, 256 * 1024).catch(() => undefined)) ?? undefined;
      const isScript = (text: string) => !/\bmodule\.exports\b|^\s*exports\.\w+\s*=|^\s*export\s/m.test(text) && !/\.listen\s*\(|setInterval\s*\(|\breadline\b|process\.stdin|\bprompt\s*\(/.test(text);
      const stems = js.map((d) => d.path.replace(/^.*\//, "").replace(/\.(c|m)?js$/i, ""));
      const pkg = await read("package.json");
      let fromPkg: string[] = [];
      try {
        const parsed = pkg ? (JSON.parse(pkg) as { main?: unknown; scripts?: Record<string, unknown> }) : {};
        const start = typeof parsed.scripts?.start === "string" ? /^node\s+([\w./-]+\.(?:c|m)?js)\s*$/.exec(parsed.scripts.start)?.[1] : undefined;
        fromPkg = [start, typeof parsed.main === "string" ? parsed.main : undefined].filter((x): x is string => !!x).map((x) => x.replace(/^\.\//, ""));
      } catch {
        // Not JSON: no entry from package.json.
      }
      const out: string[] = [];
      for (const p of [...named, ...js.map((d) => d.path), ...fromPkg, "index.js", "main.js", "app.js", "src/index.js", "src/main.js", "src/app.js"]) {
        if (out.includes(p) || out.length >= (named.length ? named.length + 1 : 2) || isTestPath(p) || !isSafeScriptPath(p)) continue;
        const text = drafted.get(p)?.proposed ?? (await read(p));
        if (text === undefined) continue;
        if (named.includes(p)) {
          // Still a program and not a server or a prompt: the same check as for the others.
          if (!/\.listen\s*\(|setInterval\s*\(|\breadline\b|process\.stdin|\bprompt\s*\(/.test(text)) out.push(p);
          continue;
        }
        if (!isScript(text)) continue;
        const loadsDraft = drafted.has(p) || stems.some((st) => new RegExp(`(?:require\\s*\\(|from)\\s*["'][./]*(?:[\\w-]+/)*${escapeRegExp(st)}(?:\\.(?:c|m)?js)?["']`).test(text));
        if (loadsDraft) out.push(p);
      }
      return out.map((p) => `node ${p}`);
    } catch {
      return [];
    }
  }

  private async testText(workspaceRoot: string, changes: PendingChange[]): Promise<string | undefined> {
    try {
      return await projectTestText(new OverlayFiles(await WorkspaceSandbox.create(workspaceRoot), pendingBase(changes)));
    } catch {
      return undefined;
    }
  }

  /** Commands the user allowed for the with/without comparison, per run, with the drafts each yes was given for. */
  private readonly comparedApproved = new Map<string, Map<string, string>>();
  /** What the programs must print, read once per run from the user's words (expectedOutput). */
  private readonly expected = new Map<string, Expectation[]>();

  async compareWithProject(
    conversationId: string,
    workspaceRoot: string,
    runId: string,
    failed: FailedCommand[],
    checks: CheckConfig[],
    signal: AbortSignal,
  ): Promise<Pick<VerifyContext, "failedCommands" | "preexistingFailures" | "uncomparedFailures" | "programOutputs" | "programRuns">> {
    const own = failed.filter((f) => !checks.some((k) => k.command === f.line)).slice(0, 4);
    if (!own.length) return {};
    const root = await this.host.openFolder(workspaceRoot);
    if (!root) return { uncomparedFailures: own };
    const scratch = new ScratchCopy(root, [`baseline-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    const current = new ScratchCopy(root, [`rerun-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    const caused: FailedCommand[] = [];
    const preexisting: FailedCommand[] = [];
    const uncompared: FailedCommand[] = [];
    const programOutputs: NonNullable<VerifyContext["programOutputs"]> = [];
    const programRuns: NonNullable<VerifyContext["programRuns"]> = [];
    // One approval per command covers both runs: without the drafts, and again with all of them.
    const asked = new Map<string, Promise<boolean>>();
    // An approval holds for the later verification rounds of the same run too, while the drafts are the ones it was
    // given for: after a fix-up round changed them, the command would run other code, so it is asked about again
    // (second audit of 0.7.0, F2).
    const earlier = this.comparedApproved.get(runId) ?? new Map<string, string>();
    this.comparedApproved.set(runId, earlier);
    const drafts = draftsOf(pendingBase((await this.tasks.load(runId)).changes));
    const approve = (check: CheckConfig) => {
      if (earlier.get(check.command) === drafts.fingerprint) return Promise.resolve(true);
      if (!asked.has(check.command)) {
        asked.set(
          check.command,
          this.approveVerifyCheck(conversationId, runId, check, new Set(), drafts, "and again with all drafts, to see whether it failed already before the drafts (a failure that was there before is not this request's to fix)").then((ok) => {
            if (ok) earlier.set(check.command, drafts.fingerprint);
            return ok;
          }),
        );
      }
      return asked.get(check.command)!;
    };
    try {
      const commands = own.map((f, i) => ({ name: `baseline ${i + 1}`, command: f.line }));
      // Run 12, rename-everywhere: drafts accepted during the run are already on disk, so a copy of the folder was
      // not "without the drafts" at all, and a new failure looked old. The baseline puts back what every file of
      // the run held before its first change.
      const before = beforeTheRun((await this.tasks.load(runId)).changes ?? []);
      const base = await runOnCopy(commands, () => scratch.sync(before), signal, approve, this.host.terminal?.(workspaceRoot));
      // Run 9: the failure a sub-agent saw came from its draft halfway through (a broken import), so it did not match
      // the failure without the drafts, and verification blamed a bug from before the request on the drafts.
      // The command runs again on the drafts as they are now, and that run is what is compared.
      const run = await this.tasks.load(runId);
      const now = await runOnCopy(
        commands.map((c) => ({ ...c, name: c.name.replace("baseline", "with drafts") })),
        () => current.sync(pendingBase(run.changes)),
        signal,
        approve,
        this.host.terminal?.(workspaceRoot),
      );
      // Run 12, new-module-used: a fix-up made `node src/index.js` work, but the final reply still said it failed,
      // because the latest run in the chat was the old failing one. The rerun on all drafts is shown, and counts.
      for (const [i, n] of now.entries()) {
        if (!n || n.skipped) continue;
        const line = own[i]!.line;
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          kind: "command",
          tag: "rerun",
          tone: n.passed ? "success" : "warning",
          text: `Ran \`${line}\` again on all drafts together: ${n.passed ? "it passes now" : n.timedOut ? "timed out" : "it still fails"}.`,
          command: { line, output: String(commandEventData(line, n).output ?? "") },
        });
      }
      own.forEach((f, i) => {
        const b = base[i];
        const n = now[i];
        // It passes with the drafts as they are now: it is no longer a failure at all. What it prints is kept when
        // the drafts changed it, so verification can compare it with the request.
        if (n && !n.skipped && n.passed) {
          const printed = outputTail(n.output);
          const before = b && !b.skipped && b.passed ? outputTail(b.output) : undefined;
          if (printed && printed !== before) programOutputs.push({ line: f.line, before, now: printed });
          programRuns.push({ line: f.line, before, now: printed });
          return;
        }
        const output = n && !n.skipped ? n.output : f.output;
        const verdict = !b || b.skipped ? "unknown" : failedBefore(output, b);
        const tail = withAssertNotes(output.trim()).split("\n").slice(-8).join("\n");
        // A Node crash prints its error above the stack trace, which the last 8 lines leave out (run 16, new-module-used).
        const thrown = /^\s*(?:Uncaught\s+)?\w*Error\b.*$/m.exec(output)?.[0]?.trim();
        let shown: FailedCommand = { ...f, output: thrown && !tail.includes(thrown) ? `${thrown}\n…\n${tail}` : tail, ...(b && !b.skipped ? { before: b.passed ? "" : b.output } : {}) };
        if (verdict === "new" && b && !b.passed) {
          // Both kinds in one output: said by rule which failure is new, so the old one is not blamed on the drafts.
          const split = splitFailures(output, b);
          if (split.added.length && split.before.length) {
            shown = { ...f, output: `Checked by rule: new with the drafts: ${split.added.slice(0, 4).join(" | ")}. Already failing before the drafts, not this request's to fix: ${split.before.slice(0, 4).join(" | ")}.\n${shown.output}` };
          }
        }
        // Run 29, python-project: a sub-agent's `python3 -m unittest tests/test_calc.py` cannot work at all (a path
        // given as a module name), the saved check passed, and the rule still counted it as caused by the drafts. A
        // command whose own invocation is wrong says nothing about the drafts.
        const misused = verdict === "new" && b && !b.skipped && !b.passed && misusedCommand(output);
        (verdict === "before" ? preexisting : verdict === "new" && !misused ? caused : uncompared).push(shown);
      });
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `Could not run the failed commands on the project without the drafts: ${(err as Error).message}`);
      uncompared.push(...own.filter((f) => !caused.some((c) => c.line === f.line) && !preexisting.some((c) => c.line === f.line)));
    } finally {
      await scratch.remove().catch(() => undefined);
      await current.remove().catch(() => undefined);
    }
    if (preexisting.length) this.host.log("info", `Failed already without the drafts, so not this request's to fix: ${preexisting.map((f) => f.line).join(", ")}.`);
    return { failedCommands: caused, preexistingFailures: preexisting, uncomparedFailures: uncompared, ...(programOutputs.length ? { programOutputs } : {}), ...(programRuns.length ? { programRuns } : {}) };
  }

  /**
   * The behaviour diff: the drafted modules' exported functions are called with every literal argument list the
   * project (or the user) calls them with, and the programs the drafts are part of are run with each value they
   * compare their input with, on a copy without the drafts and on a copy with them. What differs is a fact for the
   * verifier (VerifyContext.behaviour), and a difference it ties to nothing is missing work (verify.ts). The probe
   * script is written into the copies only. With it, the numbers the drafts add that are in neither the user's
   * words nor the project (VerifyContext.unsourced). Nothing here calls a model.
   */
  async behaviourOf(conversationId: string, workspaceRoot: string, runId: string, run: Run, newest: Map<string, PendingChange>, said: string, signal: AbortSignal, printed: string[] = []): Promise<Pick<VerifyContext, "behaviour" | "gives" | "unsourced">> {
    if (!newest.size || !this.host.delegationLimits().verify) return {};
    const root = await this.host.openFolder(workspaceRoot);
    if (!root) return {};
    const drafted = [...newest.values()];
    const before = beforeTheRun(run.changes ?? []);
    // The project's texts as they were before the run: the files on disk, with every changed file's original put
    // back (an accepted draft is on disk already), the drafts' originals, and the user's words.
    const texts: string[] = [];
    try {
      const project = await WorkspaceSandbox.create(workspaceRoot);
      const files = (await project.listFiles("**/*.{js,cjs,mjs,ts,py,json,md}", 600).catch(() => [] as string[])).filter((f) => !f.includes("node_modules/") && !newest.has(f));
      for (const f of files.slice(0, 120)) {
        const text = before.get(f) ?? (await project.readFile(f, 64 * 1024).catch(() => undefined));
        if (text !== undefined) texts.push(text);
      }
    } catch {
      // Without the project's texts the lookup has only the user's words and the originals: it says more, never less.
    }
    for (const c of drafted) if (c.original !== null) texts.push(c.original);
    // And what the run's survey counted: a report written from it states a function's counted length as it is.
    const unsourced = unsourcedNumbers(drafted, [said, ...texts, ...printed, ...(run.survey ? [countedBySurvey(run.survey)] : [])]);
    // The checks written from the user's words call the code with the inputs the user named (targetTemp('away')): those
    // calls are probed too, so a program's change for that input has the call's change behind it (explainedBy).
    const sources = [...texts, ...drafted.map((c) => c.proposed), ...(run.acceptance ?? []).flatMap((a) => (a.script?.code ? [a.script.code] : []))];
    const probeFiles: ProbeFile[] = drafted.map((c) => ({ path: c.path, before: before.get(c.path) ?? c.original, now: c.proposed }));
    const calls = probeCalls(probeFiles, sources, said);
    const renamed = renamedCalls(calls, said);
    const all = [...calls, ...renamed.flatMap((p) => [p.from, p.to]).filter((c) => !calls.includes(c))];
    // The functions that exist only with the drafts: what they give is a fact for the reader, not a difference.
    const fresh = newCalls(probeFiles, sources, said);
    const probed = [...all, ...fresh];
    const programs = programVariants(await this.entryPoints(workspaceRoot, run.changes ?? [], newest, said), sources);
    const found = unsourced.length ? { unsourced } : {};
    if (!probed.length && !programs.length) return found;
    const script = probeScript(probed);
    const commands: CheckConfig[] = [...(probed.length ? [{ name: "behaviour probe", command: `node ${PROBE_FILE}`, timeoutMs: 60_000 }] : []), ...programs.map((line, i) => ({ name: `program ${i + 1}`, command: line, timeoutMs: 60_000 }))];
    // The same rule as the checks written from the request: with "Run commands" on they run, since the probe is the
    // extension's own script and the programs are the project's; otherwise the user is asked once per command, and
    // the yes holds for the two copies of this one probe. Third audit of 0.7.0 (Gemini), F-02: a plain Allow was
    // kept for the rest of the run. Now only "Allow for the rest of this run" is kept (approveVerifyCheck), and for
    // the probe it holds only while the script is the one the card showed.
    const allowed = this.s.allowedFor(runId);
    const drafts = withProbeScript(draftsOf(pendingBase(run.changes)), script);
    const asked = new Map<string, Promise<boolean>>();
    const approve = (check: CheckConfig): Promise<boolean> => {
      if (this.host.permissions().commands || allowed.allows(COORDINATOR, check.command, drafts)) return Promise.resolve(true);
      if (!asked.has(check.command)) {
        const purpose = check.command === `node ${PROBE_FILE}` ? `and again with all drafts. It is a short script of mine, written into the copies only, that calls the changed functions with the inputs your project already uses, to see what the drafts changed in what the code does:\n${fenced(script)}\n` : "and again with all drafts, to see whether what it prints changed";
        asked.set(check.command, this.approveVerifyCheck(conversationId, runId, check, new Set(), drafts, purpose));
      }
      return asked.get(check.command)!;
    };
    const base = new ScratchCopy(root, [`probe-base-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    const withDrafts = new ScratchCopy(root, [`probe-${runId.slice(0, 8)}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
    // New files of the run that were accepted are on disk: the copy without the drafts must not hold them.
    const added = (run.changes ?? []).filter((c) => c.original === null && c.status === "accepted").map((c) => c.path);
    try {
      const b = await runOnCopy(commands, async () => { const dir = await base.sync(new Map([...before, [PROBE_FILE, script]])); await base.withoutFiles(added); return dir; }, signal, approve, this.host.terminal?.(workspaceRoot));
      const n = await runOnCopy(commands, () => withDrafts.sync(new Map([...pendingBase(run.changes), [PROBE_FILE, script]])), signal, approve, this.host.terminal?.(workspaceRoot));
      const at = (r: CheckResult | undefined) => (r && !r.skipped && !r.notFound ? { passed: r.passed && !r.timedOut, output: r.output } : undefined);
      const offset = probed.length ? 1 : 0;
      const diffs = [
        ...(all.length && at(b[0]) && at(n[0]) ? behaviourDiffs(all, parseProbeOutput(b[0]!.output), parseProbeOutput(n[0]!.output), renamed) : []),
        ...programDiffs(programs.map((line, i) => ({ line, before: at(b[i + offset]), now: at(n[i + offset]) }))),
      ];
      const gives = fresh.length && at(n[0]) ? newResults(fresh, parseProbeOutput(n[0]!.output)) : [];
      if (diffs.length) this.host.log("info", `With the drafts the code does ${diffs.length} thing(s) differently: ${diffs.slice(0, 3).map((d) => d.what).join(", ")}.`);
      if (gives.length) this.host.log("info", `The new functions give: ${gives.slice(0, 3).map((g) => `${g.what} → ${g.now.slice(0, 60)}`).join(", ")}.`);
      if (unsourced.length) this.host.log("info", `The drafts add numbers from nowhere: ${unsourced.map((u) => `${u.path}: ${u.numbers.join(", ")}`).join("; ")}.`);
      await this.tasks.log({ runId, type: "behaviour_probe", message: `${diffs.length} difference(s), ${all.length} call(s), ${fresh.length} new, ${programs.length} program run(s)`, data: { diffs: diffs.slice(0, 12), gives: gives.slice(0, 8), calls: all.length, programs, unsourced } }).catch(() => undefined);
      return { ...found, ...(diffs.length ? { behaviour: diffs.slice(0, 12) } : {}), ...(gives.length ? { gives: gives.slice(0, 8) } : {}) };
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `Could not compare what the code does with and without the drafts: ${(err as Error).message}`);
      return found;
    } finally {
      await base.remove().catch(() => undefined);
      await withDrafts.remove().catch(() => undefined);
    }
  }

  /** Same rule as a sub-agent's checks: approved checks run when "Run commands" is on or allowed for this run, otherwise the user is asked. */
  async approveVerifyCheck(conversationId: string, runId: string, check: CheckConfig, trusted: ReadonlySet<string>, drafts: DraftsNow, purpose?: string | { where: string }): Promise<boolean> {
    const approvals = this.s.allowedFor(runId);
    const commands = this.host.permissions().commands;
    if (isCheckAutoApproved(commands, trusted, check.command) || approvals.allowsBySwitch(commands, check.command) || approvals.allows(COORDINATOR, check.command, drafts)) return true;
    const { decision } = await this.s.waitFor(conversationId, {
      author: "coordinator",
      kind: "approval",
      runId,
      rememberable: true,
      rememberLabel: "Allow for the rest of this run",
      draftCount: drafts.count,
      text: `I'd like to run \`${check.command}\` ${typeof purpose === "object" ? purpose.where : purpose ? `on the project without the drafts, ${purpose}` : `(check "${check.name}") to verify the work with all drafts together`}. ${draftsLine(drafts, approvals.stale(COORDINATOR, check.command, drafts))}${COMMAND_RISK} ${REMEMBER_NOTE} Turn on "Run commands" to stop being asked.`,
    });
    if (decision?.kind !== "allow") return false;
    if (decision.remember) approvals.remember(COORDINATOR, check.command, drafts);
    return true;
  }

  /**
   * Run 41, one-edit-in-long-file: a run that changed nothing was verified "done" on the plan's own sentence. With no
   * draft that changes a file, verification gets the files the user's words name as they are now, and its "done"
   * must be shown by their lines (guardVerification).
   */
  private async unchanged(workspaceRoot: string, newest: Map<string, PendingChange>, said: string): Promise<{ noDrafts?: boolean; unchangedFiles?: string }> {
    if ([...newest.values()].some((c) => c.proposed !== c.original)) return {};
    const project = await WorkspaceSandbox.create(workspaceRoot).catch(() => undefined);
    const all = ((await project?.listFiles("**", 2000).catch(() => [] as string[])) ?? []).filter((p) => !p.includes("node_modules/"));
    const texts: string[] = [];
    for (const p of all.filter((f) => mentionsFile(said, f, all)).slice(0, 3)) {
      const text = await project?.readFile(p, 64 * 1024).catch(() => undefined);
      if (text !== undefined) texts.push(`--- ${p}\n${text}`);
    }
    return { noDrafts: true, ...(texts.length ? { unchangedFiles: texts.join("\n\n") } : {}) };
  }

  /** What the programs must print, from the user's words, once per run (cached when a program ran). */
  private async expectations(workspaceRoot: string, runId: string, said: string, runs: ProgramRun[] | undefined, signal: AbortSignal): Promise<Expectation[]> {
    const known = this.expected.get(runId);
    if (known || !runs?.length || !quotesSomething(said) || this.s.budget.exhausted(runId)) return known ?? [];
    try {
      const found = await expectedOutput(this.s.verifierProvider(workspaceRoot, runId), said, runs, { signal });
      this.host.log("info", `What the program must print, from the user's words: ${found.length ? found.map((e) => `${e.command} shows ${JSON.stringify(e.shows)}`).join("; ") : "nothing said"}.`);
      this.expected.set(runId, found);
      return found;
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `Could not read what the program must print: ${(err as Error).message}`);
      return [];
    }
  }

  /**
   * When the drafts broke a command or check, one investigator call reads its output with and without the drafts
   * and the diff of every draft, and names the changed line that causes it (quote checked by code). Returns the note
   * for the fix-up planner, or "" when there is nothing broken or no cause was found.
   */
  private async diagnoseBroken(conversationId: string, workspaceRoot: string, runId: string, v: Verification, userRequest: string | undefined, signal: AbortSignal): Promise<string> {
    if (!v.broken?.length || this.s.budget.exhausted(runId)) return "";
    const run = await this.tasks.load(runId);
    const newest = wholeRun(run.changes ?? []);
    const files = [...newest.values()].map((c) => ({ path: c.path, original: c.original, proposed: c.proposed }));
    // Project files the failure names that no draft changed (a test that still expects the old value, say).
    const related: RelatedFile[] = [];
    const project = await WorkspaceSandbox.create(workspaceRoot).catch(() => undefined);
    // A failing test command names no test file in its output ("FAIL night is 3 lower"), so the project's test files
    // no draft changed come along: a test that still expects the old value is then a cause the investigator can quote.
    const tests = (await project?.listFiles("**", 2000).catch(() => [] as string[]))?.filter((p) => isTestPath(p) && !p.includes("node_modules/")) ?? [];
    const candidates = [...new Set([...namedPaths(v.broken), ...tests])].filter((p) => !newest.has(p));
    for (const p of candidates.slice(0, 3)) {
      const text = await project?.readFile(p, 64 * 1024).catch(() => undefined);
      if (text !== undefined) related.push({ path: p, text });
    }
    this.s.busy = "Coordinator is finding out what the drafts broke…";
    this.s.changed();
    let found: Diagnosis;
    try {
      found = await diagnose(this.s.coordinatorProvider(workspaceRoot, runId), { userWords: userRequest, broken: v.broken, files, related }, { signal });
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `The diagnosis before the fix-up failed: ${(err as Error).message}`);
      return "";
    }
    found = await this.withTriedFixes(conversationId, workspaceRoot, runId, found, { userWords: userRequest, broken: v.broken, files, related }, signal);
    const { causes, kept } = found;
    this.host.log("info", `Diagnosis before the fix-up: ${causes.length ? causes.map((c) => `${c.path}: ${c.quote.trim().slice(0, 80)}`).join("; ") : "no cause found in the diffs"}.${kept.length ? ` Kept as the requested change: ${kept.map((k) => `${k.path}: ${k.quote.slice(0, 80)}`).join("; ")}.` : ""}`);
    if (!causes.length && !kept.length) return "";
    await this.s.append(conversationId, {
      author: "coordinator",
      runId,
      tag: "diagnosis",
      quoted: true,
      text: `I compared the failing output with and without the drafts and read what changed.${causes.length ? ` The cause:\n${causes.map((c) => `- ${causeLine(c, 160)}`).join("\n")}` : ""}${kept.length ? `\n${kept.map((k) => `- ${keptLine(k, 160)}`).join("\n")}` : ""}`,
    });
    return diagnosisNote(causes, v.broken, kept);
  }

  /**
   * Run 39, validate-input: the diagnosis named the right line, but its fix (`mode === undefined || mode !== 'no mode'
   * && …`) still threw for no mode; the planner copied it into a fix-up, and a whole round went on it before the
   * second diagnosis gave a fix that worked. Before any fix-up works on a diagnosed one-line fix, code puts that line
   * in a copy of the project with all drafts and runs the failing commands again. A fix that does not remove the
   * failure goes back to the investigator once, with what it still printed; whatever is handed on says by rule
   * whether it was tried and worked. The commands are the ones this verification ran (and the user approved) on
   * copies already; one that ran but printed the wrong thing is not tried, since passing does not show a fix.
   */
  private async withTriedFixes(
    conversationId: string,
    workspaceRoot: string,
    runId: string,
    found: Diagnosis,
    input: { userWords?: string; broken: BrokenCommand[]; files: DraftFile[]; related: RelatedFile[] },
    signal: AbortSignal,
  ): Promise<Diagnosis> {
    if (input.broken.some((b) => b.printsWrong) || !found.causes.some((c) => patchedFile(c, input.files, input.related))) return found;
    await this.tryFixes(conversationId, workspaceRoot, runId, found.causes, input, signal);
    const failed = found.causes.filter((c) => c.tried && !c.tried.works);
    if (!failed.length || found.causes.some((c) => c.tried?.works) || this.s.budget.exhausted(runId)) return found;
    let again: Diagnosis;
    try {
      again = await diagnose(this.s.coordinatorProvider(workspaceRoot, runId), { ...input, failedFixes: failed }, { signal });
    } catch (err) {
      if (signal.aborted) throw err;
      this.host.log("warn", `The second diagnosis, after a tried fix did not work, failed: ${(err as Error).message}`);
      return found;
    }
    if (!again.causes.length) return found;
    await this.tryFixes(conversationId, workspaceRoot, runId, again.causes, input, signal);
    return { causes: again.causes, kept: [...found.kept, ...again.kept.filter((k) => !found.kept.some((o) => o.path === k.path && o.quote === k.quote))] };
  }

  /** Tries each cause's one-line fix on its own fresh copy with all drafts; sets `tried` on the causes it could try. */
  private async tryFixes(conversationId: string, workspaceRoot: string, runId: string, causes: Cause[], input: { userWords?: string; broken: BrokenCommand[]; files: DraftFile[]; related: RelatedFile[] }, signal: AbortSignal): Promise<void> {
    const root = await this.host.openFolder(workspaceRoot);
    if (!root) return;
    const commands = input.broken.slice(0, 2);
    // Every file a fix may stand in, as it is now; then the one patched line on top.
    const tried = await this.tasks.load(runId);
    // An acceptance check's script is among the files, or its command could not run in the copy at all.
    const now = new Map([...pendingBase(tried.changes), ...input.files.map((f) => [f.path, f.proposed] as const), ...(tried.acceptance ?? []).flatMap((a) => (a.script ? [[a.script.file, a.script.code] as const] : []))]);
    // Only the commands this verification already ran on copies (and so were approved for this run).
    const ran = new Set(commands.map((b) => b.line));
    const rules = userRulesOf(input.userWords ?? "");
    for (const [i, c] of causes.slice(0, 3).entries()) {
      const patch = patchedFile(c, input.files, input.related);
      if (!patch) continue;
      // Third audit of 0.7.0 (Gemini), F-01: the line is the model's, written from failing output it read. It is
      // never put in a file a sub-agent could not have changed without the user, and never run without the say
      // every other command on unaccepted code needs.
      const barred = fixTrialBarred(patch.path, { keep: rules.keep, only: rules.only, sensitiveFiles: this.host.permissions().sensitiveFiles });
      if (barred) {
        this.host.log("info", `Did not try the diagnosed fix in ${safeFileName(patch.path)}: ${barred}.`);
        continue;
      }
      const withPatch = new Map([...now, [patch.path, patch.text]]);
      if (!(await this.approveFixTrial(conversationId, runId, commands.map((b) => b.line), patch.path, c, draftsOf(withPatch)))) {
        this.host.log("info", `The diagnosed fix in ${safeFileName(patch.path)} was not tried: running it was not allowed.`);
        continue;
      }
      const copy = new ScratchCopy(root, [`fixtry-${runId.slice(0, 8)}-${i}`], this.host.scratchLinkDirs?.(workspaceRoot) ?? []);
      try {
        const results = await runOnCopy(
          commands.map((b, n) => ({ name: `fix trial ${n + 1}`, command: b.line })),
          () => copy.sync(withPatch),
          signal,
          (check) => Promise.resolve(ran.has(check.command)),
          this.host.terminal?.(workspaceRoot),
        );
        if (results.length < commands.length || results.some((r) => r.skipped)) continue;
        const left = results.flatMap((r, n) => {
          if (r.passed) return [];
          const b = commands[n]!;
          // Failing only the way it did before the drafts counts as fixed: that failure is not this request's.
          if (b.before !== undefined && failedBefore(r.output, { passed: b.before === "", output: b.before }) === "before") return [];
          const added = b.before !== undefined ? splitFailures(r.output, { passed: b.before === "", output: b.before }).added : [];
          const thrown = /^\s*(?:Uncaught\s+)?\w*Error\b.*$/m.exec(r.output)?.[0]?.trim();
          return [`\`${b.line}\`: ${(added.length ? added.slice(0, 3).join(" | ") : thrown ?? outputTail(r.output) ?? "fails").slice(0, 300)}`];
        });
        c.tried = left.length ? { works: false, still: left.join("; ") } : { works: true };
        this.host.log("info", `Tried the diagnosed fix in ${patch.path} (${c.line!.slice(0, 80)}): ${left.length ? `still fails: ${c.tried.still}` : "the failing commands pass"}.`);
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          // Not a command entry: the run was on a patched copy, not the drafts, so it must never count as the
          // command's latest result (failedCommandsOf) and make the final reply say it passes.
          tag: "fix trial",
          quoted: true,
          text: `Tried the diagnosed fix on a copy of the project with all drafts (\`${c.line!.slice(0, 120)}\` in place of \`${c.quote.trim().slice(0, 120)}\` in ${patch.path}): ${left.length ? `${commands.map((b) => `\`${b.line}\``).join(" and ")} still fails, so it is not handed on as the fix.` : "the failing command passes with it. Nothing is changed yet: a fix-up makes the change as a draft."}`,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        this.host.log("warn", `Could not try the diagnosed fix: ${(err as Error).message}`);
      } finally {
        await copy.remove().catch(() => undefined);
      }
    }
  }

  /**
   * Third audit of 0.7.0 (Gemini), F-01: a fix trial ran the failing commands on a copy with a line the model had
   * just written, with no question, because the commands themselves had run before. An approval of a command is for
   * the code it ran then. With "Run commands" on the trial runs as before; with it off the user sees the line and
   * decides, once per trial, and nothing is remembered (the next trial has another line).
   */
  private async approveFixTrial(conversationId: string, runId: string, commands: string[], file: string, c: Cause, drafts: DraftsNow): Promise<boolean> {
    if (this.host.permissions().commands) return true;
    const { decision } = await this.s.waitFor(conversationId, {
      author: "coordinator",
      kind: "approval",
      runId,
      draftCount: drafts.count,
      preview: fixTrialPreview(file, c),
      text: `I'd like to try a fix before a sub-agent works on it: run ${commands.map((l) => `\`${l}\``).join(" and ")} on a copy of the project with all drafts and the one line below changed in ${safeFileName(file)}. The line was written by the model from the failing output; read it before you allow this. Nothing in your project changes. ${draftsLine(drafts)}${COMMAND_RISK} If you don't allow it, the fix is handed on without being tried.`,
    });
    return decision?.kind === "allow";
  }

  /** Plans fix-up tasks for what verification found left, and adds them to the run. Returns the tasks added. */
  async planFixUp(conversationId: string, workspaceRoot: string, runId: string, v: Verification, round: number, signal: AbortSignal): Promise<Task[]> {
    this.s.busy = "Coordinator is planning what is left…";
    this.s.changed();
    const run = await this.tasks.load(runId);
    const fileTree = await this.host.fileTree(workspaceRoot, signal).catch(() => undefined);
    // Each task's drafts with their state, so the planner sees what is finished and what still needs work.
    const draftsOf = (id: string) => (run.changes ?? []).filter((c) => c.taskId === id).map((c) => `${c.path} ${c.status}`);
    const reports: VerifyTask[] = run.tasks.map((t) => {
      const drafts = draftsOf(t.id);
      return { title: t.title, status: `${t.status.replace("_", " ")}${drafts.length ? `; drafts: ${drafts.join(", ")}` : "; no drafts"}`, summary: t.summary ?? t.error ?? "" };
    });
    // The user's own words are the instruction; the coordinator's model-written request only goes along fenced.
    const userRequest = userRequestOf(run, (await this.conversations.load(conversationId)).entries);
    const diagnosis = await this.diagnoseBroken(conversationId, workspaceRoot, runId, v, userRequest, signal);
    let result;
    const provider = this.s.coordinatorProvider(workspaceRoot, runId);
    try {
      result = await planRequest(
        provider,
        // The survey of the code made for this request goes to the fix-up planner as it went to the first plan. In the
        // final rerun of the 2026-12-07 comparison it did not: the round that was to plan "Write ANALYSIS.md" and three
        // code tasks knew nothing of what 34 readers had found, and named whole files.
        { request: fixUpRequest(userRequest, round, v.missing.length, !!diagnosis), planned: run.request.trim() === userRequest?.trim() ? undefined : run.request, fileTree, project: await WorkspaceSandbox.create(workspaceRoot).catch(() => undefined), learned: [diagnosis, fixUpNotes(v, v.checks ?? [], reports)].filter(Boolean).join("\n\n"), ...(run.survey ? { survey: digest(run.survey, digestChars(provider.contextWindow, 0.2), { pointsFirst: true, roomLines: roomLines(targetRoom(provider.contextWindow)) }), fits: fittingPlaces(run.survey, roomLines(targetRoom(provider.contextWindow))) } : {}), maxTasks: Math.min(4, Math.max(1, v.missing.length), this.host.delegationLimits().maxTasks), skills: await this.host.skills?.(workspaceRoot).catch(() => undefined) },
        { signal, onAttempt: (n, err) => n > 0 && this.host.log("warn", `Fix-up plan retry ${n}: ${err}`) },
      );
    } catch (err) {
      if (signal.aborted) throw err;
      await this.s.append(conversationId, { author: "system", runId, tone: "warning", text: `I could not plan the fix-up tasks (${(err as Error).message}), so the work stays unverified.` });
      return [];
    }
    if (isReadOnlyPlan(result.plan.tasks)) {
      await this.s.append(conversationId, { author: "system", runId, tone: "warning", text: "The fix-up plan only read files and changed nothing, so it was not started. Say what should change to finish the request." });
      return [];
    }
    // One sub-agent per file: two fix-up tasks on the same file undid each other's work in run 6E.
    // Run 8: verification named test/thermostat.test.js, which does not exist (the tests are in test.js), and two
    // fix-up rounds were scoped to it. A task scoped only to files that do not exist, that no earlier task of the run
    // was planned for and that the user never named, is left out.
    const said = (userRequest ?? "").toLowerCase();
    const invented = new Set<string>();
    for (const t of result.plan.tasks) {
      const literal = t.fileScope.filter((f) => !/[*?[{]/.test(f));
      if (!literal.length || literal.length !== t.fileScope.length) continue;
      const planned0 = new Set(run.tasks.flatMap((x) => x.fileScope));
      const exists = await Promise.all(literal.map(async (f) => planned0.has(f) || !!run.changes?.some((c) => c.path === f) || (await fileExists(workspaceRoot, f))));
      if (exists.some(Boolean) || literal.some((f) => said.includes(f.toLowerCase()))) continue;
      invented.add(t.id);
    }
    if (invented.size) {
      await this.s.append(conversationId, {
        author: "system",
        runId,
        tone: "warning",
        text: `I left out ${invented.size} fix-up task(s) for files that do not exist in the project and that you did not ask for: ${result.plan.tasks.filter((t) => invented.has(t.id)).flatMap((t) => t.fileScope).join(", ")}.`,
      });
    }
    // Run 19, rename-everywhere: "Still left" named only index.js, but the one fix-up task planned was "Fix average
    // test" on src/stats.js, for the failure that was there before the request. A task that names such a failure and
    // touches no file the missing work names is left out, unless fixing a failure is what the user asked for.
    const oldLines = asksToFixFailures(userRequest) ? [] : (v.checks ?? []).flatMap((c) => (c.failedBefore === "before" ? failureLines(c.output) : (c.oldFailures ?? [])));
    const left = v.missing.join("\n").toLowerCase();
    const oldWork = result.plan.tasks.filter((t) => aboutOldFailures([`${t.title}\n${t.instructions}`], oldLines).length > 0 && !t.fileScope.some((f) => left.includes(f.toLowerCase())));
    if (oldWork.length) {
      await this.s.append(conversationId, {
        author: "system",
        runId,
        text: `I left out ${oldWork.length} fix-up task(s) for a failure that was there before your request and that you did not ask to fix: ${oldWork.map((t) => `"${t.title}"`).join(", ")}.`,
      });
    }
    // Comparison run of 2026-12-07 (tomlkit): "Split Container into Parser/Serializer" was rejected by the review five
    // times and ran out of steps on its retry, and the second fix-up plan added the same task again: 89 more model
    // calls, the same end, and a broken draft. A fix-up works on drafts that exist. A task whose sub-agent ran out of
    // steps left none, so planning it again is the same task from nothing, with the same steps. It is left out and
    // stays not done. (A task that failed on its checks is another matter: run 65, fix-and-add-test, got it right
    // the second time.)
    const again = repeatsSpentTask(result.plan.tasks, run);
    if (again.length) {
      await this.s.append(conversationId, {
        author: "system",
        runId,
        tone: "warning",
        text: `I left out ${again.length} fix-up task(s) that would only start again a task whose sub-agent already ran out of steps or gave the task up: ${again.map((t) => `"${t.title}"`).join(", ")}. That part of your request is not done.`,
      });
    }
    const offTarget = new Set([...invented, ...oldWork.map((t) => t.id), ...again.map((t) => t.id), ...offTargetTasks(result.plan.tasks, v.missing).map((t) => t.id)]);
    if (offTarget.size) this.host.log("info", `Fix-up plan: left out ${offTarget.size} task(s) whose files the missing work does not name.`);
    if (result.plan.tasks.every((t) => offTarget.has(t.id))) return [];
    const planned = mergeSameFileTasks(result.plan.tasks.filter((t) => !offTarget.has(t.id)).map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => !offTarget.has(d)) })));
    // New ids, so they never clash with the run's earlier tasks; dependencies point at the new ids.
    const taken = new Set(run.tasks.map((t) => t.id));
    const ids = new Map<string, string>();
    for (const t of planned) {
      let id = `fix${round}-${t.id}`;
      for (let n = 2; taken.has(id); n++) id = `fix${round}-${t.id}-${n}`;
      taken.add(id);
      ids.set(t.id, id);
    }
    const added = await this.tasks.addTasks(
      runId,
      planned.map((t) => ({ ...t, id: ids.get(t.id)!, dependsOn: t.dependsOn.map((d) => ids.get(d)!).filter(Boolean) })),
    );
    for (const r of result.repairs.filter((x) => ids.has(x.taskId) && ids.has(x.addedDependency))) {
      await this.tasks.log({ runId, taskId: ids.get(r.taskId), type: "plan_repair", message: `${ids.get(r.taskId)} now waits for ${ids.get(r.addedDependency)}: ${r.reason}` });
    }
    return added;
  }

}
