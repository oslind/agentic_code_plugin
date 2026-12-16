/**
 * Comparison run of 2026-12-07 (analyse and refactor tomlkit, qwen3-8b at 8k): one task was to split a class of
 * 1,357 lines. Its sub-agent used every step it had, and 206 of the run's 454 model calls went into it. What a
 * task is to change is now measured from the files: the planner is shown the size of what it planned and plans
 * again, and the sub-agent is shown the lines of its target before its first step.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventToEntry } from "../src/chat/eventFeed";
import { estimateTokens, resetTokenCounts } from "../src/context/budget";
import { Orchestrator } from "../src/coordinator/orchestrator";
import { Plan, putBackKeptTasks } from "../src/coordinator/plan";
import { planRequest, planSizedMessage } from "../src/coordinator/planner";
import { bracesGroupIn, oversizedTasks, partNote, partsOf, roomLines, sizeFeedback, sizeNote, targetLine, targetRoom, targetsOf, tooLarge } from "../src/coordinator/targets";
import { callStructured } from "../src/llm/structured";
import { ChatRequest, ModelProvider } from "../src/providers/types";
import { TaskStore } from "../src/state/taskStore";
import { WorkspaceSandbox } from "../src/tools/sandbox";
import { prepareContext } from "../src/worker/prepare";
import { z } from "zod";

/** A Python method of `n` body lines. */
const method = (name: string, n: number, indent = "    ") => [`${indent}def ${name}(self, value):`, ...Array.from({ length: n }, (_, i) => `${indent}    step_${i} = self.check(value, ${i})`), `${indent}    return value`].join("\n");

/** A file with one class of three methods: a short one, a long one, and one with a decorator. 1-based lines in the comments. */
const CONTAINER = [
  "import os", // 1
  "", // 2
  "", // 3
  "class Container:", // 4
  '    """Holds things."""', // 5
  "", // 6
  method("add", 8), // 7-16
  "", // 17
  method("append", 300), // 18-319
  "", // 320
  "    @property", // 321
  "    def size(self):", // 322
  "        return len(self.items)", // 323
  "", // 324
  "", // 325
  "class Table:", // 326
  method("append", 4), // 327-332
  "", // 333
  "", // 334
  "def helper(x):", // 335
  "    return x", // 336
  "",
].join("\n");

const files = (entries: Record<string, string>) => new Map(Object.entries(entries));
const project = (entries: Record<string, string>) => ({
  readFile: async (p: string) => {
    if (!(p in entries)) throw new Error("ENOENT");
    return entries[p]!;
  },
});

beforeEach(() => resetTokenCounts());

describe("what one sub-agent can have in front of it", () => {
  it("follows the window: a fifth of it, and at most half of what the rules, the task and the reply leave free", () => {
    expect(targetRoom(8192)).toBe(1284);
    expect(targetRoom(16384)).toBe(2717);
    expect(targetRoom(32768)).toBe(6403);
    // A window the server did not report counts as the default one.
    expect(targetRoom(0)).toBe(targetRoom(32768));
    expect(roomLines(targetRoom(8192))).toBe(60);
    expect(roomLines(targetRoom(32768))).toBe(310);
  });
});

describe("the place a task is about, measured from its files", () => {
  const ROOM = targetRoom(32768);

  it("is the method the task names with its class, not the class around it", () => {
    const t = targetsOf("Shorten `Container.add` in pkg/container.py.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ path: "pkg/container.py", name: "Container.add", kind: "function", from: 7, to: 16, sized: true });
    expect(targetLine(t[0]!)).toBe("`Container.add` in pkg/container.py is lines 7-16 (10 lines)");
  });

  it("takes a name two classes have from the class the task names too, and the decorator with its function", () => {
    const one = targetsOf("In the Table class, make append() return self.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(one.map((t) => t.name)).toEqual(["Table.append"]);
    // No class named: both are where the task may be.
    const both = targetsOf("Make append() return self.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(both.map((t) => t.name)).toEqual(["Container.append", "Table.append"]);
    const size = targetsOf("Rename the `size` property.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(size[0]).toMatchObject({ name: "Container.size", from: 321, to: 323 });
  });

  it("is the whole class when the task names only the class", () => {
    const t = targetsOf("Split the Container class into smaller classes.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(t.map((x) => [x.name, x.kind, x.from, x.to])).toEqual([["Container", "class", 4, 323]]);
  });

  it("is the whole file when the task names nothing the file has, and that size is not held against a task that adds something", () => {
    const whole = targetsOf("Reduce the duplication in pkg/container.py.", files({ "pkg/container.py": CONTAINER }), ROOM);
    expect(whole).toHaveLength(1);
    expect(whole[0]).toMatchObject({ whole: true, sized: true, from: 1, to: CONTAINER.split("\n").length });
    expect(targetLine(whole[0]!)).toBe("pkg/container.py is 337 lines, and the task names no function or class that the file has");
    // A new name: the task adds it, and no plan can name a smaller place for that.
    expect(targetsOf("Add a function `merge_tables` to pkg/container.py.", files({ "pkg/container.py": CONTAINER }), ROOM)[0]).toMatchObject({ whole: true, sized: false });
    // A test file the task names nothing in is added to as well.
    expect(targetsOf("Add a test for the empty case.", files({ "tests/test_container.py": CONTAINER }), ROOM)[0]).toMatchObject({ whole: true, sized: false });
    // Only code is measured.
    expect(targetsOf("Update the docs.", files({ "README.md": "x\n".repeat(5000) }), ROOM)).toEqual([]);
  });

  it("narrows a function that is too large to the lines the task gives inside it, and only then", () => {
    const small = targetRoom(8192);
    const part = targetsOf("Move the validation at lines 40-90 of `Container.append` into a helper.", files({ "pkg/container.py": CONTAINER }), small);
    expect(part).toHaveLength(1);
    expect(part[0]).toMatchObject({ name: "Container.append", from: 40, to: 90, within: { from: 18, to: 319 } });
    expect(targetLine(part[0]!)).toBe("lines 40-90 of `Container.append` in pkg/container.py are 51 lines");
    // With room for the whole function, the whole function is the place: a model's line numbers can be wrong, its lines cannot.
    expect(targetsOf("Move the validation at lines 40-90 of `Container.append` into a helper.", files({ "pkg/container.py": CONTAINER }), 1_000_000)[0]).toMatchObject({ from: 18, to: 319 });
    // Lines outside the function it names are not its lines.
    expect(targetsOf("Change lines 2-9 of `Container.append`.", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ from: 18, to: 319 });
    // No name, one code file, lines given: those lines.
    expect(targetsOf("Tidy lines 100 to 140 of pkg/container.py.", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ from: 100, to: 140, sized: true });
  });

  it("reads a range in brackets without the word \"lines\" inside a function the task names, and nowhere else (comparison attempt 17)", () => {
    const small = targetRoom(8192);
    // As the plan after the report gave the parts: "the first 74 lines (1010-1083) of Parser._parse_table".
    expect(targetsOf("Split the first 51 lines (40-90) of `Container.append` in pkg/container.py into helper methods.", files({ "pkg/container.py": CONTAINER }), small)).toMatchObject([{ name: "Container.append", from: 40, to: 90, within: { from: 18, to: 319 } }]);
    expect(targetsOf("Split `Container.append` (40–90) into helpers.", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ from: 40, to: 90 });
    // Numbers that are not lines of the function stay what they were: the whole function.
    expect(targetsOf("Split `Container.append` into 2-3 helpers (2-3).", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ from: 18, to: 319 });
    // Without brackets a bare range may be anything ("20-30 line helpers"): not read.
    expect(targetsOf("Split `Container.append` into 20-30 line helpers.", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ from: 18, to: 319 });
    expect(targetsOf("Split `Container.append` as planned on 2026-12-13.", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ from: 18, to: 319 });
    // Without a name, only a range with the word is read: "(2-3)" is not lines 2-3 of the file.
    expect(targetsOf("Split pkg/container.py into helpers (2-3).", files({ "pkg/container.py": CONTAINER }), small)[0]).toMatchObject({ whole: true });
  });
});

describe("a task that is too large", () => {
  it("is measured place by place: several small places are not one large one", () => {
    const room = targetRoom(8192);
    const three = files({ "a.py": method("one", 40, ""), "b.py": method("two", 40, ""), "c.py": method("three", 40, "") });
    expect(tooLarge({ id: "t", title: "Rename", instructions: "Rename check to verify in a.py, b.py and c.py." }, three, room)).toBeUndefined();
    const big = tooLarge({ id: "t", title: "Split the class", instructions: "Split the Container class in pkg/container.py." }, files({ "pkg/container.py": CONTAINER }), room)!;
    expect(big.fact).toBe("`Container` in pkg/container.py is lines 4-323 (320 lines)");
    expect(big.inside).toBe(" Its functions: `Container.append` lines 18-319 (302 lines, too large as a whole); `Container.add` lines 7-16 (10 lines); `Container.size` lines 322-323 (2 lines).");
    // A function: the way out is a part of it, by the blocks of code directly inside it.
    expect(tooLarge({ id: "t", title: "Shorten", instructions: "Shorten `Container.append`." }, files({ "pkg/container.py": CONTAINER }), room)!.inside).toBe(
      " Its parts, by the blocks of code directly inside it, each with its first line of code: lines 19-79 (61 lines): `step_0 = self.check(value, 0)`; lines 80-139 (60 lines): `step_61 = self.check(value, 61)`; lines 140-197 (58 lines): `step_121 = self.check(value, 121)`; lines 198-255 (58 lines): `step_179 = self.check(value, 179)`; lines 256-313 (58 lines): `step_237 = self.check(value, 237)`; lines 314-319 (6 lines): `step_295 = self.check(value, 295)`. A task on it names one of these parts by its lines; a change that is in none of them goes in no task on it.",
    );
  });

  // Comparison attempt 16: sent back with "a task on it names the lines of one part" and shown nothing inside the
  // function, the planner gave `_parse_value`, `_replace_at` and `item()` back whole, and all three failed.
  it("splits a function by its own blocks, a block too large on its own by the blocks inside it", () => {
    const body = (indent: string, n: number, tag: string) => Array.from({ length: n }, (_, i) => `${indent}value = self.${tag}_step_${i}(value, ${i})`);
    const parse = [
      "class Parser:", // 1
      "    def parse_value(self, c):", // 2
      "        value = self.start(", // 3
      "            c,", // 4
      "        )", // 5: a closing bracket goes on with the statement before it
      "        if c == 'a':", // 6
      ...body("            ", 40, "a"), // 7-46
      "        elif c == 'b':", // 47
      ...body("            ", 40, "b"), // 48-87
      "        elif c == 'c':", // 88
      "            value = self.first(value)", // 89
      "            for step in self.steps:", // 90
      ...body("                ", 45, "f"), // 91-135
      "            while value:", // 136
      ...body("                ", 45, "w"), // 137-181
      "        return value", // 182
      "",
    ].join("\n");
    const room = targetRoom(8192);
    const lines = parse.split("\n");
    const parts = partsOf(lines, 2, 182, room);
    // The if/elif statement is too large as a whole, so it is split inside each branch, never across one: a part
    // that ended inside the "if" and went on to the "elif" could not be moved into a helper (attempt 20). The long
    // branch is split by the two loops inside it. The function's own first line and a block's own first line stay
    // out of every part.
    expect(parts.map((p) => [p.from, p.to, p.block ?? 0])).toEqual([
      [3, 5, 0],
      [7, 46, 6],
      [48, 87, 47],
      [89, 135, 88],
      [136, 181, 88],
      [182, 182, 0],
    ]);
    expect(parts.every((p) => !p.tooLarge)).toBe(true);
    const big = tooLarge({ id: "t", title: "Split", instructions: "Split `Parser.parse_value` in pkg/parser.py." }, files({ "pkg/parser.py": parse }), room, true)!;
    expect(big.inside).toBe(
      " Its parts, by the blocks of code directly inside it, each with its first line of code: lines 3-5 (3 lines): `value = self.start(`; lines 7-46 (40 lines, inside `if c == 'a':` at line 6): `value = self.a_step_0(value, 0)`; lines 48-87 (40 lines, inside `elif c == 'b':` at line 47): `value = self.b_step_0(value, 0)`; lines 89-135 (47 lines, inside `elif c == 'c':` at line 88): `value = self.first(value)`; lines 136-181 (46 lines, inside `elif c == 'c':` at line 88): `while value:`; lines 182-182 (1 line): `return value`. A task on it names one of these parts by its lines; a change that is in none of them goes in no task on it.",
    );
    // A part named by its lines is what the sub-agent is given, and it fits.
    const part = targetsOf("Extract lines 136-181 of `Parser.parse_value` in pkg/parser.py into a method.", files({ "pkg/parser.py": parse }), room);
    expect(part).toMatchObject([{ from: 136, to: 181, within: { from: 2, to: 182 } }]);
    expect(part[0]!.tokens).toBeLessThanOrEqual(room);
  });

  it("measures a name with overloads by the declaration that has the body, not by its stubs", () => {
    const stub = (t: string) => ["@overload", `def item(value: ${t}) -> ${t}: ...`, ""];
    const text = [...stub("int"), ...stub("str"), ...stub("bool"), "def item(value):", ...Array.from({ length: 200 }, (_, i) => `    if isinstance(value, Kind${i}): return convert_${i}(value)`), "    return value", ""].join("\n");
    const found = targetsOf("Replace the if-chain in item() in pkg/items.py with a table.", files({ "pkg/items.py": text }), targetRoom(8192));
    expect(found.map((t) => [t.from, t.to])).toEqual([[10, 211]]);
  });

  it("does not go back to the planner for a file the task only adds to, but the sub-agent is still told its size", () => {
    const room = targetRoom(8192);
    const adds = { id: "t", title: "Add merge", instructions: "Add a function `merge_tables` to pkg/container.py." };
    expect(tooLarge(adds, files({ "pkg/container.py": CONTAINER }), room, true)).toBeUndefined();
    expect(tooLarge(adds, files({ "pkg/container.py": CONTAINER }), room)!.fact).toBe("pkg/container.py is 337 lines, and the task names no function or class that the file has");
  });

  it("reads only the task's own files, never a secret file or a glob, and leaves out tasks that only read", async () => {
    const asked: string[] = [];
    const p = {
      readFile: async (file: string) => {
        asked.push(file);
        if (file === "pkg/container.py") return CONTAINER;
        throw new Error("ENOENT");
      },
    };
    const tasks = [
      { id: "split", title: "Split the class", instructions: "Split the Container class.", fileScope: ["./pkg/container.py", ".env", "src/**", "pkg/new.py"] },
      { id: "read", title: "Read the class", instructions: "Explain the Container class.", fileScope: ["pkg/container.py"], changes: false },
      { id: "small", title: "Fix add", instructions: "Fix `Container.add`.", fileScope: ["pkg/container.py"], changes: true },
    ];
    const found = await oversizedTasks(tasks, p, 8192);
    expect(found.map((f) => f.taskId)).toEqual(["split"]);
    // The file is read once for all three tasks; the secret file and the glob are never asked for.
    expect(asked).toEqual(["pkg/container.py", "pkg/new.py"]);
    // The same class fits a large window.
    expect(await oversizedTasks(tasks, p, 131072)).toEqual([]);
  });

  it("tells the planner what was measured and one way out, and the sub-agent how to work on it", () => {
    const found = tooLarge({ id: "split", title: "Split the class", instructions: "Split the Container class." }, files({ "pkg/container.py": CONTAINER }), targetRoom(8192))!;
    const text = sizeFeedback([found], 8192);
    expect(text).toMatch(/^Checked by rule against the project's files: a sub-agent works in a context window of 8,192 tokens and can have about 60 lines of code in front of it while it changes them\. This task gives it more:\n- split: `Container` in pkg\/container\.py is lines 4-323 \(320 lines\)\. Its functions: /);
    expect(text).toMatch(/\nPlan this task again, and only this one\. Give each one place that fits: one function or method, written as above/);
    expect(text).not.toMatch(/put back by the extension/);
    // Places the survey points at that fit are offered as what to plan instead (attempt 4: the same two tasks came back).
    const offered = sizeFeedback([found], 8192, 1, ["`Box.check` in pkg/a.py, lines 210-233 (24 lines)", "`ParseError.__init__` in pkg/exceptions.py, lines 10-17 (8 lines)"]);
    expect(offered).toContain("\nPlaces the survey's readers pointed at that do fit one sub-agent, any of which a task can be planned on instead:\n- `Box.check` in pkg/a.py, lines 210-233 (24 lines)\n- `ParseError.__init__` in pkg/exceptions.py, lines 10-17 (8 lines)\nThe plan's other task stays");
    expect(sizeFeedback([found], 8192, 1)).not.toContain("Places the survey");
    expect(sizeFeedback([found], 8192, 1)).toMatch(/\nThe plan's other task stays as it is and is put back by the extension: do not write it again\. A new task may wait for it by its id\.$/);
    expect(sizeFeedback([found, found], 8192, 5)).toMatch(/\nPlan these tasks again, and only these\. [\s\S]*\nThe plan's other 5 tasks stay as they are and are put back by the extension: do not write them again\. A new task may wait for one of them by its id\.$/);
    expect(estimateTokens(text)).toBeLessThan(400);
    expect(sizeNote(found, 8192, true)).toBe(
      "Checked by rule: `Container` in pkg/container.py is lines 4-323 (320 lines). That is more than you can have in front of you at once in this context window (about 60 lines). Do not try to rewrite all of it. Its first lines are shown below your task. Read the part you need with read_file (startLine, endLine), make one small and complete change that the task asks for, and check it. Then finish, and say in your summary which lines you changed and what of the task is still to do.",
    );
  });
});

describe("the planner and the size of its tasks", () => {
  const scripted = (replies: string[], contextWindow = 8192): ModelProvider & { requests: ChatRequest[] } => {
    const requests: ChatRequest[] = [];
    return {
      model: "fake",
      contextWindow,
      requests,
      async chat(req) {
        requests.push({ ...req, messages: [...req.messages] });
        return { content: replies.shift() ?? "" };
      },
    };
  };
  const plan = (instructions: string, id = "split-container") => JSON.stringify({ tasks: [{ id, title: "Work on the container", instructions, dependsOn: [], fileScope: ["pkg/container.py"], changes: true }] });
  const TOO_LARGE = plan("Split the Container class in pkg/container.py into smaller classes.");
  const FITS = plan("Shorten `Container.add` in pkg/container.py, lines 7-16.", "shorten-add");

  it("sends a plan with a task that is too large back once with the measured sizes, in the same retries", async () => {
    const provider = scripted([TOO_LARGE, FITS]);
    const result = await planRequest(provider, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(provider.requests).toHaveLength(2);
    const again = provider.requests[1]!.messages;
    expect(again[again.length - 2]).toMatchObject({ role: "assistant", content: TOO_LARGE });
    expect(again[again.length - 1]!.content).toMatch(/^Checked by rule against the project's files: [\s\S]*- split-container: `Container` in pkg\/container\.py is lines 4-323 \(320 lines\)\.[\s\S]*Reply again with only the corrected JSON object\./);
    expect(again[again.length - 1]!.content).not.toMatch(/Your reply was not valid/);
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["shorten-add"]);
    expect(result.sizes!.sentBack.map((s) => s.taskId)).toEqual(["split-container"]);
    expect(result.sizes!.left).toEqual([]);
    expect(planSizedMessage(result.sizes)).toBe(
      "the first plan gave 1 task(s) more code than one sub-agent can have in front of it at once (`Container` in pkg/container.py is lines 4-323 (320 lines)). The planner was shown the measured sizes and planned again. Every task now fits.",
    );
  });

  it("offers the planner places from the survey that fit, when it has one", async () => {
    const provider = scripted([TOO_LARGE, FITS]);
    await planRequest(provider, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }), fits: ["`Container.add` in pkg/container.py, lines 7-16 (10 lines)"] });
    const again = provider.requests[1]!.messages;
    expect(again[again.length - 1]!.content).toContain("\nPlaces the survey's readers pointed at that do fit one sub-agent, any of which a task can be planned on instead:\n- `Container.add` in pkg/container.py, lines 7-16 (10 lines)\n");
  });

  // Comparison attempt 15: the plan made after the report had the report's three items. Sent back for the size of two,
  // with places the survey had pointed at offered instead, the reply brought back the small places chosen before the
  // report, and one of them took a report item's place by its file.
  describe("in a plan that carries out what finished work chose", () => {
    const FOUND = "ANALYSIS.md, section 4: split `Container.append` first.";
    const TREE = "README.md\npkg/\n  container.py\n  parser.py\n";
    const one = (id: string, title: string, instructions: string, fileScope: string[], dependsOn: string[] = []) => ({ id, title, instructions, dependsOn, fileScope, changes: true });
    const CHOSEN = JSON.stringify({
      tasks: [one("split-append", "Split append", "Split `Container.append` in pkg/container.py into smaller methods.", ["pkg/container.py"]), one("write-changes", "Write CHANGES.md", "List what changed in CHANGES.md.", ["CHANGES.md"], ["split-append"])],
    });
    const REPLY = JSON.stringify({
      tasks: [
        one("append-checks", "Append checks", "Extract the checks at lines 20-60 of `Container.append` in pkg/container.py into a method.", ["pkg/container.py"]),
        one("shorten-add", "Shorten add", "Shorten `Container.add` in pkg/container.py, lines 7-16.", ["pkg/container.py"]),
        one("tidy-parser", "Tidy the parser", "Tidy `parse_value` in pkg/parser.py.", ["pkg/parser.py"]),
        one("rules-module", "Rules module", "Put the checks of `Container.append` into a new module pkg/validation_rules.py.", ["pkg/validation_rules.py"], ["append-checks"]),
        one("readme", "Readme", "Say in README.md where the checks are now.", ["README.md"], ["rules-module"]),
        // Attempt 15 had "toml,kit/api.py": a file of no task, so on another place, whatever its name.
        one("encoder", "Encoder", "Fix `register_encoder` in pkg/api.py.", ["pk,g/api.py"]),
      ],
    });
    const later = (fits?: string[]) => ({ request: "Carry out the report's plan.", found: FOUND, fileTree: TREE, project: project({ "pkg/container.py": CONTAINER }), ...(fits ? { fits } : {}) });

    it("offers no other places, and says that a task on another place is left out", async () => {
      const provider = scripted([CHOSEN, REPLY]);
      await planRequest(provider, later(["`Container.add` in pkg/container.py, lines 7-16 (10 lines)"]));
      const sentBack = provider.requests[1]!.messages.at(-1)!.content;
      expect(sentBack).not.toContain("Places the survey's readers pointed at");
      expect(sentBack).toContain("This plan carries out what the finished work chose, so each task is a part of this place: its name and the lines of one part of it. The extension leaves out a task on any other place, and a place that gets no part stays one task, as large as it is.");
    });

    it("treats a fix-up plan the same: no other places offered, and tasks on other places left out (comparison attempt 18)", async () => {
      const provider = scripted([CHOSEN, REPLY]);
      const fixUp = { request: "Finish what is left: split `Container.append`.", fileTree: TREE, project: project({ "pkg/container.py": CONTAINER }), fits: ["`Container.add` in pkg/container.py, lines 7-16 (10 lines)"], keepsToPlaces: true };
      const result = await planRequest(provider, fixUp);
      const sentBack = provider.requests[1]!.messages.at(-1)!.content;
      expect(sentBack).not.toContain("Places the survey's readers pointed at");
      expect(result.plan.tasks.map((t) => t.id)).toEqual(["append-checks", "rules-module", "readme", "write-changes"]);
      expect(result.sizes!.offPlace!.map((o) => o.taskId)).toEqual(["shorten-add", "tidy-parser", "encoder"]);
      // Without it, a plan sent back for size is offered the places that fit, as before.
      const plain = scripted([CHOSEN, REPLY]);
      await planRequest(plain, { ...fixUp, keepsToPlaces: undefined });
      expect(plain.requests[1]!.messages.at(-1)!.content).toContain("Places the survey's readers pointed at that do fit one sub-agent");
    });

    it("keeps the parts of the place sent back, a new file and a task with no code file, and leaves out the tasks on other places", async () => {
      const provider = scripted([CHOSEN, REPLY]);
      const result = await planRequest(provider, later());
      expect(result.plan.tasks.map((t) => t.id)).toEqual(["append-checks", "rules-module", "readme", "write-changes"]);
      expect(result.plan.tasks.find((t) => t.id === "write-changes")!.dependsOn).toEqual(["append-checks"]);
      expect(result.sizes!.offPlace).toEqual([
        { taskId: "shorten-add", where: "`Container.add` in pkg/container.py" },
        { taskId: "tidy-parser", where: "pkg/parser.py" },
        { taskId: "encoder", where: "pk,g/api.py" },
      ]);
      expect(result.sizes!.left).toEqual([]);
      expect(planSizedMessage(result.sizes)).toMatch(/planned again\. 3 task\(s\) of the reply on other places \(`Container\.add` in pkg\/container\.py; pkg\/parser\.py; pk,g\/api\.py\) were left out: this plan carries out what the finished work chose\. Every task now fits\.$/);
    });

    it("keeps the place that was chosen, too large, when the reply has no part of it", async () => {
      const elsewhere = JSON.stringify({ tasks: JSON.parse(REPLY).tasks.slice(1, 3) });
      const provider = scripted([CHOSEN, elsewhere]);
      const result = await planRequest(provider, later());
      expect(result.plan.tasks.map((t) => t.id)).toEqual(["split-append", "write-changes"]);
      expect(result.sizes!.offPlace!.map((x) => x.taskId)).toEqual(["shorten-add", "tidy-parser"]);
      expect(result.sizes!.left.map((x) => x.taskId)).toEqual(["split-append"]);
    });

    it("leaves nothing out of a first plan, or when no valid reply follows", async () => {
      const first = scripted([CHOSEN, REPLY]);
      const a = await planRequest(first, { ...later(), found: undefined });
      expect(a.plan.tasks.map((t) => t.id)).toEqual(["append-checks", "shorten-add", "tidy-parser", "rules-module", "readme", "encoder", "write-changes"]);
      expect(a.sizes!.offPlace).toBeUndefined();
      const broken = JSON.stringify({ tasks: [{ ...JSON.parse(REPLY).tasks[1], fileScope: "pkg/container.py" }] });
      const none = scripted([CHOSEN, broken, "not json", "{}"]);
      const b = await planRequest(none, later());
      expect(b.plan.tasks.map((t) => t.id)).toEqual(["split-append", "write-changes"]);
      expect(b.sizes!.offPlace).toBeUndefined();
    });
  });

  it("asks only once: a plan that stays too large is used, and says so", async () => {
    const provider = scripted([TOO_LARGE, TOO_LARGE, FITS]);
    const result = await planRequest(provider, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(provider.requests).toHaveLength(2);
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["split-container"]);
    expect(result.sizes!.left.map((s) => s.taskId)).toEqual(["split-container"]);
    expect(planSizedMessage(result.sizes)).toMatch(/planned again\. Still too large in 1 task\(s\) \(`Container` in pkg\/container\.py is lines 4-323 \(320 lines\)\): each of those sub-agents is told the measured size and to make one small, complete change\.$/);
  });

  it("keeps the first plan when nothing valid follows it", async () => {
    const provider = scripted([TOO_LARGE, "not json", "still not json", "{}"]);
    const result = await planRequest(provider, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(provider.requests).toHaveLength(4);
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["split-container"]);
    expect(result.sizes!.left).toHaveLength(1);
  });

  it("asks nothing more when every task fits, when the window is large, or when no files were given", async () => {
    const fits = scripted([FITS]);
    const a = await planRequest(fits, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(fits.requests).toHaveLength(1);
    expect(a.sizes).toEqual({ sentBack: [], left: [] });
    expect(planSizedMessage(a.sizes)).toBeUndefined();
    const large = scripted([TOO_LARGE], 131072);
    await planRequest(large, { request: "Refactor the container.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(large.requests).toHaveLength(1);
    const none = scripted([TOO_LARGE]);
    const c = await planRequest(none, { request: "Refactor the container." });
    expect(none.requests).toHaveLength(1);
    expect(c.sizes).toBeUndefined();
  });

  // The final rerun of the comparison (2026-12-07): the first plan, shortened to what matters, and what came back.
  const task = (id: string, fileScope: string[], dependsOn: string[] = [], instructions = `Do the work of ${id} as the request says.`, changes = true) => ({ id, title: `Task ${id}`, instructions, dependsOn, fileScope, changes });
  const REPORT_AND_CODE = JSON.stringify({
    tasks: [
      task("write-analysis-overview", ["ANALYSIS.md"]),
      task("write-plan-section", ["ANALYSIS.md"], ["write-analysis-overview"]),
      task("split-container-append", ["pkg/container.py"], ["write-plan-section"], "Split `Container.append` in pkg/container.py into smaller methods."),
      task("run-tests", ["tests/"], ["split-container-append"], "Run the tests and record the output.", false),
      task("write-changes-md", ["CHANGES.md"], ["run-tests"]),
    ],
  });
  const CODE_ONLY = JSON.stringify({
    tasks: [
      task("split-append-validate", ["pkg/container.py"], ["write-plan-section"], "Extract the validation at lines 20-60 of `Container.append` in pkg/container.py into a method."),
      task("split-append-add", ["pkg/container.py"], ["split-append-validate"], "Extract the adding at lines 61-100 of `Container.append` in pkg/container.py into a method."),
      task("run-tests", ["tests/"], ["split-append-add"], "Run tests.", false),
      task("write-changes-md", ["CHANGES.md"], ["run-tests"], "Create CHANGES.md, shortly."),
    ],
  });

  it("keeps the tasks it did not send back, whatever the reply holds: the report is still planned", async () => {
    const provider = scripted([REPORT_AND_CODE, CODE_ONLY]);
    const result = await planRequest(provider, { request: "Write ANALYSIS.md, then carry out its plan and write CHANGES.md.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]!.messages.at(-1)!.content).toMatch(/Plan this task again, and only this one\.[\s\S]*The plan's other 4 tasks stay as they are and are put back by the extension: do not write them again\./);
    // The two tasks on ANALYSIS.md are one task once the plan stands (joinDocumentWriters): the second is joined into the first.
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["write-analysis-overview", "split-append-validate", "split-append-add", "run-tests", "write-changes-md"]);
    const byId = new Map(result.plan.tasks.map((t) => [t.id, t]));
    // The kept tasks are the first plan's, word for word, not the reply's shorter copies.
    expect(byId.get("write-changes-md")!.instructions).toBe("Do the work of write-changes-md as the request says.");
    expect(byId.get("run-tests")!.instructions).toBe("Run the tests and record the output.");
    // The new parts may wait for a kept task, and whoever waited for the replaced task waits for all of its parts.
    expect(byId.get("split-append-validate")!.dependsOn).toEqual(["write-analysis-overview"]);
    expect(byId.get("run-tests")!.dependsOn.sort()).toEqual(["split-append-add", "split-append-validate"]);
    expect(result.sizes!.sentBack.map((x) => x.taskId)).toEqual(["split-container-append"]);
    expect(result.sizes!.left).toEqual([]);
  });

  it("keeps them when the reply is cut off first and comes back shorter", async () => {
    const requests: ChatRequest[] = [];
    const replies = [{ content: REPORT_AND_CODE }, { content: CODE_ONLY.slice(0, 400), truncated: true }, { content: JSON.stringify({ tasks: [JSON.parse(CODE_ONLY).tasks[0]] }) }];
    const provider: ModelProvider = { model: "fake", contextWindow: 8192, async chat(req) { requests.push(req); return replies.shift()!; } };
    const result = await planRequest(provider, { request: "Write ANALYSIS.md, then carry out its plan and write CHANGES.md.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(requests).toHaveLength(3);
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["write-analysis-overview", "split-append-validate", "run-tests", "write-changes-md"]);
    expect(result.plan.tasks.find((t) => t.id === "run-tests")!.dependsOn).toEqual(["split-append-validate"]);
  });

  it("keeps the first plan whole when nothing valid follows it", async () => {
    const provider = scripted([REPORT_AND_CODE, "not json", "{}", "nothing"]);
    const result = await planRequest(provider, { request: "Write ANALYSIS.md, then carry out its plan and write CHANGES.md.", project: project({ "pkg/container.py": CONTAINER }) });
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["write-analysis-overview", "split-container-append", "run-tests", "write-changes-md"]);
    expect(result.sizes!.left.map((x) => x.taskId)).toEqual(["split-container-append"]);
  });

  it("joins the parts of the replaced task, not the plan's other tasks, when the plan may hold fewer tasks", async () => {
    // A fix-up round of the same run: three tasks allowed, the one on the parser came back as nine and the other two were gone.
    const first = JSON.stringify({ tasks: [task("write-analysis-md", ["ANALYSIS.md"]), task("refactor-errors", ["pkg/container.py"], ["write-analysis-md"], "Refactor pkg/container.py for better error handling."), task("update-changes-md", ["CHANGES.md"], ["refactor-errors"])] });
    const parts = JSON.stringify({ tasks: [1, 2, 3, 4].map((n) => task(`refactor-errors-${n}`, ["pkg/container.py"], n === 1 ? ["write-analysis-md"] : [`refactor-errors-${n - 1}`], `Improve the errors at lines ${n * 20}-${n * 20 + 15} of \`Container.append\` in pkg/container.py.`)) });
    const provider = scripted([first, parts]);
    const result = await planRequest(provider, { request: "Finish what is left.", maxTasks: 3, project: project({ "pkg/container.py": CONTAINER }) });
    expect(result.plan.tasks.map((t) => t.id)).toEqual(["write-analysis-md", "refactor-errors-1", "update-changes-md"]);
    const joined = result.plan.tasks[1]!;
    expect(joined.instructions).toMatch(/^Improve the errors at lines 20-35 of `Container\.append` in pkg\/container\.py\. Then: Improve the errors at lines 40-55 [\s\S]* Then: Improve the errors at lines 80-95 /);
    expect(joined.dependsOn).toEqual(["write-analysis-md"]);
    expect(result.plan.tasks[2]!.dependsOn).toEqual(["refactor-errors-1"]);
  });

  it("checks a valid reply once, never on the last attempt, and a check that cannot be made finds nothing", async () => {
    const schema = z.object({ n: z.number() });
    const seen: number[] = [];
    const provider = scripted(['{"n":1}', '{"n":2}', '{"n":3}']);
    const value = await callStructured({ provider, messages: [{ role: "user", content: "Give n." }], schema, schemaName: "n", maxRetries: 2, recheck: async (v) => (seen.push(v.n), "n is too small.") });
    expect(value).toEqual({ n: 2 });
    expect(seen).toEqual([1]);
    expect(provider.requests[1]!.messages.at(-1)!.content).toBe("n is too small.\n\nReply again with only the corrected JSON object. No prose, no code fences.");
    // No retry left to act on what the check finds: it is not made.
    const last = scripted(['{"n":1}']);
    expect(await callStructured({ provider: last, messages: [{ role: "user", content: "Give n." }], schema, schemaName: "n", maxRetries: 0, recheck: async () => "no" })).toEqual({ n: 1 });
    const broken = scripted(['{"n":1}']);
    expect(await callStructured({ provider: broken, messages: [{ role: "user", content: "Give n." }], schema, schemaName: "n", recheck: async () => Promise.reject(new Error("cannot read")) })).toEqual({ n: 1 });
    expect(broken.requests).toHaveLength(1);
  });
});

describe("a task on a part of a function", () => {
  const PARSER = [
    "class Parser:", // 1
    "    def parse(self, src, strict=False):", // 2
    '        """Parse it."""', // 3
    "        pos = 0", // 4
    "        name, rest = self.head(src)", // 5
    "        for item in rest:", // 6
    "            value = item.strip()  # the name in this comment is not code: name", // 7
    "            if strict and not value:", // 8
    '                raise ValueError("empty name")', // 9
    "            total = len(value) + pos", // 10
    "        out = [name, total]", // 11
    "        return out", // 12
    "",
  ].join("\n");

  it("is told where a new function for it goes and which names it shares with the rest (comparison attempt 17)", () => {
    const [part] = targetsOf("Move lines 6-10 of `Parser.parse` in pkg/parser.py into a helper method.", files({ "pkg/parser.py": PARSER }), 20);
    expect(part).toMatchObject({ name: "Parser.parse", from: 6, to: 10, within: { from: 2, to: 12 } });
    const note = partNote(part!, PARSER)!;
    expect(note).toContain("lines 6-10 are a part of `Parser.parse` (lines 2-12 of pkg/parser.py), whose first line is indented 4 spaces.");
    expect(note).toContain("write it after line 12, where `Parser.parse` ends, with its first line indented 4 spaces like `Parser.parse`'s own (never inside `Parser.parse`); then replace lines 6-10 with a call to it, indented 8 spaces");
    // Set or taken before the part and used in it; `src` and `name` are not used in it, `self` is the method's own.
    expect(note).toContain("(pass them in): `strict`, `pos`, `rest`.");
    // Set in the part and used after it; `item` and `value` are not used after it.
    expect(note).toContain("(give them back, and set them from the call): `total`.");
    expect(note).not.toMatch(/returns\. In a new function|`break` or `continue`/);
    // A whole function, or lines with no function named, get no such note.
    expect(partNote(targetsOf("Rename `Parser.parse`.", files({ "pkg/parser.py": PARSER }), 1000)[0]!, PARSER)).toBeUndefined();
    expect(partNote(targetsOf("Tidy lines 6 to 10 of pkg/parser.py.", files({ "pkg/parser.py": PARSER }), 20)[0]!, PARSER)).toBeUndefined();
  });
});

describe("a part that leaves its function or its loop (comparison attempt 18)", () => {
  const APPEND = [
    "class Container:", // 1
    "    def append(self, key, item):", // 2
    "        for k in self.keys:", // 3
    "            if k == key:", // 4
    "                continue", // 5
    "            if key is None:", // 6
    "                return self", // 7
    "            def helper(x):", // 8
    "                return x", // 9
    "            for j in range(3):", // 10
    "                if j:", // 11
    "                    break", // 12
    "        return self", // 13
    "",
  ].join("\n");

  it("names the lines that return from the function and the jumps to a loop outside the part", () => {
    const [part] = targetsOf("Move lines 4-12 of `Container.append` in pkg/container.py into a helper.", files({ "pkg/container.py": APPEND }), 20);
    expect(part).toMatchObject({ from: 4, to: 12 });
    const note = partNote(part!, APPEND)!;
    // Line 7 returns from `append`; line 9 is the nested helper's own return.
    expect(note).toContain("On line 7 `Container.append` returns. In a new function that would return from the new function only, so the call must return too when it does");
    // Line 5 goes on with the loop of line 3, outside the part; line 12's loop is inside it.
    expect(note).toContain("On line 5 a `break` or `continue` goes on with a loop that begins before these lines: it cannot work in a new function.");
  });
});

describe("the parts of a function with a signature over several lines (comparison attempt 17)", () => {
  // As `Parser._parse_table` in tomlkit: the signature's second line is indented like the body, and a docstring.
  const steps = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `        value = self.${tag}_step_${i}(value, ${i})`);
  const TABLE = [
    "class Parser:", // 1
    "    def parse_table(", // 2
    "        self, parent_name=None, parent=None", // 3
    "    ) -> tuple:", // 4
    '        """', // 5
    "        Parses a table (with brackets [ in the text).", // 6
    '        """', // 7
    "        value = self.extract(", // 8
    "            parent,", // 9
    "        )", // 10
    ...steps(40, "a"), // 11-50
    ...steps(40, "b"), // 51-90
    "        return value", // 91
    "",
  ].join("\n");
  const lines = TABLE.split("\n");

  it("leaves the signature and the docstring out of every part", () => {
    const parts = partsOf(lines, 2, 91, targetRoom(8192));
    expect(parts[0]!.from).toBe(8);
    expect(parts.at(-1)!.to).toBe(91);
    // Lines inside the brackets and the docstring never begin a part.
    expect(parts.some((p) => [3, 4, 5, 6, 7, 9, 10].includes(p.from))).toBe(false);
  });

  it("tells the sub-agent of lines given from the function's first line that its body begins later", () => {
    const [part] = targetsOf("Move the lines (2-40) of `Parser.parse_table` in pkg/parser.py into a helper.", files({ "pkg/parser.py": TABLE }), targetRoom(8192));
    expect(part).toMatchObject({ from: 2, to: 40, within: { from: 2, to: 91 } });
    const note = partNote(part!, TABLE)!;
    expect(note).toContain("Its body begins at line 8: the lines above it (its first line, its signature and docstring) stay where they are, and the part to move is lines 8-40.");
    expect(note).toContain("then replace lines 8-40 with a call to it, indented 8 spaces");
    expect(note).toContain("(pass them in): `parent`.");
    expect(note).toContain("(give them back, and set them from the call): `value`.");
  });
});

describe("a plan with the reply put into it", () => {
  const t = (id: string, fileScope: string[], dependsOn: string[] = []) => ({ id, title: `Task ${id}`, instructions: `Instructions of ${id}, long enough.`, dependsOn, fileScope, changes: true });
  const first: Plan = { tasks: [t("report", ["ANALYSIS.md"]), t("a", ["src/a.py"], ["report"]), t("b", ["src/a.py"], ["a"]), t("c", ["src/c.py"], ["b"]), t("changes", ["CHANGES.md"], ["a", "b", "c"])] };
  const ids = (v: unknown) => (v as Plan).tasks.map((x) => x.id);
  const deps = (v: unknown, id: string) => (v as Plan).tasks.find((x) => x.id === id)!.dependsOn;

  it("ignores the reply's copy of a kept task and keeps a replaced task that got no part", () => {
    const reply = { tasks: [{ ...t("report", ["ANALYSIS.md"]), instructions: "A shorter copy of the report task." }, t("c-1", ["src/c.py"], ["b"])] };
    const out = putBackKeptTasks(first, new Set(["a", "c"]), reply, 12);
    // `a` got no part and stays as it was; `c` is replaced by its one part.
    expect(ids(out)).toEqual(["report", "a", "b", "c-1", "changes"]);
    expect((out as Plan).tasks[0]!.instructions).toBe("Instructions of report, long enough.");
    expect(deps(out, "changes")).toEqual(["a", "b", "c-1"]);
  });

  it("lets the parts of one of two replaced tasks on the same file stand for both", () => {
    const reply = { tasks: [t("a-1", ["src/a.py"], ["report"]), t("a-2", ["src/a.py"], ["a-1"])] };
    const out = putBackKeptTasks(first, new Set(["a", "b"]), reply, 12);
    expect(ids(out)).toEqual(["report", "a-1", "a-2", "c", "changes"]);
    expect(deps(out, "c")).toEqual(["a-1", "a-2"]);
    expect(deps(out, "changes")).toEqual(["a-1", "a-2", "c"]);
  });

  it("puts a part under the replaced task whose id it has, and a task on other files after the last replaced one", () => {
    const reply = { tasks: [t("helper", ["src/helper.py"]), t("b", ["src/a.py"], ["a", "helper"]), t("a", ["src/a.py"], ["report"])] };
    const out = putBackKeptTasks(first, new Set(["a", "b"]), reply, 12);
    expect(ids(out)).toEqual(["report", "a", "b", "helper", "c", "changes"]);
    // A cycle the reply did not have is not made: `b` still waits for `a` and the helper.
    expect(deps(out, "b")).toEqual(["a", "helper"]);
  });

  it("does not let a part wait for the task it is a part of, and breaks a cycle by listing order", () => {
    const reply = { tasks: [t("a-1", ["src/a.py"], ["a"]), t("a-2", ["src/a.py"], ["a-1", "changes"])] };
    const out = putBackKeptTasks(first, new Set(["a"]), reply, 12);
    expect(ids(out)).toEqual(["report", "a-1", "a-2", "b", "c", "changes"]);
    // Each part waits for what `a` waited for, the report.
    expect(deps(out, "a-1")).toEqual(["report"]);
    // a-2 waited for `changes`, which waits for `a` (now a-1 and a-2): only what is listed before a task is waited for.
    expect(deps(out, "a-2")).toEqual(["a-1", "report"]);
    expect(deps(out, "b")).toEqual(["a-1", "a-2"]);
  });

  it("lets the parts wait for what the task they replace waited for (comparison attempt 17)", () => {
    // The split waited for the report's plan section; the reply's parts wait only for each other, last lines first.
    const plan: Plan = { tasks: [t("analysis-refactor", ["ANALYSIS.md"]), t("analysis-plan", ["ANALYSIS.md"], ["analysis-refactor"]), t("split-table", ["pkg/parser.py"], ["analysis-plan"]), t("changes", ["CHANGES.md"], ["split-table"])] };
    const reply = { tasks: [t("split-table-1", ["pkg/parser.py"]), t("split-table-2", ["pkg/parser.py"], ["split-table-1"]), t("split-table-3", ["pkg/parser.py"], ["split-table-2"])] };
    const out = putBackKeptTasks(plan, new Set(["split-table"]), reply, 12);
    expect(ids(out)).toEqual(["analysis-refactor", "analysis-plan", "split-table-1", "split-table-2", "split-table-3", "changes"]);
    expect(deps(out, "split-table-1")).toEqual(["analysis-plan"]);
    expect(deps(out, "split-table-2")).toEqual(["split-table-1", "analysis-plan"]);
    expect(deps(out, "split-table-3")).toEqual(["split-table-2", "analysis-plan"]);
    expect(deps(out, "changes")).toEqual(["split-table-1", "split-table-2", "split-table-3"]);
  });

  it("over the limit, leaves out what the reply added on other files before any task of the plan is joined (comparison attempt 8)", () => {
    // Sent back for `a`, the reply plans three other places instead and no part of `a`. The plan has room for six tasks.
    const reply = { tasks: [t("x", ["src/x.py"]), t("y", ["src/y.py"]), t("z", ["src/z.py"], ["y"])] };
    const out = putBackKeptTasks(first, new Set(["a"]), reply, 6);
    // `z` goes first (the last one), then `x`: `y` is waited for by `z` only while `z` is there.
    expect(ids(putBackKeptTasks(first, new Set(["a"]), reply, 7))).toEqual(["report", "a", "x", "y", "b", "c", "changes"]);
    expect(ids(out)).toEqual(["report", "a", "x", "b", "c", "changes"]);
    // The plan's own tasks are as they were: the results file still waits for the three code tasks.
    expect(deps(out, "changes")).toEqual(["a", "b", "c"]);
    expect((out as Plan).tasks.find((x) => x.id === "changes")!.fileScope).toEqual(["CHANGES.md"]);
    // With no room for any of them, none is added and nothing of the plan is lost.
    expect(ids(putBackKeptTasks(first, new Set(["a"]), reply, 5))).toEqual(["report", "a", "b", "c", "changes"]);
  });

  it("returns a reply that is not a list of well-formed tasks as it is", () => {
    expect(putBackKeptTasks(first, new Set(["a"]), "nothing", 12)).toBe("nothing");
    const odd = { tasks: [{ id: 3 }] };
    expect(putBackKeptTasks(first, new Set(["a"]), odd, 12)).toBe(odd);
    // An empty reply loses nothing: the first plan stands.
    expect(ids(putBackKeptTasks(first, new Set(["a"]), { tasks: [] }, 12))).toEqual(["report", "a", "b", "c", "changes"]);
  });
});

describe("a sub-agent and the place its task is about", () => {
  let base: string;
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-targets-"));
    await fs.mkdir(path.join(base, "project", "pkg"), { recursive: true });
    await fs.writeFile(path.join(base, "project", "pkg", "container.py"), CONTAINER);
  });
  afterEach(() => fs.rm(base, { recursive: true, force: true }));
  const task = (instructions: string) => ({ fileScope: ["pkg/container.py"], instructions });

  it("is shown the lines of the function its task names, not the start of the file", async () => {
    const sandbox = await WorkspaceSandbox.create(path.join(base, "project"));
    const targets = targetsOf("Rename the `size` property.", files({ "pkg/container.py": CONTAINER }), targetRoom(16384));
    const p = await prepareContext("editor", task("Rename the `size` property."), sandbox, 16384, undefined, targets);
    expect(p.reads).toEqual([{ path: "pkg/container.py", from: 321, to: 323, total: 337, cut: false }]);
    expect(p.message).toMatch(/pkg\/container\.py \(337 lines\)\n[\s\S]* 321\| {5}@property\n 322\| {5}def size\(self\):\n 323\| {9}return len\(self\.items\)\n/);
    expect(p.message).not.toContain("import os");
    // A file that fits is shown whole, as before: the lines around the function are part of the work (its exports, its callers).
    const SMALL = "import os\n\n\ndef helper(x):\n    return x\n\n\n__all__ = ['helper']\n";
    await fs.writeFile(path.join(base, "project", "pkg", "small.py"), SMALL);
    const small = await prepareContext("editor", { fileScope: ["pkg/small.py"], instructions: "Rename `helper`." }, sandbox, 16384, undefined, targetsOf("Rename `helper`.", files({ "pkg/small.py": SMALL }), targetRoom(16384)));
    expect(small.reads).toEqual([{ path: "pkg/small.py", from: 1, to: 9, total: 9, cut: false }]);
    expect(small.message).toContain("__all__ = ['helper']");
    // Without a named place, the file is read from its start as before.
    const plain = await prepareContext("editor", task("Tidy the file."), sandbox, 16384, undefined, targetsOf("Tidy the file.", files({ "pkg/container.py": CONTAINER }), targetRoom(16384)));
    expect(plain.reads[0]).toMatchObject({ from: 1 });
    expect(plain.message).toContain("   1| import os");
  });

  it("is shown the first lines that fit of a place that is too large, and where to read on", async () => {
    const sandbox = await WorkspaceSandbox.create(path.join(base, "project"));
    const targets = targetsOf("Shorten `Container.append`.", files({ "pkg/container.py": CONTAINER }), targetRoom(8192));
    const p = await prepareContext("editor", task("Shorten `Container.append`."), sandbox, 8192, undefined, targets);
    expect(p.reads).toHaveLength(1);
    expect(p.reads[0]).toMatchObject({ path: "pkg/container.py", from: 18 });
    expect(p.reads[0]!.to).toBeGreaterThan(40);
    expect(p.reads[0]!.to).toBeLessThan(319);
    expect(p.message).toContain(`[lines ${p.reads[0]!.to + 1}-337 not shown; read again with startLine=${p.reads[0]!.to + 1}]`);
    expect(estimateTokens(p.message!)).toBeLessThanOrEqual(8192 * 0.2);
  });

  it("is told the measured size when its task is larger than it can have in front of it, and the chat says so", async () => {
    const store = new TaskStore(path.join(base, "state"));
    const repo = path.join(base, "project");
    const run = await store.createRun("Refactor", repo);
    await store.addTasks(run.id, [
      { id: "big", title: "Shorten append", instructions: "Shorten `Container.append` in pkg/container.py.", fileScope: ["pkg/container.py"], dependsOn: [] },
      { id: "small", title: "Fix add", instructions: "Fix `Container.add` in pkg/container.py.", fileScope: ["pkg/container.py"], dependsOn: ["big"] },
    ]);
    const firsts = new Map<string, string[]>();
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: 8192,
      async chat(req) {
        // The second task's message also holds the first one's report, so it is told apart by its own title.
        const id = /Fix add/.test(req.messages[1]!.content) ? "small" : "big";
        if (!firsts.has(id)) firsts.set(id, req.messages.slice(1).map((m) => m.content));
        return { content: JSON.stringify({ thought: "done", call: { tool: "finish", summary: "Nothing to do." } }) };
      },
    };
    await new Orchestrator({ store, runId: run.id, provider, workspaceRoot: repo, checks: [], retryDelayMs: 1, maxParallel: 1, approveTool: async () => false, askUser: async () => "go on" }).run();
    const [bigTask, bigRead] = firsts.get("big")!;
    expect(bigTask).toContain("Checked by rule: `Container.append` in pkg/container.py is lines 18-319 (302 lines). That is more than you can have in front of you at once in this context window (about 60 lines). Do not try to rewrite all of it. Its first lines are shown below your task.");
    expect(bigRead).toMatch(/Before your first step, the extension read these for you[\s\S]* {2}18\| {5}def append\(self, value\):/);
    expect(bigRead).not.toContain("import os");
    // The task that fits gets its function's lines and no note.
    const [smallTask, smallRead] = firsts.get("small")!;
    expect(smallTask).not.toContain("more than you can have in front of you");
    expect(smallRead).toMatch(/ {3}7\| {5}def add\(self, value\):[\s\S]* {2}16\| {9}return value/);
    expect(smallRead).not.toContain("def append");
    const log = await store.readLog(run.id);
    const events = log.filter((e) => e.type === "target_size");
    expect(events.map((e) => e.taskId)).toEqual(["big"]);
    expect(eventToEntry(events[0]!, (await store.load(run.id)).tasks)!.text).toBe(
      "Checked by rule: `Container.append` in pkg/container.py is 302 lines, more than I can have in front of me at once in this context window (about 60 lines). I was told to make one small, complete change there and to say what is left.",
    );
  });
});

describe("a task on parts of a function that earlier drafts of the run changed (comparison attempt 22)", () => {
  let base: string;
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "agentic-parts-"));
    await fs.mkdir(path.join(base, "project", "pkg"), { recursive: true });
  });
  afterEach(() => fs.rm(base, { recursive: true, force: true }));

  it("is told about each part it names, at the lines the part has now, before its first step", async () => {
    const steps = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `            value = self.${tag}_step_${i}(value, ${i})`);
    const before = ["class P:", "    def run(self, value, kind):", "        x = 1", "        y = 2", "        z = x + y", "        if kind == 'a':", ...steps(60, "a"), "        elif kind == 'b':", ...steps(60, "b"), "        return value + z", ""].join("\n");
    // An earlier task's draft, waiting for review: three lines became one, above both parts.
    const now = before.replace("        x = 1\n        y = 2\n        z = x + y\n", "        z = 3\n");
    const repo = path.join(base, "project");
    await fs.writeFile(path.join(repo, "pkg", "p.py"), before);
    const store = new TaskStore(path.join(base, "state"));
    const run = await store.createRun("Refactor", repo);
    // Lines as the plan saw them, before the draft: "lines 68-121 and 122-127", a list of two.
    await store.addTasks(run.id, [{ id: "parts", title: "Split run", instructions: "Move lines 68-121 and 122-127 of `P.run` in pkg/p.py into helpers.", fileScope: ["pkg/p.py"], dependsOn: [] }]);
    await store.addChanges(run.id, [{ path: "pkg/p.py", taskId: "earlier", original: before, proposed: now, status: "pending" }]);
    let first: string[] | undefined;
    const provider: ModelProvider = {
      model: "fake",
      contextWindow: 8192,
      async chat(req) {
        first ??= req.messages.slice(1).map((m) => m.content);
        return { content: JSON.stringify({ thought: "done", call: { tool: "finish", summary: "Nothing to do." } }) };
      },
    };
    await new Orchestrator({ store, runId: run.id, provider, workspaceRoot: repo, checks: [], retryDelayMs: 1, maxParallel: 1, approveTool: async () => false, askUser: async () => "go on" }).run();
    const message = first!.join("\n");
    expect(message).toContain("Checked by rule: your task gives lines 68-121 of `P.run`, as pkg/p.py was before earlier drafts of this run changed it; the same lines are 66-119 now");
    expect(message).toContain("Checked by rule: your task gives lines 122-127 of `P.run`, as pkg/p.py was before earlier drafts of this run changed it; the same lines are 120-125 now");
    expect(message).toContain('"from":66,"to":119');
    expect(message).toContain("The lines above these may have moved by then: extract_function finds these by their first and last line when their numbers have changed.");
    const parts = (await store.readLog(run.id)).filter((e) => e.type === "target_part");
    expect(parts.map((e) => [e.data?.from, e.data?.to, e.data?.planned])).toEqual([
      [66, 119, { from: 68, to: 121 }],
      [120, 125, { from: 122, to: 127 }],
    ]);
  });
});

// Comparison on tomlkit, attempt 20: item()'s part 216-251 ended at `return val` inside the dict branch, with
// `elif isinstance(value, (list, tuple))` on line 252, and _parse_value's 484-517 ended before `elif c in
// string.digits`; their sub-agents ran out of turns twice each on SyntaxErrors and IndentationErrors.
describe("parts of branches four blocks deep (comparison attempt 21)", () => {
  // As tomlkit's Container.append: its branch at line 348 is four blocks in, and was listed "too large as a whole".
  const steps = (n: number, pad: string, tag: string) => Array.from({ length: n }, (_, i) => `${pad}value = self.${tag}_step_${i}(value, ${i})`);
  const text = [
    "class C:", // 1
    "    def append(self, key, item, value):", // 2
    "        if key:", // 3
    "            if item:", // 4
    "                if item.a:", // 5
    "                    if item.b:", // 6
    ...steps(40, "                        ", "b"), // 7-46
    "                    else:", // 47
    ...steps(40, "                        ", "c"), // 48-87
    "        return self", // 88
    "",
  ].join("\n");

  it("splits them by their branches, so that no part is too large", () => {
    const parts = partsOf(text.split("\n"), 2, 88, 1000);
    expect(parts.some((p) => p.tooLarge)).toBe(false);
    // Inside the branches of `if item.b:`, four blocks in, and the last line on its own.
    expect(parts.slice(0, -1).every((p) => (p.block === 6 && p.from >= 7 && p.to <= 46) || (p.block === 47 && p.from >= 48 && p.to <= 87))).toBe(true);
    expect(parts.filter((p) => p.block === 6)[0]!.from).toBe(7);
    expect(parts.filter((p) => p.block === 47).at(-1)!.to).toBe(87);
    expect(parts.at(-1)).toMatchObject({ from: 88, to: 88 });
  });
});

describe("parts never cut a branch of an if or a try (comparison attempt 20)", () => {
  const room = targetRoom(8192);
  const step = (indent: string, n: number, tag: string) => Array.from({ length: n }, (_, i) => `${indent}out.append(self.${tag}_{i}(value, ${i}))`.replace("{i}", String(i)));
  const VALUE = [
    "class Parser:", // 1
    "    def parse_value(self, c):", // 2
    "        out = []", // 3
    "        if c == 'a':", // 4
    "            return 1", // 5: a one-line branch is no part of its own
    "        elif c in '+-' or self.peek(4) in {", // 6: a set over lines in the branch's own first line
    "            '+inf',", // 7
    "            '-inf',", // 8
    "        }:", // 9
    ...step("            ", 30, "num"), // 10-39
    "        elif c == 'd':", // 40
    ...step("            ", 30, "digit"), // 41-70
    "        else:", // 71
    "            raise ValueError(c)", // 72
    "        try:", // 73
    ...step("            ", 30, "try"), // 74-103
    "        except KeyError:", // 104
    ...step("            ", 30, "handle"), // 105-134
    "        @staticmethod", // 135
    "        def helper():", // 136: a decorator and its function are one statement
    "            return 2", // 137
    "        return out", // 138
    "",
  ].join("\n");
  const parts = () => partsOf(VALUE.split("\n"), 2, 138, room, 0, true);

  it("splits an if/elif/else by its branches and a try by its handlers, each part inside one of them", () => {
    expect(parts().map((p) => [p.from, p.to, p.block ?? 0])).toEqual([
      [3, 3, 0],
      [10, 39, 6],
      [41, 70, 40],
      [74, 103, 73],
      [105, 134, 104],
      [135, 138, 0],
    ]);
  });

  it("reads a set or dict over lines in Python as one group, and not in a language whose braces are blocks", () => {
    expect(bracesGroupIn("tomlkit/parser.py")).toBe(true);
    expect(bracesGroupIn("src/a.ts")).toBe(false);
    // Without the Python reading, the set's lines are taken for the branch's statements, as in attempt 20 (501-517).
    expect(partsOf(VALUE.split("\n"), 2, 138, room).find((p) => p.block === 6)!.from).toBe(7);
  });

  it("is what the size send-back offers for a Python file", () => {
    const big = tooLarge({ id: "t", title: "Split", instructions: "Split `Parser.parse_value` in pkg/parser.py." }, files({ "pkg/parser.py": VALUE }), room, true)!;
    expect(big.inside).toMatch(/lines 10-39 \(30 lines, inside `elif c in '\+-' or self\.peek\(4\) in \{` at line 6\): `out\.append\(self\.num_0\(value, 0\)\)`; lines 41-70 \(30 lines, inside `elif c == 'd':` at line 40\)/);
    expect(big.inside).not.toMatch(/lines 7-/);
  });

  it("keeps a brace language's else and catch with their statement", () => {
    const js = [
      "function parse(c) {", // 1
      "  let out = [];", // 2
      "  if (c === 'a') {", // 3
      ...step("    ", 40, "a").map((l) => `${l};`), // 4-43
      "  } else if (c === 'b') {", // 44
      ...step("    ", 40, "b").map((l) => `${l};`), // 45-84
      "  }", // 85
      "  try {", // 86
      ...step("    ", 40, "t").map((l) => `${l};`), // 87-126
      "  } catch (e) {", // 127
      ...step("    ", 40, "h").map((l) => `${l};`), // 128-167
      "  }", // 168
      "  return out;", // 169
      "}", // 170
    ];
    // The closing brace of a block or of the function is in no part: it goes with the line that opened it.
    expect(partsOf(js, 1, 170, room).map((p) => [p.from, p.to, p.block ?? 0])).toEqual([
      [2, 2, 0],
      [4, 43, 3],
      [45, 84, 44],
      [87, 126, 86],
      [128, 167, 127],
      [169, 169, 0],
    ]);
  });
});

describe("lines a task gives from before earlier drafts changed its file (comparison attempt 22)", () => {
  // Tasks on later parts of `_parse_value` and `Container.append`, and a fix-up task on `_parse_table`, gave each
  // part's lines as listed before any draft; earlier drafts had moved them by 2 to 4 lines, and every move of them
  // was refused as not whole statements.
  const steps = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `            value = self.${tag}_step_${i}(value, ${i})`);
  const before = ["class P:", "    def run(self, value, kind):", "        x = 1", "        y = 2", "        z = x + y", "        if kind == 'a':", ...steps(40, "a"), "        elif kind == 'b':", ...steps(40, "b"), "        return value + z", ""].join("\n");
  // An earlier task's draft: three lines became one, above every part of the elif.
  const now = before.replace("        x = 1\n        y = 2\n        z = x + y\n", "        z = 3\n");
  const files = new Map([["p.py", now]]);
  const runStart = new Map([["p.py", before]]);
  const one = (text: string) => targetsOf(text, files, 400, runStart).filter((t) => t.within);

  it("follows a part listed then to the part it is now, and says so in the part's note", () => {
    const [t] = one("Move lines 65-80 of `P.run` in p.py into a helper.");
    expect(t).toMatchObject({ from: 63, to: 78, planned: { from: 65, to: 80 }, within: { from: 2, to: 86 } });
    expect(partNote(t!, now)).toContain("Checked by rule: your task gives lines 65-80 of `P.run`, as p.py was before earlier drafts of this run changed it; the same lines are 63-78 now, and every line number here is as the file is now. Lines 63-78 are a part of `P.run`");
    // Lines past the function's end now: still the part they were.
    expect(one("Move lines 81-87 of `P.run` in p.py into a helper.")[0]).toMatchObject({ from: 79, to: 85, planned: { from: 81, to: 87 } });
    // Without the file as it was, the lines are taken as they are now.
    expect(targetsOf("Move lines 65-80 of `P.run` in p.py into a helper.", files, 400).find((t) => t.within)).toMatchObject({ from: 65, to: 80 });
  });

  it("keeps lines that are a part now, and lines that were no part then, as the task gives them", () => {
    const [listed] = one("Move lines 46-62 of `P.run` in p.py into a helper.");
    expect(listed).toMatchObject({ from: 46, to: 62 });
    expect(listed!.planned).toBeUndefined();
    // A list of lines, as attempt 22's plan wrote them: each one a part ("lines 526-576, 577-591, 593-597").
    expect(one("Focus on the b branch (lines 46-62, 63-78, 79-85) of `P.run` in p.py.").map((t) => [t.from, t.to])).toEqual([
      [46, 62],
      [63, 78],
      [79, 85],
    ]);
    const [own] = one("Move lines 66-70 of `P.run` in p.py into a helper.");
    expect(own).toMatchObject({ from: 66, to: 70 });
    expect(own!.planned).toBeUndefined();
  });
});
