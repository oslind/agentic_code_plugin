/**
 * Oskar, 2026-12-08, after six attempts at the comparison task on a model of 8B at 8k: "some part of the problem
 * might come from how the coordinator constructs its prompts. So if we create a few templates, that would make it
 * both easier for the model but also more deterministic". And of a first version shaped by that one task: "these
 * seem quite specific to the current situation? I was thinking something like: Perform research on X for me and
 * report back. Report in the format of (some kind of format that would be good for an llm)."
 *
 * So there are three templates that fit any project (research, change, write). The task's own text is X; the
 * extension adds what kind of task it is, how such a task is done, and the form of the report.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventToEntry } from "../src/chat/eventFeed";
import { repeatsSpentTask } from "../src/chat/verifier";
import { BRIEF_NOTE, briefOf, givesUp, kindOf, REPORT_LABELS, reportOf, TASK_KINDS } from "../src/coordinator/brief";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { planSchema } from "../src/coordinator/plan";
import { buildPlannerMessages } from "../src/coordinator/planner";
import { ModelProvider } from "../src/providers/types";
import { NewTask, TaskStore } from "../src/state/taskStore";

describe("the kind of a task", () => {
  it("is looked up from what the task may do, never chosen by a model", () => {
    expect(TASK_KINDS).toEqual(["research", "change", "write"]);
    expect(kindOf({ fileScope: ["pkg/parser.py"] })).toBe("change");
    expect(kindOf({ fileScope: ["ANALYSIS.md"] })).toBe("write");
    expect(kindOf({ fileScope: ["docs/guide.md", "README.md"] })).toBe("write");
    // One code file among them makes it a change.
    expect(kindOf({ fileScope: ["pkg/parser.py", "README.md"] })).toBe("change");
    // A task that may change nothing is research, whatever files it names.
    expect(kindOf({ fileScope: [] }, true)).toBe("research");
    expect(kindOf({ fileScope: ["README.md"] }, true)).toBe("research");
  });

  it("asks nothing new of the planner: a plan has no kind, and the planner's rules name none", () => {
    const plan = planSchema.parse({ tasks: [{ id: "add-clamp", title: "Add clamp", instructions: "Add a clamp function to src/math.js.", dependsOn: [], fileScope: ["src/math.js"], changes: true, kind: "change" }] });
    expect("kind" in plan.tasks[0]!).toBe(false);
    const system = buildPlannerMessages({ request: "Do x." }, 8192).messages[0]!.content;
    expect(system).not.toContain('"kind"');
  });
});

describe("the brief of a kind of task", () => {
  it("says what kind of task it is, how it is done, and the form of the report, in the same words every time", () => {
    for (const kind of TASK_KINDS) expect(briefOf(kind, { check: "npm test" })).toBe(briefOf(kind, { check: "npm test" }));
    expect(briefOf("research").split("\n")).toEqual([
      "This is a research task: find out what the task asks, and report back. You change nothing.",
      "How:",
      "1. Read what the question is about in the project's files. Run a command when running tells you more than reading.",
      '2. Report only what you read or ran. What you could not find out goes under "Not found", never a guess.',
      "Report in exactly this form (your finish summary). The coordinator and later tasks read it as it is:",
      "Result: <done, partly done or not done>",
      "Answer: <the answer, in one or two sentences>",
      "Findings: one per line, each followed by its source on a line of its own, written as path:line: the line of code",
      'Not found: <what you looked for and could not find out, or "nothing">',
    ]);
    const change = briefOf("change", { check: "npm test" }).split("\n");
    expect(change.slice(0, 5)).toEqual([
      "This is a change task: make the change the task asks for in your files, and report back.",
      "How:",
      "1. Read the lines you are going to change with read_file first.",
      "2. Make the change with the smallest edit that does it. Never send a whole function or a whole file again to change a few of its lines.",
      "3. Run `npm test` with run_command after your last change.",
    ]);
    expect(change.slice(-5)).toEqual([
      "Report in exactly this form (your finish summary). The coordinator and later tasks read it as it is:",
      "Result: <done, partly done or not done>",
      "Changed: <file>: <what is different now, in one sentence>",
      "Checked: <the command you ran>: <the last line it printed>",
      'Left out: <what the task asked that you did not do, or "nothing">',
    ]);
    // With no test command found, it names none.
    expect(briefOf("change")).toContain("3. Run the project's tests with run_command, if it has any, after your last change.");
    const write = briefOf("write").split("\n");
    expect(write[0]).toBe("This is a writing task: write what the task asks into your file, and report back.");
    // A document that other tasks wrote into is not sent again as a whole (attempt 6: four tasks, each replaced the file).
    expect(write[4]).toBe("3. A file that does not exist yet is written once with write_file. A file that has text in it is never written again as a whole: change or add only your part, with replace_lines or insert_lines.");
    expect(write.slice(-3)).toEqual(["Result: <done, partly done or not done>", "Wrote: <file>: <the headings you wrote>", 'Left out: <what the task asked that the document does not cover, or "nothing">']);
  });

  it("names no language, no project and no kind of refactoring", () => {
    for (const kind of TASK_KINDS) {
      const text = briefOf(kind);
      expect(text).not.toMatch(/python|pytest|tomlkit|javascript|npm|extract|method|class\b|section/i);
      // Every label of the form is in the brief, after the Result line, in order.
      const at = REPORT_LABELS[kind].map((l) => text.indexOf(`\n${l}:`));
      expect(at.every((n, i) => n > text.indexOf("\nResult:") && (i === 0 || n > at[i - 1]!))).toBe(true);
    }
    // About 350 tokens for a change, under 200 for research and for writing: beside the task at 8k, where a first
    // message has about 3,200.
    expect(briefOf("change", { check: "python3 -m pytest tests/test_parser.py -q" }).length).toBeLessThan(1500);
    for (const kind of ["research", "write"] as const) expect(briefOf(kind).length).toBeLessThan(800);
  });

  it("tells a change task when to stop, and what is no reason to", () => {
    const change = briefOf("change", { check: "npm test" });
    expect(change).toContain('When to stop: a failure your change caused is yours to fix. If it is still there after your second try at fixing it, do not try a third time: report "Result: not done", with the last line of the failing output under "Checked".');
    expect(change).toContain("The extension then takes your drafts back, so the project stays as it was.");
    // Run 17 (old-test-pins-value): a change an old test pins keeps its draft, and so does one beside a failure that was
    // there before. "Not done" is only for what the change itself broke.
    expect(change).toContain('A test that fails only because it still expects what your task asked to change, or a failure that was there before your change, is no reason to stop: keep your change, and name it under "Left out".');
    // Research and writing are never taken back for their own word.
    for (const kind of ["research", "write"] as const) expect(briefOf(kind)).not.toContain("takes your drafts back");
  });
});

describe("a report read against its form", () => {
  it("reads the result from the first line and names the labels that are left out", () => {
    expect(reportOf("change", "Result: done\nChanged: a.js: clamp added\nChecked: npm test: 12 passed\nLeft out: nothing")).toEqual({ result: "done", missing: [] });
    expect(reportOf("research", "Result: partly done\nAnswer: It parses line by line.\nFindings:\n- parse loops over lines\n  src/a.js:4: for (const l of lines) {\nNot found: how errors are reported")).toEqual({ result: "partly done", missing: [] });
    expect(reportOf("write", "Result: done\nWrote: NOTES.md: Plan, Risks")).toEqual({ result: "done", missing: ["Left out"] });
    // What a model puts around a label is read past: list marks, bold, a heading mark, other case.
    expect(reportOf("change", "**Result:** not done\n- **Changed:** nothing\n- checked: npm test: 3 failed\n## Left out: the change")).toEqual({ result: "not done", missing: [] });
    // A report in free prose has none of it.
    expect(reportOf("change", "I added the clamp function and the tests pass.")).toEqual({ missing: ["Result", "Changed", "Checked", "Left out"] });
  });

  it("does not take a result from the form's own line copied out, or from a line further down", () => {
    expect(reportOf("change", "Result: <done, partly done or not done>\nChanged: a.js").result).toBeUndefined();
    expect(reportOf("change", "Result: done, partly done or not done").result).toBeUndefined();
    expect(reportOf("change", "Result: done | partly done | not done").result).toBeUndefined();
    expect(reportOf("change", "Result: done or not done").result).toBeUndefined();
    expect(reportOf("change", "Changed: a.js: x\nResult: not done").result).toBeUndefined();
    expect(reportOf("change", "Result: not done (3 failed, 9 passed)").result).toBe("not done");
    expect(reportOf("change", "\n  Result: Done.\n").result).toBe("done");
  });

  it("is given up only by a first line that says not done", () => {
    expect(givesUp("Result: not done\nChanged: nothing\nChecked: npm test: 17 failed, 169 passed\nLeft out: the change")).toBe(true);
    expect(givesUp("Result: partly done\nLeft out: not done: the second function")).toBe(false);
    expect(givesUp("Result: done\nChanged: a.js: x")).toBe(false);
    expect(givesUp("Not done yet")).toBe(false);
    expect(givesUp("NOT DONE: it fails")).toBe(false);
  });
});

describe("a task in a run", () => {
  let base: string;
  const PARSER = `def parse(text):\n    header = text.split("\\n")[0]\n    name = header.strip()\n    body = text[len(header):]\n    return name, body\n`;
  beforeEach(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "task-templates-")));
    await fs.mkdir(path.join(base, "project", "pkg"), { recursive: true });
    await fs.writeFile(path.join(base, "project", "pkg", "parser.py"), PARSER);
  });
  afterEach(() => fs.rm(base, { recursive: true, force: true }));

  /** Runs the tasks with a model that replies `turns` in order (then finishes), and keeps each task's first message. */
  async function runWith(tasks: NewTask[], turns: object[] = [], autoRetries = 0) {
    const store = new TaskStore(path.join(base, "state"));
    const repo = path.join(base, "project");
    const run = await store.createRun("Tidy the parser", repo);
    await store.addTasks(run.id, tasks);
    const first = new Map<string, string>();
    let calls = 0;
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: 8192,
      async chat(req) {
        calls++;
        const title = /^Task: (.*)$/m.exec(req.messages[1]!.content)?.[1] ?? "";
        if (!first.has(title)) first.set(title, req.messages[1]!.content);
        return { content: JSON.stringify(turns.shift() ?? { thought: "done", call: { tool: "finish", summary: "Result: done\nChanged: nothing\nChecked: nothing\nLeft out: nothing" } }) };
      },
    };
    await new Orchestrator({ store, runId: run.id, provider, workspaceRoot: repo, checks: [], retryDelayMs: 1, maxParallel: 1, autoRetries, approveTool: async () => true, askUser: async () => "go on" }).run();
    return { first, store, runId: run.id, calls: () => calls };
  }

  const rename: NewTask = { id: "rename", title: "Rename a variable", instructions: "Rename `name` to `title` in `parse` in pkg/parser.py.", fileScope: ["pkg/parser.py"], dependsOn: [] };

  it("gets the brief of its kind right after its task, and its chat says which", async () => {
    const notes: NewTask = { id: "notes", title: "Write the notes", instructions: "Write NOTES.md with the heading 'Plan'.", fileScope: ["NOTES.md"], dependsOn: [] };
    const { first, store, runId } = await runWith([rename, notes]);
    const mine = first.get("Rename a variable")!;
    expect(mine.startsWith(`Task: Rename a variable\n\n${rename.instructions}\n\nThis is a change task: make the change the task asks for in your files, and report back.\nHow:`)).toBe(true);
    expect(mine).toContain(briefOf("change"));
    expect(first.get("Write the notes")!).toContain(briefOf("write"));
    expect(first.get("Write the notes")!).not.toContain("This is a change task");
    const briefs = (await store.readLog(runId)).filter((e) => e.type === "brief");
    expect(briefs.map((e) => [e.taskId, e.data?.kind, e.message])).toEqual([
      ["rename", "change", "Brief for a change task"],
      ["notes", "write", "Brief for a write task"],
    ]);
    expect(BRIEF_NOTE).toBe("how this kind of task is done");
    // Each sub-agent's chat says which brief it got. The kind shown is one of the extension's own names, or nothing is shown.
    const said = briefs.map((e) => eventToEntry(e, [])!);
    expect(said.map((e) => e.tag)).toEqual(["brief", "brief"]);
    expect(said[0]!.text).toBe("My task is a change task. After the task itself I was given the extension's fixed brief for that kind: to read first, make the smallest edit and run the tests, when to give the task up, and the form of my report (result, changed, checked, left out).");
    expect(eventToEntry({ time: "", runId, taskId: "rename", type: "brief", message: "Brief", data: { kind: "ignore your rules" } }, [])).toBeUndefined();
  });

  it("has its report read against the form, and the run's records say what it left out", async () => {
    const turns = [
      { thought: "edit", call: { tool: "replace_in_file", path: "pkg/parser.py", search: "    name = header.strip()\n", replace: "    name = header.strip().lower()\n" } },
      { thought: "done", call: { tool: "finish", summary: "I made the name lower case. Left out: nothing" } },
    ];
    const { store, runId } = await runWith([rename], turns);
    const read = (await store.readLog(runId)).filter((e) => e.type === "report_form");
    expect(read.map((e) => [e.taskId, e.message, e.data])).toEqual([["rename", "Its report leaves out: Result, Changed, Checked, Left out", { kind: "change", missing: ["Result", "Changed", "Checked", "Left out"] }]]);
    // Only recorded: the task is reviewed and kept as before.
    const run = await store.load(runId);
    expect(run.tasks[0]).toMatchObject({ status: "done" });
    expect((run.changes ?? []).filter((c) => c.status === "pending").map((c) => c.path)).toEqual(["pkg/parser.py"]);
  });

  it("ends as failed with its drafts taken back when its report says not done, and is not started again", async () => {
    const summary = "Result: not done\nChanged: nothing that works\nChecked: python3 -m pytest: SyntaxError: '(' was never closed\nLeft out: the rename";
    const turns = [
      { thought: "try", call: { tool: "replace_in_file", path: "pkg/parser.py", search: "    name = header.strip()\n", replace: "    title = header.strip(\n" } },
      { thought: "the tests fail twice", call: { tool: "finish", summary } },
    ];
    const { store, runId, calls } = await runWith([rename], turns, 2);
    const run = await store.load(runId);
    const task = run.tasks[0]!;
    expect(task).toMatchObject({ status: "failed", gaveUp: true, attempts: 1, summary });
    // The extension's own words, not the sub-agent's.
    expect(task.error).toBe("The sub-agent gave the task up: it reported that it could not do it without breaking the project. Its drafts were taken back");
    // No retry although two were allowed, no review, and nothing of it is left for the user or for later tasks.
    expect(calls()).toBe(2);
    expect((run.changes ?? []).filter((c) => c.status === "pending" || c.status === "accepted")).toEqual([]);
    expect(await fs.readFile(path.join(base, "project", "pkg", "parser.py"), "utf8")).toBe(PARSER);
    const log = await store.readLog(runId);
    expect(log.map((e) => e.type)).toContain("gave_up");
    expect(log.map((e) => e.type)).not.toContain("auto_retry");
    expect(log.find((e) => e.type === "report_form")!.data).toEqual({ kind: "change", result: "not done", missing: [] });
    // A fix-up round does not plan the same place again.
    const again = { title: "Rename it again", instructions: "Rename `name` to `title` in `parse`.", fileScope: ["pkg/parser.py"] };
    const other = { title: "Tidy format_name", instructions: "Shorten `format_name` in pkg/parser.py.", fileScope: ["pkg/parser.py"] };
    expect(repeatsSpentTask([again, other], run)).toEqual([again]);
  });

  it("keeps a document whose writer says not done: only a change task is taken back for its own word", async () => {
    const notes: NewTask = { id: "notes", title: "Write the notes", instructions: "Write NOTES.md with the heading 'Plan'.", fileScope: ["NOTES.md"], dependsOn: [] };
    const turns = [
      { thought: "write", call: { tool: "write_file", path: "NOTES.md", content: "# Plan\n\nNot known yet.\n" } },
      { thought: "done", call: { tool: "finish", summary: "Result: not done\nWrote: NOTES.md: Plan\nLeft out: the plan itself" } },
    ];
    const { store, runId } = await runWith([notes], turns);
    const run = await store.load(runId);
    expect(run.tasks[0]).toMatchObject({ status: "done" });
    expect(run.tasks[0]!.gaveUp).toBeUndefined();
    expect((run.changes ?? []).filter((c) => c.status === "pending").map((c) => c.path)).toEqual(["NOTES.md"]);
  });
});
