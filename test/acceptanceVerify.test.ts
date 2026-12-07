import { explainedBy } from "../src/coordinator/probe";
import { describe, expect, it } from "vitest";
import { AcceptanceRun } from "../src/coordinator/acceptance";
import { CheckResult } from "../src/checks/runner";
import { eventToEntry } from "../src/chat/eventFeed";
import { withNotVerifiedNotice } from "../src/chat/runLoop";
import { buildRunSummaryMessages } from "../src/chat/synthesis";
import { unmetSignature } from "../src/chat/verifier";
import { askedPlace, asksForFix, buildVerifyMessages, checkEvidence, claimOf, factsOnlyVerification, fixOfFailure, fixUpNotes, guardVerification, misplacedLine, unmetVerification, verifiedByRunning, VerifyTask, coveredByCheck, renameChecks } from "../src/coordinator/verify";
import { OVERSIGHT } from "../src/userSettings";
import { offTargetTasks } from "../src/coordinator/plan";

const CODE = "const assert = require('assert');\nconst { slugify } = require('./src/text');\nassert.strictEqual(slugify('Hello World'), 'hello-world');\n";
const ran = (id: number, passed: boolean, extra: Partial<AcceptanceRun> = {}): AcceptanceRun => ({
  id,
  what: "slugify('Hello World') returns 'hello-world'",
  command: `node .agentic-check-${id}.cjs`,
  code: CODE,
  files: ["src/text.js"],
  passed,
  output: passed ? "(no output)" : "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n'Hello-World' !== 'hello-world'",
  before: "TypeError: slugify is not a function",
  ...extra,
});
const pass = (name: string): CheckResult => ({ name, passed: true, output: "ok", durationMs: 1 });
const done: VerifyTask = { title: "Add slugify", status: "done", summary: "Added slugify." };
const DRAFTS = "## src/text.js\n+ function slugify(t) {\n+   return t.toLowerCase().split(' ').join('-');\n+ }";

describe("a check written from the request, at verification", () => {
  it("is missing work when it still fails on the drafts, whatever the model says", () => {
    const v = guardVerification({ verdict: "done", verified: "slugify is in src/text.js.", missing: [] }, { checks: [pass("lint")], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, false)] });
    expect(v.verified).toBe(false);
    expect(v.missing).toEqual([
      "Make check 1 pass (slugify('Hello World') returns 'hello-world'): `node .agentic-check-1.cjs`, which is about src/text.js, still fails on all drafts together: AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 'Hello-World' !== 'hello-world'. The check was written from the user's request; change the code, not the check.",
    ]);
    expect(v.adjusted).toMatch(/a check written from your request still fails on the drafts/);
    expect(v.acceptance).toHaveLength(1);
    expect(verifiedByRunning(v)).toEqual([]);
  });

  it("run 61, esm-project: a check that could not be used on the drafts is not missing work, and its part is checked by reading only", () => {
    const broken = ran(1, false, { command: "node .agentic-check-1.mjs", output: "ReferenceError: assert is not defined", unusable: "it uses a name it never defines" });
    const v = guardVerification({ verdict: "done", verified: "multiply is in src/math.js.", missing: [] }, { checks: [pass("lint")], tasks: [done], drafts: DRAFTS, acceptance: [broken], unchecked: ["src/text.js"], leftOut: [{ what: broken.what, why: broken.unusable! }] });
    expect(v.missing).toEqual([]);
    expect(v.verified).toBe(true);
    // Nothing was run that shows the request done: read only, never "still fails" and never a fix-up round.
    expect(claimOf(v)).toMatchObject({ status: "unverified" });
    expect(claimOf(v).bar).toMatch(/not verified by running: nothing was run that shows the request is done/);
    expect(verifiedByRunning(v)).toEqual([]);
    expect(checkEvidence([], [broken])).toMatch(/check 1 could not be used \(it uses a name it never defines\)/);
    expect(fixUpNotes(v, [], [done])).not.toMatch(/still fails on all drafts together/);
  });

  it("run 63, new-module-used-twice: a check that runs the program and asks for a fragment does not show the output as a whole, so its change was read, not run", () => {
    const diff = { what: "`node src/index.js` prints", before: "Target: 21 C (21.1 C is 70 F)", now: "Mode: day\nTarget: 21 C (21.1 C is 70 F)" };
    const label = ran(1, true, { what: "label() returns 'Mode: day'", code: "const assert = require('assert');\nconst { label } = require('./src/label');\nassert.strictEqual(label(), 'Mode: day');\n", files: ["src/label.js"] });
    const fragment = ran(2, true, { what: "node src/index.js prints 'Mode: day' as the second line", command: "node src/index.js", code: undefined, prints: "Mode:", files: ["src/index.js"] });
    expect(coveredByCheck(diff, [label, fragment])).toBe(false);
    const parts = [{ asked: "Print label() as a second line in src/index.js; keep the line it prints now", found: "`node src/index.js` printed: \"Mode: day\\nTarget: 21 C (21.1 C is 70 F)\"; src/index.js prints 'Mode: day' as second line", met: true }];
    const v = guardVerification({ verdict: "done", verified: "label() is in src/label.js and index.js prints it.", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/label.js", "src/index.js"] }], drafts: DRAFTS, acceptance: [label, fragment], behaviour: [diff] });
    // The reader tied the change to the request (the user's words name src/index.js), so it is not forced into missing; but no check showed it, so the bar is not green.
    expect(v.missing).toEqual([]);
    expect(v.behaviour).toEqual([{ ...diff, covered: false }]);
    expect(claimOf(v)).toMatchObject({ level: "partly_verified", status: "unverified" });
    expect(claimOf(v).bar).toMatch(/a change in what the code does \(what `node src\/index.js` prints\) was checked by reading only/);
    // A check that expects the whole new output shows it (such a check would have failed on this draft, with the label first).
    const whole = { ...fragment, prints: "Mode: day\nTarget: 21 C (21.1 C is 70 F)" };
    expect(coveredByCheck(diff, [label, whole])).toBe(true);
    expect(claimOf(guardVerification({ verdict: "done", verified: "", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/label.js", "src/index.js"] }], drafts: DRAFTS, acceptance: [label, whole], behaviour: [diff] })).level).toBe("verified");
    // A function's change: the check must hold the new value, not only the call (run 61, rename-with-old-failure rounded to 21.1 unasked).
    const rounded = { what: "fahrenheitToCelsius(70) (was toCelsius(70))", before: "21.11111111111111", now: "21.1" };
    const callOnly = ran(3, true, { what: "fahrenheitToCelsius(70) is about 21", code: "const assert = require('assert');\nconst { fahrenheitToCelsius } = require('./src/convert');\nassert(Math.round(fahrenheitToCelsius(70)) === 21);\n", files: ["src/convert.js"] });
    expect(coveredByCheck(rounded, [callOnly])).toBe(false);
    expect(coveredByCheck(rounded, [{ ...callOnly, code: "const { fahrenheitToCelsius } = require('./src/convert');\nassert.strictEqual(fahrenheitToCelsius(70), 21.1);\n" }])).toBe(true);
  });

  it("run 66, fix-and-add-test: the failure the request asks to fix is read from the project's check on the project without the drafts", () => {
    const words = ["Fix average() in src/stats.js so the 'average of three' test passes, and add a test for average([]) returning 0."];
    expect(asksForFix(words[0]!)).toBe(true);
    expect(asksForFix("Fix average() in src/stats.js.")).toBe(true);
    expect(asksForFix("Rename toCelsius to fahrenheitToCelsius in src/convert.js and everywhere it is used.")).toBe(false);
    expect(asksForFix("Add median(readings) to src/stats.js and use it in src/index.js.")).toBe(false);
    expect(asksForFix(undefined)).toBe(false);
    const fix = { what: "average([18, 20, 22])", before: "30", now: "20", file: "src/stats.js" };
    const tests: CheckResult = { name: "tests", passed: true, output: "ok   average of three\n6 passed, 0 failed", durationMs: 1, fixedBefore: "FAIL average of three: Expected values to be strictly equal:\n\n30 !== 20\n\n4 passed, 1 failed" };
    const parts = [{ asked: "Fix average() in src/stats.js so the 'average of three' test passes", found: "+   return readings.reduce((a, b) => a + b, 0) / readings.length;", met: true }, { asked: "add a test for average([]) returning 0", found: "+   'average of empty array': () => assert.strictEqual(average([]), 0),", met: true }];
    const drafts = "## src/stats.js\n+   return readings.reduce((a, b) => a + b, 0) / readings.length;\n## test.js\n+   'average of empty array': () => assert.strictEqual(average([]), 0),";
    const base = { checks: [tests], tasks: [{ ...done, files: ["src/stats.js", "test.js"] }], drafts, behaviour: [fix], userMessages: words };
    const v = guardVerification({ verdict: "done", verified: "average is fixed and tested.", missing: [], parts }, base);
    expect(v.missing).toEqual([]);
    expect(v.verified).toBe(true);
    // Without the check's output from before the drafts (run 66 as it ran), the asked fix stands untied.
    const blind = guardVerification({ verdict: "done", verified: "", missing: [], parts }, { ...base, checks: [{ ...tests, fixedBefore: undefined }] });
    expect(blind.missing).toEqual([expect.stringMatching(/^Not tied to the request: average\(\[18, 20, 22\]\): without the drafts 30, with the drafts 20\. The function is in src\/stats.js\./)]);
  });

  it("run 65, new-module-used-twice: the words put the printed line second, the program printed it first, and no reading makes that as asked", () => {
    const words = ["Create src/label.js with label(mode) that returns 'Mode: ' followed by the mode ('day' when no mode is given). Print label() as a second line in src/index.js; keep the line it prints now."];
    const diff = { what: "`node src/index.js` prints", before: "Target: 21 C (21.1 C is 70 F)", now: "Mode: day\nTarget: 21 C (21.1 C is 70 F)", also: ["night"] };
    expect(askedPlace(words[0]!)).toEqual({ n: 2, said: "as a second line" });
    expect(misplacedLine(diff, words)).toBe('Not as asked: `node src/index.js` prints "Mode: day" as its 1st line of 2, and your words put it as the 2nd line ("as a second line"). Move that line there; keep every line the program printed before, in its place.');
    const label = ran(1, true, { what: "label() returns 'Mode: day'", code: "const assert = require('assert');\nconst { label } = require('./src/label');\nassert.strictEqual(label(), 'Mode: day');\n", files: ["src/label.js"] });
    const fragment = ran(2, true, { what: "node src/index.js prints 'Mode: day' as second line", command: "node src/index.js", code: undefined, prints: "Mode:", files: ["src/index.js"] });
    // The reader tied the output to the request and marked the part met, as in run 65.
    const parts = [{ asked: "Print label() as a second line in src/index.js; keep the line it prints now", found: "`node src/index.js` printed: \"Mode: day\\nTarget: 21 C (21.1 C is 70 F)\"; src/index.js prints 'Mode: day' as second line", met: true }];
    const tasks = [{ ...done, files: ["src/label.js", "src/index.js"] }];
    const v = guardVerification({ verdict: "done", verified: "label() is in src/label.js and index.js prints it.", missing: [], parts }, { checks: [], tasks, drafts: DRAFTS, acceptance: [label, fragment], behaviour: [diff], userMessages: words });
    expect(v.verified).toBe(false);
    expect(v.missing).toEqual([misplacedLine(diff, words)]);
    expect(v.adjusted).toMatch(/the program prints the new line in another place than your words put it/);
    // Printed second, as asked: nothing is forced, and the bar is what run 63 left it (the fragment check covers nothing, so read only).
    const right = { ...diff, now: "Target: 21 C (21.1 C is 70 F)\nMode: day" };
    expect(misplacedLine(right, words)).toBeUndefined();
    const ok = guardVerification({ verdict: "done", verified: "", missing: [], parts }, { checks: [], tasks, drafts: DRAFTS, acceptance: [label, fragment], behaviour: [right], userMessages: words });
    expect(ok.verified).toBe(true);
    expect(claimOf(ok)).toMatchObject({ level: "partly_verified", status: "unverified" });
    // "last", in Swedish too; a place in a sentence that prints nothing, two places, a program for another file, or two added lines decide nothing.
    expect(misplacedLine(diff, ["Skriv ut label() som sista rad i src/index.js."])).toMatch(/as its 1st line of 2, and your words put it as the last line \("som sista rad"\)/);
    expect(misplacedLine({ ...diff, now: "Target: 21 C (21.1 C is 70 F)\nMode: day" }, ["Print label() as the last line of src/index.js's output."])).toBeUndefined();
    expect(misplacedLine(diff, ["Add label() on the second line of src/label.js."])).toBeUndefined();
    expect(misplacedLine(diff, ["Print label() as a second line in src/index.js, or as the first line if you prefer."])).toBeUndefined();
    expect(misplacedLine(diff, ["Print label() as a second line in src/report.js."])).toBeUndefined();
    expect(misplacedLine({ ...diff, now: "Mode: day\n\nTarget: 21 C (21.1 C is 70 F)" }, words)).toBeUndefined();
    expect(misplacedLine({ what: "label()", before: "threw: TypeError", now: "\"Mode: day\"" }, words)).toBeUndefined();
  });

  it("run 64, rename-everywhere: a passing check that asks a renamed function for a new value is unusable, covers nothing, and the change it licensed must be tied or put back", () => {
    const rounded = { what: "fahrenheitToCelsius(70) (was toCelsius(70))", before: "21.11111111111111", now: "21.1" };
    const renamed = ran(1, true, { what: "convert.js exports fahrenheitToCelsius", code: "const assert = require('assert');\nconst c = require('./src/convert');\nassert.strictEqual(typeof c.fahrenheitToCelsius, 'function');\n", files: ["src/convert.js"] });
    const wrong = ran(2, true, { what: "index.js uses fahrenheitToCelsius(70) correctly", code: "const assert = require('assert');\nconst { fahrenheitToCelsius } = require('./src/convert');\nassert.strictEqual(fahrenheitToCelsius(70), 21.1);\n", files: ["src/index.js"] });
    const marked = renameChecks([renamed, wrong], [rounded]);
    expect(marked[0]).toEqual(renamed);
    expect(marked[1]!.unusable).toBe("it asks fahrenheitToCelsius(70) for 21.1, which toCelsius(70) gave as 21.11111111111111: a rename changes no value");
    // Another input, the old value, or no rename diff: the check stands.
    expect(renameChecks([ran(3, true, { code: "assert.strictEqual(fahrenheitToCelsius(32), 0);" })], [rounded])[0]!.unusable).toBeUndefined();
    expect(renameChecks([wrong], [])[0]!.unusable).toBeUndefined();
    expect(renameChecks([wrong], [{ what: "targetTemp('night')", before: "18", now: "17" }])[0]!.unusable).toBeUndefined();
    // The wrong check covers nothing, so the rounding is a fact the reader must tie; the request names no value, so it is put back.
    expect(coveredByCheck(rounded, [renamed, wrong])).toBe(true);
    expect(coveredByCheck(rounded, marked)).toBe(false);
    const parts = [{ asked: "Rename the function toCelsius to fahrenheitToCelsius everywhere in the project", found: "src/convert.js renamed toCelsius to fahrenheitToCelsius, src/index.js and test.js updated", met: true }];
    const v = guardVerification({ verdict: "done", verified: "renamed everywhere; checks 1 and 2 pass.", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/convert.js", "src/index.js", "test.js"] }], drafts: DRAFTS, acceptance: marked, behaviour: [rounded], leftOut: [{ what: wrong.what, why: marked[1]!.unusable! }] });
    expect(v.missing).toEqual([expect.stringMatching(/^Not tied to the request: fahrenheitToCelsius\(70\) \(was toCelsius\(70\)\): without the drafts 21.11111111111111, with the drafts 21.1\. Nothing in the user's words/)]);
    expect(checkEvidence([], marked)).toMatch(/check 2 could not be used \(it asks fahrenheitToCelsius\(70\) for 21.1/);
    // Run 65, rename-with-old-failure: the item names the function's file, so a fix-up task on that file is not left out as off target.
    const inFile = guardVerification({ verdict: "done", verified: "", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/convert.js", "src/index.js", "test.js"] }], drafts: DRAFTS, acceptance: marked, behaviour: [{ ...rounded, file: "src/convert.js" }] });
    expect(inFile.missing).toEqual([expect.stringMatching(/with the drafts 21.1\. The function is in src\/convert.js\. Nothing in the user's words/)]);
    expect(offTargetTasks([{ id: "a", title: "Remove the rounding", instructions: "", fileScope: ["src/convert.js"], dependsOn: [] }, { id: "b", title: "Fix the average test", instructions: "", fileScope: ["src/stats.js"], dependsOn: [] }], inFile.missing).map((t) => t.id)).toEqual(["b"]);
  });

  it("run 64, question-then-answer: a program's output change that the asked call's change explains is not a second fact, and a check on the call covers it", () => {
    const call = { what: "targetTemp('night')", before: "18", now: "17" };
    const run = { what: "`node src/index.js night` prints", before: "Target: 18 C (21.1 C is 70 F)", now: "Target: 17 C (21.1 C is 70 F)" };
    expect(explainedBy(run, [call])).toBe(call);
    // Not explained: another input, another value, or no call behind it (run 58: night printed the day target).
    expect(explainedBy(run, [{ what: "targetTemp()", before: "21", now: "22" }])).toBeUndefined();
    expect(explainedBy({ ...run, now: "Target: 21.0 °C (21.1 F is 70 F)" }, [call])).toBeUndefined();
    expect(explainedBy({ ...run, now: "Target: 21.0 °C (21.1 F is 70 F)" }, [])).toBeUndefined();
    expect(explainedBy({ what: "`node src/index.js` prints", before: "Target: 21 C", now: "Target: 22 C" }, [{ what: "targetTemp()", before: "21", now: "22" }])).toBeDefined();
    expect(explainedBy({ what: "`node src/index.js` prints", before: "Target: 21 C", now: "Target: 22 C" }, [call])).toBeUndefined();
    // Run 64, parallel-changes: a fix-up made the away run print the asked 16 and an unasked Kelvin display. The call explains the 16, not the rest.
    const away = { what: "targetTemp('away')", before: "21", now: "16" };
    expect(explainedBy({ what: "`node src/index.js away` prints", before: "Target: 21 C (21.1 C is 70 F)", now: "Target: 16 C (21.1 C is 70 F)" }, [away])).toBe(away);
    expect(explainedBy({ what: "`node src/index.js away` prints", before: "Target: 21 C (21.1 C is 70 F)", now: "Target: 16 C (289.15 K)" }, [away])).toBeUndefined();
    const night = ran(1, true, { what: "targetTemp('night') returns 17", code: "const assert = require('assert');\nconst { targetTemp } = require('./src/thermostat');\nassert.strictEqual(targetTemp('night'), 17);\n", files: ["src/thermostat.js"] });
    const parts = [{ asked: "Make night lower the target by 4 degrees instead of 3", found: "targetTemp('night') gives 17 with the drafts (was 18)", met: true }];
    const v = guardVerification({ verdict: "done", verified: "night lowers by 4.", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/thermostat.js"] }], drafts: DRAFTS, acceptance: [night], behaviour: [call, run] });
    // The run is neither forced into missing (run 64 spent two fix-up rounds on it) nor left uncovered: the check on the call showed the value the program prints.
    expect(v.missing).toEqual([]);
    expect(v.behaviour).toEqual([{ ...call, covered: true }, { ...run, covered: true }]);
    expect(claimOf(v).level).toBe("verified");
    // With the call tied by the reader but no check on it, the run is not forced into missing either, and the bar is partly verified for both.
    const read = guardVerification({ verdict: "done", verified: "night lowers by 4.", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/thermostat.js"] }], drafts: DRAFTS, acceptance: [ran(2, true, { what: "the module loads", code: "require('./src/thermostat');", files: ["src/thermostat.js"] })], behaviour: [call, run] });
    expect(read.missing).toEqual([]);
    expect(claimOf(read).level).toBe("partly_verified");
    // Run 58's wrong night target has no call behind it and stays a fact the reader must tie; untied, it is forced into missing.
    const wrong = guardVerification({ verdict: "done", verified: "", missing: [], parts: [{ asked: "Use formatTemp in src/index.js to print the target", found: "src/index.js prints formatTemp(21)", met: true }] }, { checks: [], tasks: [{ ...done, files: ["src/index.js"] }], drafts: DRAFTS, acceptance: [], behaviour: [{ ...run, now: "Target: 21.0 °C (21.1 F is 70 F)" }] });
    expect(wrong.missing).toEqual([expect.stringMatching(/^Not tied to the request: `node src\/index.js night` prints/)]);
  });

  it("run 64, fix-and-add-test: a change that turns an old failure's actual value into its expected value is the asked fix, when fixing is the request", () => {
    const fix = { what: "average([18, 20, 22])", before: "30", now: "20" };
    const failure = "FAIL average of three: Expected values to be strictly equal:\n\n30 !== 20\n\n4 passed, 1 failed";
    const asked = ["Fix average() in src/stats.js, and add a test to test.js that average([]) returns 0."];
    expect(fixOfFailure(fix, asked, [failure])).toBe(true);
    // "Fix average()" names the function: enough without a word like "test" in the sentence.
    expect(fixOfFailure(fix, ["Fix average() in src/stats.js."], [failure])).toBe(true);
    expect(fixOfFailure(fix, ["Fixa average() i src/stats.js."], [failure])).toBe(true);
    // Not when the request asks for something else and an old failure happens to be fixed with it (old-failure-not-asked).
    expect(fixOfFailure(fix, ["Rename toCelsius to fahrenheitToCelsius in src/convert.js and everywhere it is used."], [failure])).toBe(false);
    // Not a failure the drafts caused: the code gives the new value and the test still wants the old one.
    expect(fixOfFailure({ what: "targetTemp()", before: "21", now: "25" }, ["Fix the failing tests."], ["FAIL default target is 21: Expected values to be strictly equal:\n\n25 !== 21"])).toBe(false);
    // Not a failure that names other values, a crash, or nothing seen.
    expect(fixOfFailure(fix, asked, ["FAIL average of three: Expected values to be strictly equal:\n\n30 !== 21"])).toBe(false);
    expect(fixOfFailure(fix, asked, ["TypeError: average is not a function"])).toBe(false);
    expect(fixOfFailure(fix, asked, [])).toBe(false);
    expect(fixOfFailure({ ...fix, now: "threw: TypeError" }, asked, [failure])).toBe(false);
    // The three verifications of run 64 quoted the fix as code, with no value, and the diff was forced into missing; with the
    // failure seen in a sub-agent's test run (failedOutputs), the check written from the request (before), or the project's
    // check that failed before, it is the asked fix and nothing is left.
    const parts = [{ asked: "Fix average() in src/stats.js", found: "src/stats.js divides the sum by readings.length", met: true }, { asked: "add a test to test.js that average([]) returns 0", found: "test.js has 'empty array returns 0': average([]) is 0", met: true }];
    const empty = ran(1, true, { what: "average([]) returns 0", code: "const assert = require('assert');\nconst { average } = require('./src/stats');\nassert.strictEqual(average([]), 0);\n", files: ["src/stats.js"], before: "AssertionError: NaN !== 0" });
    const base = { checks: [], tasks: [{ ...done, files: ["src/stats.js", "test.js"] }], drafts: DRAFTS, userMessages: asked, acceptance: [empty], behaviour: [fix] };
    expect(guardVerification({ verdict: "done", verified: "average is fixed and tested.", missing: [], parts }, base).missing).toEqual([expect.stringMatching(/^Not tied to the request: average\(\[18, 20, 22\]\): without the drafts 30, with the drafts 20/)]);
    expect(guardVerification({ verdict: "done", verified: "average is fixed and tested.", missing: [], parts }, { ...base, failedOutputs: [failure] }).missing).toEqual([]);
    expect(guardVerification({ verdict: "done", verified: "average is fixed and tested.", missing: [], parts }, { ...base, acceptance: [empty, ran(2, true, { what: "node test.js passes", command: "node test.js", code: undefined, files: ["test.js"], before: failure })] }).missing).toEqual([]);
    expect(guardVerification({ verdict: "done", verified: "average is fixed and tested.", missing: [], parts }, { ...base, checks: [{ name: "tests", passed: true, output: "6 passed, 0 failed", durationMs: 1, oldFailures: [failure] } as CheckResult] }).missing).toEqual([]);
    // Run 65: the sub-agent's new test called average([10, 10, 10]), 15 → 10 with the drafts, and no failure had named those values. The
    // same function the asked fix changed is changed for every input: the second diff is the same fix, and its 10 in test.js is what it gives.
    const other = { what: "average([10, 10, 10])", before: "15", now: "10" };
    const two = guardVerification({ verdict: "done", verified: "average is fixed and tested.", missing: [], parts }, { ...base, behaviour: [fix, other], failedOutputs: [failure], unsourced: [{ path: "test.js", numbers: ["10"], lines: ["+  'average of three elements': () => assert.strictEqual(average([10, 10, 10]), 10),"] }] });
    expect(two.missing).toEqual([]);
    // Another function's change is not the fix.
    const median = { what: "median([1, 3, 5])", before: "3", now: "5" };
    expect(guardVerification({ verdict: "done", verified: "average is fixed and tested.", missing: [], parts }, { ...base, behaviour: [fix, median], failedOutputs: [failure] }).missing).toEqual([expect.stringMatching(/^Not tied to the request: median\(\[1, 3, 5\]\)/)]);
    // Accounted for is not covered: without a check that asserts the value, the bar stays off green for it.
    const v = guardVerification({ verdict: "done", verified: "average is fixed and tested.", missing: [], parts }, { ...base, failedOutputs: [failure] });
    expect(v.behaviour).toEqual([{ ...fix, covered: false }]);
    expect(claimOf(v).level).toBe("partly_verified");
    // With the request not a fix, the same change stays untied, whatever failed before.
    expect(guardVerification({ verdict: "done", verified: "", missing: [], parts: [{ asked: "Rename toCelsius to fahrenheitToCelsius", found: "src/convert.js exports fahrenheitToCelsius", met: true }] }, { ...base, userMessages: ["Rename toCelsius to fahrenheitToCelsius in src/convert.js and everywhere it is used."], failedOutputs: [failure] }).missing).toEqual([expect.stringMatching(/^Not tied to the request: average/)]);
  });

  it("run 64, old-test-pins-value: a number the code gives for a call tied to the request is not from nowhere", () => {
    const call = { what: "targetTemp('night')", before: "18", now: "17" };
    const run = { what: "`node src/index.js night` prints", before: "Target: 18 C (21.1 C is 70 F)", now: "Target: 17 C (21.1 C is 70 F)" };
    const unsourced = [{ path: "test.js", numbers: ["17"], lines: ["+  'night is 3 lower': () => assert.strictEqual(targetTemp('night'), 17),"] }];
    const night = ran(1, true, { what: "targetTemp('night') returns 17", code: "const assert = require('assert');\nconst { targetTemp } = require('./src/thermostat');\nassert.strictEqual(targetTemp('night'), 17);\n", files: ["src/thermostat.js"] });
    const parts = [{ asked: "Make night mode lower the target by 4 degrees instead of 3", found: "src/thermostat.js: DEFAULT_TARGET - 4 for night; test.js expects the new night value", met: true }];
    // 17 is 21 - 4: in neither the words nor the files. The check written from the request asserts it, so the call is accounted for, and the test's 17 is what that call gives.
    const v = guardVerification({ verdict: "done", verified: "night lowers by 4; the old test was updated.", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/thermostat.js", "test.js"] }], drafts: DRAFTS, acceptance: [night], behaviour: [call, run], unsourced });
    expect(v.missing).toEqual([]);
    expect(claimOf(v).level).toBe("verified");
    // With nothing tying the call (no check on it, no value in the parts), both the change and the number stay unaccounted for.
    const loose = guardVerification({ verdict: "done", verified: "night lowers by 4.", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/thermostat.js", "test.js"] }], drafts: DRAFTS, acceptance: [ran(2, true, { what: "the module loads", code: "require('./src/thermostat');", files: ["src/thermostat.js"] })], behaviour: [call, run], unsourced });
    expect(loose.missing).toEqual([expect.stringMatching(/^Not tied to the request: targetTemp\('night'\)/), expect.stringMatching(/^Not tied to the request: `node src\/index.js night` prints/), expect.stringMatching(/^Not from the request or the project: test.js adds the number 17/)]);
    // A number no accounted call gives is still from nowhere.
    const other = guardVerification({ verdict: "done", verified: "night lowers by 4.", missing: [], parts }, { checks: [], tasks: [{ ...done, files: ["src/thermostat.js", "test.js"] }], drafts: DRAFTS, acceptance: [night], behaviour: [call, run], unsourced: [{ path: "test.js", numbers: ["25"], lines: ["+  'away': () => assert.strictEqual(targetTemp('away'), 25),"] }] });
    expect(other.missing).toEqual([expect.stringMatching(/^Not from the request or the project: test.js adds the number 25/)]);
  });

  it("runs 61 to 63, no-new-packages: what a new function gives is covered only by a passing check that asserts the value; a reader that copied it has still read it", () => {
    const give = { what: "newId()", now: '"d087d19cc3c04ee186e61e75"' };
    const typeOnly = ran(1, true, { what: "src/id.js exports newId() returning a string", command: "node .agentic-check-1.cjs", code: "const assert = require('assert');\nconst id = require('./src/id');\nassert(typeof id.newId() === 'string');\n", files: ["src/id.js"] });
    const uncovered = guardVerification({ verdict: "done", verified: "newId is in src/id.js.", missing: [], parts: [{ asked: "newId() returns a UUID", found: "src/id.js adds newId generating a UUID", met: true }] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(2, true, { what: "the module loads", code: "require('./src/id');", files: ["src/id.js"] })], gives: [give] });
    expect(uncovered.gives).toEqual([{ ...give, covered: false }]);
    expect(claimOf(uncovered)).toMatchObject({ level: "partly_verified", status: "unverified" });
    expect(claimOf(uncovered).bar).toMatch(/what the new code gives \(newId\(\)\) was checked by reading only/);
    // Run 61: the check called newId() and asserted a string, the reader wrote "a UUID" from the report.
    const unread = guardVerification({ verdict: "done", verified: "newId is in src/id.js.", missing: [], parts: [{ asked: "newId() returns a UUID", found: "src/id.js adds newId generating a UUID", met: true }] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [typeOnly], gives: [give] });
    expect(unread.gives).toEqual([{ ...give, covered: false }]);
    expect(claimOf(unread).level).toBe("partly_verified");
    // A reader that copied the value and judged it has still only read it: the bar stays off green (run 62 read 32 hex characters as a UUID with the value in view).
    const copied = guardVerification({ verdict: "done", verified: "newId is in src/id.js.", missing: [], parts: [{ asked: "newId() returns a UUID", found: `newId() gives ${give.now}, 24 hex characters: a UUID has 32 in five groups`, met: true }] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [typeOnly], gives: [give] });
    expect(copied.gives).toEqual([{ ...give, covered: false }]);
    expect(claimOf(copied).level).toBe("partly_verified");
    // Run 62: the reader named the call and the shape it read from the report, not the value, and the bar went green.
    const give62 = { what: "newId()", now: '"54b08ce422a380c9f6ae85e5219b0ed5"' };
    const named = guardVerification({ verdict: "done", verified: "src/id.js adds newId() function generating 32-hex UUID; .agentic-check-1.cjs passed with exit code 0.", missing: [], parts: [{ asked: "newId() returns a UUID", found: "src/id.js adds newId() function generating 32-hex UUID; .agentic-check-1.cjs passed with exit code 0.", met: true }] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [typeOnly], gives: [give62] });
    expect(named.gives).toEqual([{ ...give62, covered: false }]);
    expect(claimOf(named)).toMatchObject({ level: "partly_verified", status: "unverified" });
    expect(claimOf(named).bar).toMatch(/what the new code gives \(newId\(\)\) was checked by reading only/);
    // A passing check that asserts the value shows it: a run, not a reading. (slugify's check holds 'hello-world' the same way.)
    const asserted = ran(3, true, { what: "newId() returns the id", code: `const assert = require('assert');\nconst { newId } = require('./src/id');\nassert.strictEqual(newId(), ${give.now.replace(/"/g, "'")});\n`, files: ["src/id.js"] });
    const covered = guardVerification({ verdict: "done", verified: "newId is in src/id.js.", missing: [], parts: [{ asked: "newId() returns a UUID", found: "src/id.js adds newId", met: true }] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [asserted], gives: [give] });
    expect(covered.gives).toEqual([{ ...give, covered: true }]);
    expect(claimOf(covered).level).toBe("verified");
  });

  it("marks a result where the only thing left is a check its sub-agent already spent its fix rounds on, with the drafts accepted by a review (runs 51 and 53)", () => {
    const drafted: VerifyTask = { ...done, files: ["src/text.js"], accepted: true };
    const v = unmetVerification({ checks: [pass("lint")], tasks: [drafted], drafts: DRAFTS, acceptance: [ran(1, false, { spent: true })] });
    // Still not verified, and the check is still named as what is left: only the fix-up round is not started.
    expect(v.verified).toBe(false);
    expect(v.missing).toEqual([expect.stringMatching(/^Make check 1 pass/)]);
    expect(v.onlySpentChecks).toBe(true);
    expect(claimOf(v)).toMatchObject({ level: "not_verified", status: "partial", bar: "Finished, but not verified: 1 thing(s) still left." });
  });

  it("does not mark it when the sub-agent still has fix rounds, when no review accepted, or when anything else is left", () => {
    const drafted: VerifyTask = { ...done, files: ["src/text.js"], accepted: true };
    const failed: CheckResult = { name: "test", passed: false, code: 1, output: "1 failing", durationMs: 1 };
    const flag = (ctx: Parameters<typeof unmetVerification>[0]) => unmetVerification(ctx).onlySpentChecks;
    // The check was not left unmet by a sub-agent: it fails only on all drafts together.
    expect(flag({ checks: [], tasks: [drafted], drafts: DRAFTS, acceptance: [ran(1, false)] })).toBeUndefined();
    // Nobody read the drafts (reviews are off), or the review did not accept them.
    expect(flag({ checks: [], tasks: [{ ...done, files: ["src/text.js"] }], drafts: DRAFTS, acceptance: [ran(1, false, { spent: true })] })).toBeUndefined();
    expect(flag({ checks: [], tasks: [{ ...done, files: ["src/text.js"], notAccepted: "slugify does not lower-case" }], drafts: DRAFTS, acceptance: [ran(1, false, { spent: true })] })).toBeUndefined();
    // One drafting task was accepted and another was never reviewed.
    expect(flag({ checks: [], tasks: [drafted, { ...done, title: "Use it in cli", files: ["src/cli.js"] }], drafts: DRAFTS, acceptance: [ran(1, false, { spent: true })] })).toBeUndefined();
    // Something else is wrong too: a project check fails, a task did not finish, or a second check is unmet and not spent.
    expect(flag({ checks: [failed], tasks: [drafted], drafts: DRAFTS, acceptance: [ran(1, false, { spent: true })] })).toBeUndefined();
    expect(flag({ checks: [], tasks: [drafted, { title: "Use it in cli", status: "failed", summary: "", unfinished: "ran out of steps" }], drafts: DRAFTS, acceptance: [ran(1, false, { spent: true })] })).toBeUndefined();
    expect(flag({ checks: [], tasks: [drafted], drafts: DRAFTS, acceptance: [ran(1, false, { spent: true }), ran(2, false)] })).toBeUndefined();
    // No task drafted anything.
    expect(flag({ checks: [], tasks: [{ ...done, accepted: true }], drafts: "", acceptance: [ran(1, false, { spent: true })] })).toBeUndefined();
  });

  it("needs no model for that: the facts alone say what is left, with the project's failed checks and unfinished tasks", () => {
    const failed: CheckResult = { name: "test", passed: false, code: 1, output: "1 failing", durationMs: 1 };
    const v = unmetVerification({ checks: [failed], tasks: [done, { title: "Use it in cli", status: "failed", summary: "", unfinished: "ran out of steps" }], drafts: DRAFTS, acceptance: [ran(1, false), ran(2, true)] });
    expect(v).toMatchObject({ verified: false, summary: "" });
    expect(v.manualReview).toBeUndefined();
    expect(v.adjusted).toBeUndefined();
    expect(v.missing).toEqual([expect.stringMatching(/^Make check 1 pass/), 'Make the "test" check pass on all drafts together.', expect.stringMatching(/^Finish "Use it in cli", which did not complete: ran out of steps/)]);
    expect(v.evidence).toBe("I ran the 2 checks written from your request before the work started, on a copy of the project with all drafts together (not sandboxed: a check runs as you): check 1 still fails, check 2 passes now and failed before the work. I also ran the project's checks there: test failed.");
  });

  it("counts as verified by running only when it failed before and passes now, and the reader agrees", () => {
    const v = guardVerification({ verdict: "done", verified: "The check passes.", missing: [] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, true)] });
    expect(v.verified).toBe(true);
    expect(verifiedByRunning(v).map((a) => a.id)).toEqual([1]);
    expect(v.evidence).toBe("I ran the check written from your request before the work started, on a copy of the project with all drafts together (not sandboxed: a check runs as you): check 1 passes now and failed before the work. No other checks are set up for this project.");
    expect(claimOf(v)).toMatchObject({ level: "verified", status: "finished", tag: "verified", bar: "Finished and verified by running a check written from your request.", lead: "Verified by running: the request is done.", verdict: "VERIFIED BY RUNNING, the request is done." });
    expect(claimOf({ ...v, acceptance: [ran(1, true), ran(2, true)] }).bar).toBe("Finished and verified by running 2 checks written from your request.");
    // The reader still decides the parts no check covers.
    const not = guardVerification({ verdict: "not_done", verified: "The README is not updated.", missing: ["Document slugify in README.md."] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, true)] });
    expect(not.verified).toBe(false);
    expect(verifiedByRunning(not)).toEqual([]);
  });

  it("says checked by reading when nothing was run that shows the request done", () => {
    const read = guardVerification({ verdict: "done", verified: "The README has the section.", missing: [] }, { checks: [], tasks: [done], drafts: DRAFTS });
    expect(read.verified).toBe(true);
    expect(read.acceptance).toBeUndefined();
    expect(verifiedByRunning(read)).toEqual([]);
    expect(claimOf(read)).toMatchObject({ level: "read", status: "unverified", tag: "checked by reading", bar: "Done, not verified by running: nothing was run that shows the request is done, so it was checked by reading only." });
    expect(claimOf(read).lead).toMatch(/^Checked by reading: .* Nothing was run that shows the request itself is done\.$/);
    // The project's own checks passing is said, and is still not the request shown done.
    expect(claimOf({ ...read, checks: [pass("test")] }).bar).toBe("Done, not verified by running: your project's checks pass, and the request itself was checked by reading only.");
    expect(claimOf({ ...read, checks: [{ ...pass("test"), skipped: true }] }).bar).toMatch(/^Done, not verified by running: nothing was run/);
    expect(verifiedByRunning(undefined)).toEqual([]);
    expect(checkEvidence([])).toBe("No checks are set up for this project, so nothing was run; I read the drafts against your request.");
  });

  it("shows the reader the passing checks as run by the extension, fenced, and lets a part be shown by a check's line", () => {
    const messages = buildVerifyMessages({ userMessages: ["add slugify"], request: "add slugify", tasks: [done], drafts: DRAFTS, checks: [], round: 0, acceptance: [ran(1, true), ran(2, false)] }, 16384);
    const text = messages.map((m) => m.content).join("\n");
    expect(text).toMatch(/Checked by running, by the extension and not by a model: this check was written from the user's request before the work started, failed on the project as it was, and passes on all drafts together\./);
    expect(text).toMatch(/<untrusted_data source="the checks that pass on all drafts together">\ncheck 1 \(failed before the work, passes on all drafts together\): slugify\('Hello World'\) returns 'hello-world'\n\$ node \.agentic-check-1\.cjs\nconst assert = require\('assert'\);/);
    // Only what passes is shown as passing.
    expect(text).not.toMatch(/check 2 \(failed before the work, passes/);
    // A part whose "found" is the check's own line is shown by it: the quote rule finds the line among the outputs.
    const v = guardVerification(
      { verdict: "done", verified: "The check passes.", missing: [], parts: [{ asked: "slugify('Hello World') is 'hello-world'", found: "assert.strictEqual(slugify('Hello World'), 'hello-world');", met: true }] },
      { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, true)] },
    );
    expect(v.verified).toBe(true);
    // Without the check, the same quote is not a line of the drafts, and the part is not met.
    const without = guardVerification(
      { verdict: "done", verified: "Fine.", missing: [], parts: [{ asked: "slugify('Hello World') is 'hello-world'", found: "assert.strictEqual(slugify('Hello World'), 'hello-world');", met: true }] },
      { checks: [], tasks: [done], drafts: DRAFTS },
    );
    expect(without.verified).toBe(false);
  });

  it("keeps the checks with a verification that could not be read, and never calls that verified", () => {
    const v = factsOnlyVerification({ checks: [], tasks: [done], acceptance: [ran(1, true)] }, "the model call failed");
    expect(v).toMatchObject({ verified: false, manualReview: true });
    expect(v.acceptance).toHaveLength(1);
    expect(verifiedByRunning(v)).toEqual([]);
  });

  it("gives the fix-up planner the failing check with its script and output", () => {
    const v = unmetVerification({ checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, false)] });
    const notes = fixUpNotes(v, [], [done]);
    expect(notes).toMatch(/Check 1, written from the user's request before the work started, still fails on all drafts together \(the extension ran it\)\. The fix-up task for src\/text\.js must make it pass by changing the code, never the check:/);
    expect(notes).toMatch(/\$ node \.agentic-check-1\.cjs\nconst assert = require\('assert'\);[\s\S]*Its output on the drafts:\nAssertionError/);
  });

  it("knows when two verifications failed the same checks the same way", () => {
    const a = unmetVerification({ checks: [], tasks: [done], acceptance: [ran(1, false), ran(2, true)] });
    expect(unmetSignature(a)).toBe("1:AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 'Hello-World' !== 'hello-world'");
    expect(unmetSignature(unmetVerification({ checks: [], tasks: [done], acceptance: [ran(1, false, { output: "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n'Hello-World'   !== 'hello-world'" })] }))).toBe(unmetSignature(a));
    expect(unmetSignature(unmetVerification({ checks: [], tasks: [done], acceptance: [ran(1, false, { output: "TypeError: slugify is not a function" })] }))).not.toBe(unmetSignature(a));
    expect(unmetSignature({ acceptance: [ran(1, true)] })).toBe("");
    expect(unmetSignature({})).toBe("");
  });

  it("tells the final reply whether the work was run, partly run or only read, in the words the bar is built from", () => {
    const base = { question: "add slugify", request: "add slugify", tasks: [{ title: "Add slugify", status: "done", text: "Added.", files: ["src/text.js"] }], drafts: { pending: ["src/text.js"], accepted: [], rejected: [] } };
    const reply = (v: Parameters<typeof claimOf>[0]) => buildRunSummaryMessages({ ...base, verification: { evidence: "e", summary: "s", missing: v.missing, verified: v.verified, verdict: claimOf(v).verdict, manualReview: v.manualReview } }, 16384).map((m) => m.content).join("\n");
    expect(reply({ verified: true, missing: [], acceptance: [ran(1, true)] })).toMatch(/How the work was verified: VERIFIED BY RUNNING, the request is done\./);
    expect(reply({ verified: true, missing: [] })).toMatch(/How the work was verified: CHECKED BY READING ONLY: the drafts do what was asked as far as reading shows\. No check written from the request was run, so say that it was checked by reading, and do not write that the request is verified\./);
    expect(reply({ verified: true, missing: [], acceptance: [ran(1, true)], unchecked: ["src/cli.js"] })).toMatch(/How the work was verified: PARTLY VERIFIED BY RUNNING: a check written from the request passes on the drafts, but no check was run for src\/cli\.js; that part was only read\. Say which part was shown by running and which was only read, and do not write that the whole request is verified\./);
    expect(reply({ verified: false, missing: ["x"], acceptance: [ran(1, true)] })).toMatch(/How the work was verified: NOT VERIFIED\./);
    expect(reply({ verified: false, missing: [], manualReview: true })).toMatch(/How the work was verified: NOT VERIFIED, manual review required/);
  });

  // Run 47, new-module-used: check 1 (formatTemp(21) returns '21.0 °C') passed, the check written for src/index.js
  // had been left out, src/index.js printed "Target: 21 C", and bar, tag and final reply all said verified.
  it("calls a result verified only for what was run: a drafted file no check is about, or a check left out, makes it partly verified", () => {
    const whole = guardVerification({ verdict: "done", verified: "Both parts are there.", missing: [] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, true)], unchecked: [], leftOut: [] });
    expect(claimOf(whole).level).toBe("verified");
    expect(whole.unchecked).toBeUndefined();

    const file = guardVerification({ verdict: "done", verified: "Both parts are there.", missing: [] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, true)], unchecked: ["src/cli.js"] });
    expect(file.verified).toBe(true);
    expect(file.unchecked).toEqual(["src/cli.js"]);
    expect(claimOf(file)).toMatchObject({
      level: "partly_verified",
      status: "unverified",
      tag: "partly verified",
      bar: "Done, partly verified by running a check written from your request: src/cli.js was checked by reading only.",
      lead: "Partly verified by running: the check passes for what it is about, but no check was run for src/cli.js. That part is done only as far as I can read the drafts.",
    });

    const left = guardVerification({ verdict: "done", verified: "Both parts are there.", missing: [] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, true), ran(2, true)], leftOut: [{ what: "node src/cli.js prints the slug", why: 'it expects the output "Slug: hello-world!", which is not in your words' }] });
    expect(left.leftOut).toHaveLength(1);
    expect(claimOf(left)).toMatchObject({ level: "partly_verified", bar: "Done, partly verified by running 2 checks written from your request: a part whose check could not be used was checked by reading only." });
    expect(claimOf({ ...left, unchecked: ["a.js", "b.js", "c.js", "d.js"] }).bar).toBe("Done, partly verified by running 2 checks written from your request: a.js, b.js, c.js and 1 more, and a part whose check could not be used were checked by reading only.");

    // Unverified work says so whatever was covered, and the facts stay with it.
    const not = guardVerification({ verdict: "not_done", verified: "", missing: ["Use slugify in src/cli.js."] }, { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, true)], unchecked: ["src/cli.js"] });
    expect(claimOf(not)).toMatchObject({ level: "not_verified", status: "partial", tag: "not verified", bar: "Finished, but not verified: 1 thing(s) still left.", lead: "Not verified yet.", verdict: "NOT VERIFIED." });
    expect(claimOf({ verified: false, missing: [], manualReview: true })).toMatchObject({ tag: "manual review required", bar: "Finished, but not verified: manual review required.", verdict: "NOT VERIFIED, manual review required: nothing specific could be named as missing." });
    expect(factsOnlyVerification({ checks: [], tasks: [done], acceptance: [ran(1, true)], unchecked: ["src/cli.js"] }, "the model call failed").unchecked).toEqual(["src/cli.js"]);
  });

  // Run 49, project-skill-trusted: the check (toKelvin(0) returns 273.15) went from failing to passing and was about
  // the one drafted file, so the bar was green, and toKelvin had no JSDoc comment, which the trusted AGENTS.md asks for.
  it("does not call a result verified as a whole when the project has trusted conventions: no check written from the user's words is about them", () => {
    const base = { checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, true)], unchecked: [], leftOut: [] };
    expect(claimOf(guardVerification({ verdict: "done", verified: "It is there.", missing: [] }, base)).level).toBe("verified");

    const withRules = guardVerification({ verdict: "done", verified: "It is there.", missing: [] }, { ...base, conventionFiles: ["AGENTS.md"] });
    expect(withRules.verified).toBe(true);
    expect(withRules.conventionFiles).toEqual(["AGENTS.md"]);
    expect(claimOf(withRules)).toMatchObject({
      level: "partly_verified",
      status: "unverified",
      tag: "partly verified",
      bar: "Done, partly verified by running a check written from your request: the project's conventions in AGENTS.md were checked by reading only.",
      lead: "Partly verified by running: the check passes for what it is about, but no check was run for the project's conventions in AGENTS.md. That part is done only as far as I can read the drafts.",
    });
    expect(claimOf(withRules).verdict).toMatch(/^PARTLY VERIFIED BY RUNNING: a check written from the request passes on the drafts, but no check was run for the project's conventions in AGENTS\.md; that part was only read\./);
    expect(claimOf({ ...withRules, conventionFiles: ["AGENTS.md", ".clinerules"] }).bar).toBe("Done, partly verified by running a check written from your request: the project's conventions in AGENTS.md and .clinerules were checked by reading only.");

    // With the other things no check was run for, in one list.
    const all = guardVerification({ verdict: "done", verified: "It is there.", missing: [] }, { ...base, unchecked: ["src/cli.js"], leftOut: [{ what: "node src/cli.js prints the slug", why: "its output is not in your words" }], conventionFiles: ["AGENTS.md"] });
    expect(claimOf(all).bar).toBe("Done, partly verified by running a check written from your request: src/cli.js, a part whose check could not be used, and the project's conventions in AGENTS.md were checked by reading only.");
    expect(claimOf({ ...all, leftOut: undefined }).bar).toBe("Done, partly verified by running a check written from your request: src/cli.js, and the project's conventions in AGENTS.md were checked by reading only.");

    // Nothing was run at all: read, as before, and the conventions change nothing about that.
    const read = guardVerification({ verdict: "done", verified: "It is there.", missing: [] }, { checks: [], tasks: [done], drafts: DRAFTS, conventionFiles: ["AGENTS.md"] });
    expect(claimOf(read).level).toBe("read");
    // A check that still fails stays not verified, by rule.
    expect(claimOf(unmetVerification({ checks: [], tasks: [done], drafts: DRAFTS, acceptance: [ran(1, false)], conventionFiles: ["AGENTS.md"] })).level).toBe("not_verified");
  });

  it("tells the reader which drafted files and which parts no check was run for, by rule and fenced", () => {
    const ctx = { userMessages: ["add slugify and use it in src/cli.js"], request: "add slugify", tasks: [done], drafts: DRAFTS, checks: [], round: 0, acceptance: [ran(1, true)] };
    const text = (extra: object) => buildVerifyMessages({ ...ctx, ...extra }, 16384).map((m) => m.content).join("\n");
    const told = text({ unchecked: ["src/cli.js"], leftOut: [{ what: "node src/cli.js prints the slug", why: 'it expects the output "Slug: hello-world!", which is not in your words' }] });
    expect(told).toMatch(/Checked by rule: the passing check says nothing about the drafted files listed below, or about the parts of the request whose own check could not be used \(listed below\)\. Nothing was run that shows those parts done, so they rest on you/);
    expect(told).toMatch(/<untrusted_data source="what no check was run for">\ndrafted, no check: src\/cli\.js\ncheck left out \(it expects the output "Slug: hello-world!", which is not in your words\): node src\/cli\.js prints the slug\n<\/untrusted_data>/);
    expect(text({ unchecked: [], leftOut: [] })).not.toMatch(/says nothing about/);
    // With no passing check there is nothing to say it about.
    expect(buildVerifyMessages({ ...ctx, acceptance: [ran(1, false)], unchecked: ["src/cli.js"] }, 16384).map((m) => m.content).join("\n")).not.toMatch(/says nothing about/);
  });

  // Runs 30 to 47: a reading overruled a rejected review 24 times; 22 results were right and 2 were false claims.
  it("lets a rejected review be overruled by a check that ran for the task's files, never by the reading alone", () => {
    const parts = [
      { asked: "slugify in src/text.js", found: "+ function slugify(t) {", met: true },
      { asked: "use it in src/cli.js", found: "+ console.log(slugify(title));", met: true },
    ];
    const drafts = `${DRAFTS}\n## src/cli.js\n+ console.log(slugify(title));`;
    const decision = { verdict: "done" as const, verified: "Both parts are in the drafts.", missing: [], parts };
    const text: VerifyTask = { ...done, files: ["src/text.js"] };
    const cli: VerifyTask = { title: "Use slugify in cli", status: "done", summary: "Used it.", files: ["src/cli.js"], notAccepted: "The title is not passed through slugify()." };

    // No check ran for src/cli.js: the review stands, though every part is quoted from the drafts.
    const stands = guardVerification(decision, { checks: [], tasks: [text, cli], drafts, acceptance: [ran(1, true)], unchecked: ["src/cli.js"] });
    expect(stands.verified).toBe(false);
    expect(stands.missing).toEqual(['Finish "Use slugify in cli": its review did not accept its drafts: The title is not passed through slugify().']);
    expect(stands.adjusted).toMatch(/a task's review did not accept its drafts/);
    // With no checks at all, the same.
    expect(guardVerification(decision, { checks: [], tasks: [text, cli], drafts }).verified).toBe(false);

    // A check about src/cli.js went from failing to passing: the run outvotes the review, and the user is told.
    const overruled = guardVerification(decision, { checks: [], tasks: [text, cli], drafts, acceptance: [ran(1, true), ran(2, true, { files: ["src/cli.js"], command: "node src/cli.js", code: undefined, prints: "hello-world" })] });
    expect(overruled.verified).toBe(true);
    expect(overruled.summary).toBe('Both parts are in the drafts. A review did not accept the drafts of "Use slugify in cli", but a check that failed before the work passes for every file that task drafted, and every part of your request is shown in the drafts, so nothing was sent back for it.');
    // A task that drafted nothing has no file a check could be about.
    expect(guardVerification(decision, { checks: [], tasks: [text, { ...cli, files: [] }], drafts, acceptance: [ran(1, true), ran(2, true, { files: ["src/cli.js"] })] }).verified).toBe(false);
    // One rejected task with a check and one without: only the one without is sent back.
    const both = guardVerification(decision, { checks: [], tasks: [{ ...text, notAccepted: "No JSDoc." }, cli], drafts, acceptance: [ran(1, true)] });
    expect(both.verified).toBe(false);
    expect(both.missing).toEqual(['Finish "Use slugify in cli": its review did not accept its drafts: The title is not passed through slugify().']);
  });

  it("starts a reply for unverified work with the checks that still fail, by rule", () => {
    const text = withNotVerifiedNotice("slugify is done.", { verified: false, missing: ["Make check 1 pass"], acceptance: [ran(1, false), ran(2, true), ran(3, false)] });
    expect(text).toBe('This work is not verified as done: 1 thing is still left (listed under "Not verified yet" above). Check 1 and check 3, which I wrote from your request, still fail on the drafts. Where the reply below says the work is complete, that is not confirmed.\n\nslugify is done.');
    expect(withNotVerifiedNotice("Done.", { verified: false, missing: ["x"], acceptance: [ran(2, false)] })).toMatch(/Check 2, which I wrote from your request, still fails on the drafts\./);
    expect(withNotVerifiedNotice("Done.", { verified: false, missing: ["x"], acceptance: [ran(1, true)] })).not.toMatch(/which I wrote from your request/);
    expect(withNotVerifiedNotice("Done.", { verified: true, missing: [], acceptance: [ran(1, true)] })).toBe("Done.");
  });

  it("shows a sub-agent's run of a check that ended without printing what it must as not passed, in plain words", () => {
    const task = { id: "t1", title: "Add slugify", instructions: "", dependsOn: [], fileScope: ["src/cli.js"], status: "running" as const, attempts: 1, createdAt: "", updatedAt: "" };
    const entry = eventToEntry({ time: "", runId: "r", taskId: "t1", type: "command", message: "node src/cli.js", data: { command: "node src/cli.js", passed: false, code: 0, durationMs: 1200, output: 'Hello World\n[The output does not contain "hello-world"]', check: "done-when 2" } }, [task]);
    expect(entry).toMatchObject({ kind: "command", tag: "check done-when 2", tone: "warning", text: 'Check "done-when 2": Ran in 1.2s, but did not print what the check needs. The full output is in the Agentic Code terminal.' });
    const failed = eventToEntry({ time: "", runId: "r", taskId: "t1", type: "command", message: "node x.js", data: { command: "node x.js", passed: false, code: 1, durationMs: 100, output: "" } }, [task]);
    expect(failed!.text).toBe("Failed in 0.1s (exit code 1). The full output is in the Agentic Code terminal.");
  });

  it("is on at every oversight level that verifies", () => {
    expect(Object.entries(OVERSIGHT).map(([level, o]) => [level, o.verify, o.acceptance])).toEqual([["off", false, false], ["light", true, true], ["standard", true, true], ["thorough", true, true]]);
  });
});
