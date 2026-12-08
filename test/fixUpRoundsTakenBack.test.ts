/**
 * Comparison attempt 5 (analyse and refactor tomlkit, qwen3-8b at 8k, 2026-12-08): after the plan's own tasks 801 of
 * 802 tests passed. The second fix-up round left a container.py draft that did not parse (refused by its review
 * three times) and a parser.py draft that broke 114 tests (accepted by reading). No round was left, the run ended
 * "not verified" with both drafts waiting, and with them nothing of the project could be imported.
 *
 * Where a run ends without "verified", the project's tests run on all drafts and on the drafts as they were before
 * the fix-up rounds, and drafts of those rounds are taken back when they are what makes the tests fail.
 *
 * Comparison attempt 7 (the same task, 2026-12-08): the draft that did not parse was the plan's own (container.py,
 * refused by its review), so the tests failed before the fix-up round as much as after it and nothing was taken
 * back; the run ended at its model-call limit with that draft, and a cut-off fix-up task's on top of it, waiting.
 * A draft that no review accepted, of any round, is taken back where the run ends when no test passes any more
 * with it and some do without it. One a review accepted never is, and neither is a refused draft with which some
 * tests fail and the others pass (it can be the change the user asked for under a test that pins the old value).
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pendingWithout } from "../src/changes/overlay";
import { eventToEntry } from "../src/chat/eventFeed";
import { describeOutcome } from "../src/chat/outcome";
import { withNoChangeNotice, withRejectedNotice } from "../src/chat/runLoop";
import { ChatSession } from "../src/chat/session";
import { buildRunSummaryMessages } from "../src/chat/synthesis";
import { failsMoreThan, passesNoTestWhere, runOnCopy, takeBackSteps, Verifier } from "../src/chat/verifier";
import { passedCount } from "../src/checks/failures";
import { CheckResult } from "../src/checks/runner";
import { measureRun, runFactsText } from "../src/coordinator/runFacts";
import { Verification } from "../src/coordinator/verify";
import { TaskStore } from "../src/state/taskStore";
import { PendingChange, Run } from "../src/state/types";

const draft = (p: string, taskId: string, proposed: string, original: string | null = "old\n", under?: PendingChange): PendingChange => ({ path: p, taskId, original, proposed, status: "pending", ...(under ? { under } : {}) });

describe("the drafts as they would be without some tasks' drafts", () => {
  const first = draft("a.js", "t1", "one\n");
  const changes: PendingChange[] = [
    draft("a.js", "f2", "two\n", "old\n", first),
    draft("b.js", "f1", "broken\n"),
    draft("c.js", "t2", "kept\n"),
    { ...draft("d.js", "f1", "gone\n"), status: "rejected" },
  ];

  it("puts back the draft that was under a task's draft, and leaves a file with nothing under it as it is on disk", () => {
    expect([...pendingWithout(changes, new Set(["f1", "f2"]))]).toEqual([["a.js", "one\n"], ["c.js", "kept\n"]]);
    expect([...pendingWithout(changes, new Set(["f1"]))]).toEqual([["a.js", "two\n"], ["c.js", "kept\n"]]);
  });

  it("takes a whole chain of such drafts off, and nothing when no task is named", () => {
    const chain = [draft("a.js", "f3", "three\n", "old\n", draft("a.js", "f2", "two\n", "old\n", first))];
    expect([...pendingWithout(chain, new Set(["f2", "f3"]))]).toEqual([["a.js", "one\n"]]);
    expect([...pendingWithout(chain, new Set(["f2", "f3", "t1"]))]).toEqual([]);
    expect([...pendingWithout(changes, new Set())]).toEqual([["a.js", "two\n"], ["b.js", "broken\n"], ["c.js", "kept\n"]]);
  });
});

describe("the order drafts of fix-up rounds are tried without", () => {
  const changes = [draft("a.js", "f3", "x", "old\n", draft("a.js", "f1", "y")), draft("b.js", "f2", "z"), draft("c.js", "f4", "w"), draft("d.js", "t1", "v")];

  it("starts with the drafts a review did not accept, of every fix-up round, then goes round by round from the newest", () => {
    const steps = takeBackSteps(changes, [new Set(["f1", "f2"]), new Set(["f3", "f4", "f5"])], new Set(["f4", "f2"]));
    expect(steps.map((s) => [...s].sort())).toEqual([["f2", "f4"], ["f2", "f3", "f4"], ["f1", "f2", "f3", "f4"]]);
    // With none refused: the newest round, then the one before it.
    expect(takeBackSteps(changes, [new Set(["f1", "f2"]), new Set(["f3", "f4"])], new Set(["t1"])).map((s) => [...s].sort())).toEqual([["f3", "f4"], ["f1", "f2", "f3", "f4"]]);
  });

  it("tries the tasks named one at a time, in the order given, after the refused fix-up drafts and before the fix-up rounds", () => {
    const more = [...changes, draft("e.js", "t2", "u"), draft("g.js", "t3", "s")];
    const steps = takeBackSteps(more, [new Set(["f1", "f2"]), new Set(["f3", "f4"])], new Set(["f4", "t2", "t3"]), ["t3", "t2", "t9"]);
    expect(steps.map((s) => [...s].sort())).toEqual([["f4"], ["f4", "t3"], ["f4", "t2", "t3"], ["f3", "f4", "t2", "t3"], ["f1", "f2", "f3", "f4", "t2", "t3"]]);
    // With no fix-up round: only those tasks, and none without a draft.
    expect(takeBackSteps(more, [], new Set(["t2"]), ["t2"]).map((s) => [...s])).toEqual([["t2"]]);
    expect(takeBackSteps(more, [], new Set(["t9"]), ["t9"])).toEqual([]);
    // A draft that waits under a fix-up draft counts: f1's is under f3's.
    expect(takeBackSteps(more, [], new Set(["f1"]), ["f1"]).map((s) => [...s])).toEqual([["f1"]]);
  });

  it("names only tasks with a draft that waits, and has one step for a round whose drafts were all refused or all accepted", () => {
    expect(takeBackSteps(changes, [new Set(["f1", "f2"])], new Set(["f1", "f2"])).map((s) => [...s].sort())).toEqual([["f1", "f2"]]);
    expect(takeBackSteps(changes, [new Set(["f5"])], new Set())).toEqual([]);
    expect(takeBackSteps([{ ...changes[1]!, status: "accepted" }], [new Set(["f2"])], new Set())).toEqual([]);
  });
});

describe("whether a command fails in ways it did not on other drafts", () => {
  const ran = (name: string, passed: boolean, output = ""): CheckResult => ({ name, passed, output, durationMs: 1 });

  it("says so for a command that passed before, and for one that prints a failure it did not print before", () => {
    expect(failsMoreThan([ran("tests", false, "SyntaxError: bad")], [ran("tests", true)])).toEqual([{ name: "tests", lines: ["SyntaxError: bad"] }]);
    expect(failsMoreThan([ran("tests", false, "FAIL old\nFAIL new")], [ran("tests", false, "FAIL old")])).toEqual([{ name: "tests", lines: ["FAIL new"] }]);
    // Exit code 1 after passing counts with no failure line to show too.
    expect(failsMoreThan([ran("tests", false, "nothing recognisable")], [ran("tests", true)])).toEqual([{ name: "tests", lines: [] }]);
  });

  it("says no for a command that passes, or fails only the way it failed before", () => {
    expect(failsMoreThan([ran("tests", true)], [ran("tests", false, "FAIL old")])).toEqual([]);
    expect(failsMoreThan([ran("tests", false, "FAIL old")], [ran("tests", false, "FAIL old\nFAIL other")])).toEqual([]);
  });

  it("goes by the tests that pass where the runner counts them (attempt 5: the old failure's line was gone when nothing could be imported)", () => {
    const before = ran("tests", false, "FAILED tests/test_api.py::test_old - AssertionError\n=== 1 failed, 801 passed in 9.1s ===");
    const broken = ran("tests", false, "ERROR tests/test_api.py - SyntaxError: invalid syntax\n=== 15 errors in 1.2s ===");
    expect(failsMoreThan([broken], [before])).toEqual([{ name: "tests", lines: ["ERROR tests/test_api.py - SyntaxError: invalid syntax"], passed: [801, 0] }]);
    const fewer = ran("tests", false, "FAILED tests/test_parser.py::test_table - UnboundLocalError\n=== 114 failed, 688 passed in 9.4s ===");
    expect(failsMoreThan([fewer], [before])).toMatchObject([{ passed: [801, 688] }]);
    // As many pass and every old failure is still there with a new one: a new test that fails.
    expect(failsMoreThan([ran("tests", false, "FAILED tests/test_api.py::test_old - AssertionError\nFAILED tests/test_new.py::test_x - AssertionError\n=== 2 failed, 801 passed ===")], [before])).toMatchObject([{ passed: [801, 801] }]);
  });

  it("does not call it worse when the drafts got further, fixed one failure and brought another, or more tests pass", () => {
    // The other way round: before, nothing could be imported; now the tests run and some fail.
    const crashed = ran("tests", false, "ERROR tests/test_api.py - SyntaxError: invalid syntax\n=== 15 errors in 1.2s ===");
    const runs = ran("tests", false, "FAILED tests/test_parser.py::test_table - UnboundLocalError\n=== 3 failed, 799 passed in 9.4s ===");
    expect(failsMoreThan([runs], [crashed])).toEqual([]);
    expect(failsMoreThan([ran("tests", false, "FAIL new")], [ran("tests", false, "FAIL old")])).toEqual([]);
    expect(failsMoreThan([ran("tests", false, "FAILED a\nFAILED b\n=== 2 failed, 810 passed ===")], [ran("tests", false, "FAILED a\n=== 1 failed, 801 passed ===")])).toEqual([]);
    expect(failsMoreThan([ran("tests", false, "FAILED b\n=== 1 failed, 801 passed ===")], [ran("tests", false, "FAILED a\n=== 1 failed, 801 passed ===")])).toEqual([]);
  });

  it("says nothing when a command did not run to an end either way", () => {
    expect(failsMoreThan([{ ...ran("tests", true), skipped: true }], [ran("tests", true)])).toBeUndefined();
    expect(failsMoreThan([ran("tests", false, "FAIL x")], [{ ...ran("tests", false), timedOut: true }])).toBeUndefined();
    expect(failsMoreThan([ran("tests", false, "FAIL x")], [])).toBeUndefined();
    expect(failsMoreThan([], [])).toBeUndefined();
  });
});

describe("whether a command no longer gets one test to pass", () => {
  const ran = (name: string, passed: boolean, output = ""): CheckResult => ({ name, passed, output, durationMs: 1 });
  const fine = ran("tests", true, "=== 801 passed, 1 skipped in 9.1s ===");
  const oneFails = ran("tests", false, "FAILED tests/test_api.py::test_old - AssertionError\n=== 1 failed, 800 passed in 9.1s ===");
  const nothing = ran("tests", false, "ERROR tests/test_api.py - IndentationError: unexpected indent\n=== 11 errors in 0.33s ===");

  it("says so when nothing can be loaded, or every test fails, where tests passed on the other drafts", () => {
    expect(passesNoTestWhere([nothing], [fine])).toEqual([{ name: "tests", lines: ["ERROR tests/test_api.py - IndentationError: unexpected indent"], passed: [801, 0] }]);
    expect(passesNoTestWhere([nothing], [oneFails])).toMatchObject([{ passed: [800, 0] }]);
    expect(passesNoTestWhere([ran("tests", false, "FAILED a\nFAILED b\n=== 2 failed, 0 passed ===")], [fine])).toMatchObject([{ passed: [801, 0] }]);
  });

  it("says no while some tests pass, however many fail (a test that pins an old value is one of those)", () => {
    expect(passesNoTestWhere([oneFails], [fine])).toEqual([]);
    expect(passesNoTestWhere([ran("tests", false, "=== 700 failed, 101 passed ===")], [fine])).toEqual([]);
    expect(passesNoTestWhere([fine], [nothing])).toEqual([]);
  });

  it("says no where the other drafts got no test to pass either, or the runner counts nothing", () => {
    expect(passesNoTestWhere([nothing], [nothing])).toEqual([]);
    expect(passesNoTestWhere([ran("tests", false, "SyntaxError: bad")], [ran("tests", true, "ok")])).toEqual([]);
    expect(passesNoTestWhere([ran("tests", false, "FAIL a.v is 1")], [ran("tests", false, "FAIL old")])).toEqual([]);
  });

  it("says nothing when a command did not run to an end either way", () => {
    expect(passesNoTestWhere([{ ...nothing, timedOut: true }], [fine])).toBeUndefined();
    expect(passesNoTestWhere([nothing], [{ ...fine, skipped: true }])).toBeUndefined();
    expect(passesNoTestWhere([nothing], [])).toBeUndefined();
    expect(passesNoTestWhere([], [])).toBeUndefined();
  });
});

describe("how many tests a run says passed", () => {
  it("reads the count from the summary of the usual runners", () => {
    expect(passedCount("tests/test_api.py ....F\n=========== 1 failed, 801 passed, 2 skipped in 9.10s ===========")).toBe(801);
    expect(passedCount("Tests:       1 failed, 12 passed, 13 total\nTime:        0.5 s")).toBe(12);
    expect(passedCount(" Test Files  1 failed | 3 passed (4)\n      Tests  2 failed | 40 passed (42)")).toBe(40);
    expect(passedCount("  12 passing (30ms)\n  1 failing")).toBe(12);
    expect(passedCount("# tests 13\n# pass 12\n# fail 1")).toBe(12);
    expect(passedCount("ℹ tests 13\nℹ pass 12\nℹ fail 1")).toBe(12);
    expect(passedCount("test result: FAILED. 7 passed; 1 failed; 0 ignored")).toBe(7);
    expect(passedCount("Ran 13 tests in 0.004s\n\nFAILED (failures=2, errors=1)")).toBe(10);
    expect(passedCount("Ran 13 tests in 0.004s\n\nOK")).toBe(13);
  });

  it("has none for a run that never got to its tests, or a runner that counts nothing", () => {
    expect(passedCount("ERROR tests/test_api.py - SyntaxError: invalid syntax\n=== 15 errors in 1.2s ===")).toBeUndefined();
    expect(passedCount("FAIL a.v is 1")).toBeUndefined();
    expect(passedCount("SyntaxError: Unexpected token ';'\n    at node:internal/modules/cjs/loader:1378")).toBeUndefined();
    expect(passedCount("")).toBeUndefined();
  });
});

const TEST = [
  "let failed = 0;",
  "const need = (name, ok) => { if (!ok) { console.log('FAIL ' + name); failed++; } };",
  "const a = require('./a');",
  "const b = require('./b');",
  "need('a.v is 1', a.v === 1);",
  "need('b.w is 2', b.w === 2);",
  "process.exit(failed ? 1 : 0);",
  "",
].join("\n");
// The same checks from a runner that counts, in a project with one failure of its own.
const COUNTING = [
  "let passed = 0;",
  "let failed = 0;",
  "const need = (name, ok) => { if (ok) passed++; else { console.log('FAIL ' + name); failed++; } };",
  "const a = require('./a');",
  "const b = require('./b');",
  "need('a.v is 1', a.v === 1);",
  "need('b.w is 2', b.w === 2);",
  "need('an old failure', false);",
  "console.log(failed + ' failed, ' + passed + ' passed');",
  "process.exit(1);",
  "",
].join("\n");
const A = "module.exports = { v: 1 };\n";
const B = "module.exports = { w: 2 };\n";
const CHECK = [{ name: "tests", command: "node test.js" }];

let tmp: string;
afterEach(async () => {
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

async function project(changes: PendingChange[], opts: { refused?: string[]; accepted?: string[]; cancelled?: string[]; allow?: boolean; test?: string } = {}) {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rounds-"));
  const root = path.join(tmp, "project");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "test.js"), opts.test ?? TEST);
  await fs.writeFile(path.join(root, "a.js"), A);
  await fs.writeFile(path.join(root, "b.js"), B);
  const tasks = new TaskStore(path.join(tmp, "state"));
  const run = await tasks.createRun("refactor", root);
  await tasks.addTasks(run.id, ["t1", "t2", "t3", "f1", "f2"].map((id) => ({ id, title: `Task ${id}`, instructions: "", fileScope: [], dependsOn: [] })));
  await tasks.addChanges(run.id, []);
  const made = await tasks.load(run.id);
  made.changes = changes;
  await tasks.save(made);
  for (const id of opts.accepted ?? []) await tasks.log({ runId: run.id, taskId: id, type: "coordinator_review", message: "accept" });
  // In the order given: the last one named is the newest review.
  for (const id of opts.refused ?? []) await tasks.log({ runId: run.id, taskId: id, type: "coordinator_review", message: "not_accepted", data: { byRule: true } });
  for (const id of opts.cancelled ?? []) await tasks.setStatus(run.id, id, "cancelled", "Cancelled");
  const appended: { tag?: string; tone?: string; text: string }[] = [];
  const asked: string[] = [];
  const allow = opts.allow ?? true;
  const session = {
    host: { openFolder: async () => root, scratchLinkDirs: () => [], permissions: () => ({ editFiles: false, sensitiveFiles: false, commands: false }), terminal: () => undefined, log: () => undefined },
    tasks,
    conversations: {},
    busy: "",
    changed: () => undefined,
    allowedFor: () => ({ allows: () => false, stale: () => false, remember: () => undefined, allowsBySwitch: () => false, rememberSwitch: () => undefined }),
    waitFor: async (_c: string, e: { text: string }) => {
      asked.push(e.text);
      return { decision: { kind: allow ? "allow" : "reject" } };
    },
    append: async (_c: string, e: { tag?: string; tone?: string; text: string }) => void appended.push(e),
  } as unknown as ChatSession;
  const verifier = new Verifier(session);
  const pending = async () => ((await tasks.load(run.id)).changes ?? []).filter((c) => c.status === "pending").map((c) => `${c.path}:${c.taskId}`);
  const aside = async () => ((await tasks.load(run.id)).changes ?? []).filter((c) => c.setAside).map((c) => `${c.path}:${c.taskId}:${c.setAside}`);
  const takeBack = (rounds: string[][] = [["t1"], ["f1", "f2"]], checks = CHECK) => verifier.takeBackWhatBrokeTheTests("c", root, run.id, checks, rounds.map((r) => new Set(r)), new AbortController().signal);
  return { verifier, tasks, root, runId: run.id, appended, asked, pending, aside, takeBack };
}

// The plan's own task added a value to a.js; the tests pass with it.
const planned = draft("a.js", "t1", "module.exports = { v: 1, x: 3 };\n", A);
// A fix-up draft that cannot be loaded, and one on top of the plan's draft that changes what the tests ask for.
const unparsable = draft("b.js", "f1", "module.exports = { w: 2;\n", B);
const wrong = draft("a.js", "f2", "module.exports = { v: 5, x: 3 };\n", A, planned);

describe("a run that ends on fix-up drafts the tests fail with (comparison attempt 5)", () => {
  it("takes back every draft of the fix-up round when the refused one is not all that breaks the tests", async () => {
    const p = await project([wrong, unparsable], { refused: ["f1"] });
    expect(await p.takeBack()).toBe(true);
    // The plan's own draft waits again, as it was before the fix-up round.
    expect(await p.pending()).toEqual(["a.js:t1"]);
    expect((await p.tasks.load(p.runId)).changes!.find((c) => c.status === "pending")!.proposed).toBe(planned.proposed);
    expect((await p.aside()).sort()).toEqual(["a.js:f2:tests_failed", "b.js:f1:tests_failed"]);
    expect(p.appended).toHaveLength(1);
    expect(p.appended[0]).toMatchObject({ tag: "set aside", tone: "warning" });
    expect(p.appended[0]!.text).toMatch(/^With the drafts of the fix-up round, `node test\.js` fails in ways it did not before that round \(\d+ new failure lines?, the first: /);
    expect(p.appended[0]!.text).toMatch(/No further fix-up round follows, so I took back these drafts: /);
    expect(p.appended[0]!.text).toMatch(/"Task f1" \(b\.js\)/);
    expect(p.appended[0]!.text).toMatch(/"Task f2" \(a\.js\)/);
    expect(p.appended[0]!.text).toMatch(/Nothing was written to your project\./);
    expect(p.appended[0]!.text).not.toMatch(/are kept/);
    expect(p.appended[0]!.text).not.toMatch(/rounds-\d|agentic-scratch/);
    const logged = (await p.tasks.readLog(p.runId)).filter((e) => e.type === "fixups_taken_back" || e.type === "drafts_set_aside");
    expect(logged.map((e) => e.type).sort()).toEqual(["drafts_set_aside", "drafts_set_aside", "fixups_taken_back"]);
    expect(logged.find((e) => e.type === "drafts_set_aside")!.data).toMatchObject({ why: "tests_failed" });
  });

  it("does so in a project with a failure of its own, whose line is gone when nothing can be loaded", async () => {
    const p = await project([wrong, unparsable], { refused: ["f1"], test: COUNTING });
    expect(await p.takeBack()).toBe(true);
    expect(await p.pending()).toEqual(["a.js:t1"]);
    expect(p.appended[0]!.text).toMatch(/fails in ways it did not before that round \(0 tests pass, 2 did before; \d+ new failure lines?, the first: /);
  });

  it("keeps a fix-up round that got the tests running again, though they now print failures they could not print before", async () => {
    // The plan's own draft of b.js could not be loaded; the fix-up round repaired it and broke a.v.
    const repaired = draft("b.js", "f1", "module.exports = { w: 2, y: 4 };\n", B, draft("b.js", "t1", unparsable.proposed, B));
    const p = await project([repaired, draft("a.js", "f2", "module.exports = { v: 5 };\n", A)], { test: COUNTING });
    expect(await p.takeBack()).toBe(false);
    expect((await p.pending()).sort()).toEqual(["a.js:f2", "b.js:f1"]);
    expect(p.appended).toEqual([]);
  });

  it("takes back only the draft its review refused when the tests fail no more without it", async () => {
    const fine = draft("c.js", "f2", "module.exports = {};\n", null);
    const p = await project([planned, unparsable, fine], { refused: ["f1"] });
    expect(await p.takeBack()).toBe(true);
    expect((await p.pending()).sort()).toEqual(["a.js:t1", "c.js:f2"]);
    expect(await p.aside()).toEqual(["b.js:f1:tests_failed"]);
    expect(p.appended[0]!.text).toMatch(/so I took back this draft: "Task f1" \(b\.js\)\. Without it, the command fails no more than before the fix-up round; the other drafts of the fix-up round are kept\./);
  });

  it("keeps a newer round's drafts when an older round's refused draft is all that breaks the tests", async () => {
    const newer = draft("c.js", "f2", "module.exports = {};\n", null);
    const p = await project([planned, unparsable, newer], { refused: ["f1"] });
    expect(await p.takeBack([["t1"], ["f1"], ["f2"]])).toBe(true);
    expect((await p.pending()).sort()).toEqual(["a.js:t1", "c.js:f2"]);
    expect(p.appended[0]!.text).toMatch(/the other drafts of the fix-up rounds are kept/);
  });

  it("goes back round by round, and keeps an older fix-up round whose drafts the tests pass with", async () => {
    const older = draft("c.js", "f1", "module.exports = {};\n", null);
    const p = await project([planned, older, draft("b.js", "f2", unparsable.proposed, B)]);
    expect(await p.takeBack([["t1"], ["f1"], ["f2"]])).toBe(true);
    expect((await p.pending()).sort()).toEqual(["a.js:t1", "c.js:f1"]);
    expect(p.appended[0]!.text).toMatch(/^With the drafts of the fix-up rounds, .* did not before those rounds/);
  });

  it("leaves everything when the tests fail only the way they did before the fix-up round", async () => {
    // The plan's own draft already broke a.v; the fix-up round added a harmless file.
    const p = await project([draft("a.js", "t1", "module.exports = { v: 7 };\n", A), draft("c.js", "f1", "module.exports = {};\n", null)], { refused: ["f1"] });
    expect(await p.takeBack()).toBe(false);
    expect((await p.pending()).sort()).toEqual(["a.js:t1", "c.js:f1"]);
    expect(p.appended).toEqual([]);
  });

  it("leaves everything when the tests pass with all drafts, after one run", async () => {
    const p = await project([planned, draft("c.js", "f1", "module.exports = {};\n", null)]);
    expect(await p.takeBack()).toBe(false);
    expect(p.asked).toHaveLength(1);
    expect((await p.pending()).sort()).toEqual(["a.js:t1", "c.js:f1"]);
  });

  it("does not touch a draft of the plan's own round that a review accepted or that had no review, however the tests end", async () => {
    // No review at all (review switched off): nothing is a candidate, and nothing is run.
    const off = await project([draft("a.js", "t1", "module.exports = { v: 7 };\n", A)]);
    expect(await off.takeBack([["t1"]])).toBe(false);
    expect(await off.takeBack([["t1"], ["f1"]])).toBe(false);
    expect(await off.pending()).toEqual(["a.js:t1"]);
    expect(off.asked).toEqual([]);
    // Accepted by its review, beside a refused draft that changes nothing for the tests: both stay.
    const p = await project([draft("a.js", "t1", "module.exports = { v: 7 };\n", A), draft("NOTES.md", "t2", "notes\n", null)], { accepted: ["t1"], refused: ["t2"] });
    expect(await p.takeBack([["t1", "t2"]])).toBe(false);
    expect((await p.pending()).sort()).toEqual(["NOTES.md:t2", "a.js:t1"]);
    expect(p.appended).toEqual([]);
  });

  it("takes nothing back when the command may not run", async () => {
    const p = await project([wrong, unparsable], { refused: ["f1"], allow: false });
    expect(await p.takeBack()).toBe(false);
    expect((await p.pending()).sort()).toEqual(["a.js:f2", "b.js:f1"]);
    expect(p.appended).toEqual([]);
  });

  it("asks about each copy with the drafts that copy holds", async () => {
    const p = await project([wrong, unparsable], { refused: ["f1"] });
    await p.takeBack();
    // All drafts, the drafts before the round, without the refused one, and with the refused one back (is it needed?).
    expect(p.asked).toHaveLength(4);
    expect(p.asked[0]).toMatch(/^I'd like to run `node test\.js` on all drafts together, to see whether the fix-up rounds left it failing in ways it did not fail before them\. The copy it runs in holds 2 drafted files/);
    expect(p.asked[1]).toMatch(/on the drafts as they were before the fix-up rounds, .*The copy it runs in holds 1 drafted file /);
    expect(p.asked[2]).toMatch(/on the drafts without part of the fix-up rounds' drafts, .*The copy it runs in holds 1 drafted file /);
    expect(p.asked[3]).toMatch(/on the drafts without part of the fix-up rounds' drafts, .*The copy it runs in holds 2 drafted files/);
  });

  it("keeps a refused fix-up draft that changes nothing for the tests when an accepted one of the round is what breaks them", async () => {
    const harmless = draft("c.js", "f1", "module.exports = {};\n", null);
    const p = await project([wrong, harmless], { refused: ["f1"], accepted: ["f2"] });
    expect(await p.takeBack()).toBe(true);
    expect((await p.pending()).sort()).toEqual(["a.js:t1", "c.js:f1"]);
    expect(await p.aside()).toEqual(["a.js:f2:tests_failed"]);
    expect(p.appended[0]!.text).toMatch(/so I took back this draft: "Task f2" \(a\.js\)\. Without it, the command fails no more than before the fix-up round; the other drafts of the fix-up round are kept\./);
  });

  it("uses the project's own test command when no check is saved", async () => {
    const p = await project([wrong, unparsable], { refused: ["f1"] });
    await fs.writeFile(path.join(p.root, "package.json"), JSON.stringify({ name: "p", scripts: { test: "node test.js" } }));
    expect(await p.takeBack(undefined, [])).toBe(true);
    expect(p.appended[0]!.text).toMatch(/`npm test` fails in ways it did not before/);
    expect(await p.pending()).toEqual(["a.js:t1"]);
  });
});

describe("a run that ends on a draft no review accepted with which no test passes (comparison attempt 7)", () => {
  // The plan's own round: an accepted change, a refused draft that cannot be loaded, a refused document.
  // The runner counts its tests, and the project has one failure of its own.
  const broken = draft("b.js", "t2", unparsable.proposed, B);
  const report = draft("ANALYSIS.md", "t3", "# Report\n", null);
  const counting = { test: COUNTING };

  it("takes back the refused draft when no fix-up round ran, and keeps the other drafts", async () => {
    const p = await project([planned, broken, report], { ...counting, accepted: ["t1"], refused: ["t3", "t2"] });
    expect(await p.takeBack([["t1", "t2", "t3"]])).toBe(true);
    expect((await p.pending()).sort()).toEqual(["ANALYSIS.md:t3", "a.js:t1"]);
    expect(await p.aside()).toEqual(["b.js:t2:tests_failed"]);
    expect(p.appended).toHaveLength(1);
    expect(p.appended[0]).toMatchObject({ tag: "set aside", tone: "warning" });
    expect(p.appended[0]!.text).toMatch(/^With all drafts together, no test of `node test\.js` passes any more, and without the drafts that no review accepted some do \(2 tests pass without them; \d+ new failure lines?, the first: /);
    expect(p.appended[0]!.text).toMatch(/No further fix-up round follows, so I took back this draft: "Task t2" \(b\.js\)\. Without it, tests pass again; the other drafts that no review accepted are kept\. Nothing was written to your project\./);
    expect(p.appended[0]!.text).not.toMatch(/rounds-\d|agentic-scratch/);
    // The newest refused task was tried first, and it was enough: all drafts (twice, asked once), without all refused, without it.
    expect(p.asked).toHaveLength(3);
    expect(p.asked[0]).toMatch(/^I'd like to run `node test\.js` on all drafts together, to see whether drafts that no review accepted are why no test passes any more\. The copy it runs in holds 3 drafted files/);
    expect(p.asked[1]).toMatch(/on the drafts without those that no review accepted, .*The copy it runs in holds 1 drafted file /);
    expect(p.asked[2]).toMatch(/on the drafts without part of those that no review accepted, .*The copy it runs in holds 2 drafted files/);
    const log = await p.tasks.readLog(p.runId);
    expect(log.find((e) => e.type === "unaccepted_taken_back")!.data).toMatchObject({ tasks: ["t2"], files: ["b.js"], commands: [{ name: "tests", passed: [2, 0] }] });
    expect(log.some((e) => e.type === "fixups_taken_back")).toBe(false);
    expect(log.find((e) => e.type === "drafts_set_aside")!.data).toMatchObject({ why: "tests_failed" });
  });

  it("keeps a refused document that was tried first, when tests pass again with it back", async () => {
    // The document's review is the newest, so it is tried without first; still no test passes, and b.js follows.
    const p = await project([planned, broken, report], { ...counting, accepted: ["t1"], refused: ["t2", "t3"] });
    expect(await p.takeBack([["t1", "t2", "t3"]])).toBe(true);
    expect((await p.pending()).sort()).toEqual(["ANALYSIS.md:t3", "a.js:t1"]);
    expect(await p.aside()).toEqual(["b.js:t2:tests_failed"]);
    expect(p.appended[0]!.text).toMatch(/so I took back this draft: "Task t2" \(b\.js\)\..*the other drafts that no review accepted are kept/);
    expect(p.asked).toHaveLength(4);
  });

  it("takes back a cut-off fix-up task's draft and the refused draft under it, and leaves what a review accepted (the run of attempt 7)", async () => {
    // The fix-up task was cut off at the run's model-call limit with a draft on top of the refused one; neither loads,
    // so the tests failed before the fix-up round as they do after it.
    const onTop = draft("b.js", "f1", unparsable.proposed.replace("{", "{ y: 4,"), B, broken);
    const p = await project([planned, onTop, report], { ...counting, accepted: ["t1"], refused: ["t3", "t2"], cancelled: ["f1"] });
    expect(await p.takeBack([["t1", "t2", "t3"], ["f1"]])).toBe(true);
    expect((await p.pending()).sort()).toEqual(["ANALYSIS.md:t3", "a.js:t1"]);
    expect((await p.aside()).sort()).toEqual(["b.js:f1:tests_failed", "b.js:t2:tests_failed"]);
    expect(p.appended).toHaveLength(1);
    expect(p.appended[0]!.text).toMatch(/^With all drafts together, no test of `node test\.js` passes any more, and without the drafts that no review accepted some do \(2 tests pass without them/);
    expect(p.appended[0]!.text).toMatch(/"Task f1" \(b\.js\)/);
    expect(p.appended[0]!.text).toMatch(/"Task t2" \(b\.js\)/);
    expect(p.appended[0]!.text).toMatch(/Without them, tests pass again; the other drafts that no review accepted are kept\./);
    // All drafts were run once for the fix-up round's look, and that run served the second look.
    expect(p.asked.filter((t) => /on all drafts together/.test(t))).toHaveLength(1);
  });

  it("takes back a draft of the plan's own round whose task was cut off before any review", async () => {
    const p = await project([planned, broken], { ...counting, accepted: ["t1"], cancelled: ["t2"] });
    expect(await p.takeBack([["t1", "t2"]])).toBe(true);
    expect(await p.pending()).toEqual(["a.js:t1"]);
    expect(await p.aside()).toEqual(["b.js:t2:tests_failed"]);
    expect(p.appended[0]!.text).toMatch(/Without it, tests pass again\. Nothing was written/);
  });

  it("keeps a refused draft with which some tests fail and the others pass: it can be the asked change under a test that pins the old value", async () => {
    // a.v is asked to be 7; the old test still wants 1. The review did not accept it (its own test run added a failure).
    const asked = draft("a.js", "t2", "module.exports = { v: 7 };\n", A);
    const p = await project([asked, report], { ...counting, refused: ["t3", "t2"] });
    expect(await p.takeBack([["t2", "t3"]])).toBe(false);
    expect((await p.pending()).sort()).toEqual(["ANALYSIS.md:t3", "a.js:t2"]);
    expect(p.appended).toEqual([]);
    // One run on all drafts, one without the refused ones: some tests pass with them, so nothing more is run.
    expect(p.asked).toHaveLength(2);
  });

  it("leaves a refused draft when the tests pass with it, and where the runner counts no passing tests", async () => {
    const passes = await project([planned, report], { accepted: ["t1"], refused: ["t3"] });
    expect(await passes.takeBack([["t1", "t3"]])).toBe(false);
    expect(passes.asked).toHaveLength(1);
    expect(passes.appended).toEqual([]);
    // The plain runner prints failures and no count: "nothing passes" cannot be told from "one test fails".
    const plain = await project([planned, broken], { accepted: ["t1"], refused: ["t2"] });
    expect(await plain.takeBack([["t1", "t2"]])).toBe(false);
    expect((await plain.pending()).sort()).toEqual(["a.js:t1", "b.js:t2"]);
    expect(plain.appended).toEqual([]);
  });

  it("takes nothing back when the command may not run", async () => {
    const p = await project([planned, broken], { ...counting, accepted: ["t1"], refused: ["t2"], allow: false });
    expect(await p.takeBack([["t1", "t2"]])).toBe(false);
    expect((await p.pending()).sort()).toEqual(["a.js:t1", "b.js:t2"]);
  });
});

describe("what two runs of a command are compared by", () => {
  it("names no copy's folder, in the long end of a long output either", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rounds-"));
    await fs.writeFile(path.join(tmp, "long.js"), "console.log(('x'.repeat(99) + '\\n').repeat(80));\nconsole.log(require('path').join(process.cwd(), 'a.js') + ':1: error: boom');\nprocess.exit(1);\n");
    const [r] = await runOnCopy([{ name: "lint", command: "node long.js" }], async () => tmp);
    expect(r!.compare).toMatch(/(^|\n)a\.js:1: error: boom/);
    expect(r!.compare).not.toContain(tmp);
  });
});

describe("where the verification loop looks at the fix-up rounds' drafts", () => {
  const notDone = (n: number): Verification => ({ verified: false, evidence: `read ${n}`, summary: "", missing: ["Finish it"] }) as Verification;

  function loop(verifyRounds: number, plans: { id: string; title: string }[][], tookBack: boolean) {
    const order: string[] = [];
    const session = {
      host: { delegationLimits: () => ({ verify: true, verifyRounds }), runPlan: async () => void order.push("run"), log: () => undefined },
      tasks: { load: async () => ({ tasks: [{ id: "t1" }] }) },
      conversations: {},
      stopping: false,
      budget: { exhausted: () => false },
      settle: async () => undefined,
      changed: () => undefined,
      append: async (_c: string, e: { tag?: string }) => void order.push(`say ${e.tag}`),
    } as unknown as ChatSession;
    const verifier = new Verifier(session);
    let n = 0;
    vi.spyOn(verifier, "verifyOnce").mockImplementation(async () => {
      order.push("verify");
      return notDone(++n);
    });
    vi.spyOn(verifier, "planFixUp").mockImplementation(async () => (plans.shift() ?? []) as never);
    const rounds: string[][][] = [];
    vi.spyOn(verifier, "takeBackWhatBrokeTheTests").mockImplementation(async (_c, _w, _r, _k, r) => {
      order.push("compare");
      rounds.push(r.map((s) => [...s]));
      return tookBack;
    });
    return { verifier, order, rounds };
  }
  const first = { done: [], failed: [], blocked: [] };

  it("looks before the last verification, so that verification reads what is left", async () => {
    const { verifier, order, rounds } = loop(1, [[{ id: "f1", title: "Fix" }]], true);
    const { verification } = await verifier.verifyUntilDone("c", "/p", "run", { checks: [] } as never, first);
    expect(order).toEqual(["verify", "say fix-up 1 of 1", "run", "compare", "verify", "say not verified"]);
    expect(rounds).toEqual([[["t1"], ["f1"]]]);
    expect(verification!.evidence).toBe("read 2");
  });

  it("looks when the run ends early, and verifies once more when drafts were taken back", async () => {
    const { verifier, order } = loop(3, [[{ id: "f1", title: "Fix" }], []], true);
    const { verification } = await verifier.verifyUntilDone("c", "/p", "run", { checks: [] } as never, first);
    expect(order).toEqual(["verify", "say fix-up 1 of 3", "run", "verify", "compare", "verify"]);
    expect(verification!.evidence).toBe("read 3");
  });

  it("verifies once when nothing was taken back, and never looks while a fix-up round can still follow", async () => {
    const early = loop(3, [[{ id: "f1", title: "Fix" }], []], false);
    await early.verifier.verifyUntilDone("c", "/p", "run", { checks: [] } as never, first);
    expect(early.order).toEqual(["verify", "say fix-up 1 of 3", "run", "verify", "compare"]);
  });

  it("looks where a run ends without a fix-up round too (a draft of the plan's own round that no review accepted)", async () => {
    // No fix-up task was planned: looked at then, and verified once more on what is left.
    const none = loop(3, [[]], true);
    const { verification } = await none.verifier.verifyUntilDone("c", "/p", "run", { checks: [] } as never, first);
    expect(none.order).toEqual(["verify", "compare", "verify"]);
    expect(none.rounds).toEqual([[["t1"]]]);
    expect(verification!.evidence).toBe("read 2");
    // Fix-up rounds are off: looked at before the only verification.
    const off = loop(0, [], true);
    await off.verifier.verifyUntilDone("c", "/p", "run", { checks: [] } as never, first);
    expect(off.order).toEqual(["compare", "verify", "say not verified"]);
    // Nothing taken back: one verification.
    const kept = loop(3, [[]], false);
    await kept.verifier.verifyUntilDone("c", "/p", "run", { checks: [] } as never, first);
    expect(kept.order).toEqual(["verify", "compare"]);
  });
});

describe("what the user is told about a draft taken back because the tests failed with it", () => {
  const aside = { path: "tomlkit/parser.py", status: "rejected", setAside: "tests_failed" } as const;

  it("says why in the chat, and not that the task failed", () => {
    const entry = eventToEntry({ time: "", runId: "r", taskId: "f2", type: "drafts_set_aside", message: "tomlkit/parser.py", data: { files: ["tomlkit/parser.py"], why: "tests_failed" } }, []);
    expect(entry).toMatchObject({ tag: "set aside", tone: "warning" });
    expect(entry!.text).toMatch(/^My draft of tomlkit\/parser\.py was set aside, because the project's tests failed with it in ways they do not fail without, and no fix-up round was left to repair it\. Nothing was written/);
    expect(entry!.text).not.toMatch(/my task failed/);
  });

  it("says so above a final reply that describes the change", () => {
    const out = withRejectedNotice("- tomlkit/parser.py: clearer errors", [aside]);
    expect(out).toMatch(/^The draft of `tomlkit\/parser\.py` was set aside because the project's tests failed with it, so it is not in your project/);
    expect(withNoChangeNotice("I updated parser.py.", [aside])).toMatch(/\(what was drafted was set aside when the project's tests failed with it\)/);
    expect(withNoChangeNotice("I updated parser.py.", [aside, { status: "rejected", setAside: "task_failed" }])).toMatch(/\(what was drafted was set aside when its task failed, or when the project's tests failed with it\)/);
  });

  it("counts it apart in the run summary, the final reply's facts and a document's facts", () => {
    const run = { tasks: [], changes: [{ path: "ANALYSIS.md", taskId: "a", original: null, proposed: "x\n", status: "pending" }, { path: "tomlkit/parser.py", taskId: "f2", original: "a\n", proposed: "b\n", status: "rejected", setAside: "tests_failed" }] } as unknown as Run;
    const text = describeOutcome(run, { done: [], failed: [], blocked: [] });
    expect(text).toMatch(/1 draft\(s\) were set aside because the project's tests failed with them, and are not part of this\./);
    expect(text).not.toMatch(/of a task that failed/);
    const input = { question: "q", request: "r", tasks: [], drafts: { pending: ["ANALYSIS.md"], accepted: [], rejected: [], setAside: [], testsFailed: ["tomlkit/parser.py"] } };
    expect(buildRunSummaryMessages(input, 8192)[1]!.content).toMatch(/Drafts set aside because the project's tests failed with them and no fix-up round was left \(not in the project, and not waiting for review; that work was not done\): tomlkit\/parser\.py/);
    const facts = measureRun(run, []);
    expect(facts.setAside).toEqual([]);
    expect(facts.testsFailed).toEqual(["tomlkit/parser.py"]);
    expect(runFactsText(facts)).toMatch(/Drafts taken back because the project's tests failed with them \(not in the project; that work was not done\): tomlkit\/parser\.py/);
  });
});
