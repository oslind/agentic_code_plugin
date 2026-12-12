import { describe, expect, it } from "vitest";
import { mergeSameFileTasks, offTargetTasks, parallelWaves, planSchema, repairPlan } from "../src/coordinator/plan";

const t = (id: string, dependsOn: string[] = [], fileScope = [`src/${id}.ts`]) => ({
  id,
  title: `Task ${id}`,
  instructions: `Do the ${id} work properly.`,
  dependsOn,
  fileScope,
});

const issues = (input: unknown) => {
  const r = planSchema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

describe("planSchema", () => {
  it("accepts a valid plan", () => {
    expect(issues({ tasks: [t("a"), t("b", ["a"])] })).toEqual([]);
  });
  it("rejects duplicate ids, unknown deps and self deps", () => {
    const msgs = issues({ tasks: [t("a", ["a"]), t("a"), t("b", ["zzz"])] });
    expect(msgs.join("\n")).toMatch(/Duplicate id 'a'/);
    expect(msgs.join("\n")).toMatch(/Unknown task id 'zzz'/);
    expect(msgs.join("\n")).toMatch(/depend on itself/);
  });
  it("rejects cycles", () => {
    expect(issues({ tasks: [t("a", ["c"]), t("b", ["a"]), t("c", ["b"])] }).join()).toMatch(/cycle: a -> c -> b -> a/);
  });
  it("rejects scopes outside the workspace", () => {
    expect(issues({ tasks: [t("a", [], ["../x.ts"])] }).join()).toMatch(/inside the workspace/);
  });
  it("rejects more tasks than the hard cap", () => {
    const many = Array.from({ length: 31 }, (_, i) => t(`t${i}`));
    expect(issues({ tasks: many }).length).toBeGreaterThan(0);
  });
});

describe("repairPlan", () => {
  it("orders unordered tasks that could write the same files", () => {
    const plan = planSchema.parse({ tasks: [t("a", [], ["src/**"]), t("b", [], ["src/ui/x.ts"]), t("c", [], ["docs/x.md"])] });
    const { plan: fixed, repairs } = repairPlan(plan);
    expect(repairs).toEqual([{ taskId: "b", addedDependency: "a", reason: "file scopes overlap" }]);
    expect(fixed.tasks.find((x) => x.id === "b")?.dependsOn).toEqual(["a"]);
    expect(parallelWaves(fixed.tasks)).toEqual([["a", "c"], ["b"]]);
  });
  it("leaves tasks alone when they are already ordered", () => {
    const plan = planSchema.parse({ tasks: [t("a", [], ["src/a.ts"]), t("b", ["a"], ["src/a.ts"])] });
    expect(repairPlan(plan).repairs).toEqual([]);
  });
  it("normalizes scope paths", () => {
    const plan = planSchema.parse({ tasks: [t("a", [], ["./src//a.ts", "src/a.ts"])] });
    expect(repairPlan(plan).plan.tasks[0]?.fileScope).toEqual(["src/a.ts"]);
  });
  it("does not order a task planned as read-only after one that writes the same files: it writes nothing (attempt 13)", () => {
    const plan = planSchema.parse({ tasks: [t("code", [], ["src/**"]), { ...t("look", [], ["src/**/*.ts"]), changes: false }, { ...t("doc", [], ["NOTES.md"]), changes: false }, t("doc2", [], ["NOTES.md"])] });
    // A document planned as read-only is still its writer's to write (run 4), so it is ordered as before.
    expect(repairPlan(plan).repairs).toEqual([{ taskId: "doc2", addedDependency: "doc", reason: "file scopes overlap" }]);
  });
});

describe("a plan without dependsOn", () => {
  it("reads a missing dependsOn as no dependencies", () => {
    // e2e run 6 without structured output: a one-task plan without dependsOn was rejected four times.
    const parsed = planSchema.safeParse({ tasks: [{ id: "a", title: "Add toFahrenheit", instructions: "Add toFahrenheit to src/convert.js.", fileScope: ["src/convert.js"] }] });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.tasks[0]!.dependsOn).toEqual([]);
  });
});

describe("fix-up tasks on the same file", () => {
  it("joins tasks that write the same files into one, and points dependencies at it", () => {
    const t = (id: string, fileScope: string[], dependsOn: string[] = []) => ({ id, title: `Task ${id}`, instructions: `Do ${id}.`, fileScope, dependsOn });
    const merged = mergeSameFileTasks([t("a", ["src/stats.js"]), t("b", ["src/convert.js"]), t("c", ["src/stats.js"], ["b"]), t("d", ["test.js"], ["c"]), t("r", [])]);
    expect(merged.map((x) => x.id)).toEqual(["a", "b", "d", "r"]);
    expect(merged[0]).toMatchObject({ instructions: expect.stringMatching(/^Do a\.\n\nAlso \(planned as a separate task[^)]*follow the user's request[^)]*\): Do c\.$/), fileScope: ["src/stats.js"], dependsOn: ["b"] });
    expect(merged[2]!.dependsOn).toEqual(["a"]);
    expect(mergeSameFileTasks([t("x", []), t("y", [])]).map((x) => x.id)).toEqual(["x", "y"]);
  });
  it("never joins a change into a task planned as read-only on the same files, which would then run read-only", () => {
    const t = (id: string, fileScope: string[], changes?: boolean) => ({ id, title: `Task ${id}`, instructions: `Do ${id}.`, fileScope, dependsOn: [], ...(changes === undefined ? {} : { changes }) });
    expect(mergeSameFileTasks([t("look", ["src/stats.js"], false), t("fix", ["src/stats.js"]), t("fix2", ["src/stats.js"], true)]).map((x) => x.id)).toEqual(["look", "fix"]);
  });
});

describe("fix-up tasks the missing work does not ask for", () => {
  const t = (id: string, fileScope: string[]) => ({ id, title: `Task ${id}`, instructions: `Do ${id}.`, fileScope, dependsOn: [] });
  it("finds tasks on files the missing work never names, but only when another task's files are named", () => {
    const tasks = [t("median", ["src/stats.js"]), t("away", ["src/thermostat.js", "test.js"]), t("read", [])];
    expect(offTargetTasks(tasks, ["Fix the duplicate median function in src/stats.js"]).map((x) => x.id)).toEqual(["away"]);
    expect(offTargetTasks(tasks, ["Remove the second median in stats.js"]).map((x) => x.id)).toEqual(["away"]);
    expect(offTargetTasks(tasks, ["Fix the duplicate median function"])).toEqual([]);
    expect(offTargetTasks([t("a", ["src/**"])], ["fix src/stats.js"])).toEqual([]);
  });
});

describe("dependencies on tasks that do not exist", () => {
  it("are dropped before the plan is checked, so no retry is needed", async () => {
    const { dropUnknownDependencies, planSchema } = await import("../src/coordinator/plan");
    const raw = { tasks: [{ ...t("fix-avg"), dependsOn: ["add-user-model", "fix-avg"] }, { ...t("test"), dependsOn: ["fix-avg", "add-user-api"] }] };
    const fixed = dropUnknownDependencies(raw) as { tasks: { dependsOn: string[] }[] };
    expect(fixed.tasks.map((x) => x.dependsOn)).toEqual([[], ["fix-avg"]]);
    expect(planSchema.safeParse(fixed).success).toBe(true);
    expect(dropUnknownDependencies("not a plan")).toBe("not a plan");
  });
});

describe("garbled file scopes", () => {
  it("are put right to the one project file a slip away, and new or named files are left alone", async () => {
    const { snapScopes } = await import("../src/coordinator/plan");
    const { pathsOfTree, fileTree } = await import("../src/context/budget");
    const files = pathsOfTree(fileTree(["src/thermostat.js", "src/stats.js", "src/convert.js", "test.js"]));
    expect(files.sort()).toEqual(["src/convert.js", "src/stats.js", "src/thermostat.js", "test.js"]);
    const plan = { tasks: [{ ...t("away"), fileScope: ["src/ther,mostat.js"] }, { ...t("cfg"), fileScope: ["src/config.js"] }, { ...t("all"), fileScope: ["src/**"] }] };
    const r = snapScopes(plan, files, "Create src/config.js and use it from src/thermostat.js");
    expect(r.plan.tasks.map((x) => x.fileScope)).toEqual([["src/thermostat.js"], ["src/config.js"], ["src/**"]]);
    expect(r.snapped).toEqual([{ taskId: "away", from: "src/ther,mostat.js", to: "src/thermostat.js" }]);
    // Only when the user's own words name the file: a request rewritten by a model is not enough (audit of PR #54).
    const unanchored = snapScopes(plan, files, "Create src/config.js and use it from src/thermostat.js", "Add a config file");
    expect(unanchored.snapped).toEqual([]);
    expect(unanchored.plan.tasks[0]!.fileScope).toEqual(["src/ther,mostat.js"]);
    expect(snapScopes(plan, files, "x", "change thermostat.js please").snapped).toHaveLength(1);
  });
});
