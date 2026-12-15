/**
 * Comparison on tomlkit, attempt 23: a task's writes of items.py ended where an earlier task's draft had left the
 * file. Its draft was recorded anyway and took the earlier one's place, its review was shown the earlier task's
 * Array.insert change as its own and accepted it, and the final reply claimed "Consolidated item() overloads".
 * A task's own change is now what it changed against the text it built on.
 */
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OverlayFiles } from "../src/changes/overlay";
import { claimsChangeWithoutOwn } from "../src/chat/oversight";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { NO_OWN_CHANGE_NOTE, noChangeOfItsOwnFact } from "../src/coordinator/review";
import { NO_DRAFT_MEASURED } from "../src/coordinator/runFacts";
import { ModelProvider } from "../src/providers/types";
import { PendingChange } from "../src/state/types";
import { TaskStore } from "../src/state/taskStore";
import { WorkspaceSandbox } from "../src/tools/sandbox";
import { UNMET_NOTE } from "../src/worker/roles";

let base: string;
let repo: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "own-"));
  repo = path.join(base, "project");
  await mkdir(repo);
  await writeFile(path.join(repo, "a.js"), "const a = 1;\nconst b = 2;\nmodule.exports = { a, b };\n");
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe("a sub-agent's own change is measured against the text it built on", () => {
  const EARLIER = "const a = 10;\nconst b = 2;\nmodule.exports = { a, b };\n";

  it("leaves out a write that ends as an earlier task's draft left the file", async () => {
    const overlay = new OverlayFiles(await WorkspaceSandbox.create(repo), new Map([["a.js", EARLIER]]));
    await overlay.writeFile("a.js", "const a = 10;\nconst b = 3;\nmodule.exports = { a, b };\n");
    await overlay.writeFile("a.js", EARLIER);
    expect(overlay.writes.size).toBe(1);
    expect(overlay.pending("t2")).toEqual([]);
    expect(overlay.ownChanges("t2")).toEqual([]);
  });

  it("keeps the file on disk as the pending change's original, and the earlier draft as its own change's", async () => {
    const overlay = new OverlayFiles(await WorkspaceSandbox.create(repo), new Map([["a.js", EARLIER]]));
    const mine = "const a = 10;\nconst b = 3;\nmodule.exports = { a, b };\n";
    await overlay.writeFile("a.js", mine);
    const [pending] = overlay.pending("t2");
    expect(pending!.original).toBe("const a = 1;\nconst b = 2;\nmodule.exports = { a, b };\n");
    const [own] = overlay.ownChanges("t2");
    expect(own).toMatchObject({ path: "a.js", original: EARLIER, proposed: mine });
  });

  it("is unchanged for a file no earlier task drafted", async () => {
    const overlay = new OverlayFiles(await WorkspaceSandbox.create(repo));
    await overlay.writeFile("a.js", "const a = 5;\nconst b = 2;\nmodule.exports = { a, b };\n");
    await overlay.writeFile("b.js", "module.exports = 1;\n");
    expect(overlay.ownChanges("t").map((c) => [c.path, c.original])).toEqual([
      ["a.js", "const a = 1;\nconst b = 2;\nmodule.exports = { a, b };\n"],
      ["b.js", null],
    ]);
  });
});

describe("the review of a task with no change of its own", () => {
  type Turn = { thought: string; call: Record<string, unknown> };
  const finish = (summary: string): Turn => ({ thought: "done", call: { tool: "finish", summary } });
  const write = (content: string): Turn => ({ thought: "write", call: { tool: "write_file", path: "a.js", content } });
  const FIRST = "const a = 10;\nconst b = 2;\nmodule.exports = { a, b };\n";

  async function runTwo(second: Turn[]) {
    const store = new TaskStore(path.join(base, "state"));
    const run = await store.createRun("test", repo);
    await store.addTasks(run.id, [
      { id: "t1", title: "Change a", instructions: "Set a to 10 in a.js", fileScope: ["a.js"], dependsOn: [] },
      { id: "t2", title: "Change b", instructions: "Set b to 3 in a.js", fileScope: ["a.js"], dependsOn: ["t1"] },
    ]);
    const turns: Turn[] = [write(FIRST), finish("Result: done\nChanged: a.js: a is 10\nChecked: nothing to run\nLeft out: nothing"), ...second];
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: 32768,
      async chat() {
        const next = turns.shift();
        if (!next) throw new Error("No scripted reply left");
        return { content: JSON.stringify(next) };
      },
    };
    const reviews: { task: string; summary: string; drafts: string; changes?: Pick<PendingChange, "path" | "original" | "proposed">[] }[] = [];
    await new Orchestrator({
      store,
      runId: run.id,
      provider,
      workspaceRoot: repo,
      checks: [],
      retryDelayMs: 1,
      maxParallel: 1,
      approveTool: async () => true,
      approveCommand: async () => true,
      askUser: async () => "go on",
      reviewResult: async (task, summary, drafts, _signal, _skip, changes) => {
        reviews.push({ task: task.id, summary, drafts, changes });
        return { accept: true, outcome: "accepted" };
      },
    }).run();
    return { reviews, run: await store.load(run.id), events: await store.readLog(run.id) };
  }

  it("is told by rule that its writes change nothing, and the earlier task's draft keeps its place", async () => {
    const claim = "Result: done\nChanged: a.js: consolidated the exports\nChecked: nothing to run\nLeft out: nothing";
    const { reviews, run, events } = await runTwo([write("const a = 10;\nconst b = 9;\nmodule.exports = { a, b };\n"), write(FIRST), finish(claim), finish(claim)]);
    // Told once before it could finish, with words for writes that changed nothing.
    expect(events.some((e) => e.taskId === "t2" && e.type === "no_writes" && e.data?.noOwnChange === true)).toBe(true);
    const second = reviews.find((r) => r.task === "t2")!;
    expect(second.changes).toEqual([]);
    expect(second.summary).toBe(`${claim}\n\n${UNMET_NOTE.noOwnChange}`);
    expect(second.drafts).toBe([noChangeOfItsOwnFact(["a.js"]), NO_OWN_CHANGE_NOTE].join("\n\n"));
    // Never the earlier task's change as this one's.
    expect(second.drafts).not.toMatch(/const a = 10/);
    expect((run.changes ?? []).map((c) => [c.path, c.taskId])).toEqual([["a.js", "t1"]]);
    expect(run.tasks.find((t) => t.id === "t2")!.changedFiles).toEqual([]);
    expect(events.some((e) => e.taskId === "t2" && e.type === "no_changes")).toBe(true);
    // And the rule that closes its review reads that report as a claim.
    expect(claimsChangeWithoutOwn(second.summary, second.changes!, ["a.js"])).toBe(true);
  });

  it("sees only its own lines when it changed something", async () => {
    const mine = "const a = 10;\nconst b = 3;\nmodule.exports = { a, b };\n";
    const { reviews, run } = await runTwo([write(mine), finish("Result: done\nChanged: a.js: b is 3\nChecked: nothing to run\nLeft out: nothing")]);
    const second = reviews.find((r) => r.task === "t2")!;
    expect(second.changes).toEqual([{ path: "a.js", taskId: "t2", original: FIRST, proposed: mine, status: "pending" }]);
    expect(second.drafts).toMatch(/\+ const b = 3;/);
    expect(second.drafts).not.toMatch(/- const a = 1;/);
    // The run's draft still runs from the file on disk, with both changes.
    const kept = (run.changes ?? []).filter((c) => c.path === "a.js").at(-1)!;
    expect(kept).toMatchObject({ taskId: "t2", original: "const a = 1;\nconst b = 2;\nmodule.exports = { a, b };\n", proposed: mine });
  });
});

describe("the rule that closes such a review", () => {
  it("reads a claim from the report's sentences or its Changed line, never an honest no-change", () => {
    expect(claimsChangeWithoutOwn("Result: done\nChanged: tomlkit/items.py: Replaced 12 item() overloads with one function", [], ["tomlkit/items.py"])).toBe(true);
    expect(claimsChangeWithoutOwn("I have updated the parser.", [], ["tomlkit/parser.py"])).toBe(true);
    expect(claimsChangeWithoutOwn("Result: done\nChanged: nothing: the overloads were already one function", [], ["tomlkit/items.py"])).toBe(false);
    expect(claimsChangeWithoutOwn("Nothing was changed: it already works.", [], ["a.js"])).toBe(false);
  });

  it("never applies to a task with a change of its own, or to research", () => {
    expect(claimsChangeWithoutOwn("Changed: a.js: b is 3", [{ path: "a.js" }], ["a.js"])).toBe(false);
    expect(claimsChangeWithoutOwn("I have fixed it.", [], [])).toBe(false);
  });

  it("gives the final reply a measured line for such a task", () => {
    expect(NO_DRAFT_MEASURED).toMatch(/without a change of its own/);
  });
});
