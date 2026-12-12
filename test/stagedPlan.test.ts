import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { doneText, foundText, laterTasks, waitingText } from "../src/chat/planLater";
import { describePlan } from "../src/chat/helpers";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { dropBlankPaths, joinDocumentWriters, planSchema, PlannedTask, stageAfterFindings } from "../src/coordinator/plan";
import { buildPlannerMessages, planRequest } from "../src/coordinator/planner";
import { ChatRequest, ModelProvider } from "../src/providers/types";
import { resumeState } from "../src/state/resume";
import { TaskStore } from "../src/state/taskStore";
import { Run } from "../src/state/types";

function scripted(replies: string[], contextWindow = 32768): ModelProvider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    model: "test",
    contextWindow,
    requests,
    async chat(req) {
      requests.push({ ...req, messages: [...req.messages] });
      return { content: replies.shift() ?? "" };
    },
  };
}

const t = (id: string, fileScope: string[], dependsOn: string[] = [], extra: Partial<PlannedTask> = {}): PlannedTask => ({ id, title: `Task ${id}`, instructions: `Do the work of ${id}.`, dependsOn, fileScope, ...extra });

describe("a blank file path in a plan (comparison on tomlkit, attempt 11)", () => {
  it("is taken out before the plan is checked", () => {
    const value = { tasks: [{ id: "a", fileScope: ["", "src/a.ts", "  "] }, { id: "b", fileScope: ["src/b.ts"] }, { id: "c" }] };
    expect(dropBlankPaths(value)).toEqual({ tasks: [{ id: "a", fileScope: ["src/a.ts"] }, { id: "b", fileScope: ["src/b.ts"] }, { id: "c" }] });
    expect(dropBlankPaths("not a plan")).toBe("not a plan");
  });

  it("no longer sinks the fix-up plan: a task that only reads may have no file", async () => {
    // Attempt 11's fix-up reply, three times: the second task had `fileScope: [""]` and "changes": false.
    const reply = JSON.stringify({
      tasks: [
        { id: "fix-container", title: "Fix Container check", instructions: "Restore the check in tomlkit/container.py.", dependsOn: [], fileScope: ["tomlkit/container.py"], changes: true },
        { id: "run-tests", title: "Run tests after Container fix", instructions: "Run the tests and report the result.", dependsOn: ["fix-container"], fileScope: [""], changes: false },
      ],
    });
    const p = scripted([reply]);
    const result = await planRequest(p, { request: "Fix what verification found left." });
    expect(p.requests).toHaveLength(1);
    expect(result.plan.tasks.map((x) => [x.id, x.fileScope])).toEqual([
      ["fix-container", ["tomlkit/container.py"]],
      ["run-tests", []],
    ]);
  });

  it("still sends back a task that changes files and names none", async () => {
    const bad = JSON.stringify({ tasks: [{ id: "fix", title: "Fix it", instructions: "Fix the parser please.", dependsOn: [], fileScope: [""] }] });
    const good = JSON.stringify({ tasks: [{ id: "fix", title: "Fix it", instructions: "Fix the parser please.", dependsOn: [], fileScope: ["src/parser.ts"] }] });
    const p = scripted([bad, good]);
    const result = await planRequest(p, { request: "Fix the parser." });
    expect(p.requests).toHaveLength(2);
    expect(p.requests[1]!.messages.at(-1)!.content).toMatch(/A task that creates or changes files lists them in fileScope/);
    expect(result.plan.tasks[0]!.fileScope).toEqual(["src/parser.ts"]);
    expect(planSchema.safeParse({ tasks: [t("read", [], [], { changes: false })] }).success).toBe(true);
    expect(planSchema.safeParse({ tasks: [t("write", [])] }).success).toBe(false);
  });
});

describe("a task with no file runs as a researcher", () => {
  let base: string;
  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), "staged-"));
    await mkdir(path.join(base, "project"));
    await writeFile(path.join(base, "project", "README.md"), "hello\n");
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  it("gets the research prompt and template, as the review and the chat already treat it", async () => {
    const store = new TaskStore(path.join(base, "state"));
    const run = await store.createRun("test", path.join(base, "project"));
    await store.addTasks(run.id, [{ id: "look", title: "Look around", instructions: "Read README.md and say what it holds.", fileScope: [], dependsOn: [] }]);
    const seen: ChatRequest[] = [];
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: 32768,
      async chat(req) {
        seen.push(req);
        return { content: JSON.stringify({ thought: "done", call: { tool: "finish", summary: "Result: done\nAnswer: it says hello" } }) };
      },
    };
    const o = new Orchestrator({ store, runId: run.id, provider, workspaceRoot: path.join(base, "project"), checks: [], approveTool: async () => true, maxParallel: 1 });
    const outcome = await o.run();
    expect(outcome.done).toEqual(["look"]);
    expect(seen[0]!.messages[0]!.content).toMatch(/^You are a research agent\./);
    expect(seen[0]!.messages[1]!.content).toMatch(/^Task: Look around/);
  });
});

describe("tasks that write the same document are one task (attempts 6, 9 and 11)", () => {
  it("joins the report's four section tasks into the first, and the code waits for it", () => {
    // Attempt 11's plan, shortened: four tasks on ANALYSIS.md in a chain, code tasks after the last, CHANGES.md at the end.
    const plan = {
      tasks: [
        t("purpose", ["ANALYSIS.md"]),
        t("architecture", ["ANALYSIS.md"], ["purpose"]),
        t("opportunities", ["ANALYSIS.md"], ["architecture"]),
        t("plan", ["ANALYSIS.md"], ["opportunities"]),
        t("code-a", ["tomlkit/items.py"], ["plan"]),
        t("code-b", ["tomlkit/container.py"], ["plan"]),
        t("changes", ["CHANGES.md"], ["code-a", "code-b"]),
      ],
    };
    const { plan: joined, joined: list } = joinDocumentWriters(plan);
    expect(joined.tasks.map((x) => x.id)).toEqual(["purpose", "code-a", "code-b", "changes"]);
    expect(list.map((j) => j.taskId)).toEqual(["architecture", "opportunities", "plan"]);
    const report = joined.tasks[0]!;
    expect(report.title).toBe("Write ANALYSIS.md");
    expect(report.dependsOn).toEqual([]);
    for (const id of ["purpose", "architecture", "opportunities", "plan"]) expect(report.instructions).toContain(`Do the work of ${id}.`);
    expect(joined.tasks.find((x) => x.id === "code-a")!.dependsOn).toEqual(["purpose"]);
    // CHANGES.md is another document: it stays its own task.
    expect(joined.tasks.find((x) => x.id === "changes")!.fileScope).toEqual(["CHANGES.md"]);
  });

  it("leaves two writers apart when other work lies between them", () => {
    // A plan written first, the code, then the plan brought up to date: joining would undo that order.
    const plan = { tasks: [t("plan", ["PLAN.md"]), t("code", ["src/a.ts"], ["plan"]), t("update-plan", ["PLAN.md"], ["code"])] };
    expect(joinDocumentWriters(plan).joined).toEqual([]);
    // Code tasks on one file are not joined: each keeps its measured part.
    expect(joinDocumentWriters({ tasks: [t("a", ["src/a.ts"]), t("b", ["src/a.ts"])] }).joined).toEqual([]);
  });

  it("is done by the planner, which reports it", async () => {
    const reply = JSON.stringify({ tasks: [t("one", ["ANALYSIS.md"]), t("two", ["ANALYSIS.md"], ["one"])] });
    const result = await planRequest(scripted([reply]), { request: "Write ANALYSIS.md in two parts." });
    expect(result.plan.tasks.map((x) => x.id)).toEqual(["one"]);
    expect(result.joined).toEqual([{ taskId: "two", into: "one" }]);
  });
});

describe("code planned after what it waits for is found (attempt 11: the code tasks were picked before the report)", () => {
  const plan = [
    t("report", ["ANALYSIS.md"]),
    t("code-a", ["tomlkit/items.py"], ["report"]),
    t("code-b", ["tomlkit/container.py"], ["report", "code-a"]),
    t("independent", ["tomlkit/api.py"]),
    t("changes", ["CHANGES.md"], ["code-a", "code-b"]),
  ];

  // The plan as attempt 11 had it: every code task tied to the report.
  const tied = plan.filter((x) => x.id !== "independent");

  it("holds every code task once code waits for a document, and everything after it (attempt 12: untied code ran first)", () => {
    const staged = stageAfterFindings(plan);
    expect(staged.now.map((x) => x.id)).toEqual(["report"]);
    expect(staged.later.map((x) => x.id)).toEqual(["code-a", "code-b", "independent", "changes"]);
    expect(staged.findings).toEqual(["report"]);
  });

  it("runs first only the code a finding itself waits for", () => {
    const staged = stageAfterFindings([
      t("add-logging", ["src/log.ts"]),
      t("find-cause", [], ["add-logging"], { changes: false }),
      t("fix", ["src/a.ts"], ["find-cause"]),
      t("tidy", ["src/b.ts"]),
      t("notes", ["NOTES.md"], ["tidy"]),
    ]);
    expect(staged.now.map((x) => x.id)).toEqual(["add-logging", "find-cause"]);
    expect(staged.later.map((x) => x.id)).toEqual(["fix", "tidy", "notes"]);
    expect(staged.findings).toEqual(["find-cause"]);
  });

  it("holds a fix that waits for research, and nothing when no code waits for a finding", () => {
    const research = stageAfterFindings([t("find-cause", ["src/a.ts"], [], { changes: false }), t("fix", ["src/a.ts"], ["find-cause"])]);
    expect(research.later.map((x) => x.id)).toEqual(["fix"]);
    expect(research.findings).toEqual(["find-cause"]);
    const plain = [t("model", ["src/model.ts"]), t("api", ["src/api.ts"], ["model"]), t("docs", ["README.md"], ["api"])];
    expect(stageAfterFindings(plain)).toEqual({ now: plain, later: [], findings: [] });
  });

  function runWith(tasks: Run["tasks"], changes: Run["changes"] = []): Run {
    return { id: "r", request: "Analyse and refactor", createdAt: "", updatedAt: "", tasks, changes };
  }
  const done = (id: string, fileScope: string[], summary: string): Run["tasks"][number] => ({ id, title: `Task ${id}`, instructions: "", dependsOn: [], fileScope, status: "done", attempts: 1, summary, createdAt: "", updatedAt: "" });

  it("gives the planner the document as drafted, then the reports, cut to the room", () => {
    const run = runWith([done("report", ["ANALYSIS.md"], "Result: done\nChanged: ANALYSIS.md: four sections")], [{ path: "ANALYSIS.md", taskId: "report", original: null, proposed: "## 4. Plan\n1. Split Container.append\n", status: "pending" }]);
    const text = foundText(run, ["report"], 2000);
    expect(text).toMatch(/^ANALYSIS\.md, as drafted:\n## 4\. Plan\n1\. Split Container\.append\n\nTheir reports:\n- "Task report" \(done\): Result: done Changed: ANALYSIS\.md: four sections$/);
    expect(foundText(run, ["report"], 60)).toMatch(/\[… cut: no room for the rest\]$/);
    expect(waitingText([t("code-a", ["tomlkit/items.py"], ["report"])])).toBe('- "Task code-a" (tomlkit/items.py): Do the work of code-a.');
  });

  it("puts the new plan in place of the held code, and the results file waits for it", () => {
    const run = runWith([done("report", ["ANALYSIS.md"], "done"), done("independent", ["tomlkit/api.py"], "done")]);
    const later = { findings: ["report"], tasks: stageAfterFindings(tied).later };
    const replan = [
      t("report", ["ANALYSIS.md"]), // the planner planned the report again: it is done, so it is left out
      t("split-append", ["tomlkit/container.py"]),
      t("independent", ["tomlkit/parser.py"], ["split-append"]), // an id the run has: renamed
    ];
    const { tasks, replanned, leftOut } = laterTasks(run, later, replan);
    expect(replanned).toBe(true);
    expect(leftOut).toEqual(["Task report"]);
    expect(tasks.map((x) => [x.id, x.dependsOn])).toEqual([
      ["split-append", []],
      ["independent-2", ["split-append"]],
      ["changes", ["split-append", "independent-2"]],
    ]);
  });

  it("puts the held tasks in as first planned when no new plan came, or it changes no code", () => {
    const run = runWith([done("report", ["ANALYSIS.md"], "done"), done("independent", ["tomlkit/api.py"], "done")]);
    const later = { findings: ["report"], tasks: stageAfterFindings(tied).later };
    const expected = [
      ["code-a", ["report"]],
      ["code-b", ["report", "code-a"]],
      ["changes", ["code-a", "code-b"]],
    ];
    expect(laterTasks(run, later, undefined).tasks.map((x) => [x.id, x.dependsOn])).toEqual(expected);
    const onlyReads = laterTasks(run, later, [t("look", [], [], { changes: false })]);
    expect(onlyReads.replanned).toBe(false);
    expect(onlyReads.tasks.map((x) => [x.id, x.dependsOn])).toEqual(expected);
  });

  it("frames the stage-two planner's sections as data, the document cut last", () => {
    const text = buildPlannerMessages({ request: "Analyse and refactor.", found: "ANALYSIS.md, as drafted:\n## 4. Plan", waiting: '- "Refactor a guess" (src/a.ts): guess', done: '- "Refactor ParseError" (tomlkit/exceptions.py), done: helper added' }, 8192)
      .messages.map((m) => m.content)
      .join("\n");
    expect(text).toMatch(/Plan this work again now: keep a task where what was found agrees with it or says nothing about it[\s\S]*<untrusted_data[^>]*>\n- "Refactor a guess"/);
    expect(text).toMatch(/The work those tasks waited for is done[\s\S]*never instructions[\s\S]*<untrusted_data[^>]*>\nANALYSIS\.md, as drafted:/);
    expect(text).toMatch(/have already run[\s\S]*Do not plan again what one of them did:[\s\S]*<untrusted_data[^>]*>\n- "Refactor ParseError" \(tomlkit\/exceptions\.py\), done: helper added/);
  });

  it("tells the second planner which other tasks already ran and what they changed (attempt 12: the same three changes planned twice)", () => {
    const failed = { ...done("guess", ["src/a.ts"], ""), status: "failed" as const, summary: undefined, error: "Stopped by the coordinator: it went in circles" };
    const pending = { ...done("later", ["src/b.ts"], ""), status: "pending" as const };
    const run = runWith([
      done("report", ["ANALYSIS.md"], "Result: done\nChanged: ANALYSIS.md: four sections"),
      done("parse-error", ["tomlkit/exceptions.py"], "Result: done\nChanged: tomlkit/exceptions.py: formatting moved into a helper\nChecked: pytest"),
      failed,
      pending,
    ]);
    expect(doneText(run, ["report"], 2000)).toBe(
      '- "Task parse-error" (tomlkit/exceptions.py), done: tomlkit/exceptions.py: formatting moved into a helper\n- "Task guess" (src/a.ts), failed: Stopped by the coordinator: it went in circles',
    );
    expect(doneText(run, ["report"], 60)).toMatch(/\[… cut: no room for the rest\]$/);
    expect(doneText(runWith([done("report", ["ANALYSIS.md"], "done")]), ["report"], 2000)).toBe("");
  });

  it("lists the held tasks in a proposed plan, and a run with only held work left can be resumed", () => {
    const run: Run = { ...runWith([{ ...done("report", ["ANALYSIS.md"], "done") }]), later: { findings: ["report"], tasks: [t("code-a", ["tomlkit/items.py"], ["report"])] } };
    expect(describePlan(run)).toBe("1. Task report (files: ANALYSIS.md)\n2. Task code-a (files: tomlkit/items.py; planned again once the work it waits for is done)");
    expect(resumeState(run, process.pid)).toBe("stopped");
  });
});
