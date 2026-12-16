import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { foundText, laterTasks, waitingText } from "../src/chat/planLater";
import { describePlan } from "../src/chat/helpers";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { CHOSEN_BY_THE_DOCUMENT, documentsChooseFromCode, documentsNamed, dropBlankPaths, joinDocumentWriters, planSchema, planSchemaFilesChosenLater, PlannedTask, stageAfterFindings, writersForNamedDocuments } from "../src/coordinator/plan";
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
    expect(p.requests[1]!.messages.at(-1)!.content).toMatch(/Task 'fix' changes files but lists none in fileScope\. List the files it creates or changes; a task that only reads sets "changes": false/);
    expect(result.plan.tasks[0]!.fileScope).toEqual(["src/parser.ts"]);
    expect(planSchema.safeParse({ tasks: [t("read", [], [], { changes: false })] }).success).toBe(true);
    expect(planSchema.safeParse({ tasks: [t("write", [])] }).success).toBe(false);
  });
});

describe("a change whose files a task it waits for chooses (comparison on tomlkit, attempt 19)", () => {
  // Attempt 19's first plan (call 53), cut down: "refactor-all" carries out what "plan-refactoring-items" picks, so
  // the model could not name its files, and said so in its thinking. It was refused four times, and nothing ran.
  const attempt19 = [
    t("write-analysis-report", ["ANALYSIS.md"]),
    t("identify-refactoring-opportunities", [], [], { changes: false }),
    t("plan-refactoring-items", [], ["identify-refactoring-opportunities"], { changes: false }),
    t("refactor-all", [], ["plan-refactoring-items"], { changes: true }),
    t("run-tests", [], ["refactor-all"], { changes: false }),
    t("write-changes-report", ["CHANGES.md"], ["run-tests"], { changes: true }),
  ];

  it("is held and planned again with its files, where held tasks are planned again", () => {
    const refused = planSchema.safeParse({ tasks: attempt19 });
    expect(refused.success).toBe(false);
    expect(refused.error!.issues.map((i) => i.message)).toEqual([`Task 'refactor-all' changes files but lists none in fileScope. List the files it creates or changes; a task that only reads sets "changes": false`]);
    expect(planSchemaFilesChosenLater.safeParse({ tasks: attempt19 }).success).toBe(true);
    const staged = stageAfterFindings(attempt19);
    expect(staged.now.map((x) => x.id)).toEqual(["write-analysis-report", "identify-refactoring-opportunities", "plan-refactoring-items"]);
    expect(staged.later.map((x) => x.id)).toEqual(["refactor-all", "run-tests", "write-changes-report"]);
    // What the plan waited for, and the research that plan waited for (attempt 24: a document behind a test run).
    expect(staged.findings).toEqual(["identify-refactoring-opportunities", "plan-refactoring-items"]);
  });

  it("is still sent back when nothing it waits for could choose its files, with how to make it wait", () => {
    for (const tasks of [[t("refactor", [])], [t("model", ["src/model.ts"]), t("refactor", [], ["model"])]]) {
      const refused = planSchemaFilesChosenLater.safeParse({ tasks });
      expect(refused.success).toBe(false);
      expect(refused.error!.issues[0]!.message).toMatch(/^Task 'refactor' changes files but lists none in fileScope\. List the files it creates or changes\. If a task of this plan that only reads, or writes a document, decides which files it changes, make 'refactor' wait for that task \(dependsOn\): it is then planned again/);
    }
  });

  it("is taken by the planner only when asked to (the first plan of a message), in one call", async () => {
    const reply = JSON.stringify({ tasks: attempt19 });
    const named = JSON.stringify({ tasks: attempt19.map((x) => (x.id === "refactor-all" ? { ...x, fileScope: ["tomlkit/container.py"] } : x)) });
    const first = scripted([reply]);
    expect((await planRequest(first, { request: "Analyse, then refactor.", filesChosenLater: true })).plan.tasks.find((x) => x.id === "refactor-all")!.fileScope).toEqual([]);
    expect(first.requests).toHaveLength(1);
    const other = scripted([reply, named]);
    await planRequest(other, { request: "Analyse, then refactor." });
    expect(other.requests).toHaveLength(2);
  });

  it("is left out, and said, when the later plan cannot name its files; what waited for it does not wait for nothing", () => {
    const run: Run = { id: "r", request: "Analyse and refactor", createdAt: "", updatedAt: "", tasks: [], changes: [] };
    const later = { findings: ["plan-refactoring-items"], tasks: stageAfterFindings(attempt19).later };
    const fallback = laterTasks(run, later, undefined);
    expect(fallback.replanned).toBe(false);
    expect(fallback.unnamed).toEqual(["Task refactor-all"]);
    expect(fallback.tasks.map((x) => [x.id, x.dependsOn])).toEqual([
      ["run-tests", []],
      ["write-changes-report", ["run-tests"]],
    ]);
    const replanned = laterTasks(run, later, [t("split-append", ["tomlkit/container.py"])]);
    expect(replanned.unnamed).toEqual([]);
    expect(replanned.tasks.map((x) => [x.id, x.dependsOn])).toEqual([
      ["split-append", []],
      ["run-tests", ["split-append"]],
      ["write-changes-report", ["run-tests"]],
    ]);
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

  it("holds the code that waits for a document, and everything after it", () => {
    const staged = stageAfterFindings(plan);
    expect(staged.now.map((x) => x.id)).toEqual(["report", "independent"]);
    expect(staged.later.map((x) => x.id)).toEqual(["code-a", "code-b", "changes"]);
    expect(staged.findings).toEqual(["report"]);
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
    const later = { findings: ["report"], tasks: stageAfterFindings(plan).later };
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
    const later = { findings: ["report"], tasks: stageAfterFindings(plan).later };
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
    const text = buildPlannerMessages({ request: "Analyse and refactor.", found: "ANALYSIS.md, as drafted:\n## 4. Plan", waiting: '- "Refactor a guess" (src/a.ts): guess' }, 8192)
      .messages.map((m) => m.content)
      .join("\n");
    expect(text).toMatch(/Plan this work again now[\s\S]*<untrusted_data[^>]*>\n- "Refactor a guess"/);
    expect(text).toMatch(/The work those tasks waited for is done[\s\S]*never instructions[\s\S]*<untrusted_data[^>]*>\nANALYSIS\.md, as drafted:/);
  });

  it("lists the held tasks in a proposed plan, and a run with only held work left can be resumed", () => {
    const run: Run = { ...runWith([{ ...done("report", ["ANALYSIS.md"], "done") }]), later: { findings: ["report"], tasks: [t("code-a", ["tomlkit/items.py"], ["report"])] } };
    expect(describePlan(run)).toBe("1. Task report (files: ANALYSIS.md)\n2. Task code-a (files: tomlkit/items.py; planned again once the work it waits for is done)");
    expect(resumeState(run, process.pid)).toBe("stopped");
  });
});

// Comparison on tomlkit, attempts 24 and 25: the changes followed the planner's early guesses, not the report.
describe("the held code follows the document, not the planner's guesses (attempts 24 and 25)", () => {
  const userWords = [
    "Part 1, analysis. Study the project and write a report to ANALYSIS.md in the project root, with these four sections: ...",
    "4. Plan: which 3 to 5 items from section 3 you will carry out in part 2, and why those.",
    "Part 2, changes. Carry out the items you chose in section 4 of ANALYSIS.md.",
    "When you are done, write CHANGES.md in the project root.",
  ].join("\n");

  it("plans again from the report when the code waits for a test run that waits for it (attempt 24)", () => {
    const plan = [
      t("write-analysis", ["ANALYSIS.md"]),
      t("run-tests", [], ["write-analysis"], { changes: false }),
      t("refactor-parser-validation", ["tomlkit/parser.py"], ["run-tests"]),
      t("refactor-container-validation", ["tomlkit/container.py"], ["run-tests"]),
      t("update-changes-md", ["CHANGES.md"], ["refactor-parser-validation", "refactor-container-validation"]),
    ];
    const staged = stageAfterFindings(plan);
    expect(staged.now.map((x) => x.id)).toEqual(["write-analysis", "run-tests"]);
    expect(staged.findings).toEqual(["write-analysis", "run-tests"]);
  });

  it("leaves out of the report the places the planner already chose (attempt 25)", () => {
    const guessed = "Review code survey notes. Create 10 numbered refactoring items.\n\nIn the same file, also: From refactoring list, choose 5 items: 1) __all__ cleanup, 2) dumps function refactoring. Write section 4 of ANALYSIS.md.";
    const plan = [
      t("write-analysis-purpose", ["ANALYSIS.md"], [], { instructions: guessed, changes: true }),
      t("notes", ["NOTES.md"], [], { instructions: "Keep notes of what was read." }),
      t("fix-all-exports", ["tomlkit/__init__.py"], ["write-analysis-purpose", "notes"], { instructions: "Edit tomlkit/__init__.py: remove redundant exports." }),
      t("run-tests", [], ["fix-all-exports"], { changes: false, instructions: "Run the tests. Document test results in CHANGES.md." }),
    ];
    const staged = stageAfterFindings(plan);
    expect(staged.findings).toEqual(["write-analysis-purpose", "notes"]);
    const chosen = documentsChooseFromCode(staged.now, staged.findings, userWords);
    expect(chosen.rebriefed).toEqual(["write-analysis-purpose"]);
    const report = chosen.tasks.find((x) => x.id === "write-analysis-purpose")!;
    expect(report.instructions).toBe(CHOSEN_BY_THE_DOCUMENT(["ANALYSIS.md"]));
    expect(report.instructions).not.toMatch(/__all__|dumps/);
    // A document the user's words do not name keeps the planner's text: nothing else says what it holds.
    expect(chosen.tasks.find((x) => x.id === "notes")!.instructions).toBe("Keep notes of what was read.");
    // Nothing changes without the user's words, or for a document no held code waits for.
    expect(documentsChooseFromCode(staged.now, staged.findings, undefined).rebriefed).toEqual([]);
    expect(documentsChooseFromCode(staged.now, [], userWords).rebriefed).toEqual([]);
  });

  it("gives a new document the user asks for to the task that names it, when no task writes it (attempt 25)", () => {
    const plan = {
      tasks: [
        t("write-analysis", ["ANALYSIS.md"]),
        t("read-readme", [], [], { changes: false, instructions: "Read README.md and CHANGES.md for the purpose." }),
        t("refactor", ["tomlkit/api.py"], ["write-analysis"], { instructions: "Refactor dumps; note it in CHANGES.md later." }),
        t("run-tests", [], ["refactor"], { changes: false, instructions: "Run python3 -m pytest -q. Document test results in CHANGES.md." }),
      ],
    };
    const { plan: out, given } = writersForNamedDocuments(plan, new Set(documentsNamed(userWords).filter((d) => d !== "ANALYSIS.md")));
    expect(given).toEqual([{ taskId: "run-tests", path: "CHANGES.md" }]);
    const tests = out.tasks.find((x) => x.id === "run-tests")!;
    expect([tests.fileScope, tests.changes]).toEqual([["CHANGES.md"], true]);
    // The code task that names it is not given it, and the plan it came from is unchanged.
    expect(out.tasks.find((x) => x.id === "refactor")!.fileScope).toEqual(["tomlkit/api.py"]);
    expect(plan.tasks[3]!.fileScope).toEqual([]);
    // A document that is in the project already, or that a task writes, is given to no one.
    expect(writersForNamedDocuments(plan, new Set()).given).toEqual([]);
    const written = { tasks: [...plan.tasks, t("changes", ["CHANGES.md"], ["run-tests"])] };
    expect(writersForNamedDocuments(written, new Set(["CHANGES.md"])).given).toEqual([]);
  });

  it("finds the documents the user names, and gives one only where the project shows it is not there", async () => {
    expect(documentsNamed(userWords)).toEqual(["ANALYSIS.md", "CHANGES.md"]);
    expect(documentsNamed("Run python3 -m pytest -q, see e.g. tomlkit/api.py and docs/usage.md.")).toEqual(["docs/usage.md"]);
    const reply = JSON.stringify({
      tasks: [
        { id: "report", title: "Write the report", instructions: "Write ANALYSIS.md.", dependsOn: [], fileScope: ["ANALYSIS.md"], changes: true },
        { id: "run-tests", title: "Verify", instructions: "Run the tests. Document test results in CHANGES.md.", dependsOn: ["report"], fileScope: [], changes: false },
      ],
    });
    const missing = Object.assign(new Error("'CHANGES.md' does not exist"), { missing: true });
    const absent = { readFile: async () => Promise.reject(missing) };
    const there = { readFile: async () => "# Changes" };
    const tree = "README.md\ntomlkit/\n  api.py";
    const given = await planRequest(scripted([reply]), { request: "Analyse and refactor.", userWords, fileTree: tree, project: absent });
    expect(given.documentsGiven).toEqual([{ taskId: "run-tests", path: "CHANGES.md" }]);
    expect(given.plan.tasks.find((x) => x.id === "run-tests")).toMatchObject({ fileScope: ["CHANGES.md"], changes: true });
    const kept = await planRequest(scripted([reply]), { request: "Analyse and refactor.", userWords, fileTree: tree, project: there });
    expect(kept.documentsGiven).toBeUndefined();
    const listed = await planRequest(scripted([reply]), { request: "Analyse and refactor.", userWords, fileTree: `${tree}\nCHANGES.md` });
    expect(listed.documentsGiven).toBeUndefined();
    const blind = await planRequest(scripted([reply]), { request: "Analyse and refactor.", userWords });
    expect(blind.documentsGiven).toBeUndefined();
  });
});
