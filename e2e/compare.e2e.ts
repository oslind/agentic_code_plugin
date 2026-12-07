/**
 * The three-way comparison (comparison/README.md): runs ONE attempt of the
 * single local model or of the plugin on a prepared tomlkit copy, then writes
 * the result back into that copy for comparison/scripts/score.py.
 *
 * Opt-in and live only. Needs Oskar's GO before it loads a model.
 *
 *   AGENTIC_COMPARE=1 AGENTIC_COMPARE_MODE=single|plugin \
 *   AGENTIC_COMPARE_PROJECT=~/agentic-compare/runs/single-1/project \
 *   AGENTIC_E2E_MODEL=qwen3-8b-8k AGENTIC_E2E_CONTEXT=8192 \
 *   npx tsc -p tsconfig.e2e.json && npx vitest run --config vitest.e2e.config.mts e2e/compare.e2e.ts
 *
 * "single" is the benchmark's baseline (e2e/bench/single.ts): the extension's
 * own sub-agent loop with the whole prompt as its one task, the same tools and
 * model, and no coordinator, plan, review or verification. "plugin" is the
 * full chat, headless, as `npm run e2e` runs it, with the autopilot answering
 * cards as a reviewing user and every draft accepted at the end.
 */
import { execFile } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { describe, it } from "vitest";
import { ScratchCopy } from "../src/changes/scratch";
import { OverlayFiles } from "../src/changes/overlay";
import { CheckConfig } from "../src/checks/runner";
import { Task } from "../src/state/types";
import { WorkspaceSandbox } from "../src/tools/sandbox";
import { Worker } from "../src/worker/worker";
import { runScenario } from "./harness";
import { isOllama, liveConfigFromEnv, liveProvider, RecordingProvider, saveRecording, unloadOllama } from "./providers";
import { finalAnswerOf, usageOf } from "./bench/scoreboard";
import { ModelProvider } from "../src/providers/types";

const env = process.env;
const live = env.AGENTIC_COMPARE === "1" ? liveConfigFromEnv(env) : undefined;
const mode = (env.AGENTIC_COMPARE_MODE ?? "").trim();
const timeoutMs = (Number(env.AGENTIC_COMPARE_TIMEOUT_MIN) || 240) * 60000;
const singleTurns = Number(env.AGENTIC_COMPARE_SINGLE_TURNS) || 300;
const TEST_COMMAND = "python3 -m pytest -q -p no:cacheprovider";
const CHECKS: CheckConfig[] = [{ name: "tests", command: TEST_COMMAND, timeoutMs: 10 * 60000 }];
const SKIP_DIRS = new Set(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
const log = (message: string) => console.log(`[compare] ${message}`);

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/** The project as text files. Fails on a file that is not UTF-8, since the harness writes text. */
async function loadProject(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await walk(abs);
      else if (e.isFile() && !e.name.endsWith(".pyc")) {
        const buf = await fs.readFile(abs);
        const text = buf.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(buf)) throw new Error(`${path.relative(root, abs)} is not UTF-8 text`);
        files[path.relative(root, abs).split(path.sep).join("/")] = text;
      }
    }
  }
  await walk(root);
  return files;
}

/** Replaces the attempt's project folder with what the run left. */
async function copyBack(from: string, to: string): Promise<void> {
  await fs.rm(to, { recursive: true, force: true });
  await fs.cp(from, to, { recursive: true, filter: (src) => !SKIP_DIRS.has(path.basename(src)) && !src.includes(`${path.sep}.agentic`) });
}

function sh(command: string, args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) =>
    execFile(command, args, { cwd, timeout: 120000 }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, output: `${stdout}${stderr}` })),
  );
}

interface Outcome {
  answer: string;
  ended: string;
  durationMs: number;
  calls: Parameters<typeof usageOf>[0];
  transcript?: string;
}

/**
 * The worker's write result says "a draft ... the user reviews it ... say it is ready for review", the
 * plugin's own review wording. A plain single conversation never sees it, and in single-1 (2026-12-07) it
 * made qwen stop after part 1. Oskar chose (2026-12-07) to rerun single with a neutral result instead:
 * the single run's writes are applied at its end anyway. Only the model's view changes, not plugin code.
 */
const DRAFT_WORDING = /This is a draft, not in the project yet: the user reviews it and decides whether to accept it\. Do not say the file was created or updated; say it is ready for review\./g;
const NEUTRAL_WORDING = "The file is written for this task. Carry on with the rest of the request.";

export function neutralDrafts(model: ModelProvider): ModelProvider {
  return {
    model: model.model,
    contextWindow: model.contextWindow,
    chat: (request) => model.chat({ ...request, messages: request.messages.map((m) => ({ ...m, content: m.content.replace(DRAFT_WORDING, NEUTRAL_WORDING) })) }),
  };
}

async function runSingleOn(files: Record<string, string>, prompt: string, project: string): Promise<Outcome> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-compare-single-"));
  const ws = path.join(tmp, "project");
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
    await fs.writeFile(path.join(ws, rel), text);
  }
  const root = await fs.realpath(ws);
  const provider = new RecordingProvider(env.AGENTIC_COMPARE_DRAFT_WORDING === "plugin" ? liveProvider(live!, log) : neutralDrafts(liveProvider(live!, log)));
  const abort = new AbortController();
  const started = Date.now();
  const timer = setTimeout(() => abort.abort(new Error("timed out")), timeoutMs);
  const scratch = new ScratchCopy(root, ["compare", "single"], []);
  const overlay = new OverlayFiles(await WorkspaceSandbox.create(root));
  const now = new Date().toISOString();
  const task: Task = { id: "single", title: "The user's request", instructions: prompt, dependsOn: [], fileScope: ["**"], status: "running", attempts: 0, createdAt: now, updatedAt: now };
  const events: string[] = [];
  let answer = "";
  let ended = "finished";
  try {
    const worker = new Worker({
      provider,
      sandbox: overlay,
      checkDir: () => scratch.sync(overlay.allChanges()),
      task,
      checks: CHECKS,
      maxTurns: singleTurns,
      compactSteps: true,
      signal: abort.signal,
      approve: async () => true,
      askUser: async () => "I have nothing to add to my request. Use your best judgment, check the project files yourself if something is unclear, and finish without asking me again.",
      log: (type, message) => {
        events.push(`[${type}] ${message}`);
        if (type === "command" || type === "tool") log(`single ${type}: ${message.slice(0, 160)}`);
      },
    });
    answer = (await worker.run()).summary;
  } catch (err) {
    ended = abort.signal.aborted ? "timed out" : `error: ${(err as Error).message}`;
  } finally {
    clearTimeout(timer);
  }
  // What it wrote counts even when it was stopped, as accepted drafts would.
  const disk = await WorkspaceSandbox.create(root);
  for (const [rel, text] of overlay.allChanges()) await disk.writeFile(rel, text);
  await copyBack(root, project);
  await fs.writeFile(path.join(path.dirname(project), "events.log"), events.join("\n") + "\n");
  await scratch.remove().catch(() => undefined);
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  return { answer, ended, durationMs: Date.now() - started, calls: provider.calls };
}

async function runPluginOn(files: Record<string, string>, prompt: string, project: string): Promise<Outcome> {
  let answer = "";
  let copied = false;
  const result = await runScenario(
    {
      name: "compare-plugin",
      description: "three-way comparison: analyse tomlkit, then refactor it",
      mode: "act",
      files,
      prompts: [prompt],
      checks: CHECKS,
      endStatus: ["finished", "partial", "failed", "stopped"],
      endsWithAnswer: false,
      // The prompt forbids editing existing tests: a held change to one is rejected, as the user would.
      mayChangeTests: false,
      expect: () => [],
    },
    liveProvider(live!, log),
    {
      stallMs: 5 * 60000,
      silenceMs: 10 * 60000,
      timeoutMs,
      maxParallel: Number(env.AGENTIC_E2E_PARALLEL) || 1,
      outDir: path.dirname(project),
      log: (m) => log(`plugin: ${m}`),
      inspect: async (run) => {
        answer = finalAnswerOf(run.entries);
        await copyBack(run.workspace, project);
        copied = true;
      },
    },
  );
  if (!copied) log("the harness ended before the project could be copied back: the attempt keeps the untouched copy");
  const ended = result.failures.length ? `ended with: ${result.failures.join("; ").slice(0, 600)}` : "finished";
  return { answer: answer || result.answer || "", ended, durationMs: result.durationMs, calls: result.calls, transcript: result.transcript };
}

describe.skipIf(!live)(`comparison attempt with ${live?.model ?? "no model"}`, () => {
  it("runs one attempt", { timeout: 0 }, async () => {
    if (!live) return;
    if (mode !== "single" && mode !== "plugin") throw new Error("Set AGENTIC_COMPARE_MODE to single or plugin");
    if (!env.AGENTIC_COMPARE_PROJECT) throw new Error("Set AGENTIC_COMPARE_PROJECT to a folder made by comparison/scripts/new-attempt.sh");
    const project = path.resolve(expandHome(env.AGENTIC_COMPARE_PROJECT));
    const attemptDir = path.dirname(project);
    const meta = JSON.parse(await fs.readFile(path.join(attemptDir, "run.json"), "utf8")) as Record<string, unknown>;
    if (meta.contender !== mode) throw new Error(`${attemptDir} was made for "${meta.contender}", not "${mode}"`);
    if (meta.finished) throw new Error(`${attemptDir} has already been run; make a new attempt folder`);
    const pytest = await sh("python3", ["-m", "pytest", "--version"], project);
    if (pytest.code !== 0) throw new Error(`python3 -m pytest does not run here: activate the comparison venv first (source ~/agentic-compare/venv/bin/activate). ${pytest.output.slice(0, 300)}`);
    const prompt = (await fs.readFile(path.join(__dirname, "..", "comparison", "prompt.txt"), "utf8")).trim();
    const files = await loadProject(project);
    log(`${mode} attempt in ${attemptDir}: ${Object.keys(files).length} files, model ${live.model}, context ${live.contextWindow}, time limit ${timeoutMs / 60000} min`);

    const started = new Date();
    const out = mode === "single" ? await runSingleOn(files, prompt, project) : await runPluginOn(files, prompt, project);
    const usage = usageOf(out.calls);
    await saveRecording(path.join(attemptDir, "model-calls.jsonl"), out.calls).catch(() => undefined);
    await fs.writeFile(path.join(attemptDir, "final-message.md"), `${out.answer}\n`);
    if (out.transcript) await fs.writeFile(path.join(attemptDir, "transcript.md"), out.transcript);
    const minutes = Math.round(out.durationMs / 6000) / 10;
    const commit = (await sh("git", ["rev-parse", "--short", "HEAD"], __dirname)).output.trim() || undefined;
    const record = { ...meta, pluginCommit: commit, ...(mode === "single" ? { draftWording: env.AGENTIC_COMPARE_DRAFT_WORDING === "plugin" ? "plugin" : "neutral" } : {}), model: live.model, context: live.contextWindow, started: started.toISOString(), finished: new Date().toISOString(), minutes, ended: out.ended, ...usage };
    await fs.writeFile(path.join(attemptDir, "run.json"), JSON.stringify(record, null, 2) + "\n");
    log(`${mode}: ${out.ended} after ${minutes} min, ${usage.modelCalls} model calls, peak prompt ${usage.peakPromptTokens} tokens`);

    // Oskar's rules for his GPU: unload the model afterwards and log every run.
    if ((await isOllama(live.baseUrl)) && env.AGENTIC_E2E_KEEP_LOADED !== "1") {
      const unload = await unloadOllama(live.baseUrl, live.model);
      log(unload);
      if (env.AGENTIC_E2E_NO_LOG !== "1") {
        const file = path.join(__dirname, "..", "docs", "local-llm", "offload-log.md");
        await fs.appendFile(file, `| ${record.started.slice(0, 16).replace("T", " ")} | ${live.model} | comparison: ${path.basename(attemptDir)} (analyse and refactor tomlkit) | ${out.ended.slice(0, 120)}; ${minutes} min, ${usage.modelCalls} calls, ${unload} |\n`);
      }
    }
  });
});
