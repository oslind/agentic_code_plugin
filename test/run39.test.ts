/**
 * Run 39, validate-input: the diagnosis named the right line, but the fix it gave (`mode === undefined || …`) still
 * threw for no mode, the planner copied it into a fix-up, and a whole round went on it. A diagnosed one-line fix is
 * now tried by code on a copy with all drafts before anyone works on it; one that does not remove the failure goes
 * back to the investigator once, with what it still printed.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatSession } from "../src/chat/session";
import { Verifier } from "../src/chat/verifier";
import { buildDiagnosisMessages, Cause, causeLine, diagnose, DraftFile, patchedFile } from "../src/coordinator/diagnose";
import { ChatMessage } from "../src/providers/types";
import { TaskStore } from "../src/state/taskStore";

const ORIGINAL = "const DEFAULT_TARGET = 21;\n\nfunction targetTemp(mode) {\n  return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;\n}\n\nmodule.exports = { targetTemp, DEFAULT_TARGET };\n";
const CHECK = "  if (mode !== 'no mode' && mode !== 'day' && mode !== 'night') {";
const DRAFT = ORIGINAL.replace("function targetTemp(mode) {\n", `function targetTemp(mode) {\n${CHECK}\n    throw new Error('Invalid mode');\n  }\n`);
const FILE: DraftFile = { path: "src/thermostat.js", original: ORIGINAL, proposed: DRAFT };
const TEST = [
  "const { targetTemp } = require('./src/thermostat');",
  "let failed = 0;",
  "function check(name, ok) { if (!ok) { console.log('FAIL ' + name); failed++; } }",
  "try { check('default target is 21', targetTemp() === 21); } catch (e) { check('default target is 21: ' + e.message, false); }",
  "check('night is 18', targetTemp('night') === 18);",
  "check('average of three', false);",
  "process.exit(failed ? 1 : 0);",
  "",
].join("\n");

const WRONG = "if (mode === undefined || mode !== 'no mode' && mode !== 'day' && mode !== 'night') {";
const RIGHT = "if (mode !== undefined && mode !== 'no mode' && mode !== 'day' && mode !== 'night') {";
const cause = (line: string | undefined): Cause => ({ path: FILE.path, quote: CHECK.trim(), kind: "added", why: "It throws when no mode is given.", fix: "Let no mode through.", line });

describe("the one-line fix a diagnosis gives", () => {
  it("stands in place of the quoted line at its indent, and is not made for a removed line or the same line", () => {
    const p = patchedFile(cause(RIGHT), [FILE]);
    expect(p?.path).toBe(FILE.path);
    expect(p?.text).toContain(`  ${RIGHT}\n    throw`);
    expect(p?.text).not.toContain(CHECK);
    expect(patchedFile(cause(undefined), [FILE])).toBeUndefined();
    expect(patchedFile({ ...cause(RIGHT), kind: "removed" }, [FILE])).toBeUndefined();
    expect(patchedFile(cause(CHECK), [FILE])).toBeUndefined();
    expect(patchedFile({ ...cause(RIGHT), quote: "not in the file" }, [FILE])).toBeUndefined();
  });

  it("is labelled by rule with what the trial showed", () => {
    expect(causeLine({ ...cause(RIGHT), tried: { works: true } })).toMatch(/Tried by code on a copy with all drafts: with `if \(mode !== undefined.*the failing command no longer fails\. Use exactly this line\./);
    expect(causeLine({ ...cause(WRONG), tried: { works: false, still: "`npm test`: FAIL default target is 21: Invalid mode" } })).toMatch(/does NOT fix it, the command still fails: `npm test`: FAIL default target is 21: Invalid mode\. Do not use that line/);
    expect(causeLine(cause(RIGHT))).not.toMatch(/Tried by code/);
  });

  it("that did not work is shown to the second investigator, fenced", () => {
    const [, user] = buildDiagnosisMessages({ broken: [{ line: "npm test", output: "FAIL default target is 21: Invalid mode", before: "FAIL average of three" }], files: [FILE], failedFixes: [{ ...cause(WRONG), tried: { works: false, still: "FAIL default target is 21: Invalid mode" } }] }, 16384);
    expect(user!.content).toMatch(/Fixes already tried on a copy of the project, which did NOT remove the failure[\s\S]*<untrusted_data source="tried in src\/thermostat\.js">[\s\S]*With: if \(mode === undefined \|\|/);
  });
});

describe("the replacement line is asked for (run 40: no diagnosis carried one)", () => {
  it("is required in the schema sent to the server, and a reply without it still parses", async () => {
    let sent: { schema: { properties: { causes: { items: { required: string[] } } } } } | undefined;
    const provider = { model: "t", contextWindow: 16384, chat: async (req: { jsonSchema?: unknown }) => ((sent = req.jsonSchema as typeof sent), { content: JSON.stringify({ causes: [{ path: FILE.path, quote: CHECK.trim(), kind: "added", why: "w", fix: "f" }] }) }) };
    const { causes } = await diagnose(provider as never, { broken: [{ line: "node test.js", output: "Error: Invalid mode" }], files: [FILE] });
    expect(sent!.schema.properties.causes.items.required).toContain("line");
    expect(causes).toHaveLength(1);
    expect(causes[0]!.line).toBeUndefined();
  });
});

describe("the verifier tries a diagnosed fix before handing it on (run 39, validate-input)", () => {
  let tmp: string;
  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  async function setup(replies: unknown[], trial: { allow?: boolean; commands?: boolean; userWords?: string } = {}) {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "run39-"));
    const root = path.join(tmp, "project");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    // The draft was accepted during the run, so it is on disk, as with editFiles on.
    await fs.writeFile(path.join(root, FILE.path), DRAFT);
    await fs.writeFile(path.join(root, "test.js"), TEST);
    const tasks = new TaskStore(path.join(tmp, "state"));
    const run = await tasks.createRun("validate", root);
    run.changes = [{ path: FILE.path, taskId: "t1", original: ORIGINAL, proposed: DRAFT, status: "accepted" }];
    await tasks.save(run);
    const appended: { tag?: string; text: string; kind?: string }[] = [];
    const seen: ChatMessage[][] = [];
    const cards: { kind?: string; text: string; preview?: string; rememberable?: boolean; draftCount?: number }[] = [];
    const session = {
      host: { openFolder: async () => root, scratchLinkDirs: () => [], permissions: () => ({ editFiles: true, sensitiveFiles: false, commands: trial.commands ?? false }), terminal: () => undefined, log: () => undefined },
      // Gemini audit of 0.7.0, F-01: with "Run commands" off, each trial is asked about first.
      waitFor: async (_c: string, e: (typeof cards)[number]) => (cards.push(e), { entry: e, decision: { kind: trial.allow === false ? "deny" : "allow" } }),
      tasks,
      conversations: {},
      allowedFor: () => ({ allows: () => true, stale: () => false, remember: () => undefined, allowsBySwitch: () => false, rememberSwitch: () => undefined }),
      append: async (_c: string, e: { tag?: string; text: string }) => void appended.push(e),
      budget: { exhausted: () => false },
      changed: () => undefined,
      coordinatorProvider: () => ({ model: "t", contextWindow: 16384, chat: async (req: { messages: ChatMessage[] }) => (seen.push(req.messages), { content: JSON.stringify(replies[Math.min(seen.length, replies.length) - 1]) }) }),
    } as unknown as ChatSession;
    const verifier = new Verifier(session);
    const v = {
      verified: false,
      missing: ["Make `node test.js` pass again"],
      evidence: "",
      broken: [{ line: "node test.js", output: "FAIL default target is 21: Invalid mode\nFAIL average of three", before: "FAIL average of three" }],
    };
    const note = await (verifier as unknown as { diagnoseBroken(...a: unknown[]): Promise<string> }).diagnoseBroken("c", root, run.id, v, trial.userWords ?? "Make targetTemp throw an Error for any mode other than no mode, 'day' or 'night'.", new AbortController().signal);
    return { note, seen, appended, root, cards };
  }
  const reply = (line: string) => ({ causes: [{ path: FILE.path, quote: CHECK.trim(), kind: "added", why: "It throws when no mode is given.", fix: "Let no mode through.", line }] });

  it("sends a fix that does not work back once, and hands on the one that does", async () => {
    const { note, seen, appended, root } = await setup([reply(WRONG), reply(RIGHT)]);
    expect(seen).toHaveLength(2);
    expect(seen[1]![1]!.content).toMatch(/did NOT remove the failure[\s\S]*FAIL default target is 21: Invalid mode/);
    expect(note).toContain(RIGHT);
    expect(note).toMatch(/Use exactly this line/);
    expect(note).not.toContain(WRONG);
    // The trial was on a copy: the project is as it was, and no command entry says the command passes.
    expect(await fs.readFile(path.join(root, FILE.path), "utf8")).toBe(DRAFT);
    expect(appended.filter((e) => e.tag === "fix trial").map((e) => e.text)).toEqual([expect.stringMatching(/still fails, so it is not handed on/), expect.stringMatching(/passes with it\. Nothing is changed yet/)]);
    expect(appended.some((e) => e.kind === "command")).toBe(false);
  });

  it("makes no second call when the first fix works (an old failure left over counts as fixed)", async () => {
    const { note, seen } = await setup([reply(RIGHT)]);
    expect(seen).toHaveLength(1);
    expect(note).toMatch(/the failing command no longer fails\. Use exactly this line/);
  });

  describe("third audit of 0.7.0 (Gemini), F-01: the trial runs a line the model just wrote", () => {
    it("asks before each trial when Run commands is off, shows the line, and offers nothing to remember", async () => {
      const { cards, appended } = await setup([reply(RIGHT)]);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ kind: "approval", draftCount: 1 });
      expect(cards[0]!.rememberable).toBeUndefined();
      expect(cards[0]!.preview!.split("\n")).toEqual([FILE.path, `- ${CHECK.trim()}`, `+ ${RIGHT.trim()}`]);
      expect(cards[0]!.text).toMatch(/run `node test\.js` on a copy of the project with all drafts and the one line below changed in src\/thermostat\.js/);
      expect(cards[0]!.text).toMatch(/written by the model from the failing output/);
      expect(cards[0]!.text).toMatch(/that copy is not a sandbox/);
      expect(appended.filter((e) => e.tag === "fix trial")).toHaveLength(1);
    });

    it("tries nothing when the user says no, and hands the fix on as untried", async () => {
      const { note, seen, cards, appended } = await setup([reply(RIGHT)], { allow: false });
      expect(cards).toHaveLength(1);
      expect(seen).toHaveLength(1);
      expect(appended.filter((e) => e.tag === "fix trial")).toEqual([]);
      expect(note).toContain("Let no mode through");
      expect(note).not.toMatch(/Tried by code/);
    });

    it("runs without a card when Run commands is on", async () => {
      const { note, cards } = await setup([reply(RIGHT)], { commands: true });
      expect(cards).toEqual([]);
      expect(note).toMatch(/the failing command no longer fails\. Use exactly this line/);
    });

    it("tries nothing, and asks nothing, in a file the user said not to change", async () => {
      const { note, cards, appended } = await setup([reply(RIGHT)], { userWords: "Make targetTemp throw an Error for other modes. Do not change src/thermostat.js." });
      expect(cards).toEqual([]);
      expect(appended.filter((e) => e.tag === "fix trial")).toEqual([]);
      expect(note).not.toMatch(/Tried by code/);
    });
  });

  it("says by rule that a fix does not work when the second diagnosis has nothing better", async () => {
    const { note, seen } = await setup([reply(WRONG), { causes: [] }]);
    expect(seen).toHaveLength(2);
    expect(note).toMatch(/does NOT fix it, the command still fails: `node test\.js`: FAIL default target is 21: Invalid mode/);
  });
});
