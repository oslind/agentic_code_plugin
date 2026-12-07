import { ChangeViews } from "./ui/changeViews";
import { promises as fs, readFileSync } from "fs";
import * as path from "path";
import { relativeInside } from "./tools/paths";
import * as vscode from "vscode";
import { z } from "zod";
import { setExtraSecretPatterns } from "./tools/policy";
import { removeStaleScratch, setScratchBase, setScratchLimits } from "./changes/scratch";
import { setCommandIsolation } from "./checks/runner";
import { API_KEY_SECRET, createProvider, ignoredProjectSettings, readProtectedFiles, readScratchLimits, readCommandIsolation, PERMISSION_KEYS, readCoordinatorHistoryTokens, readAutoCompact, readCompactSubAgents, readModelConfig, readVerificationModel, readOversightLimits, readPermissions, readRetiredOversightSettings, readRunConfig, readSkillSettings, setSecretApiKey } from "./config";
import { isNumber, isString, legacyApiKeyFrom, OVERSIGHT_LEVELS, userValue } from "./userSettings";
import { DEFAULT_SURVEY_READERS, surveyModeFrom } from "./chat/survey";
import { fileTree } from "./context/budget";
import { parallelWaves } from "./coordinator/plan";
import { planRequest } from "./coordinator/planner";
import { callStructured } from "./llm/structured";
import { keyTransportProblem, OpenAICompatibleProvider } from "./providers/openaiCompatible";
import { RetryingProvider } from "./providers/retrying";
import { TaskStore } from "./state/taskStore";
import { WorkspaceSandbox } from "./tools/sandbox";
import { ChatController } from "./chat/chatController";
import { CheckConfig } from "./checks/runner";
import { DetectedCheck, detectChecks } from "./checks/detect";
import { ConversationStore } from "./chat/conversationStore";
import { ChatMode } from "./chat/types";
import { ChatViewProvider } from "./ui/chatView";
import { confinedFolder, offerResume, registerRunCommands } from "./ui/runCommands";
import { ProjectTerminals } from "./ui/projectTerminal";
import { TaskTreeProvider } from "./ui/taskTree";
import { SkillService, TrustedFiles } from "./skills/service";

const FILE_LIMIT = 2000;

function checksKey(root: string): string {
  return `agentic.checks:${root}`;
}

/**
 * Agents may only work inside the folder open in VS Code. With several
 * folders open, the user picks one, and the run is confined to it.
 */
async function pickWorkspaceFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");
  if (folders.length === 0) {
    vscode.window.showErrorMessage("Open a project folder first. Agents can only work inside the open folder.");
    return undefined;
  }
  if (folders.length === 1) return folders[0];
  return vscode.window.showWorkspaceFolderPick({ placeHolder: "Which folder may the agents work in?" });
}

/**
 * Loads the API key from secret storage. An older version kept it in user
 * settings in plain text; that key is moved into secret storage and removed
 * from the settings file.
 */
async function loadApiKey(context: vscode.ExtensionContext, output: vscode.LogOutputChannel): Promise<void> {
  let key = await context.secrets.get(API_KEY_SECRET);
  const legacy = legacyApiKeyFrom(vscode.workspace.getConfiguration("agentic.model"));
  if (!key && legacy) {
    await context.secrets.store(API_KEY_SECRET, legacy);
    key = legacy;
    output.info("Moved the API key from agentic.model.apiKey in your settings into VS Code's secret storage.");
  }
  if (legacy) {
    await vscode.workspace
      .getConfiguration("agentic.model")
      .update("apiKey", undefined, vscode.ConfigurationTarget.Global)
      .then(undefined, (err: Error) => output.warn(`Could not remove agentic.model.apiKey from your settings: ${err.message}`));
  }
  setSecretApiKey(key);
}

/**
 * When this VSIX was packaged (out/build.json, written by scripts/stamp-build.mjs), as " · built 11-05 13:02".
 * The version only changes at a release, so the build time tells two builds of the same version apart.
 */
function buildStamp(extensionPath: string): string {
  try {
    const { builtAt } = JSON.parse(readFileSync(path.join(extensionPath, "out", "build.json"), "utf8")) as { builtAt?: unknown };
    const d = typeof builtAt === "string" ? new Date(builtAt) : undefined;
    if (!d || Number.isNaN(d.getTime())) return "";
    const two = (n: number) => String(n).padStart(2, "0");
    return ` · built ${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  } catch {
    // A development build (F5) has no stamp.
    return "";
  }
}

/** Says, once per folder and session, that the project's own settings tried to change security settings and were ignored. */
function warnAboutProjectSettings(output: vscode.LogOutputChannel): vscode.Disposable {
  const warned = new Set<string>();
  const check = () => {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const keys = ignoredProjectSettings(folder.uri);
      const id = `${folder.uri.toString()}|${keys.join(",")}`;
      if (!keys.length || warned.has(id)) continue;
      warned.add(id);
      const message = `The project "${folder.name}" tries to set ${keys.join(", ")} in its own settings. Agentic Code ignores this: these settings only count in your user settings, so a project cannot approve work for you, redirect model requests, or raise the limits on model load, on how many model calls a run makes, and on how much of your conversation is sent.`;
      output.warn(message);
      void vscode.window.showWarningMessage(message);
    }
  };
  let retiredWarned = "";
  const checkRetired = () => {
    const keys = readRetiredOversightSettings();
    if (!keys.length || keys.join(",") === retiredWarned) return;
    retiredWarned = keys.join(",");
    const message = `${keys.join(", ")} ${keys.length === 1 ? "is" : "are"} no longer used. Agentic Code now has one setting for how closely the coordinator watches and checks sub-agents: agentic.delegation.oversight ("off", "light", "standard" or "thorough"). You can remove the old ${keys.length === 1 ? "setting" : "settings"}.`;
    output.warn(message);
    void vscode.window.showInformationMessage(message);
  };
  check();
  checkRetired();
  return vscode.Disposable.from(
    vscode.workspace.onDidChangeWorkspaceFolders(check),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("agentic.autoApprove") || e.affectsConfiguration("agentic.model") || e.affectsConfiguration("agentic.chat") || e.affectsConfiguration("agentic.delegation") || e.affectsConfiguration("agentic.skills")) check();
      if (e.affectsConfiguration("agentic.delegation")) checkRetired();
    }),
  );
}

/** Written to the user's skills folder the first time it is opened, as a starting point. */
const SKILL_EXAMPLE = `---
name: my-skill
description: One line that tells the planner when this skill fits
for: coder, research
---
Short numbered steps for one kind of work. Name the tools to use
(read_file, search, run_command, replace_in_file) and the commands of
your projects. Keep it under about 400 words: small models follow short
skills best. Save a copy as a .md file in this folder to use it.
`;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Agentic Code", { log: true });
  const build = buildStamp(context.extensionPath);
  void loadApiKey(context, output).catch((err) => output.warn(`Could not read the API key from secret storage: ${(err as Error).message}`));
  context.subscriptions.push(warnAboutProjectSettings(output));
  setExtraSecretPatterns(readProtectedFiles());
  // Scratch copies live in the extension's own storage, never in the project, so a link planted in the project cannot move them.
  setScratchBase(path.join(context.globalStorageUri.fsPath, "scratch"));
  setScratchLimits(readScratchLimits());
  setCommandIsolation(readCommandIsolation());
  void removeStaleScratch().catch((err) => output.warn(`Could not clean up old scratch copies: ${(err as Error).message}`));
  const store = new TaskStore(context.globalStorageUri.fsPath);
  const tree = new TaskTreeProvider(store);

  const views = ChangeViews.register(context, store);
  const terminals = new ProjectTerminals();
  context.subscriptions.push(terminals);
  // The user's own skills live in the extension's storage, never in a project.
  const userSkillsDir = path.join(context.globalStorageUri.fsPath, "skills");
  const TRUST_KEY = "agentic.skills.trusted";
  const skills = new SkillService(userSkillsDir, readSkillSettings, {
    get: (root) => context.globalState.get<Record<string, TrustedFiles>>(TRUST_KEY)?.[root],
    set: async (root, trusted) => {
      const all = { ...(context.globalState.get<Record<string, TrustedFiles>>(TRUST_KEY) ?? {}) };
      if (trusted) all[root] = trusted;
      else delete all[root];
      await context.globalState.update(TRUST_KEY, all);
    },
  });
  // Only the folder open in VS Code: a closed folder's skills are never read.
  const skillsFor = async (root: string) => {
    const folder = await confinedFolder({ workspaceRoot: root }).catch(() => undefined);
    return skills.catalog(folder?.uri.fsPath);
  };
  const openSkillsFolder = async () => {
    await fs.mkdir(userSkillsDir, { recursive: true });
    const readme = path.join(userSkillsDir, "README.md.example");
    await fs.writeFile(readme, SKILL_EXAMPLE, { flag: "wx" }).catch(() => undefined);
    await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(readme)).then(undefined, () => undefined);
    await vscode.window.showTextDocument(vscode.Uri.file(readme), { preview: true });
  };
  const runs = registerRunCommands(context, store, tree, output, views, terminals, skillsFor, () => chat);

  // Third audit of 0.7.0 (Gemini), F-12: conversations are kept for all projects together, so a project's own
  // settings could set this to 3 and have the user's other conversations deleted. The user's settings only.
  const conversations = new ConversationStore(context.globalStorageUri.fsPath, () =>
    userValue(vscode.workspace.getConfiguration("agentic.chat"), "historySize", 10, (v): v is number => typeof v === "number" && Number.isFinite(v)),
  );
  const chat = new ChatController(conversations, store, {
    // Gateway errors (a 504 from a proxy) and brief outages are retried after a wait, as for runs.
    // What the server says about the model's context window is a note in the open conversation.
    provider: (root) =>
      new RetryingProvider(createProvider(root ? vscode.Uri.file(root) : undefined, output, undefined, (n) => void chat.notice(n.text, n.tone)), 3, 1000, (n, ms, err) =>
        output.warn(`Model request failed (${err.message.slice(0, 200)}). Trying again in ${Math.round(ms / 1000)} s (attempt ${n + 1}).`),
      ),
    // The separate verification model, when the user set one; otherwise the working model verifies.
    verifierProvider: (root) => {
      const verifier = readVerificationModel();
      if (!verifier) return undefined;
      return new RetryingProvider(createProvider(root ? vscode.Uri.file(root) : undefined, output, verifier, (n) => void chat.notice(n.text, n.tone)), 3, 1000, (n, ms, err) =>
        output.warn(`Verification model request failed (${err.message.slice(0, 200)}). Trying again in ${Math.round(ms / 1000)} s (attempt ${n + 1}).`),
      );
    },
    coordinatorHistoryTokens: () => readCoordinatorHistoryTokens(),
    autoCompact: () => readAutoCompact(),
    compactSubAgents: () => readCompactSubAgents(),
    modelLabel: (root) => {
      const c = readModelConfig(root ? vscode.Uri.file(root) : undefined);
      // The version and build time show which build is installed, which helps when trying a new VSIX.
      const verifier = readVerificationModel();
      // The window prompts are sized to, and whether the server said it: a wrong window is the first thing to rule out when replies are cut.
      const w = OpenAICompatibleProvider.windowOf(c);
      const from = w.from === "server" ? "from the server" : w.from === "setting" ? "from your settings" : "default, the server has not said";
      return `${c.model}${verifier ? ` (verified by ${verifier.model})` : ""} at ${c.baseUrl} · context ${w.tokens.toLocaleString("en-US")} tokens (${from}) · v${context.extension.packageJSON.version as string}${build}`;
    },
    pickWorkspace: async () => (await pickWorkspaceFolder())?.uri.fsPath,
    // Only paths inside the conversation's folder can be attached, and only the paths are sent.
    pickFiles: async (root) => {
      const folder = await confinedFolder({ workspaceRoot: root }).catch(() => undefined);
      if (!folder) return [];
      const picked = await vscode.window.showOpenDialog({ defaultUri: folder.uri, canSelectMany: true, canSelectFiles: true, canSelectFolders: false, openLabel: "Attach" });
      return relativeInside(await fs.realpath(folder.uri.fsPath), (picked ?? []).map((u) => u.fsPath));
    },
    // The coordinator only ever sees the file list of a folder that is open right now.
    fileTree: async (root) => {
      const folder = await confinedFolder({ workspaceRoot: root }).catch(() => undefined);
      if (!folder) return undefined;
      const sandbox = await WorkspaceSandbox.create(folder.uri.fsPath);
      const paths = await sandbox.listFiles("**", FILE_LIMIT);
      return paths.length ? fileTree(paths) : undefined;
    },
    runPlan: (runId, hooks) => runs.start(runId, hooks),
    skills: skillsFor,
    skillsView: async (root) => {
      const folder = await confinedFolder({ workspaceRoot: root }).catch(() => undefined);
      return (await skills.status(folder?.uri.fsPath)).view;
    },
    trustProjectSkills: async (root, trust) => {
      const folder = await confinedFolder({ workspaceRoot: root }).catch(() => undefined);
      if (!folder) return;
      if (!trust) {
        await skills.untrustProject(folder.uri.fsPath);
        output.info(`Stopped using the project skills of ${folder.uri.fsPath}`);
        return;
      }
      const n = await skills.trustProject(folder.uri.fsPath);
      output.info(`Trusted ${n} project skill file(s) in ${folder.uri.fsPath} as they are now`);
    },
    openSkill: async (root, name) => {
      const folder = await confinedFolder({ workspaceRoot: root }).catch(() => undefined);
      const skill = await skills.find(folder?.uri.fsPath, name);
      if (!skill) return;
      if (skill.source === "builtin" || !skill.file) {
        const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: `---\nname: ${skill.name}\ndescription: ${skill.description}\nfor: ${skill.roles.join(", ")}\n---\n${skill.body}\n` });
        await vscode.window.showTextDocument(doc, { preview: true });
        return;
      }
      const uri = skill.source === "project" && folder ? vscode.Uri.joinPath(folder.uri, ...skill.file.split("/")) : vscode.Uri.file(skill.file);
      await vscode.window.showTextDocument(uri, { preview: true });
    },
    openSkillsFolder,
    // Checks the user approved are kept per folder, so switching projects switches checks.
    checksFor: async (root) => {
      const folder = await confinedFolder({ workspaceRoot: root }).catch(() => undefined);
      const run = readRunConfig(folder?.uri);
      const defaults = run.checks;
      const userDefaults = defaults.filter((c) => run.trustedCommands.has(c.command));
      const saved = context.workspaceState.get<CheckConfig[]>(checksKey(root));
      let detected: DetectedCheck[] = [];
      if (folder) {
        const sandbox = await WorkspaceSandbox.create(folder.uri.fsPath);
        const files = await sandbox.listFiles("**", FILE_LIMIT).catch(() => [] as string[]);
        detected = await detectChecks(files, (p) => sandbox.readFile(p).catch(() => undefined));
      }
      return { saved, defaults, userDefaults, detected };
    },
    permissions: () => readPermissions(),
    setPermission: async (key, value) => {
      if (!PERMISSION_KEYS.includes(key)) return;
      await vscode.workspace.getConfiguration("agentic.autoApprove").update(key, value, vscode.ConfigurationTarget.Global);
    },
    oversight: () => readOversightLimits().level,
    setOversight: async (level) => {
      if (!OVERSIGHT_LEVELS.includes(level)) return;
      // Saved in user settings: the level adds model calls, so only user settings count (see userSettings.ts).
      await vscode.workspace.getConfiguration("agentic.delegation").update("oversight", level, vscode.ConfigurationTarget.Global);
    },
    saveChecks: async (root, checks) => {
      await context.workspaceState.update(checksKey(root), checks);
      output.info(`Saved ${checks.length} check(s) for ${root}: ${checks.map((c) => `${c.name} = ${c.command}`).join("; ") || "none"}`);
    },
    cancelRun: (runId) => runs.cancel(runId),
    defaultMode: () =>
      context.globalState.get<ChatMode>("agentic.chatMode") ??
      userValue(vscode.workspace.getConfiguration("agentic.chat"), "defaultMode", "plan" as ChatMode, (v): v is ChatMode => v === "plan" || v === "act"),
    setDefaultMode: (mode) => void context.globalState.update("agentic.chatMode", mode),
    log: (level, message) => output[level](message),
    openFolder: async (root) => (await confinedFolder({ workspaceRoot: root }).catch(() => undefined))?.uri.fsPath,
    showChange: (runId, filePath) => views.show(runId, filePath),
    closeChange: (runId, filePath) => views.close(runId, filePath),
    afterAccept: async (root, filePaths, open) => {
      const warnings: string[] = [];
      for (const rel of filePaths) {
        const uri = vscode.Uri.joinPath(vscode.Uri.file(root), ...rel.split("/"));
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath === uri.fsPath);
        // VS Code reloads an open file that has no unsaved edits; one with unsaved edits keeps showing them.
        if (doc?.isDirty) warnings.push(`${rel} has unsaved edits in an editor, so that editor still shows your text, not the accepted draft. The draft is on disk: use "File: Revert File" to see it, or save to keep your version.`);
      }
      if (open && filePaths[0]) {
        const uri = vscode.Uri.joinPath(vscode.Uri.file(root), ...filePaths[0].split("/"));
        await vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true }).then(undefined, (err) => output.warn(`Could not open ${filePaths[0]}: ${(err as Error).message}`));
      }
      return warnings;
    },
    delegationLimits: () => {
      const c = vscode.workspace.getConfiguration("agentic.delegation");
      return {
        maxTasks: userValue(c, "maxTasks", 12, isNumber),
        maxResearchers: userValue(c, "maxResearchers", 8, isNumber),
        maxResearchRounds: userValue(c, "maxResearchRounds", 3, isNumber),
        // Reading the whole code adds one model call per part, so only the user's own settings turn it on.
        survey: surveyModeFrom(userValue(c, "survey", "off", isString)),
        surveyReaders: userValue(c, "surveyReaders", DEFAULT_SURVEY_READERS, isNumber),
        // The oversight level adds model calls on its own, so only user settings count (a project cannot raise it).
        ...readOversightLimits(),
      };
    },
    scratchLinkDirs: (workspaceRoot) => readRunConfig(vscode.Uri.file(workspaceRoot)).linkDirs,
    terminal: (workspaceRoot) => terminals.for(workspaceRoot),
    researchLimits: () => {
      const c = readRunConfig();
      return { maxTurns: Math.min(c.maxTurns, 30), maxParallel: c.maxParallel };
    },
  });
  const chatView = new ChatViewProvider(context.extensionUri, chat, store, output);
  const resumeFailed = (err: unknown) => output.warn(`Could not check for interrupted runs: ${(err as Error).message}`);
  void chat.interruptedRuns().then(() => {
    void offerChatResume(chat, chatView).catch(resumeFailed);
    void offerResume(store, (runId) => chat.owns(runId)).catch(resumeFailed);
  }, resumeFailed);
  context.subscriptions.push(
    output,
    { dispose: () => chat.dispose() },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("agentic.protectedFiles")) setExtraSecretPatterns(readProtectedFiles());
      if (e.affectsConfiguration("agentic.scratch")) setScratchLimits(readScratchLimits());
      if (e.affectsConfiguration("agentic.commands")) setCommandIsolation(readCommandIsolation());
      if (e.affectsConfiguration("agentic.autoApprove") || e.affectsConfiguration("agentic.delegation.oversight")) chat.settingsChanged();
      if (!e.affectsConfiguration("agentic.model")) return;
      // The user may have switched model or server; try the configured format again.
      OpenAICompatibleProvider.resetFallbacks();
      const c = readModelConfig();
      output.info(`Model settings changed: now ${c.model} at ${c.baseUrl} (${c.source})`);
      chat.settingsChanged();
    }),
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, chatView, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("agentic.newTask", () => chatView.focus(true)),
    vscode.commands.registerCommand("agentic.editChecks", async () => {
      await chatView.focus();
      await chat.editChecks();
    }),
    vscode.commands.registerCommand("agentic.openSettings", () =>
      vscode.commands.executeCommand("workbench.action.openSettings", `@ext:${context.extension.id}`),
    ),
    vscode.commands.registerCommand("agentic.showHistory", async () => {
      const list = await conversations.list();
      const pick = await vscode.window.showQuickPick(
        [
          { label: "$(add) New task", id: "" },
          ...list.map((c) => ({ label: c.title, description: new Date(c.updatedAt).toLocaleString(), detail: c.workspaceRoot, id: c.id })),
        ],
        { placeHolder: "Switch conversation" },
      );
      if (!pick) return;
      if (pick.id) await chat.open(pick.id);
      await chatView.focus(!pick.id);
    }),
    vscode.window.registerTreeDataProvider("agentic.tasks", tree),
    vscode.commands.registerCommand("agentic.refreshTasks", () => tree.refresh()),
    context.secrets.onDidChange(async (e) => {
      if (e.key !== API_KEY_SECRET) return;
      setSecretApiKey(await context.secrets.get(API_KEY_SECRET));
      chat.settingsChanged();
    }),
    vscode.commands.registerCommand("agentic.setApiKey", async () => {
      const key = await vscode.window.showInputBox({
        prompt: `API key for ${readModelConfig().baseUrl}. It is kept in VS Code's secret storage, not in a settings file. Leave empty to remove the key.`,
        password: true,
        ignoreFocusOut: true,
      });
      if (key === undefined) return;
      if (key.trim()) await context.secrets.store(API_KEY_SECRET, key.trim());
      else await context.secrets.delete(API_KEY_SECRET);
      setSecretApiKey(key);
      const problem = keyTransportProblem(readModelConfig().baseUrl, key.trim() || undefined);
      if (problem) vscode.window.showWarningMessage(`API key saved in secret storage. ${problem}`);
      else vscode.window.showInformationMessage(key.trim() ? "API key saved in secret storage." : "API key removed.");
    }),
    vscode.commands.registerCommand("agentic.testModelConnection", async () => {
      const config = readModelConfig();
      const provider = createProvider(undefined, output);
      output.info(`Testing ${config.model} at ${config.baseUrl}`);
      try {
        // A structured call tests both reachability and that the model can follow a JSON format.
        const reply = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Asking ${config.model}...` },
          () =>
            callStructured({
              provider,
              messages: [{ role: "user", content: 'Reply with the JSON object {"ok": true}.' }],
              schema: z.object({ ok: z.boolean() }),
              schemaName: "ping",
              onAttempt: (n, err) => n > 0 && output.warn(`Retry ${n}: ${err}`),
            }),
        );
        output.info(`Reply: ${JSON.stringify(reply)}`);
        vscode.window.showInformationMessage(`${config.model} answered with valid JSON.`);
      } catch (err) {
        output.error((err as Error).message);
        vscode.window.showErrorMessage(`Model test failed: ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("agentic.plan", async () => {
      const request = await vscode.window.showInputBox({
        prompt: "What should the agents do?",
        placeHolder: "Add a dark mode toggle to the settings page",
        ignoreFocusOut: true,
      });
      if (!request?.trim()) return;
      const folder = await pickWorkspaceFolder();
      if (!folder) return;
      const config = readModelConfig(folder.uri);
      const provider = createProvider(folder.uri, output);
      try {
        const result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Planning with ${config.model}...`, cancellable: true },
          async (_progress, token) => {
            const abort = new AbortController();
            token.onCancellationRequested(() => abort.abort());
            const sandbox = await WorkspaceSandbox.create(folder.uri.fsPath);
            const paths = await sandbox.listFiles("**", FILE_LIMIT);
            return planRequest(
              provider,
              {
                request,
                fileTree: paths.length ? fileTree(paths) : undefined,
                project: sandbox,
                maxTasks: userValue(vscode.workspace.getConfiguration("agentic.delegation"), "maxTasks", 12, isNumber),
                skills: await skills.catalog(folder.uri.fsPath).catch(() => undefined),
              },
              { signal: abort.signal, onAttempt: (n, err) => n > 0 && output.warn(`Plan retry ${n}: ${err}`) },
            );
          },
        );
        const run = await store.createRun(request, folder.uri.fsPath);
        await store.addTasks(run.id, result.plan.tasks);
        for (const r of result.repairs) {
          await store.log({ runId: run.id, taskId: r.taskId, type: "plan_repair", message: `now waits for ${r.addedDependency}: ${r.reason}` });
        }
        const waves = parallelWaves(result.plan.tasks);
        output.info(`Planned ${result.plan.tasks.length} task(s) in ${waves.length} wave(s): ${waves.map((w) => `[${w.join(", ")}]`).join(" ")}`);
        if (result.droppedContext.length) output.warn(`Left out to fit the context window: ${result.droppedContext.join(", ")}`);
        tree.refresh();
        const next = await vscode.window.showInformationMessage(`Planned ${result.plan.tasks.length} task(s). Review them in the Agentic view.`, "Run now");
        if (next === "Run now") await vscode.commands.executeCommand("agentic.runPlan", { kind: "run", run: await store.load(run.id) });
      } catch (err) {
        output.error((err as Error).message);
        vscode.window.showErrorMessage(`Planning failed: ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand("agentic.openSkillsFolder", openSkillsFolder),
    vscode.commands.registerCommand("agentic.showLog", async () => {
      const runs = await store.listRuns();
      output.info(`${runs.length} saved run(s) in ${context.globalStorageUri.fsPath}`);
      output.show();
    }),
  );
}

/** Offers to resume a chat run that VS Code closed under. The chat itself also shows a Resume button. */
async function offerChatResume(chat: ChatController, view: ChatViewProvider): Promise<void> {
  const [first, ...more] = await chat.interruptedRuns();
  if (!first) return;
  const request = first.request.replace(/\s+/g, " ").trim();
  const shown = request.length > 80 ? `${request.slice(0, 79)}…` : request;
  const choice = await vscode.window.showInformationMessage(
    `VS Code closed while "${shown}" was running${more.length ? ` (and ${more.length} more run(s))` : ""}. Its drafts are kept.`,
    "Resume",
    "Show in chat",
  );
  if (!choice) return;
  await chat.open(first.conversationId);
  await view.focus();
  if (choice === "Resume") await chat.resumeRun(first.runId);
}

export function deactivate(): void {}
