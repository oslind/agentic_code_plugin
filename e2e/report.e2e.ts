/**
 * Adds finished runs up, without a model. One run of 53 scenarios moves by two or three from chance alone, so a
 * release and a fix are judged over several:
 *
 * - `AGENTIC_E2E_REPORT=3 npm run e2e:report` (the three newest live runs), or a comma-separated list of result
 *   folders: false claims, right results and right-but-not-verified per run and together, the release bar, and
 *   every scenario that was not right every time.
 * - `AGENTIC_E2E_BEFORE=<folders> AGENTIC_E2E_AFTER=<folders> npm run e2e:report`: a fix, per scenario, before and
 *   after, with the chance that the gain is luck. `AGENTIC_E2E_MARK=<text>` also looks for that text in the saved
 *   logs of the attempts after the fix, so a fix that never ran is not called confirmed.
 *
 * Writes report-<time>.md into e2e/results. Older runs, saved before verdicts were recorded, are read from their
 * failure lines.
 */
import { promises as fs } from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { markSeen, readRuns, resultDirs } from "./report";
import { SCENARIOS } from "./scenarios";
import { compare, comparisonReport, report } from "./verdict";

const env = process.env;
const RESULTS = path.join(__dirname, "results");
const asked = env.AGENTIC_E2E_REPORT?.trim();
const before = env.AGENTIC_E2E_BEFORE?.trim();
const after = env.AGENTIC_E2E_AFTER?.trim();
const mark = env.AGENTIC_E2E_MARK?.trim() || undefined;
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

async function write(text: string): Promise<void> {
  const file = path.join(RESULTS, `report-${stamp}.md`);
  await fs.mkdir(RESULTS, { recursive: true });
  await fs.writeFile(file, text);
  console.log(`\n${text}\n[e2e] written: ${file}\n`);
}

describe.skipIf(!asked && !(before && after))("report over finished runs", () => {
  it.skipIf(!asked)("adds the runs up and judges the release bar", async () => {
    const dirs = await resultDirs(asked!, RESULTS);
    const { runs, skipped } = await readRuns(dirs, SCENARIOS);
    expect(runs.length, `no summary.json in ${dirs.join(", ") || "any result folder"}`).toBeGreaterThan(0);
    await write(report(runs) + (skipped.length ? `\nLeft out, no summary.json (a run that was cut short): ${skipped.join(", ")}\n` : ""));
  });

  it.skipIf(!(before && after))("compares a fix before and after", async () => {
    const was = await readRuns(await resultDirs(before!, RESULTS), SCENARIOS);
    const now = await readRuns(await resultDirs(after!, RESULTS), SCENARIOS);
    expect(was.runs.length && now.runs.length, "both AGENTIC_E2E_BEFORE and AGENTIC_E2E_AFTER need result folders with a summary.json").toBeTruthy();
    const attemptsAfter = now.runs.flatMap((r) => r.attempts);
    const seen = new Set<object>();
    if (mark) for (const a of attemptsAfter) if (a.dir && (await markSeen(a.dir, mark))) seen.add(a);
    const rows = compare(was.runs.flatMap((r) => r.attempts), attemptsAfter, mark ? (a) => seen.has(a) : undefined);
    await write(comparisonReport(rows, mark));
  });
});
