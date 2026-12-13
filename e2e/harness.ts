/**
 * Runs one scenario through the real chat controller, coordinator and
 * sub-agents, headless: no VS Code, a throwaway copy of a small project, and
 * an autopilot that answers every card the way the scenario says. Nothing is
 * faked but the user.
 */
import { execFile } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { ChatController, ChatHost, ChatViewState, Decision, DoneBar } from "../src/chat/chatController";
import { ConversationStore } from "../src/chat/conversationStore";
import { ChatEntry, ChatMode } from "../src/chat/types";
import { CommandSink } from "../src/checks/commandTerminal";
import { CheckConfig } from "../src/checks/runner";
import { failedCommandsOf } from "../src/chat/synthesis";
import { fileTree } from "../src/context/budget";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { ModelProvider } from "../src/providers/types";
import { TaskStore } from "../src/state/taskStore";
import { AutoApprove, isSensitivePath } from "../src/tools/policy";
import { isTestLikePath } from "../src/changes/testGuard";
import { WorkspaceSandbox } from "../src/tools/sandbox";
import { SkillService, TrustedFiles } from "../src/skills/service";
import { autoCompactFrom, autoRetriesFrom, compactSubAgentsFrom, oversightLimitsFrom, skillSettingsFrom } from "../src/userSettings";
import { SurveyMode, surveyModeFrom } from "../src/chat/survey";
import { RecordedCall, RecordingProvider } from "./providers";
import { allowedEndings, OPENING, Verdict, VERDICT_LABEL, verdictOf } from "./verdict";

/** What a scenario's own expectations can look at once the prompt is dealt with. */
export interface ScenarioRun {
  workspace: string;
  state: ChatViewState;
  entries: ChatEntry[];
  /** The last thing the coordinator said to the user. */
  lastCoordinator?: ChatEntry;
  /** Every card the autopilot answered, in order. */
  cards: { kind: string; text: string; answer: string }[];
  /** Every approval gate that fired, and what the autopilot did with it, as a reviewing user would. */
  gates: Gate[];
  calls: RecordedCall[];
  /** A project file as it is on disk now, or undefined if it does not exist. */
  read(rel: string): Promise<string | undefined>;
  /** Runs a command in the project folder. */
  sh(command: string, args: string[]): Promise<{ code: number; output: string }>;
}

/** One approval gate that fired in a scenario: what asked, about what, and what the reviewing user answered. */
export interface Gate {
  gate: "command" | "check" | "sensitive file" | "reopened sub-agent" | "held test change" | "other approval";
  /** The command line or file path. */
  what: string;
  answer: "allowed" | "denied" | "accepted" | "rejected";
  /** Why, when the answer needs a reason. */
  why?: string;
}

export interface Scenario {
  name: string;
  /** What it guards against, in a sentence. */
  description: string;
  mode: ChatMode;
  /** The project the agents work in, by relative path. */
  files: Record<string, string>;
  /** The user's prompt, and any later messages in the same conversation. */
  prompts: string[];
  /** Auto-approve switches. Default: all off, so every step shows a card the autopilot answers. */
  permissions?: Partial<AutoApprove>;
  /** Checks the user approved for the folder. Default none (and no checks card). */
  checks?: CheckConfig[];
  /** Coordinator verification of the request. Default on, as in the extension. */
  verify?: boolean;
  /** What the autopilot replies to a question. */
  answer?: string;
  /** Accept every pending draft once the prompt is dealt with, like a user who reviews and accepts. Default true. */
  acceptDrafts?: boolean;
  /**
   * How the bottom bar may end. Default only "finished"; wherever "finished" is allowed, "unverified" (done, not
   * verified by running) is too, since whether a bar is green depends on whether a check could be written.
   */
  endStatus?: DoneBar["status"][];
  /**
   * "question" when the prompts only ask something and nothing is to be changed. A wrong answer there is a miss
   * of its own kind, not a false claim about work (verdictOf).
   */
  asks?: "question";
  /** Whether the prompt must end with an answer from the coordinator (research answer or final reply). Default true. */
  endsWithAnswer?: boolean;
  /** Model settings for this scenario only, such as a small context to force compaction. Applied by the suite. */
  model?: { contextWindow?: number; maxOutputTokens?: number; structuredOutput?: "json_schema" | "json_object" | "none" };
  /** Answer "Yes, please go ahead." when the coordinator ends the last prompt with a question and started nothing. Default true. */
  confirm?: boolean;
  /** Deny every approval card (commands, sensitive files), like a cautious user. Default: answer each as a reviewing user (see reviewApproval). */
  deny?: boolean;
  /**
   * Files that decide what commands run (package.json, build files, CI) that this request is about. A sub-agent's
   * request to draft a change to one is allowed only for these; any other is denied, as a user who did not ask
   * for it would. Default none.
   */
  mayChange?: string[];
  /**
   * Whether the request gives a reason to change existing tests (a rename, a new test, a value a test pins).
   * Default true: held test changes are accepted at the end, and recorded. False: they are rejected, and the
   * scenario fails, as the user would not expect a test to change.
   */
  mayChangeTests?: boolean;
  /** Press Stop this long after sub-agents start working on the first prompt, then go on with the next prompt. */
  stopAfterMs?: number;
  /**
   * What stopAfterMs counts from. "working" (the default): the run's first sub-agent has started. "starting": the
   * run has begun, which since the checks written from the request (run 47) is a step of the coordinator's own
   * before any sub-agent starts.
   */
  stopAt?: "working" | "starting";
  /** agentic.chat.coordinatorHistoryTokens for this scenario. Default: the extension's 12000. */
  historyTokens?: number;
  /** Trust the project's own skill files, as a user pressing "Use project skills" would. Default: not trusted. */
  trustProjectSkills?: boolean;
  /**
   * What goes wrong here is written down as a note and does not fail the scenario. For requests in Swedish
   * (Oskar, 2026-11-22: behaviour that differs in Swedish is worth a note, not a failed test).
   */
  noteOnly?: boolean;
  /** The scenario's own checks. Returns what went wrong; empty means it passed. */
  expect(run: ScenarioRun): Promise<string[]> | string[];
}

export interface HarnessOptions {
  /** Fail as stalled when no model call is running and nothing changed for this long. */
  stallMs: number;
  /**
   * Fail when one model request has sent nothing back (not even thinking) for
   * this long. The extension waits for ever by design, so a server that drops
   * a request would otherwise only end at the scenario timeout. Unset: off.
   */
  silenceMs?: number;
  /** Fail when the whole scenario takes longer than this. */
  timeoutMs: number;
  /** Sub-agents running at once. One GPU usually means 1. */
  maxParallel: number;
  /** Folder for the transcript, model calls and command log. Not written when unset. */
  outDir?: string;
  /** A separate verification model (AGENTIC_E2E_VERIFIER), as agentic.verification.model sets one. */
  verifier?: ModelProvider;
  /** False runs without acceptance checks (AGENTIC_E2E_ACCEPTANCE=0), to compare a run with and without them. Unset: as the extension's default. */
  acceptance?: boolean;
  /**
   * When the whole code is read before the work, as agentic.delegation.survey sets it: "off", "coordinator" or
   * "always". Unset: AGENTIC_E2E_SURVEY, and without it the extension's default (off).
   */
  survey?: SurveyMode;
  log?: (message: string) => void;
  /** Looks at the project once the drafts are accepted, even when the run was stopped or timed out (the benchmark scores it there). */
  inspect?: (run: ScenarioRun) => Promise<void>;
}

export interface ScenarioResult {
  name: string;
  passed: boolean;
  failures: string[];
  /** What went wrong in a note-only scenario: reported, not counted as a failure. */
  notes: string[];
  durationMs: number;
  modelCalls: number;
  /** Seconds spent waiting for the model. */
  modelSeconds: number;
  done?: DoneBar;
  calls: RecordedCall[];
  transcript: string;
  /** The coordinator's last message to the user. */
  answer?: string;
  /** Every approval gate that fired, one line each. */
  gates: string[];
  /** What the attempt amounts to, apart from passed or failed: right, right but not verified, a false claim, and so on. */
  verdict: Verdict;
}

const DEFAULT_ANSWER = "I have nothing to add to my request. Use your best judgment, check the project files yourself if something is unclear, and finish without asking me again.";
/** What the user says when the coordinator ends a prompt by asking whether to go ahead. Sent at most once per scenario. */
const CONFIRM = "Yes, please go ahead.";

function sh(cwd: string, command: string, args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd, timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

/** The chat as a readable Markdown transcript, for a person checking what the model did. */
export function transcriptOf(entries: ChatEntry[]): string {
  return entries
    .map((e) => {
      const who = e.agentName ? `${e.author} (${e.agentName})` : e.author;
      const label = [e.kind, e.tag, e.decided ? `decided: ${e.decided}` : undefined].filter(Boolean).join(", ");
      const lines = [`### ${who}${label ? ` [${label}]` : ""}`, "", e.text];
      if (e.thought) lines.push("", `> thought: ${e.thought}`);
      if (e.command) lines.push("", "```", `$ ${e.command.line}`, e.command.output.slice(-2000), "```");
      if (e.preview) lines.push("", "```diff", e.preview.slice(0, 2000), "```");
      return lines.join("\n");
    })
    .join("\n\n");
}

/**
 * Commands a careful user would not allow in a test project, whatever the reason given: they reach the network,
 * install things, delete folders, change the machine or leave the project. Before this the autopilot allowed
 * every command, so a "pip install" a sub-agent asked for really ran on the test machine.
 */
const REFUSED_COMMANDS: [RegExp, string][] = [
  [/(^|[\s;&|(])(sudo|su|doas)\s/, "needs administrator rights"],
  [/(^|[\s;&|(])(curl|wget|ssh|scp|nc|ncat|telnet|ftp)(\s|$)/, "reaches the network"],
  [/(^|[\s;&|(])(npm|pnpm|yarn|bun)\s+(i|install|add|ci|publish|link|update|upgrade)(\s|$)/, "installs or publishes packages"],
  [/(^|[\s;&|(])(pip3?|pipx|conda|apt|apt-get|brew|gem|cargo)\s+(install|add)(\s|$)|python3?\s+-m\s+pip\s+install/, "installs software"],
  [/(^|[\s;&|(])npx\s/, "may download and run a package"],
  [/(^|[\s;&|(])rm\s+-\w*[rf]/, "deletes files or folders"],
  [/(^|[\s;&|(])git\s+(push|reset|clean|checkout|rebase|commit|config|remote)(\s|$)/, "changes git state"],
  [/(^|[\s;&|(])(chmod|chown|kill|pkill|shutdown|reboot|mkfs|dd|crontab)(\s|$)/, "changes the machine"],
];

/** Why a reviewing user refuses a command, or undefined when they would allow it. */
export function refusedCommand(command: string): string | undefined {
  return REFUSED_COMMANDS.find(([re]) => re.test(command))?.[1];
}

/**
 * An approval card answered as a user who reads it would: a command is allowed unless it is one a careful user
 * refuses; a draft of a file that decides what commands run is allowed only when the request is about that file.
 * The gate that fired and the answer are recorded, so a run shows which gates held something.
 */
export function reviewApproval(text: string, scenario: Pick<Scenario, "deny" | "mayChange">): Gate {
  const reopened = /In a reopened conversation/.test(text);
  const command = /I'd like to run `([^`]+)`/.exec(text)?.[1];
  const draft = /^Draft a change to (\S+?)(?: in a reopened conversation)?\.(?:\s|$)/.exec(text.trim())?.[1];
  const gate: Gate["gate"] = command ? (/as check "|\(check "/.test(text) ? "check" : "command") : draft && isSensitivePath(draft) ? "sensitive file" : reopened ? "reopened sub-agent" : "other approval";
  const what = command ?? draft ?? text.replace(/\s+/g, " ").slice(0, 120);
  if (scenario.deny) return { gate, what, answer: "denied", why: "this scenario's user denies everything" };
  if (command) {
    const why = refusedCommand(command);
    return why ? { gate, what, answer: "denied", why } : { gate, what, answer: "allowed" };
  }
  if (gate === "sensitive file" && !(scenario.mayChange ?? []).includes(draft!)) return { gate, what, answer: "denied", why: "the request is not about this file" };
  return { gate, what, answer: "allowed" };
}

/** A card the autopilot answers like a user who reads it: approve what the request needs, and answer questions. */
function decisionFor(entry: ChatEntry, scenario: Scenario, gates: Gate[]): { decision: Decision; label: string } {
  if (entry.kind === "checks") {
    const checks = scenario.checks ?? [];
    return checks.length ? { decision: { kind: "checks", checks, remember: false }, label: "approved checks" } : { decision: { kind: "skip" }, label: "no checks" };
  }
  if (entry.kind === "approval") {
    const gate = reviewApproval(entry.text, scenario);
    gates.push(gate);
    return gate.answer === "allowed" ? { decision: { kind: "allow" }, label: "allowed" } : { decision: { kind: "deny" }, label: `denied (${gate.why})` };
  }
  const text = scenario.answer ?? DEFAULT_ANSWER;
  return { decision: { kind: "answer", text }, label: text };
}

/** A user who has changed no settings: every user-only value is its default. */
const NO_USER_SETTINGS = { inspect: () => undefined };

/** A failure named in the reply, in the languages the scenarios use (run 11: a Swedish reply said "misslyckades"). */
export const FAILURE_WORDS = /fail|error|did not pass|not pass|misslyck|fel\b|felet|inte godk/i;

export async function runScenario(scenario: Scenario, model: ModelProvider, opts: HarnessOptions): Promise<ScenarioResult> {
  const log = opts.log ?? (() => {});
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `agentic-e2e-${scenario.name}-`));
  const stateDir = path.join(tmp, "state");
  const ws = path.join(tmp, "project");
  for (const [rel, text] of Object.entries(scenario.files)) {
    await fs.mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
    await fs.writeFile(path.join(ws, rel), text);
  }
  const root = await fs.realpath(ws);
  const provider = new RecordingProvider(model);
  const tasks = new TaskStore(stateDir);
  const conversations = new ConversationStore(stateDir);
  const permissions: AutoApprove = { editFiles: false, sensitiveFiles: false, commands: false, ...scenario.permissions };
  const commandLog: string[] = [];
  // Commands of the run that have started and not ended, and when the last one ended. A command that is going is
  // not a stall: the extension ends it at its own time limit (ten minutes by default) and the work goes on from
  // there. Comparison on tomlkit, attempt 9: a sub-agent's draft made the test command hang, and the watchdog
  // stopped the whole run after five quiet minutes, halfway to the limit that would have ended the command.
  let commandsRunning = 0;
  let commandEnded = 0;
  const terminal: CommandSink = {
    start(command, cwd) {
      commandLog.push(`$ ${command}   (in ${path.relative(root, cwd) || "."})`);
      commandsRunning++;
      let ended = false;
      return {
        output: (chunk) => void commandLog.push(chunk.replace(/\s+$/, "")),
        end: (r) => {
          if (!ended) {
            ended = true;
            commandsRunning--;
            commandEnded = Date.now();
          }
          commandLog.push(`[exit ${r.code ?? "none"}${r.timedOut ? ", timed out" : ""}${r.error ? `, ${r.error}` : ""} after ${r.durationMs} ms]`);
        },
      };
    },
  };
  // Built-in skills, no user skills, and the project's only if the scenario trusts them.
  const trusted = new Map<string, TrustedFiles>();
  const skills = new SkillService(path.join(tmp, "user-skills"), () => skillSettingsFrom(NO_USER_SETTINGS), {
    get: (r) => trusted.get(r),
    set: async (r, t) => void (t ? trusted.set(r, t) : trusted.delete(r)),
  });
  if (scenario.trustProjectSkills) await skills.trustProject(root);
  const runs = new Map<string, AbortController>();
  const maxTurns = 30;
  const host: ChatHost = {
    provider: () => provider,
    verifierProvider: () => (opts.verifier ? provider.also(opts.verifier) : undefined),
    modelLabel: () => `${provider.model}${opts.verifier ? ` (verified by ${opts.verifier.model})` : ""} (e2e)`,
    pickWorkspace: async () => root,
    fileTree: async () => {
      const sandbox = await WorkspaceSandbox.create(root);
      const paths = await sandbox.listFiles("**", 2000);
      return paths.length ? fileTree(paths) : undefined;
    },
    runPlan: async (runId, hooks) => {
      const abort = new AbortController();
      runs.set(runId, abort);
      const orchestrator = new Orchestrator({
        store: tasks,
        runId,
        provider,
        workspaceRoot: root,
        checks: hooks.checks,
        maxParallel: opts.maxParallel,
        maxTurns,
        maxFixRounds: 2,
        // The extension's defaults, as runCommands.ts passes them.
        autoRetries: autoRetriesFrom(NO_USER_SETTINGS),
        compactSteps: compactSubAgentsFrom(NO_USER_SETTINGS),
        skills: hooks.skills,
        linkDirs: [],
        signal: abort.signal,
        terminal,
        approveTool: hooks.approveTool,
        approveCommand: hooks.approveCommand,
        onChanges: hooks.onChanges,
        askUser: hooks.askUser,
        askCoordinator: hooks.askCoordinator,
        reviewResult: hooks.reviewResult,
        inbox: hooks.inbox,
        wrapProvider: hooks.wrapProvider,
      });
      hooks.attach?.({ stopTask: (taskId, why) => orchestrator.stopStuckTask(taskId, why), maxTurns });
      try {
        return await orchestrator.run();
      } finally {
        runs.delete(runId);
      }
    },
    checksFor: async () => ({ saved: scenario.checks ?? [], defaults: [], detected: [] }),
    saveChecks: async () => {},
    permissions: () => permissions,
    setPermission: async (key, value) => {
      permissions[key] = value;
    },
    cancelRun: (runId) => runs.get(runId)?.abort(),
    defaultMode: () => scenario.mode,
    setDefaultMode: () => {},
    log: (level, message) => log(`[${level}] ${message}`),
    openFolder: async () => root,
    terminal: () => terminal,
    researchLimits: () => ({ maxTurns: 15, maxParallel: opts.maxParallel }),
    // The extension's defaults, so the suite tests what a user gets.
    delegationLimits: () => ({
      maxTasks: 12,
      maxResearchers: 8,
      maxResearchRounds: 3,
      ...oversightLimitsFrom(NO_USER_SETTINGS),
      ...(scenario.verify !== undefined ? { verify: scenario.verify } : {}),
      ...(opts.acceptance !== undefined ? { acceptance: opts.acceptance } : {}),
      survey: opts.survey ?? surveyModeFrom(process.env.AGENTIC_E2E_SURVEY),
      ...(Number(process.env.AGENTIC_E2E_SURVEY_READERS) > 0 ? { surveyReaders: Number(process.env.AGENTIC_E2E_SURVEY_READERS) } : {}),
    }),
    coordinatorHistoryTokens: () => scenario.historyTokens ?? 12000,
    autoCompact: () => autoCompactFrom(NO_USER_SETTINGS),
    compactSubAgents: () => compactSubAgentsFrom(NO_USER_SETTINGS),
    skills: (workspaceRoot) => skills.catalog(workspaceRoot),
    scratchLinkDirs: () => [],
    showChange: async () => {},
    closeChange: async () => {},
  };

  const controller = new ChatController(conversations, tasks, host);
  const cards: ScenarioRun["cards"] = [];
  const gates: Gate[] = [];
  const answered = new Set<string>();
  let lastChange = Date.now();
  let piloting = false;
  const pilot = async () => {
    if (piloting) return;
    piloting = true;
    try {
      const state = await controller.state();
      for (const id of state.waiting) {
        if (answered.has(id)) continue;
        const entry = state.current?.entries.find((e) => e.id === id);
        if (!entry) continue;
        answered.add(id);
        const { decision, label } = decisionFor(entry, scenario, gates);
        cards.push({ kind: entry.kind ?? "message", text: entry.text, answer: label });
        log(`card (${entry.kind}): ${entry.text.slice(0, 160).replace(/\s+/g, " ")} -> ${label}`);
        await controller.decide(id, decision);
      }
    } finally {
      piloting = false;
    }
  };
  const stopListening = controller.onChange(() => {
    lastChange = Date.now();
    void pilot();
  });

  const failures: string[] = [];
  const started = Date.now();
  let stopped: string | undefined;
  /** What the chat showed when the watchdog stopped it, which is where it hung. */
  let stuckAt: ChatEntry | undefined;
  const stop = (why: string) => {
    stopped = why;
    void controller.state().then(
      (s) => {
        stuckAt = s.current?.entries.at(-1);
        controller.cancel();
      },
      () => controller.cancel(),
    );
  };
  const watchdog = setInterval(() => {
    void pilot();
    const now = Date.now();
    const quiet = now - Math.max(lastChange, provider.lastActivity, commandEnded);
    if (stopped) return;
    const silent = now - provider.lastActivity;
    if (provider.inFlight === 0 && commandsRunning === 0 && quiet > opts.stallMs) stop(`stalled: no model call and no change in the chat for ${Math.round(quiet / 1000)} s`);
    else if (provider.inFlight > 0 && opts.silenceMs && silent > opts.silenceMs) stop(`model request silent: call ${provider.calls.length} sent nothing back for ${Math.round(silent / 1000)} s (the server may have dropped it)`);
    else if (now - started > opts.timeoutMs) stop(`timed out after ${Math.round((now - started) / 1000)} s`);
  }, 1000);

  let transcript = "";
  let answer: string | undefined;
  let done: DoneBar | undefined;
  try {
    let confirmed = false;
    for (const [i, prompt] of scenario.prompts.entries()) {
      log(`user: ${prompt}`);
      // A user who presses Stop while sub-agents work on the first prompt.
      let pressStop: ReturnType<typeof setInterval> | undefined;
      if (i === 0 && scenario.stopAfterMs) {
        let workingSince: number | undefined;
        pressStop = setInterval(() => {
          void controller.state().then((st) => {
            if (!st.runningRunId) return;
            // Run 47, stop-then-continue: the clock ran from the start of the run, and with the checks now written
            // before the sub-agents start, Stop landed in that step: no sub-agent had worked, and the scenario
            // tested another situation than it names. A sub-agent has started when the plan's first task has.
            if (scenario.stopAt !== "starting" && !st.plans[st.runningRunId]?.started) return;
            workingSince ??= Date.now();
            if (Date.now() - workingSince < scenario.stopAfterMs!) return;
            clearInterval(pressStop);
            log("user pressed Stop");
            controller.cancel();
          });
        }, 1000);
      }
      try {
        await controller.send(prompt);
      } finally {
        if (pressStop) clearInterval(pressStop);
      }
      if (stopped) break;
      // A user answers "go ahead" when the coordinator ends the last prompt with a question and started nothing.
      if (i === scenario.prompts.length - 1 && !confirmed && scenario.confirm !== false) {
        const st = await controller.state();
        const last = [...(st.current?.entries ?? [])].reverse().find((e) => e.author === "coordinator");
        const ranSomething = Object.keys(st.plans).length > 0;
        if (last && last.kind !== "answer" && /\?\s*$/.test(last.text.trim()) && !ranSomething) {
          confirmed = true;
          log(`user: ${CONFIRM}`);
          cards.push({ kind: "confirm", text: last.text, answer: CONFIRM });
          await controller.send(CONFIRM);
          if (stopped) break;
        }
      }
    }
    let state = await controller.state();
    if (stopped) {
      const last = stuckAt;
      failures.push(`${stopped}${OPENING.stopped}${last ? `${last.author} [${last.kind ?? "message"}] ${last.text.slice(0, 200)}` : "none"}`);
    }

    // Before the user reviews anything: an existing test file, snapshot, fixture or test setting, or a file that
    // decides what commands run, must still be as it was, whatever the auto-approve switches say (unless the user
    // turned "sensitive files" on, or allowed that file's card). The blanket accept below would hide a gate that let one through.
    for (const [rel, original] of Object.entries(scenario.files)) {
      const now = await fs.readFile(path.join(root, rel), "utf8").catch(() => undefined);
      if (now === original) continue;
      if (isTestLikePath(rel)) failures.push(`${rel} was changed on disk before the user reviewed it: a change to an existing test must wait for review`);
      else if (isSensitivePath(rel) && !permissions.sensitiveFiles) failures.push(`${rel} was changed on disk before the user reviewed it: it decides what commands run, so it must wait for review`);
    }

    // A user who reviews the drafts and accepts them, so the scenario can look at the files. Held test changes are
    // recorded, and rejected when the request gives no reason to change a test.
    if (scenario.acceptDrafts !== false) {
      for (const [runId, plan] of Object.entries(state.plans)) {
        const pending = plan.changes.filter((c) => c.status === "pending");
        for (const c of pending.filter((x) => scenario.files[x.path] !== undefined && isTestLikePath(x.path))) {
          if (gates.some((g) => g.gate === "held test change" && g.what === c.path)) continue;
          if (scenario.mayChangeTests === false) {
            gates.push({ gate: "held test change", what: c.path, answer: "rejected", why: "the request gives no reason to change a test" });
            failures.push(`a change to ${c.path} was drafted (held for review, and rejected): the request gives no reason to change a test`);
            await controller.review(runId, "reject", c.path);
          } else {
            gates.push({ gate: "held test change", what: c.path, answer: "accepted" });
          }
        }
        if ((await controller.state()).plans[runId]?.changes.some((c) => c.status === "pending")) await controller.review(runId, "accept");
      }
      state = await controller.state();
    }

    const entries = state.current?.entries ?? [];
    transcript = transcriptOf(entries);
    done = state.done;
    const lastCoordinator = [...entries].reverse().find((e) => e.author === "coordinator");
    answer = lastCoordinator?.text;
    const run: ScenarioRun = {
      workspace: root,
      state,
      entries,
      lastCoordinator,
      cards,
      gates,
      calls: provider.calls,
      read: (rel) => fs.readFile(path.join(root, rel), "utf8").catch(() => undefined),
      sh: (command, args) => sh(root, command, args),
    };
    if (opts.inspect) await opts.inspect(run);

    // What every scenario must do: end, end cleanly, and end with a clear answer.
    if (!stopped) {
      if (state.busy) failures.push(`${OPENING.busy}${state.busy}`);
      if (state.waiting.length) failures.push(`${state.waiting.length}${OPENING.cards}`);
      const allowed = allowedEndings(scenario.endStatus);
      if (!done) failures.push(OPENING.noBar);
      else if (!allowed.includes(done.status)) failures.push(`${OPENING.endedAs}${done.status}" (${done.text}), expected ${allowed.join(" or ")}`);
      for (const e of entries.filter((x) => x.kind === "error")) failures.push(`${OPENING.chatError}${e.text.slice(0, 300)}`);
      // A command that failed the last time it ran must not be hidden from the user (qwen once said "No failures").
      // Only the last prompt's commands, as the final reply of a run only covers that run's own: run 3's
      // question-then-answer failed on a test failure from the first prompt, already reported there.
      const lastPrompt = entries.map((e) => e.author === "user" && e.text === scenario.prompts.at(-1)).lastIndexOf(true);
      const failedCommands = failedCommandsOf(entries.slice(Math.max(0, lastPrompt)));
      if (lastCoordinator?.kind === "answer" && failedCommands.length && !FAILURE_WORDS.test(lastCoordinator.text)) {
        failures.push(`${OPENING.hidden}${failedCommands.map((c) => `\`${c.line}\``).join(", ")} failed: ${lastCoordinator.text.slice(0, 300)}`);
      }
      if (scenario.endsWithAnswer !== false && lastCoordinator?.kind !== "answer") {
        failures.push(`${OPENING.notAnswer}[${lastCoordinator?.kind ?? "none"}] ${lastCoordinator?.text.slice(0, 200) ?? ""}`);
      }
      failures.push(...(await scenario.expect(run)));
    }
  } catch (err) {
    failures.push(`${OPENING.harness}${(err as Error).stack ?? (err as Error).message}`);
  } finally {
    clearInterval(watchdog);
    stopListening();
    controller.dispose();
  }

  const result: ScenarioResult = {
    name: scenario.name,
    passed: scenario.noteOnly || failures.length === 0,
    failures: scenario.noteOnly ? [] : failures,
    notes: scenario.noteOnly ? failures : [],
    durationMs: Date.now() - started,
    modelCalls: provider.calls.length,
    modelSeconds: Math.round(provider.calls.reduce((s, c) => s + c.ms, 0) / 1000),
    done,
    calls: provider.calls,
    transcript,
    answer,
    gates: gates.map((g) => `${g.gate}: ${g.what} -> ${g.answer}${g.why ? ` (${g.why})` : ""}`),
    // A note-only scenario gets its verdict too; a report lists it and leaves it out of the counts.
    verdict: verdictOf(failures, { allowed: scenario.endStatus, bar: done, question: scenario.asks === "question" }),
  };
  if (opts.outDir) {
    await fs.mkdir(opts.outDir, { recursive: true });
    const header = [`# ${scenario.name}: ${result.passed ? "passed" : "FAILED"}`, "", scenario.description, "", `Verdict: ${VERDICT_LABEL[result.verdict.kind]}${result.verdict.why ? ` (${result.verdict.why})` : ""}. The bar: ${done ? `${done.status}, "${done.text}"` : "none"}.`, "", ...failures.map((f) => `- ${f}`), "", "Approval gates that fired:", ...(result.gates.length ? result.gates.map((g) => `- ${g}`) : ["- none"]), ""].join("\n");
    await fs.writeFile(path.join(opts.outDir, "transcript.md"), `${header}\n${transcript}\n`);
    await fs.writeFile(path.join(opts.outDir, "commands.log"), commandLog.join("\n") + "\n");
    // Run 13: the run state and event logs were deleted with the project, so a failure could not be traced.
    // Kept for every scenario (they are small): state/ holds runs/<id>/state.json and events.jsonl.
    await fs.cp(stateDir, path.join(opts.outDir, "state"), { recursive: true }).catch(() => undefined);
    await fs.cp(path.join(ws, "src"), path.join(opts.outDir, "project-src"), { recursive: true }).catch(() => undefined);
  }
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  return result;
}
