import { isHeldTestChange } from "../changes/testGuard";
import { TaskStore } from "../state/taskStore";
import { Task } from "../state/types";
import { CheckConfig } from "../checks/runner";
import { ToolCall } from "../tools/protocol";
import { isAutoApproved, isCheckAutoApproved, isChangeAutoAccepted } from "../tools/policy";
import { acceptChange } from "../changes/review";
import { COMMAND_RISK, COMMAND_RISK_PLAIN, commandLeavesProject } from "../tools/commandGuard";
import { ConversationStore } from "./conversationStore";
import { isUnreviewed, PASSED_OUTCOMES, ReviewOutcome } from "../coordinator/review";
import { AgentMonitor } from "../coordinator/monitor";
import { ChatHost, RunHooks } from "./host";
import { ChatSession } from "./session";
import { agentReason } from "./helpers";
import { DraftsNow, draftsLine } from "../changes/draftsNow";

import { REMEMBER_NOTE } from "./runApprovals";
import { safeFileName } from "../context/untrusted";
import { Oversight } from "./oversight";

/**
 * What a run asks the user before it acts: sub-agents' commands and writes,
 * check commands, and the checks for a folder. A switch that is on gives the
 * authority; a switch that is off queues the step for the user's approval.
 */
export class Approvals {
  private readonly host: ChatHost;
  private readonly tasks: TaskStore;
  private readonly conversations: ConversationStore;

  constructor(
    private readonly s: ChatSession,
    private readonly oversight: Oversight,
  ) {
    this.host = s.host;
    this.tasks = s.tasks;
    this.conversations = s.conversations;
  }

  /**
   * A command a sub-agent wants to run with run_command. With "Run commands"
   * on it runs at once (the chat says so); otherwise a card shows the command
   * and nothing runs until the user allows it. "Allow for the rest of this
   * run" covers the same command again by the same sub-agent, while the
   * drafts in its copy stay as they are (second audit of 0.7.0, F2).
   */
  async approveAgentCommand(conversationId: string, runId: string, task: Task, call: Extract<ToolCall, { tool: "run_command" }>, drafts?: DraftsNow): Promise<boolean> {
    const approvals = this.s.allowedFor(runId);
    if (isAutoApproved(call, this.host.permissions()) || approvals.allows(task.id, call.command, drafts)) return true;
    const { decision } = await this.s.waitFor(conversationId, {
      author: "agent",
      kind: "approval",
      runId,
      taskId: task.id,
      agentName: task.title,
      rememberable: true,
      rememberLabel: "Allow for the rest of this run",
      draftCount: drafts?.count,
      text: `I'd like to run \`${call.command}\`.${agentReason(call.reason)}${draftsLine(drafts, approvals.stale(task.id, call.command, drafts))}Nothing runs until you allow it. ${COMMAND_RISK} ${REMEMBER_NOTE} Turn on "Run commands" to stop being asked.`,
    });
    if (decision?.kind !== "allow") {
      this.s.deniedFor(runId).add(call.command);
      return false;
    }
    if (decision.remember) approvals.remember(task.id, call.command, drafts);
    return true;
  }

  hooksFor(conversationId: string, runId: string, checks: CheckConfig[], workspaceRoot: string): RunHooks {
    // The checks the user approved for this run (saved for the folder, or chosen in the checks form).
    // Only these, and commands approved during the run, may run without asking; the same rule as outside the chat.
    const trusted = new Set(checks.map((c) => c.command));
    return {
      checks,
      wrapProvider: (task, provider) => this.s.agentProvider(provider, runId, task.id),
      inbox: (taskId) => this.s.drainInbox(runId, taskId),
      askCoordinator: (task, question, signal) => this.oversight.consultCoordinator(conversationId, runId, task, question, signal),
      reviewResult: (task, summary, drafts, signal, skip, changes, added) => this.oversight.reviewResult(conversationId, runId, task, summary, drafts, signal, skip, changes, added),
      attach: (control) => {
        const s = this.oversight.supervised.get(runId);
        if (s) s.control = control;
        if (s && control.maxTurns) s.monitor = new AgentMonitor({ maxTurns: control.maxTurns });
      },
      askUser: async (task, question) => {
        const { decision } = await this.s.waitFor(conversationId, {
          author: "agent",
          kind: "question",
          runId,
          taskId: task.id,
          agentName: task.title,
          text: question,
        });
        return decision?.kind === "answer" ? decision.text : "The user did not answer. Make a reasonable choice and say which in your summary.";
      },
      approveTool: async (task, reason, call, preview, drafts) => {
        if (call.tool === "run_command") return this.approveAgentCommand(conversationId, runId, task, call, drafts);
        if (isAutoApproved(call, this.host.permissions())) {
          // "Run commands" is on: the user has given this authority for commands sub-agents request.
          if (call.tool === "request_check") this.s.allowedFor(runId).rememberSwitch(call.command);
          await this.s.append(conversationId, {
            author: "system",
            runId,
            taskId: task.id,
            text: `Auto-approved for "${task.title}": ${call.tool === "request_check" ? `run \`${call.command}\`` : reason}`,
          });
          return true;
        }
        const isCommand = call.tool === "request_check";
        const { decision } = await this.s.waitFor(conversationId, {
          author: "agent",
          kind: "approval",
          runId,
          taskId: task.id,
          agentName: task.title,
          rememberable: isCommand,
          rememberLabel: isCommand ? "Allow, and keep it for this folder" : undefined,
          draftCount: isCommand ? drafts?.count : undefined,
          preview,
          text: isCommand
            ? `I'd like to run \`${call.command}\` as check "${safeFileName(call.name)}".${agentReason(call.reason)}${draftsLine(drafts)}Nothing runs until you allow it. ${COMMAND_RISK_PLAIN}`
            : `${reason}. Nothing is written until you allow it.`,
        });
        if (decision?.kind !== "allow") return false;
        if (decision.remember && isCommand) {
          const info = await this.host.checksFor(workspaceRoot);
          // Second audit of 0.7.0, F3: only checks the user chose (saved ones, or the user's own settings) are kept
          // with it, never the project's settings, which the user may have removed or never seen.
          const base = (info.saved ?? info.userDefaults ?? []).filter((c) => c.name !== call.name && !commandLeavesProject(c.command));
          if (!commandLeavesProject(call.command)) await this.host.saveChecks(workspaceRoot, [...base, { name: call.name, command: call.command }]);
          this.s.allowedFor(runId).remember(task.id, call.command, drafts);
        }
        return true;
      },
      onChanges: async (task, changes, when) => {
        const auto = this.host.permissions();
        // Third audit of 0.7.0 (Gemini), F-03: drafts shown before a sub-agent's question were written at once when
        // a switch was on, before any check or review. Shown only now; they come again when the work is finished.
        const asking = when === "asking";
        // Shown before a question already: nothing to say again unless a switch could write them now.
        if (when === "shown" && !changes.some((ch) => isChangeAutoAccepted(ch.path, auto, ch))) return;
        // A switch writes a draft only when the coordinator's review passed it (or the user turned review off). No
        // outcome at all counts as not reviewed (fail closed). And a draft built on another sub-agent's draft that
        // was held is held too: a later task's pass must not carry an earlier, rejected change to disk with it.
        const passed = (taskId: string) => PASSED_OUTCOMES.has(this.oversight.reviewOutcomes.get(`${runId}:${taskId}`) as ReviewOutcome);
        const outcome = this.oversight.reviewOutcomes.get(`${runId}:${task.id}`);
        const stored = asking ? [] : ((await this.tasks.load(runId).catch(() => undefined))?.changes ?? []).filter((c) => c.status === "pending");
        const builtOnHeld = (p: string) => (stored.find((c) => c.path === p)?.combinedWith ?? []).some((id) => id !== task.id && !passed(id));
        let held = 0;
        let onOthers = 0;
        let early = 0;
        const written: string[] = [];
        // Changes to existing test files, snapshots, fixtures and test configs wait for the user even with
        // auto-approve on. (Not a changeNotes entry: a note there makes the next accept overwrite the file on disk.)
        const weakening = changes.flatMap((ch) => (isHeldTestChange(ch.path, ch.original) ? [{ path: ch.path }] : []));
        for (const ch of changes) {
          if (!isChangeAutoAccepted(ch.path, auto, ch)) continue;
          if (asking) early++;
          else if (!passed(task.id)) held++;
          else if (builtOnHeld(ch.path)) onOthers++;
          else {
            const res = await acceptChange(this.tasks, runId, ch.path, workspaceRoot, { auto: true });
            if (res.ok) written.push(ch.path);
            else this.s.changeNotes.set(`${runId}:${ch.path}`, res.message);
          }
        }
        const waiting = changes.filter((ch) => !written.includes(ch.path));
        await this.s.append(conversationId, {
          author: "agent",
          kind: "review",
          runId,
          taskId: task.id,
          agentName: task.title,
          tone: waiting.length ? "warning" : "success",
          text: asking
            ? `Here ${changes.length === 1 ? "is my draft change" : `are my ${changes.length} draft changes`} so far, under Changes, so you can look before you answer. Nothing is written to your project until you accept${early ? ": an auto-approve switch is on, but it applies only when my work is finished and has been checked" : ""}.`
            : waiting.length
            ? `I have ${waiting.length} draft change(s) for you to review under Changes. Nothing is written to your project until you accept.${written.length ? ` ${written.length} other change(s) were accepted and written right away because an auto-approve switch is on.` : ""}${held ? (isUnreviewed(outcome) ? " My result did not pass the coordinator's review, so they were not written automatically even though an auto-approve switch is on." : " The coordinator did not review my result, so they were not written automatically even though an auto-approve switch is on.") : ""}${onOthers ? ` ${onOthers} of them build on another sub-agent's draft that did not pass the coordinator's review, so ${onOthers === 1 ? "it waits" : "they wait"} for you too.` : ""}${weakening.length ? ` ${weakening.length} of them change existing tests, snapshots, fixtures or test settings, so ${weakening.length === 1 ? "it waits" : "they wait"} for you whatever the switches say: ${weakening.map((x) => x.path).join(", ")}.` : ""}`
            : `My ${written.length} change(s) were written to your project, because an auto-approve switch is on.`,
        });
        // Open what waits for review, so the user sees it right away.
        for (const ch of waiting.slice(0, 3)) await this.host.showChange(runId, ch.path).catch((err) => this.host.log("warn", (err as Error).message));
      },
      approveCommand: async (task, check, drafts) => {
        const approvals = this.s.allowedFor(runId);
        const commands = this.host.permissions().commands;
        if (isCheckAutoApproved(commands, trusted, check.command) || approvals.allowsBySwitch(commands, check.command) || approvals.allows(task.id, check.command, drafts)) return true;
        const { decision } = await this.s.waitFor(conversationId, {
          author: "agent",
          kind: "approval",
          runId,
          taskId: task.id,
          agentName: task.title,
          rememberable: true,
          rememberLabel: "Allow for the rest of this run",
          draftCount: drafts?.count,
          text: `I'd like to run \`${check.command}\` (check "${check.name}") to verify my work. ${draftsLine(drafts, approvals.stale(task.id, check.command, drafts))}${COMMAND_RISK_PLAIN} ${REMEMBER_NOTE} Turn on "Run commands" to stop being asked.`,
        });
        if (decision?.kind !== "allow") {
          this.s.deniedFor(runId).add(check.command);
          return false;
        }
        if (decision.remember) approvals.remember(task.id, check.command, drafts);
        return true;
      },
    };
  }

  /**
   * The checks for a run. If the user has not chosen checks for this folder
   * yet, proposes the defaults plus what the project's files suggest and
   * waits for approval. Resolves undefined if the user stopped.
   */
  async chooseChecks(conversationId: string, workspaceRoot: string, force = false): Promise<CheckConfig[] | undefined> {
    const info = await this.host.checksFor(workspaceRoot);
    if (info.saved && !force) {
      await this.s.append(conversationId, {
        author: "coordinator",
        kind: "checks",
        checks: info.saved,
        decided: "Saved for this folder",
        text: info.saved.length ? "Using the checks saved for this folder to verify the sub-agents' work." : "No checks are saved for this folder, so only the sub-agents' own requested checks will verify their work.",
      });
      return info.saved;
    }
    // Checks from the project's own .vscode/settings.json are labelled and left unticked: the user turns them on
    // after reading them (second audit of 0.7.0, F3).
    const mine = new Set((info.userDefaults ?? []).map((c) => c.command));
    const proposed: (CheckConfig & { source?: string; fromProject?: boolean })[] = info.saved
      ? [...info.saved]
      : info.defaults.map((c) => (mine.has(c.command) ? c : { ...c, source: "this project's .vscode/settings.json", fromProject: true }));
    for (const d of info.detected) if (!proposed.some((c) => c.name === d.name)) proposed.push(d);
    if (proposed.length === 0 && !force) {
      // Nothing to propose: don't stop the user with an empty form. Sub-agents can still request a check if their work needs one.
      await this.s.append(conversationId, {
        author: "system",
        text: "No test, lint or type-check commands were found for this project, so the run starts without checks. Use the beaker button to add some.",
        tone: "warning",
      });
      return [];
    }
    const { decision } = await this.s.waitFor(conversationId, {
      author: "coordinator",
      kind: "checks",
      checks: proposed,
      text: proposed.length
        ? "These commands will verify the sub-agents' work. Edit, add or remove them, then press Use these checks. Sub-agents can also ask you for more checks while they work."
        : "I found no test, lint or type-check commands for this project. Add the ones you use, or run without checks. Sub-agents can also ask you for checks while they work.",
    });
    if (!decision || (decision.kind !== "checks" && decision.kind !== "skip")) return undefined;
    const entered = decision.kind === "checks" ? decision.checks.filter((c) => c.name.trim() && c.command.trim()) : [];
    const refused = entered.filter((c) => commandLeavesProject(c.command));
    const checks = entered.filter((c) => !refused.includes(c));
    for (const c of refused) {
      await this.s.append(conversationId, {
        author: "system",
        tone: "warning",
        text: `The check "${c.name}" (\`${c.command}\`) was left out: ${commandLeavesProject(c.command)}`,
      });
    }
    if (decision.kind === "checks" && decision.remember) await this.host.saveChecks(workspaceRoot, checks);
    return checks;
  }

}
