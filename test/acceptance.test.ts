import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCheck } from "../src/checks/runner";
import {
  acceptanceNote,
  acceptanceRun,
  buildAcceptanceMessages,
  checkedProposals,
  checkMentions,
  checksForTask,
  doneWhenLines,
  fenced,
  partsLeftOut,
  passes,
  Proposal,
  ProposalContext,
  quotedPieces,
  raisedIn,
  scriptFile,
  unmetNote,
  unmetWhy,
  uselessBefore,
  withLineBreaks,
} from "../src/coordinator/acceptance";
import { AcceptanceCheck } from "../src/state/types";

const WORDS = "Add slugify(title) to src/text.js: slugify('Hello World') is 'hello-world'. Print the slug in src/cli.js, so it prints hello-world.";
const ctx: ProposalContext = { words: WORDS, files: ["package.json", "src/text.js", "src/cli.js", "test.js", "calc.py"], planned: ["src/slug.js"], commands: ["npm test"] };
const script = (code: string, extra: Partial<Proposal> = {}): Proposal => ({ what: "slugify works", kind: "script", language: "javascript", code, command: "", prints: "", ...extra });
const command = (line: string, prints = "", what = "the program prints the slug"): Proposal => ({ what, kind: "command", language: "", code: "", command: line, prints });
const GOOD = "const assert = require('assert');\nconst { slugify } = require('./src/text');\nassert.strictEqual(slugify('Hello World'), 'hello-world');";

describe("which proposed checks are worth running", () => {
  it("keeps a script that loads the project's files and a command with text from the user's words", () => {
    const { checks, dropped } = checkedProposals([script(GOOD), command("node src/cli.js", "hello-world")], ctx);
    expect(dropped).toEqual([]);
    expect(checks).toEqual([
      { id: 1, what: "slugify works", command: "node .agentic-check-1.cjs", script: { file: ".agentic-check-1.cjs", code: `${GOOD}\n` }, files: ["src/text.js"] },
      { id: 2, what: "the program prints the slug", command: "node src/cli.js", prints: "hello-world", files: ["src/cli.js"] },
    ]);
  });

  it("gives an ES module script its own ending, and a file the plan creates counts as the project's", () => {
    const code = "import assert from 'node:assert';\nimport { slug } from './src/slug.js';\nassert.equal(slug('A b'), 'a-b');";
    const { checks } = checkedProposals([script(code)], ctx);
    expect(checks[0]).toMatchObject({ command: "node .agentic-check-1.mjs", script: { file: ".agentic-check-1.mjs" }, files: ["src/slug.js"] });
    expect(scriptFile(2, "python", "import calc")).toBe(".agentic-check-2.py");
  });

  it("reads a script whose line breaks arrived escaped twice as it was meant (run 45, python-project)", () => {
    // Exactly as the model sent all three checks: one line, with a backslash and an "n" where the line break belongs.
    const sent = "import calc\\nassert calc.mean([1, 2, 3]) == 2.0";
    expect(sent).not.toContain("\n");
    const { checks, dropped, restored } = checkedProposals([script(sent, { language: "python", what: "mean([1, 2, 3]) returns 2.0" }), script(GOOD)], ctx);
    expect(dropped).toEqual([]);
    expect(checks[0]).toMatchObject({ command: "python3 .agentic-check-1.py", script: { code: "import calc\nassert calc.mean([1, 2, 3]) == 2.0\n" }, files: ["calc.py"] });
    // Named for the log, so a run shows how often it happens. A script that came right is not.
    expect(restored).toEqual(["mean([1, 2, 3]) returns 2.0"]);
    expect(checks[1]!.script!.code).toBe(`${GOOD}\n`);
    // Quotes and tabs escaped once too often come back with the line breaks.
    expect(withLineBreaks(String.raw`const assert = require(\"assert\");\nconst { slugify } = require(\"./src/text\");\n\tassert.strictEqual(slugify(\"A B\"), \"a-b\");`)).toBe(
      'const assert = require("assert");\nconst { slugify } = require("./src/text");\n\tassert.strictEqual(slugify("A B"), "a-b");',
    );
  });

  it("leaves a script alone when its line breaks are real, or when its only backslash-n is inside a string", () => {
    const real = "from calc import add\nassert add(1, 2) == 3, 'a\\nb'";
    expect(withLineBreaks(real)).toBe(real);
    const oneLine = "const assert = require('assert'); assert.strictEqual(require('./src/text').lines(), 'a\\nb');";
    expect(withLineBreaks(oneLine)).toBe(oneLine);
    expect(checkedProposals([script(oneLine)], ctx).restored).toEqual([]);
    expect(withLineBreaks("assert True")).toBe("assert True");
  });

  it("writes a Python script for python3, or python on Windows", () => {
    const code = "from calc import add\nassert add(2, 3) == 5";
    expect(checkedProposals([script(code, { language: "python" })], ctx).checks[0]).toMatchObject({ command: "python3 .agentic-check-1.py", files: ["calc.py"] });
    expect(checkedProposals([script(code, { language: "python" })], { ...ctx, platform: "win32" }).checks[0]!.command).toBe("python .agentic-check-1.py");
    // The language left out, as a small model does: read from the code.
    expect(checkedProposals([script(code, { language: "" })], ctx).checks[0]!.command).toBe("python3 .agentic-check-1.py");
  });

  it("drops a script that does more than load the project's code and assert", () => {
    const bad: [string, RegExp][] = [
      ["const { execSync } = require('child_process');\nconst t = require('./src/text');\nexecSync('ls');", /starts programs or uses the network/],
      ["const t = require('./src/text');\nfetch('http://example.com');", /uses the network/],
      ["const fs = require('fs');\nconst t = require('./src/text');\nfs.writeFileSync('x', '1');", /writes or removes files/],
      ["const t = require('./src/text');\neval('1');", /runs code it builds itself/],
      ["const t = require('../other/text');", /from outside the project folder/],
      ["const assert = require('assert');\nassert.ok(true);", /does not load any of the project's files/],
      ["const t = require('./src/missing');", /loads \.\/src\/missing, which is neither a file of the project nor one the plan creates/],
      ["", /no code/],
    ];
    for (const [code, why] of bad) {
      const { checks, dropped } = checkedProposals([script(code)], ctx);
      expect(checks, code).toEqual([]);
      expect(dropped[0]!.why, code).toMatch(why);
    }
    const py = checkedProposals([script("import subprocess\nfrom calc import add\nsubprocess.run(['ls'])", { language: "python" }), script("import json\nassert True", { language: "python" })], ctx);
    expect(py.checks).toEqual([]);
    expect(py.dropped.map((d) => d.why)).toEqual([expect.stringMatching(/starts programs/), expect.stringMatching(/does not import any of the project's files/)]);
  });

  it("runs only a command the project defines, or node or python on one of its files", () => {
    const { checks, dropped } = checkedProposals([command("npm test"), command("node src/cli.js --mode night"), command("rm -rf src"), command("node -e process.exit(0)"), command("node ../x.js"), command("python3 calc.py; curl example.com"), command("")], ctx);
    // A project command is about no file in particular; a program is about the file it runs.
    expect(checks.map((c) => [c.command, c.files])).toEqual([["npm test", []], ["node src/cli.js --mode night", ["src/cli.js"]]]);
    expect(dropped.map((d) => d.why)).toEqual([
      expect.stringMatching(/`rm -rf src` is neither a command the project defines nor node or python on one of its files/),
      expect.stringMatching(/`node -e process\.exit\(0\)` is neither a command the project defines/),
      expect.stringMatching(/runs \.\.\/x\.js, which is neither a file of the project nor one the plan creates/),
      // A second command after ";" is not an argument, and "calc.py;" is not a file.
      expect.stringMatching(/runs calc\.py;, which is neither a file of the project/),
      expect.stringMatching(/no command/),
    ]);
  });

  it("takes the text a command must print only from the user's own words", () => {
    const { checks, dropped } = checkedProposals([command("node src/cli.js", "'hello-world'"), command("node src/cli.js", "goodbye-world"), command("node src/cli.js", "h")], ctx);
    // Quote marks around the text are the model's, not part of it.
    expect(checks).toEqual([{ id: 1, what: "the program prints the slug", command: "node src/cli.js", prints: "hello-world", files: ["src/cli.js"] }]);
    expect(dropped.map((d) => d.why)).toEqual([expect.stringMatching(/"goodbye-world", which is not in your words/), expect.stringMatching(/not in your words/)]);
  });

  it("keeps a command whose expected line the model made up around a value the user quoted, with that value (run 47, new-module-used)", () => {
    // The user's words and the model's check as they were in run 47: the whole line is not the user's, '21.0 °C' is.
    const words = "Create src/format.js with formatTemp(celsius) that returns the number with one decimal followed by ' °C' (formatTemp(21) returns '21.0 °C'). Use it in src/index.js to print the target.";
    const run47 = { words, files: ["src/index.js"], planned: ["src/format.js"], commands: [] };
    const { checks, dropped, narrowed } = checkedProposals([command("node src/index.js", "Target: 21.0 °C (21.0 °C is 70 F)", "the target is printed with formatTemp")], run47);
    // The longest piece the user quoted that the line contains, not the shorter ' °C'.
    expect(checks).toEqual([{ id: 1, what: "the target is printed with formatTemp", command: "node src/index.js", prints: "21.0 °C", files: ["src/index.js"] }]);
    expect(dropped).toEqual([]);
    expect(narrowed).toEqual(["the target is printed with formatTemp"]);
    // A line with nothing the user quoted in it is still not used, and neither is one whose only match is unquoted.
    const none = checkedProposals([command("node src/index.js", "Target: 21 C"), command("node src/index.js", "the target, with one decimal")], run47);
    expect(none.checks).toEqual([]);
    expect(none.narrowed).toEqual([]);
    expect(none.dropped.map((d) => d.why)).toEqual([expect.stringMatching(/"Target: 21 C", which is not in your words/), expect.stringMatching(/not in your words/)]);
    // Text that is in the user's words as it stands is kept whole, and is not counted as narrowed.
    expect(checkedProposals([command("node src/index.js", "21.0 °C")], run47)).toMatchObject({ checks: [{ prints: "21.0 °C" }], narrowed: [] });
  });

  it("finds what the user's words quote, in any quote marks, and no apostrophe inside a word", () => {
    expect(quotedPieces("It's the user's file: print 'Total: 5' and \"done\", then `npm test`, “Klar” and ‘ok då’.")).toEqual(["Total: 5", "done", "npm test", "Klar", "ok då"]);
    // One or two characters between quote marks say too little to be what a program must print.
    expect(quotedPieces("Use 'x' and 'ab' as names, and print ' °C' after it.")).toEqual([]);
    expect(quotedPieces("Nothing is quoted here, it's all prose.")).toEqual([]);
    expect(quotedPieces("Print 'A' and 'A' again, then 'ABC' and 'ABC'.")).toEqual(["ABC"]);
  });

  it("counts every check that could not be used as a part left out, except one that was only there twice", () => {
    const { dropped } = checkedProposals([script(GOOD), script(`${GOOD}  `), command("npm test"), command("npm  test"), command("node src/cli.js", "goodbye-world", "the program says goodbye"), command("rm -rf src", "", "the folder is gone")], ctx);
    expect(dropped.map((d) => d.why)).toEqual(["the same script twice", "the same command twice", expect.stringMatching(/not in your words/), expect.any(String)]);
    expect(partsLeftOut(dropped).map((d) => d.what)).toEqual(["the program says goodbye", "the folder is gone"]);
    expect(partsLeftOut([])).toEqual([]);
  });

  it("keeps at most three, and none twice", () => {
    const other = (n: number) => script(`${GOOD}\nassert.ok(${n});`, { what: `check ${n}` });
    const { checks, dropped } = checkedProposals([script(GOOD), script(`${GOOD}  `), command("npm test"), command("npm  test"), other(1), other(2)], ctx);
    expect(checks.map((c) => c.id)).toEqual([1, 2, 3]);
    expect(dropped.map((d) => d.why)).toEqual(["the same script twice", "the same command twice", "more than 3 checks"]);
  });
});

describe("a check's run", () => {
  it("passes when it ran to the end and printed what it must", () => {
    const ok = { passed: true, output: "The slug is hello - world\n" };
    expect(passes({}, ok)).toBe(true);
    // Spacing is not compared: a small model's "prints" and a program's output differ in it.
    expect(passes({ prints: "hello-world" }, ok)).toBe(true);
    expect(passes({ prints: "goodbye" }, ok)).toBe(false);
    expect(passes({}, { passed: false, output: "" })).toBe(false);
    expect(passes({}, { passed: true, skipped: true, output: "" })).toBe(false);
    expect(passes({}, { passed: false, timedOut: true, output: "" })).toBe(false);
  });

  it("finds the file an uncaught error was raised in", () => {
    expect(raisedIn("/tmp/copy/.agentic-check-1.cjs:3\nasert.ok(1);\n^\n\nReferenceError: asert is not defined")).toBe("/tmp/copy/.agentic-check-1.cjs");
    expect(raisedIn('Traceback (most recent call last):\n  File "/tmp/copy/.agentic-check-1.py", line 1, in <module>\n    from calc import add\n  File "/tmp/copy/calc.py", line 3\n    def\nSyntaxError: invalid syntax')).toBe("/tmp/copy/calc.py");
    expect(raisedIn("FAIL one\n1 failed")).toBeUndefined();
  });

  it("says in one line why a check does not pass", () => {
    const check: AcceptanceCheck = { id: 1, what: "w", command: "node src/cli.js", prints: "hello-world", files: ["src/cli.js"], before: "" };
    const printed = acceptanceRun(check, { passed: true, output: "Hello World\n" });
    expect(printed).toMatchObject({ passed: false, files: ["src/cli.js"], output: 'Hello World\n[The output does not contain "hello-world"]' });
    expect(unmetWhy(printed)).toBe('its output does not contain "hello-world"');
    const threw = acceptanceRun({ ...check, prints: undefined }, { passed: false, output: "node:assert:126\n  throw new AssertionError(obj);\n\nAssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n'Hello-World' !== 'hello-world'\n\n    at Object.<anonymous>" });
    expect(unmetWhy(threw)).toBe("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 'Hello-World' !== 'hello-world'");
    // Later Node versions print the two values as a diff.
    const diff = acceptanceRun({ ...check, prints: undefined }, { passed: false, output: "node:assert:126\n  throw new AssertionError(obj);\n  ^\n\nAssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n+ actual - expected\n\n+ 'Hello-World'\n- 'hello-world'\n\n    at Object.<anonymous> (/tmp/copy/.agentic-check-1.cjs:3:8)\n    at Module._compile (node:internal/modules/cjs/loader:1781:14)\n\nNode.js v22.1.0" }, "/tmp/copy");
    expect(unmetWhy(diff)).toBe("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: actual 'Hello-World', expected 'hello-world'");
    // Node's own frames are left out, and the copy's folder is taken out of the paths.
    expect(diff.output).toMatch(/at Object\.<anonymous> \(\.agentic-check-1\.cjs:3:8\)$/);
    expect(diff.output).not.toMatch(/node:internal|Node\.js v/);
    expect(unmetWhy({ output: "TypeError: slugify is not a function\n    at Object.<anonymous> (.agentic-check-1.cjs:3:8)" })).toBe("TypeError: slugify is not a function");
    expect(unmetWhy(acceptanceRun(check, { passed: false, timedOut: true, output: "" }))).toBe("it did not end within 120 seconds");
    expect(unmetWhy({ output: "(no output)" })).toBe("(no output)");
  });
});

describe("a check on the project before the work (real runs)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "accept-"));
    await mkdir(path.join(dir, "src"));
    await writeFile(path.join(dir, "src", "text.js"), "function upper(s) {\n  return s.toUpperCase();\n}\nmodule.exports = { upper };\n");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** Writes the script the way a copy of the project gets it, runs it, and says why it is no use (or undefined). */
  async function before(code: string): Promise<{ why: string | undefined; output: string }> {
    const { checks } = checkedProposals([script(code)], { words: WORDS, files: ["src/text.js"], planned: ["src/slug.js"], commands: [] });
    const check = checks[0]!;
    await writeFile(path.join(dir, check.script!.file), check.script!.code);
    const result = await runCheck({ name: "done-when 1", command: check.command }, dir);
    return { why: uselessBefore(check, result), output: result.output };
  }

  it("keeps a check that fails for something the work adds", async () => {
    // A function that does not exist yet, a file that does not exist yet, a value that is wrong now.
    expect((await before(GOOD)).why).toBeUndefined();
    expect((await before("const assert = require('assert');\nconst { slug } = require('./src/slug');\nassert.strictEqual(slug('A b'), 'a-b');")).why).toBeUndefined();
    expect((await before("const assert = require('assert');\nconst { upper } = require('./src/text');\nassert.strictEqual(upper('a'), 'a!');")).why).toBeUndefined();
    // A name the module does not export yet, taken with import: Node reports it as a SyntaxError, and it is still the work's to add.
    const named = await before("import assert from 'node:assert';\nimport { slugify } from './src/text.js';\nassert.equal(slugify('Hello World'), 'hello-world');");
    expect(named.output).toMatch(/slugify/);
    expect(named.why).toBeUndefined();
  });

  it("drops a check that passes already, or that fails because of its own code", async () => {
    expect((await before("const assert = require('assert');\nconst { upper } = require('./src/text');\nassert.strictEqual(upper('a'), 'A');")).why).toMatch(/already passes on the project as it is/);
    expect((await before("const assert = require('assert');\nconst { upper } = require('./src/text');\nassert.strictEqual(upper('a'), 'A'));")).why).toBe("its own code does not parse");
    expect((await before("const { upper } = require('./src/text');\nasert.strictEqual(upper('a'), 'B');")).why).toBe("it uses a name it never defines");
  });

  it("drops a check that did not really run", () => {
    const check = { script: { file: ".agentic-check-1.cjs", code: "" } };
    expect(uselessBefore(check, { passed: false, notFound: true, output: "" })).toMatch(/not installed/);
    expect(uselessBefore(check, { passed: true, skipped: true, output: "" })).toMatch(/not allowed to run/);
    expect(uselessBefore(check, { passed: false, timedOut: true, output: "" })).toMatch(/did not end in time/);
    expect(uselessBefore(check, { passed: false, output: "Error [ERR_REQUIRE_ESM]: require() of ES Module /p/src/text.js from /p/.agentic-check-1.cjs not supported." })).toMatch(/the wrong way for this project/);
    // A command check that fails is kept whatever it printed: the project's own program decides.
    expect(uselessBefore({}, { passed: false, output: "ReferenceError: x is not defined" })).toBeUndefined();
  });
});

describe("whose exit condition a check is", () => {
  const one: AcceptanceCheck = { id: 1, what: "slugify works", command: "node .agentic-check-1.cjs", script: { file: ".agentic-check-1.cjs", code: GOOD }, files: ["src/text.js"], before: "TypeError: slugify is not a function" };
  const two: AcceptanceCheck = { id: 2, what: "prints the slug", command: "node src/cli.js", prints: "hello-world", files: ["src/cli.js"], before: "Hello World" };
  const both: AcceptanceCheck = { id: 3, what: "the cli uses slugify", command: "node .agentic-check-3.cjs", script: { file: ".agentic-check-3.cjs", code: "const t = require('./src/text');\nconst c = require('./src/cli.js');" }, files: ["src/text.js", "src/cli.js"], before: "" };
  const text = { id: "text", fileScope: ["src/text.js"], dependsOn: [] };
  const cli = { id: "cli", fileScope: ["src/cli.js"], dependsOn: ["text"] };

  it("knows which of a task's files a check is about, by name or by pattern", () => {
    expect(checkMentions(one, "src/text.js")).toBe(true);
    expect(checkMentions(one, "./src/text.js")).toBe(true);
    expect(checkMentions(one, "src/texts.js")).toBe(false);
    expect(checkMentions(one, "text.js")).toBe(false);
    expect(checkMentions(one, "src/cli.js")).toBe(false);
    expect(checkMentions(two, "src/cli.js")).toBe(true);
    expect(checkMentions(two, "src/**")).toBe(true);
    expect(checkMentions(two, "test/**")).toBe(false);
    expect(checkMentions({ files: [] }, "src/**")).toBe(false);
  });

  it("gives the only task every check, and each of several tasks the checks about its files", () => {
    expect(checksForTask([one, two], text, [text])).toEqual([one, two]);
    expect(checksForTask([one, two, both], text, [text, cli])).toEqual([one]);
    // A check about the files of two tasks is the one's that runs after the other.
    expect(checksForTask([one, two, both], cli, [text, cli])).toEqual([two, both]);
    // Side by side, it is nobody's: verification runs it on all drafts together.
    const beside = { ...cli, dependsOn: [] };
    expect(checksForTask([both], beside, [text, beside])).toEqual([]);
    expect(checksForTask([both], text, [text, beside])).toEqual([]);
    // A task that has ended does not count: the fix-up for its file takes over the check, and the last task left
    // of several does not get the checks about the files of those that ended.
    const fix = { id: "fix1-text", fileScope: ["src/text.js"], dependsOn: [] };
    expect(checksForTask([one, two], fix, [fix], 3)).toEqual([one]);
    expect(checksForTask([one, two], cli, [cli], 2)).toEqual([two]);
    // A task about other files has none.
    expect(checksForTask([one, two], { id: "docs", fileScope: ["README.md"], dependsOn: [] }, [text, { id: "docs", fileScope: ["README.md"], dependsOn: [] }])).toEqual([]);
  });

  it("shows a sub-agent its checks fenced, and what still fails with the output", () => {
    const note = acceptanceNote([one, two]);
    expect(note).toMatch(/^Done when: these checks pass\./);
    expect(note).toMatch(/<untrusted_data source="check 1">\nslugify works\n\$ node \.agentic-check-1\.cjs\n--- \.agentic-check-1\.cjs\nconst assert = require\('assert'\);/);
    expect(note).toMatch(/<untrusted_data source="check 2">\nprints the slug\n\$ node src\/cli\.js\nIts output must contain: hello-world/);
    expect(note).toMatch(/never change a check's file or a test/);
    expect(acceptanceNote([])).toBe("");
    const unmet = unmetNote([{ check: one, output: "AssertionError: 'Hello-World' !== 'hello-world'" }], 0);
    expect(unmet).toMatch(/^Your work is not done: a check written from the user's request still fails on your drafts\./);
    expect(unmet).toMatch(/<untrusted_data source="check 1: its output on your drafts">[\s\S]*AssertionError: 'Hello-World' !== 'hello-world'/);
    expect(unmet).toMatch(/this is the last time the checks are run for you/);
    expect(unmetNote([{ check: one, output: "" }, { check: two, output: "" }], 1)).toMatch(/2 checks written from the user's request still fail[\s\S]*\(no output\)/);
  });

  it("lists the checks for the user by their own numbers, and fences code so it cannot close the block", () => {
    expect(doneWhenLines([one, both, two])).toEqual(["- Check 1: slugify works (`node .agentic-check-1.cjs`)", "- Check 3: the cli uses slugify (`node .agentic-check-3.cjs`)", '- Check 2: prints the slug (`node src/cli.js`, must print "hello-world")']);
    expect(fenced("a = 1\n")).toBe("```\na = 1\n```");
    expect(fenced("x = `a`;\n```\nmore")).toBe("````\nx = `a`;\n```\nmore\n````");
  });
});

describe("the prompt that writes the checks", () => {
  it("keeps the user's words plain and fences everything from the project or a model", () => {
    const [system, user] = buildAcceptanceMessages({ words: WORDS, fileTree: "src/\n  text.js", moduleStyle: "commonjs", commands: ["npm test"], namedFiles: "--- src/text.js\nmodule.exports = {};", planned: ["src/text.js"] });
    expect(system!.content).toMatch(/FAILS on the project as it is now and PASSES once the request is done/);
    expect(user!.content).toMatch(/^The user's request:\nAdd slugify\(title\)/);
    expect(user!.content).toMatch(/load them with require, never import/);
    for (const source of ["the project's file list", "the planned files", "the project's commands", "the files the request names"]) expect(user!.content).toContain(`<untrusted_data source="${source}">`);
    expect(buildAcceptanceMessages({ words: WORDS, moduleStyle: "module", commands: [], planned: [] })[1]!.content).toMatch(/load them with import \(with the file's \.js ending\), never require/);
  });
});
