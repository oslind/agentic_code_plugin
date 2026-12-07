/**
 * Comparison run of 2026-12-07 (analyse and refactor tomlkit, qwen3-8b at 8k): one task was to split a class of
 * 1,357 lines. Its sub-agent used every step it had, and 206 of the run's 454 model calls went into it. What a
 * task is to change is now measured from the files: the planner is shown the size of what it planned and plans
 * again, and the sub-agent is shown the lines of its target before its first step.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventToEntry } from "../src/chat/eventFeed";
import { estimateTokens, resetTokenCounts } from "../src/context/budget";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { planRequest, planSizedMessage } from "../src/coordinator/planner";
import { oversizedTasks, roomLines, sizeFeedback, sizeNote, targetLine, targetRoom, targetsOf, tooLarge } from "../src/coordinator/targets";
import { callStructured } from "../src/llm/structured";
import { ChatRequest, ModelProvider } from "../src/providers/types";
import { TaskStore } from "../src/state/taskStore";
import { WorkspaceSandbox } from "../src/tools/sandbox";
import { prepareContext } from "../src/worker/prepare";
import { z } from "zod";

/** A Python method of `n` body lines. */
const method = (name: string, n: number, indent = "    ") => [`${indent}def ${name}(self, value):`, ...Array.from({ length: n }, (_, i) => `${indent}    step_${i} = self.check(value, ${i})`), `${indent}    return value`].join("\n");

/** A file with one class of three methods: a short one, a long one, and one with a decorator. 1-based lines in the comments. */
const CONTAINER = [
  "import os", // 1
  "", // 2
  "", // 3
  "class Container:", // 4
  '    """Holds things."""', // 5
  "", // 6
  method("add", 8), // 7-16
  "", // 17
  method("append", 300), // 18-319
  "", // 320
  "    @property", // 321
  "    def size(self):", // 322
  "        return len(self.items)", // 323
  "", // 324
  "", // 325
  "class Table:", // 326
  method("append", 4), // 327-332
  "", // 333
  "", // 334
  "def helper(x):", // 335
  "    return x", // 336
  "",
].join("\n");

const files = (entries: Record<string, string>) => new Map(Object.entries(entries));
const project = (entries: Record<string, string>) => ({
  readFile: async (p: string) => {
    if (!(p in entries)) throw new Error("ENOENT");
    return entries[p]!;
  },
});

beforeEach(() => resetTokenCounts());

describe("what one sub-agent can have in front of it", () => {
  it("follows the window: a fifth of it, and at most half of what the rules, the task and the reply leave free", () => {
    expect(targetRoom(8192)).toBe(1284);
    expect(targetRoom(16384)).toBe(2717);
    expect(targetRoom(32768)).toBe(6403);
    // A window the server did not report counts as the default one.
    expect(targetRoom(0)).toBe(targetRoom(32768));
    expect(roomLines(targetRoom(8192))).toBe(100);
    expect(roomLines(targetRoom(32768))).toBe(500);
  });
});

describe("the place a task is about, measured from its files", () => {
  const ROOM = targetRoom(32768);

  it("is the method the task names with its class, not the class around it", () => {
    const t = targetsOf("Shorten `Container.add` in pkg/container.py.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ path: "pkg/container.py", name: "Container.add", kind: "function", from: 7, to: 16, sized: true });
    expect(targetLine(t[0]!)).toBe("`Container.add` in pkg/container.py is lines 7-16 (10 lines)");
  });

  it("takes a name two classes have from the class the task names too, and the decorator with its function", () => {
    const one = targetsOf("In the Table class, make append() return self.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(one.map((t) => t.name)).toEqual(["Table.append"]);
    // No class named: both are where the task may be.
    const both = targetsOf("Make append() return self.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(both.map((t) => t.name)).toEqual(["Container.append", "Table.append"]);
    const size = targetsOf("Rename the `size` property.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(size[0]).toMatchObject({ name: "Container.size", from: 321, to: 323 });
  });

  it("is the whole class when the task names only the class", () => {
    const t = targetsOf("Split the Container class into smaller classes.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(t.map((x) => [x.name, x.kind, x.from, x.to])).toEqual([["Container", "class", 4, 323]]);
  });

  it("is the whole file when the task names nothing the file has, and that size is not held against a task that adds something", () => {
    const whole = targetsOf("Reduce the duplication in pkg/container.py.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(whole).toHaveLength(1);
    expect(whole[0]).toMatchObject({ whole: true, sized: true, from: 1, to: CONTAINER.split("\n").length });
    expect(targetLine(whole[0]!)).toBe("pkg/container.py is 337 lines, and the task names no function or class that the file has");
    // A new name: the task adds it, and no plan can name a smaller place for that.
    expect(targetsOf("Add a function `merge_tables` to pkg/container.py.", files({ "pkg/container.py": CONTAINER }), ROOM)[0]).toMatchObject({ whole: true, sized: false });
    // A test file the task names nothing in is added to as well.
    expect(targetsOf("Add a test for the empty case.", files({ "tests/test_container.py": CONTAINER }), ROOM)[0]).toMatchObject({ whole: true, sized: false });
    // Only code is measured.
    expect(targetsOf("Update the docs.", files({ "README.md": "x\n".repeat(5000) }), ROOM)).toEqual([]);
  });

  it("narrows a function that is too large to the lines the task gives inside it, and only then", () => {
    const small = targetRoom(8192);
    const part = targetsOf("Move the validation at lines 40-90 of `Container.append` into a helper.", files({ "pkg/container.py": CONTAINER }), small);
    expect(part).toHaveLength(1);
    expect(part[0]).toMatchObject({ name: "Container.append", from: 40, to: 90, within: { from: 18, to: 319 } });
    expect(targetLine(part[0]!)).toBe("lines 40-90 of `Container.append` in pkg/container.py are 51 lines");
    // With room for the whole function, the whole function is the place: a model's line numbers can be wrong, its lines cannot.
    expect(targetsOf("Move the validation at lines 40-90 of `Container.append` into a helper.", files({ "pkg/container.py": CONTAINER }), 1_000_000)[0]).toMatchObject({ from: 18, to: 319 });
    // Lines outside the function it names are not its lines.
    expect(targetsOf("Change lines 2-9 of `Container.append`.", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ from: 18, to: 319 });
    // No name, one code file, lines given: those lines.
    expect(targetsOf("Tidy lines 100 to 140 of pkg/container.py.", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ from: 100, to: 140, sized: true });
  });
});

describe("a task that is too large", () => {
  it("is measured place by place: several small places are not one large one", () => {
    const room = targetRoom(8192);
    const three = files({ "a.py": method("one", 40, ""), "b.py": method("two", 40, ""), "c.py": method("three", 40, "") });
    expect(tooLarge({ id: "t", title: "Rename", instructions: "Rename check to verify in a.py, b.py and c.py." }, three, room)).toBeUndefined();
    const big = tooLarge({ id: "t", title: "Split the class", instructions: "Split the Container class in pkg/container.py." }, files({ "pkg/container.py": CONTAINER }), room)!;
    expect(big.fact).toBe("`Container` in pkg/container.py is lines 4-323 (320 lines)");
    expect(big.inside).toBe(" Its functions: `Container.append` lines 18-319 (302 lines, too large as a whole); `Container.add` lines 7-16 (10 lines); `Container.size` lines 322-323 (2 lines).");
    // A function with nothing smaller inside it: the way out is a part of it.
    expect(tooLarge({ id: "t", title: "Shorten", instructions: "Shorten `Container.append`." }, files({ "pkg/container.py": CONTAINER }), room)!.inside).toBe(" It has no smaller function inside it: a task on it names the lines of one part.");
  });

  it("does not go back to the planner for a file the task only adds to, but the sub-agent is still told its size", () => {
    const room = targetRoom(8192);
    const adds = { id: "t", title: "Add merge", instructions: "Add a function `merge_tables` to pkg/container.py." };
    expect(tooLarge(adds, files({ "pkg/container.py": CONTAINER }), room, true)).toBeUndefined();
    expect(tooLarge(adds, files({ "pkg/container.py": CONTAINER }), room)!.fact).toBe("pkg/container.py is 337 lines, and the task names no function or class that the file has");
  });

  it("reads only the task's own files, never a secret file or a glob, and leaves out tasks that only read", async () => {
    const asked: string[] = [];
    const p = {
      readFile: async (file: string) => {
        asked.push(file);
        if (file === "pkg/container.py") return CONTAINER;
        throw new Error("ENOENT");
      },
    };
    const tasks = [
      { id: "split", title: "Split the class", instructions: "Split the Container class.", fileScope: ["./pkg/container.py", ".env", "src/**", "pkg/new.py"] },
      { id: "read", title: "Read the class", instructions: "Explain the Container class.", fileScope: ["pkg/container.py"], changes: false },
      { id: "small", title: "Fix add", instructions: "Fix `Container.add`.", fileScope: ["pkg/container.py"], changes: true },
    ];
    const found = await oversizedTasks(tasks, p, 8192);
    expect(found.map((f) => f.taskId)).toEqual(["split"]);
    // The file is read once for all three tasks; the secret file and the glob are never asked for.
    expect(asked).toEqual(["pkg/container.py", "pkg/new.py"]);
    // The same class fits a large window.
    expect(await oversizedTasks(tasks, p, 131072)).toEqual([]);
  });

  it("tells the planner what was measured and one way out, and the sub-agent how to work on it", () => {
    const found = tooLarge({ id: "split", title: "Split the class", instructions: "Split the Container class." }, files({ "pkg/container.py": CONTAINER }), targetRoom(8192))!;
    const text = sizeFeedback([found], 8192);
    expect(text).toMatch(/^Checked by rule against the project's files: a sub-agent works in a context window of 8,192 tokens and can have about 100 lines of code in front of it while it changes them\. This task gives it more:\n- split: `Container` in pkg\/container\.py is lines 4-323 \(320 lines\)\. Its functions: /);
    expect(text).toMatch(/\nPlan again\. Give each of these tasks one place that fits: one function or method, written as above/);
    expect(estimateTokens(text)).toBeLessThan(400);
    expect(sizeNote(found, 8192, true)).toBe(
      "Checked by rule: `Container` in pkg/container.py is lines 4-323 (320 lines). That is more than you can have in front of you at once in this context window (about 100 lines). Do not try to rewrite all of it. Its first lines are shown below your task. Read the part you need with read_file (startLine, endLine), make one small and complete change that the task asks for, and check it. Then finish, and say in your summary which lines you changed and what of the task is still to do.",
    );
  });
});

describe("the planner and the size of its tasks", () => {
  const scripted = (replies: string[], contextWindow = 8192): ModelProvider & { requests: ChatRequest[] } => {
    const requests: ChatRequest[] = [];
    return {
      model: "fake",
      contextWindow,
      requests,
      async chat(req) {
        requests.push({ ...req, messages: [...req.messages] });
        return { content: replies.shift() ?? "" };
      },
    };
  };
  const plan = (instructions: string, id = "split-container") => JSON.stringify({ tasks: [{ id, title: "Work on the container", instructions, dependsOn: [], fileScope: ["pkg/container.py"], changes: true }] });
  const TOO_LARGE = plan("Split the Container class in pkg/container.py into smaller classes.");
  const FITS = plan("Shorten `Container.add` in pkg/container.py, lines 7-16.", "shorten-add");

  it("sends a plan with a task that is too large back once with the measured sizes, in the same retries", async () => {
    const provider = scripted([TOO_LARGE, FITS]);
    const result = await planRequest(provider, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(provider.requests).toHaveLength(2);
    const again = provider.requests[1]!.messages;
    expect(again[again.length - 2]).toMatchObject({ role: "assistant", content: TOO_LARGE });
    expect(again[again.length - 1]!.content).toMatch(/^Checked by rule against the project's files: [\s\S]*- split-container: `Container` in pkg\/container\.py is lines 4-323 \(320 lines\)\.[\s\S]*Reply again with only the corrected JSON object\./);
    expect(again[again.length - 1]!.content).not.toMatch(/Your reply was not valid/);
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["shorten-add"]);
    expect(result.sizes!.sentBack.map((s) => s.taskId)).toEqual(["split-container"]);
    expect(result.sizes!.left).toEqual([]);
    expect(planSizedMessage(result.sizes)).toBe(
      "the first plan gave 1 task(s) more code than one sub-agent can have in front of it at once (`Container` in pkg/container.py is lines 4-323 (320 lines)). The planner was shown the measured sizes and planned again. Every task now fits.",
    );
  });

  it("asks only once: a plan that stays too large is used, and says so", async () => {
    const provider = scripted([TOO_LARGE, TOO_LARGE, FITS]);
    const result = await planRequest(provider, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(provider.requests).toHaveLength(2);
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["split-container"]);
    expect(result.sizes!.left.map((s) => s.taskId)).toEqual(["split-container"]);
    expect(planSizedMessage(result.sizes)).toMatch(/planned again\. Still too large in 1 task\(s\) \(`Container` in pkg\/container\.py is lines 4-323 \(320 lines\)\): each of those sub-agents is told the measured size and to make one small, complete change\.$/);
  });

  it("keeps the first plan when nothing valid follows it", async () => {
    const provider = scripted([TOO_LARGE, "not json", "still not json", "{}"]);
    const result = await planRequest(provider, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(provider.requests).toHaveLength(4);
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["split-container"]);
    expect(result.sizes!.left).toHaveLength(1);
  });

  it("asks nothing more when every task fits, when the window is large, or when no files were given", async () => {
    const fits = scripted([FITS]);
    const a = await planRequest(fits, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(fits.requests).toHaveLength(1);
    expect(a.sizes).toEqual({ sentBack: [], left: [] });
    expect(planSizedMessage(a.sizes)).toBeUndefined();
    const large = scripted([TOO_LARGE], 131072);
    await planRequest(large, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(large.requests).toHaveLength(1);
    const none = scripted([TOO_LARGE]);
    const c = await planRequest(none, { request: "Refactor the container." });
    expect(none.requests).toHaveLength(1);
    expect(c.sizes).toBeUndefined();
  });

  it("checks a valid reply once, never on the last attempt, and a check that cannot be made finds nothing", async () => {
    const schema = z.object({ n: z.number() });
    const seen: number[] = [];
    const provider = scripted(['{"n":1}', '{"n":2}', '{"n":3}']);
    const value = await callStructured({ provider, messages: [{ role: "user", content: "Give n." }], schema, schemaName: "n", maxRetries: 2, recheck: async (v) => (seen.push(v.n), "n is too small.") });
    expect(value).toEqual({ n: 2 });
    expect(seen).toEqual([1]);
    expect(provider.requests[1]!.messages.at(-1)!.content).toBe("n is too small.\n\nReply again with only the corrected JSON object. No prose, no code fences.");
    // No retry left to act on what the check finds: it is not made.
    const last = scripted(['{"n":1}']);
    expect(await callStructured({ provider: last, messages: [{ role: "user", content: "Give n." }], schema, schemaName: "n", maxRetries: 0, recheck: async () => "no" })).toEqual({ n: 1 });
    const broken = scripted(['{"n":1}']);
    expect(await callStructured({ provider: broken, messages: [{ role: "user", content: "Give n." }], schema, schemaName: "n", recheck: async () => Promise.reject(new Error("cannot read")) })).toEqual({ n: 1 });
    expect(broken.requests).toHaveLength(1);
  });
});

describe("a sub-agent and the place its task is about", () => {
  let base: string;
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-targets-"));
    await fs.mkdir(path.join(base, "project", "pkg"), { recursive: true });
    await fs.writeFile(path.join(base, "project", "pkg", "container.py"), CONTAINER);
  });
  afterEach(() => fs.rm(base, { recursive: true, force: true }));
  const task = (instructions: string) => ({ fileScope: ["pkg/container.py"], instructions });

  it("is shown the lines of the function its task names, not the start of the file", async () => {
    const sandbox = await WorkspaceSandbox.create(path.join(base, "project"));
    const targets = targetsOf("Rename the `size` property.", files({ "pkg/container.py": CONTAINER }), targetRoom(16384));
    const p = await prepareContext("editor", task("Rename the `size` property."), sandbox, 16384, undefined, targets);
    expect(p.reads).toEqual([{ path: "pkg/container.py", from: 321, to: 323, total: 337, cut: false }]);
    expect(p.message).toMatch(/pkg\/container\.py \(337 lines\)\n[\s\S]* 321\| {5}@property\n 322\| {5}def size\(self\):\n 323\| {9}return len\(self\.items\)\n/);
    expect(p.message).not.toContain("import os");
    // A file that fits is shown whole, as before: the lines around the function are part of the work (its exports, its callers).
    const SMALL = "import os\n\n\ndef helper(x):\n    return x\n\n\n__all__ = ['helper']\n";
    await fs.writeFile(path.join(base, "project", "pkg", "small.py"), SMALL);
    const small = await prepareContext("editor", { fileScope: ["pkg/small.py"], instructions: "Rename `helper`." }, sandbox, 16384, undefined, targetsOf("Rename `helper`.", files({ "pkg/small.py": SMALL }), targetRoom(16384)));
    expect(small.reads).toEqual([{ path: "pkg/small.py", from: 1, to: 9, total: 9, cut: false }]);
    expect(small.message).toContain("__all__ = ['helper']");
    // Without a named place, the file is read from its start as before.
    const plain = await prepareContext("editor", task("Tidy the file."), sandbox, 16384, undefined, targetsOf("Tidy the file.", files({ "pkg/container.py": CONTAINER }), targetRoom(16384)));
    expect(plain.reads[0]).toMatchObject({ from: 1 });
    expect(plain.message).toContain("   1| import os");
  });

  it("is shown the first lines that fit of a place that is too large, and where to read on", async () => {
    const sandbox = await WorkspaceSandbox.create(path.join(base, "project"));
    const targets = targetsOf("Shorten `Container.append`.", files({ "pkg/container.py": CONTAINER }), targetRoom(8192));
    const p = await prepareContext("editor", task("Shorten `Container.append`."), sandbox, 8192, undefined, targets);
    expect(p.reads).toHaveLength(1);
    expect(p.reads[0]).toMatchObject({ path: "pkg/container.py", from: 18 });
    expect(p.reads[0]!.to).toBeGreaterThan(40);
    expect(p.reads[0]!.to).toBeLessThan(319);
    expect(p.message).toContain(`[lines ${p.reads[0]!.to + 1}-337 not shown; read again with startLine=${p.reads[0]!.to + 1}]`);
    expect(estimateTokens(p.message!)).toBeLessThanOrEqual(8192 * 0.2);
  });

  it("is told the measured size when its task is larger than it can have in front of it, and the chat says so", async () => {
    const store = new TaskStore(path.join(base, "state"));
    const repo = path.join(base, "project");
    const run = await store.createRun("Refactor", repo);
    await store.addTasks(run.id, [
      { id: "big", title: "Shorten append", instructions: "Shorten `Container.append` in pkg/container.py.", fileScope: ["pkg/container.py"], dependsOn: [] },
      { id: "small", title: "Fix add", instructions: "Fix `Container.add` in pkg/container.py.", fileScope: ["pkg/container.py"], dependsOn: ["big"] },
    ]);
    const firsts = new Map<string, string[]>();
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: 8192,
      async chat(req) {
        // The second task's message also holds the first one's report, so it is told apart by its own title.
        const id = /Fix add/.test(req.messages[1]!.content) ? "small" : "big";
        if (!firsts.has(id)) firsts.set(id, req.messages.slice(1).map((m) => m.content));
        return { content: JSON.stringify({ thought: "done", call: { tool: "finish", summary: "Nothing to do." } }) };
      },
    };
    await new Orchestrator({ store, runId: run.id, provider, workspaceRoot: repo, checks: [], retryDelayMs: 1, maxParallel: 1, approveTool: async () => false, askUser: async () => "go on" }).run();
    const [bigTask, bigRead] = firsts.get("big")!;
    expect(bigTask).toContain("Checked by rule: `Container.append` in pkg/container.py is lines 18-319 (302 lines). That is more than you can have in front of you at once in this context window (about 100 lines). Do not try to rewrite all of it. Its first lines are shown below your task.");
    expect(bigRead).toMatch(/Before your first step, the extension read these for you[\s\S]* {2}18\| {5}def append\(self, value\):/);
    expect(bigRead).not.toContain("import os");
    // The task that fits gets its function's lines and no note.
    const [smallTask, smallRead] = firsts.get("small")!;
    expect(smallTask).not.toContain("more than you can have in front of you");
    expect(smallRead).toMatch(/ {3}7\| {5}def add\(self, value\):[\s\S]* {2}16\| {9}return value/);
    expect(smallRead).not.toContain("def append");
    const log = await store.readLog(run.id);
    const events = log.filter((e) => e.type === "target_size");
    expect(events.map((e) => e.taskId)).toEqual(["big"]);
    expect(eventToEntry(events[0]!, (await store.load(run.id)).tasks)!.text).toBe(
      "Checked by rule: `Container.append` in pkg/container.py is 302 lines, more than I can have in front of me at once in this context window (about 100 lines). I was told to make one small, complete change there and to say what is left.",
    );
  });
});
