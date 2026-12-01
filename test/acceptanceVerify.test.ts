import { describe, expect, it } from "vitest";
import { AcceptanceRun } from "../src/coordinator/acceptance";
import { CheckResult } from "../src/checks/runner";
import { eventToEntry } from "../src/chat/eventFeed";
import { withNotVerifiedNotice } from "../src/chat/runLoop";
import { buildRunSummaryMessages } from "../src/chat/synthesis";
import { unmetSignature } from "../src/chat/verifier";
import { buildVerifyMessages, checkEvidence, factsOnlyVerification, finishedText, fixUpNotes, guardVerification, unmetVerification, verifiedByRunning, VerifyTask } from "../src/coordinator/verify";
import { OVERSIGHT } from "../src/userSettings";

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
    expect(finishedText(v)).toBe("Finished and verified by running a check written from your request.");
    expect(finishedText({ ...v, acceptance: [ran(1, true), ran(2, true)] })).toBe("Finished and verified by running 2 checks written from your request.");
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
    expect(finishedText(read)).toBe("Finished. Checked by reading only: nothing was run that shows the request is done.");
    // The project's own checks passing is said, and is still not the request shown done.
    expect(finishedText({ ...read, checks: [pass("test")] })).toBe("Finished. Your project's checks pass, and the request itself was checked by reading only.");
    expect(finishedText({ ...read, checks: [{ ...pass("test"), skipped: true }] })).toMatch(/^Finished\. Checked by reading only/);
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

  it("tells the final reply whether the work was run or only read", () => {
    const base = { question: "add slugify", request: "add slugify", tasks: [{ title: "Add slugify", status: "done", text: "Added.", files: ["src/text.js"] }], drafts: { pending: ["src/text.js"], accepted: [], rejected: [] } };
    const reply = (verification: { verified: boolean; byRunning?: number }) => buildRunSummaryMessages({ ...base, verification: { evidence: "e", summary: "s", missing: [], ...verification } }, 16384).map((m) => m.content).join("\n");
    expect(reply({ verified: true, byRunning: 1 })).toMatch(/How the work was verified: VERIFIED BY RUNNING, the request is done\./);
    expect(reply({ verified: true, byRunning: 0 })).toMatch(/How the work was verified: CHECKED BY READING ONLY: the drafts do what was asked as far as reading shows\. No check written from the request was run, so say that it was checked by reading, and do not write that the request is verified\./);
    expect(reply({ verified: true })).toMatch(/CHECKED BY READING ONLY/);
    expect(reply({ verified: false, byRunning: 0 })).toMatch(/How the work was verified: NOT VERIFIED\./);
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
