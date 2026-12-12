import { SkillCatalog } from "../skills/catalog";
import { promises as fs } from "fs";
import * as vscode from "vscode";
import { resumeState } from "../state/resume";
import { CheckConfig } from "../checks/runner";
import { createProvider, readAutoRetries, readCompactSubAgents, readOversightLimits, readPermissions, readRunConfig } from "../config";
import { acceptChange, rejectChange, resolveConflict } from "../changes/review";
import { Orchestrator, RunOutcome } from "../coordinator/orchestrator";
import { RetryingProvider } from "../providers/retrying";
import { TaskStore } from "../state/taskStore";
import { Run, Task } from "../state/types";
import { isAutoApproved, isChangeAutoAccepted, isCheckAutoApproved } from "../tools/policy";
import { ChangeViews } from "./changeViews";
import { ToolCall } from "../tools/protocol";
import { TaskTreeProvider } from "./taskTree";
import { ProjectTerminals } from "./projectTerminal";
import { COMMAND_RISK_PLAIN } from "../tools/commandGuard";
import { RunHooks } from "../chat/chatController";
import { CallBudget } from "../chat/callBudget";

/** The chat's side of runs it started: those are retried through the chat, never bare. */
export interface ChatRuns {
  owns(runId: string): boolean;
  retryTasks(runId: string, taskIds?: string[]): Promise<void>;
}

export interface RunControl {
  /** Runs a plan for the chat, with the checks and callbacks the chat chose. Errors are thrown, not shown. */
  start(runId: string, hooks: RunHooks): Promise<RunOutcome | undefined>;
  cancel(runId: string): void;
}

type RunNode = { kind: "run"; run: Run } | { kind: "task"; run: Run; task: Task } | undefined;

/**
 * A run may only touch the folder it was planned in, and only while that
 * folder is open in VS Code. This re-checks it before anything runs.
 */
export async function confinedFolder(run: Pick<Run, "workspaceRoot">): Promise<vscode.WorkspaceFolder> {
  if (!run.workspaceRoot) throw new Error("This run has no workspace folder recorded.");
  const want = await fs.realpath(run.workspaceRoot);
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (f.uri.scheme === "file" && (await fs.realpath(f.uri.fsPath).catch(() => "")) === want) return f;
  }
  throw new Error(`This run belongs to ${run.workspaceRoot}, which is not open. Open that folder to run it.`);
}

async function pickRun(store: TaskStore, node: RunNode): Promise<Run | undefined> {
  if (node) return store.load(node.run.id);
  const runs = await store.listRuns();
  const pick = await vscode.window.showQuickPick(
    runs.map((r) => ({ label: r.request, description: `${r.tasks.length} task(s)`, run: r })),
    { placeHolder: "Choose a run" },
  );
  return pick?.run;
}

async function approveTool(task: Task, reason: string, call: ToolCall, preview?: string): Promise<boolean> {
  if (autoApproved(call)) return true;
  const target = "path" in call ? `change ${call.path}` : call.tool === "request_check" ? `run \`${call.command}\`` : call.tool;
  const choice = await vscode.window.showWarningMessage(
    `"${task.title}" wants to ${target}`,
    // Second audit of 0.7.0, F9: a cut preview says so; the approval covers the whole change.
    { modal: true, detail: preview ? `${reason}\n\n${preview.length > 1500 ? `${preview.slice(0, 1500)}\n[… cut, ${preview.length - 1500} more characters. Allowing covers the whole change, also the part not shown.]` : preview}` : reason },
    "Allow once",
  );
  return choice === "Allow once";
}

/**
 * Asks before each check command runs, unless commands are auto-approved.
 * "Allow for this run" is kept per run. The "Run commands" switch only
 * covers checks from the user's own settings: a command that the project's
 * .vscode/settings.json supplies is always shown first.
 */
function commandApprover(trusted: ReadonlySet<string>): (task: Task, check: CheckConfig) => Promise<boolean> {
  const allowed = new Set<string>();
  return async (task, check) => {
    if (isCheckAutoApproved(readPermissions().commands, trusted, check.command) || allowed.has(check.command)) return true;
    const choice = await vscode.window.showWarningMessage(
      `"${task.title}" wants to run \`${check.command}\``,
      { modal: true, detail: `Check "${check.name}". ${COMMAND_RISK_PLAIN}` },
      "Allow once",
      "Allow for this run",
    );
    if (choice === "Allow for this run") allowed.add(check.command);
    return choice !== undefined;
  };
}

export function autoApproved(call: ToolCall): boolean {
  return isAutoApproved(call, readPermissions());
}

/** Offers to resume runs that stopped mid-way, for example when VS Code was closed. */
export async function offerResume(store: TaskStore, ownedByChat: (runId: string) => boolean = () => false): Promise<void> {
  const unfinished = new Set<string>(["running", "verifying"]);
  for (const run of await store.listRuns()) {
    // The chat offers its own runs itself, and a run another window is working on is left alone.
    if (ownedByChat(run.id) || resumeState(run, process.pid) !== "interrupted") continue;
    if (run.kind === "research" || !run.tasks.some((t) => unfinished.has(t.status))) continue;
    if (!(await confinedFolder(run).catch(() => undefined))) continue;
    const choice = await vscode.window.showInformationMessage(`"${run.request}" was interrupted.`, "Resume", "Later");
    if (choice === "Resume") await vscode.commands.executeCommand("agentic.runPlan", { kind: "run", run });
    return;
  }
}

export function registerRunCommands(
  context: vscode.ExtensionContext,
  store: TaskStore,
  tree: TaskTreeProvider,
  output: vscode.LogOutputChannel,
  views: ChangeViews,
  // Commands are shown in the extension's own terminal, opened at the project folder.
  terminals: ProjectTerminals,
  /** The skills for a project folder, for runs started outside the chat. */
  skillsFor?: (workspaceRoot: string) => Promise<SkillCatalog>,
  /** The chat, once it exists. A run it started is run again only through it. */
  chatRuns?: () => ChatRuns | undefined,
): RunControl {
  const active = new Map<string, { abort: AbortController; orchestrator: Orchestrator }>();
  // Runs started here, outside the chat, still have the user's model-call limit (Gemini audit HIGH-3).
  const budget = new CallBudget(() => readOversightLimits().maxModelCallsPerRun ?? 0);
  const ownedByChat = (runId: string) => chatRuns?.()?.owns(runId) === true;

  /**
   * Runs a plan with sub-agents. Resolves undefined if the user chose not to
   * start it. With `fromChat`, errors are thrown to the chat instead of shown.
   */
  async function execute(run: Run, fromChat: boolean, hooks?: RunHooks): Promise<RunOutcome | undefined> {
    if (active.has(run.id)) throw new Error("This run is already in progress.");
    if (run.kind === "research") throw new Error("This is a research run. It only read files, so there is nothing to run or apply.");
    // A chat run without the chat's hooks would skip the coordinator's review, its budget and the guards that hold
    // unreviewed drafts (Gemini audit HIGH-3); the commands below send it to the chat instead.
    if (!hooks && ownedByChat(run.id)) throw new Error("This run belongs to a chat conversation. Retry it from the chat.");
    const folder = await confinedFolder(run);
    const config = readRunConfig(folder.uri);
    // The chat has already asked the user which checks to use.
    if (hooks) config.checks = hooks.checks;
    else if (config.checks.length === 0) {
      const go = await vscode.window.showWarningMessage(
        "No checks are configured, so nothing will verify the workers' changes.",
        { modal: true, detail: "Add tests, lint or type checks under agentic.checks in your settings." },
        "Run anyway",
      );
      if (go !== "Run anyway") return undefined;
    }
    const abort = new AbortController();
    const orchestrator = new Orchestrator({
      store,
      runId: run.id,
      // Counted against the run's model-call budget; the chat wraps it per sub-agent with its own budget.
      provider: hooks ? new RetryingProvider(createProvider(folder.uri, output)) : budget.wrap(new RetryingProvider(createProvider(folder.uri, output)), run.id),
      workspaceRoot: folder.uri.fsPath,
      checks: config.checks,
      maxParallel: config.maxParallel,
      maxTurns: config.maxTurns,
      maxFixRounds: config.maxFixRounds,
      // Each retry is more model calls, which the run's budget (maxModelCallsPerRun) still caps.
      autoRetries: readAutoRetries(),
      // Each summary is a model call through the run's provider, so the run's budget counts it.
      compactSteps: readCompactSubAgents(),
      linkDirs: config.linkDirs,
      signal: abort.signal,
      terminal: terminals.for(folder.uri.fsPath),
      approveTool: hooks?.approveTool ?? approveTool,
      approveCommand: hooks?.approveCommand ?? commandApprover(config.trustedCommands),
      onChanges: hooks?.onChanges ?? (async (_task, changes, when) => {
        // Outside the chat: accept what the switches allow, and leave the rest for "Review pending changes".
        // Third audit of 0.7.0 (Gemini), F-03: such a run has no coordinator review, so while the user's oversight
        // level asks for one, no switch writes its drafts; and never before a sub-agent's work is finished.
        if (when === "asking" || (readOversightLimits().reviewRounds ?? 1) > 0) return;
        for (const c of changes) {
          if (isChangeAutoAccepted(c.path, readPermissions(), c)) await acceptChange(store, run.id, c.path, folder.uri.fsPath, { auto: true });
        }
      }),
      askUser: hooks?.askUser,
      askCoordinator: hooks?.askCoordinator,
      reviewResult: hooks?.reviewResult,
      inbox: hooks?.inbox,
      wrapProvider: hooks?.wrapProvider,
      skills: hooks?.skills ?? (await skillsFor?.(folder.uri.fsPath).catch(() => undefined)),
      onChange: () => tree.refresh(),
    });
    active.set(run.id, { abort, orchestrator });
    // The chat's coordinator keeps tabs on the sub-agents and may stop one that is stuck.
    hooks?.attach?.({ stopTask: (taskId, why) => orchestrator.stopStuckTask(taskId, why), maxTurns: config.maxTurns });
    try {
      output.info(`Running "${run.request}" in ${folder.uri.fsPath}`);
      const outcome = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "Agentic: running tasks" },
        () => orchestrator.run(),
      );
      output.info(`Done: ${outcome.done.join(", ") || "none"}. Failed: ${outcome.failed.join(", ") || "none"}. Blocked: ${outcome.blocked.join(", ") || "none"}.`);
      if (!fromChat) {
        const pending = ((await store.load(run.id)).changes ?? []).filter((c) => c.status === "pending").length;
        const summary = `${outcome.done.length} done, ${outcome.failed.length} failed, ${outcome.blocked.length} blocked.${pending ? ` ${pending} change(s) wait for your review.` : ""}`;
        void vscode.window.showInformationMessage(summary, ...(pending ? ["Review changes"] : []), "Show log").then(async (next) => {
          if (next === "Review changes") await vscode.commands.executeCommand("agentic.reviewChanges", { kind: "run", run });
          if (next === "Show log") output.show();
        });
      }
      return outcome;
    } finally {
      active.delete(run.id);
      if (!hooks) budget.clear(run.id);
      tree.refresh();
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("agentic.runPlan", async (node: RunNode) => {
      const run = await pickRun(store, node);
      if (!run) return;
      try {
        if (ownedByChat(run.id)) return await chatRuns!()!.retryTasks(run.id, []);
        await execute(run, false);
      } catch (err) {
        output.error((err as Error).message);
        vscode.window.showErrorMessage(`Run failed: ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("agentic.cancelRun", async (node: RunNode) => {
      const run = node ? node.run : undefined;
      const target = run ? active.get(run.id) : [...active.values()][0];
      if (!target) {
        vscode.window.showInformationMessage("No run is in progress.");
        return;
      }
      target.abort.abort();
      output.warn("Cancelling run. Pending changes are kept for review.");
    }),
    vscode.commands.registerCommand("agentic.cancelTask", (node: RunNode) => {
      if (node?.kind !== "task") return;
      if (!active.get(node.run.id)?.orchestrator.cancelTask(node.task.id)) {
        vscode.window.showInformationMessage("That task is not running.");
        return;
      }
      output.warn(`Cancelling task ${node.task.id}.`);
    }),
    vscode.commands.registerCommand("agentic.retryTask", async (node: RunNode) => {
      if (node?.kind !== "task") return;
      try {
        if (ownedByChat(node.run.id)) return await chatRuns!()!.retryTasks(node.run.id, [node.task.id]);
        await store.retryTask(node.run.id, node.task.id);
        tree.refresh();
        if (!active.has(node.run.id)) await vscode.commands.executeCommand("agentic.runPlan", { kind: "run", run: node.run });
      } catch (err) {
        vscode.window.showErrorMessage((err as Error).message);
      }
    }),
    vscode.commands.registerCommand("agentic.retryFailed", async (node: RunNode) => {
      const run = await pickRun(store, node);
      if (!run) return;
      const failed = run.tasks.filter((t) => t.status === "failed" || t.status === "cancelled");
      if (failed.length === 0) {
        vscode.window.showInformationMessage("No failed tasks to retry.");
        return;
      }
      if (ownedByChat(run.id)) return await chatRuns!()!.retryTasks(run.id);
      for (const t of failed) await store.retryTask(run.id, t.id);
      tree.refresh();
      if (!active.has(run.id)) await vscode.commands.executeCommand("agentic.runPlan", { kind: "run", run });
    }),
    vscode.commands.registerCommand("agentic.showTaskLog", async (node: RunNode) => {
      if (!node) return;
      const events = await store.readLog(node.run.id);
      const taskId = node.kind === "task" ? node.task.id : undefined;
      const lines = events
        .filter((e) => !taskId || e.taskId === taskId)
        .map((e) => `${e.time}  ${e.taskId ?? "-"}  ${e.type}: ${e.message}${e.data ? `  ${JSON.stringify(e.data)}` : ""}`);
      const doc = await vscode.workspace.openTextDocument({ language: "log", content: lines.join("\n") || "No events yet." });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    vscode.commands.registerCommand("agentic.deleteRun", async (node: RunNode) => {
      const run = await pickRun(store, node);
      if (!run) return;
      if (active.has(run.id)) {
        vscode.window.showWarningMessage("Cancel the run before deleting it.");
        return;
      }
      const choice = await vscode.window.showWarningMessage(
        "Delete this run from the history?",
        { modal: true, detail: "Its log and any changes still waiting for review are removed. Files already written to your project stay as they are." },
        "Delete",
      );
      if (choice !== "Delete") return;
      await store.deleteRun(run.id);
      tree.refresh();
    }),
    vscode.commands.registerCommand("agentic.reviewChanges", async (node: RunNode) => {
      const run = await pickRun(store, node);
      if (!run) return;
      for (;;) {
        const pending = ((await store.load(run.id)).changes ?? []).filter((c) => c.status === "pending");
        if (pending.length === 0) {
          vscode.window.showInformationMessage("No changes are waiting for review in this run.");
          return;
        }
        const pick = await vscode.window.showQuickPick(
          pending.map((c) => ({ label: c.path, description: c.original === null ? "new file" : "edit", change: c })),
          { placeHolder: "Choose a change to review" },
        );
        if (!pick) return;
        await views.show(run.id, pick.change.path);
        const action = await vscode.window.showQuickPick(["Accept", "Reject", "Back"], { placeHolder: `${pick.change.path}: accept or reject?` });
        try {
          const folder = await confinedFolder(run);
          if (action === "Accept") {
            const res = await acceptChange(store, run.id, pick.change.path, folder.uri.fsPath);
            if (!res.ok && res.reason === "changed_on_disk") {
              const again = await vscode.window.showQuickPick(["Overwrite", "Keep my version"], { placeHolder: res.message });
              if (again === "Overwrite") await acceptChange(store, run.id, pick.change.path, folder.uri.fsPath, { overwrite: true });
            } else if (!res.ok && res.reason === "conflict") {
              const pickSide = await vscode.window.showQuickPick(
                [
                  { label: "Keep both with conflict markers", choice: "both" as const },
                  { label: "Keep the draft", choice: "draft" as const },
                  { label: "Keep the other version", choice: "other" as const },
                ],
                { placeHolder: res.message },
              );
              if (pickSide) {
                await resolveConflict(store, run.id, pick.change.path, pickSide.choice);
                vscode.window.showInformationMessage(`${pick.change.path}: choice saved. Review the draft again to accept it.`);
              }
              return;
            } else if (!res.ok) vscode.window.showWarningMessage(res.message);
          }
          if (action === "Reject") await rejectChange(store, run.id, pick.change.path);
          if (action === "Accept" || action === "Reject") await views.close(run.id, pick.change.path);
        } catch (err) {
          vscode.window.showErrorMessage((err as Error).message);
        }
      }
    }),
  );

  return {
    start: async (runId, hooks) => execute(await store.load(runId), true, hooks),
    cancel: (runId) => {
      active.get(runId)?.abort.abort();
    },
  };
}
