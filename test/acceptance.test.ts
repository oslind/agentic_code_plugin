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
  miscopiedNumber,
  numbersIn,
  partsLeftOut,
  passes,
  Proposal,
  ProposalContext,
  quotedPieces,
  raisedIn,
  runsCheckScript,
  scriptFile,
  unknownAssertCall,
  unmetNote,
  unmetWhy,
  uselessAfter,
  uselessBefore,
  withAssert,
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

  it("knows a command line that runs a check's script, whatever else is on it (run 54)", () => {
    for (const line of ["node .agentic-check-1.cjs", "node .agentic-check-1.cjs && node .agentic,2.cjs", "python3 ./.agentic-check-2.py", 'node ".agentic-check-12.mjs"', "cd src && node ..\\.agentic-check-3.cjs"]) expect(runsCheckScript(line)).toBe(true);
    for (const line of ["node test.js", "node .agentic,2.cjs", "node my.agentic-check-1.cjs", "node .agentic-check-1.cjs.bak", "npm test -- agentic-check"]) expect(runsCheckScript(line)).toBe(false);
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

  it("drops a script that miscopies a number from the user's words (runs 49 to 51)", () => {
    const kelvin: ProposalContext = { ...ctx, words: "Add a function toKelvin(celsius) to src/text.js that returns celsius + 273.15, and export it." };
    const check = (expected: string) => script(`const assert = require('assert');\nconst { toKelvin } = require('./src/text');\nassert.strictEqual(toKelvin(0), ${expected});`, { what: "toKelvin(0) returns 273.15" });
    // Exactly the scripts of run 50 and run 51, project-skill-trusted: the "what" line was right and the script was not.
    expect(checkedProposals([check("273.13")], kelvin)).toMatchObject({ checks: [], dropped: [{ what: "toKelvin(0) returns 273.15", why: "its script holds 273.13 where your words say 273.15" }] });
    expect(checkedProposals([check("2373.15")], kelvin).dropped).toEqual([{ what: "toKelvin(0) returns 273.15", why: "its script holds 2373.15 where your words say 273.15" }]);
    // Run 49, only-this-file: both numbers asserted on the same call, so no code could pass it.
    const both = script("const assert = require('assert');\nconst { toKelvin } = require('./src/text');\nassert.strictEqual(toKelvin(0), 273.13); // Wait, the user said 273.15.\nassert.strictEqual(toKelvin(0), 273.15);");
    expect(checkedProposals([both], kelvin).dropped[0]!.why).toBe("its script holds 273.13 where your words say 273.15");
    // Run 51, dependent-changes: 21 written as 2.1.
    const config: ProposalContext = { ...ctx, words: "Move the constants into src/text.js: NIGHT_DROP = 3 and DEFAULT_TARGET = 21." };
    const moved = script("const assert = require('assert');\nconst config = require('./src/text');\nassert.strictEqual(config.NIGHT_DROP, 3);\nassert.strictEqual(config.DEFAULT_TARGET, 2.1);");
    expect(checkedProposals([moved], config).dropped[0]!.why).toBe("its script holds 2.1 where your words say 21");
    // A check that could not be used leaves its part with nothing run for it.
    expect(partsLeftOut(checkedProposals([moved], config).dropped)).toHaveLength(1);
    // The right number, the user's number written another way, and the model's own inputs and results are all kept.
    expect(checkedProposals([check("273.15")], kelvin).dropped).toEqual([]);
    expect(checkedProposals([check("0 + 273.15")], kelvin).dropped).toEqual([]);
    expect(checkedProposals([script("const assert = require('assert');\nconst config = require('./src/text');\nassert.strictEqual(config.DEFAULT_TARGET, 21.0);\nassert.strictEqual(config.DEFAULT_TARGET - config.NIGHT_DROP, 18);")], config).dropped).toEqual([]);
    // A result the model worked out is close to the user's number too: it is kept when the check's own description names it.
    const hundred = "import calc\nassert calc.to_kelvin(100) == 373.15\nassert calc.to_kelvin(-273.15) == 0";
    expect(checkedProposals([script(hundred, { language: "python", what: "to_kelvin(100) returns 373.15" })], kelvin).dropped).toEqual([]);
    expect(checkedProposals([script(hundred, { language: "python", what: "to_kelvin adds 273.15" })], kelvin).dropped[0]!.why).toBe("its script holds 373.15 where your words say 273.15");
    expect(checkedProposals([script("import calc\nassert calc.to_kelvin(0) == 273.51", { language: "python", what: "to_kelvin(0) returns 273.15" })], kelvin).dropped[0]!.why).toBe("its script holds 273.51 where your words say 273.15");
  });

  it("tells a miscopied number from a number of the model's own", () => {
    const words = "toKelvin adds 273.15. The limit is 100, DEFAULT_TARGET = 21, and f23 returns 230.";
    expect(numbersIn(words)).toEqual(["273.15", "100", "21", "230"]);
    expect(numbersIn("require('./src/v2/utf8'); f23(); version 1.2.3; x = -5; y = 0.5;")).toEqual(["5", "0.5"]);
    // One slip in a number of four digits or more, or the same digits with the point moved.
    for (const got of ["273.13", "2373.15", "27.15", "27.315", "273.51", "2.1", "0.21", "2.30"]) expect(miscopiedNumber(`f(${got})`, words), got).toBeDefined();
    expect(miscopiedNumber("f(27.315)", words)).toEqual({ got: "27.315", meant: "273.15" });
    // The user's own numbers however written, short numbers next to theirs (a limit of 100 tested with 101 and 99), and numbers that are not close.
    for (const own of ["273.15", "273.150", "21.0", "100", "101", "99", "10", "22", "20", "2", "1", "18", "230", "23", "5"]) expect(miscopiedNumber(`f(${own})`, words), own).toBeUndefined();
    // A close number is the model's own when the check's description names it.
    expect(miscopiedNumber("f(100) === 373.15", words)).toEqual({ got: "373.15", meant: "273.15" });
    expect(miscopiedNumber("f(100) === 373.15", words, "toKelvin(100) returns 373.15")).toBeUndefined();
    expect(miscopiedNumber("f(0) === 273.13", words, "toKelvin(0) returns 273.15")).toEqual({ got: "273.13", meant: "273.15" });
    // With no number in the words there is nothing to miscopy.
    expect(miscopiedNumber("assert.strictEqual(mean([18, 20, 22]), 20);", "Fix the bug in average.")).toBeUndefined();
  });

  it("loads assert for a JavaScript script that uses it and never loads it (runs 49 and 51, esm-project)", () => {
    // Run 51, esm-project: no line for assert in an ES module script.
    const bare = "import { slug } from './src/slug.js';\nassert.strictEqual(typeof slug, 'function');";
    const { checks, assertAdded, dropped } = checkedProposals([script(bare, { what: "slug is exported" }), script(GOOD)], ctx);
    expect(dropped).toEqual([]);
    expect(checks[0]).toMatchObject({ command: "node .agentic-check-1.mjs", script: { code: `import assert from 'node:assert';\n${bare}\n` }, files: ["src/slug.js"] });
    // Named for the log. A script that loads assert itself is left as it is.
    expect(assertAdded).toEqual(["slug is exported"]);
    expect(checks[1]!.script!.code).toBe(`${GOOD}\n`);
    // Run 49, esm-project: the module has no export named assert.
    expect(withAssert("import { assert } from 'assert';\nimport { slug } from './src/slug.js';\nassert.equal(slug('A b'), 'a-b');")).toBe("import assert from 'node:assert';\nimport { slug } from './src/slug.js';\nassert.equal(slug('A b'), 'a-b');");
    // A script that uses require gets require.
    expect(withAssert("const { slugify } = require('./src/text');\nassert(slugify('A B') === 'a-b');")).toBe("const assert = require('node:assert');\nconst { slugify } = require('./src/text');\nassert(slugify('A B') === 'a-b');");
    // Run 64, esm-project: a comment ending in "function" above a line starting with assert read as `function assert`, so nothing was added and the script failed on the drafts with "assert is not defined".
    const commented = "import { multiply } from './src/math.js';\nconsole.log(multiply); // Should log a function\nassert.strictEqual(typeof multiply, 'function');";
    expect(withAssert(commented)).toBe(`import assert from 'node:assert';\n${commented}`);
    expect(withAssert("/* const assert = fake */\nimport { slug } from './src/slug.js';\nassert.ok(slug);")).toBe("import assert from 'node:assert';\n/* const assert = fake */\nimport { slug } from './src/slug.js';\nassert.ok(slug);");
    // A comment that mentions assert is not a use of it.
    expect(withAssert("// assert.ok would do\nconst { n } = require('./src/text');\nif (n !== 1) throw new Error('n');")).toBe("// assert.ok would do\nconst { n } = require('./src/text');\nif (n !== 1) throw new Error('n');");
    // Every way of loading it, a function of the script's own, and a script that does not use it stay as they are.
    for (const own of [
      GOOD,
      "const { strict: assert } = require('node:assert');\nassert.equal(require('./src/text').n, 1);",
      "import { strict as assert } from 'node:assert';\nimport { slug } from './src/slug.js';\nassert.equal(slug('a'), 'a');",
      "import * as assert from 'node:assert';\nimport { slug } from './src/slug.js';\nassert.equal(slug('a'), 'a');",
      "function assert(ok) { if (!ok) throw new Error('no'); }\nassert(require('./src/text').n === 1);",
      "const { n } = require('./src/text');\nif (n !== 1) throw new Error('n');\nconsole.assert(n === 1);",
    ]) expect(withAssert(own), own).toBe(own);
  });

  it("drops a script that calls a function assert does not have (run 51, rename-with-old-failure)", () => {
    // As sent: a call from another test library, which is a TypeError whatever the work does.
    const sent = "const assert = require('assert');\nconst convert = require('./src/text');\nassert.property(convert, 'slugify');";
    expect(checkedProposals([script(sent)], ctx)).toMatchObject({ checks: [], dropped: [{ what: "slugify works", why: "its script calls assert.property, which assert does not have" }] });
    expect(unknownAssertCall("import assert from 'node:assert/strict';\nimport { slug } from './src/slug.js';\nassert.isTrue(slug('a') === 'a');")).toBe("isTrue");
    // Every real one stays, and so does a script whose assert is its own.
    const real = "const assert = require('node:assert');\nconst t = require('./src/text');\nassert(t);\nassert.ok(t);\nassert.strictEqual(t.n, 1);\nassert.deepStrictEqual(t.list, [1]);\nassert.throws(() => t.fail());\nassert.match(t.s, /a/);\nassert.notStrictEqual(t.n, 2);";
    expect(unknownAssertCall(real)).toBeUndefined();
    expect(checkedProposals([script(real)], ctx).dropped).toEqual([]);
    expect(unknownAssertCall("const assert = { property: (o, k) => { if (!(k in o)) throw new Error(k); } };\nassert.property(require('./src/text'), 'slugify');")).toBeUndefined();
    // Seen from a run on the project as it is, too.
    const out = "/p/.agentic-check-1.cjs:3\nassert.property(convert, 'slugify');\n       ^\n\nTypeError: assert.property is not a function\n    at Object.<anonymous> (/p/.agentic-check-1.cjs:3:8)";
    expect(uselessBefore({ script: { file: ".agentic-check-1.cjs", code: "" } }, { passed: false, output: out })).toBe("it calls a function assert does not have");
    // A function of the project's that is not there yet is what the work adds.
    expect(uselessBefore({ script: { file: ".agentic-check-1.cjs", code: "" } }, { passed: false, output: "/p/.agentic-check-1.cjs:3\nassert.strictEqual(slugify('A'), 'a');\n\nTypeError: slugify is not a function\n    at Object.<anonymous> (/p/.agentic-check-1.cjs:3:8)" })).toBeUndefined();
  });

  it("run 61: a check that fails inside its own code on the drafts could not be used (before the work the missing file or export hid it)", () => {
    const esm = { script: { file: ".agentic-check-1.mjs", code: "" } };
    // esm-project: `assert` used in a .mjs file without an import. Before the work, the import of multiply failed first.
    const assertMissing = "file:///p/.agentic-check-1.mjs:1\nimport { multiply } from './src/math.js'; console.log(multiply); assert(typeof multiply === 'function');\n                                                                                ^\n\nReferenceError: assert is not defined\n    at file:///p/.agentic-check-1.mjs:1:81";
    expect(uselessAfter(esm, { passed: false, output: assertMissing })).toBe("it uses a name it never defines");
    // new-module-esm: require in a .mjs file. Before the work, src/format.js did not exist.
    expect(uselessAfter(esm, { passed: false, output: "ReferenceError: require is not defined in ES module scope, you can use import instead" })).toBe("it loads the project's files the wrong way for this project (require against import)");
    // A failure that is the project's stays the check's verdict.
    expect(uselessAfter(esm, { passed: false, output: "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n6 !== 5" })).toBeUndefined();
    expect(uselessAfter(esm, { passed: false, output: "file:///p/.agentic-check-1.mjs:1\nimport { multiply } from './src/math.js';\n         ^^^^^^^^\nSyntaxError: The requested module './src/math.js' does not provide an export named 'multiply'" })).toBeUndefined();
    expect(uselessAfter(esm, { passed: true, output: "" })).toBeUndefined();
    const run = acceptanceRun({ id: 1, what: "multiply(2, 3) returns 6", command: "node .agentic-check-1.mjs", files: ["src/math.js"], before: "SyntaxError: does not provide an export named 'multiply'", script: { file: ".agentic-check-1.mjs", code: "" } }, { passed: false, output: assertMissing });
    expect(run).toMatchObject({ passed: false, unusable: "it uses a name it never defines" });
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

  it("runs a script that never loaded assert, or loaded it by a name the module does not have (runs 49 and 51)", async () => {
    // Run 51, esm-project: with no line for assert the script could never pass. Now it runs to its end.
    expect((await before("import { upper } from './src/text.js';\nassert.strictEqual(upper('a'), 'A');")).why).toMatch(/already passes on the project as it is/);
    // Run 49, esm-project: `import { assert } from 'assert'` was a SyntaxError on every run. Now the assert itself decides.
    const named = await before("import { assert } from 'assert';\nimport { upper } from './src/text.js';\nassert.strictEqual(upper('a'), 'a!');");
    expect(named.output).toMatch(/AssertionError/);
    expect(named.output).not.toMatch(/does not provide an export named/);
    expect(named.why).toBeUndefined();
    const required = await before("const { upper } = require('./src/text');\nassert.strictEqual(upper('a'), 'a!');");
    expect(required.output).toMatch(/AssertionError/);
    expect(required.why).toBeUndefined();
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

  it("shows the example script in the project's own way of loading files (run 64, esm-project and new-module-esm: an ES module project got a require example, and the .mjs checks came without assert or with an assert of their own)", () => {
    const cjs = buildAcceptanceMessages({ words: WORDS, moduleStyle: "commonjs", commands: [], planned: [] })[0]!.content;
    expect(cjs).toContain("in a project that uses require:");
    expect(cjs).toContain("const assert = require('node:assert');\\nconst { slugify } = require('./src/text');");
    expect(cjs).not.toContain("import { slugify }");
    const esm = buildAcceptanceMessages({ words: WORDS, moduleStyle: "module", commands: [], planned: [] })[0]!.content;
    expect(esm).toContain("in a project whose files are ES modules:");
    expect(esm).toContain("import assert from 'node:assert';\\nimport { slugify } from './src/text.js';");
    expect(esm).not.toContain("require('./src/text')");
    // With the style unknown, the require example stands, as before.
    expect(buildAcceptanceMessages({ words: WORDS, commands: [], planned: [] })[0]!.content).toContain("const assert = require('node:assert');");
    for (const text of [cjs, esm]) {
      expect(text).toContain("Never write an assert of your own.");
      expect(text).not.toMatch(/EXAMPLE_(?:PROJECT|CODE)/);
    }
  });
});
