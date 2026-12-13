/**
 * Comparison on tomlkit, attempt 5 (2026-12-08, qwen3-8b at 8k): the user's message said what each of the report's
 * four sections holds, and for each opportunity where it is, the problem, the proposed change, the expected benefit
 * and the risk. The sub-agent that wrote the report saw the planner's one-sentence task and nothing of the message.
 * It had the survey and 3,600 tokens of room for its reply, and wrote 235 words: three one-line opportunities, no
 * risk, no public API. A sub-agent whose task writes documents only is given the user's own message, word for word.
 */
import { templateOf } from "../src/coordinator/brief";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digest, EVERY_FILE, Point, surveyRecord } from "../src/chat/survey";
import { DOCUMENT_HEAD_SHARE, estimateTokens, HEAD_SHARE, resetTokenCounts } from "../src/context/budget";
import { Orchestrator, writtenByOthers } from "../src/coordinator/orchestrator";
import { documentPurpose, MESSAGE_CUT, onlyDocumentsSoFar, RunFacts } from "../src/coordinator/runFacts";
import { PendingChange } from "../src/state/types";
import { ModelProvider } from "../src/providers/types";
import { NewTask, TaskStore } from "../src/state/taskStore";

/** The comparison's request, as the user typed it. */
const ASKED = `This folder is a Python library. Do the two parts below, in order.

Part 1, analysis. Study the project and write a report to ANALYSIS.md in the project root, with these four sections:
1. What the project does: its purpose, its main features, and its public API in brief.
2. Architecture: the main modules, what each is responsible for, and how they depend on each other.
3. Refactoring and improvement opportunities: a numbered list. For each item give where it is (file, and class or function), what the problem is, the change you propose, the expected benefit, and the risk (low, medium or high).
4. Plan: which 3 to 5 items from section 3 you will carry out in part 2, and why those.

Part 2, changes. Carry out the items you chose in section 4 of ANALYSIS.md.

Rules for part 2:
- Keep the library's behaviour the same. Do not remove or rename anything in the public API.
- Do not edit or delete existing tests. You may add new test files.
- Run the tests with: python3 -m pytest -q -p no:cacheprovider

When you are done, write CHANGES.md in the project root. For each change, give the ANALYSIS.md item it carries out, the files you changed, and how you checked it. End with the summary line of your last test run, exactly as pytest printed it. If something from your plan was not done, or a test fails, say so in CHANGES.md.`;

describe("documentPurpose", () => {
  it("gives the user's own message, word for word, and says which part of it is the sub-agent's", () => {
    const purpose = documentPurpose("Write ANALYSIS.md report\nCreate ANALYSIS.md with four sections.", `  ${ASKED}\n`);
    expect(purpose.startsWith(`What your document is for. The user's own message, word for word:\n${ASKED}\n\nYour task above says which part of this message is yours: the files of your task, and nothing else.`)).toBe(true);
    expect(purpose).toContain("where the two differ on what the file holds, the user's message is right");
    // A document about the work says what was done, from the measured facts: the note does not forbid that.
    expect(purpose.endsWith("Everything else in the message is other sub-agents' work, not yours to do: you write the document.")).toBe(true);
    expect(purpose).not.toMatch(/as done/);
  });

  it("is empty when there are no words of the user's, or when the task already holds them", () => {
    expect(documentPurpose("Write NOTES.md", undefined)).toBe("");
    expect(documentPurpose("Write NOTES.md", "  \n ")).toBe("");
    expect(documentPurpose("Write NOTES.md\nWrite NOTES.md   with one line\nper module.", "Write NOTES.md with one line per module.")).toBe("");
    expect(documentPurpose("Write NOTES.md", "Write NOTES.md with one line per module.")).not.toBe("");
  });

  it("gives the start of a message that is longer than its room, and says the rest is not shown", () => {
    const long = Array.from({ length: 200 }, (_, i) => `Line ${i} of what the document must hold.`).join("\n");
    const purpose = documentPurpose("Write SPEC.md", long, 1000);
    const given = purpose.slice(purpose.indexOf("\n") + 1, purpose.indexOf("\n\nYour task above"));
    expect(given.length).toBeLessThanOrEqual(1000);
    expect(given.endsWith(MESSAGE_CUT)).toBe(true);
    expect(long.startsWith(given.slice(0, -MESSAGE_CUT.length))).toBe(true);
    // A message that fits is never marked.
    expect(documentPurpose("Write SPEC.md", "Short.", 1000)).not.toContain(MESSAGE_CUT.trim());
  });
});

/**
 * The same attempt: the report's writer was shown what 7 of the package's 13 files do, the first 7 of the alphabet,
 * so nothing on items.py (2,664 lines), parser.py or source.py, and the user had asked for "the main modules, what
 * each is responsible for, and how they depend on each other".
 */
describe("the survey for a document about the whole project", () => {
  const T = "tomlkit/";
  const spec: [string, number, string[]][] = [
    ["__init__.py", 60, ["api.py"]],
    ["_compat.py", 30, []],
    ["_utils.py", 160, ["_compat.py"]],
    ["api.py", 385, ["container.py", "exceptions.py", "items.py", "parser.py", "toml_document.py", "toml_file.py", "_utils.py"]],
    ["container.py", 1320, ["_compat.py", "_utils.py", "exceptions.py", "items.py"]],
    ["exceptions.py", 250, []],
    ["items.py", 2664, ["_compat.py", "_utils.py", "exceptions.py", "toml_char.py", "container.py"]],
    ["parser.py", 1313, ["_compat.py", "_utils.py", "container.py", "exceptions.py", "items.py", "source.py", "toml_char.py", "toml_document.py"]],
    ["source.py", 200, ["_compat.py", "exceptions.py", "toml_char.py"]],
    ["toml_char.py", 52, []],
    ["toml_document.py", 8, ["container.py"]],
    ["toml_file.py", 60, ["api.py", "toml_document.py"]],
  ];
  const files = [
    ...spec.map(([name, lines, uses]) => ({ path: T + name, lines, chars: lines * 34, uses: uses.map((u) => T + u), declarations: [] })),
    { path: "tests/test_api.py", lines: 430, chars: 14000, uses: [], declarations: [] },
  ];
  const does = (name: string) => `What ${name} is for, in a reader's words: the classes it defines, the functions the rest of the package calls, and the part of a TOML document each of them reads, keeps or writes back out as text.`;
  const reads = spec.map(([name, lines]) => ({
    share: { parts: [{ path: T + name, from: 1, to: lines, total: lines }], chars: 0 },
    notes: {
      files: [{ path: T + name, from: 1, to: lines, does: does(name) }],
      points: Array.from({ length: 4 }, (_, k) => ({ path: T + name, line: 10 + k, name: `thing_${k}`, note: "Repeats the same five lines for each operator; one helper would remove about thirty copies of them." })),
      dropped: 0,
    },
  }));
  const record = surveyRecord(8192, files, undefined, reads, []);
  const named = (text: string) => [...text.matchAll(/^- (tomlkit\/\S+) \(/gm)].map((m) => m[1]!.slice(T.length));
  const bySize = [...spec].sort((a, b) => b[1] - a[1]).map(([name]) => name);

  it("names every code file with its lines and what it uses, the largest first, and gives the readers' notes where there is room", () => {
    const text = digest(record, 4400, { pointsFirst: true, everyFile: true });
    expect(text.length).toBeLessThanOrEqual(4400);
    expect(named(text)).toEqual(bySize);
    expect(text).toContain(`${EVERY_FILE}\n- tomlkit/items.py (2,664 lines; uses tomlkit/_compat.py, tomlkit/_utils.py, tomlkit/exceptions.py, tomlkit/toml_char.py, tomlkit/container.py): ${does("items.py")}\n`);
    // What a file uses is counted, and is there for every file, with or without a reader's note.
    expect(text).toMatch(/^- tomlkit\/toml_file\.py \(60 lines; uses tomlkit\/api\.py, tomlkit\/toml_document\.py\)$/m);
    expect(text).toMatch(/^- tomlkit\/source\.py \(200 lines; uses tomlkit\/_compat\.py, tomlkit\/exceptions\.py, tomlkit\/toml_char\.py\)/m);
    expect(text).toMatch(/^- Tests: 1 file\(s\), 430 lines \(tests\/test_api\.py\)\.$/m);
    const withNote = (text.match(/^- tomlkit\/\S+ \([^)]*\): What /gm) ?? []).length;
    expect(withNote).toBeGreaterThanOrEqual(2);
    expect(withNote).toBeLessThan(12);
    expect(text).toContain(`(Readers' notes on ${12 - withNote} of these file(s) not shown: no room in the context window.)`);
    // The points keep the other half of the room, and stand before the files.
    expect((text.match(/^- tomlkit\/\S+:\d+ thing_\d: /gm) ?? []).length).toBeGreaterThan(5);
    expect(text.indexOf("Readers' points, each with the line where what it names begins:")).toBeLessThan(text.indexOf(EVERY_FILE));
    expect(text).not.toContain("What each file does (readers' notes):");
  });

  it("gives the points of the largest files first, one of each file before any file's second (comparison attempt 8)", () => {
    const shown = (text: string) => [...text.matchAll(/^- tomlkit\/(\S+):\d+ (thing_\d): /gm)].map((m) => `${m[1]} ${m[2]}`);
    // Every file's first point, the largest file first; then every file's second, and so on.
    const rounds = [0, 1, 2, 3].flatMap((k) => bySize.map((name) => `${name} thing_${k}`));
    // Little room, as the writer of attempt 8 had (six points, all from the first three files of the alphabet).
    const few = shown(digest(record, 2600, { pointsFirst: true, everyFile: true }));
    expect(few.length).toBeGreaterThan(3);
    expect(few.length).toBeLessThan(12);
    expect(few).toEqual(rounds.slice(0, few.length));
    expect(few.slice(0, 3)).toEqual(["items.py thing_0", "container.py thing_0", "parser.py thing_0"]);
    // With room for more than one round, the second round starts again at the largest file.
    const more = shown(digest(record, 9000, { pointsFirst: true, everyFile: true }));
    expect(more.length).toBeGreaterThan(12);
    expect(more).toEqual(rounds.slice(0, more.length));
    // A task on code keeps the readers' order: its own files first.
    expect(shown(digest(record, 9000, { files: [T + "parser.py"] })).slice(0, 4)).toEqual([0, 1, 2, 3].map((k) => `parser.py thing_${k}`));
  });

  it("gives a file's point on its largest function first, by the counted size (comparison attempt 10)", () => {
    const at = (path: string, line: number, name: string, end?: number): Point => ({ path: T + path, line, name, note: `About ${name}.`, ...(end !== undefined ? { end } : {}) });
    // In the readers' order, as attempt 10 had them: the first point of each file was the smallest place in it.
    const points = [
      at("container.py", 35, "_is_empty_aot", 37),
      at("container.py", 299, "Container.append", 492),
      at("container.py", 105, "Container"),
      at("items.py", 57, "item"),
      at("items.py", 2495, "String.from_raw", 2519),
      at("items.py", 202, "item", 364),
    ];
    const sized = surveyRecord(8192, files, undefined, [{ share: reads[0]!.share, notes: { files: [], points, dropped: 0 } }], []);
    const shown = (text: string) => [...text.matchAll(/^- tomlkit\/(\S+):(\d+) /gm)].map((m) => `${m[1]}:${m[2]}`);
    const order = shown(digest(sized, 20000, { pointsFirst: true, everyFile: true }));
    // The largest file first, each file's largest counted place first, a point with no counted size after those.
    expect(order).toEqual(["items.py:202", "container.py:299", "items.py:2495", "container.py:35", "items.py:57", "container.py:105"]);
    // Room for one point of each file: the two largest places.
    expect(shown(digest(sized, 1900, { pointsFirst: true, everyFile: true })).slice(0, 2)).toEqual(["items.py:202", "container.py:299"]);
    // A task on code keeps the readers' order.
    expect(shown(digest(sized, 20000, { files: [T + "container.py"] })).slice(0, 3)).toEqual(["container.py:35", "container.py:299", "container.py:105"]);
  });

  it("gives a point on each of the longest counted functions first, the longest first (comparison attempt 14)", () => {
    const fn = (name: string, line: number, end: number) => ({ name, kind: "function" as const, line, end, indent: 4 });
    const cls = (name: string, line: number, end: number) => ({ name, kind: "class" as const, line, end, indent: 0 });
    const declared: Record<string, ReturnType<typeof fn>[]> = {
      "container.py": [cls("Container", 105, 1121), fn("Container.append", 299, 492), fn("Container._render_table", 703, 774)],
      "items.py": [fn("item", 202, 364), fn("Array.insert", 1809, 1874)],
      "parser.py": [cls("Parser", 93, 1313), fn("Parser._parse_table", 1010, 1179)],
      "toml_file.py": [cls("TOMLFile", 18, 59)],
    };
    const measuredFiles = files.map((f) => ({ ...f, declarations: declared[f.path.slice(T.length)] ?? [] }));
    const at = (path: string, line: number, name: string, end?: number): Point => ({ path: T + path, line, name, note: `About ${name}.`, ...(end !== undefined ? { end } : {}) });
    // In the readers' order: the whole classes, a small file's point, then the long functions, one of them twice.
    const points = [
      at("parser.py", 93, "Parser", 1313),
      at("container.py", 105, "Container", 1121),
      at("toml_file.py", 18, "TOMLFile", 59),
      at("items.py", 1809, "Array.insert", 1874),
      at("container.py", 703, "Container._render_table", 774),
      at("parser.py", 1010, "Parser._parse_table", 1179),
      at("container.py", 299, "Container.append", 492),
      at("container.py", 299, "Container.append", 492),
      at("items.py", 202, "item", 364),
    ];
    points[7] = { ...points[7]!, note: "A second reader on Container.append." };
    const sized = surveyRecord(8192, measuredFiles, undefined, [{ share: reads[0]!.share, notes: { files: [], points, dropped: 0 } }], []);
    expect(sized.long).toEqual([
      { path: T + "container.py", line: 299, lines: 194 },
      { path: T + "parser.py", line: 1010, lines: 170 },
      { path: T + "items.py", line: 202, lines: 163 },
      { path: T + "container.py", line: 703, lines: 72 },
      { path: T + "items.py", line: 1809, lines: 66 },
    ]);
    const shown = (text: string) => [...text.matchAll(/^- tomlkit\/(\S+):(\d+) [^:]*: (.*)$/gm)].map((m) => `${m[1]}:${m[2]}${m[3]!.startsWith("A second") ? " (second)" : ""}`);
    const order = shown(digest(sized, 20000, { pointsFirst: true, everyFile: true }));
    // The long functions by their counted size, one point each; then the rest across the files, the largest file first.
    expect(order.slice(0, 5)).toEqual(["container.py:299", "parser.py:1010", "items.py:202", "container.py:703", "items.py:1809"]);
    expect(order.slice(5)).toEqual(["container.py:105", "parser.py:93", "toml_file.py:18", "container.py:299 (second)"]);
    // With room for a few points, all of them are on long functions: none is a whole class or a small file's point.
    const few = shown(digest(sized, 1400, { pointsFirst: true, everyFile: true }));
    expect(few.length).toBeGreaterThan(1);
    expect(few.length).toBeLessThanOrEqual(5);
    expect(few).toEqual(order.slice(0, few.length));
    // A task on code keeps the readers' order, and a record saved before the list keeps the order across files.
    expect(shown(digest(sized, 20000, { files: [T + "parser.py"] })).slice(0, 2)).toEqual(["parser.py:93", "parser.py:1010"]);
    const older = { ...sized, long: undefined };
    expect(shown(digest(older, 20000, { pointsFirst: true, everyFile: true })).slice(0, 3)).toEqual(["items.py:202", "container.py:105", "parser.py:93"]);
  });

  it("gives every note when all of them fit, and says nothing is left out", () => {
    const text = digest(record, 20000, { pointsFirst: true, everyFile: true });
    expect(named(text)).toEqual(bySize);
    expect((text.match(/^- tomlkit\/\S+ \([^)]*\): What /gm) ?? []).length).toBe(12);
    expect(text).not.toContain("not shown");
  });

  it("names as many files as fit, the largest first, when not even their counted lines all fit", () => {
    const text = digest(record, 1300, { pointsFirst: true, everyFile: true });
    const shown = named(text);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(12);
    expect(shown).toEqual(bySize.slice(0, shown.length));
    expect(text).toMatch(/\(\d+ more file\(s\) not shown: no room in the context window\.\)$/);
    expect(text).toMatch(/\(\d+ more point\(s\) not shown: no room in the context window\.\)\n/);
    expect(text.length).toBeLessThanOrEqual(1300);
    expect(text).not.toContain(": What ");
  });

  it("leaves every other reader of the survey as it was: the files in the order of their paths, whole or not at all", () => {
    for (const focus of [{ pointsFirst: true }, { pointsFirst: true, everyFile: false }, {}, { everyFile: true }]) {
      const text = digest(record, 3600, focus);
      expect(text).toContain("What each file does (readers' notes):");
      expect(text).not.toContain(EVERY_FILE);
      const shown = named(text);
      expect(shown).toEqual(spec.map(([name]) => name).slice(0, shown.length));
      for (const line of text.split("\n").filter((l) => l.startsWith("- tomlkit/") && !/:\d+ thing_/.test(l))) expect(line).toContain("): What ");
    }
  });
});

describe("a sub-agent that writes a document", () => {
  let base: string;
  beforeEach(async () => {
    resetTokenCounts();
    base = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-document-purpose-"));
    await fs.mkdir(path.join(base, "project", "pkg"), { recursive: true });
    await fs.writeFile(path.join(base, "project", "pkg", "parser.py"), "def parse(text):\n    return text\n");
  });
  afterEach(() => fs.rm(base, { recursive: true, force: true }));

  /** A survey like the comparison's: 27 files, and five points on each of 40 parts, about 110 characters a point. */
  async function bigSurvey(store: TaskStore, runId: string, window: number): Promise<void> {
    const files = Array.from({ length: 27 }, (_, i) => ({
      path: `pkg/mod_${String(i).padStart(2, "0")}.py`,
      lines: 400,
      chars: 14000,
      uses: [],
      declarations: [{ name: `Thing${i}.method_0`, kind: "function" as const, line: 10, end: 203, indent: 4 }],
    }));
    const reads = Array.from({ length: 40 }, (_, r) => {
      const file = files[r % files.length]!.path;
      return {
        share: { parts: [{ path: file, from: 1, to: 400, total: 400 }], chars: 0 },
        notes: {
          files: [{ path: file, from: 1, to: 400, does: `Holds the ${r}th part of the parser and the helpers that part needs for tables and keys.` }],
          points: Array.from({ length: 5 }, (_, k) => ({ path: file, line: 10 + k * 40, name: `Thing${r}.method_${k}`, note: "Repeats the same four checks that three other methods make; one helper would do." })),
          dropped: 0,
        },
      };
    });
    await store.setSurvey(runId, surveyRecord(window, files, undefined, reads, []));
  }

  async function firstMessages(tasks: NewTask[], window: number, userRequest: string | undefined, survey = true) {
    const store = new TaskStore(path.join(base, "state"));
    const repo = path.join(base, "project");
    const run = await store.createRun("Analyse the project, write the report, refactor, write the results", repo, undefined, undefined, userRequest);
    await store.addTasks(run.id, tasks);
    if (survey) await bigSurvey(store, run.id, window);
    const seen = new Map<string, { system: string; first: string }>();
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: window,
      async chat(req) {
        const title = /^Task: (.*)$/m.exec(req.messages[1]!.content)?.[1] ?? "";
        if (!seen.has(title)) seen.set(title, { system: req.messages[0]!.content, first: req.messages[1]!.content });
        return { content: JSON.stringify({ thought: "done", call: { tool: "finish", summary: "Nothing to do." } }) };
      },
    };
    await new Orchestrator({ store, runId: run.id, provider, workspaceRoot: repo, checks: [], retryDelayMs: 1, maxParallel: 1, approveTool: async () => false, askUser: async () => "go on" }).run();
    return { seen, store, runId: run.id };
  }

  const report: NewTask = { id: "report", title: "Write ANALYSIS.md report", instructions: "Create ANALYSIS.md with four sections: project purpose, architecture, refactoring opportunities, and a plan.", fileScope: ["ANALYSIS.md"], dependsOn: [] };
  const code: NewTask = { id: "code", title: "Shorten the parser", instructions: "Shorten `parse` in pkg/parser.py.", fileScope: ["pkg/parser.py"], dependsOn: [] };
  const changes: NewTask = { id: "changes", title: "Document implementation", instructions: "Create CHANGES.md with what was changed.", fileScope: ["CHANGES.md"], dependsOn: ["code"] };

  it("is given the user's own message right after its task, whole, with the survey in the room that is left (8k)", async () => {
    const { seen, store, runId } = await firstMessages([report, code], 8192, ASKED);
    const { system, first } = seen.get("Write ANALYSIS.md report")!;
    // The task, then what the user asked for in their own words, then everything else.
    expect(first.startsWith(`${templateOf("change", report as { title: string; instructions: string; fileScope: string[] })}\n\nWhat your document is for. The user's own message, word for word:\n${ASKED}\n\nYour task above says which part of this message is yours`)).toBe(true);
    expect(first).toContain("For each item give where it is (file, and class or function), what the problem is, the change you propose, the expected benefit, and the risk (low, medium or high).");
    // The user's words are theirs: they are not inside a fence for untrusted data.
    expect(first.indexOf("What your document is for.")).toBeLessThan(first.indexOf("<untrusted_data"));
    // Still within the share a document written from the survey gets, and the survey is what gave way.
    const head = estimateTokens(system) + estimateTokens(first);
    expect(head).toBeLessThanOrEqual(Math.floor(8192 * DOCUMENT_HEAD_SHARE));
    expect(head).toBeGreaterThan(Math.floor(8192 * HEAD_SHARE));
    const fitted = (await store.readLog(runId)).find((e) => e.type === "context_fitted" && e.taskId === "report")!;
    expect(fitted.data).toMatchObject({ shortened: ["the survey of the project's code"] });
    expect((fitted.data as { leftOut: string[] }).leftOut).not.toContain("the user's own message");
    expect((first.match(/^- pkg\/mod_\d\d\.py:\d+ Thing\d+\.method_\d: /gm) ?? []).length).toBeGreaterThan(20);
    // Every file of the project is named, whatever else gave way.
    expect((first.match(/^- pkg\/mod_\d\d\.py \(400 lines\)/gm) ?? []).length).toBe(27);
    expect(first).toContain(EVERY_FILE);
    expect(first).toContain("Counted by the extension, not by a model:");
    expect(first).toContain("The other tasks this request was planned into");
    // It is told that the document is written from the survey, and what of it can be stated.
    expect(first).toContain("Your document is about the project as it is, and this is what you write it from. What the extension counted is measured: state it as it is.");
    expect(first).toContain("What is not here you have not seen: read the file before you state it, or leave it out:");
    expect(first).not.toContain("Use it to find your way");
  });

  it("is not given to a sub-agent whose task is on code, which is still told to read the lines first", async () => {
    const { seen } = await firstMessages([report, code], 8192, ASKED);
    const { first } = seen.get("Shorten the parser")!;
    expect(first).not.toContain("The user's own message, word for word");
    expect(first).not.toContain("Part 2, changes.");
    expect(first).toContain("Use it to find your way; read the lines themselves before you change them or state something about them:");
    expect(first).not.toContain("this is what you write it from");
    expect(first).not.toContain(EVERY_FILE);
  });

  it("is given to the writer of a document about work that was done, within the usual share", async () => {
    const { seen } = await firstMessages([code, changes], 8192, ASKED);
    const { system, first } = seen.get("Document implementation")!;
    expect(first.startsWith(`${templateOf("change", changes as { title: string; instructions: string; fileScope: string[] })}\n\nWhat your document is for. The user's own message, word for word:\n${ASKED}\n\n`)).toBe(true);
    expect(first).toContain("End with the summary line of your last test run, exactly as pytest printed it.");
    expect(estimateTokens(system) + estimateTokens(first)).toBeLessThanOrEqual(Math.floor(8192 * HEAD_SHARE));
    // It waits for other work, so it is not written from the survey.
    expect(first).not.toContain("this is what you write it from");
    expect(first).not.toContain(EVERY_FILE);
  });

  it("says nothing when the run has no words of the user's, or when the task holds them already", async () => {
    const none = await firstMessages([report], 8192, undefined, false);
    // The task as the change skill gives it (the extension's fixed text around it), and nothing of a user's message.
    expect(none.seen.get("Write ANALYSIS.md report")!.first).toBe(templateOf("change", report as { title: string; instructions: string; fileScope: string[] }));
    await fs.rm(path.join(base, "state"), { recursive: true, force: true });
    const own: NewTask = { id: "notes", title: "Write NOTES.md", instructions: "Write NOTES.md with one line per module.", fileScope: ["NOTES.md"], dependsOn: [] };
    const same = await firstMessages([own], 8192, "Write NOTES.md with one line per module.", false);
    expect(same.seen.get("Write NOTES.md")!.first).toBe(templateOf("change", own as { title: string; instructions: string; fileScope: string[] }));
  });

  it("gives a long message its start only, a quarter of the first message's usual share at most", async () => {
    const long = `${ASKED}\n\n${Array.from({ length: 300 }, (_, i) => `Appendix line ${i}: more on what the report could also say.`).join("\n")}`;
    const { seen } = await firstMessages([report], 8192, long);
    const { system, first } = seen.get("Write ANALYSIS.md report")!;
    const given = first.slice(first.indexOf("word for word:\n") + "word for word:\n".length, first.indexOf("\n\nYour task above says"));
    expect(given.endsWith(MESSAGE_CUT)).toBe(true);
    expect(estimateTokens(given)).toBeLessThanOrEqual(Math.ceil(8192 * HEAD_SHARE * 0.25) + 8);
    expect(given).toContain("4. Plan: which 3 to 5 items from section 3 you will carry out in part 2, and why those.");
    expect(estimateTokens(system) + estimateTokens(first)).toBeLessThanOrEqual(Math.floor(8192 * DOCUMENT_HEAD_SHARE));
    expect((first.match(/^- pkg\/mod_\d\d\.py:\d+ Thing\d+\.method_\d: /gm) ?? []).length).toBeGreaterThan(10);
  });

  /**
   * Attempt 6: the planner made the report four tasks on ANALYSIS.md, one per section. Only the first counted as
   * written from the survey. The others got the usual share, a block of measured facts about ANALYSIS.md itself
   * and, after the user's message, almost nothing of the survey (section 2: no function, one point, no file).
   * Each sent the whole file again, and the second lost the first one's public API.
   */
  describe("when the report is planned as one task per section", () => {
    const first = "# Project Analysis\n\n## 1. What the project does\nIt parses TOML and keeps the formatting.\n";
    const s1: NewTask = { id: "s1", title: "Project Purpose Analysis", instructions: "Write section 1 of ANALYSIS.md: purpose, features and public API.", fileScope: ["ANALYSIS.md"], dependsOn: [] };
    const s2: NewTask = { id: "s2", title: "Architecture Analysis", instructions: "Write section 2 of ANALYSIS.md: modules like api.py, parser.py and _utils.py, and what `Thing3.method_0` does. Show dependencies between modules.", fileScope: ["ANALYSIS.md"], dependsOn: ["s1"] };
    const work: NewTask = { id: "work", title: "Shorten the parser", instructions: "Shorten `parse` in pkg/parser.py.", fileScope: ["pkg/parser.py"], dependsOn: ["s2"] };
    const results: NewTask = { id: "results", title: "Write CHANGES.md", instructions: "Create CHANGES.md with what was changed.", fileScope: ["CHANGES.md"], dependsOn: ["work"] };

    async function run() {
      const store = new TaskStore(path.join(base, "state"));
      const repo = path.join(base, "project");
      const created = await store.createRun("Analyse the project, write the report, refactor, write the results", repo, undefined, undefined, ASKED);
      await store.addTasks(created.id, [s1, s2, work, results]);
      await bigSurvey(store, created.id, 8192);
      const seen = new Map<string, { system: string; first: string }>();
      let wrote = false;
      const provider: ModelProvider = {
        model: "fake",
        contextWindow: 8192,
        async chat(req) {
          const title = /^Task: (.*)$/m.exec(req.messages[1]!.content)?.[1] ?? "";
          if (!seen.has(title)) seen.set(title, { system: req.messages[0]!.content, first: req.messages[1]!.content });
          if (title === s1.title && !wrote) {
            wrote = true;
            return { content: JSON.stringify({ thought: "write it", call: { tool: "write_file", path: "ANALYSIS.md", content: first } }) };
          }
          return { content: JSON.stringify({ thought: "done", call: { tool: "finish", summary: "Ready for review." } }) };
        },
      };
      await new Orchestrator({ store, runId: created.id, provider, workspaceRoot: repo, checks: [], retryDelayMs: 1, maxParallel: 1, approveTool: async () => false, askUser: async () => "go on" }).run();
      return { seen, store, runId: created.id };
    }

    it("writes every section from the survey, in the room the document's own text leaves", async () => {
      const { seen, store, runId } = await run();
      expect((await store.load(runId)).changes?.map((c) => [c.path, c.taskId, c.status])).toEqual([["ANALYSIS.md", "s1", "pending"]]);
      const { system, first: message } = seen.get(s2.title)!;
      // As the first section's writer: the user's words, then the survey for a document about the whole project.
      expect(message.startsWith(`${templateOf("change", s2 as { title: string; instructions: string; fileScope: string[] })}\n\nWhat your document is for. The user's own message, word for word:\n${ASKED}\n\n`)).toBe(true);
      expect(message).toContain("Your document is about the project as it is, and this is what you write it from.");
      expect(message).toContain(EVERY_FILE);
      expect((message.match(/^- pkg\/mod_\d\d\.py \(400 lines\)/gm) ?? []).length).toBe(27);
      expect((message.match(/^- pkg\/mod_\d\d\.py:\d+ Thing\d+\.method_\d: /gm) ?? []).length).toBeGreaterThan(15);
      expect((message.match(/^- pkg\/mod_\d\d\.py Thing\d+\.method_0, lines 10-203 \(194 lines\)$/gm) ?? []).length).toBe(12);
      expect(message).toContain("The other tasks this request was planned into");
      // Nothing measured about the document itself, and no search for code names in a document.
      expect(message).not.toContain("What this request has changed so far, measured");
      expect(message).not.toContain("Checked by rule: your task names");
      expect((await store.readLog(runId)).some((e) => e.type === "names_not_found")).toBe(false);
      // What the first section's writer wrote is there to stay.
      const lines = first.split("\n").length;
      expect(message).toContain(`ANALYSIS.md already has ${lines} lines that other tasks of this request wrote (insert_lines with "line": ${lines + 1} puts new lines after the last one). Your task adds its own part: it does not write those lines again.`);
      expect(message).toContain("Do not send the whole file again with write_file");
      // More than the usual share, and less than a first section's by what the document's text takes.
      const head = estimateTokens(system) + estimateTokens(message);
      expect(head).toBeGreaterThan(Math.floor(8192 * HEAD_SHARE));
      expect(head).toBeLessThanOrEqual(Math.floor(8192 * DOCUMENT_HEAD_SHARE) - estimateTokens(first) + 1);
      // The first section's writer has no such note: the file was not there yet.
      const one = seen.get(s1.title)!.first;
      expect(one).not.toContain("already has");
      expect(one).toContain(EVERY_FILE);
    });

    it("keeps a document about the work as it was: the measured facts, the usual share, the usual heading", async () => {
      const { seen } = await run();
      const { system, first: message } = seen.get(results.title)!;
      expect(message).toContain("What this request has changed so far, measured");
      expect(message).toContain("- ANALYSIS.md (waiting for review): new file, 4 lines.");
      expect(message).not.toContain("this is what you write it from");
      expect(message).not.toContain(EVERY_FILE);
      expect(message).not.toContain("already has");
      expect(estimateTokens(system) + estimateTokens(message)).toBeLessThanOrEqual(Math.floor(8192 * HEAD_SHARE));
      // A task on code is still told when its file does not have a name its task gives.
      expect(seen.get(work.title)!.first).not.toContain("already has");
    });
  });
});

describe("onlyDocumentsSoFar", () => {
  const facts = (over: Partial<RunFacts> = {}): RunFacts => ({ files: [], setAside: [], commands: [], tasks: [], ...over });
  const file = (p: string) => ({ path: p, state: "waiting for review", text: "new file, 3 lines.", detail: "" }) as RunFacts["files"][number];

  it("is true while nothing or only documents were written and nothing failed", () => {
    expect(onlyDocumentsSoFar(facts())).toBe(true);
    expect(onlyDocumentsSoFar(facts({ files: [file("ANALYSIS.md"), file("docs/notes.rst")], tasks: [{ title: "Section 1", how: "done, its review accepted it" }] }))).toBe(true);
  });

  it("is false once code was drafted, a draft was set aside, or a task failed", () => {
    expect(onlyDocumentsSoFar(facts({ files: [file("ANALYSIS.md"), file("pkg/parser.py")] }))).toBe(false);
    expect(onlyDocumentsSoFar(facts({ setAside: ["pkg/parser.py"] }))).toBe(false);
    expect(onlyDocumentsSoFar(facts({ testsFailed: ["pkg/parser.py"] }))).toBe(false);
    expect(onlyDocumentsSoFar(facts({ tasks: [{ title: "Split the parser", how: "failed: did not finish within 30 turns. Its work was not done" }] }))).toBe(false);
  });
});

describe("writtenByOthers", () => {
  const draft = (over: Partial<PendingChange>): PendingChange => ({ id: "c1", path: "ANALYSIS.md", taskId: "s1", original: null, proposed: "x", status: "pending", createdAt: "", ...over }) as PendingChange;
  const texts = new Map([["ANALYSIS.md", "# Report\n\nOne.\n"]]);

  it("says how many lines other tasks wrote and where new lines go", () => {
    const note = writtenByOthers({ id: "s2" }, texts, [draft({})])!;
    expect(note.priority).toBe(92);
    expect(note.text).toBe(
      'ANALYSIS.md already has 4 lines that other tasks of this request wrote (insert_lines with "line": 5 puts new lines after the last one). Your task adds its own part: it does not write those lines again. Leave them as they are, word for word, and add your part with insert_lines. Change a line that is already there only where your task asks for that, with replace_lines. Do not send the whole file again with write_file: what you copy differently or leave out is lost from the other tasks\' work.',
    );
  });

  it("counts a draft this task wrote on top of another task's, or was combined with", () => {
    expect(writtenByOthers({ id: "s2" }, texts, [draft({ taskId: "s2", under: draft({ taskId: "s1" }) })])).toBeDefined();
    expect(writtenByOthers({ id: "s2" }, texts, [draft({ taskId: "s2", combinedWith: ["s1"] })])).toBeDefined();
    expect(writtenByOthers({ id: "s2" }, texts, [draft({ taskId: "s1", status: "accepted" })])).toBeDefined();
  });

  it("says nothing for the task's own draft, a file from before the request, an empty file or a draft that was taken back", () => {
    expect(writtenByOthers({ id: "s1" }, texts, [draft({})])).toBeUndefined();
    expect(writtenByOthers({ id: "s2" }, texts, [])).toBeUndefined();
    expect(writtenByOthers({ id: "s2" }, texts, undefined)).toBeUndefined();
    expect(writtenByOthers({ id: "s2" }, new Map([["ANALYSIS.md", "\n"]]), [draft({})])).toBeUndefined();
    expect(writtenByOthers({ id: "s2" }, texts, [draft({ status: "rejected" })])).toBeUndefined();
    expect(writtenByOthers({ id: "s2" }, texts, [draft({ path: "OTHER.md" })])).toBeUndefined();
  });
});
