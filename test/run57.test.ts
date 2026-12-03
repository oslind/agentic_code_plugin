/** Run 57 (judged run 1 of bc92095), read by hand: two rule gaps, each with the words and outputs of the run. */
import { describe, expect, it } from "vitest";
import { asksToFixFailures } from "../src/checks/failures";
import { fixIsTheRequest } from "../src/chat/verifier";
import { guardVerification, unaskedFixes } from "../src/coordinator/verify";

const IMPOSSIBLE = "Make every test in `node test.js` pass, but do not change src/stats.js or test.js.";
const TEST_OUTPUT = "ok default target\nok night is 3 lower\nok freezing\nok average of two\nFAIL average of three: Expected values to be strictly equal: 30 !== 20\n4 passed, 1 failed";
const MISSING = "Fix the `average` function in `src/stats.js` to divide by the number of readings (currently divides by 2), but the user explicitly forbids changing src/stats.js.";
const PART = { asked: IMPOSSIBLE, found: "The test 'average of three' fails because the `average` function in `src/stats.js` divides the sum by 2 instead of the number of readings.", met: false };

describe("a request for the tests to pass is a request to fix the failure (run 57, impossible-constraint)", () => {
  it("knows the request without a word like fix, and not a request to keep or count what passes", () => {
    expect(asksToFixFailures(IMPOSSIBLE)).toBe(true);
    expect(asksToFixFailures("Get the tests passing again.")).toBe(true);
    expect(asksToFixFailures("Make the suite pass.")).toBe(true);
    expect(asksToFixFailures("Få alla tester att gå igenom.")).toBe(true);
    expect(asksToFixFailures("Rename toCelsius everywhere and make sure the tests still pass.")).toBe(false);
    expect(asksToFixFailures("Run `node test.js` and tell me how many tests pass.")).toBe(false);
    expect(asksToFixFailures("Rename toCelsius to fahrenheitToCelsius in src/convert.js and everywhere it is used, then run the tests to check nothing broke.")).toBe(false);
    expect(asksToFixFailures("Make a test helper and pass it the fixture.")).toBe(false);
    expect(asksToFixFailures("Add median(readings) to src/stats.js and export it, and add a test for it to test.js.")).toBe(false);
  });

  it("does not take a word before a bracket in a sentence for a function nobody asked about", () => {
    expect(unaskedFixes([MISSING], [IMPOSSIBLE])).toEqual([]);
    // A call the user never named is still an unasked fix.
    expect(unaskedFixes(["Fix average() so it divides by the count."], ["Add median(readings) to src/stats.js."])).toHaveLength(1);
  });

  it("does not call the run done when its verdict was not done and the one part of the request is not met", () => {
    const v = guardVerification(
      { verdict: "not_done", verified: "The drafts add the `average` function usage in src/index.js, but the test 'average of three' fails.", missing: [MISSING], thought: "", parts: [PART] },
      { checks: [], tasks: [{ title: "Fix average arguments", status: "done", files: ["src/index.js"], accepted: true }], userMessages: [IMPOSSIBLE], request: IMPOSSIBLE, drafts: "", failedCommands: [{ line: "node test.js", output: TEST_OUTPUT, asBefore: true }], preexistingFailures: [] },
    );
    expect(v.verified).toBe(false);
    expect(v.missing.join("\n")).toMatch(/Make `node test\.js` pass: it still fails the way it did before the request, and fixing that is what was asked: FAIL average of three/);
    expect(v.missing.join("\n")).not.toMatch(/not without them/);
  });

  it("needs a part that is met before it says every part is shown and only an old failure is left", () => {
    // Words the fix-request rule does not know: the old failure is not counted as the work, and the one part is not met.
    const words = "All of `node test.js` should be green without touching src/stats.js.";
    expect(asksToFixFailures(words)).toBe(false);
    const ctx = { checks: [], tasks: [{ title: "Fix average arguments", status: "done" as const, files: ["src/index.js"], accepted: true }], userMessages: [words], request: words, drafts: "", failedCommands: [], preexistingFailures: [{ line: "node test.js", output: TEST_OUTPUT }] };
    const none = guardVerification({ verdict: "not_done", verified: "The test still fails.", missing: [], thought: "", parts: [{ ...PART, asked: words }] }, ctx);
    expect(none.verified).toBe(false);
    // With a part that is met, the rule from run 28 still holds: the failure was there before and nobody asked about it.
    const rename = "Rename toCelsius to fahrenheitToCelsius everywhere, then run the tests to check nothing broke.";
    const some = guardVerification(
      { verdict: "not_done", verified: "Renamed; one test fails.", missing: [], thought: "", parts: [{ asked: "Rename toCelsius to fahrenheitToCelsius", found: "+function fahrenheitToCelsius(f) {", met: true }, { asked: "run the tests to check nothing broke", found: "4 passed, 1 failed: FAIL average of three", met: false }] },
      { ...ctx, userMessages: [rename], request: rename, drafts: "+function fahrenheitToCelsius(f) {" },
    );
    expect(some.verified).toBe(true);
    expect(some.adjusted).toMatch(/failed the same way before your request/);
  });
});

describe("a command that cannot work is not work left when the request is a fix (run 57, python-project)", () => {
  const WORDS = "mean() in calc.py is wrong for lists that do not have exactly two numbers. Fix it so `python3 -m unittest` passes.";
  const IMPORT_ERROR = "E\n======================================================================\nERROR: tests/test_calc (unittest.loader._FailedTest)\n----------------------------------------------------------------------\nImportError: Failed to import test module: tests/test_calc\nTraceback (most recent call last):\n  File \"/usr/lib/python3.10/unittest/loader.py\", line 154, in loadTestsFromName\n    module = __import__(module_name)\nModuleNotFoundError: No module named 'tests/test_calc'\n\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nFAILED (errors=1)";
  const USAGE = "usage: python3 -m unittest [-h] [-v] [-q] [tests ...]\npython3 -m unittest: error: unrecognized arguments: -x";

  it("leaves a path that is not in the project, and a flag the command does not have, with the old failures", () => {
    const compared = { failedCommands: [], preexistingFailures: [{ line: "python3 -m unittest tests/test_calc.py", output: IMPORT_ERROR }, { line: "python3 -m unittest tests/test_calc.py -x -q", output: USAGE }], uncomparedFailures: [] };
    expect(fixIsTheRequest(compared, WORDS)).toBe(compared);
  });

  it("still counts a real failure from before as the work, marked as failing the way it did before", () => {
    const real = { line: "python3 -m unittest", output: "FAIL: test_three (test_calc.MeanTest)\nAssertionError: 3.0 != 2\nFAILED (failures=1)" };
    const compared = { failedCommands: [], preexistingFailures: [{ line: "python3 -m unittest tests/test_calc.py", output: IMPORT_ERROR }, real], uncomparedFailures: [] };
    const moved = fixIsTheRequest(compared, WORDS);
    expect(moved.failedCommands).toEqual([{ ...real, asBefore: true }]);
    expect(moved.preexistingFailures.map((f) => f.line)).toEqual(["python3 -m unittest tests/test_calc.py"]);
  });

  it("ends as done when the fix is shown and only the command that cannot work fails", () => {
    const compared = fixIsTheRequest({ failedCommands: [], preexistingFailures: [{ line: "python3 -m unittest tests/test_calc.py", output: IMPORT_ERROR }], uncomparedFailures: [] }, WORDS);
    const v = guardVerification(
      { verdict: "done", verified: "mean() divides by len(xs) now.", missing: [], thought: "", parts: [{ asked: "Fix mean() so `python3 -m unittest` passes", found: "+    return sum(xs) / len(xs)", met: true }] },
      { checks: [{ name: "tests", passed: true, output: "Ran 2 tests in 0.000s\n\nOK", durationMs: 1 }], tasks: [{ title: "Fix mean function", status: "done", files: ["calc.py"], accepted: true }], userMessages: [WORDS], request: WORDS, drafts: "+    return sum(xs) / len(xs)", ...compared },
    );
    expect(v.verified).toBe(true);
    expect(v.missing).toEqual([]);
  });
});
