/**
 * Comparison attempt 6 (2026-12-08, tomlkit, qwen3-8b at 8k): 25 of 100, no file of the project changed. Three
 * things the run's own records show that a looked-up fact settles:
 * - The one task that was done (tests passing after nine steps) was sent back by its review for adding the very
 *   helper methods the task named, and its draft was set aside when the steps ran out.
 * - The writer of CHANGES.md was given "11 errors" as how the tests last ran: a failed task's own run, on a draft
 *   that was taken back.
 * - Verification called 170 and 194, two functions' lengths as the survey counted them, numbers from nowhere.
 */
import { describe, expect, it } from "vitest";
import { countedBySurvey, surveyRecord } from "../src/chat/survey";
import { calledInDrafts } from "../src/changes/moduleStyle";
import { addedAsAsked, addedAsAskedFact, draftsForReview, untestedHints } from "../src/coordinator/review";
import { measureRun, runFactsText } from "../src/coordinator/runFacts";
import { unsourcedNumbers } from "../src/coordinator/sourced";
import { PendingChange, Run, RunEvent } from "../src/state/types";

const BEFORE = "class Array:\n    def _group_values(self, value):\n        groups = []\n        for item in value:\n            groups.append(item)\n        return groups\n";
const AFTER = "class Array:\n    def _group_values(self, value):\n        groups = []\n        for item in value:\n            groups.append(self._format_value(self._handle_comment(item)))\n        return groups\n\n    def _handle_comment(self, item):\n        return item\n\n    def _format_value(self, item):\n        return item\n";
const TASK = "Split Array._group_values into helpers\nIn tomlkit/items.py, split `Array._group_values` into three helper methods: _handle_comment, _format_value and _handle_whitespace. Keep the behaviour.";

describe("what a task was to add, as a fact for its review", () => {
  const draft = { path: "tomlkit/items.py", original: BEFORE, proposed: AFTER };

  it("names the task's own names that the files did not have and the drafts add", () => {
    // _handle_whitespace is in the task and not in the draft; _group_values and Array were there before.
    expect(addedAsAsked(TASK, [draft])).toEqual(["_handle_comment", "_format_value"]);
    expect(addedAsAsked(TASK, [{ ...draft, proposed: BEFORE.replace("groups = []", "groups = list()") }])).toEqual([]);
    expect(addedAsAsked("Tidy the loop in Array._group_values", [draft])).toEqual([]);
    expect(addedAsAsked(TASK, [])).toEqual([]);
    // A new file: every name of the task that it has is one the task was to add.
    expect(addedAsAsked("Create tomlkit/tokens.py with a `tokenize` function", [{ path: "tomlkit/tokens.py", original: null, proposed: "def tokenize(text):\n    return text.split()\n" }])).toEqual(["tokenize"]);
  });

  it("stands under the drafts the review reads, after the hints and never cut", () => {
    const fact = addedAsAskedFact(["_handle_comment", "_format_value"]);
    expect(fact).toBe("Checked by rule: the task's own text names _handle_comment, _format_value. The files did not have them before, and the drafts add them. Adding them is what the task asked for: it is never an unrequested change, and never a reason to send the drafts back.");
    const shown = draftsForReview([draft], 300, undefined, undefined, TASK, [], [], addedAsAsked(TASK, [draft]));
    expect(shown).toContain("[… cut");
    expect(shown.endsWith(fact)).toBe(true);
    expect(draftsForReview([draft], undefined, undefined, undefined, TASK)).not.toContain("the task's own text names");
    expect(addedAsAskedFact(["tokenize"])).toContain("names tokenize. The files did not have it before, and the drafts add it. Adding it is what the task asked for");
  });
});

describe("a new function that no test file names", () => {
  const draft = { path: "tomlkit/items.py", original: BEFORE, proposed: AFTER };
  const TESTS = "def test_array():\n    assert Array([1])._group_values([1]) == [1]\n";

  it("is reached by the tests through the code that calls it, when the drafts' own code calls it", () => {
    expect(calledInDrafts([draft], "_handle_comment")).toBe(true);
    expect(calledInDrafts([draft], "_format_value")).toBe(true);
    // Declared and never called: the declaration's own line is not a call.
    expect(calledInDrafts([{ proposed: "def tokenize(text):\n    return text.split()\n" }], "tokenize")).toBe(false);
    expect(calledInDrafts([{ proposed: "export function clamp(x) {\n  return x;\n}\nconst twice = (x) => x * 2;\n" }], "clamp")).toBe(false);
    expect(calledInDrafts([{ proposed: "const twice = (x) => x * 2;\nmodule.exports = { twice };\n" }], "twice")).toBe(false);
    expect(calledInDrafts([{ proposed: "function clamp(x) {\n  return x;\n}\nfunction f(x) {\n  return clamp(x);\n}\n" }], "clamp")).toBe(true);
    const shown = draftsForReview([draft], undefined, undefined, TESTS, TASK);
    expect(shown).toContain("- No test file mentions _handle_comment, _format_value by name. The drafts' own code calls them, so the tests reach them through that code and only there: a passing test command covers them as far as it covers the code that calls them.");
    // What attempt 6's review read, of helpers that 186 passing tests ran through.
    expect(shown).not.toContain("so a passing test command says nothing about");
  });

  it("is still shown working only by a command that called it, when nothing in the drafts calls it", () => {
    const alone = { path: "tomlkit/tokens.py", original: "x = 1\n", proposed: "x = 1\n\ndef tokenize(text):\n    return text.split()\n" };
    expect(untestedHints(["tokenize"], [alone])).toEqual(["No test file mentions tokenize, so a passing test command says nothing about it. Only a command that called it (for example python -c) shows it working; never say the tests checked it."]);
    expect(untestedHints(["clamp"], [{ path: "src/math.js", proposed: "function clamp(x) {\n  return x;\n}\n" }])[0]).toContain("(for example node -e)");
    expect(untestedHints([], [alone])).toEqual([]);
  });
});

const change = (c: { path: string; original: string | null; proposed: string }, taskId: string, status: PendingChange["status"] = "pending", extra: Partial<PendingChange> = {}): PendingChange => ({ ...c, taskId, status, ...extra });
const event = (type: string, taskId: string | undefined, message: string, data?: Record<string, unknown>): RunEvent => ({ time: "t", runId: "r", type, message, ...(taskId ? { taskId } : {}), ...(data ? { data } : {}) });

describe("a command a failed task ran on drafts that were taken back", () => {
  const tasks = [
    { id: "report", title: "Write ANALYSIS.md", status: "done" },
    { id: "parser", title: "Split Parser._parse_table", status: "failed", error: "did not finish within 30 turns" },
    { id: "tests", title: "Run the tests", status: "failed", error: "did not finish within 30 turns" },
    { id: "changes", title: "Write CHANGES.md", status: "running" },
  ] as unknown as Run["tasks"];
  const changes = [
    change({ path: "ANALYSIS.md", original: null, proposed: "# Analysis\n" }, "report", "accepted"),
    change({ path: "tomlkit/parser.py", original: "x = 1\n", proposed: "x = (\n" }, "parser", "rejected", { setAside: "task_failed" }),
  ];
  const pytest = "python3 -m pytest -q";
  const broken = event("command", "parser", "", { command: pytest, passed: false, code: 2, output: "!!! Interrupted: 11 errors during collection !!!\n11 errors in 0.61s" });

  it("is not given as how the command last ran, and the facts say that one was left out", () => {
    const f = measureRun({ tasks, changes }, [broken], "changes");
    expect(f.commands).toEqual([]);
    expect(f.staleCommands).toBe(1);
    const text = runFactsText(f);
    expect(text).not.toContain("11 errors");
    expect(text).toContain("One command was run only by a task that failed, with drafts that were taken back: its result is not given, because it says nothing about the project as it is now. No command of this request has run on the project as it is now: a result is known only from a command run now.");
    // Said also when the room is too small for the commands that did count.
    const other = event("command", "report", "", { command: "wc -l ANALYSIS.md", passed: true, code: 0, output: "1 ANALYSIS.md" });
    const tight = runFactsText(measureRun({ tasks, changes }, [other, broken], "changes"), 700);
    expect(tight).not.toContain("wc -l");
    expect(tight).toContain("One command was run only by a task that failed");
    expect(tight).not.toContain("No command of this request has run on the project as it is now");
  });

  it("leaves an earlier run of the same line by another task standing", () => {
    const passed = event("command", "report", "", { command: pytest, passed: true, code: 0, output: "801 passed, 1 skipped in 0.85s\n" });
    const f = measureRun({ tasks, changes }, [passed, broken], "changes");
    expect(f.commands).toEqual([{ line: pytest, how: "exit code 0", last: "801 passed, 1 skipped in 0.85s" }]);
    expect(f.staleCommands).toBeUndefined();
    expect(runFactsText(f)).not.toContain("taken back:");
  });

  it("is left out too when the task failed before any draft of its was put up, with what it had written kept on it (attempt 8)", () => {
    // A task that gave up: nothing of it is among the run's changes, and its own copy had 218 tests failing.
    const gaveUp = tasks.map((t) => (t.id === "tests" ? { ...t, gaveUp: true, unfinished: [{ path: "tomlkit/parser.py", content: "x = (\n" }] } : t)) as unknown as Run["tasks"];
    const own = event("command", "tests", "", { command: "python -m pytest -q", passed: false, code: 1, output: "218 failed, 583 passed, 1 skipped in 5.78s" });
    const f = measureRun({ tasks: gaveUp, changes: [changes[0]!] }, [own], "changes");
    expect(f.commands).toEqual([]);
    expect(f.staleCommands).toBe(1);
    expect(runFactsText(f)).not.toContain("218 failed");
  });

  it("keeps the run of a failed task that had no draft taken back: it ran on the project as it was", () => {
    const f = measureRun({ tasks, changes }, [event("command", "tests", "", { command: pytest, passed: false, code: 1, output: "1 failed, 800 passed in 0.9s" })], "changes");
    expect(f.commands.map((c) => c.last)).toEqual(["1 failed, 800 passed in 0.9s"]);
    expect(f.staleCommands).toBeUndefined();
  });
});

describe("a number the survey counted", () => {
  const files = [
    { path: "tomlkit/parser.py", lines: 1313, chars: 44000, uses: [], declarations: [{ name: "Parser._parse_table", kind: "function" as const, line: 1010, end: 1179 }] },
    { path: "tomlkit/container.py", lines: 1320, chars: 45000, uses: ["tomlkit/parser.py"], declarations: [{ name: "Container.append", kind: "function" as const, line: 150, end: 343 }] },
    { path: "tests/test_api.py", lines: 430, chars: 14000, uses: [], declarations: [] },
  ];
  const reads = [
    {
      share: { parts: [{ path: "tomlkit/parser.py", from: 1, to: 1313, total: 1313 }], chars: 0 },
      notes: { files: [], points: [{ path: "tomlkit/parser.py", line: 1010, end: 1179, name: "Parser._parse_table", note: "A 155-line method that could be split in 37 places." }], dropped: 0 },
    },
  ];
  const record = surveyRecord(8192, files as never, undefined, reads as never, []);
  const report = (text: string) => [{ path: "ANALYSIS.md", original: null, proposed: text }];

  it("is a source for a document: counted lengths, places and sizes are not numbers from nowhere", () => {
    const counted = countedBySurvey(record);
    expect(counted).toContain("tomlkit/parser.py: 1313 1,313 lines");
    const text = "# Analysis\n\n`Parser._parse_table` is 170 lines (parser.py lines 1010 to 1179) and `Container.append` 194.\nThe package has 2,633 lines of code in 2 files, parser.py 1,313 of them.\n";
    expect(unsourcedNumbers(report(text), ["Write ANALYSIS.md"]).flatMap((u) => u.numbers)).toEqual(expect.arrayContaining(["170", "194"]));
    expect(unsourcedNumbers(report(text), ["Write ANALYSIS.md", counted])).toEqual([]);
  });

  it("is not a number a reader wrote in a note, or one nobody counted", () => {
    const counted = countedBySurvey(record);
    const found = unsourcedNumbers(report("# Analysis\n\nA 155-line method, split in 37 places, 96% covered.\n"), ["Write ANALYSIS.md", counted]);
    expect(found.flatMap((u) => u.numbers)).toEqual(["155", "37", "96"]);
  });
});
