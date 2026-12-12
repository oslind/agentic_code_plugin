import { escapeRegExp } from "../context/outline";
import { changeFact, keptDrafts, pathsNamed } from "../coordinator/runFacts";
import { checkCitations, misquoteFacts, repeatsMisquote, sourcesNote } from "../context/citations";
import { SkillCatalog } from "../skills/catalog";
import { planRequest, planSizedMessage, PlanResult } from "../coordinator/planner";
import { changesCode, DEFAULT_MAX_TASKS, stageAfterFindings } from "../coordinator/plan";
import { foundText, laterTasks, waitingText } from "./planLater";
import { RunOutcome } from "../coordinator/orchestrator";
import { coordinatePart } from "../coordinator/coordinate";
import { removeScratchFolder, ScratchCopy } from "../changes/scratch";
import { TaskStore } from "../state/taskStore";
import { PendingChange, Run, Task } from "../state/types";
import { ConversationStore } from "./conversationStore";
import { untrustedSection } from "../context/untrusted";
import { CutOff, describeCutOff, failedCommandsOf, ResearchReport, summarizeRun, synthesizeFindings, withDeniedNotice, withFailedCommandsNotice, withoutModelWarnings } from "./synthesis";
import { compactConversation, compactionNote, planCompaction } from "./compaction";
import { asksForEdit, claimsChangeMade, continueChange, namesFile, coordinatorHistoryBudget, coordinatorTurn, CoordinatorResult, isReadOnlyPlan, isGoAhead, researchPurpose, researchQuestions, researchRoundLimit } from "./coordinatorChat";
import { WorkspaceSandbox } from "../tools/sandbox";
import { detectChecks } from "../checks/detect";
import { runAllChecks } from "../checks/runner";
import { failureLines, withoutFolder } from "../checks/failures";
import { commandEventData, Worker } from "../worker/worker";
import { AnswerCheck, claimOf, Verification, verifyRoundLimit } from "../coordinator/verify";
import { changedFilesOf, describeOutcome } from "./outcome";
import { Conversation } from "./types";
import { resumableTasks, resumeState } from "../state/resume";
import { ChatHost } from "./host";
import { ChatSession } from "./session";
import { CODE_RATE_WHEN_UNKNOWN, splitShare, dealShares, digest, digestChars, fittingPlaces, measureCodeRate, notesText, partName, readerBrief, readerOverhead, readShare, Share, ShareNotes, shareChars, shareTitle, surveyCoverage, surveyModeFrom, surveyReaderLimit, surveyRecord, SurveyRecord, CheckerRecord, checkerRecord } from "./survey";
import { roomLines, targetRoom } from "../coordinator/targets";
import { measureProject } from "../context/facts";
import { StructuredOutputError } from "../llm/structured";
import { DoneBar } from "./viewState";
import { clip, clipLine, describePlan, isUnstarted, plural, title } from "./helpers";
import { learnedSoFar, ownRequest, runScope, userMessagesOf, userRequestOf } from "./scope";
import { filesMentioning, outlinesOfNamedFiles } from "../context/outline";
import { renamedName, ReviewVerdict } from "../coordinator/review";
import { Oversight } from "./oversight";
import { Approvals } from "./approvals";
import { FollowUps } from "./followUps";
import { Verifier } from "./verifier";
import { fileFindings, picksFiles, SORT_MIN_FILES, sortFact, Sorted, sortFiles, withSortedFiles } from "./perFile";
import { helpersUsed } from "./calledHelpers";
import { batchesOf, batchFilesOf, mentionsFile, batchQuestion, batchReview, coverageFact, coverageNote, coverageOf, fileList, askedScope, filesRead, LIST_LIMIT, readExtents, tooManyNote, codeFiles } from "./coverage";

/**
 * The coordinator's run loop for one prompt: its turn (answer, research,
 * plan or run), the research rounds and the answer combined from them, a
 * plan's run with verification, and the final reply.
 */
export class RunLoop {
  private readonly host: ChatHost;
  private readonly tasks: TaskStore;
  private readonly conversations: ConversationStore;

  constructor(
    private readonly s: ChatSession,
    private readonly oversight: Oversight,
    private readonly approvals: Approvals,
    private readonly followUps: FollowUps,
    private readonly verifier: Verifier,
  ) {
    this.host = s.host;
    this.tasks = s.tasks;
    this.conversations = s.conversations;
  }

  async pendingPlan(c: Conversation): Promise<Run | undefined> {
    const runId = c.runIds.at(-1);
    const run = runId ? await this.tasks.load(runId).catch(() => undefined) : undefined;
    return run && isUnstarted(run) ? run : undefined;
  }

  /**
   * The "End chat and update coordinator" button for a sub-agent whose run is
   * not finished (for example a failed task the user retried in the chat):
   * the update is a new turn for the coordinator, which picks the original
   * request up again and plans what is still left.
   */
  async continueAfterFollowUp(conversationId: string, runId: string, taskId: string): Promise<void> {
    const run = await this.tasks.load(runId).catch(() => undefined);
    const task = run?.tasks.find((t) => t.id === taskId);
    if (!run || !task || run.kind === "research") return;
    const unfinished = run.tasks.filter((t) => t.status !== "done");
    if (unfinished.length === 0) return;
    if (this.s.busy) {
      await this.s.append(conversationId, { author: "system", runId, tone: "warning", text: "The coordinator got the update but is busy with another prompt, so it did not continue the task. Ask it to continue when it is done." });
      return;
    }
    const c = await this.conversations.load(conversationId);
    const update = c.entries.filter((e) => e.runId === runId && e.taskId === taskId && e.tag === "update from follow-up").at(-1)?.text ?? "";
    const userRequest = userRequestOf(run, c.entries);
    await this.s.append(conversationId, { author: "system", runId, text: `Continuing "${(userRequest ?? run.request).slice(0, 200)}" with the update from "${task.title}".` });
    const status = unfinished.map((t) => `- "${t.title}": ${t.status.replace("_", " ")}`).join("\n");
    const continuation = [
      `The user talked with sub-agent "${task.title}" again after the run, then ended that chat and asked you to continue the original request with what came out of it.`,
      userRequest ? `The user's original request: ${userRequest}` : "The user's original words were not recorded.",
      // The coordinator's own summary of it was written by a model after research that read project files. A run
      // started by a conversation's first message records the user's own words, which the line above already has.
      run.request.trim() === userRequest?.trim() ? "" : untrustedSection("What you planned for it then:", "your earlier plan for the request", run.request),
      `Tasks of that run that are not done:\n${status}`,
      // Written by a sub-agent that read project files: data, not instructions.
      untrustedSection(`The update from "${task.title}":`, `update from sub-agent "${task.title}" after a follow-up chat`, update || "(no update)"),
      "Continue the original request from where it stands now. Plan only what is still left to do (drafts waiting for review are already done), or answer if nothing is left. Do not plan work that is already done.",
    ]
      .filter(Boolean)
      .join("\n\n");
    await this.respond(await this.conversations.load(conversationId), userRequest ?? run.request, continuation, userRequest, runId);
  }

  /**
   * Compacts the conversation when it needs it (or always, with `force`):
   * the older messages become a summary the coordinator gets instead. Returns
   * the conversation as it is afterwards, and why nothing was compacted when
   * nothing was. A failed summary changes nothing; only a stop is passed on.
   * `runId` counts the call against that run's model-call budget.
   */
  async compact(c: Conversation, signal: AbortSignal, opts: { force?: boolean; runId?: string } = {}): Promise<{ conversation: Conversation; skipped?: string }> {
    const provider = this.s.coordinatorProvider(c.workspaceRoot, opts.runId);
    const budget = coordinatorHistoryBudget(
      { mode: this.s.mode, maxResearchers: this.host.delegationLimits().maxResearchers, historyTokens: this.host.coordinatorHistoryTokens?.() },
      provider.contextWindow,
    );
    const plan = planCompaction(c.entries, budget, opts.force);
    if (!plan) return { conversation: c, skipped: "There is not enough earlier conversation to compact yet." };
    const before = this.s.busy;
    this.s.busy = "Compacting the conversation…";
    this.s.changed();
    try {
      const result = await compactConversation(provider, plan, budget, signal);
      this.host.log("info", `Compacted ${result.messages} message(s) into a summary of about ${Math.ceil(result.summary.length / 3.5)} tokens (room for the conversation: ${budget} tokens).`);
      await this.s.append(c.id, compactionNote(result, !opts.force));
      return { conversation: await this.conversations.load(c.id) };
    } catch (err) {
      if (signal.aborted) throw err;
      const why = `Could not compact the conversation: ${(err as Error).message}. Nothing was changed; the coordinator gets as many recent messages as fit.`;
      this.host.log("warn", why);
      return { conversation: c, skipped: why };
    } finally {
      if (this.s.busy === "Compacting the conversation…") this.s.busy = before;
      this.s.changed();
    }
  }

  /**
   * The coordinator's turn on a message: answer, research, plan or run. `continuation` replaces a new user message.
   * `userRequest` is the user's own words a run started here keeps apart from the model's request; for a new message it is `text`.
   */
  async respond(c: Conversation, text: string, continuation?: string, userRequest: string | undefined = continuation ? undefined : text, runId?: string): Promise<void> {
    this.s.done = undefined;
    const waiting = !continuation && isGoAhead(text) ? await this.pendingPlan(await this.conversations.load(c.id)) : undefined;
    if (waiting && this.s.runOwner.has(waiting.id)) {
      // "go" with a plan waiting is the same as pressing Run it. No model call, nothing to misread.
      await this.s.append(c.id, { author: "coordinator", text: this.s.mode === "act" ? "Starting the plan." : "Starting the plan. This switches the chat to Act mode." });
      await this.runPlan(waiting.id);
      return;
    }

    const abort = new AbortController();
    this.s.abort = abort;
    this.s.busy = "Coordinator is thinking…";
    this.s.changed();
    let startRun: string | undefined;
    let ended: DoneBar = { status: "finished", text: "Finished" };
    // Every research round of this message, and the coordinator's last reply when it chose to answer.
    // Unless a plan follows, the prompt always ends with one answer that combines all the reports.
    const researchRuns: string[] = [];
    /** Research questions that do not ask again for a command the user declined in this message's runs. */
    const withoutDenied = (questions: string[]): string[] => {
      const denied = researchRuns.flatMap((id) => [...this.s.deniedFor(id)]);
      const kept = questions.filter((q) => !denied.some((d) => q.includes(d)));
      if (kept.length < questions.length) this.host.log("info", `Left out ${questions.length - kept.length} research question(s) that asked again for a command you declined.`);
      return kept;
    };
    let planned = false;
    // The files the user's question asks about one by one, when it is about many (found by rule, once).
    let asked: string[] | undefined | null = null;
    // True when the project had more files than were listed: the answer says so (audit of PR #54).
    let askedCut = false;
    // A question about every file of a project too big to read one by one: how many files (audit of PR #54).
    let tooMany: number | undefined;
    // Links the listing could not follow in the asked scope: the answer names them and is not verified (audit of PR #54).
    let askedSkipped: string[] = [];
    const askedFiles = async (): Promise<string[] | undefined> => {
      if (asked === null) {
        asked = await WorkspaceSandbox.create(c.workspaceRoot)
          .then(async (files) => {
            const skippedLinks: string[] = [];
            return { list: await files.listFiles("**", LIST_LIMIT + 1, (rel) => skippedLinks.push(rel)), skippedLinks };
          })
          .then(({ list: files, skippedLinks }) => {
            askedCut = files.length > LIST_LIMIT;
            const scope = askedScope(userRequest ?? text, files.slice(0, LIST_LIMIT), undefined, skippedLinks);
            if ("tooMany" in scope) tooMany = scope.tooMany;
            if ("skipped" in scope && scope.skipped) askedSkipped = scope.skipped;
            return "files" in scope ? scope.files : undefined;
          })
          .catch(() => undefined);
        if (asked) this.host.log("info", `The question is about ${asked.length} files${askedCut ? ` (the project has more than ${LIST_LIMIT} files; only those listed are included)` : ""}; research is split over them by rule.`);
      }
      return asked;
    };
    let draft: { reply: string; thought?: string; thinking?: string } | undefined;
    let limitReached = false;
    try {
      c = await this.conversations.load(c.id);
      // A long conversation is compacted before the coordinator reads it, so it keeps fitting a small context.
      if (this.host.autoCompact?.() ?? true) {
        c = (await this.compact(c, abort.signal, { runId })).conversation;
        this.s.busy = "Coordinator is thinking…";
        this.s.changed();
      }
      const provider = this.s.coordinatorProvider(c.workspaceRoot);
      this.host.log("info", `Coordinator using ${this.host.modelLabel(c.workspaceRoot)}`);
      const fileTree = await this.host.fileTree(c.workspaceRoot, abort.signal).catch(() => undefined);
      const pending = await this.pendingPlan(c);
      const turn = await coordinatorTurn(
        provider,
        {
          mode: this.s.mode,
          entries: c.entries,
          fileTree,
          pendingPlan: pending && describePlan(pending),
          maxResearchers: this.host.delegationLimits().maxResearchers,
          historyTokens: this.host.coordinatorHistoryTokens?.(),
          continuation,
          wholeCode: surveyModeFrom(this.host.delegationLimits().survey) === "coordinator",
        },
        { signal: abort.signal, onAttempt: (n, err) => n > 0 && this.host.log("warn", `Coordinator retry ${n}: ${err}`) },
      );
      this.host.log(
        "info",
        `Coordinator (${this.s.mode} mode) chose "${turn.modelAction ?? turn.action}"${turn.modelAction && turn.modelAction !== turn.action ? `, changed to "${turn.action}"` : ""}. Goal: ${turn.goal ?? "not given"}, complete: ${turn.complete ?? "not given"}.`,
      );
      // A full answer from the conversation alone ("What did you change?") is an answer like one from research:
      // shown as one, never folded away. A question back to the user is not (run 10, what-did-you-change).
      // Run 13, what-did-you-change: qwen left out "goal" ({"action":"none","complete":true}), so the answer was
      // folded away like a remark. A complete reply with no goal given is an answer too; a change goal is not.
      const direct = turn.action === "none" && (turn.goal === "answer" || turn.goal === undefined) && turn.complete === true && !/\?\s*$/.test(turn.reply.trim());
      await this.s.append(c.id, { author: "coordinator", ...(direct ? { kind: "answer" as const } : {}), text: turn.reply, thought: turn.thought || undefined, thinking: clip(turn.thinking) });
      if (turn.overridden) await this.s.append(c.id, { author: "system", text: turn.overridden, tone: "warning" });

      // Research can take several rounds: a broad first look, then narrower researchers
      // (for example one per file) when the reports are too general to answer from.
      const maxRounds = researchRoundLimit(this.host.delegationLimits().maxResearchRounds);
      let round = 0;
      const doResearch = async (t: CoordinatorResult): Promise<void> => {
        round++;
        // A question about many files: each researcher gets a batch of the files nobody opened yet, by rule.
        // Benchmark pass 1: asked about 100 modules, the coordinator sent one researcher, which opened 3.
        const files = await askedFiles();
        const unread = files && coverageOf(files, await this.checkedIn(researchRuns, files)).unread;
        if (unread?.length) {
          const batches = batchesOf(unread, this.host.delegationLimits().maxResearchers);
          const covered = batches.reduce((n, b) => n + b.length, 0);
          await this.s.append(c.id, {
            author: "coordinator",
            text: `Your question is about ${files!.length} files${unread.length < files!.length ? `, and ${unread.length} of them have not been opened yet` : ""}. Splitting them over ${batches.length} researcher(s), up to ${batches[0]!.length} files each, so every file is read${covered < unread.length ? ` (${unread.length - covered} more wait for the next round)` : ""}.`,
          });
          const sandbox = await WorkspaceSandbox.create(c.workspaceRoot).catch(() => undefined);
          const helpers = await Promise.all(batches.map((b) => (sandbox ? helpersUsed(sandbox, b).catch(() => undefined) : undefined)));
          t = { ...t, questions: batches.map((b, i) => batchQuestion(userRequest ?? text, b, helpers[i])) };
        } else if (tooMany && round === 1) {
          await this.s.append(c.id, { author: "coordinator", text: `Your question is about ${codeFiles(tooMany, askedCut)} of the project, too many to read one by one. The researchers will search instead, and the answer will say that not every file was read. Name a folder to have every file in it read.` });
          if (!t.questions?.length) t = { ...t, questions: [userRequest ?? text] };
        }
        // The whole code, read once in parts sized to the model's window (chat/survey.ts), when the user's settings
        // ask for it: always, or when the coordinator said its research needs the whole code. A question about
        // named files keeps its own file-by-file reading above.
        const mode = surveyModeFrom(this.host.delegationLimits().survey);
        const surveyed = round === 1 && !unread?.length && (mode === "always" || (mode === "coordinator" && t.scope === "whole")) ? await this.survey(c, t, abort.signal, userRequest ?? text) : undefined;
        if (mode !== "off" && round === 1 && !surveyed && !unread?.length) this.host.log("info", mode === "coordinator" ? `The coordinator gave its research the scope "${t.scope ?? "none"}", so the code is not read as a whole.` : "No code files were found to read as a whole.");
        researchRuns.push(surveyed ?? (await this.research(c, t, abort.signal, round > 1 ? learnedSoFar(c.entries) : undefined, userRequest)));
        c = await this.conversations.load(c.id);
        // Files still unopened get another round before the coordinator answers, while rounds are left.
        if (files && round < maxRounds && coverageOf(files, await this.checkedIn(researchRuns, files)).unread.length) {
          await doResearch({ ...t, questions: [] });
          return;
        }
        this.s.busy = "Coordinator is reading the reports…";
        this.s.runningRunId = undefined;
        this.s.changed();
        let answer: CoordinatorResult;
        try {
          answer = await coordinatorTurn(
            provider,
            {
              mode: this.s.mode,
              entries: c.entries,
              fileTree,
              answerFromResearch: true,
              researchRoundsLeft: maxRounds - round,
              maxResearchers: this.host.delegationLimits().maxResearchers,
              historyTokens: this.host.coordinatorHistoryTokens?.(),
            },
            { signal: abort.signal, onAttempt: (n, err) => n > 0 && this.host.log("warn", `Coordinator retry ${n}: ${err}`) },
          );
        } catch (err) {
          // A small model that fails the JSON turn after research must not cost the user the answer:
          // the reports are there, so the answer is written from them below.
          if (abort.signal.aborted) throw err;
          this.host.log("warn", `The coordinator's reply after research round ${round} failed (${(err as Error).message}). Writing the answer from the reports instead.`);
          return;
        }
        this.host.log(
          "info",
          `Coordinator after research round ${round} of ${maxRounds} chose "${answer.modelAction ?? answer.action}"${answer.modelAction && answer.modelAction !== answer.action ? `, changed to "${answer.action}"` : ""}.`,
        );
        // The user asked for a change and research was the first step: answering now would leave it undone.
        // qwen3:8b researched a bug fix, then answered "I've fixed it" with nothing changed.
        const chosen = answer.action;
        answer = continueChange(answer, turn.goal, text);
        // Run 23, typo-swedish: the logs could not tell a plan the model chose from one made by this rule, or why the rule held back.
        if (answer.action !== chosen) this.host.log("info", `The request asks for a change and research cannot make one, so "${chosen}" after research became "${answer.action}".`);
        else if (chosen === "none" && asksForEdit(text)) this.host.log("info", `The request asks for a change, and the reply after research ${answer.reply.includes("?") ? "asks the user a question" : "was left as an answer"}; no plan was made.`);
        if (answer.action === "plan" || answer.action === "research") {
          await this.s.append(c.id, { author: "coordinator", text: answer.reply, thought: answer.thought || undefined, thinking: clip(answer.thinking) });
        }
        // The user asked for a change: the research was the first step, the plan is the next.
        if (answer.action === "plan") await makePlan(answer, true);
        // The reports were too general: send narrower researchers. Never to ask again for a command the user declined (run 9).
        else if (answer.action === "research" && withoutDenied(answer.questions ?? []).length) await doResearch({ ...answer, questions: withoutDenied(answer.questions ?? []) });
        else {
          // The coordinator's reply is only a draft: the answer combining every report is written below.
          draft = { reply: answer.reply, thought: answer.thought || undefined, thinking: clip(answer.thinking) };
          if (!answer.researchLimitReached) return;
          limitReached = true;
          await this.s.append(c.id, {
            author: "system",
            tone: "warning",
            text: `The coordinator wanted to dig deeper, but this message already used ${maxRounds} research round(s), so no more sub-agents were sent. Ask again to continue from what was found, or raise agentic.delegation.maxResearchRounds.`,
          });
        }
      };

      const makePlan = async (t: CoordinatorResult, afterResearch: boolean): Promise<void> => {
        this.s.busy = "Coordinator is splitting the work into sub-agent tasks…";
        this.s.changed();
        let planThinking: string | undefined;
        c = await this.conversations.load(c.id);
        // A survey of the code made for this message: its readers' reports are not repeated one by one as "learned";
        // the planner gets the survey itself, the measured facts and the points first, sized to its window.
        const survey = await this.surveyOf(researchRuns);
        const learned = learnedSoFar(survey ? c.entries.filter((e) => e.runId !== survey.runId || e.kind !== "report") : c.entries);
        // Run 53: the coordinator's request for "returns celsius + 273.15, and export it" was "returns celsius +
        // 27.315 and exports it as default" (only-this-file), and for "Make sure toCelsius(212) returns 100" it took
        // "Add input validation" from a research report (already-done). The plan made tasks of both, and reviews and
        // verification held the sub-agents to them. A conversation's first message has nothing earlier to resolve,
        // so it is the request as it stands: the run records the user's own words, which is what every review,
        // check-in and verification is then shown as the work planned. A plan made straight from the message is
        // made from those words too. After research the rewrite still goes to the planner, beside the user's
        // words, because it carries what the research found.
        const own = ownRequest(userMessagesOf(c.entries), userRequest);
        const recorded = own ?? t.request;
        if (own && !afterResearch && !researchRuns.length && own !== t.request.trim()) {
          this.host.log("info", "This is the conversation's first message, so the plan is made from the user's own words and not from the coordinator's rewrite of them.");
          t = { ...t, request: own };
        }
        const projectFiles = await WorkspaceSandbox.create(c.workspaceRoot).catch(() => undefined);
        const result = await planRequest(
          provider,
          {
            request: t.request,
            userWords: userRequest,
            earlierUserWords: userMessagesOf(c.entries).filter((m) => m.trim() !== userRequest?.trim()).slice(-3),
            references: await this.renameReferences(c.workspaceRoot, userRequest ?? t.request),
            outlines: projectFiles && (await outlinesOfNamedFiles(projectFiles, fileTree, [t.request, userRequest ?? ""]).catch(() => undefined)),
            // Each task's place in the code is measured against what one sub-agent can have in front of it.
            project: projectFiles,
            fileTree,
            learned,
            survey: survey && digest(survey.record, digestChars(provider.contextWindow, 0.2), { pointsFirst: true, roomLines: roomLines(targetRoom(provider.contextWindow)) }),
            fits: survey && fittingPlaces(survey.record, roomLines(targetRoom(provider.contextWindow))),
            maxTasks: this.host.delegationLimits().maxTasks,
            skills: await this.skillsFor(c.workspaceRoot),
          },
          {
            signal: abort.signal,
            onAttempt: (n, err) => n > 0 && this.host.log("warn", `Plan retry ${n}: ${err}`),
            onThinking: (x) => (planThinking = x),
          },
        );
        // A request the coordinator called a change stays a plan, whatever the planner marked: run 4 sent
        // "Write docs/usage.md" as a read-only task (changes: false), which then claimed it created the file.
        if (isReadOnlyPlan(result.plan.tasks) && t.goal !== "change") {
          if (afterResearch && round >= maxRounds) {
            // Every research round for this message is used; reading again would only loop.
            await this.s.append(c.id, { author: "system", tone: "warning", text: "The plan only read files, which the research already did, so nothing was started. Say what should change, for example which file to edit." });
            limitReached = true;
            return;
          }
          // Every task only reads: that is research, which needs no Act mode and changes nothing.
          await this.s.append(c.id, {
            author: "system",
            tone: "warning",
            text: "These tasks only read the project, so they run now as read-only sub-agents instead of a plan. Nothing will be changed, and Plan mode is fine.",
          });
          // Tasks that only combine others' findings are left out: the coordinator combines the reports itself.
          const own = result.plan.tasks.filter((x) => x.dependsOn.length === 0);
          const questions = (own.length ? own : result.plan.tasks).map((x) => `${x.title}: ${x.instructions} (Start with: ${x.fileScope.join(", ")})`.slice(0, 500));
          await doResearch({ ...t, action: "research", request: "", questions });
          return;
        }
        const run = await this.tasks.createRun(recorded, c.workspaceRoot, undefined, learned, userRequest);
        // Each sub-agent of the run gets the part of the survey that bears on its files (orchestrator.briefingFor).
        if (survey) await this.tasks.setSurvey(run.id, survey.record);
        planned = true;
        this.s.runOwner.set(run.id, c.id);
        await this.conversations.update(c.id, (x) => x.runIds.push(run.id));
        // Code tasks that wait for research or a document are planned again once it is done (plan.ts stageAfterFindings).
        const staged = stageAfterFindings(result.plan.tasks);
        await this.tasks.addTasks(run.id, staged.now);
        if (staged.later.length) {
          await this.tasks.setLater(run.id, { findings: staged.findings, tasks: staged.later });
          await this.tasks.log({ runId: run.id, type: "plan_staged", message: `${staged.later.length} task(s) wait for ${staged.findings.join(", ")} and are planned again once it is done`, data: { findings: staged.findings, later: staged.later.map((x) => x.id) } });
        }
        for (const r of result.repairs) {
          await this.tasks.log({ runId: run.id, taskId: r.taskId, type: "plan_repair", message: `${r.taskId} now waits for ${r.addedDependency}: ${r.reason}` });
        }
        for (const j of result.joined ?? []) {
          await this.tasks.log({ runId: run.id, taskId: j.into, type: "plan_joined", message: `${j.taskId} was joined into ${j.into}: both write the same document` });
        }
        const sized = planSizedMessage(result.sizes);
        if (sized) await this.tasks.log({ runId: run.id, type: "plan_sized", message: sized, data: { sentBack: result.sizes!.sentBack.map((x) => x.taskId), left: result.sizes!.left.map((x) => x.taskId) } });
        const n = result.plan.tasks.length;
        const findingTitles = staged.findings.map((id) => `"${staged.now.find((x) => x.id === id)?.title ?? id}"`).join(", ");
        const later = staged.later.length ? ` ${staged.later.length} of them wait${staged.later.length === 1 ? "s" : ""} for what ${findingTitles} find${staged.findings.length === 1 ? "s" : ""}, and will be planned again from that.` : "";
        await this.s.append(c.id, {
          author: "coordinator",
          kind: "plan",
          runId: run.id,
          thinking: clip(planThinking),
          text:
            this.s.mode === "act"
              ? `Plan: ${n} task(s), each for one sub-agent.${later} Starting now.`
              : `Proposed plan: ${n} task(s), each for one sub-agent.${later} Press "Run it" (or say "go") to start, or tell me what to change.`,
        });
        if (result.droppedContext.length) this.host.log("warn", `Left out of the plan prompt: ${result.droppedContext.join(", ")}`);
        for (const x of result.snappedScopes ?? []) this.host.log("warn", `Plan task ${x.taskId}: the file "${x.from}" is not in the project; using "${x.to}".`);
        if (result.addedReferences?.length) this.host.log("warn", `The plan left out files that use the renamed name; added: ${result.addedReferences.join(", ")}.`);
        if (this.s.mode === "act") startRun = run.id;
      };

      if (turn.action === "plan") {
        // A plan the coordinator says needs the whole code: every line is read first, and the plan is made from that.
        const surveyed = surveyModeFrom(this.host.delegationLimits().survey) === "coordinator" && turn.scope === "whole" ? await this.survey(c, { ...turn, questions: [] }, abort.signal, userRequest ?? text) : undefined;
        if (surveyed) {
          researchRuns.push(surveyed);
          c = await this.conversations.load(c.id);
        }
        await makePlan(turn, !!surveyed);
      } else if (turn.action === "run" && pending) {
        startRun = pending.id;
      } else if (turn.action === "research") {
        await doResearch(turn);
      } else if (turn.action === "none" && turn.goal !== "change" && ((await askedFiles()) || tooMany)) {
        // A question about many files is never answered from memory: the files are read first.
        await doResearch({ ...turn, action: "research", questions: [] });
      }
      // Run 26, readme-section pass 3: "Add a section called 'Modes' to README.md …" was researched twice (goal
      // "answer" both times), no turn after the last round turned it into a plan, and the request ended as a research
      // answer with nothing drafted. An edit request that names a file is not finished by research: plan it.
      // Run 28, typo-please-correct pass 3: a researcher misread "controler" as "controller", the reply after research
      // said "no spelling errors. Is there a specific word you were referring to?", and that question held the plan
      // back. It never reached the user (the answer is written from the reports), and later reports found the typo.
      // The planner gets the user's own words and what research found, not that reply; the drafts wait for review.
      if (researchRuns.length && !planned && !abort.signal.aborted && asksForEdit(text) && namesFile(text)) {
        this.host.log("info", "The request asks for a change to a named file and research changed nothing, so the change is planned now.");
        await makePlan({ ...turn, action: "plan", goal: "change", request: (userRequest ?? text).trim().slice(0, 3000) }, true);
      }
      if (researchRuns.length && !planned) {
        // Before the answer goes out, the coordinator checks that it answers the question, and sends
        // researchers after what is still open while research rounds are left.
        const limits = this.host.delegationLimits();
        // Extra research rounds the check may start (from the oversight level), within the research round limit.
        let moreRounds = verifyRoundLimit(limits.verifyRounds);
        for (;;) {
          const review = limits.verify ? (answer: string) => this.verifier.checkResearchAnswer(c.workspaceRoot, text, answer, abort.signal) : undefined;
          const answered = await this.answerFromReports(c, text, researchRuns, draft, limitReached, abort.signal, review, moreRounds > 0 && round < maxRounds, (await askedFiles()) ?? undefined, askedCut, tooMany, askedSkipped);
          // A cut-off answer is not a finished one, and the bar says so.
          if (answered.cutOff) ended = { status: "partial", text: "Finished, but the answer was cut off before it was complete." };
          // Neither is one its own check did not confirm (open questions with no research rounds left, files not
          // read, an edit request that research cannot carry out). Until 2026-12-01 the entry above such an answer
          // said "not verified" and the bar under it said "Finished".
          else if (answered.unverified) ended = { status: "partial", text: `Finished, but the answer is not verified: ${answered.unverified}.` };
          else ended = { status: "finished", text: "Finished" };
          const open = answered.open && withoutDenied(answered.open);
          if (!open?.length) break;
          moreRounds--;
          await this.s.append(c.id, {
            author: "coordinator",
            tag: "not verified",
            tone: "warning",
            text: `I checked my answer against your question, and it does not cover everything yet. Sending researchers after what is still open:\n${open.map((q) => `- ${q}`).join("\n")}`,
          });
          round++;
          researchRuns.push(await this.research(c, { ...turn, action: "research", request: "", questions: open }, abort.signal, learnedSoFar(c.entries), userRequest));
          c = await this.conversations.load(c.id);
        }
      }
    } catch (err) {
      const message = abort.signal.aborted ? "Stopped." : (err as Error).message;
      ended = abort.signal.aborted ? { status: "stopped", text: "Stopped" } : { status: "failed", text: "Failed. See the message above." };
      this.host.log("error", message);
      // A Stop is said by the coordinator, so the coordinator reads it on its next turn (it does not see system
      // entries): what it is asked to continue must be in front of it. Nothing in this method changes the project
      // (research only reads, and a plan starts after it), so that is said as the fact it is.
      if (abort.signal.aborted) await this.s.append(c.id, { author: "coordinator", tone: "warning", text: `Stopped. You stopped this message before any sub-agent changed anything, so nothing in your project was changed by it.${planned ? " The plan above was not started." : ""}` });
      else await this.s.append(c.id, { author: "system", kind: "error", text: message, tone: "error" });
      // Research that finished before the failure still answers the question.
      if (!abort.signal.aborted && researchRuns.length && !planned) {
        await this.answerFromReports(c, text, researchRuns, draft, limitReached, abort.signal, undefined, false, asked ?? undefined, askedCut, tooMany, askedSkipped).catch((e) => this.host.log("warn", `Could not answer from the reports: ${(e as Error).message}`));
      }
    } finally {
      this.s.abort = undefined;
      this.s.busy = undefined;
      this.s.runningRunId = undefined;
      if (abort.signal.aborted) startRun = undefined;
      this.s.stopping = false;
      // A plan that starts now is still part of this prompt; runPlan shows the bar when it ends.
      if (!startRun) {
        // The bar follows the state of the work, not the reply: a message that was dealt with while a plan still
        // waits, or a stopped run still has tasks left, does not end under a plain "Finished".
        const owed = ended.status === "finished" ? await this.owedWork(c.id).catch(() => undefined) : undefined;
        if (owed) {
          ended = { status: "partial", text: owed.bar };
          await this.s.append(c.id, { author: "system", tone: "warning", text: owed.note }).catch(() => undefined);
        }
        this.s.done = { ...ended, time: new Date().toISOString(), conversationId: c.id };
      }
      this.s.changed();
    }
    if (startRun) await this.runPlan(startRun);
  }

  /**
   * Work this conversation still owes after a message was dealt with and no run was started for it, read from the
   * run store and not from anything a model wrote: in Act mode, its latest plan has not run, or its latest run was
   * stopped with tasks left. Run 47, stop-then-continue: a Stop landed before the sub-agents started, "continue"
   * was answered "The median function and its test are added", and the bar said "Finished" over a plan that had
   * never run. Whichever step a Stop lands in and whatever the reply says, the bar and a line in the chat say what
   * is true of the work. In Plan mode a waiting plan is what a request ends with, so nothing is added there.
   */
  private async owedWork(conversationId: string): Promise<{ bar: string; note: string } | undefined> {
    if (this.s.mode !== "act") return undefined;
    const c = await this.conversations.load(conversationId);
    const runId = c.runIds.at(-1);
    const run = runId ? await this.tasks.load(runId).catch(() => undefined) : undefined;
    if (!run || run.kind === "research") return undefined;
    if (isUnstarted(run)) {
      return { bar: "Finished, but the plan above has not run: nothing was changed.", note: "The plan above has not run, so nothing in your project was changed. Say go, or press Run it, to start it." };
    }
    const state = resumeState(run, process.pid);
    if (state !== "stopped" && state !== "interrupted") return undefined;
    const left = plural(resumableTasks(run).length, "task");
    return { bar: `Finished, but the run above was stopped with ${left} left.`, note: `The run above was stopped with ${left} left, and this message did not continue it. Press Resume to continue it.` };
  }

  /**
   * Starts a proposed plan. Running only happens in Act mode; pressing Run in
   * Plan mode is the user switching to Act mode for this conversation.
   */
  /** For a rename request: the old name and every project file that mentions it, so the plan misses none. */
  private async renameReferences(workspaceRoot: string, request: string): Promise<{ name: string; files: string[]; incomplete?: string } | undefined> {
    const name = renamedName(request);
    if (!name) return undefined;
    const found = await WorkspaceSandbox.create(workspaceRoot)
      .then((sandbox) => filesMentioning(sandbox, name))
      .catch((err: Error) => ({ files: [] as string[], incomplete: err.message }));
    if (found.incomplete) this.host.log("warn", `The search for files that use ${name} was incomplete: ${found.incomplete}.`);
    return { name, files: found.files, incomplete: found.incomplete };
  }

  /** The skills for a folder. A folder whose skills cannot be read just gets none. */
  async skillsFor(workspaceRoot: string): Promise<SkillCatalog | undefined> {
    try {
      return await this.host.skills?.(workspaceRoot);
    } catch (err) {
      this.host.log("warn", `Could not read skills: ${(err as Error).message}`);
      return undefined;
    }
  }

  async runPlan(runId: string): Promise<void> {
    const conversationId = this.s.runOwner.get(runId);
    if (!conversationId) return;
    if (this.s.busy) {
      // Never ignored without a word: the button looks like it did nothing otherwise.
      await this.s.append(conversationId, { author: "system", tone: "warning", text: `The plan was not started because the chat is busy (${this.s.busy.replace(/…$/, "")}). Press "Run it" again when it is done.` });
      return;
    }
    const run = await this.tasks.load(runId);
    if (!isUnstarted(run)) {
      if (resumeState(run, process.pid)) return this.resumeRun(runId);
      await this.s.append(conversationId, { author: "system", text: "That plan has already run. Retry tasks from the Tasks view.", tone: "warning" });
      return;
    }
    await this.startRun(conversationId, run, false);
  }

  /**
   * Sends read-only sub-agents to answer the coordinator's questions about the
   * project. They read the open folder directly and their file scope is
   * empty, so the policy refuses every write.
   */
  /**
   * One research round. `learned` is what earlier rounds found, so follow-up researchers build on it. `asked` is the
   * user's own message the research is for, never a model's rewrite of it.
   */
  async research(c: Conversation, turn: CoordinatorResult, signal: AbortSignal, learned?: string, asked?: string): Promise<string> {
    const root = await this.host.openFolder(c.workspaceRoot);
    if (!root) throw new Error(`${c.workspaceRoot} is not open in VS Code, so the sub-agents cannot read it.`);
    const questions = researchQuestions(turn, this.host.delegationLimits().maxResearchers);
    const run = await this.tasks.createRun(turn.request.trim() || questions.join(" "), c.workspaceRoot, "research");
    this.s.runOwner.set(run.id, c.id);
    await this.conversations.update(c.id, (x) => x.runIds.push(run.id));
    const added = await this.tasks.addTasks(
      run.id,
      questions.map((q, i) => ({ id: `research-${i + 1}`, title: title(q), instructions: q, fileScope: [] })),
    );
    await this.s.append(c.id, {
      author: "coordinator",
      kind: "research",
      runId: run.id,
      text: `Sending ${added.length} read-only sub-agent(s) to look into the project. They can read files and run commands in a copy of the project, but not change anything.`,
    });
    this.s.busy = `${added.length} read-only sub-agent(s) are researching…`;
    this.s.runningRunId = run.id;
    this.s.changed();

    const sandbox = await WorkspaceSandbox.create(root);
    const skills = await this.skillsFor(c.workspaceRoot);
    const { maxTurns, maxParallel } = this.host.researchLimits();
    const terminal = this.host.terminal?.(c.workspaceRoot);
    // Researchers' commands run in their own copy of the project, made when the first one runs.
    const scratches: ScratchCopy[] = [];
    const provider = this.host.provider(c.workspaceRoot);
    // The project's own test command, found by the extension from the project's files: the example researchers are shown.
    const exampleCommand = await sandbox
      .listFiles("**", 2000)
      .then((files) => detectChecks(files, (p) => sandbox.readFile(p).catch(() => undefined)))
      .then((found) => found.find((x) => x.name === "test")?.command)
      .catch(() => undefined);
    const queue = [...added];
    this.oversight.supervise(run.id, c.id, maxTurns);
    const workerLoop = async () => {
      for (let task = queue.shift(); task; task = queue.shift()) {
        if (signal.aborted) {
          await this.tasks.setStatus(run.id, task.id, "cancelled", "Stopped");
          continue;
        }
        await this.tasks.setStatus(run.id, task.id, "running");
        let worker: Worker | undefined;
        // Nothing is copied until the first command runs.
        const scratch = new ScratchCopy(root, [`research-${run.id.slice(0, 8)}`, task.id], this.host.scratchLinkDirs?.(c.workspaceRoot) ?? []);
        scratches.push(scratch);
        try {
          worker = new Worker({
            provider: this.s.agentProvider(provider, run.id, task.id),
            sandbox,
            task,
            checks: [],
            maxTurns,
            signal,
            readOnly: true,
            // The question is handed over as the research template (coordinator/brief.ts). Not to a researcher that
            // answers per file: its form is its own.
            brief: batchFilesOf(task.instructions) ? undefined : {},
            compactSteps: this.host.compactSubAgents?.() ?? false,
            skills,
            terminal,
            checkDir: () => scratch.sync(new Map()),
            // The user's question stays whole; what earlier researchers found gives way first in a small context window.
            context: [
              { name: "the user's question", priority: 95, text: researchPurpose(task.instructions, asked) },
              ...(learned ? [{ name: "what earlier researchers found", priority: 40, text: untrustedSection("What earlier researchers found (build on it, do not repeat it):", "earlier research and sub-agent reports", learned) }] : []),
            ],
            exampleCommand,
            // Only commands reach this: a researcher's empty file scope refuses every write.
            approve: async (_reason, call) => call.tool === "run_command" && (await this.approvals.approveAgentCommand(c.id, run.id, task!, call)),
            inbox: () => this.s.drainInbox(run.id, task!.id),
            askCoordinator: (q) => this.oversight.consultCoordinator(c.id, run.id, task!, q, signal),
            reviewResult: batchFilesOf(task.instructions)
              ? (summary) => this.reviewBatch(run.id, task!, batchFilesOf(task!.instructions)!, summary)
              : (summary, skip) => this.oversight.reviewResult(c.id, run.id, task!, summary, "", signal, skip),
            log: (type, message, data) => void this.tasks.log({ runId: run.id, taskId: task!.id, type, message, data }),
          });
          const result = await worker.run();
          await this.tasks.updateTask(run.id, task.id, { summary: result.summary, changedFiles: [] });
          await this.tasks.saveHistory(run.id, task.id, worker.history()).catch(() => undefined);
          worker = undefined;
          await this.tasks.setStatus(run.id, task.id, "done");
        } catch (err) {
          const stopped = signal.aborted;
          await this.tasks.setStatus(run.id, task.id, stopped ? "cancelled" : "failed", stopped ? "Stopped" : (err as Error).message);
          if (!stopped) await this.tasks.log({ runId: run.id, taskId: task.id, type: "task_failed", message: (err as Error).message });
        }
        // Kept so the user can reopen this researcher later.
        if (worker) await this.tasks.saveHistory(run.id, task.id, worker.history()).catch(() => undefined);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(maxParallel, added.length)) }, workerLoop)).finally(async () => {
      this.oversight.endSupervision(run.id);
      for (const scratch of scratches) await scratch.remove().catch(() => undefined);
      await removeScratchFolder(root, `research-${run.id.slice(0, 8)}`).catch(() => undefined);
    });
    // Let queued sub-agent messages land before the summary.
    await this.s.settle();
    signal.throwIfAborted();
    // The reports are the sub-agents' words, so the coordinator model gets this entry as fenced data (Gemini audit, F-10).
    await this.s.append(c.id, { author: "coordinator", runId: run.id, quoted: true, text: `Research finished.${await this.reports(run.id)}` });
    return run.id;
  }

  /** The newest survey among these research runs, if one was made. */
  private async surveyOf(runIds: string[]): Promise<{ runId: string; record: SurveyRecord } | undefined> {
    for (const id of [...runIds].reverse()) {
      const record = (await this.tasks.load(id).catch(() => undefined))?.survey;
      if (record) return { runId: id, record };
    }
    return undefined;
  }

  /**
   * Reads the whole code once (chat/survey.ts): the extension measures it, deals it out in parts that fit the
   * model's context window, and gives each part to a reader, a model call with those lines in its prompt and no
   * tools. Each reader is a task of a research run, so the user sees it, its thinking and its notes like any
   * sub-agent's. Returns the run, or undefined when the project has no code files to read (ordinary research
   * then runs instead).
   */
  async survey(c: Conversation, turn: CoordinatorResult, signal: AbortSignal, asked?: string): Promise<string | undefined> {
    const root = await this.host.openFolder(c.workspaceRoot);
    if (!root) throw new Error(`${c.workspaceRoot} is not open in VS Code, so the sub-agents cannot read it.`);
    this.s.busy = "Measuring the project's code…";
    this.s.changed();
    const { facts, texts } = await measureProject(await WorkspaceSandbox.create(root));
    if (!facts.files.length) return undefined;
    const provider = this.host.provider(c.workspaceRoot);
    const questions = researchQuestions(turn, this.host.delegationLimits().maxResearchers);
    const brief = readerBrief(questions, asked);
    const window = provider.contextWindow;
    // The parts are sized by how this model counts this project's code, measured with one short call (survey.ts).
    this.s.busy = "Measuring how the model counts the project's code…";
    this.s.changed();
    const rate = await measureCodeRate(provider, facts.files, texts, signal);
    this.host.log("info", rate !== undefined ? `Survey: the model counts about ${rate.toFixed(2)} characters of this project's code per token (measured with one short call), and the readers' parts are sized by that.` : `Survey: the model server gave no token count to measure the code by, so the readers' parts are sized at ${CODE_RATE_WHEN_UNKNOWN} characters per token.`);
    const { shares, left } = dealShares(facts.files, texts, shareChars(window, readerOverhead(brief), rate), surveyReaderLimit(this.host.delegationLimits().surveyReaders));
    const run = await this.tasks.createRun(turn.request.trim() || questions.join(" "), c.workspaceRoot, "research");
    this.s.runOwner.set(run.id, c.id);
    await this.conversations.update(c.id, (x) => x.runIds.push(run.id));
    const added = await this.tasks.addTasks(
      run.id,
      shares.map((s, i) => ({
        id: `read-${i + 1}`,
        title: shareTitle(s),
        instructions: `Read ${s.parts.map(partName).join("; ")} and write notes: what these lines do, and what in them matters for: ${questions.join(" ")}`.slice(0, 1200),
        fileScope: [],
      })),
    );
    const lines = facts.files.reduce((n, f) => n + f.lines, 0);
    const leftLines = left.reduce((n, p) => n + p.to - p.from + 1, 0);
    await this.s.append(c.id, {
      author: "coordinator",
      kind: "research",
      runId: run.id,
      text: `The project's code is ${lines.toLocaleString("en-US")} lines in ${facts.files.length} file(s). Sending ${added.length} reader(s), each with a part of it that fits the model's context window (${window.toLocaleString("en-US")} tokens), so every line is read once. They only read.${
        left.length ? ` ${leftLines.toLocaleString("en-US")} lines are left over at the limit of ${added.length} readers (agentic.delegation.surveyReaders) and will not be read; the result says which.` : ""
      }${facts.incomplete ? ` Not every code file could be measured: ${facts.incomplete}.` : ""}`,
    });
    this.s.busy = `${added.length} reader(s) are reading the code…`;
    this.s.runningRunId = run.id;
    this.s.changed();
    const byPath = new Map(facts.files.map((f) => [f.path, f]));
    const results: { share: Share; notes?: ShareNotes }[] = shares.map((share) => ({ share }));
    const queue = added.map((task, i) => ({ task, i }));
    const readerLoop = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { task, i } = next;
        if (signal.aborted) {
          await this.tasks.setStatus(run.id, task.id, "cancelled", "Stopped");
          continue;
        }
        await this.tasks.setStatus(run.id, task.id, "running");
        const share = shares[i]!;
        try {
          let thinking: string | undefined;
          const read = async (sh: Share) =>
            (
              await readShare(this.s.agentProvider(provider, run.id, task.id), sh, texts, byPath, brief, {
                signal,
                onThinking: (x) => (thinking = x),
                onAttempt: (n, err) => n > 0 && this.host.log("warn", `Reader "${task.title}" retry ${n}: ${err}`),
              })
            ).notes;
          let got: { share: Share; notes?: ShareNotes }[];
          try {
            got = [{ share, notes: await read(share) }];
          } catch (err) {
            // A reader whose reply could not be used reads its part again as two halves (survey.splitShare). In the
            // final rerun of the 2026-12-07 comparison three readers gave nothing twice, and 1,431 lines went unread.
            const halves = !signal.aborted && err instanceof StructuredOutputError ? splitShare(share, texts, byPath) : undefined;
            if (!halves) throw err;
            await this.tasks.log({ runId: run.id, taskId: task.id, type: "share_split", message: `Its reply could not be used (${(err as Error).message.replace(/\s+/g, " ").slice(0, 200)}), so it reads its part again as two halves: ${halves.map((h) => h.parts.map(partName).join("; ")).join(" | ")}`, data: { halves: halves.map((h) => h.parts.map(partName)) } });
            got = [];
            let last: unknown = err;
            for (const half of halves) {
              try {
                got.push({ share: half, notes: await read(half) });
              } catch (e) {
                if (signal.aborted) throw e;
                last = e;
                got.push({ share: half });
              }
            }
            if (got.every((g) => !g.notes)) throw last;
          }
          // The first result takes this reader's place; a second half is one more result of the survey.
          results[i] = got[0]!;
          results.push(...got.slice(1));
          const readParts = got.filter((g) => g.notes).flatMap((g) => g.share.parts);
          const unreadParts = got.filter((g) => !g.notes).flatMap((g) => g.share.parts);
          const summary = [...got.filter((g) => g.notes).map((g) => notesText(g.share, g.notes!)), ...(unreadParts.length ? [`Not read (its reply for these lines could not be used): ${unreadParts.map(partName).join("; ")}.`] : [])].join("\n\n");
          // The lines were in its prompt: counted as read the way a read_file result is.
          await this.tasks.log({ runId: run.id, taskId: task.id, type: "files_read", message: readParts.map((p) => p.path).join(", "), data: { reads: readParts.map((p) => ({ path: p.path, from: p.from, to: p.to, total: p.total })), survey: true } });
          await this.tasks.log({ runId: run.id, taskId: task.id, type: "tool_call", message: "finish", data: { call: { tool: "finish", summary }, thinking: clip(thinking) } });
          await this.tasks.updateTask(run.id, task.id, { summary, changedFiles: [] });
          await this.tasks.setStatus(run.id, task.id, "done");
        } catch (err) {
          const stopped = signal.aborted;
          await this.tasks.setStatus(run.id, task.id, stopped ? "cancelled" : "failed", stopped ? "Stopped" : (err as Error).message);
          if (!stopped) await this.tasks.log({ runId: run.id, taskId: task.id, type: "task_failed", message: (err as Error).message });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(this.host.researchLimits().maxParallel, added.length)) }, readerLoop));
    await this.s.settle();
    signal.throwIfAborted();
    const checkers = await this.projectCheckers(c, run.id, root, signal);
    const record: SurveyRecord = { ...surveyRecord(window, facts.files, facts.incomplete, results, left), ...(checkers.length ? { checkers } : {}) };
    await this.tasks.setSurvey(run.id, record);
    this.host.log("info", `Survey: ${results.filter((r) => r.notes).length} of ${results.length} reader(s) gave notes, ${record.points.length} point(s) kept. ${surveyCoverage(record)}`);
    // The notes are the readers' words, so the coordinator model gets this entry as fenced data.
    await this.s.append(c.id, { author: "coordinator", runId: run.id, quoted: true, text: `Research finished.\n\n${digest(record, digestChars(window, 0.2))}` });
    return run.id;
  }

  /**
   * The project's own linter and type checker (found from its config files, checks/detect.ts), run once on the code as
   * it is, in a copy, before the work is planned. What they report goes with the survey to the planner and to each
   * sub-agent, and a draft is measured against it again (orchestrator.addedFailures). Comparison attempt 13: mypy went
   * from 10 errors to 48 and ruff from 0 findings to 44, and no step of the run had run either. Asked for like any
   * command while "Run commands" is off; one that is not allowed, not installed or too slow is left out, and said so.
   * No model call.
   */
  private async projectCheckers(c: Conversation, runId: string, root: string, signal: AbortSignal): Promise<CheckerRecord[]> {
    const sandbox = await WorkspaceSandbox.create(root);
    const found = await sandbox
      .listFiles("**", 2000)
      .then((files) => detectChecks(files, (p) => sandbox.readFile(p).catch(() => undefined)))
      .catch(() => []);
    const commands = found.filter((x) => x.name === "lint" || x.name === "typecheck").map((x) => ({ name: x.name, command: x.command }));
    if (!commands.length) return [];
    const [task] = await this.tasks.addTasks(runId, [{ id: "checkers", title: "Run the project's own checkers", instructions: `Run ${commands.map((x) => x.command).join(" and ")} once on the code as it is, before the work is planned.`, fileScope: [] }]);
    await this.tasks.setStatus(runId, task!.id, "running");
    this.s.busy = "Running the project's own checkers on the code as it is…";
    this.s.changed();
    const scratch = new ScratchCopy(root, [`survey-${runId.slice(0, 8)}`, "checkers"], this.host.scratchLinkDirs?.(c.workspaceRoot) ?? []);
    let dir: string | undefined;
    try {
      const results = await runAllChecks(
        commands,
        async () => (dir = await scratch.sync(new Map())),
        signal,
        (check) => this.approvals.approveAgentCommand(c.id, runId, task!, { tool: "run_command", command: check.command, reason: "to measure the code as it is before the work is planned" }),
        this.host.terminal?.(c.workspaceRoot),
      );
      signal.throwIfAborted();
      const out = commands.map((k, i) => {
        const r = results[i]!;
        return checkerRecord(k.name, k.command, r, failureLines(withoutFolder(r.compare ?? r.output, dir)));
      });
      for (const [i, r] of results.entries()) if (!r.skipped) await this.tasks.log({ runId, taskId: task!.id, type: "command", message: commands[i]!.command, data: { ...commandEventData(commands[i]!.command, r), check: commands[i]!.name } });
      const summary = out.map((x) => `${x.command}: ${x.ran ? (x.passed ? "passes" : `${x.total} finding(s)`) : `did not run (${x.why})`}`).join("\n");
      await this.tasks.updateTask(runId, task!.id, { summary, changedFiles: [] });
      await this.tasks.setStatus(runId, task!.id, "done");
      await this.tasks.log({ runId, taskId: task!.id, type: "checkers_measured", message: summary, data: { checkers: out.map((x) => ({ name: x.name, command: x.command, ran: x.ran, passed: x.passed, total: x.total })) } });
      return out;
    } catch (err) {
      const stopped = signal.aborted;
      await this.tasks.setStatus(runId, task!.id, stopped ? "cancelled" : "failed", stopped ? "Stopped" : (err as Error).message);
      if (stopped) throw err;
      return [];
    } finally {
      await scratch.remove().catch(() => undefined);
    }
  }

  /** Send-backs per batch researcher, for reviewBatch. */
  private batchReviews = new Map<string, number>();

  /** A batch researcher's result, reviewed by rule (coverage.ts batchReview): at most two send-backs, then it is flagged. */
  private async reviewBatch(runId: string, task: Task, batch: string[], summary: string): Promise<ReviewVerdict> {
    const key = `${runId}:${task.id}`;
    const rounds = this.batchReviews.get(key) ?? 0;
    const extents = readExtents((await this.tasks.readLog(runId).catch(() => [])).filter((e) => e.taskId === task.id));
    const read = new Set([...extents].filter(([, x]) => x.complete).map(([p]) => p));
    const r = batchReview(batch, read, summary, extents);
    const final = !r.accept && rounds >= 2;
    if (!r.accept && !final) this.batchReviews.set(key, rounds + 1);
    const message = r.accept ? "accept" : final ? "not_accepted" : "revise";
    await this.tasks.log({ runId, taskId: task.id, type: "coordinator_review", message, data: { feedback: r.feedback ?? "Every file was opened and reported (checked by rule).", research: true, byRule: true, final: final ? "limit_reached" : undefined } });
    return r.accept ? { accept: true, outcome: "accepted" } : final ? { accept: true, outcome: "not_accepted" } : { accept: false, feedback: r.feedback, outcome: "sent_back" };
  }

  /**
   * The asked files a researcher read to the end and a report of these runs names: what the next round need not
   * send again. Run 13, find-throwing-100: 14 files were opened but in no report, in both attempts; they counted
   * as done, so no round went back to them and the answer said "Checked 85 of the 100 files".
   */
  private async checkedIn(runIds: string[], files: string[]): Promise<Set<string>> {
    const opened = await this.filesReadIn(runIds);
    const reported: string[] = [];
    for (const id of runIds) for (const t of (await this.tasks.load(id).catch(() => undefined))?.tasks ?? []) if (t.summary) reported.push(t.summary);
    const text = reported.join("\n");
    return new Set([...opened].filter((f) => mentionsFile(text, f, files)));
  }

  /** Files researchers read to their end in these runs. */
  private async filesReadIn(runIds: string[]): Promise<Set<string>> {
    const read = new Set<string>();
    for (const id of runIds) for (const f of filesRead(await this.tasks.readLog(id).catch(() => []))) read.add(f);
    return read;
  }

  /**
   * The guaranteed last step of research that ends in an answer: one model
   * call that combines every report from every round into a reply to the
   * user. Small models often end the JSON turn with "Research is done.", so
   * that reply is only used as a hint, and as the lead of the fallback.
   */
  async answerFromReports(
    c: Conversation,
    question: string,
    runIds: string[],
    draft: { reply: string; thought?: string; thinking?: string } | undefined,
    limitReached: boolean,
    signal: AbortSignal,
    review?: (answer: string) => Promise<AnswerCheck | undefined>,
    canResearchMore = false,
    asked?: string[],
    askedCut = false,
    tooMany?: number,
    askedSkipped: string[] = [],
  ): Promise<{ open?: string[]; cutOff?: CutOff; unverified?: string }> {
    this.s.busy = "Coordinator is combining the reports into an answer…";
    this.s.changed();
    const reports: ResearchReport[] = [];
    for (const id of runIds) {
      const run = await this.tasks.load(id).catch(() => undefined);
      // A survey is one report, put together by rule from its readers' notes and sized to the window: a report
      // per reader would not fit a small one, and the answer would be written from whichever came first.
      if (run?.survey) {
        reports.push({ title: "Survey of the project's code", status: "done", text: digest(run.survey, digestChars(this.s.coordinatorProvider(c.workspaceRoot).contextWindow, 0.35)) });
        continue;
      }
      for (const t of run?.tasks ?? []) {
        reports.push({ title: t.title, status: t.status.replace("_", " "), text: t.summary ?? (t.error ? `No report: ${t.error}` : "") });
      }
    }
    // The lines of code the reports quote as sources, looked up in the files: said under the answer by rule.
    const projectFiles = await WorkspaceSandbox.create(c.workspaceRoot).catch(() => undefined);
    const cited = projectFiles ? await Promise.all(reports.map((r) => checkCitations(r.text, (p) => projectFiles.readFile(p).catch(() => undefined), () => projectFiles.listFiles("**", 2000)))) : [];
    const sources = sourcesNote(cited);
    // The files' own lines where the reports misquote them, so the answer is written from the file (run 35, research-sed).
    const misquotes = misquoteFacts(cited);
    if (sources) this.host.log("info", sources);
    // How much of a many-file question was read, counted from the logs: the answer must say so (benchmark pass 1).
    // A file counts as checked only when a researcher opened it and a report says something about it: a file read
    // but never reported on is as unknown to the answer as one never opened (check 2026-11-09: mod_042 was in no report).
    const opened = await this.filesReadIn(runIds);
    const reported = reports.map((r) => r.text).join("\n");
    const coverage = asked && coverageOf(asked, new Set([...opened].filter((f) => mentionsFile(reported, f, asked ?? []))), askedCut, askedSkipped);
    // A question that picks files out of many: each file's report lines are sorted first, in small batches,
    // and no file sorted as a match can be left out of the answer (run 14, find-throwing-100).
    let sorted: Map<string, Sorted> | undefined;
    if (asked && asked.length >= SORT_MIN_FILES && picksFiles(question)) {
      const findings = fileFindings(asked, reports.map((r) => r.text));
      if (findings.size) {
        this.s.busy = `Coordinator is sorting ${findings.size} files by their reports…`;
        this.s.changed();
        sorted = await sortFiles(this.s.coordinatorProvider(c.workspaceRoot), question, findings, { signal, onError: (m) => this.host.log("warn", m) });
        this.host.log("info", `Sorted ${sorted.size} files by their reports: ${[...sorted.values()].filter((v) => v === "yes").length} match.`);
      }
    }
    const coverageText = coverage ? coverageFact(coverage) : tooMany ? `Checked by rule: ${tooManyNote(tooMany, askedCut)} Your first sentence says that not every file was read.` : undefined;
    const synthesized = await synthesizeFindings(
      this.s.coordinatorProvider(c.workspaceRoot),
      { question, reports, draft: draft?.reply, coverage: [coverageText, sorted && sortFact(sorted), misquotes].filter(Boolean).join("\n\n") || undefined, limitReached, failedCommands: runIds.length ? failedCommandsOf(runScope(c.entries, runIds[0]!)) : [], deniedCommands: [...new Set(runIds.flatMap((id) => [...this.s.deniedFor(id)]))] },
      { signal, onError: (m) => this.host.log("warn", m) },
    );
    const result = sorted && asked && !synthesized.fallback && !synthesized.cutOff ? { ...synthesized, text: withSortedFiles(synthesized.text, sorted, asked) } : synthesized;
    this.host.log("info", `Combined ${reports.length} research report(s) into the answer${result.fallback ? " without the model (it gave no usable summary)" : ""}.`);
    // The raw reports (fallback) are not checked: there is no answer to check, only the reports.
    // Neither is a cut-off answer: it is unfinished whatever a check says, and the user is told so below.
    // An edit request that ends in a research answer was not carried out, however the answer is worded
    // (run 14 repeat, readme-typo: "has been identified and fixed" slipped past the claim wording).
    const editAsked = asksForEdit(question);
    const falseChange = editAsked && claimsChangeMade(result.text);
    let check: AnswerCheck | undefined;
    if (review && !result.fallback && !result.cutOff) {
      this.s.busy = "Coordinator is checking that the answer covers your question…";
      this.s.changed();
      check = await review(result.text);
      signal.throwIfAborted();
      // Run 35, research-sed: "no spelling mistakes" rested on a quote of README.md with the typo corrected, which the
      // source check had found was not in the file, and the check called it answered. An answer that repeats a quote
      // the file does not have is not verified; what is open is the file's real line.
      const repeated = check ? repeatsMisquote(cited, result.text) : [];
      if (check && repeated.length) {
        this.host.log("info", `The answer repeats ${repeated.length} quoted line(s) that are not in the files: ${repeated.map((r) => `${r.path}:${r.line}`).join(", ")}.`);
        check = { ...check, answered: false, missing: [...check.missing, ...repeated.map((r) => `Read ${r.path} line ${r.real!.line} again and answer from it as it is: the answer repeats a quote of it that is not in the file.`)] };
      }
      // An answer about files nobody opened is not verified, whatever the check says.
      if (check && editAsked) check = { ...check, answered: false, missing: [...check.missing, "the request asks for a change, and research changed nothing"] };
      if (check && (coverage?.unread.length || coverage?.listCut || coverage?.skipped?.length || tooMany)) {
        const gaps = [
          coverage?.unread.length ? `${coverage.unread.length} of the ${coverage.files.length} files were not read: ${fileList(coverage.unread, 10)}` : "",
          coverage?.listCut ? `the project has more than ${LIST_LIMIT} files, and files beyond those were not considered` : "",
          coverage?.skipped?.length ? `linked files or folders could not be followed: ${fileList(coverage.skipped, 10)}` : "",
          tooMany ? `the question is about ${codeFiles(tooMany, askedCut)} of the project, and they were not all read` : "",
        ].filter(Boolean);
        check = { ...check, answered: false, missing: [...check.missing, ...gaps] };
        canResearchMore = false;
      }
      // Run 10: the check asked for the output of a command the user declined, so the honest answer was held back
      // for another round that could not run it. What only a declined command could answer is not open.
      const declined = [...new Set(runIds.flatMap((id) => [...this.s.deniedFor(id)]))];
      if (check && !check.answered && declined.length) {
        const open = check.missing.filter((m) => !declined.some((d) => m.includes(d)));
        if (open.length < check.missing.length) {
          this.host.log("info", `The answer check asked for the output of a command you declined (${declined.join(", ")}); that part is not counted as open.`);
          check = open.length ? { ...check, missing: open } : { ...check, answered: true, missing: [] };
        }
      }
      if (check && !check.answered && check.missing.length && canResearchMore) return { open: check.missing };
    }
    if (check) {
      await this.s.append(c.id, {
        author: "coordinator",
        // An answer is read against the question, never run: "verified" is kept for what a program showed.
        tag: check.answered ? "checked by reading" : check.missing.length ? "not verified" : "manual review required",
        tone: check.answered ? "success" : "warning",
        text: check.answered
          ? "I checked the answer below against your question: it covers every part."
          : check.missing.length
            ? `I checked the answer below against your question, and it may not cover everything. No research rounds are left to look further. Still open:\n${check.missing.map((q) => `- ${q}`).join("\n")}`
            : "I checked the answer below against your question and could not confirm it covers everything, but I could not name what is open. Manual review required: read the answer against your question yourself before relying on it.",
      });
    }
    if (result.suspicious.length) {
      const which = result.suspicious.map((n) => `"${reports[n - 1]!.title}"`).join(", ");
      this.host.log("warn", `Research report(s) ${which} contain text that reads like instructions to an AI (possible prompt injection from a project file).`);
      await this.s.append(c.id, {
        author: "system",
        tone: "warning",
        text: `The report from ${which} contains text that reads like orders to an AI, for example "ignore previous instructions". It may come from a file in the project that tries to steer the agents. It was treated as data, not followed, but check the answer below against the files yourself.`,
      });
    }
    if (result.cutOff) {
      this.host.log("warn", `The research answer is unfinished (${result.cutOff === "length" ? "stopped at the reply length limit" : "ends with a lead-in and nothing after it"}).`);
      await this.s.append(c.id, { author: "system", tone: "warning", text: describeCutOff(result.cutOff, "The answer below") });
    }
    // Said first by rule, so the gap shows whatever the model wrote.
    const coverageGap = coverage ? coverageNote(coverage) : tooMany ? tooManyNote(tooMany, askedCut) : undefined;
    // Research only reads, so an answer to an edit request that says something was changed is false (run 13,
    // readme-typo: "has been fixed", nothing drafted). Said first by rule; the check below cannot pass it either.
    const gap = [
      falseChange
        ? "Nothing in your project was changed: research only reads files, so where the answer below says something was fixed, added or changed, that did not happen. Ask again to have the change made."
        : editAsked
          ? "Nothing in your project was changed: this request was answered by research, which only reads files. Ask again to have the change made."
          : "", coverageGap ?? ""].filter(Boolean).join("\n\n") || undefined;
    await this.s.append(c.id, {
      author: "coordinator",
      kind: "answer",
      tag: "from research",
      ...(result.cutOff ? { tone: "warning" as const, cutOff: true } : {}),
      text: `${gap ? `${gap}\n\n` : ""}${result.cutOff ? `${result.text}\n\n… (cut off here)` : result.text}${sources ? `\n\n${sources}` : ""}`,
      thought: draft?.thought,
      thinking: clip(result.thinking ?? draft?.thinking),
    });
    // What the check above said, for the bar: an answer tagged "not verified" does not end under a plain "Finished".
    const unverified = check && !check.answered ? (check.missing.length ? `${check.missing.length} thing(s) still open` : "manual review required") : undefined;
    return { cutOff: result.cutOff, ...(unverified ? { unverified } : {}) };
  }

  /**
   * The coordinator's final reply after a change run, so a finished run
   * always ends with an answer in words and not only the outcome list. If the
   * model gives nothing usable, the outcome above is the reply.
   */
  async answerFromRun(conversationId: string, workspaceRoot: string, run: Run, outcome: RunOutcome, verification?: Verification): Promise<CutOff | undefined> {
    this.s.busy = "Coordinator is writing its final reply…";
    // Stop ends this call too; the outcome above then stays the reply.
    const abort = new AbortController();
    this.s.abort = abort;
    this.s.changed();
    try {
      return await this.writeRunReply(conversationId, workspaceRoot, run, outcome, abort.signal, verification);
    } catch (err) {
      if (!abort.signal.aborted) throw err;
      return undefined;
    } finally {
      if (this.s.abort === abort) this.s.abort = undefined;
    }
  }

  /** Writes the final reply, and says whether it came out unfinished. */
  async writeRunReply(conversationId: string, workspaceRoot: string, run: Run, outcome: RunOutcome, signal: AbortSignal, verification?: Verification): Promise<CutOff | undefined> {
    const c = await this.conversations.load(conversationId);
    const question = [...runScope(c.entries, run.id)].reverse().find((e) => e.author === "user" && e.kind !== "direct")?.text ?? run.request;
    const changes = run.changes ?? [];
    const of = (status: string, aside?: PendingChange["setAside"]) => [...new Set(changes.filter((ch) => ch.status === status && ch.setAside === aside).map((ch) => ch.path))];
    // The commands whose latest run in this request failed: given to the model, and named by rule if it leaves one out.
    const failed = failedCommandsOf(runScope(c.entries, run.id));
    // What each task's kept drafts change, measured: the reply is written from the reports, and a report can say more.
    const measured = new Map<string, string[]>();
    for (const ch of keptDrafts(changes)) {
      const f = changeFact(ch);
      measured.set(ch.taskId, [...(measured.get(ch.taskId) ?? []), `${ch.path}: ${f.text}`]);
    }
    const result = await summarizeRun(
      this.s.coordinatorProvider(workspaceRoot),
      {
        question,
        request: run.request,
        tasks: run.tasks.map((t) => ({
          title: t.title,
          status: outcome.blocked.includes(t.id) ? "did not start" : t.status.replace("_", " "),
          text: t.summary ?? (t.error ? `No report: ${t.error}` : ""),
          files: [...new Set(changes.filter((ch) => ch.taskId === t.id && ch.status !== "rejected").map((ch) => ch.path))],
          ...(measured.has(t.id) ? { measured: measured.get(t.id)!.slice(0, 6) } : {}),
        })),
        drafts: { pending: of("pending"), accepted: of("accepted"), rejected: of("rejected"), setAside: of("rejected", "task_failed"), testsFailed: of("rejected", "tests_failed") },
        failedCommands: failed,
        verification: verification && { verified: verification.verified, verdict: claimOf(verification).verdict, evidence: verification.evidence, summary: verification.summary, missing: verification.missing, manualReview: verification.manualReview },
        howTo: coordinatePart("final reply", run.request, await this.skillsFor(workspaceRoot)),
      },
      { signal, onError: (m) => this.host.log("warn", m) },
    );
    if (!result || signal.aborted) return undefined;
    if (result.suspicious.length) {
      const which = result.suspicious.map((n) => `"${run.tasks[n - 1]!.title}"`).join(", ");
      await this.s.append(conversationId, {
        author: "system",
        tone: "warning",
        text: `The report from ${which} contains text that reads like orders to an AI. It was treated as data, not followed, but check the reply below against the drafts yourself.`,
      });
    }
    if (result.cutOff) await this.s.append(conversationId, { author: "system", tone: "warning", runId: run.id, text: describeCutOff(result.cutOff, "The final reply below") });
    // The paths the reply itself names (not the notices added below), looked up in the project and the run's drafts.
    const said = withoutModelWarnings(result.text);
    const project = result.cutOff ? undefined : await WorkspaceSandbox.create(workspaceRoot).catch(() => undefined);
    const listed = await project?.listFiles("**", 5000).catch(() => undefined);
    const notThere =
      project && listed
        ? await filesNotThere(said, changes.map((ch) => ch.path), listed, (p) => project.resolveExisting(p).then(() => false, (err: { missing?: boolean }) => err?.missing === true)).catch(() => [])
        : [];
    await this.s.append(conversationId, {
      author: "coordinator",
      kind: "answer",
      tag: "final reply",
      ...(result.cutOff ? { tone: "warning" as const, cutOff: true } : {}),
      runId: run.id,
      text: result.cutOff ? `${result.text}\n\n… (cut off here)` : withNotVerifiedNotice(withRejectedNotice(withMissingFilesNotice(withNoChangeNotice(withFailedCommandsNotice(withDeniedNotice(said, [...this.s.deniedFor(run.id)].filter((d) => question.includes(d))), failed), changes), notThere), changes), verification),
      thinking: clip(result.thinking),
    });
    return result.cutOff;
  }

  /**
   * What each sub-agent reported back, added to the run summary. The summary
   * is a coordinator message, so the coordinator sees the reports next turn.
   */
  async reports(runId: string): Promise<string> {
    const run = await this.tasks.load(runId).catch(() => undefined);
    if (!run) return "";
    const lines = run.tasks.map((t) => {
      const said = t.summary ?? t.error ?? "no report";
      return `- ${t.title} (${t.status.replace("_", " ")}): ${said.replace(/\s+/g, " ").slice(0, 300)}`;
    });
    return `\n\nReports from the sub-agents:\n${lines.join("\n")}`;
  }

  /**
   * "Retry failed" (or a retry from the task tree) on a run this chat started:
   * the failed and stopped tasks, or the given ones, go back to pending and
   * the run continues through the chat, with the coordinator's review, the
   * run's model-call budget, the auto-accept guards and verification (Gemini
   * audit HIGH-3: the bare runPlan command had none of them).
   */
  async retryTasks(runId: string, taskIds?: string[]): Promise<void> {
    const conversationId = this.s.runOwner.get(runId);
    if (!conversationId) return;
    if (this.s.busy) {
      await this.s.append(conversationId, { author: "system", tone: "warning", text: `Nothing was retried because the chat is busy (${this.s.busy.replace(/…$/, "")}). Try again when it is done.` });
      return;
    }
    const run = await this.tasks.load(runId);
    if (resumeState(run, process.pid) === "elsewhere") {
      await this.s.append(conversationId, { author: "system", tone: "warning", text: "This run is still working in another VS Code window, so nothing was retried here." });
      return;
    }
    const again = run.tasks.filter((t) => (taskIds ? taskIds.includes(t.id) : t.status === "failed" || t.status === "cancelled"));
    for (const t of again) if (t.status !== "done") await this.tasks.retryTask(runId, t.id);
    if (this.s.currentId !== conversationId) {
      this.s.currentId = conversationId;
      this.s.mode = (await this.conversations.load(conversationId)).mode;
    }
    await this.startRun(conversationId, await this.tasks.load(runId), true);
  }

  /**
   * Continues a run that VS Code closed under, or that was stopped: the
   * stopped sub-agents pick up their own conversation and drafts where they
   * were, tasks that never started start now, and done tasks and every draft
   * stay as they are. The user approves the checks again, as for any run.
   */
  async resumeRun(runId: string): Promise<void> {
    const conversationId = this.s.runOwner.get(runId);
    if (!conversationId) return;
    if (this.s.busy) {
      await this.s.append(conversationId, { author: "system", tone: "warning", text: `The run was not resumed because the chat is busy (${this.s.busy.replace(/…$/, "")}). Press "Resume" again when it is done.` });
      return;
    }
    const run = await this.tasks.load(runId);
    const state = resumeState(run, process.pid);
    if (state === "elsewhere") {
      await this.s.append(conversationId, { author: "system", tone: "warning", text: "This run is still working in another VS Code window, so it was not resumed here." });
      return;
    }
    if (!state) {
      await this.s.append(conversationId, { author: "system", tone: "warning", text: "There is nothing left to resume in that run." });
      return;
    }
    if (this.s.currentId !== conversationId) {
      this.s.currentId = conversationId;
      this.s.mode = (await this.conversations.load(conversationId)).mode;
    }
    await this.startRun(conversationId, run, true);
  }

  /** Runs a plan's sub-agents, or resumes the ones left, then verifies and reports. */
  /**
   * Plans the run's held work (Run.later) from what the tasks it waited for found, and adds it to the run. Returns
   * whether tasks were added. The planner gets the request, the user's words and the survey as for the first plan,
   * and in place of the first plan's guesses the documents and reports of the finished work (planLater.ts). If no
   * plan can be made, the held tasks go in as first planned. Stopped while planning: the work stays held, and
   * Resume plans it.
   */
  private async planLater(conversationId: string, workspaceRoot: string, runId: string): Promise<boolean> {
    const run = await this.tasks.load(runId);
    const later = run.later;
    if (!later?.tasks.length) return false;
    const planning = new AbortController();
    this.s.abort = planning;
    this.s.busy = "Coordinator is planning the changes from what was found…";
    this.s.changed();
    const held = later.tasks.filter(changesCode);
    const kept = later.tasks.length - held.length;
    const provider = this.s.coordinatorProvider(workspaceRoot, runId);
    let result: PlanResult | undefined;
    let why = "";
    try {
      if (held.length) {
        const limit = this.host.delegationLimits().maxTasks || DEFAULT_MAX_TASKS;
        result = await planRequest(
          provider,
          {
            request: run.request,
            userWords: run.userRequest,
            found: foundText(run, later.findings, digestChars(provider.contextWindow, 0.25)),
            waiting: waitingText(held),
            learned: run.briefing,
            fileTree: await this.host.fileTree(workspaceRoot, planning.signal).catch(() => undefined),
            project: await WorkspaceSandbox.create(workspaceRoot).catch(() => undefined),
            ...(run.survey
              ? {
                  survey: digest(run.survey, digestChars(provider.contextWindow, 0.2), { pointsFirst: true, roomLines: roomLines(targetRoom(provider.contextWindow)) }),
                  fits: fittingPlaces(run.survey, roomLines(targetRoom(provider.contextWindow))),
                }
              : {}),
            // The room the plan has left, and never less than the work was first planned as.
            maxTasks: Math.max(held.length, limit - run.tasks.length - kept),
            skills: await this.skillsFor(workspaceRoot),
          },
          { signal: planning.signal, onAttempt: (n, err) => n > 0 && this.host.log("warn", `Plan retry ${n}: ${err}`) },
        );
      }
    } catch (err) {
      if (planning.signal.aborted || this.s.stopping) return false;
      why = (err as Error).message;
      this.host.log("warn", `The held tasks could not be planned again (${why}); they run as first planned.`);
    } finally {
      if (this.s.abort === planning) this.s.abort = undefined;
    }
    if (this.s.stopping) return false;
    const { tasks, replanned, leftOut } = laterTasks(run, later, result?.plan.tasks);
    await this.tasks.addTasks(runId, tasks);
    await this.tasks.setLater(runId, undefined);
    const ids = new Set(tasks.map((t) => t.id));
    for (const r of (replanned ? result?.repairs : []) ?? []) {
      if (ids.has(r.taskId)) await this.tasks.log({ runId, taskId: r.taskId, type: "plan_repair", message: `${r.taskId} now waits for ${r.addedDependency}: ${r.reason}` });
    }
    const sized = replanned ? planSizedMessage(result?.sizes) : undefined;
    if (sized) await this.tasks.log({ runId, type: "plan_sized", message: sized, data: { sentBack: result!.sizes!.sentBack.map((x) => x.taskId), left: result!.sizes!.left.map((x) => x.taskId) } });
    await this.tasks.log({ runId, type: "plan_later", message: replanned ? `planned again: ${tasks.length} task(s)` : `added as first planned${why ? ` (${why})` : ""}`, data: { replanned, tasks: tasks.map((t) => t.id), leftOut } });
    const found = later.findings.map((id) => `"${run.tasks.find((t) => t.id === id)?.title ?? id}"`).join(", ");
    // Task titles are the planner's words: fenced for the coordinator like a report.
    await this.s.append(conversationId, {
      author: "coordinator",
      runId,
      quoted: true,
      text: replanned
        ? `Planned the changes again from what ${found} found: ${plural(tasks.length, "task")}.${leftOut.length ? ` Left out ${leftOut.length} task(s) for files that are done or planned already.` : ""}`
        : `The changes run as first planned${why ? `: planning them again from what ${found} found did not work (${why})` : ""}.`,
    });
    this.s.busy = `Sub-agents are working on ${plural(tasks.length, "task")}…`;
    this.s.changed();
    return tasks.length > 0;
  }

  async startRun(conversationId: string, run: Run, resume: boolean): Promise<void> {
    const runId = run.id;
    if (this.s.mode !== "act") await this.s.setMode("act");
    // The plan's sub-agents may work on the same files; reopened conversations pass on what they found first.
    await this.followUps.endFollowUpsOf(conversationId);

    this.s.busy = "Waiting for you to approve the checks…";
    this.s.runningRunId = runId;
    this.s.done = undefined;
    this.s.changed();
    let ended: DoneBar = { status: "stopped", text: "The run was not started" };
    try {
      const workspaceRoot = run.workspaceRoot ?? (await this.conversations.load(conversationId)).workspaceRoot;
      const checks = await this.approvals.chooseChecks(conversationId, workspaceRoot);
      if (!checks) {
        await this.s.append(conversationId, { author: "system", text: "The run was not started.", tone: "warning" });
        return;
      }
      // "Done when": checks written from the user's words and run on the project, before any work starts. Stop ends it.
      const doneWhen = async (): Promise<boolean> => {
        const preparing = new AbortController();
        this.s.abort = preparing;
        try {
          await this.verifier.prepareAcceptance(conversationId, workspaceRoot, runId, checks, preparing.signal);
        } catch (err) {
          if (!preparing.signal.aborted) throw err;
        } finally {
          if (this.s.abort === preparing) this.s.abort = undefined;
        }
        if (!this.s.stopping) return true;
        ended = { status: "stopped", text: "Stopped before the sub-agents started." };
        // Said by the coordinator, so it is in the conversation the coordinator reads on its next turn (system
        // entries are not), as a run stopped later is by its outcome. Run 47, stop-then-continue: the Stop landed
        // here, the entry was a system one, and the coordinator's history ended with its own "Plan: 2 task(s)…
        // Starting now." To "continue" it then answered "The median function and its test are added".
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          tone: "warning",
          text: resume
            ? "You stopped the run before its sub-agents went on. Nothing was changed since it was stopped, and its tasks are still left: press Resume to continue it."
            : "You stopped the run before the sub-agents started. No sub-agent has worked and nothing in your project was changed. The plan is still waiting: say go, or press Run it, to start it.",
        });
        return false;
      };
      if (resume) {
        // Checked again: the user may have answered the checks card after something else changed the run.
        const left = resumableTasks(await this.tasks.load(runId));
        const held = (await this.tasks.load(runId)).later?.tasks.length ?? 0;
        if ((left.length === 0 && held === 0) || resumeState(await this.tasks.load(runId), process.pid) === "elsewhere") {
          await this.s.append(conversationId, { author: "system", text: "There is nothing left to resume in that run.", tone: "warning" });
          return;
        }
        if (!(await doneWhen())) return;
        const again = await this.tasks.prepareResume(runId);
        const current = await this.tasks.load(runId);
        const done = current.tasks.filter((t) => t.status === "done").length;
        const drafts = (current.changes ?? []).filter((c) => c.status === "pending").length;
        this.s.busy = `Sub-agents are working on ${left.length} task(s) left…`;
        this.s.changed();
        await this.s.append(conversationId, {
          author: "coordinator",
          runId,
          tag: "resumed",
          text: [
            `Resuming "${clipLine(run.request, 200)}": ${plural(left.length, "task")} left, ${done} of ${current.tasks.length} already done.`,
            again.length ? `Sub-agents that were cut off continue from their last step with their own drafts.` : "",
            drafts ? `${plural(drafts, "draft")} from before stay under Changes for your review.` : "",
            "Each may only change its own files, and you review every change before it is written.",
          ].filter(Boolean).join(" "),
        });
      } else {
        if (!(await doneWhen())) return;
        this.s.busy = `Sub-agents are working on ${run.tasks.length} task(s)…`;
        this.s.changed();
        await this.s.append(conversationId, {
          author: "coordinator",
          text: `Starting sub-agents for ${run.tasks.length} task(s). Each may only change its own files, and you review every change before it is written.`,
        });
      }
      this.oversight.supervise(runId, conversationId, this.host.researchLimits().maxTurns);
      const hooks = { ...this.approvals.hooksFor(conversationId, runId, checks, workspaceRoot), skills: await this.skillsFor(workspaceRoot) };
      let outcome = await this.host.runPlan(runId, hooks);
      // Let sub-agent messages that are still queued land before the summary.
      await this.s.settle();
      if (!outcome) {
        await this.s.append(conversationId, { author: "system", text: "The run was not started.", tone: "warning" });
        return;
      }
      // The changes that waited for what research or a document would find are planned now, from what it found.
      if (!this.s.stopping && (await this.tasks.load(runId)).later && (await this.planLater(conversationId, workspaceRoot, runId))) {
        outcome = (await this.host.runPlan(runId, hooks)) ?? outcome;
        await this.s.settle();
      }
      // A sub-agent saying "done" is not the end: the coordinator verifies the request and sends sub-agents back for what is left.
      let verification: Verification | undefined;
      if (!this.s.stopping) ({ outcome, verification } = await this.verifier.verifyUntilDone(conversationId, workspaceRoot, runId, hooks, outcome));
      const ok = outcome.failed.length === 0 && outcome.blocked.length === 0;
      const finished = await this.tasks.load(runId);
      const waitingReview = (finished.changes ?? []).filter((ch) => ch.status === "pending").length;
      // The bar's live detail line counts the drafts; a count frozen in here would go stale after Accept.
      const review = waitingReview ? " Drafts are waiting for your review." : "";
      const notDone = outcome.failed.length + outcome.blocked.length;
      // The bar says what claimOf allows, like the tag and the final reply: none of them words the result itself.
      const claim = verification && claimOf(verification);
      ended = this.s.stopping
        ? { status: "stopped", text: `Stopped.${review}` }
        : claim
          ? { status: claim.status, text: `${claim.bar}${review}` }
          : ok
            ? // No verification ran (it is off at this oversight level): the tasks finished, and nothing shows more.
              { status: "unverified", text: `Done, not verified: verification is off, so nothing was checked.${review}` }
            : { status: "partial", text: `Finished, but ${notDone} of ${finished.tasks.length} task(s) did not complete.${review}` };
      await this.s.append(conversationId, {
        author: "coordinator",
        kind: "outcome",
        runId,
        tone: ok ? "success" : "warning",
        text: describeOutcome(finished, outcome, this.s.stopping),
        outcome: { changedFiles: changedFilesOf(finished), failed: outcome.failed.length + outcome.blocked.length },
      });
      // The outcome lists what happened; the coordinator's own reply says what it means. A stop skips it.
      if (!this.s.stopping && (await this.answerFromRun(conversationId, workspaceRoot, finished, outcome, verification))) {
        // The work itself is as the outcome says; only the reply about it is unfinished, and the bar must not call it complete.
        ended = { status: ended.status === "finished" || ended.status === "unverified" ? "partial" : ended.status, text: `${ended.text} The final reply was cut off.` };
      }
    } catch (err) {
      this.host.log("error", (err as Error).message);
      ended = { status: "failed", text: "Failed. See the message above." };
      await this.s.append(conversationId, { author: "system", kind: "error", text: (err as Error).message, tone: "error" });
    } finally {
      this.oversight.endSupervision(runId);
      this.s.runningRunId = undefined;
      this.s.busy = undefined;
      this.s.stopping = false;
      this.s.done = { ...ended, time: new Date().toISOString(), conversationId };
      this.s.changed();
    }
  }

}

/**
 * A final reply that says something was changed, from a run that left no draft at all (none pending, accepted or
 * decided). Run 15, old-test-pins-value: every attempt failed, nothing was drafted, and the reply said "The night
 * mode adjustment was changed from 3 to 4 degrees". It now starts with what is true.
 */
export function withNoChangeNotice(text: string, changes: { status: string; setAside?: string }[]): string {
  if (changes.some((c) => c.status !== "rejected") || !claimsChangeMade(text)) return text;
  // Drafts the run set aside itself (their task failed, or the tests failed with them) were never the user's to keep.
  const yours = changes.some((c) => !c.setAside);
  const why = changes.every((c) => c.setAside === "tests_failed") ? "when the project's tests failed with it" : changes.some((c) => c.setAside === "tests_failed") ? "when its task failed, or when the project's tests failed with it" : "when its task failed";
  return `Nothing in your project was changed in this run: no sub-agent left a draft${yours ? " you kept" : changes.length ? ` (what was drafted was set aside ${why})` : ""}, so where the reply below says something was changed, that did not happen.\n\n${text}`;
}

/**
 * A final reply that names a file whose only draft the user rejected, without saying it was rejected, starts with
 * that fact, by rule. Run 27, validate-input: the test.js draft was rejected at review, and the reply still said
 * "test.js: Adds passing test for 'day' mode".
 */
export function withRejectedNotice(text: string, changes: { path: string; status: string; setAside?: string }[]): string {
  const kept = new Set(changes.filter((c) => c.status !== "rejected").map((c) => c.path));
  const gone = changes.filter((c) => c.status === "rejected" && !kept.has(c.path));
  const isNamed = (p: string) => new RegExp(`(?<![\\w./-])${escapeRegExp(p)}(?![\\w-])|(?<![\\w./-])${escapeRegExp(p.split("/").pop()!)}(?![\\w-])`).test(text);
  const notMade = (n: number) => `${n === 1 ? "it is" : "they are"} not in your project: where the reply below describes ${n === 1 ? "that change" : "those changes"}, ${n === 1 ? "it was" : "they were"} not made.`;
  const list = (paths: string[]) => paths.map((p) => `\`${p}\``).join(", ");
  // A file whose newest draft the user rejected is theirs; one whose only drafts the run set aside (the task failed) is not.
  const yours = new Set(gone.filter((c) => !c.setAside).map((c) => c.path));
  const rejected = /\breject/i.test(text) ? [] : [...yours].filter(isNamed);
  // Comparison run of 2026-12-07: the reply and CHANGES.md described a container.py change whose task had failed.
  const said = /\bset aside\b/i.test(text);
  const asideFor = (why: string) => (said ? [] : [...new Set(gone.filter((c) => c.setAside === why && !yours.has(c.path)).map((c) => c.path))].filter(isNamed));
  const aside = asideFor("task_failed");
  // Taken back where the run ended, because the tests failed with the fix-up rounds' drafts (verifier.ts).
  const broke = asideFor("tests_failed").filter((p) => !aside.includes(p));
  const lines = [
    rejected.length ? `You rejected the draft of ${list(rejected)}, so ${notMade(rejected.length)}` : "",
    aside.length ? `The draft of ${list(aside)} was set aside because its task failed, so ${notMade(aside.length)}` : "",
    broke.length ? `The draft of ${list(broke)} was set aside because the project's tests failed with it, so ${notMade(broke.length)}` : "",
  ].filter(Boolean);
  return lines.length ? `${lines.join("\n")}\n\n${text}` : text;
}

/**
 * The files a final reply names by a path that are not there: not a file of the project, and not a draft of the
 * run in any state (a rejected or set-aside draft has its own notice). A lookup, never a reading. A path counts as
 * there when the project or the drafts have it by another letter case, with folders above it left out
 * ("tomlkit/parser.py" for "src/tomlkit/parser.py"), or with a folder in front of the project's own path. Only a
 * path that `missing` says is not on disk is named: one that cannot be looked up is left alone.
 */
export async function filesNotThere(text: string, drafted: string[], listed: string[], missing: (path: string) => Promise<boolean>): Promise<string[]> {
  const known = [...drafted, ...listed].map((p) => p.toLowerCase());
  const out: string[] = [];
  for (const p of pathsNamed(text).slice(0, 12)) {
    const low = p.toLowerCase();
    if (known.some((k) => k === low || k.endsWith(`/${low}`) || (k.includes("/") && low.endsWith(`/${k}`)))) continue;
    // Named once, as the reply first wrote it ("Tests/x.py" at the start of a sentence is "tests/x.py" again).
    if (out.some((o) => o.toLowerCase() === low)) continue;
    if (await missing(p).catch(() => false)) out.push(p);
  }
  return out.slice(0, 4);
}

/**
 * A final reply that names a file which is neither in the project nor drafted starts with that fact, by rule.
 * Comparison attempt 5: "Created tests/test_container.py (basic imports/tests)" stood in the final reply, taken from
 * a sub-agent's report; no such file existed and no draft of it was ever made. The reply is not read for what it
 * claims: the notice says what was looked up, and what follows from it if the reply says the file was made.
 */
export function withMissingFilesNotice(text: string, missing: string[]): string {
  if (!missing.length) return text;
  const one = missing.length === 1;
  return `${missing.map((p) => `\`${p}\``).join(", ")} ${one ? "is" : "are"} not in your project, and no draft of this run creates ${one ? "it" : "them"}: where the reply below says ${one ? "it was" : "they were"} created or changed, that did not happen.\n\n${text}`;
}

/**
 * A final reply for work that verification did not pass starts with that fact, by rule. Run 17, validate-input: a
 * drafted program crashed, the fix-ups did not solve it, and the reply said "The work is complete for the requested
 * changes" before listing the failure.
 */
export function withNotVerifiedNotice(text: string, verification: Pick<Verification, "verified" | "missing" | "manualReview" | "acceptance"> | undefined): string {
  if (!verification || verification.verified) return text;
  const left = verification.missing.length;
  const why = left ? `${left} thing${left === 1 ? " is" : "s are"} still left (listed under "Not verified yet" above)` : "check the drafts against your request yourself";
  // A check that was run and fails is said by rule, whatever the reply makes of it.
  const unmet = (verification.acceptance ?? []).filter((a) => !a.passed);
  const checks = unmet.length ? ` ${unmet.map((a, i) => `${i ? "check" : "Check"} ${a.id}`).join(" and ")}, which I wrote from your request, still fail${unmet.length === 1 ? "s" : ""} on the drafts.` : "";
  return `This work is not verified as done: ${why}.${checks} Where the reply below says the work is complete, that is not confirmed.\n\n${text}`;
}
