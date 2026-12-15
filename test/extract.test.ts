/**
 * extract_function (changes/extract.ts): the extension moves lines of a function into a new function of their own.
 * Comparison on tomlkit, attempts 17-21 (qwen3:8b at 8k): sub-agents told where a new function goes still wrote it
 * in place of the lines they were to move, inside the function they were in, and ran out of turns on IndentationError.
 * Tried on tomlkit 0.15.3 before these tests were written: every part of its long functions that the tool moves
 * (70 of 86) leaves all 1,482 of its tests passing; the other 16 it refuses, with the reason.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractFunction, extractLanguage, tryMove } from "../src/changes/extract";
import { parametersOf, partNote, targetsOf, tooLarge } from "../src/coordinator/targets";
import { checkToolCall, isAutoApproved } from "../src/tools/policy";
import { toolCallSchema, WRITE_TOOLS } from "../src/tools/protocol";
import { WorkspaceSandbox } from "../src/tools/sandbox";
import { offeredTools, roleAllows } from "../src/worker/roles";
import { executeTool } from "../src/worker/tools";
import { previewChange, systemPrompt } from "../src/worker/worker";

const at = (text: string, n: number) => text.split("\n")[n - 1]!;
const move = (text: string, file: string, from: number, to: number, name = "_helper") => extractFunction(text, file, { from, to, first: at(text, from), last: at(text, to), name });

const PARSER = [
  "class Parser:", // 1
  "    def parse(self, src, strict=False):", // 2
  '        """Parse it."""', // 3
  "        pos = 0", // 4
  "        name, rest = self.head(src)", // 5
  "        total = 0", // 6
  "        for item in rest:", // 7
  "            value = item.strip()", // 8
  "            if strict and not value:", // 9
  '                raise ValueError(f"empty {name}")', // 10
  "            total = len(value) + pos", // 11
  "        out = [name, total]", // 12
  "        return out", // 13
  "", // 14
  "    def head(self, src):", // 15
  "        return src[0], src[1:]", // 16
  "",
].join("\n");

describe("lines moved into a new method", () => {
  it("writes the new method after the one the lines are in and calls it in their place, with the names they share", () => {
    const r = move(PARSER, "pkg/parser.py", 7, 11, "_sum_rest");
    expect(r).toMatchObject({ ok: true, from: 7, to: 11, enclosing: "Parser.parse", call: "total = self._sum_rest(strict, pos, name, rest, total)" });
    // `name` is read only inside an f-string; `total` is set on some paths only (in the loop), so it comes in too;
    // in the order the method first names them.
    expect(r.ok && r.passIn).toEqual(["strict", "pos", "name", "rest", "total"]);
    expect(r.ok && r.giveBack).toEqual(["total"]);
    expect(r.ok && r.edited).toBe(
      [
        ...PARSER.split("\n").slice(0, 6),
        "        total = self._sum_rest(strict, pos, name, rest, total)",
        "        out = [name, total]",
        "        return out",
        "",
        "    def _sum_rest(self, strict, pos, name, rest, total):",
        "        for item in rest:",
        "            value = item.strip()",
        "            if strict and not value:",
        '                raise ValueError(f"empty {name}")',
        "            total = len(value) + pos",
        "        return total",
        "",
        ...PARSER.split("\n").slice(14),
      ].join("\n"),
    );
  });

  it("passes in a parameter named on a later line of a long signature", () => {
    const text = ["class Key:", "    def __init__(", "        self,", "        k,", "        t=None,", "        sep=None,", "        original=None,", "    ):", "        if original is None:", "            original = k", "        self.original = original", ""].join("\n");
    const r = move(text, "key.py", 9, 11);
    expect(r).toMatchObject({ ok: true, call: "self._helper(k, original)", passIn: ["k", "original"] });
    expect(parametersOf(text.split("\n"), 2, 7)).toEqual(["k", "t", "sep", "original"]);
    // Commas inside a type or a default do not split a parameter.
    expect(parametersOf(["def f(a: Dict[str, Any], b=g(1, 2), *args, **kw):"], 1)).toEqual(["a", "b", "args", "kw"]);
  });

  it("returns what the new function returns when every path through the lines ends in a return", () => {
    const text = ["def item(value):", "    if value is None:", "        return 0", "    x = value * 2", "    return x + 1", ""].join("\n");
    const r = move(text, "items.py", 4, 5, "_double_plus");
    expect(r).toMatchObject({ ok: true, call: "return _double_plus(value)", giveBack: [] });
    // A module-level function: two blank lines around the new one.
    expect(r.ok && r.edited).toBe(["def item(value):", "    if value is None:", "        return 0", "    return _double_plus(value)", "", "", "def _double_plus(value):", "    x = value * 2", "    return x + 1", ""].join("\n"));
  });

  it("gives back a name set in every branch of an if with an else", () => {
    const text = ["class T:", "    def render(self, key, prefix):", "        if prefix:", "            out = prefix + key", "        else:", "            raise KeyError(key)", "        return out", ""].join("\n");
    expect(move(text, "t.py", 3, 6)).toMatchObject({ ok: true, call: "out = self._helper(key, prefix)", giveBack: ["out"] });
    const both = text.replace("raise KeyError(key)", "out = key");
    expect(move(both, "t.py", 3, 6)).toMatchObject({ ok: true, call: "out = self._helper(key, prefix)", giveBack: ["out"] });
  });

  it("moves lines further in by their indentation, but keeps a long string's own lines as they are", () => {
    const text = ["def render(key, prefix):", "    if prefix:", "        out = prefix + key", '        note = """', "          kept as is", '          """', "        print(note)", "    else:", "        out = key", "    return out", ""].join("\n");
    const r = move(text, "r.py", 3, 7);
    expect(r).toMatchObject({ ok: true, call: "out = _helper(key, prefix)", giveBack: ["out"] });
    expect(r.ok && r.edited.split("\n").slice(6)).toEqual(["", "", "def _helper(key, prefix):", "    out = prefix + key", '    note = """', "          kept as is", '          """', "    print(note)", "    return out", ""]);
  });

  it("does not pass in a name another branch of the statement set, and gives back what a loop reads again", () => {
    // As tomlkit's Parser._parse_value (`raw` in the if and the elif) and _parse_string (`escaped` read each round).
    const text = [
      "def parse(src, c):", // 1
      "    escaped = False", // 2
      "    value = ''", // 3
      "    while True:", // 4
      "        if escaped:", // 5
      "            value += src.take()", // 6
      "        elif c == 'x':", // 7
      "            raw = src.take()", // 8
      "            value += raw", // 9
      "        elif c == '\\\\':", // 10
      "            raw = src.peek()", // 11
      "            escaped = raw == 'n'", // 12
      "            src.inc()", // 13
      "        else:", // 14
      "            return value", // 15
      "",
    ].join("\n");
    const r = move(text, "p.py", 11, 13);
    expect(r).toMatchObject({ ok: true, passIn: ["src"], giveBack: ["escaped"], call: "escaped = _helper(src)" });
  });

  it("writes a method of a JavaScript class, and declares what it gives back as the lines did", () => {
    const text = ["class Box {", "  add(key, item) {", "    const k = key.trim();", "    const v = item * 2;", "    this.items.set(k, v);", "    return this;", "  }", "}", ""].join("\n");
    const r = move(text, "box.js", 3, 4, "prepare");
    expect(r).toMatchObject({ ok: true, call: "const [k, v] = this.prepare(key, item);", passIn: ["key", "item"], giveBack: ["k", "v"] });
    expect(r.ok && r.edited).toBe(["class Box {", "  add(key, item) {", "    const [k, v] = this.prepare(key, item);", "    this.items.set(k, v);", "    return this;", "  }", "", "  prepare(key, item) {", "    const k = key.trim();", "    const v = item * 2;", "    return [k, v];", "  }", "}", ""].join("\n"));
  });
});

describe("lines it will not move, and why", () => {
  const why = (r: ReturnType<typeof move>) => (r.ok ? "" : r.why);

  it("refuses a return that not every path reaches, and names the longest lines inside that it can move", () => {
    const text = ["def item(value):", "    if value is None:", "        x = 1", "        return x", "    y = value", "    return y", ""].join("\n");
    const r = move(text, "items.py", 2, 5);
    expect(why(r)).toContain("`item` returns on line 4, but not every path through lines 2-5 ends in a return");
    // Tried by the same rule: the if's body ends in its return (two lines), longer than `y = value` (one).
    expect(r).toMatchObject({ ok: false, inside: { from: 3, to: 4, first: "x = 1", last: "return x", call: "return _helper()" } });
    expect(r.ok ? "" : r.show).toContain("   4|         return x");
    expect(move(text, "items.py", 3, 4)).toMatchObject({ ok: true, call: "return _helper()" });
  });

  it("names the longest run of whole statements inside lines that are not whole statements (comparison attempt 22)", () => {
    // _parse_table's fix-up task sent lines ending at a `try:` 25 times; the refusal named no lines that would do.
    const text = [
      "def parse(src):", // 1
      "    out = []", // 2
      "    head = src[0]", // 3
      "    name = head.strip()", // 4
      "    out.append(name)", // 5
      "    try:", // 6
      "        out.append(src[1])", // 7
      "    except IndexError:", // 8
      "        pass", // 9
      "    return out", // 10
      "",
    ].join("\n");
    const r = move(text, "p.py", 3, 6);
    expect(why(r)).toContain("are not whole statements of `parse`");
    expect(r).toMatchObject({ ok: false, inside: { from: 3, to: 5, call: "_helper(src, out)", passIn: ["src", "out"], giveBack: [] } });
  });

  it("refuses lines that are not whole statements, a loop jump, a yield, a nested function and a name in use", () => {
    expect(why(move(PARSER, "pkg/parser.py", 9, 10))).toBe("");
    expect(why(move(PARSER, "pkg/parser.py", 8, 9))).toContain("are not whole statements of `Parser.parse`");
    expect(why(move(PARSER, "pkg/parser.py", 3, 5))).toContain("begin before the body of `Parser.parse`");
    const loop = ["def f(xs):", "    for x in xs:", "        if x:", "            continue", "        print(x)", ""].join("\n");
    expect(why(move(loop, "f.py", 3, 4))).toContain("has a break or continue for a loop that begins before line 3");
    const gen = ["def f(xs):", "    for x in xs:", "        yield x", ""].join("\n");
    expect(why(move(gen, "f.py", 2, 3))).toContain("yield");
    const nested = ["def f(xs):", "    def g(y):", "        a = y", "        return a", "    return g(xs)", ""].join("\n");
    expect(why(move(nested, "f.py", 3, 4))).toContain("a function inside the function `f`");
    expect(why(move(PARSER, "pkg/parser.py", 12, 13, "head"))).toContain("already has a function or class named head");
    expect(why(move(PARSER, "pkg/parser.py", 12, 13, "class"))).toContain("is not a name a function can have");
  });

  it("refuses a name to give back that it sets only on some paths, and one to pass in that may have no value", () => {
    const some = ["def f(xs):", "    for x in xs:", "        last = x", "    print(last)", ""].join("\n");
    expect(why(move(some, "f.py", 2, 3))).toContain("`last` is set in lines 2-3 only on some paths");
    const maybe = ["def f(xs, flag):", "    if flag:", "        group = xs[0]", "    if xs:", "        group.done = True", "    return xs", ""].join("\n");
    expect(why(move(maybe, "f.py", 4, 5))).toContain("need `group` (line 3), which is set before them only inside a block or a loop");
  });

  it("finds lines an earlier move put elsewhere by their first and last line, in the same function only (comparison attempt 22)", () => {
    // Two lines added above the loop: the call's numbers are two short, its first and last line are as they were.
    const shifted = PARSER.replace("        total = 0\n", "        total = 0\n        seen = 0\n        seen += 1\n");
    const r = extractFunction(shifted, "pkg/parser.py", { from: 7, to: 11, first: "for item in rest:", last: "total = len(value) + pos", name: "_sum_rest" });
    expect(r).toMatchObject({ ok: true, from: 9, to: 13, asked: { from: 7, to: 11 }, giveBack: ["total"] });
    // Not as many lines apart: not the same lines.
    expect(why(extractFunction(shifted, "pkg/parser.py", { from: 7, to: 12, first: "for item in rest:", last: "total = len(value) + pos", name: "_x" }))).toContain('Line numbers that do not read as given: line 7 does not read as your "first"');
    // Two places as near as each other: neither is guessed.
    const twice = ["def f(a):", "    x = a", "    y = x", "    pad = 0", "    pad = 1", "    x = a", "    y = x", "    return y", ""].join("\n");
    expect(why(extractFunction(twice, "f.py", { from: 4, to: 5, first: "x = a", last: "y = x", name: "_x" }))).toContain("Line numbers that do not read as given");
    expect(extractFunction(twice, "f.py", { from: 3, to: 4, first: "x = a", last: "y = x", name: "_x" })).toMatchObject({ ok: true, from: 2, to: 3, asked: { from: 3, to: 4 } });
  });

  it("writes the types the function the lines were in gives for the same names, and names those it could not", () => {
    const typed = ["class C:", "    def add(self, key: str | None, item: Item, n: int = 0) -> C:", "        k = key or ''", "        self.check(k, item)", "        cur = self.get(k)", "        self.put(cur, item, n)", "        return self", ""].join("\n");
    const r = move(typed, "c.py", 4, 6);
    expect(r.ok && r.edited).toContain("    def _helper(self, item: Item, n: int, k) -> None:");
    expect(r).toMatchObject({ ok: true, untyped: ["k"] });
    // The call returns what the new function returns: the type the method returns.
    expect(move(typed, "c.py", 6, 7)).toMatchObject({ ok: true, call: "return self._helper(item, n, cur)", untyped: ["cur"] });
    expect(move(typed, "c.py", 6, 7).ok && (move(typed, "c.py", 6, 7) as { edited: string }).edited).toContain("    def _helper(self, item: Item, n: int, cur) -> C:");
    // A signature over several lines, with a type in quotes, a default with commas, a comment and *args.
    const multi = ["class C:", "    def add(", "        self,", '        key: "Key | None" = None,', '        opts: dict[str, int] = {"a": 1, "b": 2},  # the options', "        *args: int,", '    ) -> "Container":', "        total = len(opts)", "        self.use(key, opts, total)", "        return self", ""].join("\n");
    const m = move(multi, "c.py", 8, 9);
    expect(m.ok && m.edited).toContain('    def _helper(self, key: "Key | None", opts: dict[str, int]) -> None:');
    expect(m.ok && m.untyped).toBeUndefined();
    // A function without types: none written, none asked for.
    const plain = move(PARSER, "pkg/parser.py", 7, 11);
    expect(plain.ok && plain.edited).toContain("    def _helper(self, strict, pos, name, rest, total):");
    expect(plain.ok && plain.untyped).toBeUndefined();
  });

  it("checks the first and the last line against the file, and writes no TypeScript", () => {
    const r = extractFunction(PARSER, "pkg/parser.py", { from: 7, to: 11, first: "for item in rest:", last: "total = 1", name: "_x" });
    expect(r).toMatchObject({ ok: false });
    expect(why(r)).toContain('line 11 does not read as your "last"');
    expect(r.ok ? "" : r.show).toContain("  11|             total = len(value) + pos");
    expect(why(extractFunction("function f() {\n  return 1;\n}\n", "f.ts", { from: 2, to: 2, first: "return 1;", last: "return 1;", name: "g" }))).toContain("Python and JavaScript only: a new function in TypeScript needs the types");
    expect([extractLanguage("a.py"), extractLanguage("a.mjs"), extractLanguage("a.ts")]).toEqual(["python", "javascript", undefined]);
  });
});

describe("the extract_function tool", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "extract-"));
    await fs.mkdir(path.join(root, "pkg"));
    await fs.writeFile(path.join(root, "pkg", "parser.py"), PARSER);
  });
  afterEach(async () => fs.rm(root, { recursive: true, force: true }));
  const call = (over: Record<string, unknown> = {}) => toolCallSchema.parse({ tool: "extract_function", path: "pkg/parser.py", from: 7, to: 11, first: "for item in rest:", last: "total = len(value) + pos", name: "_sum_rest", ...over });

  it("drafts the move and says where the new function is, what it takes and what it gives back", async () => {
    const sandbox = await WorkspaceSandbox.create(root);
    const res = await executeTool(call(), { sandbox, checks: [] });
    expect(res).toMatchObject({ ok: true, wrote: "pkg/parser.py" });
    expect(res.output).toMatch(/^Drafted pkg\/parser\.py \(lines 7-11 moved into a new function\)/);
    expect(res.output).toContain("The new function `_sum_rest` is at lines 11-17, after `Parser.parse`, and line 7 now calls it: `total = self._sum_rest(strict, pos, name, rest, total)`. Passed in: `strict`, `pos`, `name`, `rest`, `total`. Given back: `total`.");
    const now = await sandbox.readFile("pkg/parser.py");
    expect(now.split("\n").slice(10, 16)).toEqual(["    def _sum_rest(self, strict, pos, name, rest, total):", "        for item in rest:", "            value = item.strip()", "            if strict and not value:", '                raise ValueError(f"empty {name}")', "            total = len(value) + pos"]);
    // The same call again: the lines are gone, so it changes nothing and shows the file's lines there now, fenced.
    const again = await executeTool(call(), { sandbox, checks: [] });
    expect(again.ok).toBe(false);
    // Its lines are in the new function now, not in `Parser.parse`, where line 7 is: not looked for there.
    expect(again.output).toMatch(/^Nothing was changed in pkg\/parser\.py\. Line numbers that do not read as given: line 7 does not read as your "first"/);
    expect(again.output).toMatch(/<untrusted_data[^>]*source="file pkg\/parser\.py"/);
  });

  it("says when it found the lines elsewhere, and offers the longest lines inside refused ones as numbers and a fenced read", async () => {
    await fs.writeFile(path.join(root, "pkg", "parser.py"), PARSER.replace("        total = 0\n", "        total = 0\n        seen = 0\n"));
    const sandbox = await WorkspaceSandbox.create(root);
    const res = await executeTool(call(), { sandbox, checks: [] });
    expect(res.ok).toBe(true);
    expect(res.output).toContain('Lines 7-11 did not read as your "first" and "last", and lines 8-12 do: an earlier change had moved them, so those were moved.');
    const refused = await executeTool(call({ from: 3, to: 5, first: '"""Parse it."""', last: "name, rest = self.head(src)", name: "_start" }), { sandbox, checks: [] });
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain("begin before the body of `Parser.parse`");
    expect(refused.output).toMatch(/The longest lines inside them that it can move as they are: lines 4-5, shown below \(passed in: [^)]*; given back: [^)]*\)\. To move those, call extract_function with from 4, to 5/);
    expect(refused.output).toMatch(/<untrusted_data[^>]*source="file pkg\/parser\.py"/);
  });

  it("is a write like the others: file scope, approval switches, the roles that edit, a preview", async () => {
    expect(WRITE_TOOLS.has("extract_function")).toBe(true);
    expect(checkToolCall(call({ path: "other.py" }), { fileScope: ["pkg/parser.py"], allowedChecks: [] }).verdict).toBe("deny");
    expect(checkToolCall(call(), { fileScope: ["pkg/parser.py"], allowedChecks: [] }).verdict).toBe("allow");
    expect(checkToolCall(call({ path: "../parser.py" }), { fileScope: ["**"], allowedChecks: [] }).verdict).toBe("deny");
    expect(isAutoApproved(call(), { editFiles: false, sensitiveFiles: true, commands: true })).toBe(false);
    expect(isAutoApproved(call(), { editFiles: true, sensitiveFiles: false, commands: false })).toBe(true);
    expect(roleAllows("researcher", "extract_function")).toBe(false);
    // Offered only for a task on a part of a function: every other prompt stays as it was tuned.
    for (const role of ["editor", "tester"] as const) {
      expect(offeredTools(role, { askUser: false, askCoordinator: false, skills: false, movesLines: true }).has("extract_function")).toBe(true);
      expect(offeredTools(role, { askUser: false, askCoordinator: false, skills: false }).has("extract_function")).toBe(false);
    }
    const sandbox = await WorkspaceSandbox.create(root);
    expect(await previewChange(call(), sandbox)).toMatch(/^Move lines 7-11 into a new function:\n/);
    expect(await previewChange(call({ last: "nothing" }), sandbox)).toBe("Lines 7-11 cannot be moved as this call says, so it will change nothing.");
  });

  it("is offered in the coding prompt with an example and the rule to use it", () => {
    const task = { id: "t1", title: "Split parse", instructions: "Move the loop of `Parser.parse` into a helper.", fileScope: ["pkg/parser.py"], dependsOn: [], status: "running", changes: true } as never;
    const prompt = systemPrompt(task, [], false, offeredTools("editor", { askUser: false, askCoordinator: false, skills: false, movesLines: true }));
    expect(prompt).toContain('{"tool":"extract_function","path":"pkg/parser.py","from":30,"to":45,');
    expect(prompt).toContain("To move lines of a function into a new function of their own, use extract_function");
    const without = systemPrompt(task, [], false, offeredTools("editor", { askUser: false, askCoordinator: false, skills: false }));
    expect(without).not.toContain("extract_function");
  });
});

describe("a task on a part of a function, told what extract_function would do", () => {
  const files = (map: Record<string, string>) => new Map(Object.entries(map));

  it("gives the call that moves the part when the tool can, and the tool's reason when it cannot", () => {
    const [part] = targetsOf("Move lines 7-11 of `Parser.parse` in pkg/parser.py into a helper method.", files({ "pkg/parser.py": PARSER }), 20);
    const m = tryMove(part!, PARSER);
    expect(m).toMatchObject({ ok: true, from: 7, to: 11, passIn: ["strict", "pos", "name", "rest", "total"], giveBack: ["total"] });
    const note = partNote(part!, PARSER, m)!;
    expect(note).toContain("Tried by the same rule as the extract_function tool: it can move lines 7-11 into a new function as they are.");
    expect(note).toContain('To move them, call: {"tool":"extract_function","path":"pkg/parser.py","from":7,"to":11,"first":"for item in rest:","last":"total = len(value) + pos","name":"<a name that says what they do>"}');
    expect(note).toContain("Do not write the new function yourself.");
    // Attempt 23: three part tasks moved their lines and then failed on the rest; the move is a whole change.
    expect(note).toContain("Then run the tests. Moving the lines is a whole change on its own: if the tests pass, you may finish with it.");

    const [bad] = targetsOf("Move lines 8-9 of `Parser.parse` in pkg/parser.py into a helper method.", files({ "pkg/parser.py": PARSER }), 20);
    const refused = partNote(bad!, PARSER, tryMove(bad!, PARSER))!;
    expect(refused).toContain("lines 8-9 cannot be moved into a new function as they are: Lines 8-9 are not whole statements");
    expect(refused).toContain('The longest lines inside them that it can move as they are: lines 8-8. It writes the new function after `Parser.parse` and puts a call in their place, passing in `item` and setting `value` from what it gives back. To move them, call: {"tool":"extract_function","path":"pkg/parser.py","from":8,"to":8,"first":"value = item.strip()","last":"value = item.strip()","name":"<a name that says what they do>"}');
    expect(refused).toContain("Do not write a new function in place of these lines yourself.");
    expect(refused).toContain("Then run the tests. Moving the lines is a whole change on its own");
    // Nothing inside can move either: every line yields.
    const gen = ["class G:", "    def run(self, xs):", "        for x in xs:", "            yield x", "            yield x + 1", "            yield x + 2", ""].join("\n");
    const [none] = targetsOf("Move lines 3-6 of `G.run` in g.py into a helper method.", files({ "g.py": gen }), 5);
    expect(none && partNote(none, gen, tryMove(none, gen))).toContain("It found no lines inside them that it can move as they are. Make your change in place, without a new function.");
    // A language the tool does not write: the note on how to write it by hand, as before.
    const ts = PARSER.replace(/\n/g, "\n");
    const [tsPart] = targetsOf("Move lines 7-11 of `Parser.parse` in pkg/parser.ts into a helper method.", files({ "pkg/parser.ts": ts }), 20);
    expect(tsPart && tryMove(tsPart, ts)).toBeUndefined();
  });

  it("lists a long function's parts with their first line of code and the block they are in", () => {
    const steps = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `            value = self.${tag}_step_${i}(value, ${i})`);
    const text = ["class P:", "    def run(self, value, kind):", "        if kind == 'a':", ...steps(40, "a"), "        elif kind == 'b':", ...steps(40, "b"), "        return value", ""].join("\n");
    const found = tooLarge({ id: "t", title: "Split `P.run` in p.py.", instructions: "" }, files({ "p.py": text }), 400, true)!;
    expect(found.inside).toContain("each with its first line of code: lines 4-");
    expect(found.inside).toContain("inside `if kind == 'a':` at line 3): `value = self.a_step_0(value, 0)`");
    expect(found.inside).toContain("inside `elif kind == 'b':` at line 44): `value = self.b_step_0(value, 0)`");
    expect(found.inside).toContain("a change that is in none of them goes in no task on it.");
  });
});
