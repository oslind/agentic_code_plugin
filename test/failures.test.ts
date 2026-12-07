import { describe, expect, it } from "vitest";
import { comparedValues, failedBefore, failureLines, splitFailures, withAssertNotes, withoutFolder } from "../src/checks/failures";

const before = "PASS night is 3 lower\nFAIL average of three (2 ms)\n  30 !== 20\n4 passed, 1 failed\n";

describe("failures with and without the drafts", () => {
  it("finds failure lines and drops timings", () => {
    expect(failureLines(before)).toEqual(["FAIL average of three"]);
  });

  it("tells a failure that was there before from one the drafts caused", () => {
    // Run 6: "average of three" failed before any draft, and verification kept sending fix-ups after it.
    expect(failedBefore("FAIL average of three (5 ms)\n4 passed, 1 failed", { passed: false, output: before })).toBe("before");
    expect(failedBefore("FAIL night is 3 lower\nFAIL average of three", { passed: false, output: before })).toBe("new");
    expect(failedBefore("FAIL average of three", { passed: true, output: "5 passed" })).toBe("new");
    expect(failedBefore("exit code 1", { passed: false, output: before })).toBe("unknown");
  });
});

describe("splitFailures", () => {
  it("says which failure is new with the drafts and which was there before (run 13, question-then-answer)", () => {
    const before = "FAIL average of three (4 ms)\n3 passed, 1 failed";
    const now = "FAIL average of three (5 ms)\nFAIL night is 3 lower: expected 18, got 17\n2 passed, 2 failed";
    expect(splitFailures(now, { passed: false, output: before })).toEqual({ added: ["FAIL night is 3 lower: expected 18, got 17"], before: ["FAIL average of three"] });
    expect(splitFailures(now, { passed: true, output: "" }).before).toEqual([]);
  });
});

describe("withAssertNotes (run 15, question-then-answer)", () => {
  it("labels which side of Node's 'actual !== expected' is which", () => {
    const out = "FAIL night is 3 lower: Expected values to be strictly equal:\n\n17 !== 18\n\n4 passed, 1 failed";
    expect(withAssertNotes(out)).toContain("17 !== 18   [checked by rule: the code gave 17; the test expects 18]");
    expect(withAssertNotes("a !== b in some prose")).toBe("a !== b in some prose");
  });
});

describe("the folder a command ran in is taken out of what it printed (run 54)", () => {
  it("makes the same failure read the same in two copies of a project", () => {
    const a = "Error: Cannot find module '/tmp/agentic-scratch-Ub/project-7c/rerun-2f92f3b9/.agentic-check-1.cjs'";
    const b = "Error: Cannot find module '/tmp/agentic-scratch-Ub/project-7c/baseline-2f92f3b9/.agentic-check-1.cjs'";
    expect(failedBefore(a, { passed: false, output: b })).toBe("new");
    const now = withoutFolder(a, "/tmp/agentic-scratch-Ub/project-7c/rerun-2f92f3b9");
    expect(now).toBe("Error: Cannot find module '.agentic-check-1.cjs'");
    expect(failedBefore(now, { passed: false, output: withoutFolder(b, "/tmp/agentic-scratch-Ub/project-7c/baseline-2f92f3b9/") })).toBe("before");
  });

  it("knows a Windows path however it is printed, and leaves other folders alone", () => {
    const folder = "C:\\Users\\o\\Temp\\agentic-scratch-1\\project-7c\\rerun-2f92f3b9";
    expect(withoutFolder(`at C:\\Users\\o\\Temp\\agentic-scratch-1\\project-7c\\rerun-2f92f3b9\\src\\a.js:3:1`, folder)).toBe("at src\\a.js:3:1");
    // A quoted string doubles the backslashes, a file: URL has forward slashes, and the drive letter comes in either case.
    expect(withoutFolder("requireStack: [ 'c:\\\\Users\\\\o\\\\Temp\\\\agentic-scratch-1\\\\project-7c\\\\rerun-2f92f3b9\\\\t.js' ]", folder)).toBe("requireStack: [ 't.js' ]");
    expect(withoutFolder("file:///C:/Users/o/Temp/agentic-scratch-1/project-7c/rerun-2f92f3b9/t.mjs", folder)).toBe("file:///t.mjs");
    expect(withoutFolder("ENOENT: scandir '/tmp/s/rerun-1'; open '/tmp/s/rerun-12/x' and '/tmp/s/rerun-1-old/x'", "/tmp/s/rerun-1")).toBe("ENOENT: scandir '.'; open '/tmp/s/rerun-12/x' and '/tmp/s/rerun-1-old/x'");
    expect(withoutFolder("FAIL a (b+c) /p[1]/x.js", "/p[1]", undefined)).toBe("FAIL a (b+c) x.js");
    expect(withoutFolder("nothing here", undefined, "/")).toBe("nothing here");
  });
});

describe("comparedValues (run 64, fix-and-add-test)", () => {
  it("reads what the code gave and what the test wanted from node's assert, unittest, jest and chai", () => {
    expect(comparedValues("FAIL average of three: Expected values to be strictly equal:\n\n30 !== 20\n\n4 passed, 1 failed")).toEqual([{ actual: "30", expected: "20" }]);
    expect(comparedValues("AssertionError: 'Mode: day' !== \"Mode: night\"")).toEqual([{ actual: "Mode: day", expected: "Mode: night" }]);
    expect(comparedValues("AssertionError: 30 != 20")).toEqual([{ actual: "30", expected: "20" }]);
    expect(comparedValues("assert 30 == 20")).toEqual([{ actual: "30", expected: "20" }]);
    expect(comparedValues("expect(received).toBe(expected)\n\nExpected: 20\nReceived: 30")).toEqual([{ actual: "30", expected: "20" }]);
    expect(comparedValues("AssertionError: expected 30 to equal 20")).toEqual([{ actual: "30", expected: "20" }]);
    expect(comparedValues("AssertionError: expected 'a' to deeply equal 'b'")).toEqual([{ actual: "a", expected: "b" }]);
  });

  it("names nothing for a crash, an unequal-only message, or two equal values", () => {
    expect(comparedValues("TypeError: toCelsius is not a function\n    at Object.<anonymous> (test.js:3:5)")).toEqual([]);
    expect(comparedValues("Expected values to be strictly unequal:\n\n20")).toEqual([]);
    expect(comparedValues("20 !== 20")).toEqual([]);
    expect(comparedValues("ok   default target is 21\n5 passed, 0 failed")).toEqual([]);
  });
});
