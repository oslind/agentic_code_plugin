import * as vscode from "vscode";
import { OpenAICompatibleConfig, OpenAICompatibleProvider, WindowNotice } from "./providers/openaiCompatible";
import { StructuredOutputMode } from "./providers/types";
import { CheckConfig } from "./checks/runner";
import { safeLinkDirs } from "./changes/scratch";
import { isPlainCheckName } from "./worker/roles";
import { AutoApprove } from "./tools/policy";
import {
  autoRetriesFrom,
  commandIsolationFrom,
  scratchLimitsFrom,
  USER_ONLY_COMMAND_KEYS,
  USER_ONLY_SKILL_KEYS,
  skillSettingsFrom,
  USER_ONLY_SCRATCH_KEYS,
  baseUrlFrom,
  coordinatorHistoryTokensFrom,
  autoCompactFrom,
  compactSubAgentsFrom,
  legacyApiKeyFrom,
  maxConcurrentRequestsFrom,
  maxOutputTokensFrom,
  OversightLimits,
  oversightLimitsFrom,
  PERMISSION_KEYS,
  permissionsFrom,
  retiredOversightSettings,
  USER_ONLY_CHAT_KEYS,
  USER_ONLY_DELEGATION_KEYS,
  USER_ONLY_MODEL_KEYS,
  USER_ONLY_RUN_KEYS,
  userValue,
  isNumber,
  isString,
  workspaceOverrides,
  verificationModelFrom,
} from "./userSettings";

export { PERMISSION_KEYS } from "./userSettings";

/** Where the API key is kept in VS Code's secret storage (the OS keychain), never in settings files. */
export const API_KEY_SECRET = "agentic.model.apiKey";

let secretApiKey: string | undefined;

/** Keeps the API key from secret storage in memory, so building a request stays synchronous. */
export function setSecretApiKey(key: string | undefined): void {
  secretApiKey = key?.trim() || undefined;
}

/**
 * Reads the model settings fresh on every call, so changes apply to the next
 * request without a reload. Pass the workspace folder so folder-level
 * settings in a multi-root workspace are honoured for the model name and
 * tuning. The server address and the API key come from the user only: a
 * project can never change where your code and key are sent.
 */
export function readModelConfig(scope?: vscode.Uri): OpenAICompatibleConfig {
  const c = vscode.workspace.getConfiguration("agentic.model", scope);
  return {
    source: modelNameSource(scope),
    baseUrl: baseUrlFrom(c),
    model: userValue(c, "name", "qwen3.8:27b", isString),
    apiKey: secretApiKey ?? legacyApiKeyFrom(c),
    // 0 (the default): the window the server runs the model with. A number: the user's own upper limit.
    contextWindow: Math.max(0, userValue(c, "contextWindow", 0, isNumber)),
    detectWindow: true,
    temperature: userValue(c, "temperature", 0.2, isNumber),
    requestTimeoutMs: Math.max(0, c.get<number>("requestTimeoutMs", 0)),
    silenceWarningMs: Math.max(0, c.get<number>("silenceWarningMs", 300000)),
    structuredOutput: userValue(c, "structuredOutput", "json_schema" as StructuredOutputMode, (v): v is StructuredOutputMode => v === "json_schema" || v === "json_object" || v === "none"),
    stream: c.get<boolean>("stream", true),
    maxConcurrentRequests: maxConcurrentRequestsFrom(c),
    maxOutputTokens: maxOutputTokensFrom(c),
  };
}

/** The separate verification model from the user's settings, or undefined when none is set. */
export function readVerificationModel(): { model: string; contextWindow?: number } | undefined {
  return verificationModelFrom(vscode.workspace.getConfiguration("agentic.verification"));
}

/**
 * A provider for the current settings. Logs when the server forces a weaker
 * structured output mode, and warns when the server has gone silent.
 */
export function createProvider(
  scope: vscode.Uri | undefined,
  log: { warn(message: string): void; info?(message: string): void },
  override?: { model: string; contextWindow?: number },
  /** Shows the user a note about the model's context window. Without it, a warning is a VS Code notification. */
  notify?: (notice: WindowNotice) => void,
): OpenAICompatibleProvider {
  const config = readModelConfig(scope);
  return new OpenAICompatibleProvider(
    override ? { ...config, model: override.model, contextWindow: override.contextWindow ?? config.contextWindow, source: "agentic.verification.model from your user settings" } : config,
    fetch,
    (from, to, error) => log.warn(`The model server rejected structured output "${from}" (${error}). Using "${to}" instead; replies are still checked against the schema.`),
    (e) => {
      const secs = Math.round(e.silentMs / 1000);
      if (e.resumed) {
        (log.info ?? log.warn).call(log, `The model server at ${e.baseUrl} answered again after ${secs} s of silence.`);
        return;
      }
      const message = silenceMessage(e.baseUrl, secs);
      log.warn(message);
      void vscode.window.showWarningMessage(message);
    },
    (n) => {
      if (n.tone === "warning") log.warn(n.text);
      else (log.info ?? log.warn).call(log, n.text);
      if (notify) notify(n);
      else if (n.tone === "warning") void vscode.window.showWarningMessage(n.text);
    },
  );
}

/** The warning shown when the model server has sent nothing for a while. The request keeps waiting. */
export function silenceMessage(baseUrl: string, secs: number): string {
  return (
    `No response from the model server at ${baseUrl} for ${secs} s. It may still be reading a long prompt, or the request may have been closed on the server side. ` +
    `Agentic Code keeps waiting; press Stop to give up.`
  );
}

/** Says which settings scope the model name comes from, for error messages. */
export function modelNameSource(scope?: vscode.Uri): string {
  const i = vscode.workspace.getConfiguration("agentic.model", scope).inspect<string>("name");
  if (!i) return "agentic.model.name";
  const where: [unknown, string][] = [
    [i.workspaceFolderLanguageValue ?? i.workspaceFolderValue, "Folder settings"],
    [i.workspaceLanguageValue ?? i.workspaceValue, "Workspace settings"],
    [i.globalLanguageValue ?? i.globalValue, "User settings (includes Remote settings in WSL/SSH)"],
  ];
  const hit = where.find(([v]) => v !== undefined);
  return hit ? `agentic.model.name from ${hit[1]}` : "agentic.model.name, which is not set anywhere, so the built-in default is used";
}

export interface RunConfig {
  /** Checks from every settings level, including the project's own. Project checks are only suggestions. */
  checks: CheckConfig[];
  /** Commands of the checks in the user's own settings. Only these may run without asking when "Run commands" is on. */
  trustedCommands: Set<string>;
  maxParallel: number;
  maxTurns: number;
  maxFixRounds: number;
  linkDirs: string[];
}

export function readRunConfig(scope?: vscode.Uri): RunConfig {
  const c = vscode.workspace.getConfiguration("agentic", scope);
  const valid = (list: unknown): CheckConfig[] =>
    (Array.isArray(list) ? (list as CheckConfig[]) : []).filter((x) => typeof x?.name === "string" && typeof x?.command === "string" && x.name && x.command && isPlainCheckName(x.name));
  const checks = valid(c.get<unknown>("checks", []));
  return {
    checks,
    trustedCommands: new Set(valid(c.inspect<unknown>("checks")?.globalValue).map((x) => x.command)),
    maxParallel: Math.max(1, Math.min(8, userValue(c, "maxParallelWorkers", 2, isNumber))),
    maxTurns: userValue(c, "worker.maxTurns", 40, isNumber),
    maxFixRounds: userValue(c, "worker.maxFixRounds", 2, isNumber),
    // User settings only: a project must not choose what gets linked into the scratch copy.
    linkDirs: safeLinkDirs(c.inspect<unknown>("scratch.linkDirs")?.globalValue ?? []),
  };
}

/**
 * What happens without asking. A switch that is off means the user approves
 * each step in the chat. Workspace confinement and the protected files
 * (.git, secrets, .agentic) are never affected by these.
 */
export interface Permissions extends AutoApprove {
  /** Sub-agents' file changes are written to the project without review. */
  editFiles: boolean;
  /** The same for package.json, lockfiles and CI files. */
  sensitiveFiles: boolean;
  /** Check commands run without asking. */
  commands: boolean;
}

/**
 * Extra secret file patterns. Values from every level are combined, so a
 * project can add patterns but never remove the user's.
 */
export function readProtectedFiles(): string[] {
  // Second audit of 0.7.0, F11: read for every folder of a multi-root workspace, so a folder's own patterns count.
  const scopes: (vscode.Uri | undefined)[] = [undefined, ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri)];
  const all = scopes.flatMap((scope) => {
    const i = vscode.workspace.getConfiguration("agentic", scope).inspect<unknown>("protectedFiles");
    return [i?.globalValue, i?.workspaceValue, i?.workspaceFolderValue].flatMap((v) => (Array.isArray(v) ? v : []));
  });
  return [...new Set(all.filter((g): g is string => typeof g === "string"))];
}

/** The scratch copy's size budget and exclusions, from user settings only. */
export function readScratchLimits(): ReturnType<typeof scratchLimitsFrom> {
  return scratchLimitsFrom(vscode.workspace.getConfiguration("agentic.scratch"));
}

/** The isolation wrapper for commands (agentic.commands.isolation), from user settings only. */
export function readCommandIsolation(): string[] | undefined {
  return commandIsolationFrom(vscode.workspace.getConfiguration("agentic.commands"));
}

/** The switches from user settings only. A project's .vscode/settings.json cannot turn them on. */
export function readPermissions(): Permissions {
  return permissionsFrom(vscode.workspace.getConfiguration("agentic.autoApprove"));
}

/**
 * Security settings that the open project tries to set, for a warning. Their
 * values are ignored either way.
 */
export function ignoredProjectSettings(scope?: vscode.Uri): string[] {
  return [
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic.autoApprove", scope), PERMISSION_KEYS).map((k) => `agentic.autoApprove.${k}`),
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic.model", scope), USER_ONLY_MODEL_KEYS).map((k) => `agentic.model.${k}`),
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic.chat", scope), USER_ONLY_CHAT_KEYS).map((k) => `agentic.chat.${k}`),
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic", scope), USER_ONLY_RUN_KEYS).map((k) => `agentic.${k}`),
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic.delegation", scope), USER_ONLY_DELEGATION_KEYS).map((k) => `agentic.delegation.${k}`),
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic.scratch", scope), USER_ONLY_SCRATCH_KEYS).map((k) => `agentic.scratch.${k}`),
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic.commands", scope), USER_ONLY_COMMAND_KEYS).map((k) => `agentic.commands.${k}`),
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic.skills", scope), USER_ONLY_SKILL_KEYS).map((k) => `agentic.skills.${k}`),
    ...workspaceOverrides(vscode.workspace.getConfiguration("agentic.verification", scope), ["model", "contextWindow"]).map((k) => `agentic.verification.${k}`),
  ];
}

/** Whether agents use skills, and how project skills are used. User settings only, so a project cannot turn on its own skills. */
export function readSkillSettings(): { enabled: boolean; projectSkills: "ask" | "on" | "off" } {
  return skillSettingsFrom(vscode.workspace.getConfiguration("agentic.skills"));
}

/** Most tokens of earlier conversation sent with each coordinator message. User settings only, so a project cannot raise it. */
export function readCoordinatorHistoryTokens(): number {
  return coordinatorHistoryTokensFrom(vscode.workspace.getConfiguration("agentic.chat"));
}

/** Whether the conversation is compacted on its own near the context limit. User settings only: it adds model calls. */
export function readAutoCompact(): boolean {
  return autoCompactFrom(vscode.workspace.getConfiguration("agentic.chat"));
}

/** Whether sub-agents summarize their older steps near the context limit. User settings only: it adds model calls. */
export function readCompactSubAgents(): boolean {
  return compactSubAgentsFrom(vscode.workspace.getConfiguration("agentic.delegation"));
}

/**
 * The oversight level (check-ins, progress looks, result reviews,
 * verification and fix-up rounds) and the per-run model-call cap.
 * User settings only, so a project cannot make a run call the model more.
 */
export function readOversightLimits(): OversightLimits {
  return oversightLimitsFrom(vscode.workspace.getConfiguration("agentic.delegation"));
}

/** Retired oversight settings still in the user's settings, as full keys. */
export function readRetiredOversightSettings(): string[] {
  return retiredOversightSettings(vscode.workspace.getConfiguration("agentic.delegation")).map((k) => `agentic.delegation.${k}`);
}

/** Times a failed sub-agent is retried automatically. User settings only, so a project cannot make a run call the model more. */
export function readAutoRetries(): number {
  return autoRetriesFrom(vscode.workspace.getConfiguration("agentic.delegation"));
}
