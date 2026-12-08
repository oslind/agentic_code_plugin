/**
 * Comparison on tomlkit, attempt 5 (2026-12-08, qwen3-8b at 8k): the user's message said what each of the report's
 * four sections holds, and for each opportunity where it is, the problem, the proposed change, the expected benefit
 * and the risk. The sub-agent that wrote the report saw the planner's one-sentence task and nothing of the message.
 * It had the survey and 3,600 tokens of room for its reply, and wrote 235 words: three one-line opportunities, no
 * risk, no public API. A sub-agent whose task writes documents only is given the user's own message, word for word.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { surveyRecord } from "../src/chat/survey";
import { DOCUMENT_HEAD_SHARE, estimateTokens, HEAD_SHARE, resetTokenCounts } from "../src/context/budget";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { documentPurpose, MESSAGE_CUT } from "../src/coordinator/runFacts";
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
    expect(purpose).toContain("Everything else in the message is other sub-agents' work: do not do it, and never write of it as done.");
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
    expect(first.startsWith(`Task: Write ANALYSIS.md report\n\n${report.instructions}\n\nWhat your document is for. The user's own message, word for word:\n${ASKED}\n\nYour task above says which part of this message is yours`)).toBe(true);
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
  });

  it("is given to the writer of a document about work that was done, within the usual share", async () => {
    const { seen } = await firstMessages([code, changes], 8192, ASKED);
    const { system, first } = seen.get("Document implementation")!;
    expect(first.startsWith(`Task: Document implementation\n\n${changes.instructions}\n\nWhat your document is for. The user's own message, word for word:\n${ASKED}\n\n`)).toBe(true);
    expect(first).toContain("End with the summary line of your last test run, exactly as pytest printed it.");
    expect(estimateTokens(system) + estimateTokens(first)).toBeLessThanOrEqual(Math.floor(8192 * HEAD_SHARE));
    // It waits for other work, so it is not written from the survey.
    expect(first).not.toContain("this is what you write it from");
  });

  it("says nothing when the run has no words of the user's, or when the task holds them already", async () => {
    const none = await firstMessages([report], 8192, undefined, false);
    expect(none.seen.get("Write ANALYSIS.md report")!.first).toBe(`Task: Write ANALYSIS.md report\n\n${report.instructions}`);
    await fs.rm(path.join(base, "state"), { recursive: true, force: true });
    const own: NewTask = { id: "notes", title: "Write NOTES.md", instructions: "Write NOTES.md with one line per module.", fileScope: ["NOTES.md"], dependsOn: [] };
    const same = await firstMessages([own], 8192, "Write NOTES.md with one line per module.", false);
    expect(same.seen.get("Write NOTES.md")!.first).toBe("Task: Write NOTES.md\n\nWrite NOTES.md with one line per module.");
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
});
