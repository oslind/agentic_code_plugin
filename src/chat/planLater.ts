import { changesCode, PlannedTask } from "../coordinator/plan";
import { pendingBase } from "../changes/overlay";
import { NewTask } from "../state/taskStore";
import { LaterTask, Run } from "../state/types";
import { scopesOverlap } from "../tools/paths";

/**
 * Work held until what it waits for is done (Run.later, coordinator/plan.ts stageAfterFindings), and how it is put
 * into the run once it is planned again. Pure: the model call is in runLoop.planLater.
 */

/**
 * What the finished tasks found, for the planner: each document they drafted as it stands now, then their reports,
 * cut at `maxChars`. The document comes first because it is what the request asked for and what the changes are
 * to carry out (comparison on tomlkit: a report whose section 4 picks what is changed); a report says little more
 * than which file it wrote. Model-written text: the planner fences it.
 */
export function foundText(run: Run, findings: string[], maxChars: number): string {
  const tasks = findings.map((id) => run.tasks.find((t) => t.id === id)).filter((t): t is Run["tasks"][number] => !!t);
  const drafts = pendingBase(run.changes);
  const accepted = new Map((run.changes ?? []).filter((c) => c.status === "accepted").map((c) => [c.path, c.proposed]));
  const paths = [...new Set(tasks.flatMap((t) => (run.changes ?? []).filter((c) => c.taskId === t.id && (c.status === "pending" || c.status === "accepted")).map((c) => c.path)))];
  const documents = paths.map((p) => ({ path: p, text: drafts.get(p) ?? accepted.get(p) })).filter((d): d is { path: string; text: string } => typeof d.text === "string" && d.text.trim().length > 0);
  const reports = tasks.map((t) => `- "${t.title}" (${t.status.replace("_", " ")}): ${(t.summary ?? t.error ?? "no report").replace(/\s+/g, " ").trim()}`);
  const text = [...documents.map((d) => `${d.path}, as drafted:\n${d.text.trim()}`), reports.length ? `Their reports:\n${reports.join("\n")}` : ""].filter(Boolean).join("\n\n");
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 40))}\n[… cut: no room for the rest]` : text;
}

/**
 * The tasks of the run that have already ended, other than the findings (they are in `foundText`), one line each:
 * title, files, how it ended, and its report's "Changed:" line where it has one. Model-written: the planner fences it.
 * Comparison on tomlkit, attempt 12: the second plan was not told that three changes had just been made, and planned
 * the same three again.
 */
export function doneText(run: Run, findings: string[], maxChars: number): string {
  const ended = run.tasks.filter((t) => !findings.includes(t.id) && (t.status === "done" || t.status === "failed"));
  const line = (t: Run["tasks"][number]) => {
    const report = t.summary ?? t.error ?? "";
    const changed = /^Changed:\s*(.+)$/m.exec(report)?.[1] ?? report;
    return `- "${t.title}"${t.fileScope.length ? ` (${t.fileScope.slice(0, 3).join(", ")})` : ""}, ${t.status}: ${changed.replace(/\s+/g, " ").trim().slice(0, 240) || "no report"}`;
  };
  const text = ended.map(line).join("\n");
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 40))}\n[… cut: no room for the rest]` : text;
}

/** The held tasks as the first planner wrote them, one line each. Model-written: the planner fences it. */
export function waitingText(held: LaterTask[]): string {
  return held.map((t) => `- "${t.title}"${t.fileScope.length ? ` (${t.fileScope.slice(0, 3).join(", ")})` : ""}: ${t.instructions.replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
}

/**
 * The tasks to add to the run for the held work: the new plan's tasks in place of the held tasks that change code,
 * then the held tasks that change none (a results file planned after the code) waiting for them. `planned` is the
 * new plan, or undefined when it could not be made.
 *
 * - A new task that changes no code and writes a file a task of the run or a kept task already writes is left out:
 *   that part of the request is done or planned (the planner is shown the whole request and may plan the report
 *   or the results file again).
 * - With no task that changes code left in the new plan, the held tasks go in as first planned: nothing the request
 *   asked for is lost because a second plan went wrong.
 * - New ids where an id is taken; dependencies follow them. A kept task that waited for a held one waits for every
 *   task that changes code in the new plan.
 */
export function laterTasks(run: Run, later: NonNullable<Run["later"]>, planned: PlannedTask[] | undefined): { tasks: NewTask[]; replanned: boolean; leftOut: string[] } {
  const held = later.tasks.filter(changesCode);
  const kept = later.tasks.filter((t) => !changesCode(t));
  const others = [...run.tasks, ...kept];
  const fresh = (planned ?? []).filter((t) => changesCode(t) || !t.fileScope.length || !others.some((o) => o.fileScope.length && scopesOverlap(o.fileScope, t.fileScope)));
  const leftOut = (planned ?? []).filter((t) => !fresh.includes(t)).map((t) => t.title);
  const replanned = fresh.some(changesCode);
  const work: LaterTask[] = replanned ? fresh : held;
  const taken = new Set([...run.tasks.map((t) => t.id), ...kept.map((t) => t.id)]);
  const ids = new Map<string, string>();
  for (const t of work) {
    let id = t.id;
    for (let n = 2; taken.has(id); n++) id = `${t.id.slice(0, 36)}-${n}`;
    taken.add(id);
    ids.set(t.id, id);
  }
  const known = new Set(run.tasks.map((t) => t.id));
  const keptIds = new Set(kept.map((t) => t.id));
  const heldIds = new Set(held.map((t) => t.id));
  const codeIds = work.filter(changesCode).map((t) => ids.get(t.id)!);
  const asNew = (t: LaterTask, id: string, dependsOn: string[]): NewTask => ({
    id,
    title: t.title,
    instructions: t.instructions,
    fileScope: t.fileScope,
    dependsOn: [...new Set(dependsOn)].filter((d) => d !== id),
    ...(t.skills?.length ? { skills: t.skills } : {}),
  });
  // A new task waits for the others of its plan, or for a task of the run. Held tasks as first planned keep waiting
  // for the kept ones they waited for (a document between two code tasks).
  const target = (d: string) => (ids.has(d) ? [ids.get(d)!] : known.has(d) || (!replanned && keptIds.has(d)) ? [d] : []);
  const tasks = [
    ...work.map((t) => asNew(t, ids.get(t.id)!, t.dependsOn.flatMap(target))),
    ...kept.map((t) => asNew(t, t.id, t.dependsOn.flatMap((d) => (heldIds.has(d) ? (replanned ? codeIds : [ids.get(d) ?? d]) : known.has(d) || keptIds.has(d) ? [d] : [])))),
  ];
  return { tasks, replanned, leftOut };
}
