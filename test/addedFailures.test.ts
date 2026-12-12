/**
 * Comparison run of 2026-12-07 (analyse and refactor tomlkit, qwen3-8b at 8k): a sub-agent's own `mypy tomlkit`
 * went from 10 errors to 53 with its draft. None of mypy's lines counted as a failure line, so the command "failed
 * before too", the report said the tests passed, and the review accepted the draft.
 */
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { failedBefore, failureLines, splitFailures } from "../src/checks/failures";
import { runCheck } from "../src/checks/runner";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { AddedFailures, addedFailuresFeedback } from "../src/coordinator/review";
import { ModelProvider } from "../src/providers/types";
import { TaskStore } from "../src/state/taskStore";
import { CheckerRecord } from "../src/chat/survey";

const MYPY_BEFORE = `pkg/types.py:12: error: Incompatible types in assignment (expression has type "str", variable has type "int")  [assignment]
pkg/types.py:12: note: See https://mypy.readthedocs.io/en/stable/common_issues.html
pkg/items.py:40: error: Missing return statement  [return]
Found 2 errors in 2 files (checked 14 source files)`;
// The draft added three lines above line 12 and two new errors.
const MYPY_AFTER = `pkg/types.py:9: error: Name "_CustomDict" is not defined  [name-defined]
pkg/types.py:15: error: Incompatible types in assignment (expression has type "str", variable has type "int")  [assignment]
pkg/types.py:15: note: See https://mypy.readthedocs.io/en/stable/common_issues.html
pkg/types.py:20: error: Missing return statement  [return]
pkg/items.py:40: error: Missing return statement  [return]
Found 4 errors in 2 files (checked 14 source files)`;

describe("findings of linters, type checkers and compilers are failure lines", () => {
  it("counts each finding that points at a place in a file, and leaves notes and summaries out", () => {
    expect(failureLines(MYPY_BEFORE)).toEqual([
      'pkg/types.py:12: error: Incompatible types in assignment (expression has type "str", variable has type "int") [assignment]',
      "pkg/items.py:40: error: Missing return statement [return]",
    ]);
  });
  it("knows the forms of other tools", () => {
    for (const line of [
      "src/a.ts(12,5): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
      "src/a.ts:12:5 - error TS2345: Argument of type 'string' is not assignable.",
      "pkg/a.py:3:1: F401 `os` imported but unused",
      "pkg/a.py:3:80: E501 line too long (120 > 79 characters)",
      "main.c:10:5: error: use of undeclared identifier 'x'",
      "./cmd/main.go:12:2: unreachable code",
      "error[E0308]: mismatched types",
      "error: could not compile `demo` due to previous error",
      "F401 [*] `os` imported but unused",
      "tests/test_api.py:45: AssertionError",
    ]) {
      expect(failureLines(line), line).toEqual([line]);
    }
    // eslint prints the file above its findings: the same text in two files is two findings.
    const eslint = "/ws/src/a.js\n  12:5  error  'x' is defined but never used  no-unused-vars\n\n/ws/src/b.js\n  3:1  error  'x' is defined but never used  no-unused-vars\n\n✖ 2 problems (2 errors, 0 warnings)";
    expect(splitFailures(eslint, { passed: false, output: "/ws/src/a.js\n  40:5  error  'x' is defined but never used  no-unused-vars\n" }).added).toEqual(["3:1 error 'x' is defined but never used no-unused-vars", "✖ 2 problems (2 errors, 0 warnings)"]);
  });
  it("does not take a stack frame, a time, an address or a bare place for a finding", () => {
    for (const line of ["    at Object.<anonymous> (/ws/src/index.js:12:5)", "2026-12-07T15:00:00: started", "12:34:56: compiling", "127.0.0.1:8080: listening", "/ws/src/index.js:12", " ❯ test/a.test.ts:12:5", "pkg/types.py:12: note: See the docs"]) {
      expect(failureLines(line), line).toEqual([]);
    }
  });
});

describe("two runs of a command are compared by what they report, not where", () => {
  it("calls a finding old when only its line moved, and new when the draft added it", () => {
    expect(failedBefore(MYPY_AFTER, { passed: false, output: MYPY_BEFORE })).toBe("new");
    const split = splitFailures(MYPY_AFTER, { passed: false, output: MYPY_BEFORE });
    expect(split.added).toEqual(['pkg/types.py:9: error: Name "_CustomDict" is not defined [name-defined]', "pkg/types.py:20: error: Missing return statement [return]"]);
    expect(split.before).toHaveLength(2);
    // The same findings three lines further down: nothing new.
    const moved = MYPY_BEFORE.replace(/:12:/g, ":15:").replace(":40:", ":44:");
    expect(failedBefore(moved, { passed: false, output: MYPY_BEFORE })).toBe("before");
    expect(splitFailures(moved, { passed: false, output: MYPY_BEFORE }).added).toEqual([]);
  });
  it("counts findings with the same text: a second one in the same file is new", () => {
    const one = "pkg/a.py:3: error: Missing return statement  [return]";
    const two = `${one}\npkg/a.py:30: error: Missing return statement  [return]`;
    expect(failedBefore(two, { passed: false, output: one })).toBe("new");
    expect(splitFailures(two, { passed: false, output: one })).toEqual({ added: ["pkg/a.py:30: error: Missing return statement [return]"], before: ["pkg/a.py:3: error: Missing return statement [return]"] });
    expect(failedBefore(one, { passed: false, output: two })).toBe("before");
  });
  it("reads the run without the drafts whole, so a failure that scrolled out of its end is still old", () => {
    const old = "pkg/a.py:3: error: Old problem  [misc]";
    const tailOnly = "pkg/z.py:9: error: Last problem  [misc]";
    expect(failedBefore(`${old}\n${tailOnly}`, { passed: false, output: tailOnly })).toBe("new");
    expect(failedBefore(`${old}\n${tailOnly}`, { passed: false, output: tailOnly, compare: `${old}\n${"x\n".repeat(50)}${tailOnly}` })).toBe("before");
  });
});

describe("a sub-agent's own commands, with and without its drafts", () => {
  let base: string;
  let repo: string;
  let store: TaskStore;
  // Prints one finding per line of a.txt that has "bad" in it, the way a linter does, and fails when there is one.
  const LINT = `const lines = require("fs").readFileSync("a.txt", "utf8").split("\\n");
let n = 0;
lines.forEach((l, i) => { if (l.includes("bad")) { n++; console.log("a.txt:" + (i + 1) + ": error: bad word '" + l.trim() + "'"); } });
if (n) { console.log("Found " + n + " errors"); process.exit(1); }
`;
  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), "added-"));
    repo = path.join(base, "project");
    await mkdir(repo);
    await writeFile(path.join(repo, "lint.js"), LINT);
    await writeFile(path.join(repo, "a.txt"), "fine\nbad one\nfine\n");
    await writeFile(path.join(repo, "clean.txt"), "fine\n");
    store = new TaskStore(path.join(base, "state"));
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  type Turn = { thought: string; call: Record<string, unknown> };
  async function runTask(turns: Turn[], opts: { fileScope?: string[]; checkers?: CheckerRecord[] } = {}) {
    const run = await store.createRun("test", repo);
    await store.addTasks(run.id, [{ id: "t", title: "t", instructions: "Change a.txt", fileScope: opts.fileScope ?? ["a.txt", "lint.js"], dependsOn: [] }]);
    if (opts.checkers) await store.setSurvey(run.id, { window: 32768, readers: 0, files: [], measured: [], notes: [], points: [], read: [], unread: [], checkers: opts.checkers });
    const seen: (AddedFailures[] | undefined)[] = [];
    const commands: string[] = [];
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: 32768,
      async chat() {
        const next = turns.shift();
        if (!next) throw new Error("No scripted reply left");
        return { content: JSON.stringify(next) };
      },
    };
    await new Orchestrator({
      store,
      runId: run.id,
      provider,
      workspaceRoot: repo,
      checks: [],
      retryDelayMs: 1,
      maxParallel: 1,
      approveTool: async () => true,
      approveCommand: async (_task, check) => {
        commands.push(check.command);
        return true;
      },
      askUser: async () => "go on",
      reviewResult: async (_task, _summary, _drafts, _signal, _skip, _changes, added) => {
        seen.push(added);
        return { accept: true, outcome: "accepted" };
      },
    }).run();
    return { seen, commands, events: await store.readLog(run.id) };
  }
  const write = (content: string): Turn => ({ thought: "write", call: { tool: "write_file", path: "a.txt", content } });
  const lint: Turn = { thought: "lint", call: { tool: "run_command", command: "node lint.js", reason: "check" } };
  const finish: Turn = { thought: "done", call: { tool: "finish", summary: "Changed a.txt. All checks pass." } };

  it("tells the review which failures the drafts added, counted from two runs", async () => {
    // One line added above the old finding, and two new findings.
    const { seen, commands, events } = await runTask([write("new\nfine\nbad one\nbad two\nbad three\n"), lint, finish]);
    expect(seen).toEqual([[{ command: "node lint.js", added: ["a.txt:4: error: bad word 'bad two'", "a.txt:5: error: bad word 'bad three'"], more: 0, before: 1, passedBefore: false }]]);
    // The two runs of the comparison are asked about once (the sub-agent's own run had its own approval).
    expect(commands).toEqual(["node lint.js"]);
    expect(events.filter((e) => e.type === "added_failures").map((e) => e.data)).toEqual([{ command: "node lint.js", added: 2, before: 1, passedBefore: false }]);
  });
  it("says nothing when the command fails only the way it did before", async () => {
    const { seen } = await runTask([write("new\nfine\nbad one\nfine\n"), lint, finish]);
    expect(seen).toEqual([[]]);
  });
  it("says nothing when the command passes with the drafts as they are at the end", async () => {
    const { seen, commands, events } = await runTask([write("bad one\nbad two\n"), lint, write("fine\n"), finish]);
    expect(seen).toEqual([[]]);
    // Its own latest run had failed, so the command ran once more with the drafts as they are now. It passed, so
    // the run without the drafts was not needed.
    expect(commands).toEqual(["node lint.js"]);
    expect(events.filter((e) => e.type === "added_failures")).toEqual([]);
  });
  it("says so when the command passed without the drafts and fails with them", async () => {
    await writeFile(path.join(repo, "a.txt"), "fine\n");
    const { seen } = await runTask([write("bad one\n"), lint, finish]);
    expect(seen).toEqual([[{ command: "node lint.js", added: ["a.txt:1: error: bad word 'bad one'"], more: 0, before: 0, passedBefore: true }]]);
    expect(addedFailuresFeedback(seen[0]!)).toMatch(/`node lint\.js` passes without your drafts and fails with them\. They are:[\s\S]*a\.txt:1: error: bad word 'bad one'/);
  });
  describe("the project's own checkers, run by the survey", () => {
    // The same kind of linter for a code file. Comparison attempt 13: no step of the run ran mypy or ruff, and the
    // kept drafts took mypy from 10 errors to 48 and ruff from 0 findings to 44.
    const LINT_JS = LINT.replace(/a\.txt/g, "src.js");
    const checker: CheckerRecord = { name: "lint", command: "node lintjs.js", ran: true, passed: false, total: 1, findings: ["src.js:2: error: bad word 'bad one'"] };
    beforeEach(async () => {
      await writeFile(path.join(repo, "lintjs.js"), LINT_JS);
      await writeFile(path.join(repo, "src.js"), "fine\nbad one\n");
      await writeFile(path.join(repo, "notes.md"), "fine\n");
    });
    const writeTo = (file: string, content: string): Turn => ({ thought: "write", call: { tool: "write_file", path: file, content } });

    it("measure every draft of code with and without it, though the sub-agent never ran them", async () => {
      const { seen, commands } = await runTask([writeTo("src.js", "fine\nbad one\nbad two\n"), finish], { fileScope: ["src.js"], checkers: [checker] });
      expect(seen).toEqual([[{ command: "node lintjs.js", added: ["src.js:3: error: bad word 'bad two'"], more: 0, before: 1, passedBefore: false }]]);
      expect(commands).toEqual(["node lintjs.js"]);
    });
    it("say nothing about a draft that adds nothing they report", async () => {
      const { seen } = await runTask([writeTo("src.js", "new\nfine\nbad one\n"), finish], { fileScope: ["src.js"], checkers: [checker] });
      expect(seen).toEqual([[]]);
    });
    it("are not run for a document, nor when they did not run in the survey", async () => {
      const doc = await runTask([writeTo("notes.md", "bad two\n"), finish], { fileScope: ["notes.md"], checkers: [checker] });
      expect(doc.seen).toEqual([[]]);
      expect(doc.commands).toEqual([]);
      const none = await runTask([writeTo("src.js", "bad one\nbad two\n"), finish], { fileScope: ["src.js"], checkers: [{ ...checker, ran: false, why: "not installed" }] });
      expect(none.seen).toEqual([[]]);
      expect(none.commands).toEqual([]);
    });
  });
  it("keeps more than the end of a long output for the comparison, and only the end for the model", async () => {
    await writeFile(path.join(repo, "many.js"), `for (let i = 0; i < 400; i++) console.log("a.txt:" + i + ": error: problem number " + i);\nprocess.exit(1);\n`);
    const res = await runCheck({ name: "many", command: "node many.js" }, repo);
    expect(res.output.length).toBeLessThanOrEqual(4100);
    expect(res.output).not.toContain("problem number 3\n");
    expect(res.compare).toContain("problem number 3\n");
    const short = await runCheck({ name: "lint", command: "node lint.js" }, repo);
    expect(short.compare).toBeUndefined();
  });
});
