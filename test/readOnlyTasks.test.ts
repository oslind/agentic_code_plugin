import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { templateOf } from "../src/coordinator/brief";
import { readOnlyAsPlanned } from "../src/coordinator/runFacts";
import { TaskStore } from "../src/state/taskStore";
import { readsOnly } from "../src/state/types";

// Comparison attempt 13: three tasks of the report were planned with "changes": false and globs of code files. A task
// ran read-only only when it had no file at all, so they ran as change tasks limited to code and wrote nothing.
describe("tasks planned as read-only", () => {
  let base: string;
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "readonly-"));
  });
  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it("are read-only when the planner said so and their files are code, not when they are documents", () => {
    expect(readOnlyAsPlanned({ fileScope: ["pkg/**/*.py"], changes: false })).toBe(true);
    expect(readOnlyAsPlanned({ fileScope: ["pkg/**/*.py"] })).toBe(false);
    expect(readOnlyAsPlanned({ fileScope: ["pkg/**/*.py"], changes: true })).toBe(false);
    // Run 4: "Write docs/usage.md" planned as read-only; the document is its writer's to write.
    expect(readOnlyAsPlanned({ fileScope: ["docs/usage.md"], changes: false })).toBe(false);
    expect(readOnlyAsPlanned({ fileScope: [], changes: false })).toBe(false);
    expect(readsOnly({ fileScope: [] })).toBe(true);
    expect(readsOnly({ fileScope: ["pkg/a.py"], readOnly: true })).toBe(true);
    expect(readsOnly({ fileScope: ["pkg/a.py"] })).toBe(false);
  });

  it("keep the planner's word when they are stored, and keep it after a reload", async () => {
    const store = new TaskStore(base);
    const run = await store.createRun("Analyse the project", base);
    await store.addTasks(run.id, [
      { id: "look", title: "Find long functions", instructions: "Find the longest functions.", fileScope: ["pkg/**/*.py"], changes: false },
      { id: "doc", title: "Write the report", instructions: "Write ANALYSIS.md.", fileScope: ["ANALYSIS.md"], changes: false, dependsOn: ["look"] },
      { id: "code", title: "Shorten parse", instructions: "Shorten parse in pkg/parser.py.", fileScope: ["pkg/parser.py"], dependsOn: ["doc"] },
    ]);
    const tasks = (await new TaskStore(base).load(run.id)).tasks;
    expect(tasks.map((t) => [t.id, t.readOnly === true, readsOnly(t)])).toEqual([
      ["look", true, true],
      ["doc", false, false],
      ["code", false, false],
    ]);
    expect(tasks[0]).not.toHaveProperty("changes");
  });

  it("are told their files are where to start reading", () => {
    const text = templateOf("research", { title: "Find long functions", instructions: "Find the longest functions.", fileScope: ["pkg/**/*.py"] });
    expect(text).toContain("## Your task\nFind the longest functions.\n\nWhere to start reading: pkg/**/*.py\n");
    expect(text).not.toContain("Files you may change");
    expect(templateOf("research", { title: "Q", instructions: "What does pkg do?", fileScope: [] })).not.toContain("Where to start reading");
    expect(templateOf("change", { title: "Fix", instructions: "Fix parse.", fileScope: ["pkg/parser.py"] })).not.toContain("Where to start reading");
  });
});
