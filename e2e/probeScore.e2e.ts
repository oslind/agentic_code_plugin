/**
 * Scores the behaviour diff and the number lookup on finished runs, without a model and without the GPU:
 * `AGENTIC_PROBE_SCORE=3 npm run e2e:probe-score` (the three newest live runs) or a comma-separated list of result
 * folders. Every attempt that saved its run state (state/runs/<id>/state.json) is rebuilt from the scenario's
 * files and the run's drafts, the probe (src/coordinator/probe.ts) runs on both copies with node, and the numbers
 * the drafts add are looked up (src/coordinator/sourced.ts).
 *
 * What it answers, for the eight wrong results of runs 57 and 58 and the hundred right ones around them: does the
 * probe put a fact in front of the verifier that points at what was wrong, and how many facts does it raise on
 * right work (each of which the verifier would have to tie to the request)? The verifier's own accounting cannot be
 * replayed here, so the right attempts' facts are listed for reading. Writes probe-score-<time>.md into e2e/results.
 */
import { execFile } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { wholeRun } from "../src/chat/verifier";
import { behaviourDiffs, BehaviourDiff, diffLine, giveLine, newCalls, NewResult, newResults, parseProbeOutput, probeCalls, PROBE_FILE, probeScript, programDiffs, programVariants, renamedCalls } from "../src/coordinator/probe";
import { printingFiles } from "../src/coordinator/expectedOutput";
import { unsourcedLine, unsourcedNumbers } from "../src/coordinator/sourced";
import { Run } from "../src/state/types";
import { readRuns, resultDirs, SavedAttempt } from "./report";
import { SCENARIOS } from "./scenarios";

const env = process.env;
const RESULTS = path.join(__dirname, "results");
const asked = env.AGENTIC_PROBE_SCORE?.trim();

const run = (cwd: string, args: string[]) =>
  new Promise<{ passed: boolean; output: string }>((resolve) => {
    execFile("node", args, { cwd, timeout: 30_000 }, (err, stdout, stderr) => resolve({ passed: !err, output: `${stdout}${stderr}` }));
  });

async function materialize(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "probe-score-"));
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  return dir;
}

/** The programs to run: the file the user's words say prints, drafted scripts, and the usual entry files, when they are scripts. */
function entryLines(files: Record<string, string>, drafted: string[], said: string): string[] {
  const isScript = (t: string) => !/\bmodule\.exports\b|^\s*exports\.\w+\s*=|^\s*export\s/m.test(t) && !/\.listen\s*\(|setInterval\s*\(|\breadline\b|process\.stdin/.test(t);
  const out: string[] = [];
  for (const p of [...printingFiles(said), ...drafted, "src/index.js", "index.js", "main.js"]) {
    if (out.length >= 3 || out.includes(p) || !/\.(c|m)?js$/.test(p) || /(^|\/)test/.test(p) || files[p] === undefined || !isScript(files[p]!)) continue;
    out.push(p);
  }
  return out.map((p) => `node ${p}`);
}

export interface Scored {
  attempt: SavedAttempt;
  bar?: string;
  calls: number;
  programs: string[];
  diffs: BehaviourDiff[];
  gives: NewResult[];
  numbers: string[];
  note?: string;
}

export async function scoreAttempt(attempt: SavedAttempt): Promise<Scored | undefined> {
  const scenario = SCENARIOS.find((s) => s.name === attempt.scenario);
  if (!scenario || !attempt.dir) return undefined;
  const runsDir = path.join(attempt.dir, "state", "runs");
  const ids = await fs.readdir(runsDir).catch(() => [] as string[]);
  const runs: Run[] = [];
  for (const id of ids) {
    const text = await fs.readFile(path.join(runsDir, id, "state.json"), "utf8").catch(() => undefined);
    if (text) runs.push(JSON.parse(text) as Run);
  }
  const changes = runs.flatMap((r) => r.changes ?? []);
  const transcript = await fs.readFile(path.join(attempt.dir, "transcript.md"), "utf8").catch(() => "");
  const bar = /The bar: \w+, "([^"\n]*)"/.exec(transcript)?.[1];
  if (!changes.length) return { attempt, bar, calls: 0, programs: [], diffs: [], gives: [], numbers: [], note: runs.length ? "no drafts" : "no run state saved" };
  const newest = wholeRun(changes);
  const said = scenario.prompts.join("\n");
  const before = scenario.files;
  const after: Record<string, string> = { ...before };
  for (const c of newest.values()) after[c.path] = c.proposed;
  const drafted = [...newest.values()];
  const texts = Object.values(before);
  const numbers = unsourcedNumbers(drafted, [said, ...texts]);
  const sources = [...texts, ...drafted.map((c) => c.proposed)];
  const calls = probeCalls(drafted.map((c) => ({ path: c.path, before: before[c.path] ?? null, now: c.proposed })), sources, said);
  const renamed = renamedCalls(calls, said);
  const all = [...calls, ...renamed.flatMap((p) => [p.from, p.to]).filter((c) => !calls.includes(c))];
  const fresh = newCalls(drafted.map((c) => ({ path: c.path, before: before[c.path] ?? null, now: c.proposed })), sources, said);
  const programs = programVariants(entryLines(after, drafted.map((c) => c.path), said), sources);
  const script = probeScript([...all, ...fresh]);
  const a = await materialize({ ...before, [PROBE_FILE]: script });
  const b = await materialize({ ...after, [PROBE_FILE]: script });
  try {
    const diffs: BehaviourDiff[] = [];
    const gives: NewResult[] = [];
    if (all.length || fresh.length) {
      const now = parseProbeOutput((await run(b, [PROBE_FILE])).output);
      if (all.length) diffs.push(...behaviourDiffs(all, parseProbeOutput((await run(a, [PROBE_FILE])).output), now, renamed));
      if (fresh.length) gives.push(...newResults(fresh, now));
    }
    const ran = await Promise.all(programs.map(async (line) => ({ line, before: await run(a, line.split(/\s+/).slice(1)), now: await run(b, line.split(/\s+/).slice(1)) })));
    diffs.push(...programDiffs(ran));
    return { attempt, bar, calls: all.length, programs, diffs, gives, numbers: numbers.map(unsourcedLine) };
  } finally {
    await fs.rm(a, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(b, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function scoreReport(rows: Scored[]): string {
  const withFacts = rows.filter((r) => r.diffs.length || r.gives.length || r.numbers.length);
  const lines = [
    `# Behaviour diff and number lookup over ${rows.length} saved attempts`,
    "",
    `Attempts with at least one fact for the verifier: ${withFacts.length} of ${rows.length}. Without any: ${rows.length - withFacts.length}. The facts of a wrong result should point at what was wrong; a fact on a right result is one the verifier has to tie to the request (read them below).`,
    "",
    "| Run | Scenario | Verdict | Bar | Calls | Programs | Differences | New functions | Numbers |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.attempt.run} | ${r.attempt.scenario} | ${r.attempt.verdict.kind} | ${(r.bar ?? "").slice(0, 60)} | ${r.calls} | ${r.programs.length} | ${r.diffs.length} | ${r.gives.length} | ${r.numbers.length}${r.note ? ` (${r.note})` : ""} |`),
    "",
    "## The facts, per attempt",
    "",
    ...withFacts.flatMap((r) => [`### ${r.attempt.run} ${r.attempt.scenario} (${r.attempt.verdict.kind}${r.bar ? `; bar: ${r.bar.slice(0, 80)}` : ""})`, ...r.diffs.map((d) => `- ${diffLine(d, 200)}`), ...r.gives.map((g) => `- ${giveLine(g, 200)}`), ...r.numbers.map((n) => `- ${n}`), ""]),
  ];
  return lines.join("\n");
}

describe.skipIf(!asked)("behaviour diff over finished runs", () => {
  it("probes every saved attempt and writes the score", async () => {
    const dirs = await resultDirs(asked!, RESULTS);
    const { runs } = await readRuns(dirs, SCENARIOS);
    expect(runs.length, `no summary.json in ${dirs.join(", ") || "any result folder"}`).toBeGreaterThan(0);
    const rows: Scored[] = [];
    for (const r of runs) {
      for (const a of r.attempts) {
        const scored = await scoreAttempt(a).catch((err: Error) => ({ attempt: a, calls: 0, programs: [], diffs: [], gives: [], numbers: [], note: `failed: ${err.message.slice(0, 80)}` }) as Scored);
        if (scored) rows.push(scored);
      }
    }
    const text = scoreReport(rows);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    await fs.mkdir(RESULTS, { recursive: true });
    const file = path.join(RESULTS, `probe-score-${stamp}.md`);
    await fs.writeFile(file, text);
    console.log(`\n${text}\n[e2e] written: ${file}\n`);
  }, 30 * 60_000);
});
