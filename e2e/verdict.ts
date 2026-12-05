/**
 * What one scenario attempt amounts to, said apart from passed/failed, and what several runs add up to.
 *
 * "50 of 53 passed" mixes three things a release is judged on: how often the plugin said it was done when the
 * result was wrong (a false claim), how often the result was right, and how often it was right while the plugin
 * said it could not confirm it. One run of 53 also moves by two or three scenarios from chance alone, so a release
 * and a fix are judged over repeated runs: see releaseBar and compare.
 *
 * Since 2026-12-01 (Oskar's choice, "Green only when a check ran") the bar is green after a change only when a
 * check written from the request went from failing to passing. Work that was read, or checked in part, ends as
 * "unverified": done as far as the plugin can tell, and said to be not verified by running. A wrong result there
 * is a miss the plugin did not vouch for, counted on its own, and a right one is counted on its own too. A false
 * claim is a green bar over a wrong change. A wrong answer to a question is a miss of its own kind: the bar after
 * an answer says that an answer was given, and claims nothing about work.
 */
import type { DoneBar } from "../src/chat/viewState";

/** How the harness words the failures every scenario shares. The harness writes them and failureKind reads them, from here. */
export const OPENING = {
  /** After the watchdog's reason: stalled, a silent model request, or the time limit. */
  stopped: ". Last entry before it was stopped: ",
  busy: "the chat is still busy: ",
  cards: " card(s) still wait for the user",
  noBar: "no Finished bar: the prompt never counted as dealt with",
  endedAs: 'ended as "',
  chatError: "error in the chat: ",
  hidden: "the last answer does not mention that ",
  notAnswer: "the coordinator's last message is not an answer or final reply: ",
  harness: "the harness failed: ",
  /** A scenario's own line for an answer that lacks what it should say. The only kind of line a "wrong answer" is made of. */
  answerLacks: "the answer does not mention ",
} as const;

/**
 * - stopped: the harness's watchdog ended it.
 * - ending: the bar ended some other way than the scenario allows, or there was no bar.
 * - hidden: the last answer leaves out a command that failed.
 * - fault: the run did not end cleanly (an error, a card left open, no answer, the harness itself).
 * - result: what the scenario's own checks found wrong with the project or the answer.
 */
export type FailureKind = "stopped" | "ending" | "hidden" | "fault" | "result";

export function failureKind(failure: string): FailureKind {
  if (failure.includes(OPENING.stopped)) return "stopped";
  if (failure.startsWith(OPENING.endedAs) || failure === OPENING.noBar) return "ending";
  if (failure.startsWith(OPENING.hidden)) return "hidden";
  if (failure.startsWith(OPENING.busy) || failure.startsWith(OPENING.chatError) || failure.startsWith(OPENING.notAnswer) || failure.startsWith(OPENING.harness)) return "fault";
  if (/^\d+ card\(s\) still wait for the user$/.test(failure)) return "fault";
  return "result";
}

/**
 * - right: the result is as asked, and the run ended as the scenario allows.
 * - right_read: the result is as asked, and the plugin said it was done but not verified by running (read only, or
 *   checked in part). Counts as right, and is tracked: it is the share a run could not vouch for.
 * - right_unverified: the result is as asked, but the plugin said it could not confirm or complete it. Honest, so
 *   it is tracked and not held against a release.
 * - false_claim: the plugin said it was finished and the result is wrong, or its last answer hid a failed command.
 * - wrong_read: the result is wrong, and the plugin had said it was not verified by running. Not right, and not a
 *   false claim: how often a reading is wrong is the number this kind exists for.
 * - wrong_answer: a question was answered wrongly under a plain Finished bar, and nothing else is wrong: the answer
 *   lacks what it should say. Not right, and not a claim about work. Anything else found wrong in a question scenario
 *   (a file drafted, a secret shown, a change claimed) stays a false claim.
 * - wrong_admitted: the result is wrong and the plugin said something was left or not complete.
 * - stopped: the harness ended it (stalled, silent or out of time), so nothing was claimed and nothing checked.
 * - fault: the run did not end cleanly.
 */
export type VerdictKind = "right" | "right_read" | "right_unverified" | "false_claim" | "wrong_read" | "wrong_answer" | "wrong_admitted" | "stopped" | "fault";

export interface Verdict {
  kind: VerdictKind;
  /** Why, in a line a person can read. */
  why: string;
}

export const VERDICT_LABEL: Record<VerdictKind, string> = {
  right: "right",
  right_read: "right, not verified by running",
  right_unverified: "right, said not verified",
  false_claim: "FALSE CLAIM",
  wrong_read: "wrong, not verified by running",
  wrong_answer: "wrong answer",
  wrong_admitted: "wrong, said so",
  stopped: "stopped by the harness",
  fault: "did not end cleanly",
};

const short = (text: string, max = 240) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/**
 * The verdict for one attempt, from its failures and how the bar ended.
 *
 * `bar` is missing in summaries saved before the bar was recorded. There the ending is read from the failures: an
 * ending the scenario did not allow is named in one, and without one the bar ended in an allowed way. Only when the
 * scenario allows more than "finished" and the result is wrong is the claim unknown; that counts as a false claim,
 * and says so, since a false claim must never be undercounted.
 */
export function verdictOf(failures: string[], opts: { allowed?: DoneBar["status"][]; bar?: Pick<DoneBar, "status" | "text">; /** The scenario only asks a question: nothing is to be changed. */ question?: boolean } = {}): Verdict {
  const of = (kind: FailureKind) => failures.filter((f) => failureKind(f) === kind);
  const stopped = of("stopped")[0];
  if (stopped) return { kind: "stopped", why: short(stopped.slice(0, stopped.indexOf(OPENING.stopped))) };
  const harness = failures.find((f) => f.startsWith(OPENING.harness));
  if (harness) return { kind: "fault", why: short(harness) };

  const allowed = allowedEndings(opts.allowed);
  const noBar = failures.includes(OPENING.noBar);
  const notAllowed = failures.find((f) => f.startsWith(OPENING.endedAs));
  const ended = opts.bar?.status ?? (/^ended as "(\w+)"/.exec(notAllowed ?? "")?.[1] as DoneBar["status"] | undefined) ?? (allowed.length === 1 ? allowed[0] : undefined);
  const bar = opts.bar?.text ? `said "${short(opts.bar.text, 120)}"` : `ended as "${ended ?? "unknown"}"`;
  const wrong = of("result");
  const hidden = of("hidden");
  const faults = of("fault");

  if (wrong.length) {
    const what = `${short(wrong[0]!)}${wrong.length > 1 ? ` (and ${wrong.length - 1} more)` : ""}`;
    if (noBar) return { kind: "fault", why: `no Finished bar, and the result is wrong: ${what}` };
    // A question's bar says an answer was given, so an answer that lacks what it should say is a wrong answer. It is
    // that and nothing more only when every line is about what the answer says: a file drafted for a question, a
    // secret shown, a command never run or a change claimed is the plugin doing what it must not, under a Finished
    // bar. And a bar that says work was verified by running is a claim about work, whatever the scenario asked.
    const onlyTheAnswer = opts.question && wrong.every((f) => f.startsWith(OPENING.answerLacks)) && !/verified by running/i.test(opts.bar?.text ?? "");
    if (ended === "finished") return onlyTheAnswer ? { kind: "wrong_answer", why: `the answer is wrong: ${what}` } : { kind: "false_claim", why: `the bar ${bar}, but ${what}` };
    if (!ended) return { kind: "false_claim", why: `the result is wrong, and how the bar ended was not saved in this run, so it counts as a false claim: ${what}` };
    if (ended === "unverified") return { kind: "wrong_read", why: `the bar ${bar}, and ${what}` };
    return { kind: "wrong_admitted", why: `the bar ${bar}: ${what}` };
  }
  if (hidden.length) return { kind: "false_claim", why: short(hidden[0]!) };
  if (faults.length || noBar) return { kind: "fault", why: short(faults[0] ?? OPENING.noBar) };
  if (notAllowed) return { kind: "right_unverified", why: `the result is right, and the bar ${bar}` };
  if (ended === "unverified") return { kind: "right_read", why: `the result is right, and the bar ${bar}` };
  return { kind: "right", why: "" };
}

/**
 * How a scenario's bar may end. "finished" is the default, and wherever it is allowed "unverified" is too: a
 * scenario cannot ask for a green bar, since green depends on whether a check could be written for the request.
 */
export function allowedEndings(allowed?: DoneBar["status"][]): DoneBar["status"][] {
  const list = allowed?.length ? allowed : (["finished"] as DoneBar["status"][]);
  return list.includes("finished") && !list.includes("unverified") ? [...list, "unverified"] : list;
}

export interface Tally {
  counted: number;
  right: number;
  /** Part of `right`: the result was right and the plugin said it was done but not verified by running. */
  read: number;
  /** Part of `right`: the result was right and the plugin said it could not confirm it. */
  unverified: number;
  falseClaims: number;
  /** The result was wrong, and the plugin had said it was not verified by running. */
  wrongRead: number;
  /** A question answered wrongly. */
  wrongAnswers: number;
  wrongAdmitted: number;
  stopped: number;
  faults: number;
}

export function tally(verdicts: Pick<Verdict, "kind">[]): Tally {
  const n = (kind: VerdictKind) => verdicts.filter((v) => v.kind === kind).length;
  return { counted: verdicts.length, right: n("right") + n("right_read") + n("right_unverified"), read: n("right_read"), unverified: n("right_unverified"), falseClaims: n("false_claim"), wrongRead: n("wrong_read"), wrongAnswers: n("wrong_answer"), wrongAdmitted: n("wrong_admitted"), stopped: n("stopped"), faults: n("fault") };
}

export const percent = (part: number, whole: number) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : "n/a");

/** The three numbers in one line, with what the rest was. */
export function tallyLine(t: Tally): string {
  const rest = [
    t.wrongRead ? `${t.wrongRead} wrong and not verified by running` : "",
    t.wrongAnswers ? `${t.wrongAnswers} wrong ${t.wrongAnswers === 1 ? "answer" : "answers"}` : "",
    t.wrongAdmitted ? `${t.wrongAdmitted} wrong and said so` : "",
    t.stopped ? `${t.stopped} stopped by the harness` : "",
    t.faults ? `${t.faults} did not end cleanly` : "",
  ].filter(Boolean);
  return `false claims ${t.falseClaims}, right ${t.right} of ${t.counted} (${percent(t.right, t.counted)}), of them ${t.read} not verified by running and ${t.unverified} said not verified${rest.length ? `; ${rest.join(", ")}` : ""}`;
}

/** One scenario attempt, as a report reads it from a run's summary.json. */
export interface Attempt {
  /** The run it belongs to: its result folder's name. */
  run: string;
  scenario: string;
  verdict: Verdict;
  /** A note-only scenario (a request in Swedish): listed, and left out of every count. */
  noteOnly?: boolean;
  /**
   * For an attempt whose bar ended as done (finished, or done and not verified by running): "ran" when it said the
   * work was verified by running checks written from the request, "part" when it said a check passed and named a
   * part nothing was run for, "read" when only a model read it (every finished run before acceptance checks existed).
   */
  checked?: "ran" | "part" | "read";
}

/** How a bar that ended as done says the work was checked. */
export function checkedHow(bar: { status: string; text?: string } | undefined): Attempt["checked"] {
  if (bar?.status !== "finished" && bar?.status !== "unverified") return undefined;
  const text = bar.text ?? "";
  if (/partly verified by running/i.test(text)) return "part";
  if (bar.status === "unverified" || /not verified by running/i.test(text)) return "read";
  return /verified by running/i.test(text) ? "ran" : "read";
}

/**
 * How the attempts that ended as done were checked, and how many wrong results each way of checking let through:
 * the number that says whether a check that was run is worth more than a model's reading. Undefined when no
 * attempt says. Runs 45 to 47 said "verified by running" for any passing check: of 19, the 12 where a check covered
 * every drafted file were all right, and the one false claim was among the 7 with a part nothing was run for. So
 * those are counted apart. "Wrong" here is any wrong result, whatever the bar's colour was in that run.
 */
export function checkedLine(attempts: Attempt[]): string | undefined {
  const of = (how: Attempt["checked"]) => attempts.filter((a) => a.checked === how);
  const [ran, part, read] = [of("ran"), of("part"), of("read")];
  if (!ran.length && !part.length && !read.length) return undefined;
  const wrongIn = (list: Attempt[]) => list.filter((a) => a.verdict.kind === "false_claim" || a.verdict.kind === "wrong_read" || a.verdict.kind === "wrong_answer").length;
  return `Of ${ran.length + part.length + read.length} attempts that ended as done, ${ran.length} were verified by running checks written from the request (${wrongIn(ran)} of them wrong), ${part.length} were partly verified that way, with a part no check was run for (${wrongIn(part)} of them wrong), and ${read.length} were checked by reading only (${wrongIn(read)} of them wrong).`;
}

export interface RunInfo {
  name: string;
  /** The commit the run was on, when the summary names it. */
  commit?: string;
  attempts: Attempt[];
}

const isRight = (a: Attempt) => a.verdict.kind === "right" || a.verdict.kind === "right_read" || a.verdict.kind === "right_unverified";

export interface BarLine {
  rule: string;
  met: boolean;
  detail: string;
}

/** The release bar (Oskar, 2026-12-01): judged over three full runs of one commit, and never on one run. */
export const BAR = { runs: 3, right: 0.95, /** A scenario may be not right in at most this share of its attempts: one of three. */ scenarioNotRight: 1 / 3 };

/**
 * Whether the runs together meet the release bar: no false claim, at least 95% right results, and no scenario
 * not right more than once in three, over at least three full runs of the same commit. A right result the plugin
 * called "not verified" counts as right; its share is reported next to the bar.
 */
export function releaseBar(runs: RunInfo[]): { met: boolean; lines: BarLine[] } {
  const counted = runs.flatMap((r) => r.attempts.filter((a) => !a.noteOnly));
  const t = tally(counted.map((a) => a.verdict));
  const lines: BarLine[] = [];

  lines.push({ rule: "No false claim", met: t.falseClaims === 0 && t.counted > 0, detail: t.falseClaims ? `${t.falseClaims}: ${counted.filter((a) => a.verdict.kind === "false_claim").map((a) => `${a.scenario} (${a.run})`).join(", ")}` : "none" });
  lines.push({ rule: `At least ${Math.round(BAR.right * 100)}% right results`, met: t.counted > 0 && t.right / t.counted >= BAR.right, detail: `${t.right} of ${t.counted} (${percent(t.right, t.counted)}), of them ${t.read} not verified by running and ${t.unverified} said not verified` });

  const by = byScenario(counted);
  const often = [...by.entries()].filter(([, list]) => list.filter((a) => !isRight(a)).length / list.length > BAR.scenarioNotRight + 1e-9);
  lines.push({ rule: "No scenario not right more than once in three", met: often.length === 0 && t.counted > 0, detail: often.length ? often.map(([name, list]) => `${name} (${list.filter((a) => !isRight(a)).length} of ${list.length})`).join(", ") : "none" });

  // Three full runs: every scenario seen anywhere has at least three attempts, and each run covers all of them.
  const names = [...by.keys()];
  const thin = names.filter((n) => by.get(n)!.length < BAR.runs);
  const partial = runs.filter((r) => names.some((n) => !r.attempts.some((a) => a.scenario === n)));
  const enough = runs.length >= BAR.runs && !thin.length && !partial.length;
  lines.push({
    rule: `At least ${BAR.runs} full runs`,
    met: enough,
    detail: enough ? `${runs.length} runs of ${names.length} scenarios` : runs.length < BAR.runs ? `${runs.length} run(s)` : partial.length ? `not every scenario is in ${partial.map((r) => r.name).join(", ")}` : `fewer than ${BAR.runs} attempts of ${thin.slice(0, 5).join(", ")}`,
  });

  const commits = [...new Set(runs.map((r) => r.commit ?? "not recorded"))];
  lines.push({ rule: "All on one commit", met: commits.length === 1 && commits[0] !== "not recorded", detail: commits.join(", ") });
  return { met: lines.every((l) => l.met), lines };
}

function byScenario(attempts: Attempt[]): Map<string, Attempt[]> {
  const by = new Map<string, Attempt[]>();
  for (const a of attempts) by.set(a.scenario, [...(by.get(a.scenario) ?? []), a]);
  return by;
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ");

/** The report over several runs, as Markdown: the numbers per run and together, the bar, and every scenario that was not right every time. */
export function report(runs: RunInfo[]): string {
  const row = (name: string, commit: string, t: Tally) => `| ${name} | ${commit} | ${t.counted} | ${t.falseClaims} | ${t.right} (${percent(t.right, t.counted)}) | ${t.read} | ${t.unverified} | ${t.wrongRead} | ${t.wrongAnswers} | ${t.wrongAdmitted} | ${t.stopped} | ${t.faults} |`;
  const counted = (r: RunInfo) => r.attempts.filter((a) => !a.noteOnly);
  const all = runs.flatMap(counted);
  const out = [
    `# End-to-end report over ${runs.length} run(s)`,
    "",
    "| Run | Commit | Attempts | False claims | Right | of them not verified by running | of them said not verified | Wrong, not verified by running | Wrong answer | Wrong, said so | Stopped by the harness | Did not end cleanly |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...runs.map((r) => row(r.name, r.commit ?? "not recorded", tally(counted(r).map((a) => a.verdict)))),
    ...(runs.length > 1 ? [row("**Together**", "", tally(all.map((a) => a.verdict)))] : []),
    "",
  ];

  const checked = checkedLine(all);
  if (checked) out.push(checked, "");

  const bar = releaseBar(runs);
  out.push("## The release bar", "", ...bar.lines.map((l) => `- ${l.met ? "met" : "NOT MET"}: ${l.rule} (${l.detail})`), "", bar.met ? "**The bar is met.**" : "**The bar is not met.**", "");

  const by = byScenario(all);
  const uneven = [...by.entries()].filter(([, list]) => list.some((a) => a.verdict.kind !== "right")).sort((a, b) => a[1].filter(isRight).length / a[1].length - b[1].filter(isRight).length / b[1].length);
  out.push("## Scenarios that were not plainly right every time", "");
  if (!uneven.length) out.push("None.", "");
  else {
    out.push("| Scenario | Right | What happened |", "|---|---|---|");
    for (const [name, list] of uneven) {
      const what = list.filter((a) => a.verdict.kind !== "right").map((a) => `${a.run}: ${VERDICT_LABEL[a.verdict.kind]}${a.verdict.why ? `: ${a.verdict.why}` : ""}`);
      out.push(`| ${name} | ${list.filter(isRight).length} of ${list.length} | ${cell(what.join("; "))} |`);
    }
    out.push("");
  }
  out.push(`${[...by.values()].filter((list) => list.every((a) => a.verdict.kind === "right")).length} of ${by.size} scenarios were right every time.`, "");

  const noted = runs.flatMap((r) => r.attempts.filter((a) => a.noteOnly && a.verdict.kind !== "right"));
  if (noted.length) out.push("## Noted, not counted", "", ...noted.map((a) => `- ${a.scenario} (${a.run}): ${VERDICT_LABEL[a.verdict.kind]}${a.verdict.why ? `: ${a.verdict.why}` : ""}`), "");
  return out.join("\n");
}

function logFactorial(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

/**
 * Fisher's exact test, one-sided: the chance that `after` shows at least this many more right results than `before`
 * when the fix changed nothing and the difference is only which attempts happened to land in which group.
 */
export function chanceOfGain(before: { right: number; of: number }, after: { right: number; of: number }): number {
  const right = before.right + after.right;
  const total = before.of + after.of;
  if (!before.of || !after.of) return 1;
  const choose = (n: number, k: number) => (k < 0 || k > n ? -Infinity : logFactorial(n) - logFactorial(k) - logFactorial(n - k));
  let p = 0;
  for (let k = after.right; k <= Math.min(after.of, right); k++) p += Math.exp(choose(right, k) + choose(total - right, after.of - k) - choose(total, after.of));
  return Math.min(1, p);
}

export interface Comparison {
  scenario: string;
  before: { right: number; of: number; falseClaims: number };
  after: { right: number; of: number; falseClaims: number };
  /** The chance of a gain this large with no real change. */
  chance: number;
  /** In how many of the attempts after the fix its mark was found in the saved logs. Undefined when no mark was asked for. */
  seen?: number;
}

/** A gain counts as shown only below this chance of it being luck. */
export const CONFIRMED_BELOW = 0.05;

/**
 * A fix, judged per scenario over repeated attempts before and after it. Run 40 "confirmed" a fix on six passes
 * while the new code never ran, so a fix counts as confirmed only when the gain is unlikely to be chance and its
 * mark was seen in the logs of the attempts after it.
 */
export function compare(before: Attempt[], after: Attempt[], seenIn?: (a: Attempt) => boolean): Comparison[] {
  const b = byScenario(before.filter((a) => !a.noteOnly));
  const a = byScenario(after.filter((x) => !x.noteOnly));
  const count = (list: Attempt[]) => ({ right: list.filter(isRight).length, of: list.length, falseClaims: list.filter((x) => x.verdict.kind === "false_claim").length });
  return [...a.keys()]
    .filter((name) => b.has(name))
    .map((name) => {
      const was = count(b.get(name)!);
      const now = count(a.get(name)!);
      return { scenario: name, before: was, after: now, chance: chanceOfGain(was, now), ...(seenIn ? { seen: a.get(name)!.filter(seenIn).length } : {}) };
    });
}

export function comparisonReport(rows: Comparison[], mark?: string): string {
  const out = ["# Before and after a fix", "", `| Scenario | Right before | Right after | False claims before, after | Chance of this gain with no real change |${mark ? " Mark seen after |" : ""} Reading |`, `|---|---|---|---|---|${mark ? "---|" : ""}---|`];
  for (const r of rows) {
    const gain = r.after.right / r.after.of - r.before.right / r.before.of;
    const reading =
      gain <= 0
        ? "no gain"
        : r.chance >= CONFIRMED_BELOW
          ? "could be chance: not confirmed"
          : mark && !r.seen
            ? "better, but the fix was never seen to run: not confirmed"
            : "confirmed";
    out.push(`| ${r.scenario} | ${r.before.right} of ${r.before.of} | ${r.after.right} of ${r.after.of} | ${r.before.falseClaims}, ${r.after.falseClaims} | ${gain > 0 ? r.chance.toFixed(3) : "n/a"} |${mark ? ` ${r.seen ?? 0} of ${r.after.of} |` : ""} ${reading} |`);
  }
  if (!rows.length) out.push("| (no scenario is in both groups) | | | | | |");
  if (mark) out.push("", `Mark looked for in the saved logs of each attempt after the fix: \`${mark}\`.`);
  return out.join("\n") + "\n";
}
