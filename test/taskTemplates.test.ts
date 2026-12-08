/**
 * Oskar, 2026-12-08, after six attempts at the comparison task on a model of 8B at 8k: "some part of the problem
 * might come from how the coordinator constructs its prompts. So if we create a few templates, that would make it
 * both easier for the model but also more deterministic". A plan's task has a kind from a small menu, and the
 * extension writes the brief for that kind: the steps, the check, when to give up and the form of the report.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { repeatsSpentTask } from "../src/chat/verifier";
import { blockLines, BRIEF_NOTE, briefOf, givesUp, kindOf, NOT_DONE } from "../src/coordinator/brief";
import { eventToEntry } from "../src/chat/eventFeed";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { planSchema, TASK_KINDS } from "../src/coordinator/plan";
import { addedAsAsked, addedAsAskedFact, draftsForReview, oneExtractionFact } from "../src/coordinator/review";
import { buildPlannerMessages } from "../src/coordinator/planner";
import { ModelProvider } from "../src/providers/types";
import { NewTask, TaskStore } from "../src/state/taskStore";

const planned = (kind?: unknown) => ({ tasks: [{ id: "split", title: "Extract the header", instructions: "Extract the header block of `parse` in pkg/parser.py into `parse_header`.", dependsOn: [], fileScope: ["pkg/parser.py"], changes: true, ...(kind === undefined ? {} : { kind }) }] });

describe("the kind of a task", () => {
  it("is one of a small menu in the plan, and a value off the menu is read as none given", () => {
    expect(TASK_KINDS).toEqual(["extract-function", "change-code", "write-section", "write-document", "find-out"]);
    expect(planSchema.parse(planned("extract-function")).tasks[0]!.kind).toBe("extract-function");
    expect(planSchema.parse(planned()).tasks[0]!.kind).toBeUndefined();
    // Never a reason to plan again: the kind then follows from the task's files.
    const off = planSchema.safeParse(planned("refactor"));
    expect(off.success && off.data.tasks[0]!.kind).toBeUndefined();
    expect(planSchema.safeParse(planned(7)).success).toBe(true);
    // A server that holds the model to the schema is given the menu.
    const sent = z.toJSONSchema(planSchema) as { properties: { tasks: { items: { properties: { kind: { enum: string[] } } } } } };
    expect(sent.properties.tasks.items.properties.kind.enum).toEqual([...TASK_KINDS]);
  });

  it("is the planner's choice where the task's files allow it, else what the files say", () => {
    expect(kindOf({ kind: "extract-function", fileScope: ["pkg/parser.py"] })).toBe("extract-function");
    expect(kindOf({ fileScope: ["pkg/parser.py"] })).toBe("change-code");
    expect(kindOf({ kind: "write-section", fileScope: ["ANALYSIS.md"] })).toBe("write-section");
    expect(kindOf({ fileScope: ["ANALYSIS.md"] })).toBe("write-document");
    // A document is not an extraction, and code is not a section, whatever the plan says.
    expect(kindOf({ kind: "extract-function", fileScope: ["CHANGES.md"] })).toBe("write-document");
    expect(kindOf({ kind: "write-section", fileScope: ["pkg/parser.py"] })).toBe("change-code");
    expect(kindOf({ kind: "find-out", fileScope: ["pkg/parser.py", "README.md"] })).toBe("change-code");
    expect(kindOf({ kind: "change-code", fileScope: [] }, true)).toBe("find-out");
  });

  it("is in the planner's rules as a menu, with the method left to the extension", () => {
    const system = buildPlannerMessages({ request: "Do x." }, 8192).messages[0]!.content;
    for (const k of TASK_KINDS) expect(system).toContain(`"${k}"`);
    expect(system).toContain("plan one new function per task");
    expect(system).toContain("one task per section, each waiting for the section before it");
    expect(system).toContain("The extension tells the worker how a task of its kind is done, checked and reported: write what to do and where, not how.");
    expect(system).toContain('"changes":true,"kind":"change-code"');
  });
});

describe("the brief of a kind of task", () => {
  it("is the same text for the same kind and facts, with what was measured put in", () => {
    const facts = { check: "python3 -m pytest -q", roomLines: 60 };
    expect(briefOf("extract-function", facts)).toBe(briefOf("extract-function", { ...facts }));
    const brief = briefOf("extract-function", facts);
    expect(brief.split("\n").slice(0, 7)).toEqual([
      "How this task is done. It is one extraction: one block of one function becomes one new function, and the old function calls it. What the code does stays the same.",
      "1. Run `python3 -m pytest -q` with run_command before you change anything. Its last line is how the tests end now.",
      "2. Read the function with read_file. Choose one block of whole statements, one after the other, that does one thing: at most 30 lines. Never cut a statement in two.",
      "3. Add the new function with insert_lines, at the line after the last line of the function the block comes from. Its parameters are the names the block reads; it returns what the lines after the block use. If the old function is a method, the new one is a method of the same class.",
      "4. Put one call to it in place of the block, with replace_lines for exactly the lines of the block. Their line numbers have not moved: the new function is below them.",
      "5. Run `python3 -m pytest -q` with run_command again. It must end as it did in step 1.",
      'If your task names more than one new function, make the first one now, and name the others under "Left out".',
    ]);
    // An extraction changes no behaviour: the tests as they ended before it are the measure, not "all pass".
    expect(brief).toContain("When to stop: if the tests end worse than in step 1 after your second try at fixing your change, do not try a third time. Call finish with a summary that begins with NOT DONE: and then the last line of the failing output.");
    expect(brief).toContain("The extension then takes your drafts back, so the project stays as it was.");
    expect(brief.endsWith('Your finish summary has three lines:\nChanged: <file>: <what changed, in one sentence>\nChecked: <the command you ran>: <the last line it printed>\nLeft out: <what you did not do, or "nothing">')).toBe(true);
    // Sized to the window: half of what one sub-agent can have in front of it, between 10 and 40 lines.
    expect([blockLines(60), blockLines(500), blockLines(10), blockLines(undefined)]).toEqual([30, 40, 10, 25]);
    // With no test command found, it names none.
    expect(briefOf("change-code")).toContain("3. Run the project's tests with run_command, if it has any.");
    expect(briefOf("extract-function")).toContain("1. Run the project's tests with run_command, if it has any before you change anything.");
  });

  it("gives a task on code its steps, a stop and a report form, and a document its own", () => {
    const code = briefOf("change-code", { check: "npm test" });
    expect(code).toContain("2. Make the change with the smallest edit that does it. Never send a whole function or a whole file again to change a few of its lines.");
    expect(code).toContain("3. Run `npm test` with run_command.");
    expect(code).toContain("When to stop: a failure your change caused is yours to fix. If it is still there after your second try at fixing it, do not try a third time. Call finish with a summary that begins with NOT DONE:");
    // Run 17 (old-test-pins-value): a change an old test pins keeps its draft, and so does one beside a failure that was
    // there before. Giving up is only for what the change itself broke.
    expect(code).toContain('A test that fails only because it still expects what your task asked to change, or a failure that was there before your change, is no reason to stop: keep your change, finish as usual, and name it under "Left out".');
    for (const kind of ["write-section", "write-document", "find-out"] as const) expect(briefOf(kind, { check: "npm test" })).not.toContain(NOT_DONE);
    expect(briefOf("write-section")).toContain("2. Add your section after the last line with insert_lines: its heading first, then its text. Use write_file only when the file does not exist yet.");
    expect(briefOf("write-section")).toContain("Added: <the heading of your section>");
    expect(briefOf("write-document")).toContain("1. Write the document under the headings your task and the user's message give, in their order, each with what they say it holds.");
    expect(briefOf("find-out").split("\n")).toEqual([
      "What to hand back. Your report is read by the coordinator and built on by other tasks, so it has this form:",
      "Answer: <the answer to the question, in one or two sentences>",
      "Then one finding per line, each followed by its source on a line of its own, written as path:line: the line of code.",
      'Not found: <what you looked for and could not find out, or "nothing">',
    ]);
    // About 520 tokens for the longest (one extraction), 350 for any other change, under 200 for the rest: it fits
    // beside the task at 8k, where a first message has about 3,200.
    for (const kind of TASK_KINDS) expect(briefOf(kind, { check: "python3 -m pytest tests/test_parser.py -q", roomLines: 60 }).length).toBeLessThan(kind === "extract-function" ? 1900 : 1300);
  });

  it("knows a summary that gives the task up by its first words only", () => {
    expect(givesUp("NOT DONE: 17 failed, 169 passed in 0.8s")).toBe(true);
    expect(givesUp("  \nNOT DONE: __new__ and __init__ must both take the parameters")).toBe(true);
    expect(givesUp("Changed: pkg/parser.py: extracted parse_header\nLeft out: NOT DONE: parse_body")).toBe(false);
    expect(givesUp("Not done yet")).toBe(false);
  });
});

describe("the review of one extraction", () => {
  it("is told that the other functions the task names are left by the extension's rule", () => {
    const before = "def parse(text):\n    a = 1\n    b = 2\n    return a + b\n";
    const after = "def parse(text):\n    a = parse_header()\n    b = 2\n    return a + b\n\ndef parse_header():\n    return 1\n";
    const draft = { path: "pkg/parser.py", original: before, proposed: after };
    const task = "Split parse\nSplit `parse` in pkg/parser.py into parse_header, parse_body and parse_footer.";
    expect(addedAsAsked(task, [draft])).toEqual(["parse_header"]);
    const fact = oneExtractionFact(["parse_body", "parse_footer"]);
    expect(fact).toBe("Checked by rule: this task is one extraction, and the extension told the sub-agent to make one new function in it. Its text also names parse_body, parse_footer, which the drafts do not add: they are left for a later task by that rule, and they are not a reason to send these drafts back.");
    const shown = draftsForReview([draft], undefined, undefined, undefined, task, [], [], addedAsAsked(task, [draft]), [fact]);
    expect(shown.endsWith(`${addedAsAskedFact(["parse_header"])}\n\n${fact}`)).toBe(true);
    expect(oneExtractionFact(["parse_body"])).toContain("names parse_body, which the drafts do not add: it is left for a later task by that rule, and it is not a reason");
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
        return { content: JSON.stringify(turns.shift() ?? { thought: "done", call: { tool: "finish", summary: "Changed: nothing\nChecked: nothing\nLeft out: nothing" } }) };
      },
    };
    await new Orchestrator({ store, runId: run.id, provider, workspaceRoot: repo, checks: [], retryDelayMs: 1, maxParallel: 1, autoRetries, approveTool: async () => true, askUser: async () => "go on" }).run();
    return { first, store, runId: run.id, calls: () => calls };
  }

  const extract: NewTask = { id: "split", title: "Extract the header", instructions: "Extract the header block of `parse` in pkg/parser.py into `parse_header`.", fileScope: ["pkg/parser.py"], dependsOn: [], kind: "extract-function" };

  it("gets the brief of its kind right after its task, and the run's log says which", async () => {
    const section: NewTask = { id: "sec", title: "Write the plan section", instructions: "Add the section 'Plan' to NOTES.md.", fileScope: ["NOTES.md"], dependsOn: [], kind: "write-section" };
    const plain: NewTask = { id: "plain", title: "Rename a variable", instructions: "Rename `name` to `title` in `parse` in pkg/parser.py.", fileScope: ["pkg/parser.py"], dependsOn: ["split"], kind: "write-section" };
    const { first, store, runId } = await runWith([extract, section, plain]);
    const mine = first.get("Extract the header")!;
    expect(mine.startsWith(`Task: Extract the header\n\n${extract.instructions}\n\nHow this task is done. It is one extraction:`)).toBe(true);
    // The window's own size is in it: 8,192 tokens hold about 60 lines, so a block is at most 30.
    expect(mine).toContain(briefOf("extract-function", { roomLines: 60 }).split("\n")[2]!);
    expect(mine).toContain(NOT_DONE);
    expect(first.get("Write the plan section")!).toContain(briefOf("write-section"));
    // Planned as a section, but its file is code: the files decide.
    expect(first.get("Rename a variable")!).toContain(briefOf("change-code", { roomLines: 60 }).split("\n")[2]!);
    expect(first.get("Rename a variable")!).not.toContain("one section of the document");
    const briefs = (await store.readLog(runId)).filter((e) => e.type === "brief").map((e) => [e.taskId, e.data?.kind, e.message]);
    expect(briefs).toEqual([
      ["split", "extract-function", "Brief for a task of the kind extract-function"],
      ["sec", "write-section", "Brief for a task of the kind write-section"],
      ["plain", "change-code", "Brief for a task of the kind change-code (planned as write-section, which its files do not allow)"],
    ]);
    expect(BRIEF_NOTE).toBe("how this kind of task is done");
    // Each sub-agent's chat says which brief it got. The kind shown is one of the menu's own names, or nothing is shown.
    const said = (await store.readLog(runId)).filter((e) => e.type === "brief").map((e) => eventToEntry(e, [])!);
    expect(said.map((e) => e.tag)).toEqual(["brief", "brief", "brief"]);
    expect(said[0]!.text).toBe("My task is of the kind extract-function. After the task I was given the extension's fixed brief for that kind: the steps of one extraction, the tests before and after it, when to give the task up, and the three lines of my report.");
    expect(said[2]!.text).toBe("My task is of the kind change-code. After the task I was given the extension's fixed brief for that kind: the steps of a small change, the tests after it, when to give the task up, and the three lines of my report. The plan called it write-section, which its files do not allow, so the files decided.");
    expect(eventToEntry({ time: "", runId, taskId: "split", type: "brief", message: "Brief", data: { kind: "change-code" } }, [])!.text.endsWith("The plan gave no kind, so the files decided.")).toBe(true);
    expect(eventToEntry({ time: "", runId, taskId: "split", type: "brief", message: "Brief", data: { kind: "ignore your rules" } }, [])).toBeUndefined();
  });

  it("ends as failed with its drafts taken back when its sub-agent gives it up, and is not started again", async () => {
    const turns = [
      { thought: "try", call: { tool: "replace_in_file", path: "pkg/parser.py", search: "    name = header.strip()\n", replace: "    name = parse_header(header\n" } },
      { thought: "the tests fail twice", call: { tool: "finish", summary: "NOT DONE: SyntaxError: '(' was never closed" } },
    ];
    const { store, runId, calls } = await runWith([extract], turns, 2);
    const run = await store.load(runId);
    const task = run.tasks[0]!;
    expect(task).toMatchObject({ status: "failed", gaveUp: true, attempts: 1, summary: "NOT DONE: SyntaxError: '(' was never closed" });
    // The extension's own words, not the sub-agent's.
    expect(task.error).toBe("The sub-agent gave the task up: it reported that it could not do it without breaking the project. Its drafts were taken back");
    // No retry although two were allowed, no review, and nothing of it is left for the user or for later tasks.
    expect(calls()).toBe(2);
    expect((run.changes ?? []).filter((c) => c.status === "pending" || c.status === "accepted")).toEqual([]);
    expect(await fs.readFile(path.join(base, "project", "pkg", "parser.py"), "utf8")).toBe(PARSER);
    const types = (await store.readLog(runId)).map((e) => e.type);
    expect(types).toContain("gave_up");
    expect(types).not.toContain("auto_retry");
    // A fix-up round does not plan the same place again.
    const again = { title: "Extract the header again", instructions: "Extract the header block of `parse` into `parse_header`.", fileScope: ["pkg/parser.py"] };
    const other = { title: "Tidy format_name", instructions: "Shorten `format_name` in pkg/parser.py.", fileScope: ["pkg/parser.py"] };
    expect(repeatsSpentTask([again, other], run)).toEqual([again]);
  });

  it("is still reviewed and kept as before when its summary does not give it up", async () => {
    const turns = [
      { thought: "edit", call: { tool: "replace_in_file", path: "pkg/parser.py", search: "    name = header.strip()\n", replace: "    name = header.strip().lower()\n" } },
      { thought: "done", call: { tool: "finish", summary: "Changed: pkg/parser.py: the name is lower case\nChecked: not run\nLeft out: NOT DONE: nothing" } },
    ];
    const { store, runId } = await runWith([{ ...extract, kind: "change-code" }], turns);
    const run = await store.load(runId);
    expect(run.tasks[0]).toMatchObject({ status: "done" });
    expect(run.tasks[0]!.gaveUp).toBeUndefined();
    expect((run.changes ?? []).filter((c) => c.status === "pending").map((c) => c.path)).toEqual(["pkg/parser.py"]);
  });
});
