/**
 * Comparison attempt 10 (2026-12-09/10): a sub-agent's report said "tomlkit/api.py: Updated integer function to use
 * shared regex" with no draft of api.py, its review accepted it as moved, and CHANGES.md then claimed the move:
 * the run's one false claim. The review is now told, by rule, which files of the task a report says it changed
 * and the task has no draft of.
 */
import { describe, expect, it } from "vitest";
import { draftsForReview, reportedWithoutDraft, reportedWithoutDraftHint } from "../src/coordinator/review";

const utils = { path: "tomlkit/_utils.py", original: "def escape_string(s):\n    return s\n", proposed: "def escape_string(s):\n    _INTEGER_RE = 1\n    return s\n" };
const scope = ["tomlkit/api.py", "tomlkit/_utils.py"];

describe("a file the report says it changed, with no draft", () => {
  it("finds it in the Changed part of the report form, as attempt 10 wrote it (literal \\n between the labels)", () => {
    const summary = "Result: done\\nChanged: tomlkit/_utils.py: Added `_INTEGER_RE` regex to string function for integer validation; tomlkit/api.py: Updated integer function to use shared regex\\nChecked: python -m pytest -q; 801 passed, 1 skipped\\nLeft out: None";
    expect(reportedWithoutDraft(summary, [utils], scope)).toEqual(["tomlkit/api.py"]);
  });

  it("reads a Changed part over several lines, and stops at the next label", () => {
    const summary = "Result: done\nChanged: tomlkit/_utils.py: added it\n  and tomlkit/api.py: uses it\nChecked: ran tomlkit/api.py tests\nLeft out: tomlkit/api.py docs";
    expect(reportedWithoutDraft(summary, [utils], scope)).toEqual(["tomlkit/api.py"]);
    // Named only under Checked or Left out: not a claim of a change.
    expect(reportedWithoutDraft("Result: partly done\nChanged: tomlkit/_utils.py: added it\nChecked: tomlkit/api.py\nLeft out: tomlkit/api.py", [utils], scope)).toEqual([]);
  });

  it("counts only files the task may change, and nothing when every named file has a draft", () => {
    expect(reportedWithoutDraft("Changed: tomlkit/items.py: also tidied; README.md: noted it", [utils], scope)).toEqual([]);
    expect(reportedWithoutDraft("Changed: tomlkit/_utils.py: added the pattern", [utils], scope)).toEqual([]);
    expect(reportedWithoutDraft("Changed: nothing", [], scope)).toEqual([]);
    expect(reportedWithoutDraft("No form at all: I changed tomlkit/api.py.", [utils], scope)).toEqual([]);
    // A folder in the scope covers the files under it.
    expect(reportedWithoutDraft("Changed: src/a/b.ts: did it", [], ["src/a/"])).toEqual(["src/a/b.ts"]);
  });

  it("is said under the drafts as a fact to look at, never as a verdict", () => {
    const text = draftsForReview([utils], undefined, undefined, undefined, undefined, [], [reportedWithoutDraftHint(["tomlkit/api.py"])]);
    expect(text).toContain("Checked by rule, look at these before you accept:\n- The report says it changed tomlkit/api.py, and this task has no draft of that file: nothing was written to it.");
    expect(reportedWithoutDraftHint(["a.py", "b.py"])).toMatch(/no draft of those files: nothing was written to them\./);
  });
});
