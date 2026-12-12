import { ChatMessage } from "../providers/types";
import type { SurveyRecord } from "../chat/survey";

export type TaskStatus =
  | "pending"
  | "running"
  | "verifying"
  | "awaiting_approval"
  | "done"
  | "failed"
  | "cancelled";

export interface Task {
  id: string;
  title: string;
  instructions: string;
  parentId?: string;
  dependsOn: string[];
  /** Glob patterns the task may write to. */
  fileScope: string[];
  /**
   * Set when the planner said the task only reads ("changes": false) and still gave it files that are not documents
   * only: it runs read-only, and its files are where it starts reading. Comparison attempt 13: three tasks of the
   * report were planned so, with globs of Python files as their files, ran as change tasks limited to code, and could write nothing
   * they were asked for. A task with no file at all only reads too (readsOnly). A document planned as read-only is
   * not taken at its word: run 4 planned "Write docs/usage.md" so, and its writer has to write it.
   */
  readOnly?: boolean;
  /** Skills the planner gave this task. Their text is in the sub-agent's first message. */
  skills?: string[];
  status: TaskStatus;
  attempts: number;
  changedFiles?: string[];
  /** Files a failed attempt had written, so a retry can build on them. Never applied. */
  unfinished?: { path: string; content: string }[];
  summary?: string;
  error?: string;
  /** The most recent error, kept after the task is retried. */
  lastError?: string;
  /**
   * Set when the task failed because its sub-agent used every step it had without finishing, with no automatic
   * retry left. A fix-up round does not start such a task again: the same task with the same steps ends the same way.
   */
  outOfSteps?: boolean;
  /**
   * Set when the task failed because its sub-agent said it could not do it (a report that begins "Result: not done",
   * as the brief of a change task allows). Its drafts were taken back. Like a task out of steps, a fix-up round does
   * not start it again.
   */
  gaveUp?: boolean;
  /** Times the task was retried automatically after it failed (agentic.delegation.autoRetries). */
  autoRetries?: number;
  createdAt: string;
  updatedAt: string;
}

/** Whether a task only reads: it has no file it may write, or the planner said it changes nothing (Task.readOnly). */
export function readsOnly(task: Pick<Task, "fileScope" | "readOnly">): boolean {
  return task.readOnly === true || task.fileScope.length === 0;
}

export interface Run {
  id: string;
  /** What the coordinator asked the sub-agents to do. Written by a model: untrusted in later prompts. */
  request: string;
  /** The user's own message that started the run, kept apart from the model-written request. Trusted. */
  userRequest?: string;
  /** Research runs only read files; their tasks are questions answered by read-only sub-agents. */
  kind?: "change" | "research";
  /** The only folder this run's agents may touch. */
  workspaceRoot?: string;
  /** What the coordinator had learned when the run was planned. Every sub-agent of the run gets it. */
  briefing?: string;
  /**
   * The survey of the project's code this run made (a research run) or was planned from (chat/survey.ts): what
   * readers noted about every part of the code, and what the extension counted. Model-written notes: untrusted.
   */
  survey?: SurveyRecord;
  /** File changes the sub-agents propose. Nothing is written to the project until one is accepted. */
  changes?: PendingChange[];
  /**
   * "Done when": the checks written from the user's request before the work started, each of which failed on the
   * project as it was (coordinator/acceptance.ts). Empty when none could be made; undefined when they are off.
   */
  acceptance?: AcceptanceCheck[];
  /**
   * Checks that were written for the request and could not be used, with why: parts of the request that nothing is
   * run for. Model-written text, so untrusted in prompts. A result with any of these is not verified as a whole.
   */
  acceptanceLeftOut?: { what: string; why: string }[];
  /**
   * Tasks of the plan that change code and wait for work that changes none (research, or a document such as a
   * report): held out of `tasks` until that work is done, then planned again from what it found (coordinator/plan.ts
   * stageAfterFindings, chat/runLoop.ts planLater). `findings` are the ids of the tasks they are planned from.
   * Written by the planner model: untrusted in prompts.
   */
  later?: { findings: string[]; tasks: LaterTask[] };
  /**
   * The VS Code extension host running this run right now. Set while its
   * sub-agents work and cleared when they stop, so a run left with this set
   * by a process that no longer exists was cut off by a restart.
   */
  activeIn?: { pid: number; since: string };
  createdAt: string;
  updatedAt: string;
  tasks: Task[];
}

/** A planned task held until what it waits for is done (Run.later). */
export interface LaterTask {
  id: string;
  title: string;
  instructions: string;
  dependsOn: string[];
  fileScope: string[];
  changes?: boolean;
  skills?: string[];
}

/**
 * One acceptance check of a run: a command the extension runs in a copy of the project, which failed there before
 * the run and must pass on the drafts. Its text was proposed by a model, so it is untrusted in later prompts.
 */
export interface AcceptanceCheck {
  id: number;
  /** What it shows once the request is done. */
  what: string;
  /** The command line, run from the project's root folder in a copy of the project. */
  command: string;
  /** A test script the command runs. It is written into copies of the project only, never into the project. */
  script?: { file: string; code: string };
  /** The project's files it is about (its script loads them, or its command runs one), as paths in the project. */
  files: string[];
  /** Text the command's output must contain, copied from the user's words. */
  prints?: string;
  /** The end of its output on the project before the run, where it failed. */
  before: string;
}

/**
 * One file a sub-agent wants to create or change. `original` is the file's
 * text when the sub-agent first read it (null for a new file), so the review
 * can show a side-by-side diff and notice if the file changed on disk since.
 */
/** Why the run took a draft back itself. See {@link PendingChange.setAside}. */
export type SetAsideReason = "task_failed" | "tests_failed";

export interface PendingChange {
  path: string;
  taskId: string;
  original: string | null;
  proposed: string;
  /** "reverted": it was accepted, then the user put the file back as it was before. */
  status: "pending" | "accepted" | "rejected" | "reverted";
  /** Set when accepted without the user: the auto-approve switch for edits was on. */
  auto?: boolean;
  /**
   * The text this draft was built on: the last version its sub-agent put up
   * for review, or else what the file held (with earlier drafts of the run)
   * when the sub-agent first wrote it. A draft whose basis is not the pending
   * draft of the same file did not see that draft, so the two are combined
   * instead of one replacing the other.
   */
  basis?: string | null;
  /** Other sub-agents whose drafts of this file were combined into this one, by task id. */
  combinedWith?: string[];
  /** Set when the file on disk had changed and the draft was combined with it on Accept. */
  combinedWithDisk?: boolean;
  /** Two versions changed the same lines. The draft cannot be accepted until the user picks how to resolve it. */
  conflict?: DraftConflict;
  /**
   * Another sub-agent's draft of this file that this one replaced or was combined with, as it was then. Kept only
   * while this draft waits, so that draft comes back if this one is set aside.
   */
  under?: PendingChange;
  /**
   * Set on a rejected draft that the run took back itself, not the user. "task_failed": its sub-agent's task failed,
   * so the draft was never checked or reviewed. "tests_failed": where the run ended and no round was left to repair
   * it, the project's tests failed more with the fix-up rounds' drafts than before them, or no test passed any more
   * with a draft that no review accepted (chat/verifier.ts, takeBackWhatBrokeTheTests). Either way it is out of the copy later tasks and checks work in, and out of
   * "Accept all".
   */
  setAside?: SetAsideReason;
}

/**
 * Two versions of one file that changed the same lines: this draft and either
 * another sub-agent's draft ("draft") or the file as it is now on disk
 * ("disk"). Nothing is lost: both texts are kept until the user picks one,
 * or both with conflict markers to sort out in the editor.
 */
export interface DraftConflict {
  with: "draft" | "disk";
  /** The other sub-agent, for a conflict between two drafts. */
  otherTaskId?: string;
  /** The other version: the other sub-agent's draft, or the file on disk. */
  other: string;
  /** The text both versions started from. */
  base: string;
  /** Both versions combined, with git-style markers around each conflicting part (the other version first). */
  markers: string;
  /** How many places conflict. */
  regions: number;
}

/** How the user resolves a conflict: keep the other version, keep this draft, or keep both with markers. */
export type ConflictChoice = "other" | "draft" | "both";

/**
 * Where a sub-agent was when it last started a step: its conversation and
 * its drafts. Saved as it works, so a sub-agent cut off by a restart can
 * continue from there instead of starting over.
 */
export interface TaskCheckpoint {
  savedAt: string;
  /** Steps it had taken in that attempt. */
  turns: number;
  history: ChatMessage[];
  drafts: { path: string; original: string | null; content: string; basis?: string | null }[];
}

export interface RunEvent {
  time: string;
  runId: string;
  taskId?: string;
  type: string;
  message: string;
  data?: Record<string, unknown>;
}

/** Allowed status changes. Anything else is a bug in the caller. */
export const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  pending: ["running", "cancelled"],
  // Research tasks have nothing to verify, so they go straight to done.
  running: ["verifying", "done", "failed", "cancelled", "pending"],
  verifying: ["running", "awaiting_approval", "done", "failed", "cancelled", "pending"],
  awaiting_approval: ["done", "failed", "cancelled", "pending"],
  done: [],
  failed: ["pending"],
  cancelled: ["pending"],
};
