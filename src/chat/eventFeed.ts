import { TASK_KINDS } from "../coordinator/brief";
import { RunEvent, Task } from "../state/types";
import { ChatEntry } from "./types";

type FeedEntry = Omit<ChatEntry, "id" | "time">;

function short(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function target(call: Record<string, unknown> | undefined): string {
  if (!call) return "";
  for (const key of ["path", "glob", "query", "name", "command"]) {
    if (typeof call[key] === "string") return call[key] as string;
  }
  return "";
}

function nameOf(tasks: Task[], taskId: unknown): string {
  return (typeof taskId === "string" && tasks.find((t) => t.id === taskId)?.title) || (typeof taskId === "string" ? taskId : "another sub-agent");
}

/**
 * Turns a run event into a chat message from the sub-agent (or the
 * coordinator) it belongs to. Events that are only bookkeeping return undefined.
 */
export function eventToEntry(event: RunEvent, tasks: Task[]): FeedEntry | undefined {
  const task = event.taskId ? tasks.find((t) => t.id === event.taskId) : undefined;
  const agent = (e: Omit<FeedEntry, "author" | "runId" | "taskId" | "agentName">): FeedEntry => ({
    author: "agent",
    runId: event.runId,
    taskId: event.taskId,
    agentName: task?.title ?? event.taskId ?? "Sub-agent",
    ...e,
  });
  const coordinator = (text: string, tone: ChatEntry["tone"] = "info"): FeedEntry => ({ author: "coordinator", runId: event.runId, text, tone });
  const data = event.data ?? {};

  switch (event.type) {
    case "status":
      if (!event.taskId) return undefined;
      switch (event.message) {
        case "running": {
          // Shown as the coordinator handing a task to a new sub-agent.
          const attempt = task && task.attempts > 1 ? ` (attempt ${task.attempts})` : "";
          return {
            author: "coordinator",
            kind: "spawn",
            runId: event.runId,
            taskId: event.taskId,
            agentName: task?.title ?? event.taskId,
            tag: "sub-agent started",
            text: `Started sub-agent "${task?.title ?? event.taskId}"${attempt}.\n${
              task && task.fileScope.length === 0 ? "Read-only: it may not change any files." : `May change: ${task?.fileScope.join(", ") ?? "its files"}`
            }${
              task ? `\nTask: ${short(task.instructions, 300)}` : ""
            }`,
          };
        }
        case "verifying":
          return agent({ text: "Running the checks on a scratch copy that has my changes.", tag: "verify" });
        case "done":
          return agent({ text: "Task complete.", tag: "done", tone: "success" });
        default:
          return undefined;
      }
    case "tool_call": {
      const call = data.call as Record<string, unknown> | undefined;
      // Whitespace-only thinking (some local models send it) would show as an empty box.
      const thinking = typeof data.thinking === "string" && data.thinking.trim() ? data.thinking.trim() : undefined;
      const thought = typeof data.thought === "string" ? short(data.thought) : "";
      if (event.message === "ask_coordinator") {
        return agent({ kind: "consult", text: String(call?.question ?? ""), tag: "asked the coordinator", thought: thought || undefined, thinking });
      }
      if (event.message === "finish") {
        return agent({ kind: "report", text: String(call?.summary ?? "Finished."), tag: "report to coordinator", thought: thought || undefined, thinking });
      }
      const what = target(call);
      return agent({ text: thought || `${event.message} ${what}`.trim(), thought: thought || undefined, thinking, tag: what ? `${event.message} ${what}` : event.message });
    }
    case "command": {
      const secs = typeof data.durationMs === "number" ? ` in ${(data.durationMs / 1000).toFixed(1)}s` : "";
      const code = typeof data.code === "number" ? data.code : undefined;
      const status = data.timedOut
        ? `Timed out${secs}.`
        : data.passed
          ? `Finished${secs} (exit code 0).`
          : code === 0
            ? // It ran to the end, and a check that must print something did not find it.
              `Ran${secs}, but did not print what the check needs.`
            : code !== undefined
              ? `Failed${secs} (exit code ${code}).`
            : `Did not run to the end${secs}.`;
      const check = typeof data.check === "string" ? data.check : undefined;
      return agent({
        kind: "command",
        text: `${check ? `Check "${check}": ` : ""}${status} The full output is in the Agentic Code terminal.`,
        tag: check ? `check ${check}` : "ran a command",
        tone: data.passed ? "success" : "warning",
        command: { line: String(data.command ?? event.message), output: typeof data.output === "string" ? data.output : "" },
      });
    }
    case "followup_opened":
      return agent({
        text:
          event.message === "with history"
            ? "Reopened. I remember my task and what I did, and I'm answering your message."
            : "Reopened. My earlier conversation was not saved, so I'm going by my report and the steps shown here.",
        tag: "reopened",
      });
    case "followup_reply": {
      const thinking = typeof data.thinking === "string" && data.thinking.trim() ? data.thinking.trim() : undefined;
      const thought = typeof data.thought === "string" ? short(data.thought) : "";
      return agent({ text: event.message, tag: "reply", thought: thought || undefined, thinking });
    }
    case "coordinator_answer": {
      // The user's own answer is already on the question card.
      if (data.from === "user") return undefined;
      const thinking = typeof data.thinking === "string" && data.thinking.trim() ? data.thinking.trim() : undefined;
      return {
        author: "coordinator",
        kind: "consult",
        runId: event.runId,
        taskId: event.taskId,
        agentName: task?.title ?? event.taskId,
        tag: data.failed ? "could not answer" : "answered",
        tone: data.failed ? "warning" : undefined,
        text: event.message,
        thought: typeof data.thought === "string" ? short(data.thought) : undefined,
        thinking,
        quote: typeof data.question === "string" ? data.question : undefined,
      };
    }
    case "coordinator_checkin": {
      const name = `"${task?.title ?? event.taskId ?? "a sub-agent"}"`;
      // Shown to the user only; the evidence names the call a sub-agent repeated.
      const detail = [data.detail, data.evidence].filter((x): x is string => typeof x === "string" && !!x).map((x) => (/[.!?]$/.test(x) ? x : `${x}.`)).join(" ");
      const adjusted = typeof data.adjusted === "string" ? ` (${data.adjusted})` : "";
      const progress = data.concern === "progress";
      const text =
        event.message === "stop"
          ? `Stopped ${name}. ${detail} Its task counts as failed and its drafts are set aside, so the other sub-agents and the checks work without them. You can retry the task.`
          : event.message === "message"
            ? `Checked on ${name}. ${detail} I sent it a note: ${String(data.note ?? "")}${adjusted}`
            : progress
              ? `Checked on ${name}'s progress. It is on track, and I had nothing to add.${adjusted}`
              : `Checked on ${name}. ${detail} It looks fine, so I let it continue.${adjusted}`;
      const thinking = typeof data.thinking === "string" && data.thinking.trim() ? data.thinking.trim() : undefined;
      return {
        author: "coordinator",
        kind: "checkin",
        runId: event.runId,
        taskId: event.taskId,
        agentName: task?.title ?? event.taskId,
        tag: event.message === "stop" ? "stopped by coordinator" : event.message === "message" ? "note from coordinator" : progress ? "progress check" : "check-in",
        tone: event.message === "stop" ? "warning" : "info",
        text,
        thought: typeof data.thought === "string" ? short(data.thought) : undefined,
        thinking,
      };
    }
    case "coordinator_review": {
      const name = `"${task?.title ?? event.taskId ?? "a sub-agent"}"`;
      const research = data.research === true;
      if (event.message === "unavailable" || event.message === "not_accepted") {
        // Never shown as a pass: the user decides what happens to the drafts.
        const yours = research ? "Its report is shown as it is; check it before relying on it." : "Its drafts wait for you under Changes and are not written automatically, even with auto-approve on.";
        const feedback = typeof data.feedback === "string" ? data.feedback.trim() : "";
        const why =
          event.message === "not_accepted"
            ? `Reviewed ${name}'s result and it still falls short, but ${data.final === "out_of_turns" ? "it has no steps left" : "it was already sent back as often as allowed"}, so I could not send it back: ${feedback}`
            : data.reason === "over_budget"
              ? `I did not review ${name}'s result, because this run used its model-call budget (agentic.delegation.maxModelCallsPerRun).`
              : data.reason === "unclear"
                ? `My review of ${name}'s result was unclear (I asked for changes without saying which), so it counts as not reviewed.`
                : `I could not review ${name}'s result (the model gave no usable reply), so it counts as not reviewed.`;
        return {
          author: "coordinator",
          kind: "checkin",
          runId: event.runId,
          taskId: event.taskId,
          agentName: task?.title ?? event.taskId,
          tag: event.message === "not_accepted" ? "not accepted" : "review unavailable",
          tone: "warning",
          text: `${why} ${yours}`,
          thought: typeof data.thought === "string" ? short(data.thought) : undefined,
          thinking: typeof data.thinking === "string" && data.thinking.trim() ? data.thinking.trim() : undefined,
        };
      }
      const revise = event.message === "revise";
      const feedback = typeof data.feedback === "string" ? data.feedback.trim() : "";
      const adjusted = typeof data.adjusted === "string" ? ` (${data.adjusted})` : "";
      const thinking = typeof data.thinking === "string" && data.thinking.trim() ? data.thinking.trim() : undefined;
      return {
        author: "coordinator",
        kind: "checkin",
        runId: event.runId,
        taskId: event.taskId,
        agentName: task?.title ?? event.taskId,
        tag: revise ? "sent back" : "reviewed",
        tone: revise ? "warning" : "info",
        text: revise
          ? `Reviewed ${name}'s result and sent it back: ${feedback}`
          : `Reviewed ${name}'s result and accepted it.${feedback ? ` ${feedback}` : ""}${adjusted}`,
        thought: typeof data.thought === "string" ? short(data.thought) : undefined,
        thinking,
      };
    }
    case "denied":
      return agent({ text: `Blocked: ${short(event.message)}`, tag: "policy", tone: "warning" });
    case "checks":
      return agent({
        text: event.message === "passed" ? "Checks passed." : "Checks failed. Fixing.",
        tag: "checks",
        tone: event.message === "passed" ? "success" : "warning",
      });
    case "no_changes":
      return agent({ text: "Finished without changing any files.", tag: "done" });
    case "transient_failure":
      return agent({ text: `Model server trouble, retrying: ${short(event.message)}`, tag: "retry", tone: "warning" });
    case "auto_retry": {
      const n = typeof data.retry === "number" ? data.retry : 1;
      const of = typeof data.of === "number" ? data.of : n;
      return agent({
        text: `Failed: ${short(event.message)}\nRetrying automatically (retry ${n} of ${of}). The new attempt is told what went wrong and sees what I had written.`,
        tag: "auto-retry",
        tone: "warning",
      });
    }
    case "drafts_set_aside": {
      const many = Array.isArray(data.files) && data.files.length > 1;
      // Taken back by the coordinator where the run ended: the task itself did not fail (verifier.ts, takeBackWhatBrokeTheTests).
      const why =
        data.why === "tests_failed"
          ? `because the project's tests failed with ${many ? "them" : "it"} in ways they do not fail without, and no fix-up round was left to repair ${many ? "them" : "it"}. Nothing was written, and the verification that follows works without ${many ? "them" : "it"}`
          : `because my task failed before anything checked or reviewed ${many ? "them" : "it"}. Nothing was written, and later sub-agents and checks work without ${many ? "them" : "it"}`;
      return agent({
        text: `My draft${many ? "s" : ""} of ${event.message} ${many ? "were" : "was"} set aside, ${why}. You can still open ${many ? "them" : "it"} under Changes.`,
        tag: "set aside",
        tone: "warning",
      });
    }
    case "task_failed":
      return agent({ text: `Failed: ${short(event.message)}`, tag: "failed", tone: "error" });
    case "cancelled": {
      const kept = Array.isArray(data.kept) ? (data.kept as string[]) : [];
      return agent({
        text: kept.length
          ? `Stopped. Nothing was written to your project. My drafts of ${kept.join(", ")} are kept: review them under Changes, and Accept or Reject as usual.`
          : "Stopped. Nothing was written to your project.",
        tag: "stopped",
        tone: "warning",
      });
    }
    case "change_accepted":
      return { author: "system", text: `Accepted the draft of ${event.message} and wrote it to your project.`, tone: "success" };
    case "change_reverted":
      return {
        author: "system",
        text: data.deleted
          ? `Reverted the accept of ${event.message}: the sub-agent had created it, so it was deleted from your project.`
          : `Reverted the accept of ${event.message}: the file is back to how it was before.`,
      };
    case "change_rejected":
      return { author: "system", text: `Rejected the draft of ${event.message}. Nothing was written.` };
    case "drafts_combined": {
      const other = nameOf(tasks, data.with);
      return coordinator(
        `"${task?.title ?? event.taskId}" and "${other}" both drafted ${event.message} without seeing each other's draft. They changed different lines, so I combined them into one draft. Nothing was lost.`,
      );
    }
    case "drafts_conflict": {
      const other = nameOf(tasks, data.with);
      const n = typeof data.regions === "number" ? data.regions : 1;
      return {
        ...coordinator(
          `"${task?.title ?? event.taskId}" and "${other}" changed the same lines of ${event.message} (${n === 1 ? "one place" : `${n} places`}). Both versions are kept. Under Drafts, keep one, or keep both with conflict markers to sort out in the editor.`,
          "warning",
        ),
        tag: "conflict",
      };
    }
    case "disk_conflict":
      return {
        author: "system",
        runId: event.runId,
        tone: "warning",
        text: `${event.message} changed on disk after the sub-agent read it, and both changed the same lines. Nothing was written. Under Drafts, keep your file, keep the draft, or keep both with conflict markers.`,
      };
    case "conflict_resolved": {
      const kept = String(data.kept ?? "");
      const what =
        kept === "disk" ? "kept your file on disk and rejected the draft" : kept === "both" ? "kept both versions with conflict markers" : kept === "other" ? "kept the other version" : "kept the draft";
      return { author: "system", runId: event.runId, text: `Conflict in ${event.message}: you ${what}.${kept === "disk" ? "" : " It is a draft again: Accept it to write it."}` };
    }
    case "resumed": {
      const turns = typeof data.turns === "number" ? data.turns : 0;
      return agent({ text: `Picking up where I was cut off, after ${turns} step(s), with my conversation and drafts so far.`, tag: "resumed" });
    }
    case "steps_compacted": {
      const n = typeof data.messages === "number" ? data.messages : 0;
      const notes = typeof data.notes === "string" ? data.notes : "";
      return agent({
        kind: "compact",
        tag: "compacted",
        text: `My conversation was getting too long for the model's context, so I summarized ${n} earlier message(s) (my steps and their results) into notes. The newest steps stay in full.`,
        compaction: { summary: notes, keepFrom: "", messages: n },
      });
    }
    case "skill": {
      const name = typeof data.name === "string" ? data.name : event.message;
      const from = data.source === "project" ? "this project's" : data.source === "user" ? "your" : "the built-in";
      return agent({
        text: data.given ? `Following ${from} skill "${name}", which the coordinator picked for this task.` : `Loaded ${from} skill "${name}".`,
        tag: `skill ${name}`,
      });
    }
    case "prepared": {
      // The harness read these before the first step (src/worker/prepare.ts), so no model step was spent on them.
      const files = Array.isArray(data.files) ? data.files.filter((f): f is string => typeof f === "string") : [];
      return agent({ text: files.length ? `Started with ${files.join(", ")} already read.` : "Started with the project's file list.", tag: "read ahead" });
    }
    case "brief": {
      // The task was handed over as one of the two task skills (coordinator/brief.ts). The kind is one of the
      // extension's own names, checked here, never a model's text.
      const kind = TASK_KINDS.find((k) => k === data.kind);
      if (!kind) return undefined;
      return agent({ text: `My task was given to me as the skill \`${kind}\`${data.source === "user" ? " (your own version of it)" : ""}: the task itself, how to work, and the form of my report. You can read it under Settings > Skills.`, tag: "task skill" });
    }
    case "context_fitted": {
      // Its first message was made smaller to fit the model's context window (worker.ts, firstMessage). Built
      // from the names the extension gave the parts, never from text a model wrote.
      const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
      const leftOut = names(data.leftOut);
      const shortened = names(data.shortened);
      if (!leftOut.length && !shortened.length) return undefined;
      const window = typeof data.window === "number" ? ` of ${data.window.toLocaleString("en-US")} tokens` : "";
      const parts = [leftOut.length ? `left out: ${leftOut.join(", ")}` : "", shortened.length ? `shortened: ${shortened.join(", ")}` : ""].filter(Boolean).join("; ");
      return agent({ text: `Not everything I was given fits the model's context window${window}, so I started with less (${parts}). My task itself is whole.`, tag: "context" });
    }
    case "names_not_found": {
      // Counted by rule from the task's own files (orchestrator.namesNotThere). The names come from the plan, a
      // model's text, so they are shown as code and never as a sentence of their own.
      const names = Array.isArray(data.names) ? data.names.filter((x): x is string => typeof x === "string" && /^[\w$.]{1,80}$/.test(x)) : [];
      const files = Array.isArray(data.files) ? data.files.filter((x): x is string => typeof x === "string").map((f) => short(f, 120)) : [];
      if (!names.length || !files.length) return undefined;
      return agent({ text: `Checked by rule: my task names ${names.map((n) => `\`${n}\``).join(", ")}, which ${files.join(", ")} ${files.length === 1 ? "does" : "do"} not have. I was told so and will look for what is really there.`, tag: "names" });
    }
    case "share_split": {
      // A survey reader whose reply could not be used reads its part again as two halves (survey.splitShare). The
      // halves are named by the extension (paths and line numbers); the model's unusable reply is not shown.
      const halves = Array.isArray(data.halves) ? data.halves.filter((h): h is string[] => Array.isArray(h) && h.every((x) => typeof x === "string")) : [];
      if (halves.length !== 2) return undefined;
      return agent({ text: `My reply for my part could not be used, so I read it again as two halves: first ${halves[0]!.join("; ")}, then ${halves[1]!.join("; ")}.`, tag: "read again" });
    }
    case "starts_after_failure": {
      // By rule (state/taskStore.needsWhatFailed): the tasks planned before this one failed, no file they were to
      // create is missing, and this task names nothing they were to add. Only the count is shown: the titles are
      // the plan's, a model's text.
      const failed = Array.isArray(data.failed) ? data.failed.length : 0;
      if (!failed) return undefined;
      // A document starts whatever failed before it (orchestrator.runAll): it tells what was done and what was not.
      if (data.document === true) return agent({ text: `${failed === 1 ? "The task" : `${failed} tasks`} planned before mine did not finish. I write a document, so I start all the same and write ${failed === 1 ? "it" : "them"} as not done.`, tag: "after a failure" });
      return agent({ text: `${failed === 1 ? "The task" : `${failed} tasks`} planned before mine did not finish. My task names nothing ${failed === 1 ? "it was" : "they were"} to add and no file is missing, so I start on the files as they are and do my own part.`, tag: "after a failure" });
    }
    case "target_size": {
      // Measured by rule from the task's own files (orchestrator.placeFor). Names and paths are the project's, shown as code.
      const targets = Array.isArray(data.targets) ? data.targets.filter((t): t is Record<string, unknown> => !!t && typeof t === "object" && typeof (t as Record<string, unknown>).path === "string") : [];
      const lines = typeof data.lines === "number" && data.lines > 0 ? ` (about ${Math.floor(data.lines)} lines)` : "";
      const said = targets.slice(0, 2).flatMap((t) => {
        const path = short(String(t.path), 120);
        const span = typeof t.from === "number" && typeof t.to === "number" ? t.to - t.from + 1 : undefined;
        if (t.whole === true && typeof t.total === "number") return [`${path} is ${Math.floor(t.total)} lines`];
        if (span === undefined) return [];
        return [typeof t.name === "string" && /^[\w$.]{1,120}$/.test(t.name) ? `\`${t.name}\` in ${path} is ${span} lines` : `lines ${t.from}-${t.to} of ${path} are ${span} lines`];
      });
      if (!said.length) return undefined;
      return agent({ text: `Checked by rule: ${said.join(", and ")}, more than I can have in front of me at once in this context window${lines}. I was told to make one small, complete change there and to say what is left.`, tag: "size" });
    }
    case "plan_sized":
      // Written by the extension from what it measured (runLoop.makePlan): which tasks were too large for one sub-agent.
      return coordinator(`Plan adjusted: ${short(event.message, 600)}`);
    case "plan_repair":
      return coordinator(`Plan adjusted: ${short(event.message)}`);
    default:
      return undefined;
  }
}
