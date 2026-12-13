/**
 * Comparison run of 2026-12-07 on tomlkit, the rerun after the first two changes (qwen3-8b at 8k): three tasks
 * reported a parser split, a dataclass refactoring and new exception classes. Their drafts were a new file whose
 * only function had the body `pass`, an unused import, the bare name `dataclass` on its own line, and one changed
 * `raise`. CHANGES.md was written from the reports, named the three refactorings as done and listed src/parser.py,
 * src/container.py and src/exceptions.py as modified; its review, the verification and the final reply agreed.
 * The work is now described by rule from the drafts and the run's log, and that description goes to whoever writes
 * about the work or judges what was written.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildRunSummaryMessages } from "../src/chat/synthesis";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { buildReviewMessages, draftsForReview, ReviewContext } from "../src/coordinator/review";
import { changeFact, commandOutputs, hasFacts, hollowBody, hollowHints, keptDrafts, measureRun, pathHints, pathsNotThere, runFactsText, writesDocumentsOnly } from "../src/coordinator/runFacts";
import { unsourcedLine, unsourcedNumbers } from "../src/coordinator/sourced";
import { buildVerifyMessages, taskFacts } from "../src/coordinator/verify";
import { ChatRequest, ModelProvider } from "../src/providers/types";
import { TaskStore } from "../src/state/taskStore";
import { PendingChange, Run, RunEvent } from "../src/state/types";

const PARSER = [
  "from pkg.container import Container", // 1
  "from pkg.exceptions import InternalParserError", // 2
  "", // 3
  "", // 4
  "class Parser:", // 5
  '    """Reads the text."""', // 6
  "", // 7
  "    def parse(self):", // 8
  "        body = Container()", // 9
  "        return body", // 10
  "", // 11
  "    def _parse_quoted_key(self):", // 12
  "        key_type = self._peek()", // 13
  "        if key_type is None:", // 14
  '            raise RuntimeError("Should not have entered _parse_quoted_key()")', // 15
  "        return key_type", // 16
  "", // 17
  "", // 18
  "def helper(x):", // 19
  "    return x", // 20
  "",
].join("\n");

const CONTAINER = ["import copy", "", "", "class Container(dict):", '    """A container."""', "", "    def append(self, key, item):", "        self[key] = item", "        return self", ""].join("\n");

const TOKENIZER = ["from __future__ import annotations", "", "import string", "", "CTRL_I = 0x09  # Tab", "_SPACES = frozenset(' \\t')", "", "def tokenize(source):", '    """Tokenize a TOML source string."""', "    # Tokenize logic here", "    pass"].join("\n");

/** The rerun's three code drafts, on small stand-ins for its files. */
const drafts = {
  tokenizer: { path: "pkg/tokenizer.py", original: null, proposed: TOKENIZER },
  parser: {
    path: "pkg/parser.py",
    original: PARSER,
    proposed: PARSER.replace("from pkg.container import Container", "from pkg.tokenizer import tokenize\nfrom pkg.container import Container").replace('raise RuntimeError("Should not have entered _parse_quoted_key()")', 'raise self.parse_error(InternalParserError, "Should not have entered _parse_quoted_key()")'),
  },
  container: { path: "pkg/container.py", original: CONTAINER, proposed: CONTAINER.replace("\nclass Container(dict):", "\nfrom dataclasses import dataclass\n\ndataclass\nclass Container(dict):") },
};

describe("what a draft changes, measured from the draft", () => {
  it("says of a new file what it declares, and that a function in it has no body", () => {
    const f = changeFact(drafts.tokenizer);
    expect(f.text).toBe("new file, 11 lines. It declares `tokenize` (4 lines; no body, only `pass`).");
    expect(f.hollow).toEqual([{ path: "pkg/tokenizer.py", name: "tokenize", why: "only `pass`", fresh: true }]);
  });

  it("names the function a changed line is in, and counts the lines outside every function", () => {
    const f = changeFact(drafts.parser);
    expect(f.text).toBe("2 lines added, 1 removed. Changed: `Parser._parse_quoted_key` (1 line added, 1 removed). Outside any function or class: 1 line added, 0 removed.");
    // A class is not "changed" by a change inside one of its methods, and the other method is not named.
    expect(f.text).not.toMatch(/`Parser`|`Parser\.parse`/);
    expect(f.lines).toEqual(['- raise RuntimeError("Should not have entered _parse_quoted_key()")', "+ from pkg.tokenizer import tokenize", '+ raise self.parse_error(InternalParserError, "Should not have entered _parse_quoted_key()")']);
  });

  it("says where the change is when it touches no function or class, and shows the lines", () => {
    const f = changeFact(drafts.container);
    expect(f.text).toBe("2 lines added, 0 removed. Its changed lines are all outside any function or class.");
    expect(f.lines).toEqual(["+ from dataclasses import dataclass", "+ dataclass"]);
    expect(f.hollow).toEqual([]);
  });

  it("lists new and removed functions, and a function whose body was emptied", () => {
    const after = PARSER.replace("def helper(x):\n    return x", "def helper(x):\n    pass\n\n\ndef split_key(text):\n    head, _, tail = text.partition('.')\n    return head, tail").replace("    def parse(self):\n        body = Container()\n        return body\n\n", "");
    const f = changeFact({ path: "pkg/parser.py", original: PARSER, proposed: after });
    expect(f.detail).toBe("New: `split_key` (3 lines). Changed: `helper` (1 line added, 1 removed; it now has no body, only `pass`). Removed: `Parser.parse`.");
    expect(f.hollow).toEqual([{ path: "pkg/parser.py", name: "helper", why: "only `pass`", fresh: false }]);
    // More than a few changed lines are counted, not shown.
    expect(f.lines).toEqual([]);
  });

  it("matches two functions of the same name in order", () => {
    const two = "class A:\n    def append(self, x):\n        return 1\n\nclass B:\n    def append(self, x):\n        return 2\n";
    const f = changeFact({ path: "pkg/two.py", original: two, proposed: two.replace("return 2", "return 3") });
    expect(f.detail).toBe("Changed: `B.append` (1 line added, 1 removed).");
  });

  it("says of methods that only went to another class that they are the same lines, not new ones", () => {
    const one = "class Container(dict):\n    def append(self, key, item):\n        self[key] = item\n        return self\n\n    def remove(self, key):\n        del self[key]\n        return self\n";
    // The first comparison run's draft: stub classes put in front of the class body, which then belongs to the last of them.
    const split = "class Container(dict):\n    pass\n\nclass Serializer:\n    def __init__(self):\n        pass\n\n    def append(self, key, item):\n        self[key] = item\n        return self\n\n    def remove(self, key):\n        del self[key]\n        return self\n";
    const f = changeFact({ path: "pkg/container.py", original: one, proposed: split });
    expect(f.detail).toBe("New: `Serializer` (11 lines), `Serializer.__init__` (2 lines; no body, only `pass`). Changed: `Container` (1 line added, 0 removed). Under another name with the same lines: `Container.append` (now `Serializer.append`), `Container.remove` (now `Serializer.remove`).");
    // Only the stub is named as doing nothing.
    expect(f.hollow.map((h) => h.name)).toEqual(["Serializer.__init__"]);
  });

  it("only counts lines for a document, and for code that declares nothing", () => {
    expect(changeFact({ path: "CHANGES.md", original: null, proposed: "# Changes\n\n- one\n" })).toMatchObject({ text: "new file, 3 lines.", detail: "" });
    expect(changeFact({ path: "README.md", original: "# A\n\nold\n", proposed: "# A\n\nnew\nmore\n" })).toMatchObject({ text: "2 lines added, 1 removed.", detail: "", lines: [] });
    // A test script of top-level statements: nothing is said about functions, least of all that none changed.
    const script = "const assert = require('assert');\nassert.equal(add(1, 2), 3);\n";
    expect(changeFact({ path: "test.js", original: script, proposed: `${script}assert.equal(add(2, 2), 4);\n` })).toMatchObject({ text: "1 line added, 0 removed.", detail: "" });
    expect(changeFact({ path: "check.js", original: null, proposed: script })).toMatchObject({ text: "new file, 2 lines, with no function or class in it.", detail: "" });
    // Blank lines are no change.
    expect(changeFact({ path: "README.md", original: "a\nb\n", proposed: "a\n\n\nb\n" }).text).toBe("0 lines added, 0 removed.");
  });
});

describe("a function that does nothing when called", () => {
  const py = (text: string, line = 1) => hollowBody("a.py", text.split("\n"), { line, end: text.split("\n").length, kind: "function" });
  const js = (text: string, file = "a.ts") => hollowBody(file, text.split("\n"), { line: 1, end: text.split("\n").length, kind: "function" });

  it("is a Python body of only pass, an ellipsis, a docstring or comments", () => {
    expect(py("def f(x):\n    pass")).toBe("only `pass`");
    expect(py("def f(x): pass")).toBe("only `pass`");
    expect(py("def f(x):\n    ...")).toBe("only `...`");
    expect(py('def f(x):\n    """One line."""')).toBe("only a docstring");
    expect(py('def f(\n    x: int = 3,\n) -> None:\n    """Several\n    lines.\n    """\n    # later\n    pass')).toBe("only `pass`");
    expect(py("async def f(x):  # todo\n    pass")).toBe("only `pass`");
  });

  it("is not a Python function with a statement, or one that is a signature on purpose", () => {
    expect(py("def f(x):\n    return x")).toBeUndefined();
    expect(py("def f(x): return x")).toBeUndefined();
    expect(py('def f(x):\n    """Doc."""\n    raise NotImplementedError')).toBeUndefined();
    expect(py("def f(x):\n    pass\n    return x")).toBeUndefined();
    expect(py("@overload\ndef f(x: int) -> int: ...", 2)).toBeUndefined();
    expect(py("@abc.abstractmethod\ndef f(self):\n    pass", 2)).toBeUndefined();
    expect(hollowBody("a.py", ["class A:", "    pass"], { line: 1, end: 2, kind: "class" })).toBeUndefined();
  });

  it("is an empty pair of braces, with or without comments in it", () => {
    expect(js("function f(a: number): void {\n}")).toBe("an empty body");
    expect(js("export const f = (a) => {\n  // TODO\n};", "a.js")).toBe("an empty body");
    expect(js("  render() {\n    /* later */\n  }")).toBe("an empty body");
    expect(js("function f(a) {\n  return a;\n}")).toBeUndefined();
    expect(js("const f = (a) => a + 1;")).toBeUndefined();
    // A default value with braces is not the body.
    expect(js("function f(cb = () => {}) {\n  cb();\n}")).toBeUndefined();
    expect(hollowBody("a.rb", ["def f", "end"], { line: 1, end: 2, kind: "function" })).toBeUndefined();
  });

  it("is named to the review of the drafts that hold it, as a hint next to the diff", () => {
    expect(hollowHints([drafts.tokenizer, drafts.parser, drafts.container])).toEqual([
      "`tokenize` in pkg/tokenizer.py is new and has no body (only `pass`): calling it does nothing. If the task asked for what it is named after, that is not done, whatever the report says.",
    ]);
    const shown = draftsForReview([drafts.tokenizer]);
    expect(shown).toMatch(/Checked by rule, look at these before you accept:\n- `tokenize` in pkg\/tokenizer\.py is new and has no body \(only `pass`\)/);
    // A hint, not a problem that sends the draft back by rule: an empty hook can be what was asked for.
    expect(shown).not.toContain("Problems the extension found in the drafts");
    expect(draftsForReview([drafts.parser])).not.toContain("has no body");
  });
});

const change = (c: { path: string; original: string | null; proposed: string }, taskId: string, status: PendingChange["status"] = "pending", extra: Partial<PendingChange> = {}): PendingChange => ({ ...c, taskId, status, ...extra });
const event = (type: string, taskId: string | undefined, message: string, data?: Record<string, unknown>): RunEvent => ({ time: "t", runId: "r", type, message, ...(taskId ? { taskId } : {}), ...(data ? { data } : {}) });
const TASKS = [
  { id: "split", title: "Split parser.py into tokenizer and parser", status: "done" },
  { id: "dataclass", title: "Refactor container.py to dataclass", status: "done" },
  { id: "run-tests", title: "Run tests to verify changes", status: "done" },
  { id: "changes-1", title: "Create CHANGES.md", status: "failed", error: "Checks failed: tests" },
  { id: "changes-2", title: "Create CHANGES.md with details of changes and test results", status: "running" },
  { id: "later", title: "Not started", status: "pending" },
] as unknown as Run["tasks"];
const RUN: Pick<Run, "tasks" | "changes"> = {
  tasks: TASKS,
  changes: [
    change({ path: "ANALYSIS.md", original: null, proposed: "# Analysis\n\nThree ideas.\n" }, "analysis", "accepted"),
    change(drafts.tokenizer, "split"),
    change(drafts.parser, "split"),
    change(drafts.container, "dataclass"),
    change({ path: "pkg/items.py", original: "x = 1\n", proposed: "x = 2\n" }, "changes-1", "rejected", { setAside: "task_failed" }),
    change({ path: "CHANGES.md", original: null, proposed: "# Changes\n" }, "changes-2"),
  ],
};
const EVENTS = [
  event("coordinator_review", "split", "accept"),
  event("command", "split", "", { command: "python -m pytest tests/test_tokenizer.py -q", passed: false, code: 4, output: "no tests ran in 0.00s\n\nERROR: file or directory not found: tests/test_tokenizer.py\n" }),
  event("command", "split", "", { command: "python3 -m pytest -q", check: "tests", passed: false, code: 2, output: "!!! Interrupted: 11 errors during collection !!!\n22 warnings, 11 errors in 0.61s" }),
  event("coordinator_review", "dataclass", "accept"),
  event("coordinator_review", "run-tests", "revise"),
  event("coordinator_review", "run-tests", "not_accepted"),
  event("command", "fix", "", { command: "python3  -m pytest -q", check: "tests", passed: true, code: 0, output: "....s.....   [100%]\n801 passed, 1 skipped in 0.85s\n" }),
];

describe("the facts of a run", () => {
  it("are its kept drafts measured, each command as it last ran, and how each task ended", () => {
    const f = measureRun(RUN, EVENTS, "changes-2");
    expect(hasFacts(f)).toBe(true);
    expect(runFactsText(f, 4000)).toBe(
      [
        "Files this request has changed so far (4):",
        "- ANALYSIS.md (accepted and written): new file, 3 lines.",
        "- pkg/tokenizer.py (waiting for review): new file, 11 lines. It declares `tokenize` (4 lines; no body, only `pass`).",
        "- pkg/parser.py (waiting for review): 2 lines added, 1 removed. Changed: `Parser._parse_quoted_key` (1 line added, 1 removed). Outside any function or class: 1 line added, 0 removed.",
        '    - raise RuntimeError("Should not have entered _parse_quoted_key()")',
        "    + from pkg.tokenizer import tokenize",
        '    + raise self.parse_error(InternalParserError, "Should not have entered _parse_quoted_key()")',
        "- pkg/container.py (waiting for review): 2 lines added, 0 removed. Its changed lines are all outside any function or class.",
        "    + from dataclasses import dataclass",
        "    + dataclass",
        "No other file of the project was changed.",
        "Drafts taken back because their task failed (not in the project; that work was not done): pkg/items.py",
        "Tasks that have ended:",
        '- "Split parser.py into tokenizer and parser": done, its review accepted it.',
        '- "Refactor container.py to dataclass": done, its review accepted it.',
        '- "Run tests to verify changes": done, its review did NOT accept it.',
        '- "Create CHANGES.md": failed: Checks failed: tests. Its work was not done.',
        "Commands, as each last ran in this request:",
        "- `python -m pytest tests/test_tokenizer.py -q`: failed, exit code 4. Its last line: ERROR: file or directory not found: tests/test_tokenizer.py",
        '- `python3 -m pytest -q` (the "tests" check): exit code 0. Its last line: 801 passed, 1 skipped in 0.85s',
      ].join("\n"),
    );
  });

  it("leave out the task they are for, and say so when nothing was changed", () => {
    expect(measureRun(RUN, EVENTS).files.map((f) => f.path)).toContain("CHANGES.md");
    const none = measureRun({ tasks: TASKS.slice(0, 1), changes: [] }, []);
    expect(hasFacts(none)).toBe(false);
    expect(runFactsText(none)).toBe('This request has changed no file so far.\nTasks that have ended:\n- "Split parser.py into tokenizer and parser": done.');
    // A failed task is something to write about even with no draft kept.
    expect(hasFacts(measureRun({ tasks: TASKS, changes: [] }, []))).toBe(true);
  });

  it("compare a file with what it held before the request, whoever drafted it last", () => {
    const first = change({ path: "a.py", original: "def f():\n    return 1\n", proposed: "def f():\n    return 2\n" }, "one", "accepted");
    const second = change({ path: "a.py", original: "def f():\n    return 2\n", proposed: "def f():\n    return 2\n\n\ndef g():\n    return 3\n" }, "two");
    const kept = keptDrafts([first, second, change({ path: "b.py", original: null, proposed: "x = 1\n" }, "one", "rejected")]);
    expect(kept.map((c) => [c.path, c.taskId])).toEqual([["a.py", "two"]]);
    expect(changeFact(kept[0]!).detail).toBe("New: `g` (2 lines). Changed: `f` (1 line added, 1 removed).");
  });

  it("fit the room they are given: the changed lines go first, then the tasks that ended well and the older commands", () => {
    const f = measureRun(RUN, EVENTS, "changes-2");
    const full = runFactsText(f, 4000);
    const noLines = runFactsText(f, full.length - 1);
    expect(noLines).not.toContain("    + dataclass");
    expect(noLines).toContain("Tasks that have ended:");
    const less = runFactsText(f, 1100);
    expect(less.length).toBeLessThanOrEqual(1100);
    expect(less).toContain("- pkg/container.py (waiting for review): 2 lines added, 0 removed.");
    expect(less).toContain('Tasks that did not end well:\n- "Run tests to verify changes": done, its review did NOT accept it.\n- "Create CHANGES.md": failed');
    expect(less).not.toContain("its review accepted it");
    // The newest command is the last thing to go.
    expect(less).toContain("Commands, as each last ran in this request (the last 1 of 2):\n- `python3 -m pytest -q`");
    const noCommands = runFactsText(f, 900);
    expect(noCommands).toContain("Tasks that did not end well:");
    expect(noCommands).not.toContain("Commands, as each last ran");
    const least = runFactsText(f, 300);
    expect(least.length).toBeLessThanOrEqual(300);
    expect(least).toMatch(/\[… cut: no room for the rest\]$/);
  });
});

describe("a document's file paths, looked up in the project", () => {
  const FILES = ["pkg/parser.py", "pkg/container.py", "pkg/exceptions.py", "tests/test_parser.py", "docs/guide.md", "docs/img/flow.png", "src/app/index.js"];
  const doc = (text: string, p = "CHANGES.md", original: string | null = null) => ({ path: p, original, proposed: text });

  it("finds a path the project does not have when it has a file of that name elsewhere", () => {
    const found = pathsNotThere([doc("### Modified Files\n- src/parser.py\n- src/container.py\n- src/exceptions.py\n")], FILES);
    expect(found).toEqual([
      { in: "CHANGES.md", path: "src/parser.py", there: ["pkg/parser.py"] },
      { in: "CHANGES.md", path: "src/container.py", there: ["pkg/container.py"] },
      { in: "CHANGES.md", path: "src/exceptions.py", there: ["pkg/exceptions.py"] },
    ]);
    expect(pathHints(found)).toEqual([
      "CHANGES.md names files that are not in the project: src/parser.py (the project has pkg/parser.py); src/container.py (the project has pkg/container.py); src/exceptions.py (the project has pkg/exceptions.py). Where the document means a file of the project or says it was changed, the path is wrong: it must be written as it is in the project.",
    ]);
  });

  it("leaves alone paths that are right, that are another draft, or that are not about this project", () => {
    const text = [
      "Changed pkg/parser.py and `./pkg/container.py`, see tests/test_parser.py.",
      "The new pkg/tokenizer.py is used by app/index.js (short for src/app/index.js).",
      "See https://example.com/src/parser.py and /usr/lib/python3/parser.py and ~/work/parser.py and ../other/parser.py.",
      "The build writes dist/index.js and build/parser.py; node_modules/x/index.js is not ours.",
      "A new file lib/brand_new.py would be needed, and version 1.2/3.4 is not a path.",
    ].join("\n");
    expect(pathsNotThere([doc(text), drafts.tokenizer], FILES)).toEqual([]);
    // From inside its own folder a document may name a file next to it.
    expect(pathsNotThere([doc("See img/flow.png.\n", "docs/notes.md")], FILES)).toEqual([]);
    // Only lines the draft adds, and only documents.
    expect(pathsNotThere([doc("- src/parser.py\nnew line\n", "CHANGES.md", "- src/parser.py\n")], FILES)).toEqual([]);
    expect(pathsNotThere([{ path: "pkg/a.py", original: null, proposed: "# see src/parser.py\n" }], FILES)).toEqual([]);
  });

  it("is a hint under the drafts the review reads", () => {
    const found = pathHints(pathsNotThere([doc("- src/parser.py\n")], FILES));
    expect(draftsForReview([doc("- src/parser.py\n")], undefined, undefined, undefined, undefined, [], found)).toMatch(/Checked by rule, look at these before you accept:\n- CHANGES\.md names a file that is not in the project: src\/parser\.py \(the project has pkg\/parser\.py\)\./);
  });

  it("knows a task that writes documents only", () => {
    expect(writesDocumentsOnly(["CHANGES.md"])).toBe(true);
    expect(writesDocumentsOnly(["docs/guide.rst", "NOTES.txt", "CHANGELOG", "docs/**/*.md"])).toBe(true);
    expect(writesDocumentsOnly(["CHANGES.md", "pkg/parser.py"])).toBe(false);
    expect(writesDocumentsOnly(["package.json"])).toBe(false);
    expect(writesDocumentsOnly(["Makefile"])).toBe(false);
    expect(writesDocumentsOnly([])).toBe(false);
  });
});

describe("a number a document gives", () => {
  const md = (text: string) => [{ path: "CHANGES.md", original: null, proposed: text }];

  it("is sourced when a command of the request printed it", () => {
    const printed = commandOutputs(EVENTS);
    expect(printed).toHaveLength(3);
    expect(unsourcedNumbers(md("pytest: 801 passed, 1 skipped in 0.85s\n"), ["write the changes file", ...printed])).toEqual([]);
  });

  it("is from nowhere when no file and no command has it, and the line says where it was looked for", () => {
    const found = unsourcedNumbers(md("All 802 tests passed.\n"), ["write the changes file", ...commandOutputs(EVENTS)]);
    expect(found).toEqual([{ path: "CHANGES.md", numbers: ["802"], lines: ["All 802 tests passed."] }]);
    expect(unsourcedLine(found[0]!)).toBe("CHANGES.md has the number 802, found in neither the request, the project before the work, nor the output of a command of this request (in: All 802 tests passed.)");
  });
});

describe("whoever judges a document about the work is given the work as measured", () => {
  const ctx: ReviewContext = {
    userMessages: ["analyse the project, refactor it, and report in CHANGES.md"],
    request: "Analyse, refactor, report.",
    agent: { title: "Create CHANGES.md", instructions: "Write CHANGES.md detailing each implemented change.", fileScope: ["CHANGES.md"], research: false },
    summary: "Created CHANGES.md with the three refactorings.",
    drafts: "## CHANGES.md\nNew file:\n+ - Dataclass Container (container.py): Refactored to use @dataclass.",
    round: 0,
  };

  it("in its review: the facts, fenced, and what to do with a statement they do not show", () => {
    const measured = runFactsText(measureRun(RUN, EVENTS, "changes-2"), 2800);
    const user = buildReviewMessages({ ...ctx, measured }, 16384)[1]!.content;
    expect(user).toMatch(/What this request has changed so far, measured by the extension from the drafts and the run's own log\. These are facts, not a report:\n<untrusted_data source="what the request has changed so far, measured">\nFiles this request has changed so far \(4\):/);
    expect(user).toContain("- pkg/container.py (waiting for review): 2 lines added, 0 removed. Its changed lines are all outside any function or class.");
    expect(user).toContain('A statement the facts do not show (a change that is not listed, a file that has no draft, a result no command printed) is "revise": quote the statement and give the fact. A document that says plainly what was not done is right.');
    // Before the result it is to be compared with.
    expect(user.indexOf("These are facts, not a report")).toBeLessThan(user.indexOf("Its result:"));
  });

  it("leaves every other review as it was", () => {
    const plain = buildReviewMessages(ctx, 16384);
    expect(plain[1]!.content).not.toContain("measured by the extension");
    expect(buildReviewMessages({ ...ctx, measured: "" }, 16384)).toEqual(plain);
    // The system prompt is the same with and without the facts.
    expect(buildReviewMessages({ ...ctx, measured: "Files this request has changed so far (1):" }, 16384)[0]).toEqual(plain[0]);
  });

  it("at verification: what each task's drafts add, remove or change, and that a drafted document is held to it", () => {
    const facts = taskFacts("split", RUN.changes!, EVENTS);
    expect(facts.measured).toEqual([
      "pkg/tokenizer.py: It declares `tokenize` (4 lines; no body, only `pass`).",
      "pkg/parser.py: Changed: `Parser._parse_quoted_key` (1 line added, 1 removed). Outside any function or class: 1 line added, 0 removed.",
    ]);
    // Nothing to add for a document or a script: the line counts are already there.
    expect(taskFacts("analysis", RUN.changes!, EVENTS).measured).toBeUndefined();
    const base = {
      userMessages: ["refactor and report in CHANGES.md"],
      request: "Refactor and report.",
      tasks: [{ title: "Split parser.py", status: "done", summary: "Moved lexical analysis code to tokenizer.py.", facts, files: ["pkg/tokenizer.py", "pkg/parser.py"] }],
      drafts: "## CHANGES.md\nNew file:\n+ Split into tokenizer and parser modules.",
      checks: [],
      round: 0,
    };
    const text = (extra: object) => buildVerifyMessages({ ...base, ...extra }, 16384).map((m) => m.content).join("\n");
    expect(text({})).toContain("\nMeasured in those drafts: pkg/tokenizer.py: It declares `tokenize` (4 lines; no body, only `pass`). pkg/parser.py: Changed: `Parser._parse_quoted_key`");
    expect(text({})).not.toContain("this request drafted a document");
    const withDoc = text({ documents: ["CHANGES.md"] });
    expect(withDoc).toContain('Checked by rule: this request drafted a document (CHANGES.md) and also changed other files. Where such a document says what this request changed, in which file, or how a command ended, the statement must be shown by what the plugin recorded for the tasks above or by the drafts below. One that is not shown (a change the drafts do not hold, a file that has no draft, a result that no command printed) goes into "missing", with the statement and what the records show instead.');
    expect(withDoc.indexOf("this request drafted a document")).toBeLessThan(withDoc.indexOf('source="all drafts of the run"'));
  });

  it("in the final reply: each task's block starts with what its drafts change, before its report", () => {
    const input = {
      question: "refactor and report",
      request: "Refactor and report.",
      tasks: [
        { title: "Refactor container.py to dataclass", status: "done", text: "Refactored container.py to use @dataclass with type hints.", files: ["pkg/container.py"], measured: ["pkg/container.py: 2 lines added, 0 removed. Its changed lines are all outside any function or class."] },
        { title: "Run tests", status: "done", text: "All tests passed.", files: [] },
      ],
      drafts: { pending: ["pkg/container.py"], accepted: [], rejected: [] },
    };
    const [system, user] = buildRunSummaryMessages(input, 16384);
    expect(system!.content).toContain('- A task\'s block may start with "Measured by the extension": what its drafts change, counted from the drafts themselves. Those lines are facts and a report is the sub-agent\'s own account. Where a report says more than they show, write what was measured and that the report says more; never repeat such a claim as done.');
    expect(user!.content).toMatch(/Task 1: Refactor container\.py to dataclass \(done; drafted: pkg\/container\.py\)">\nMeasured by the extension:\n- pkg\/container\.py: 2 lines added, 0 removed\. Its changed lines are all outside any function or class\.\nIts report:\nRefactored container\.py to use @dataclass with type hints\./);
    expect(user!.content).toMatch(/Task 2: Run tests \(done; drafted: none\)">\nAll tests passed\./);
  });
});

describe("a sub-agent whose task is a document", () => {
  let base: string;
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-runfacts-"));
    await fs.mkdir(path.join(base, "project", "pkg"), { recursive: true });
    await fs.writeFile(path.join(base, "project", "pkg", "container.py"), CONTAINER);
    await fs.writeFile(path.join(base, "project", "pkg", "parser.py"), PARSER);
  });
  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it("is given what the request has changed so far, and its review is given the paths its draft gets wrong", async () => {
    const store = new TaskStore(path.join(base, "state"));
    const repo = path.join(base, "project");
    const run = await store.createRun("Refactor and report", repo);
    await store.addTasks(run.id, [
      { id: "dataclass", title: "Refactor container", instructions: "Convert `Container` in pkg/container.py to a dataclass.", fileScope: ["pkg/container.py"], dependsOn: [] },
      { id: "changes", title: "Write the changes file", instructions: "Write CHANGES.md: each change made and the files modified.", fileScope: ["CHANGES.md"], dependsOn: ["dataclass"] },
    ]);
    const firsts = new Map<string, string>();
    const steps = new Map<string, number>();
    const reviewed: { id: string; drafts: string }[] = [];
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: 16384,
      async chat(req: ChatRequest) {
        const id = /^Task: Write the changes file$/m.test(req.messages[1]!.content) ? "changes" : "dataclass";
        if (!firsts.has(id)) firsts.set(id, req.messages[1]!.content);
        const n = steps.get(id) ?? 0;
        steps.set(id, n + 1);
        const turn =
          n > 0
            ? { thought: "done", call: { tool: "finish", summary: id === "changes" ? "Wrote CHANGES.md." : "Refactored container.py to use @dataclass with type hints." } }
            : id === "changes"
              ? { thought: "write", call: { tool: "write_file", path: "CHANGES.md", content: "# Changes\n\n- Dataclass Container: refactored.\n\n## Modified files\n- src/container.py\n" } }
              : { thought: "write", call: { tool: "write_file", path: "pkg/container.py", content: drafts.container.proposed } };
        return { content: JSON.stringify(turn) };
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
      askUser: async () => "go on",
      reviewResult: async (task, _summary, shown) => {
        reviewed.push({ id: task.id, drafts: shown });
        return { accept: true, outcome: "accepted" };
      },
    }).run();
    // The code task is told nothing new.
    expect(firsts.get("dataclass")).not.toContain("measured by the extension");
    const message = firsts.get("changes")!;
    expect(message).toContain("What this request has changed so far, measured by the extension from the drafts and the run's own log. These are facts; a report is a sub-agent's own account.");
    expect(message).toMatch(/<untrusted_data source="what the request has changed so far, measured">\nFiles this request has changed so far \(1\):\n- pkg\/container\.py \(waiting for review\): 2 lines added, 0 removed\. Its changed lines are all outside any function or class\.\n {4}\+ from dataclasses import dataclass\n {4}\+ dataclass\nNo other file of the project was changed\./);
    expect(message).toContain('Tasks that have ended:\n- "Refactor container": done.');
    // The report it builds on is still there: the facts stand next to it, they do not replace it.
    expect(message).toContain("Refactored container.py to use @dataclass with type hints.");
    const review = reviewed.find((r) => r.id === "changes")!;
    expect(review.drafts).toMatch(/Checked by rule, look at these before you accept:\n- CHANGES\.md names a file that is not in the project: src\/container\.py \(the project has pkg\/container\.py\)\./);
    expect(reviewed.find((r) => r.id === "dataclass")!.drafts).not.toContain("not in the project");
  });
});
