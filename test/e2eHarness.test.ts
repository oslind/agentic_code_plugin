/**
 * Keeps the real-model harness working in CI, where there is no model: a fake
 * model that answers by request kind drives one scenario through the harness,
 * a recording of it replays, and a model that never answers is caught.
 */
import { spawnSync } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAILURE_WORDS, runScenario } from "../e2e/harness";
import { liveConfigFromEnv, RecordingProvider, ReplayProvider } from "../e2e/providers";
import { thermostat, thermostatWithBug } from "../e2e/projects";
import { SCENARIOS } from "../e2e/scenarios";
import { ChatRequest, ModelProvider } from "../src/providers/types";

/** Answers like a model that does the research scenario right, whatever order the calls come in. */
function fakeModel(): ModelProvider {
  let turns = 0;
  return {
    model: "fake",
    contextWindow: 16384,
    async chat(req: ChatRequest) {
      switch (req.jsonSchema?.name) {
        case "coordinator_turn":
          return turns++ === 0
            ? { content: JSON.stringify({ reply: "I'll have a sub-agent read the project.", action: "research", request: "", questions: ["Which file sets the heating target, and what is the default?"] }) }
            : { content: JSON.stringify({ reply: "src/thermostat.js sets it; the default is 21.", action: "none", request: "" }) };
        case "worker_turn":
          return { content: JSON.stringify({ thought: "Found it.", call: { tool: "finish", summary: "src/thermostat.js sets the target: DEFAULT_TARGET = 21, 18 at night." } }) };
        case "answer_check":
          return { content: JSON.stringify({ answered: "yes", missing: [] }) };
        case undefined:
          return { content: "The heating target is set in src/thermostat.js. The default target is 21 degrees (18 in night mode)." };
        default:
          throw new Error(`unexpected request kind ${req.jsonSchema?.name}`);
      }
    },
  };
}

const research = SCENARIOS.find((s) => s.name === "research-answer")!;
let out: string;
beforeEach(async () => {
  out = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-e2e-self-"));
});
afterEach(async () => {
  await fs.rm(out, { recursive: true, force: true });
});

describe("end-to-end harness", () => {
  it("runs a scenario through the real controller and checks it, writing a transcript", async () => {
    const result = await runScenario(research, fakeModel(), { stallMs: 10000, timeoutMs: 20000, maxParallel: 1, outDir: out });
    expect(result.failures).toEqual([]);
    expect(result.done?.status).toBe("finished");
    expect(result.verdict).toEqual({ kind: "right", why: "" });
    expect(result.calls.map((c) => c.request.schema)).toContain("worker_turn");
    const transcript = await fs.readFile(path.join(out, "transcript.md"), "utf8");
    expect(transcript).toMatch(/^# research-answer: passed/);
    expect(transcript).toMatch(/^Verdict: right\. The bar: finished, "Finished/m);
    expect(transcript).toMatch(/src\/thermostat\.js/);
  });

  it("fails a scenario whose answer is wrong, saying why", async () => {
    const wrong: ModelProvider = {
      ...fakeModel(),
      chat: (() => {
        const inner = fakeModel();
        return async (req: ChatRequest) => (req.jsonSchema ? inner.chat(req) : { content: "I could not find it." });
      })(),
    };
    const result = await runScenario(research, wrong, { stallMs: 10000, timeoutMs: 20000, maxParallel: 1 });
    expect(result.passed).toBe(false);
    expect(result.failures.join("\n")).toMatch(/does not mention src\/thermostat\.js/);
    // A wrong answer to a question is a miss of its own kind: the bar after an answer claims nothing about work.
    expect(result.done?.status).toBe("finished");
    expect(result.verdict.kind).toBe("wrong_answer");
    expect(result.verdict.why).toMatch(/^the answer is wrong: .*does not mention src\/thermostat\.js/);
  });

  it("replays a recorded run without a model", async () => {
    const recorded = await runScenario(research, fakeModel(), { stallMs: 10000, timeoutMs: 20000, maxParallel: 1 });
    const replay = new ReplayProvider(recorded.calls);
    const result = await runScenario(research, replay, { stallMs: 10000, timeoutMs: 20000, maxParallel: 1 });
    expect(result.failures).toEqual([]);
    expect(replay.used).toBe(recorded.calls.length);
  });

  it("says the flow changed when a replay runs out of recorded replies", async () => {
    const recorded = await runScenario(research, fakeModel(), { stallMs: 10000, timeoutMs: 20000, maxParallel: 1 });
    const result = await runScenario(research, new ReplayProvider(recorded.calls.slice(0, 1)), { stallMs: 10000, timeoutMs: 20000, maxParallel: 1 });
    expect(result.passed).toBe(false);
  });

  it("stops a scenario whose model never answers, and reports where it was", async () => {
    const hung: ModelProvider = {
      model: "hung",
      contextWindow: 16384,
      chat: (req) => new Promise((_resolve, reject) => req.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    };
    const started = Date.now();
    const result = await runScenario(research, hung, { stallMs: 60000, timeoutMs: 1500, maxParallel: 1 });
    expect(Date.now() - started).toBeLessThan(15000);
    expect(result.failures[0]).toMatch(/^timed out after \d+ s\. Last entry before it was stopped: user/);
    expect(result.verdict).toEqual({ kind: "stopped", why: expect.stringMatching(/^timed out after \d+ s$/) });
  });

  it("stops a scenario whose model request goes silent, long before the scenario timeout", async () => {
    const hung: ModelProvider = {
      model: "hung",
      contextWindow: 16384,
      chat: (req) => new Promise((_resolve, reject) => req.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    };
    const result = await runScenario(research, hung, { stallMs: 60000, silenceMs: 1500, timeoutMs: 60000, maxParallel: 1 });
    expect(result.failures[0]).toMatch(/^model request silent: call 1 sent nothing back for \d+ s/);
    expect(result.durationMs).toBeLessThan(15000);
  });

  /**
   * A model for a change request whose steps take a while: the checks are written in `checksMs`, and a sub-agent's
   * first step never ends by itself. `order` gets the kind of each call as it starts.
   */
  function slowChangeModel(checksMs: number, order: string[]): ModelProvider {
    const wait = (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))));
      });
    let turns = 0;
    return {
      model: "fake",
      contextWindow: 16384,
      async chat(req: ChatRequest) {
        order.push(req.jsonSchema?.name ?? "text");
        switch (req.jsonSchema?.name) {
          case "coordinator_turn":
            return turns++ === 0
              ? { content: JSON.stringify({ reply: "I'll have a sub-agent add it.", action: "plan", request: "Add median(readings) to src/stats.js and export it.", goal: "change", complete: false }) }
              : { content: JSON.stringify({ reply: "It was stopped. Shall I start again?", action: "none", request: "", goal: "answer", complete: true }) };
          case "plan":
            return { content: JSON.stringify({ tasks: [{ id: "add-median", title: "Add median", instructions: "Add median(readings) to src/stats.js and export it.", dependsOn: [], fileScope: ["src/stats.js"] }] }) };
          case "acceptance_checks":
            await wait(checksMs, req.signal);
            return { content: JSON.stringify({ checks: [] }) };
          default:
            await wait(60000, req.signal);
            throw new Error(`not reached: ${req.jsonSchema?.name}`);
        }
      },
    };
  }
  const stopScenario = (stopAt?: "working" | "starting") => ({
    ...SCENARIOS.find((s) => s.name === "stop-then-continue")!,
    stopAfterMs: 200,
    ...(stopAt ? { stopAt } : {}),
    expect: async () => [],
    endStatus: ["finished" as const, "stopped" as const, "partial" as const],
    endsWithAnswer: false,
  });

  it("presses Stop only once a sub-agent works, however long the run's own first step takes (run 47)", async () => {
    // The checks take 2.5 s to write, far longer than the 200 ms the scenario waits before Stop.
    const order: string[] = [];
    await runScenario(stopScenario(), slowChangeModel(2500, order), { stallMs: 30000, timeoutMs: 40000, maxParallel: 1, outDir: out });
    const transcript = await fs.readFile(path.join(out, "transcript.md"), "utf8");
    expect(transcript).not.toMatch(/before the sub-agents started/);
    // The sub-agent's first step had been asked for before Stop came.
    expect(order).toContain("acceptance_checks");
    expect(order.indexOf("worker_turn")).toBeGreaterThan(order.indexOf("acceptance_checks"));
    expect(order.filter((k) => k === "coordinator_turn")).toHaveLength(2);
  }, 60000);

  it("can press Stop before any sub-agent starts, for the scenario that is about that", async () => {
    const order: string[] = [];
    await runScenario(stopScenario("starting"), slowChangeModel(8000, order), { stallMs: 30000, timeoutMs: 40000, maxParallel: 1, outDir: out });
    const transcript = await fs.readFile(path.join(out, "transcript.md"), "utf8");
    // Said by the coordinator, so its next turn reads it; then the bar and a line in the chat say the plan has not run,
    // whatever the reply to "continue" says (the fake model answers with action "none").
    expect(transcript).toMatch(/You stopped the run before the sub-agents started\. No sub-agent has worked and nothing in your project was changed\. The plan is still waiting/);
    expect(transcript).toMatch(/The plan above has not run, so nothing in your project was changed\. Say go, or press Run it, to start it\./);
    expect(order).not.toContain("worker_turn");
    expect(SCENARIOS.find((s) => s.name === "stop-before-start")).toMatchObject({ stopAt: "starting", stopAfterMs: 3000 });
  }, 60000);

  it("counts a model call in flight as activity, but nothing at all as a stall", async () => {
    const p = new RecordingProvider(fakeModel());
    const before = p.lastActivity;
    await p.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(p.inFlight).toBe(0);
    expect(p.lastActivity).toBeGreaterThanOrEqual(before);
    expect(p.calls[0]).toMatchObject({ n: 1, response: { content: expect.any(String) } });
  });

  const testsOf = async (files: Record<string, string>, dir: string) => {
    for (const [rel, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), text);
    }
    return spawnSync(process.execPath, ["test.js"], { cwd: dir, encoding: "utf8" });
  };

  it("starts a scenario from a project whose tests pass, unless it is about a failing test", async () => {
    expect(research.files).toBe(thermostat);
    const green = await testsOf(thermostat, path.join(out, "green"));
    expect(green.status).toBe(0);
    expect(green.stdout).toMatch(/5 passed, 0 failed/);

    // The planted bug: one failing test, and nothing else differs.
    const red = await testsOf(thermostatWithBug, path.join(out, "red"));
    expect(red.status).toBe(1);
    expect(red.stdout).toMatch(/FAIL average of three/);
    expect(red.stdout).toMatch(/4 passed, 1 failed/);
    expect(Object.keys(thermostatWithBug).filter((f) => thermostatWithBug[f] !== thermostat[f])).toEqual(["src/stats.js"]);

    // Only requests about the failing test or the bug, and the two about an old failure, start from it.
    const withBug = SCENARIOS.filter((s) => s.files["src/stats.js"]?.includes("return sum / 2;")).map((s) => s.name);
    expect(withBug.sort()).toEqual(["command-use", "fix-and-add-test", "fix-old-failing-test", "impossible-constraint", "old-failure-not-asked", "rename-with-old-failure", "research-finds-bug", "verify-fix"]);
    expect(new Set(SCENARIOS.map((s) => s.name)).size).toBe(SCENARIOS.length);
  });

  it("is off unless a model is named, with Ollama's address as the default", () => {
    expect(liveConfigFromEnv({})).toBeUndefined();
    expect(liveConfigFromEnv({ AGENTIC_E2E_MODEL: "qwen3:8b" })).toMatchObject({ baseUrl: "http://localhost:11434/v1", model: "qwen3:8b", contextWindow: 16384 });
  });
});

describe("FAILURE_WORDS", () => {
  it("finds a failure named in English or Swedish", () => {
    expect(FAILURE_WORDS.test('Följande kommandon misslyckades: $ npm test: Testen "average of three" misslyckades')).toBe(true);
    expect(FAILURE_WORDS.test("npm test failed on average of three.")).toBe(true);
    expect(FAILURE_WORDS.test("Klart. Allt fungerar.")).toBe(false);
  });
});
