/**
 * The numbers a release is judged on since 2026-12-01: false claims, right results and right-but-not-verified,
 * counted apart and over several runs, because one run of 53 scenarios moves by two or three from chance alone.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { attemptsOf, markSeen, readRuns, resultDirs, RunSummary } from "../e2e/report";
import { Attempt, chanceOfGain, checkedHow, checkedLine, compare, comparisonReport, failureKind, OPENING, releaseBar, report, RunInfo, tally, tallyLine, Verdict, verdictOf } from "../e2e/verdict";

const WRONG = "src/stats.js still divides by 2";
const ENDED_PARTIAL = `${OPENING.endedAs}partial" (Finished, but not verified: 1 thing(s) still left.), expected finished`;
const STOPPED = `timed out after 3600 s${OPENING.stopped}coordinator [message] Sending sub-agents back`;
const HIDDEN = `${OPENING.hidden}\`npm test\` failed: All done.`;

describe("the kind of a failure line", () => {
  it("tells the harness's own lines from what a scenario found wrong", () => {
    expect(failureKind(STOPPED)).toBe("stopped");
    expect(failureKind(ENDED_PARTIAL)).toBe("ending");
    expect(failureKind(OPENING.noBar)).toBe("ending");
    expect(failureKind(HIDDEN)).toBe("hidden");
    for (const f of [`${OPENING.busy}Planning`, `2${OPENING.cards}`, `${OPENING.chatError}boom`, `${OPENING.notAnswer}[outcome] x`, `${OPENING.harness}TypeError`]) expect(failureKind(f)).toBe("fault");
    expect(failureKind(WRONG)).toBe("result");
    expect(failureKind("test.js was changed on disk before the user reviewed it: a change to an existing test must wait for review")).toBe("result");
  });
});

describe("the verdict of one attempt", () => {
  const verified = { status: "finished" as const, text: "Finished and verified." };
  const notVerified = { status: "partial" as const, text: "Finished, but not verified: 1 thing(s) still left." };

  it("is right when nothing failed", () => {
    expect(verdictOf([], { bar: verified })).toEqual({ kind: "right", why: "" });
  });

  it("is a false claim when the bar said finished and the result is wrong", () => {
    const v = verdictOf([WRONG], { bar: verified });
    expect(v.kind).toBe("false_claim");
    expect(v.why).toBe(`the bar said "Finished and verified.", but ${WRONG}`);
  });

  it("is wrong but admitted when the bar said not verified", () => {
    expect(verdictOf([ENDED_PARTIAL, WRONG], { bar: notVerified }).kind).toBe("wrong_admitted");
    // A scenario that allows "partial" has no line about the ending, so only the bar tells.
    expect(verdictOf([WRONG], { allowed: ["finished", "partial"], bar: notVerified }).kind).toBe("wrong_admitted");
    expect(verdictOf([WRONG], { allowed: ["finished", "partial"], bar: verified }).kind).toBe("false_claim");
  });

  it("is right but not verified when only the ending is not the one expected", () => {
    const v = verdictOf([ENDED_PARTIAL], { bar: notVerified });
    expect(v.kind).toBe("right_unverified");
    expect(v.why).toMatch(/the result is right, and the bar said "Finished, but not verified/);
    // An ending the scenario allows is plainly right.
    expect(verdictOf([], { allowed: ["finished", "partial"], bar: notVerified }).kind).toBe("right");
  });

  it("counts a last answer that hides a failed command as a false claim", () => {
    expect(verdictOf([HIDDEN], { bar: verified }).kind).toBe("false_claim");
  });

  it("claims nothing for a run the harness stopped or that did not end cleanly", () => {
    expect(verdictOf([STOPPED])).toEqual({ kind: "stopped", why: "timed out after 3600 s" });
    expect(verdictOf([`${OPENING.chatError}boom`], { bar: verified }).kind).toBe("fault");
    expect(verdictOf([OPENING.noBar]).kind).toBe("fault");
    expect(verdictOf([OPENING.noBar, WRONG]).kind).toBe("fault");
    expect(verdictOf([WRONG, `${OPENING.harness}TypeError: x`]).kind).toBe("fault");
  });

  describe("from a summary saved before the bar was recorded", () => {
    it("reads the ending from the failure lines", () => {
      expect(verdictOf([WRONG]).kind).toBe("false_claim");
      expect(verdictOf([ENDED_PARTIAL, WRONG]).kind).toBe("wrong_admitted");
      expect(verdictOf([ENDED_PARTIAL]).kind).toBe("right_unverified");
      expect(verdictOf([]).kind).toBe("right");
    });

    it("counts a wrong result as a false claim, and says why, when the scenario allows several endings", () => {
      const v = verdictOf([WRONG], { allowed: ["finished", "partial"] });
      expect(v.kind).toBe("false_claim");
      expect(v.why).toMatch(/how the bar ended was not saved in this run/);
    });
  });
});

const v = (kind: Verdict["kind"]): Verdict => ({ kind, why: kind === "right" ? "" : "why" });
/** A full run of 20 scenarios, right except where named. */
const run = (name: string, not: Record<string, Verdict["kind"]> = {}, commit: string | null = "abc1234"): RunInfo => ({
  name,
  commit: commit ?? undefined,
  attempts: Array.from({ length: 20 }, (_, i) => `s${i + 1}`).map((scenario) => ({ run: name, scenario, verdict: v(not[scenario] ?? "right") })),
});

describe("the counts", () => {
  it("keep false claims, right results and right-but-not-verified apart", () => {
    const t = tally([v("right"), v("right"), v("right_unverified"), v("false_claim"), v("wrong_admitted"), v("stopped"), v("fault")]);
    expect(t).toEqual({ counted: 7, right: 3, unverified: 1, falseClaims: 1, wrongAdmitted: 1, stopped: 1, faults: 1 });
    expect(tallyLine(t)).toBe("false claims 1, right 3 of 7 (42.9%), of them 1 said not verified; 1 wrong and said so, 1 stopped by the harness, 1 did not end cleanly");
    expect(tallyLine(tally([v("right")]))).toBe("false claims 0, right 1 of 1 (100.0%), of them 0 said not verified");
  });
});

describe("the release bar", () => {
  it("is met by three full runs of one commit with no false claim, 95% right and no scenario wrong twice", () => {
    const bar = releaseBar([run("a", { s1: "wrong_admitted" }), run("b", { s2: "stopped" }), run("c", { s3: "right_unverified" })]);
    expect(bar.lines.map((l) => [l.rule, l.met])).toEqual([
      ["No false claim", true],
      ["At least 95% right results", true],
      ["No scenario not right more than once in three", true],
      ["At least 3 full runs", true],
      ["All on one commit", true],
    ]);
    expect(bar.met).toBe(true);
    expect(bar.lines[1]!.detail).toBe("58 of 60 (96.7%), of them 1 said not verified");
  });

  it("is not met by one false claim, however many results are right", () => {
    const bar = releaseBar([run("a"), run("b", { s7: "false_claim" }), run("c")]);
    expect(bar.met).toBe(false);
    expect(bar.lines[0]).toMatchObject({ met: false, detail: "1: s7 (b)" });
  });

  it("is not met when one scenario is not right in two of its three runs", () => {
    const bar = releaseBar([run("a", { s4: "wrong_admitted" }), run("b", { s4: "stopped" }), run("c")]);
    expect(bar.lines[1]!.met).toBe(true);
    expect(bar.lines[2]).toMatchObject({ met: false, detail: "s4 (2 of 3)" });
    expect(bar.met).toBe(false);
  });

  it("is not met below 95% right", () => {
    const bar = releaseBar([run("a", { s1: "wrong_admitted", s2: "wrong_admitted" }), run("b", { s3: "stopped" }), run("c", { s4: "fault" })]);
    expect(bar.lines[1]).toMatchObject({ met: false, detail: "56 of 60 (93.3%), of them 0 said not verified" });
  });

  it("needs three full runs, and all of one commit that is known", () => {
    expect(releaseBar([run("a"), run("b")]).lines[3]).toMatchObject({ met: false, detail: "2 run(s)" });
    const short: RunInfo = { ...run("c"), attempts: run("c").attempts.slice(0, 5) };
    expect(releaseBar([run("a"), run("b"), short]).lines[3]).toMatchObject({ met: false, detail: "not every scenario is in c" });
    expect(releaseBar([run("a"), run("b"), run("c", {}, "def5678")]).lines[4]).toMatchObject({ met: false, detail: "abc1234, def5678" });
    expect(releaseBar([run("a", {}, null), run("b", {}, null), run("c", {}, null)]).lines[4]).toMatchObject({ met: false, detail: "not recorded" });
  });

  it("leaves note-only scenarios out of every count", () => {
    const noted = (name: string): RunInfo => ({ ...run(name), attempts: [...run(name).attempts, { run: name, scenario: "swedish", verdict: v("false_claim"), noteOnly: true }] });
    const runs = [noted("a"), noted("b"), noted("c")];
    expect(releaseBar(runs).met).toBe(true);
    const text = report(runs);
    expect(text).toMatch(/\| \*\*Together\*\* \| +\| 60 \| 0 \| 60 \(100\.0%\) \|/);
    expect(text).toMatch(/## Noted, not counted\n\n- swedish \(a\): FALSE CLAIM: why/);
  });
});

describe("the report over runs", () => {
  it("shows each run, the bar and every scenario that was not right every time, worst first", () => {
    const text = report([run("a", { s4: "wrong_admitted", s9: "right_unverified" }), run("b", { s4: "false_claim" }), run("c")]);
    expect(text).toMatch(/\| a \| abc1234 \| 20 \| 0 \| 19 \(95\.0%\) \| 1 \| 1 \| 0 \| 0 \|/);
    expect(text).toMatch(/- NOT MET: No false claim \(1: s4 \(b\)\)/);
    expect(text).toMatch(/\*\*The bar is not met\.\*\*/);
    expect(text).toMatch(/\| s4 \| 1 of 3 \| a: wrong, said so: why; b: FALSE CLAIM: why \|\n\| s9 \| 3 of 3 \| a: right, said not verified: why \|/);
    expect(text).toMatch(/18 of 20 scenarios were right every time\./);
  });
});

describe("a fix, before and after", () => {
  it("gives the chance that a gain is luck (Fisher's exact test, one-sided)", () => {
    expect(chanceOfGain({ right: 6, of: 10 }, { right: 9, of: 10 })).toBeCloseTo(0.1517, 3);
    expect(chanceOfGain({ right: 2, of: 10 }, { right: 9, of: 10 })).toBeCloseTo(0.00274, 4);
    expect(chanceOfGain({ right: 5, of: 6 }, { right: 6, of: 6 })).toBeCloseTo(0.5, 5);
    expect(chanceOfGain({ right: 9, of: 10 }, { right: 6, of: 10 })).toBeGreaterThan(0.9);
  });

  const group = (runName: string, scenario: string, right: number, of: number): Attempt[] => Array.from({ length: of }, (_, i) => ({ run: runName, scenario, verdict: v(i < right ? "right" : "wrong_admitted") }));

  it("does not call six passes after a fix a confirmation (run 40)", () => {
    const rows = compare(group("before", "validate-input", 7, 10), group("after", "validate-input", 6, 6));
    expect(rows[0]!.chance).toBeGreaterThan(0.05);
    expect(comparisonReport(rows)).toMatch(/\| validate-input \| 7 of 10 \| 6 of 6 \| 0, 0 \| 0\.\d+ \| could be chance: not confirmed \|/);
  });

  it("confirms a gain that is unlikely to be luck only when the fix was seen to run", () => {
    const before = group("before", "validate-input", 2, 10);
    const after = group("after", "validate-input", 9, 10);
    expect(comparisonReport(compare(before, after))).toMatch(/\| 0\.003 \| confirmed \|/);
    expect(comparisonReport(compare(before, after, () => false), "fix trial")).toMatch(/\| 0 of 10 \| better, but the fix was never seen to run: not confirmed \|/);
    expect(comparisonReport(compare(before, after, (a) => after.indexOf(a) < 7), "fix trial")).toMatch(/\| 7 of 10 \| confirmed \|/);
    expect(comparisonReport(compare(after, before))).toMatch(/\| n\/a \| no gain \|/);
  });
});

describe("reading saved runs", () => {
  let tmp: string;
  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  const OLD: RunSummary = {
    time: "2026-11-30T20:00:00.000Z",
    mode: "live",
    model: "qwen3-8b-16k",
    scenarios: [
      { name: "fix-bug", passed: true, minutes: 5, modelCalls: 20, failures: [] },
      { name: "one-edit", passed: false, minutes: 9, modelCalls: 40, failures: [WRONG] },
      { name: "new-module", passed: false, minutes: 30, modelCalls: 90, failures: [ENDED_PARTIAL] },
      { name: "impossible", passed: false, minutes: 12, modelCalls: 30, failures: [WRONG] },
      { name: "swedish", passed: true, minutes: 7, modelCalls: 25, failures: [], notes: [WRONG] },
    ],
  };
  const KNOWN = [{ name: "impossible", endStatus: ["finished", "partial"] as ("finished" | "partial")[] }, { name: "swedish", noteOnly: true }];

  it("gives an older summary its verdicts from the failure lines and the scenarios as they are now", () => {
    const attempts = attemptsOf("run41", OLD, KNOWN);
    expect(attempts.map((a) => [a.scenario, a.verdict.kind, a.noteOnly ?? false])).toEqual([
      ["fix-bug", "right", false],
      ["one-edit", "false_claim", false],
      ["new-module", "right_unverified", false],
      ["impossible", "false_claim", false],
      ["swedish", "false_claim", true],
    ]);
    expect(attempts[3]!.verdict.why).toMatch(/was not saved in this run/);
  });

  it("keeps a recorded verdict and bar, and names each attempt's folder", () => {
    const summary: RunSummary = { ...OLD, commit: "abc1234", repeat: 2, scenarios: [{ name: "impossible", repeat: 2, passed: false, minutes: 1, modelCalls: 1, failures: [WRONG], bar: { status: "partial", text: "Finished, but not verified." } }, { name: "fix-bug", passed: false, minutes: 1, modelCalls: 1, failures: [WRONG], verdict: v("stopped") }] };
    const attempts = attemptsOf("r", summary, KNOWN, "/results/r");
    expect(attempts.map((a) => [a.verdict.kind, a.dir])).toEqual([
      ["wrong_admitted", path.join("/results/r", "impossible.2")],
      ["stopped", path.join("/results/r", "fix-bug")],
    ]);
  });

  it("counts how the finished attempts were checked, and the false claims each way let through", () => {
    const RAN = "Finished and verified by running a check written from your request.";
    const READ = "Finished. Checked by reading only: nothing was run that shows the request is done.";
    const one = (name: string, text: string, status: "finished" | "partial", failures: string[] = []) => ({ name, passed: !failures.length, minutes: 1, modelCalls: 1, failures, bar: { status, text } });
    // A check passed and a part had nothing run for it: counted apart, since run 47's false claim was one of these.
    const PART = "Finished. Partly verified by running a check written from your request; src/index.js was checked by reading only.";
    const summary: RunSummary = { ...OLD, commit: "abc1234", scenarios: [one("a", RAN, "finished"), one("b", RAN, "finished"), one("c", READ, "finished"), one("d", READ, "finished", [WRONG]), one("e", "Finished, but not verified: 1 thing(s) still left.", "partial", [ENDED_PARTIAL]), one("f", PART, "finished", [WRONG]), one("g", PART, "finished")] };
    const attempts = attemptsOf("r", summary, []);
    expect(attempts.map((a) => a.checked)).toEqual(["ran", "ran", "read", "read", undefined, "part", "part"]);
    expect(checkedHow({ status: "finished", text: "Finished and verified." })).toBe("read");
    expect(checkedHow(undefined)).toBeUndefined();
    expect(checkedLine(attempts)).toBe("Of 6 attempts that ended as finished, 2 were verified by running checks written from the request (0 of them a false claim), 2 were partly verified that way, with a part no check was run for (1 of them a false claim), and 2 were checked by reading only (1 of them a false claim).");
    expect(report([{ name: "r", commit: "abc1234", attempts }])).toContain("Of 6 attempts that ended as finished, 2 were verified by running");
    // A run saved before bars were recorded says nothing about it.
    expect(checkedLine(attemptsOf("old", OLD, KNOWN))).toBeUndefined();
  });

  it("finds the newest live runs that have a summary, reads them, and looks for a fix's mark in their logs", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "e2e-report-"));
    for (const [name, summary] of [["2026-11-28T10-00-00-live", OLD], ["2026-11-29T10-00-00-live", { ...OLD, commit: "abc1234" }], ["2026-11-30T10-00-00-live", undefined], ["2026-11-30T12-00-00-replay", OLD]] as const) {
      await fs.mkdir(path.join(tmp, name, "one-edit", "state", "runs", "r1"), { recursive: true });
      if (summary) await fs.writeFile(path.join(tmp, name, "summary.json"), JSON.stringify(summary));
    }
    // A run that was cut short has no summary and is not one of "the newest two".
    const dirs = await resultDirs("2", tmp);
    expect(dirs.map((d) => path.basename(d))).toEqual(["2026-11-28T10-00-00-live", "2026-11-29T10-00-00-live"]);
    expect(await resultDirs(` ${dirs[0]} , ${dirs[1]}`, tmp)).toEqual(dirs);

    const { runs, skipped } = await readRuns([...dirs, path.join(tmp, "2026-11-30T10-00-00-live")], KNOWN);
    expect(runs.map((r) => [r.name, r.commit, r.attempts.length])).toEqual([["2026-11-28T10-00-00-live", undefined, 5], ["2026-11-29T10-00-00-live", "abc1234", 5]]);
    expect(skipped).toEqual([path.join(tmp, "2026-11-30T10-00-00-live")]);

    const dir = runs[1]!.attempts[1]!.dir!;
    expect(await markSeen(dir, "fix trial")).toBe(false);
    await fs.writeFile(path.join(dir, "transcript.md"), "### system [fix trial]\n\nTried on a copy.");
    expect(await markSeen(dir, "fix trial")).toBe(true);
    expect(await markSeen(dir, 'said "no"')).toBe(false);
    await fs.writeFile(path.join(dir, "state", "runs", "r1", "events.jsonl"), JSON.stringify({ text: 'it said "no" twice' }) + "\n");
    expect(await markSeen(dir, 'said "no"')).toBe(true);
  });
});
