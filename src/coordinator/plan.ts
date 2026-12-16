import { z } from "zod";
import { normalizeWorkspacePath, scopesOverlap } from "../tools/paths";
import { writesDocumentsOnly } from "./runFacts";

/** Hard cap on tasks per plan. The setting agentic.delegation.maxTasks picks a lower limit. */
export const MAX_TASKS = 30;
/** Used when no limit is passed. */
export const DEFAULT_MAX_TASKS = 12;

const taskSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "id must be a short lowercase slug like 'add-login-form'")
    .describe("Short lowercase slug, unique within the plan"),
  title: z.string().min(3).max(80),
  instructions: z
    .string()
    .min(10)
    .max(1200)
    .describe("What the worker must do, written so it can be done without seeing the other tasks"),
  // Defaults to none: a one-task plan without it was rejected four times in e2e run 6.
  dependsOn: z.array(z.string()).default([]).describe("ids of tasks that must finish first"),
  // An empty list is allowed only for a task that only reads ("changes": false); superRefine holds the others to it.
  fileScope: z
    .array(z.string())
    .max(10)
    .describe('Workspace-relative files or globs this task may write, for example src/auth/**; [] for a task that only reads ("changes": false)'),
  changes: z
    .boolean()
    .optional()
    .describe("false if the task only reads files and reports back; true if it creates or edits files"),
  skills: z
    .array(z.string().max(60))
    .max(6)
    .optional()
    .describe("Names of skills from the skill list that fit this task, at most 2"),
});

export type PlannedTask = z.infer<typeof taskSchema>;

const planShape = z.object({
  tasks: z.array(taskSchema).min(1).max(MAX_TASKS),
});

/**
 * The plan's graph and path checks. With `filesChosenLater`, a task that changes files may list none when it waits
 * for a task that finds out what to change (one that only reads, or writes a document): it is held and planned
 * again, with its files, from what that task found (stageAfterFindings, chat/runLoop.ts planLater). Only for a plan
 * whose held tasks are planned again; anywhere else such a task could only run without a file it may write.
 *
 * Comparison on tomlkit, attempt 19: the first plan's "refactor-all" carried out section 4 of the report and waited
 * for "plan-refactoring-items", which chose the items. The model said in its thinking that it could not name the
 * files before that task had chosen them; the plan was refused four times for it, and nothing ran.
 */
function planChecks(filesChosenLater: boolean) {
  return (plan: z.infer<typeof planShape>, ctx: z.RefinementCtx) => {
    const ids = new Set<string>();
    const held = filesChosenLater ? new Set(stageAfterFindings(plan.tasks).later.map((t) => t.id)) : new Set<string>();
    plan.tasks.forEach((t, i) => {
      if (ids.has(t.id)) {
        ctx.addIssue({ code: "custom", path: ["tasks", i, "id"], message: `Duplicate id '${t.id}'` });
      }
      ids.add(t.id);
      if (t.fileScope.length === 0 && t.changes !== false && !held.has(t.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["tasks", i, "fileScope"],
          message: filesChosenLater
            ? `Task '${t.id}' changes files but lists none in fileScope. List the files it creates or changes. If a task of this plan that only reads, or writes a document, decides which files it changes, make '${t.id}' wait for that task (dependsOn): it is then planned again, with its files, from what that task found. A task that only reads sets "changes": false`
            : `Task '${t.id}' changes files but lists none in fileScope. List the files it creates or changes; a task that only reads sets "changes": false`,
        });
      }
      t.fileScope.forEach((g, j) => {
        if (!normalizeWorkspacePath(g)) {
          ctx.addIssue({
            code: "custom",
            path: ["tasks", i, "fileScope", j],
            message: `'${g}' must be a relative path inside the workspace`,
          });
        }
      });
    });
    plan.tasks.forEach((t, i) => {
      t.dependsOn.forEach((d, j) => {
        if (!ids.has(d)) {
          ctx.addIssue({ code: "custom", path: ["tasks", i, "dependsOn", j], message: `Unknown task id '${d}'` });
        } else if (d === t.id) {
          ctx.addIssue({ code: "custom", path: ["tasks", i, "dependsOn", j], message: "A task cannot depend on itself" });
        }
      });
    });
    const cycle = findCycle(plan.tasks);
    if (cycle) {
      ctx.addIssue({ code: "custom", path: ["tasks"], message: `Dependency cycle: ${cycle.join(" -> ")}` });
    }
  };
}

/**
 * The plan the coordinator model must return. Graph and path checks live in
 * superRefine, so their errors go back to the model as retry feedback.
 */
export const planSchema = planShape.superRefine(planChecks(false));

/** The same, for a plan whose held tasks are planned again: a held task may leave its files to that plan (planChecks). */
export const planSchemaFilesChosenLater = planShape.superRefine(planChecks(true));

export type Plan = z.infer<typeof planSchema>;

/**
 * Drops dependsOn ids that name no task in the plan, or the task itself. Run 9: qwen copied
 * "add-user-model" from the prompt's example into a real plan, and the retry cost a model call.
 * A dependency on a task that does not exist cannot be waited for anyway.
 */
export function dropUnknownDependencies(value: unknown): unknown {
  const plan = value as { tasks?: unknown };
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.tasks)) return value;
  const tasks = plan.tasks as { id?: unknown; dependsOn?: unknown }[];
  const ids = new Set(tasks.map((t) => (t && typeof t === "object" ? t.id : undefined)).filter((id): id is string => typeof id === "string"));
  return {
    ...plan,
    tasks: tasks.map((t) => (t && typeof t === "object" && Array.isArray(t.dependsOn) ? { ...t, dependsOn: t.dependsOn.filter((d) => typeof d !== "string" || (ids.has(d) && d !== t.id)) } : t)),
  };
}

/**
 * Takes out fileScope entries that name no file at all (empty or only spaces). Comparison on tomlkit, attempt 11: the
 * fix-up plan's second task, "Run tests after Container fix" ("changes": false), had `fileScope: [""]`; the plan was
 * refused for that path three times with the same reply, and the fix-up round never ran. A blank entry gives a task
 * no file it could write, so taking it out changes nothing the task may do. A task left with no file is then held
 * to the schema like any other: allowed when it only reads, sent back when it changes files.
 */
export function dropBlankPaths(value: unknown): unknown {
  const plan = value as { tasks?: unknown };
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.tasks)) return value;
  const blank = (g: unknown) => typeof g === "string" && g.trim() === "";
  return {
    ...plan,
    tasks: (plan.tasks as { fileScope?: unknown }[]).map((t) =>
      t && typeof t === "object" && Array.isArray(t.fileScope) && t.fileScope.some(blank) ? { ...t, fileScope: t.fileScope.filter((g) => !blank(g)) } : t,
    ),
  };
}

/**
 * A plan with more tasks than allowed, with the extra tasks merged into one. Run 14 repeat 2,
 * python-project: a fix-up round allows one task, qwen planned two four times in a row, and the fix-up never ran.
 * Merging keeps every instruction and file; tasks that are not well-formed objects are left for validation.
 *
 * The tasks that are joined are the last ones none of which waits for another of them: a task is planned after
 * others because it needs what they leave, and one sub-agent that does both has nothing to wait for. Comparison on
 * tomlkit, attempt 8: three code tasks and "Write CHANGES.md", which waited for all of them, became one task on four
 * files; it gave up on the code, and the results file was never written. With no such run of tasks (every task
 * waits for the one before it), the last ones are joined as before.
 */
export function mergeExtraTasks(value: unknown, limit: number): unknown {
  const plan = value as { tasks?: unknown };
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.tasks) || plan.tasks.length <= limit || limit < 1) return value;
  type Raw = { id?: unknown; title?: unknown; instructions?: unknown; dependsOn?: unknown; fileScope?: unknown; changes?: unknown; skills?: unknown };
  const tasks = plan.tasks as Raw[];
  if (!tasks.every((t) => t && typeof t === "object" && typeof t.instructions === "string" && Array.isArray(t.fileScope))) return value;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  // How many tasks become one, and where that run of tasks ends: as late in the plan as none of them waits for another.
  const size = tasks.length - limit + 1;
  const apart = (run: Raw[]) => {
    const ids = new Set(run.map((t) => t.id));
    return run.every((t) => strings(t.dependsOn).every((d) => d === t.id || !ids.has(d)));
  };
  let end = tasks.length;
  while (end > size && !apart(tasks.slice(end - size, end))) end--;
  if (!apart(tasks.slice(end - size, end))) end = tasks.length;
  const before = tasks.slice(0, end - size);
  const merged = tasks.slice(end - size, end);
  const after = tasks.slice(end);
  const kept = [...before, ...after];
  const mergedIds = new Set(merged.map((t) => t.id).filter((id) => typeof id === "string"));
  const first = merged[0]!;
  const one: Raw = {
    ...first,
    instructions: merged.map((t, i) => `${i + 1}. ${String(t.instructions).trim()}`).join(" ").slice(0, 1200),
    fileScope: [...new Set(merged.flatMap((t) => strings(t.fileScope)))].slice(0, 10),
    dependsOn: [...new Set(merged.flatMap((t) => strings(t.dependsOn)))].filter((d) => !mergedIds.has(d)),
    ...(merged.some((t) => t.changes !== undefined) ? { changes: merged.some((t) => t.changes === true) } : {}),
    ...(merged.some((t) => Array.isArray(t.skills)) ? { skills: [...new Set(merged.flatMap((t) => strings(t.skills)))].slice(0, 6) } : {}),
  };
  const keptIds = new Set(kept.map((t) => t.id));
  // A kept task that waited for a merged one now waits for the merged task, unless that would point at itself.
  const remap = (t: Raw): Raw => ({ ...t, dependsOn: [...new Set(strings(t.dependsOn).map((d) => (mergedIds.has(d) ? (first.id as string) : d)))].filter((d) => d !== t.id && (keptIds.has(d) || d === first.id)) });
  return { ...plan, tasks: [...before.map(remap), one, ...after.map(remap)] };
}

/**
 * A plan that was sent back for some of its tasks, with the reply put into it: the tasks that were not sent back stay
 * as they were, whatever the reply holds, and the reply's other tasks take the place of the ones that were.
 *
 * Comparison run of 2026-12-07 (tomlkit, the final rerun): the first plan had four tasks that write ANALYSIS.md, three
 * code tasks, the tests and CHANGES.md. Three code tasks named a function larger than a sub-agent can hold, so the
 * plan was sent back with "Keep the other tasks as they are". The reply was cut off, and the next one held the code
 * tasks only: the report was never written, in a run whose survey had read the code for it. The second fix-up round
 * lost its "Write ANALYSIS.md" task the same way. What a check did not object to is not the model's to write again.
 *
 * - A task of the reply with the id of a kept task is ignored: the kept one stands.
 * - A task that was sent back is replaced by the reply's tasks on its files, in the reply's order. With none, it
 *   stays as it was (its sub-agent is told the measured size), so no part of the plan is lost.
 * - A reply task on other files (a new helper file) follows the last replaced task.
 * - Whoever waited for a replaced task waits for all of its parts, and its parts wait for what it waited for.
 * - Over `limit`, the reply's tasks on other files are left out first, from the end (not one that another task of
 *   the reply waits for); then the parts of one replaced task are joined from the end until the plan fits, so the
 *   plan's other tasks are not the ones merged away.
 * A reply that is not a list of well-formed tasks is returned as it is, for validation to answer.
 */
export function putBackKeptTasks(first: Plan, sentBack: ReadonlySet<string>, reply: unknown, limit: number): unknown {
  const value = reply as { tasks?: unknown };
  if (!value || typeof value !== "object" || !Array.isArray(value.tasks)) return reply;
  type Raw = { id?: unknown; title?: unknown; instructions?: unknown; dependsOn?: unknown; fileScope?: unknown; changes?: unknown; skills?: unknown };
  const raw = value.tasks as Raw[];
  if (!raw.every((t) => t && typeof t === "object" && typeof t.id === "string" && typeof t.instructions === "string" && Array.isArray(t.fileScope))) return reply;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const replaced = first.tasks.filter((t) => sentBack.has(t.id));
  const keptIds = new Set(first.tasks.filter((t) => !sentBack.has(t.id)).map((t) => t.id));
  const fresh = raw.filter((t) => !keptIds.has(t.id as string));
  // The parts that take each replaced task's place: a reply task with its id, then the reply's other tasks on its files.
  const partsOf = new Map<string, Raw[]>(replaced.map((t) => [t.id, []]));
  const others: Raw[] = [];
  for (const r of fresh) {
    const host = partsOf.get(r.id as string) ?? partsOf.get(replaced.find((t) => scopesOverlap(strings(r.fileScope), t.fileScope))?.id ?? "");
    (host ?? others).push(r);
  }
  // Two replaced tasks on the same file: the parts are under one of them, and they stand for both.
  const coveredBy = new Map<string, string>();
  for (const t of replaced) {
    if (partsOf.get(t.id)!.length) continue;
    const host = replaced.find((e) => e.id !== t.id && partsOf.get(e.id)!.length > 0 && scopesOverlap(e.fileScope, t.fileScope));
    if (host) coveredBy.set(t.id, host.id);
  }
  // Over the limit: the parts of one replaced task are joined, last two first, the task with the most parts first.
  const total = () => keptIds.size + replaced.reduce((n, t) => n + (partsOf.get(t.id)!.length || (coveredBy.has(t.id) ? 0 : 1)), 0) + others.length;
  // Over the limit, a task the reply added on other files goes first, the last one first, unless another task of the
  // reply waits for it: the plan was sent back for the size of some tasks, not for more work, and what it already
  // held is not joined together to make room for what nobody asked for. Comparison on tomlkit, attempt 8: sent back
  // for two functions, the planner added six tasks on other places; with the nine it had that was fifteen, and the
  // last four of the first plan were joined into one, the task for CHANGES.md among them.
  const waitedFor = (id: unknown) => [...partsOf.values(), others].some((list) => list.some((t) => t.id !== id && strings(t.dependsOn).includes(id as string)));
  while (limit >= 1 && total() > limit) {
    const i = others.map((t) => !waitedFor(t.id)).lastIndexOf(true);
    if (i < 0) break;
    others.splice(i, 1);
  }
  while (limit >= 1 && total() > limit) {
    const most = [...partsOf.values()].filter((p) => p.length > 1).sort((x, y) => y.length - x.length)[0];
    if (!most) break;
    const b = most.pop()!;
    const a = most[most.length - 1]!;
    const gone = b.id as string;
    most[most.length - 1] = {
      ...a,
      instructions: `${String(a.instructions).trim()} Then: ${String(b.instructions).trim()}`.slice(0, 1200),
      fileScope: [...new Set([...strings(a.fileScope), ...strings(b.fileScope)])].slice(0, 10),
      dependsOn: [...new Set([...strings(a.dependsOn), ...strings(b.dependsOn)])].filter((d) => d !== a.id && d !== gone),
      ...(a.changes !== undefined || b.changes !== undefined ? { changes: a.changes === true || b.changes === true } : {}),
      ...(Array.isArray(a.skills) || Array.isArray(b.skills) ? { skills: [...new Set([...strings(a.skills), ...strings(b.skills)])].slice(0, 6) } : {}),
    };
    // Whoever waited for the part that is gone waits for the one it was joined to.
    for (const list of [...partsOf.values(), others]) list.forEach((t, i) => (list[i] = { ...t, dependsOn: [...new Set(strings(t.dependsOn).map((d) => (d === gone ? (a.id as string) : d)))].filter((d) => d !== t.id) }));
  }
  const lastReplaced = replaced[replaced.length - 1]?.id;
  const out: Raw[] = [];
  for (const t of first.tasks) {
    if (keptIds.has(t.id)) out.push(t);
    else if (partsOf.get(t.id)!.length) out.push(...partsOf.get(t.id)!);
    else if (!coveredBy.has(t.id)) out.push(t);
    if (t.id === lastReplaced) out.push(...others);
  }
  const ids = new Set(out.map((t) => t.id as string));
  // The id of a replaced task that is gone stands for its parts: whoever waited for it waits for all of them.
  const standsFor = new Map<string, string[]>();
  for (const t of replaced) {
    if (ids.has(t.id)) continue;
    const parts = partsOf.get(t.id)!.length ? partsOf.get(t.id)! : (partsOf.get(coveredBy.get(t.id) ?? "") ?? []);
    if (parts.length) standsFor.set(t.id, parts.map((p) => p.id as string));
  }
  // A part waits for what the task it takes the place of waited for: the reply was asked for the parts of a place,
  // not for when they run. Comparison on tomlkit, attempt 17: `split-parser-table` waited for the report's plan
  // section; its three parts in the reply waited only for each other, so they ran before the report, its writer was
  // shown them as the plan's other tasks and copied them into the report's plan, and they were planned a second time
  // after it.
  const inherited = new Map<string, string[]>();
  for (const r of replaced) {
    const parts = partsOf.get(r.id)!.length ? partsOf.get(r.id)! : (partsOf.get(coveredBy.get(r.id) ?? "") ?? []);
    for (const p of parts) inherited.set(p.id as string, [...(inherited.get(p.id as string) ?? []), ...r.dependsOn]);
  }
  const tasks = out.map((t) => ({
    ...t,
    // A part does not wait for the task it is a part of.
    dependsOn: [...new Set([...strings(t.dependsOn), ...(inherited.get(t.id as string) ?? [])].flatMap((d) => (standsFor.has(d) ? (standsFor.get(d)!.includes(t.id as string) ? [] : standsFor.get(d)!) : [d])))].filter((d) => d !== t.id),
  }));
  const graph = tasks as unknown as Pick<PlannedTask, "id" | "dependsOn">[];
  // Known ids only for the cycle check; an unknown one is left for dropUnknownDependencies.
  const known = graph.map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => ids.has(d)) }));
  return { ...value, tasks: findCycle(known) ? breakCycles(known) : tasks };
}

export function findCycle(tasks: Pick<PlannedTask, "id" | "dependsOn">[]): string[] | undefined {
  const deps = new Map(tasks.map((t) => [t.id, t.dependsOn]));
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, trail: string[]): string[] | undefined => {
    if (state.get(id) === "done") return undefined;
    if (state.get(id) === "visiting") return [...trail.slice(trail.indexOf(id)), id];
    state.set(id, "visiting");
    for (const d of deps.get(id) ?? []) {
      const found = visit(d, [...trail, id]);
      if (found) return found;
    }
    state.set(id, "done");
    return undefined;
  };
  for (const t of tasks) {
    const found = visit(t.id, []);
    if (found) return found;
  }
  return undefined;
}

function dependsTransitively(tasks: Map<string, PlannedTask>, from: string, on: string): boolean {
  const seen = new Set<string>();
  const stack = [...(tasks.get(from)?.dependsOn ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === on) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(tasks.get(id)?.dependsOn ?? []));
  }
  return false;
}

export interface Repair {
  taskId: string;
  addedDependency: string;
  reason: string;
}

/**
 * Makes a valid plan safe to run in parallel without another model call.
 * Paths are normalized, and when two unordered tasks could write the same
 * files, the later one is made to wait for the earlier one.
 */
export function repairPlan(plan: Plan): { plan: Plan; repairs: Repair[] } {
  const tasks = plan.tasks.map((t) => ({
    ...t,
    dependsOn: [...new Set(t.dependsOn)],
    fileScope: [...new Set(t.fileScope.map((g) => normalizeWorkspacePath(g)!))],
  }));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const repairs: Repair[] = [];
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i]!;
      const b = tasks[j]!;
      if (dependsTransitively(byId, a.id, b.id) || dependsTransitively(byId, b.id, a.id)) continue;
      if (scopesOverlap(a.fileScope, b.fileScope)) {
        b.dependsOn.push(a.id);
        repairs.push({ taskId: b.id, addedDependency: a.id, reason: "file scopes overlap" });
      }
    }
  }
  return { plan: { tasks }, repairs };
}

/**
 * Joins tasks that write the same files into one task. Used for fix-up rounds: run 6E planned "Fix median"
 * and "Revert average" on the same src/stats.js, and the two sub-agents undid each other until the run timed out.
 * Tasks that only read (empty file scope) are left alone.
 */
export function mergeSameFileTasks(tasks: PlannedTask[]): PlannedTask[] {
  const out: PlannedTask[] = [];
  const into = new Map<string, string>();
  for (const t of tasks) {
    const host = t.fileScope.length ? out.find((o) => o.fileScope.length && scopesOverlap(o.fileScope, t.fileScope)) : undefined;
    if (!host) {
      out.push({ ...t, dependsOn: [...t.dependsOn], fileScope: [...t.fileScope] });
      continue;
    }
    into.set(t.id, host.id);
    host.instructions = `${host.instructions}\n\nAlso (planned as a separate task on the same file; where the two disagree, follow the user's request and leave code it did not ask about as it is): ${t.instructions}`;
    host.fileScope = [...new Set([...host.fileScope, ...t.fileScope])];
    host.dependsOn = [...new Set([...host.dependsOn, ...t.dependsOn])];
    if (t.skills?.length) host.skills = [...new Set([...(host.skills ?? []), ...t.skills])];
    if (t.changes) host.changes = true;
  }
  for (const t of out) t.dependsOn = [...new Set(t.dependsOn.map((d) => into.get(d) ?? d))].filter((d) => d !== t.id);
  return breakCycles(out);
}

/**
 * Joins the tasks that write the same document into the first of them, so one sub-agent writes it whole.
 * Comparison on tomlkit: the report was planned as four tasks on ANALYSIS.md, one per section, in attempts 6, 9 and
 * 11. Each writer sent the whole file again: in attempt 6 they rewrote each other's sections, in attempt 11 the first
 * was not accepted and sections 3 and 4 are in the file twice. Attempts 8 and 10 planned it as one task and the file
 * came out whole. A document task is one whose files are all documents (runFacts.ts writesDocumentsOnly); code
 * tasks on one file keep waiting for each other as before (repairPlan), each on its own measured part.
 *
 * A task is not joined where a task that is not a writer of that document lies between the two (a plan written
 * first, the code, then the plan brought up to date): joining them would undo that order.
 */
export function joinDocumentWriters(plan: Plan): { plan: Plan; joined: { taskId: string; into: string }[] } {
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const out: PlannedTask[] = [];
  const into = new Map<string, string>();
  for (const t of plan.tasks) {
    const host = writesDocumentsOnly(t.fileScope)
      ? out.find((h) => {
          if (!writesDocumentsOnly(h.fileScope) || !scopesOverlap(h.fileScope, t.fileScope)) return false;
          const writers = new Set([h.id, ...[...into].filter(([, to]) => to === h.id).map(([from]) => from)]);
          // Something else between them: t waits for a task that is not a writer and that waits for h.
          return !plan.tasks.some((x) => !writers.has(x.id) && x.id !== t.id && dependsTransitively(byId, t.id, x.id) && dependsTransitively(byId, x.id, h.id));
        })
      : undefined;
    if (!host) {
      out.push({ ...t, dependsOn: [...t.dependsOn], fileScope: [...t.fileScope] });
      continue;
    }
    into.set(t.id, host.id);
    // Bounded: a task's text is never cut from its sub-agent's first message, and the writer of a document also gets
    // the user's own message whole (orchestrator.ts briefingFor).
    host.instructions = clipText(`${host.instructions}\n\nIn the same file, also: ${t.instructions}`, 2400);
    host.fileScope = [...new Set([...host.fileScope, ...t.fileScope])];
    host.dependsOn = [...new Set([...host.dependsOn, ...t.dependsOn])];
    if (t.skills?.length) host.skills = [...new Set([...(host.skills ?? []), ...t.skills])].slice(0, 6);
    if (t.changes) host.changes = true;
  }
  if (!into.size) return { plan, joined: [] };
  const hosts = new Set(into.values());
  for (const t of out) {
    // Named for what it writes now: one part's title would tell its writer to write only that part.
    if (hosts.has(t.id)) t.title = `Write ${t.fileScope.join(", ")}`.slice(0, 80);
    t.dependsOn = [...new Set(t.dependsOn.map((d) => into.get(d) ?? d))].filter((d) => d !== t.id);
  }
  return { plan: { tasks: breakCycles(out) }, joined: [...into].map(([taskId, to]) => ({ taskId, into: to })) };
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 2)} …` : text;
}

/**
 * Whether a planned task changes code: it may write files, and not only documents. A task that changes files and
 * names none leaves them to what it waits for (planSchemaFilesChosenLater): it is held like a code task, and planned
 * again with its files.
 */
export function changesCode(t: Pick<PlannedTask, "fileScope" | "changes">): boolean {
  return t.changes !== false && (t.fileScope.length === 0 || !writesDocumentsOnly(t.fileScope));
}

/**
 * Splits a plan into the tasks that run now and the ones that are planned again once what they wait for is known.
 * A task that changes code and waits, directly or not, for a task that changes no code (one that only reads, or one
 * that writes a document) was planned before that task found anything: its place in the code was chosen from what
 * the planner had then. It is held, with every task that waits for it, and planned again from the finished tasks'
 * reports and documents (chat/runLoop.ts planLater). The coordinate skill's plan says to find out first and change
 * after; this is that order kept by the extension, whatever the planner wrote.
 *
 * Comparison on tomlkit, attempt 11: the plan made every code task wait for the report, as the skill says, but the
 * planner had already named their targets from the readers' notes. The report's first plan named the two largest
 * functions (two answer-key findings); its second plan was written to match the tasks already planned, and the
 * two functions were never worked on. Attempts 7 to 10 picked the code tasks before the report existed, too.
 *
 * `findings`: the tasks of `now` that change no code and that a held task waits for, directly or through other tasks
 * of `now`, whose results the next plan is made from. Comparison on tomlkit, attempt 24: the code tasks waited for
 * "run-tests", which waited for "write-analysis"; only the test run was taken as found, so the second plan was made
 * from "801 passed" and never saw ANALYSIS.md, and none of the report's planned items was carried out.
 */
export function stageAfterFindings(tasks: PlannedTask[]): { now: PlannedTask[]; later: PlannedTask[]; findings: string[] } {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const finds = new Set(tasks.filter(changesCode).flatMap((t) => t.dependsOn).filter((id) => byId.has(id) && !changesCode(byId.get(id)!)));
  if (!finds.size) return { now: tasks, later: [], findings: [] };
  const held = new Set(tasks.filter((t) => changesCode(t) && [...finds].some((f) => dependsTransitively(byId, t.id, f))).map((t) => t.id));
  const later = new Set(tasks.filter((t) => held.has(t.id) || [...held].some((h) => dependsTransitively(byId, t.id, h))).map((t) => t.id));
  const now = tasks.filter((t) => !later.has(t.id));
  // A finding is a task that changes no code and runs now, which a held task waits for, directly or not; one that is
  // itself held is planned again with it. In plan order, so the document a test run waited for comes before it.
  const findings = now.filter((f) => !changesCode(f) && [...held].some((h) => dependsTransitively(byId, h, f.id))).map((f) => f.id);
  return { now, later: tasks.filter((t) => later.has(t.id)), findings };
}

/** A file name as it stands in prose, with or without folders in front ("CHANGES.md", "docs/usage.md"). */
const FILE_NAME = /(?<![\w./~@:-])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/-]|\.[A-Za-z0-9])/g;

/** The documents a text names by file name ("CHANGES.md", "docs/usage.md"), each once, in order. */
export function documentsNamed(text: string | undefined): string[] {
  return fileNamesIn(text ?? "").filter((f) => writesDocumentsOnly([f]) && !!normalizeWorkspacePath(f));
}

/** The file names a text names, each once, in order. */
function fileNamesIn(text: string): string[] {
  return [...new Set([...text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ").matchAll(FILE_NAME)].map((m) => m[1]!.replace(/^\.\//, "")))];
}

/** The note a document's writer gets in place of the planner's text, when the code waits for what it chooses. */
export const CHOSEN_BY_THE_DOCUMENT = (files: string[]) =>
  `Write ${files.join(", ")} as the user's message asks for it, from what you read of the project's code. The tasks that change code wait for this document and carry out what it chooses, so what it finds and what it chooses are yours to work out from the code: nothing has been chosen for it before you.`;

/**
 * The plan's guesses are taken out of a document that held code waits for, when the user's own words name the
 * document: its writer gets the user's message (orchestrator.ts briefingFor) and a fixed note in place of the
 * planner's text. The held code is planned again from what the document chose (stageAfterFindings), so the document
 * has to choose it from the code, not copy the planner's guesses.
 *
 * Comparison on tomlkit, attempt 25: the first plan made its code tasks wait for the report, and wrote into the
 * report's task "From refactoring list, choose 5 items: 1) __all__ cleanup, 2) dumps function refactoring, ...":
 * the same five places as its own code tasks, picked before anything was read. The report chose them, the second
 * plan kept them, and one of them took 23 names out of tomlkit's public API. In attempts 22 and 23 the report's
 * task only said to study the project and write the four sections, and the report chose real long functions.
 *
 * A document the user's words do not name keeps the planner's text: there is nothing else to say what it holds.
 */
export function documentsChooseFromCode(now: PlannedTask[], findings: string[], userWords: string | undefined): { tasks: PlannedTask[]; rebriefed: string[] } {
  const words = userWords?.trim() ?? "";
  const rebriefed: string[] = [];
  const tasks = now.map((t) => {
    if (!words || !findings.includes(t.id) || t.changes === false || !writesDocumentsOnly(t.fileScope)) return t;
    if (!t.fileScope.some((f) => namesFile(words, f))) return t;
    rebriefed.push(t.id);
    return { ...t, instructions: CHOSEN_BY_THE_DOCUMENT(t.fileScope) };
  });
  return { tasks, rebriefed };
}

/**
 * A new document the user's own words name, that no task of the plan writes, goes to the task whose instructions
 * name it: it gets the file and may write it. Only a file known not to be in the project yet (`newFiles`, from
 * documentsNamed), so a task that names it can only be meant to create it, never one it would read; only a task
 * that writes no code (a task that reads code is not turned into one that may change it); with several, the last in
 * the plan.
 *
 * Comparison on tomlkit, attempt 25: the last task's instructions were "Run python3 -m pytest ... Document test
 * results in CHANGES.md", with "changes": false and no files. It could not write CHANGES.md, said in its report it
 * had, its review did not accept it, and the final message described a CHANGES.md that was never drafted.
 */
export function writersForNamedDocuments(plan: Plan, newFiles: ReadonlySet<string>): { plan: Plan; given: { taskId: string; path: string }[] } {
  const named = [...newFiles];
  if (!named.length) return { plan, given: [] };
  const tasks = plan.tasks.map((t) => ({ ...t, fileScope: [...t.fileScope] }));
  const given: { taskId: string; path: string }[] = [];
  for (const path of named) {
    if (tasks.some((t) => t.fileScope.some((f) => scopesOverlap([f], [path])))) continue;
    const writers = tasks.filter((t) => namesFile(`${t.title}\n${t.instructions}`, path) && (t.fileScope.length === 0 || writesDocumentsOnly(t.fileScope)));
    const to = writers.at(-1);
    if (!to) continue;
    to.fileScope.push(path);
    to.changes = true;
    given.push({ taskId: to.id, path });
  }
  return given.length ? { plan: { tasks }, given } : { plan, given };
}

/**
 * Tasks whose dependencies form a cycle, with the cycle broken by listing order: a task then waits only for tasks
 * listed before it. Run 18, rename-then-run-tests: a fix-up planned "fix convert.js", "update test.js" (after the
 * first) and a second convert.js task (after the test task); merging the two convert.js tasks left the first
 * waiting for the test task and the test task waiting for it, and the fix-up never ran ("Dependency cycle").
 * A plan without a cycle is returned as it is.
 */
export function breakCycles<T extends Pick<PlannedTask, "id" | "dependsOn">>(tasks: T[]): T[] {
  if (!findCycle(tasks)) return tasks;
  const position = new Map(tasks.map((t, i) => [t.id, i]));
  return tasks.map((t, i) => ({ ...t, dependsOn: t.dependsOn.filter((d) => (position.get(d) ?? -1) < i) }));
}

/**
 * Fix-up tasks that touch none of the files the missing work names, when other tasks do. Run 6H's fix-up plan
 * added "Fix 'away' mode test" next to the one thing verification found missing (a duplicate median in stats.js).
 * When no task's files are named, nothing is dropped: the missing work may not name files at all.
 */
export function offTargetTasks(tasks: PlannedTask[], missing: string[]): PlannedTask[] {
  const text = missing.join("\n").toLowerCase();
  const named = (t: PlannedTask) => t.fileScope.some((f) => {
    const plain = f.replace(/\/\*\*?$|\*.*$/, "").toLowerCase();
    const base = plain.split("/").pop() ?? "";
    return (plain.length > 0 && text.includes(plain)) || (base.length > 2 && text.includes(base));
  });
  return tasks.some(named) ? tasks.filter((t) => t.fileScope.length > 0 && !named(t)) : [];
}

/** Groups tasks into waves that can run at the same time. */
export function parallelWaves(tasks: Pick<PlannedTask, "id" | "dependsOn">[]): string[][] {
  const remaining = new Map(tasks.map((t) => [t.id, new Set(t.dependsOn)]));
  const waves: string[][] = [];
  while (remaining.size) {
    const wave = [...remaining].filter(([, deps]) => deps.size === 0).map(([id]) => id);
    if (wave.length === 0) throw new Error("Dependency cycle");
    waves.push(wave);
    for (const id of wave) remaining.delete(id);
    for (const deps of remaining.values()) for (const id of wave) deps.delete(id);
  }
  return waves;
}

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!;
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = d[j]!;
      d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return d[b.length]!;
}

/** True when text names a file by its path, or by its file name as a whole word. */
function namesFile(text: string, file: string): boolean {
  const base = file.split("/").pop()!;
  return text.includes(file) || new RegExp(`(^|[^\\w./-])${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`).test(text);
}

/**
 * Puts right a fileScope path the planner garbled. Run 10: a plan had "src/ther,mostat.js" for
 * src/thermostat.js, so every write was refused as out of scope and the task did nothing. A plain
 * path that is not in the project, and that the request and the task do not name as a new file, is
 * replaced by the one project file it is a slip away from (at most 2 edits, same folder depth), and only when the
 * user's own words name that file (audit of PR #54: a guess the user never anchored could widen a task's scope to
 * a file nobody asked to change). Otherwise the scope is kept, and a write outside it is refused as usual.
 */
export function snapScopes(plan: Plan, files: string[], named: string, userWords = named): { plan: Plan; snapped: { taskId: string; from: string; to: string }[] } {
  if (!files.length) return { plan, snapped: [] };
  const known = new Set(files);
  const snapped: { taskId: string; from: string; to: string }[] = [];
  const tasks = plan.tasks.map((t) => {
    const text = `${named}\n${t.instructions}`;
    const fileScope = t.fileScope.map((g) => {
      if (known.has(g) || /[*?[\]{}]/.test(g) || text.includes(g)) return g;
      const depth = g.split("/").length;
      const near = files.filter((f) => f.split("/").length === depth && editDistance(f, g) <= 2);
      if (near.length !== 1 || !namesFile(userWords, near[0]!)) return g;
      snapped.push({ taskId: t.id, from: g, to: near[0]! });
      return near[0]!;
    });
    return { ...t, fileScope: [...new Set(fileScope)] };
  });
  return { plan: { tasks }, snapped };
}
