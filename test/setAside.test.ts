/**
 * Comparison run of 2026-12-07 (analyse and refactor tomlkit, qwen3-8b at 8k): a sub-agent showed its container.py
 * draft before a question and then ran out of steps, twice. The draft stayed a pending change. Its retry started on
 * top of its own broken file, the tests of every later task failed on it, it waited under Changes beside the drafts
 * the review had accepted, and a fix-up round planned the same task again.
 */
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { combineDrafts } from "../src/changes/combine";
import { acceptChange } from "../src/changes/review";
import { eventToEntry } from "../src/chat/eventFeed";
import { draftState } from "../src/chat/lifecycle";
import { describeOutcome } from "../src/chat/outcome";
import { withNoChangeNotice, withRejectedNotice } from "../src/chat/runLoop";
import { buildRunSummaryMessages } from "../src/chat/synthesis";
import { repeatsSpentTask } from "../src/chat/verifier";
import { Orchestrator, OrchestratorOptions } from "../src/coordinator/orchestrator";
import { ChatRequest, ModelProvider } from "../src/providers/types";
import { NewTask, TaskStore } from "../src/state/taskStore";
import { PendingChange, Run, Task } from "../src/state/types";

let base: string;
let repo: string;
let store: TaskStore;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "aside-"));
  repo = path.join(base, "project");
  await mkdir(repo);
  await writeFile(path.join(repo, "README.md"), "hello\nworld\n");
  store = new TaskStore(path.join(base, "state"));
});
afterEach(() => rm(base, { recursive: true, force: true }));

type Turn = { thought: string; call: Record<string, unknown> };
type Reply = Turn | ((req: ChatRequest) => Turn);

function scripted(scripts: Record<string, Reply[]>): ModelProvider {
  return {
    model: "fake",
    contextWindow: 32768,
    async chat(req) {
      const title = /^Task: (.*)$/m.exec(req.messages[1]?.content ?? "")?.[1] ?? "";
      const next = scripts[title]?.shift();
      if (!next) throw new Error(`No scripted reply left for ${title}`);
      return { content: JSON.stringify(typeof next === "function" ? next(req) : next) };
    },
  };
}

const write = (p: string, content: string): Turn => ({ thought: `write ${p}`, call: { tool: "write_file", path: p, content } });
const read = (p: string): Turn => ({ thought: `read ${p}`, call: { tool: "read_file", path: p } });
const ask: Turn = { thought: "ask", call: { tool: "ask_user", question: "Is this right?" } };
const finish: Turn = { thought: "done", call: { tool: "finish", summary: "did it" } };
const task = (id: string, fileScope: string[], dependsOn: string[] = []): NewTask => ({ id, title: id, instructions: `Do ${id}`, fileScope, dependsOn });
/** What the sub-agent was last shown: the result of its previous tool call. */
const lastResult = (req: ChatRequest) => req.messages.at(-1)!.content;

async function setup(tasks: NewTask[]) {
  const run = await store.createRun("test", repo);
  await store.addTasks(run.id, tasks);
  return run.id;
}

function make(runId: string, provider: ModelProvider, extra: Partial<OrchestratorOptions> = {}) {
  return new Orchestrator({ store, runId, provider, workspaceRoot: repo, checks: [], retryDelayMs: 1, maxParallel: 1, approveTool: async () => false, askUser: async () => "go on", ...extra });
}

const changesOf = async (runId: string) => (await store.load(runId)).changes ?? [];
const eventsOf = async (runId: string, type: string) => (await store.readLog(runId)).filter((e) => e.type === type);

describe("a failed task's drafts are set aside", () => {
  it("takes a draft shown before a question out of the run when the task runs out of steps", async () => {
    const runId = await setup([task("split", ["README.md"]), task("notes", ["NOTES.md"])]);
    let seenByNotes = "";
    const provider = scripted({
      // Four steps: the draft, the question (which puts the draft up for review), and two reads. Never finishes.
      split: [write("README.md", "broken\n"), ask, read("README.md"), read("README.md")],
      notes: [read("README.md"), (req) => ((seenByNotes = lastResult(req)), write("NOTES.md", "notes\n")), finish],
    });
    const outcome = await make(runId, provider, { maxTurns: 4 }).run();
    expect(outcome.failed).toEqual(["split"]);
    expect(outcome.done).toEqual(["notes"]);

    // The later task read the file as it is in the project, not the failed task's draft.
    expect(seenByNotes).toContain("world");
    expect(seenByNotes).not.toContain("broken");

    const changes = await changesOf(runId);
    expect(changes.map((c) => [c.path, c.taskId, c.status, c.setAside])).toEqual([
      ["README.md", "split", "rejected", "task_failed"],
      ["NOTES.md", "notes", "pending", undefined],
    ]);
    // Its text is still in the run's record.
    expect(changes[0]!.proposed).toBe("broken\n");
    expect((await eventsOf(runId, "drafts_set_aside")).map((e) => e.message)).toEqual(["README.md"]);
    // Accepting what waits cannot write it.
    expect((await acceptChange(store, runId, "README.md", repo)).ok).toBe(false);
    // And the task is marked, so a fix-up round does not plan it again.
    expect((await store.load(runId)).tasks.find((t) => t.id === "split")).toMatchObject({ status: "failed", outOfSteps: true });
  });

  it("starts the automatic retry from the project's file, not from the failed attempt's draft", async () => {
    const runId = await setup([task("split", ["README.md"])]);
    let seenByRetry = "";
    const provider = scripted({
      split: [
        write("README.md", "broken\n"), ask, read("README.md"), read("README.md"),
        read("README.md"), (req) => ((seenByRetry = lastResult(req)), write("README.md", "hello\nthere\n")), finish,
      ],
    });
    const outcome = await make(runId, provider, { maxTurns: 4, autoRetries: 1 }).run();
    expect(outcome.done).toEqual(["split"]);
    expect(seenByRetry).toContain("world");
    expect(seenByRetry).not.toContain("broken");
    expect((await changesOf(runId)).map((c) => [c.status, c.setAside, c.original, c.proposed])).toEqual([
      ["rejected", "task_failed", "hello\nworld\n", "broken\n"],
      ["pending", undefined, "hello\nworld\n", "hello\nthere\n"],
    ]);
    expect((await store.load(runId)).tasks[0]!.outOfSteps).toBeUndefined();
  });

  it("puts back the other sub-agent's draft that the failed one was built on", async () => {
    const runId = await setup([task("first", ["README.md"]), task("second", ["README.md"], ["first"])]);
    const provider = scripted({
      first: [write("README.md", "hello\nfirst\n"), finish],
      second: [read("README.md"), write("README.md", "hello\nfirst\nsecond, broken\n"), ask, read("README.md")],
    });
    const outcome = await make(runId, provider, { maxTurns: 4 }).run();
    expect(outcome.done).toEqual(["first"]);
    expect(outcome.failed).toEqual(["second"]);
    const changes = await changesOf(runId);
    expect(changes.map((c) => [c.taskId, c.status, c.setAside, c.proposed])).toEqual([
      ["second", "rejected", "task_failed", "hello\nfirst\nsecond, broken\n"],
      ["first", "pending", undefined, "hello\nfirst\n"],
    ]);
    // What was under it is kept only while a draft waits.
    expect(changes.every((c) => c.under === undefined)).toBe(true);
    expect((await acceptChange(store, runId, "README.md", repo)).ok).toBe(true);
  });

  it("keeps the drafts of a sub-agent the user stopped", async () => {
    const runId = await setup([task("split", ["README.md"])]);
    const controller = new AbortController();
    const provider = scripted({ split: [write("README.md", "half\n"), ask, read("README.md")] });
    await make(runId, provider, {
      signal: controller.signal,
      askUser: async () => {
        controller.abort();
        return "stop";
      },
    }).run();
    expect((await store.load(runId)).tasks[0]!.status).toBe("cancelled");
    expect((await changesOf(runId)).map((c) => [c.status, c.setAside])).toEqual([["pending", undefined]]);
    expect(await eventsOf(runId, "drafts_set_aside")).toEqual([]);
  });
});

describe("what was under a draft", () => {
  const change = (taskId: string, proposed: string, extra: Partial<PendingChange> = {}): PendingChange => ({ path: "a.txt", taskId, original: "base\n", proposed, status: "pending", ...extra });
  const title = (id: string) => id;

  it("keeps another sub-agent's draft under the one that replaces it, and under that sub-agent's later versions", () => {
    const first = change("a", "base\nA\n");
    const second = combineDrafts(first, change("b", "base\nA\nB\n", { basis: "base\nA\n" }), title).change;
    expect(second).toMatchObject({ taskId: "b", combinedWith: ["a"] });
    expect(second.under).toBe(first);
    const again = combineDrafts(second, change("b", "base\nA\nB2\n", { basis: "base\nA\nB\n" }), title).change;
    expect(again.under).toBe(first);
  });

  it("keeps nothing under a sub-agent's newer version of its own draft", () => {
    const next = combineDrafts(change("a", "one\n"), change("a", "two\n", { basis: "one\n" }), title).change;
    expect(next.under).toBeUndefined();
  });

  it("keeps the other draft when two drafts are combined line by line", () => {
    const first = change("a", "A\nbase\n", { original: "base\n" });
    const { change: merged, outcome } = combineDrafts(first, change("b", "base\nB\n", { basis: "base\n" }), title);
    expect(outcome).toBe("combined");
    expect(merged.proposed).toBe("A\nbase\nB\n");
    expect(merged.under).toBe(first);
  });

  it("drops it once the draft is accepted or rejected", async () => {
    const run = await store.createRun("test", repo);
    await store.addChanges(run.id, [change("a", "base\nA\n", { path: "README.md", original: "hello\nworld\n" })]);
    await store.addChanges(run.id, [change("b", "base\nA\nB\n", { path: "README.md", original: "hello\nworld\n", basis: "base\nA\n" })]);
    expect((await store.load(run.id)).changes![0]!.under).toMatchObject({ taskId: "a" });
    await store.setChangeStatus(run.id, "README.md", "rejected");
    expect((await store.load(run.id)).changes![0]!.under).toBeUndefined();
    // A draft the user rejected is not one the run set aside.
    expect((await store.load(run.id)).changes![0]!.setAside).toBeUndefined();
    expect(await store.setAsideDrafts(run.id, "b")).toEqual([]);
  });
});

describe("a fix-up plan does not start an out-of-steps task again", () => {
  const t = (id: string, fileScope: string[], extra: Partial<Task> = {}) => ({ id, title: id, instructions: "", dependsOn: [], fileScope, status: "done", attempts: 1, createdAt: "", updatedAt: "", ...extra }) as Task;
  const spent = t("split", ["tomlkit/container.py"], { status: "failed", outOfSteps: true });
  const run = (changes: Partial<PendingChange>[] = [], tasks: Task[] = [spent]): Pick<Run, "tasks" | "changes"> => ({ tasks, changes: changes as PendingChange[] });

  it("leaves out a task for exactly the files of a task that ran out of steps", () => {
    const again = { id: "split-again", fileScope: ["tomlkit/container.py"] };
    const other = { id: "changes", fileScope: ["CHANGES.md"] };
    expect(repeatsSpentTask([again, other], run())).toEqual([again]);
    // The set-aside draft of the failed task is not a draft to fix up.
    expect(repeatsSpentTask([again], run([{ path: "tomlkit/container.py", status: "rejected", setAside: "task_failed" }]))).toEqual([again]);
  });

  it("keeps a fix-up task on another place of the same file (tomlkit comparison, attempt 4)", () => {
    // That run: "Split Container.append" ran out of steps, and the fix-up plans' tasks on four other functions of
    // container.py were all left out as the same task again.
    const append = t("split", ["tomlkit/container.py"], { title: "Split Container.append", instructions: "Refactor tomlkit/container.py Container.append (lines 299-492) into smaller functions.", status: "failed", outOfSteps: true });
    const r = run([], [append]);
    const candidate = { id: "validate", title: "Simplify _validate_table_candidate", instructions: "Convert tomlkit/container.py line 494-517 to a single loop with a helper for the four repeated checks.", fileScope: ["tomlkit/container.py"] };
    const render = { id: "render", title: "Extract line-break checks", instructions: "Move the repeated check in `Container._render_table` of tomlkit/container.py into a helper method.", fileScope: ["tomlkit/container.py"] };
    expect(repeatsSpentTask([candidate, render], r)).toEqual([]);
    // The same function again, by its name or by lines inside the same range, is the same task.
    const sameName = { id: "again", title: "Finish the split", instructions: "Finish splitting `Container.append` in tomlkit/container.py.", fileScope: ["tomlkit/container.py"] };
    const sameLines = { id: "part", title: "Split the first part", instructions: "Extract lines 303-316 of tomlkit/container.py into a helper.", fileScope: ["tomlkit/container.py"] };
    const noPlace = { id: "file", title: "Tidy the container", instructions: "Clean up tomlkit/container.py.", fileScope: ["tomlkit/container.py"] };
    expect(repeatsSpentTask([sameName, sameLines, noPlace, candidate], r)).toEqual([sameName, sameLines, noPlace]);
  });

  it("keeps a fix-up for a file that has a draft, for other files too, and for a task that failed another way", () => {
    const again = { id: "split-again", fileScope: ["tomlkit/container.py"] };
    expect(repeatsSpentTask([again], run([{ path: "tomlkit/container.py", status: "pending" }]))).toEqual([]);
    expect(repeatsSpentTask([{ id: "wider", fileScope: ["tomlkit/container.py", "tomlkit/parser.py"] }], run())).toEqual([]);
    expect(repeatsSpentTask([{ id: "glob", fileScope: ["tomlkit/*.py"] }], run())).toEqual([]);
    // Run 65, fix-and-add-test: a task that failed on its checks was planned again and then wrote the right test.
    expect(repeatsSpentTask([again], run([], [t("split", ["tomlkit/container.py"], { status: "failed" })]))).toEqual([]);
    expect(repeatsSpentTask([{ id: "none", fileScope: [] }], run())).toEqual([]);
  });

  it("clears the mark when the user retries the task by hand", async () => {
    const runId = await setup([task("split", ["README.md"])]);
    await make(runId, scripted({ split: [read("README.md"), read("README.md")] }), { maxTurns: 2 }).run();
    expect((await store.load(runId)).tasks[0]!.outOfSteps).toBe(true);
    expect((await store.retryTask(runId, "split")).outOfSteps).toBeUndefined();
  });
});

describe("what the user is told about a draft that was set aside", () => {
  const aside = { path: "tomlkit/container.py", status: "rejected", setAside: "task_failed" } as const;

  it("is shown as set aside, not as rejected", () => {
    expect(draftState("rejected", "task_failed")).toBe("set_aside");
    expect(draftState("rejected")).toBe("discarded");
    expect(draftState("pending")).toBe("draft");
  });

  it("says so in the chat when it happens", () => {
    const entry = eventToEntry({ time: "", runId: "r", taskId: "split", type: "drafts_set_aside", message: "tomlkit/container.py", data: { files: ["tomlkit/container.py"] } }, []);
    expect(entry).toMatchObject({ tag: "set aside", tone: "warning" });
    expect(entry!.text).toMatch(/^My draft of tomlkit\/container\.py was set aside, because my task failed/);
    expect(entry!.text).toMatch(/Nothing was written/);
  });

  it("never says the user rejected it", () => {
    const reply = "- tomlkit/container.py: split into Parser and Serializer";
    const out = withRejectedNotice(reply, [aside]);
    expect(out).toMatch(/^The draft of `tomlkit\/container\.py` was set aside because its task failed, so it is not in your project/);
    expect(out).not.toMatch(/You rejected/);
    // A newer draft of the file that is kept means the reply may describe it.
    expect(withRejectedNotice(reply, [aside, { path: "tomlkit/container.py", status: "pending" }])).toBe(reply);
    // The user's own rejection of a later draft is still theirs.
    expect(withRejectedNotice(reply, [aside, { path: "tomlkit/container.py", status: "rejected" }])).toMatch(/^You rejected the draft of `tomlkit\/container\.py`/);
    expect(withRejectedNotice("container.py was set aside when its task failed.", [aside])).toBe("container.py was set aside when its task failed.");
  });

  it("says nothing was changed when the only drafts were set aside", () => {
    const out = withNoChangeNotice("I updated container.py.", [aside]);
    expect(out).toMatch(/^Nothing in your project was changed in this run: no sub-agent left a draft \(what was drafted was set aside when its task failed\)/);
    expect(out).not.toMatch(/you kept/);
  });

  it("counts it apart from rejected drafts in the run summary and the dashboard", () => {
    const run = {
      tasks: [],
      changes: [
        { path: "ANALYSIS.md", taskId: "a", status: "pending" },
        { path: "tomlkit/container.py", taskId: "split", status: "rejected", setAside: "task_failed" },
      ],
    } as unknown as Run;
    const text = describeOutcome(run, { done: [], failed: [], blocked: [] });
    expect(text).toMatch(/1 draft\(s\) wait for your review/);
    expect(text).toMatch(/1 draft\(s\) of a task that failed were set aside/);
    expect(text).not.toMatch(/rejected/);
  });

  it("tells the final reply that the work of a set-aside draft was not done", () => {
    const input = { question: "q", request: "r", tasks: [], drafts: { pending: ["ANALYSIS.md"], accepted: [], rejected: [], setAside: ["tomlkit/container.py"] } };
    expect(buildRunSummaryMessages(input, 8192)[1]!.content).toMatch(/Drafts set aside because their task failed \(not in the project, and not waiting for review; that work was not done\): tomlkit\/container\.py/);
    expect(buildRunSummaryMessages({ ...input, drafts: { ...input.drafts, setAside: [] } }, 8192)[1]!.content).not.toMatch(/set aside/);
  });
});

