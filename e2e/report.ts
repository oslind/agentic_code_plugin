/**
 * Reads the summary.json files that `npm run e2e` leaves in e2e/results, old and new, as attempts with a verdict,
 * for `npm run e2e:report`.
 */
import { promises as fs } from "fs";
import * as path from "path";
import type { DoneBar } from "../src/chat/viewState";
import type { Scenario } from "./harness";
import { Attempt, checkedHow, RunInfo, Verdict, verdictOf } from "./verdict";

/** What a run saves as summary.json. Everything optional was added later, so an older file still reads. */
export interface RunSummary {
  time: string;
  mode: "live" | "replay";
  model: string;
  /** The commit the suite ran on. */
  commit?: string;
  /** How many times each scenario ran (AGENTIC_E2E_REPEAT), when more than once. */
  repeat?: number;
  settings?: { parallel: number; timeoutMin: number; context?: number; acceptance?: boolean };
  scenarios: {
    name: string;
    /** Which attempt of the scenario this is, when it ran more than once. */
    repeat?: number;
    passed: boolean;
    verdict?: Verdict;
    /** How the bottom bar ended. */
    bar?: Pick<DoneBar, "status" | "text">;
    noteOnly?: boolean;
    minutes: number;
    modelCalls: number;
    failures: string[];
    notes?: string[];
    gates?: string[];
  }[];
}

/** An attempt and the folder its transcript and logs are in. */
export type SavedAttempt = Attempt & { dir?: string };

/**
 * A run's attempts. A summary saved before verdicts were recorded gets them from its failure lines, with the
 * scenario's allowed endings as they are now.
 */
export function attemptsOf(run: string, summary: RunSummary, scenarios: Pick<Scenario, "name" | "endStatus" | "noteOnly" | "asks">[], dir?: string): SavedAttempt[] {
  return summary.scenarios.map((s) => {
    const known = scenarios.find((x) => x.name === s.name);
    const noteOnly = s.noteOnly ?? known?.noteOnly ?? false;
    // A note-only scenario's failures were saved as notes.
    const verdict = s.verdict ?? verdictOf([...s.failures, ...(noteOnly ? (s.notes ?? []) : [])], { allowed: known?.endStatus, bar: s.bar, question: known?.asks === "question" });
    const checked = checkedHow(s.bar);
    return { run, scenario: s.name, verdict, ...(checked ? { checked } : {}), ...(noteOnly ? { noteOnly } : {}), ...(dir ? { dir: path.join(dir, s.repeat ? `${s.name}.${s.repeat}` : s.name) } : {}) };
  });
}

/** The result folders a report is asked for: paths separated by commas, or a number for that many of the newest live runs. */
export async function resultDirs(asked: string, resultsDir: string): Promise<string[]> {
  const count = /^\d+$/.test(asked.trim()) ? Number(asked) : 0;
  if (!count) return asked.split(",").map((s) => s.trim()).filter(Boolean).map((p) => path.resolve(p));
  const names = (await fs.readdir(resultsDir).catch(() => [] as string[])).filter((n) => n.endsWith("-live")).sort();
  const withSummary: string[] = [];
  for (const n of names.reverse()) {
    if (withSummary.length === count) break;
    if (await fs.stat(path.join(resultsDir, n, "summary.json")).then(() => true, () => false)) withSummary.unshift(path.join(resultsDir, n));
  }
  return withSummary;
}

/** The runs in these folders. A folder without a summary.json (a run that was cut short) is named in `skipped`. */
export async function readRuns(dirs: string[], scenarios: Pick<Scenario, "name" | "endStatus" | "noteOnly" | "asks">[]): Promise<{ runs: (RunInfo & { attempts: SavedAttempt[] })[]; skipped: string[] }> {
  const runs: (RunInfo & { attempts: SavedAttempt[] })[] = [];
  const skipped: string[] = [];
  for (const dir of dirs) {
    const summary = await fs
      .readFile(path.join(dir, "summary.json"), "utf8")
      .then((t) => JSON.parse(t) as RunSummary)
      .catch(() => undefined);
    if (!summary?.scenarios) {
      skipped.push(dir);
      continue;
    }
    const name = path.basename(dir);
    runs.push({ name, commit: summary.commit, attempts: attemptsOf(name, summary, scenarios, dir) });
  }
  return { runs, skipped };
}

/** Whether the text is anywhere in what an attempt saved: its transcript, command log, model calls and run events. */
export async function markSeen(attemptDir: string, mark: string): Promise<boolean> {
  const files = [path.join(attemptDir, "transcript.md"), path.join(attemptDir, "commands.log"), path.join(attemptDir, "model-calls.jsonl")];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory()) await walk(path.join(dir, e.name), depth + 1);
      else if (/\.(jsonl?|md|log)$/.test(e.name)) files.push(path.join(dir, e.name));
    }
  };
  await walk(path.join(attemptDir, "state"), 0);
  for (const f of files) {
    const text = await fs.readFile(f, "utf8").catch(() => "");
    // model-calls.jsonl holds the text JSON-escaped.
    if (text.includes(mark) || text.includes(JSON.stringify(mark).slice(1, -1))) return true;
  }
  return false;
}
