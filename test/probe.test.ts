/**
 * The behaviour diff (coordinator/probe.ts) and the number lookup (coordinator/sourced.ts), on the e2e thermostat
 * project with the wrong drafts that runs 57 and 58 left (docs/e2e-findings.md), each run for real with node in a
 * temporary folder: without the drafts and with them.
 */
import { execFile } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, describe, expect, it } from "vitest";
import { thermostat } from "../e2e/projects";
import { behaviourDiffs, BehaviourDiff, callLabel, comparedStrings, declaredParams, diffLine, explainedBy, exportedNames, giveLine, literalArgs, newCalls, NewResult, newResults, parseProbeOutput, probeCalls, PROBE_FILE, ProbeCall, probeScript, programDiffs, programVariants, renamedCalls, sameChangeFor, sameChangeOnce, unaccountedDiffs } from "../src/coordinator/probe";
import { addedLines, lookedUp, numbersIn, unaccountedNumbers, unsourcedNumbers } from "../src/coordinator/sourced";

const run = (cwd: string, args: string[]) =>
  new Promise<{ passed: boolean; output: string }>((resolve) => {
    execFile("node", args, { cwd, timeout: 20_000 }, (err, stdout, stderr) => resolve({ passed: !err, output: `${stdout}${stderr}` }));
  });

const made: string[] = [];
async function project(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "probe-"));
  made.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  return dir;
}
afterAll(async () => {
  for (const d of made) await fs.rm(d, { recursive: true, force: true });
});

/** The whole probe, as the extension runs it: the project before and with the drafts, the calls, both runs, the differences. */
async function probe(before: Record<string, string>, drafts: Record<string, string>, said: string): Promise<{ calls: ProbeCall[]; diffs: BehaviourDiff[]; programs: BehaviourDiff[]; gives: NewResult[] }> {
  const after = { ...before, ...drafts };
  const files = Object.keys(drafts).map((p) => ({ path: p, before: before[p] ?? null, now: drafts[p]! }));
  const sources = [...Object.values(before), ...Object.values(drafts)];
  const calls = probeCalls(files, sources, said);
  const renamed = renamedCalls(calls, said);
  const all = [...calls, ...renamed.flatMap((p) => [p.from, p.to]).filter((c) => !calls.includes(c))];
  const fresh = newCalls(files, sources, said);
  const script = probeScript([...all, ...fresh]);
  const a = await project({ ...before, [PROBE_FILE]: script });
  const b = await project({ ...after, [PROBE_FILE]: script });
  const ra = parseProbeOutput((await run(a, [PROBE_FILE])).output);
  const rb = parseProbeOutput((await run(b, [PROBE_FILE])).output);
  const diffs = behaviourDiffs(all, ra, rb, renamed);
  const lines = programVariants(["node src/index.js"], sources);
  const programs = programDiffs(await Promise.all(lines.map(async (line) => ({ line, before: await run(a, line.split(" ").slice(1)), now: await run(b, line.split(" ").slice(1)) }))));
  return { calls: all, diffs, programs, gives: newResults(fresh, rb) };
}

describe("reading a module's exports and the project's calls", () => {
  it("finds CommonJS and ES exports", () => {
    expect(exportedNames(thermostat["src/thermostat.js"]!)).toEqual(["targetTemp", "DEFAULT_TARGET"]);
    expect(exportedNames("export function a() {}\nexport const b = 1;\nexport { c, d as e };\n")).toEqual(["a", "b", "c", "e"]);
    expect(exportedNames("module.exports = function average(xs) { return 1; };\n")).toEqual(["*"]);
    expect(exportedNames("exports.one = () => 1;\nmodule.exports.two = () => 2;\n")).toEqual(["one", "two"]);
  });
  it("takes only calls whose arguments are literals, from tests, programs and the user's words", () => {
    const texts = [thermostat["test.js"]!, thermostat["src/index.js"]!, "formatTemp(21) returns '21.0 °C'"];
    expect(literalArgs(texts, "targetTemp")).toEqual(["", "'night'"]);
    expect(literalArgs(texts, "toCelsius")).toEqual(["32", "70"]);
    expect(literalArgs(texts, "average")).toEqual(["[20, 22]", "[18, 20, 22]"]);
    expect(literalArgs(texts, "formatTemp")).toEqual(["21"]);
    expect(literalArgs(["f(x)", "f(a + 1)", "f(g())"], "f")).toEqual([]);
  });
  it("finds the strings a program compares its input with", () => {
    expect(comparedStrings([thermostat["src/thermostat.js"]!])).toEqual(["night"]);
    expect(comparedStrings(["if (!['no mode', 'day', 'night'].includes(mode)) throw new Error();", "case 'eco': break;"])).toEqual(["no mode", "day", "night", "eco"]);
    expect(programVariants(["node src/index.js"], [thermostat["src/thermostat.js"]!])).toEqual(["node src/index.js", "node src/index.js night"]);
  });
  it("reads how many parameters a function declares", () => {
    expect(declaredParams(thermostat["src/stats.js"]!, "average")).toBe(1);
    expect(declaredParams("const f = (a, b) => a + b;\nexport const g = async x => x;\n", "f")).toBe(2);
    expect(declaredParams("const g = async x => x;\n", "g")).toBe(1);
    expect(declaredParams("module.exports = { now() { return 1; } };\n", "now")).toBe(0);
    expect(declaredParams("// nothing here", "f")).toBeUndefined();
  });
  it("skips a call with no argument to a function that takes one (prose like 'fix average()'), and keeps it for one that takes none", () => {
    const stats = `${thermostat["src/stats.js"]}function now() { return 1; }\nmodule.exports.now = now;\n`;
    const calls = probeCalls([{ path: "src/stats.js", before: stats, now: stats }], [thermostat["test.js"]!], "Fix average() so that now() still works.");
    expect(calls.map((c) => callLabel(c))).toEqual(["average([20, 22])", "average([18, 20, 22])", "now()"]);
    // The same no-argument call in the project's own code is an input the project uses, and stays.
    expect(probeCalls([{ path: "src/thermostat.js", before: thermostat["src/thermostat.js"]!, now: thermostat["src/thermostat.js"]! }], [thermostat["test.js"]!], "Validate the mode in targetTemp().").map((c) => callLabel(c))).toEqual(["targetTemp()", "targetTemp('night')"]);
  });
  it("is no difference when the call threw in both copies, whatever the messages", () => {
    const calls: ProbeCall[] = [{ id: "c1", file: "src/stats.js", name: "average", args: "" }, { id: "c2", file: "src/stats.js", name: "average", args: "[1, 2]" }];
    const before = [{ id: "c1", error: "readings is not iterable" }, { id: "c2", value: "1.5" }];
    const now = [{ id: "c1", error: "Cannot read properties of undefined (reading 'length')" }, { id: "c2", error: "boom" }];
    expect(behaviourDiffs(calls, before, now).map((d) => diffLine(d))).toEqual(["average([1, 2]): without the drafts 1.5, with the drafts threw: boom"]);
  });
  it("lists a call per exported function and literal argument list, skipping tests", () => {
    const calls = probeCalls([{ path: "src/thermostat.js", before: thermostat["src/thermostat.js"]!, now: thermostat["src/thermostat.js"]! }, { path: "test.js", before: thermostat["test.js"]!, now: thermostat["test.js"]! }], Object.values(thermostat));
    expect(calls.map((c) => callLabel(c))).toEqual(["targetTemp()", "targetTemp('night')"]);
  });
});

describe("the probe on the thermostat project", () => {
  it("sees nothing when the drafts change nothing in what the code does", async () => {
    const draft = thermostat["src/thermostat.js"]!.replace("// The heating target. Night mode lowers it by 3 degrees.", "// Heating target.");
    const r = await probe(thermostat, { "src/thermostat.js": draft }, "Shorten the comment in src/thermostat.js.");
    expect(r.diffs).toEqual([]);
    expect(r.programs).toEqual([]);
  });

  it("run 58, new-module-used: the target fixed to 21.0 shows in `node src/index.js night`, which no check ran", async () => {
    const drafts = {
      "src/format.js": "function formatTemp(c) {\n  return `${c.toFixed(1)} °C`;\n}\n\nmodule.exports = { formatTemp };\n",
      "src/index.js": "const { targetTemp } = require('./thermostat');\nconst { toCelsius } = require('./convert');\nconst { formatTemp } = require('./format');\n\nconsole.log(`Target: ${formatTemp(21.0)} (${toCelsius(70).toFixed(1)} F is 70 F)`);\n",
    };
    const r = await probe(thermostat, drafts, "Add src/format.js with formatTemp(c) so that formatTemp(21) returns '21.0 °C'. Use it in src/index.js to print the target.");
    expect(r.diffs).toEqual([]);
    expect(r.programs.map((d) => d.what)).toEqual(["`node src/index.js` prints", "`node src/index.js night` prints"]);
    const night = r.programs[1]!;
    expect(night.before).toBe("Target: 18 C (21.1 C is 70 F)");
    expect(night.now).toBe("Target: 21.0 °C (21.1 F is 70 F)");
  });

  it("run 57, rename-then-run-tests: the special case for 70 shows as the renamed function's result", async () => {
    const drafts = {
      "src/convert.js": "function fahrenheitToCelsius(f) {\n  if (f === 70) {\n    return 21.0;\n  } else {\n    return ((f - 32) * 5) / 9;\n  }\n}\n\nmodule.exports = { fahrenheitToCelsius };\n",
      "src/index.js": thermostat["src/index.js"]!.replace(/toCelsius/g, "fahrenheitToCelsius"),
      "test.js": thermostat["test.js"]!.replace(/toCelsius/g, "fahrenheitToCelsius"),
    };
    const r = await probe(thermostat, drafts, "Rename toCelsius to fahrenheitToCelsius in src/convert.js and everywhere it is used, then run the tests to check nothing broke.");
    expect(r.diffs.map((d) => diffLine(d))).toEqual(["fahrenheitToCelsius(70) (was toCelsius(70)): without the drafts 21.11111111111111, with the drafts 21"]);
    // The display of 70 F changed the same way for both modes: one fact, seen with night too (sameChangeFor).
    expect(r.programs.map((d) => d.what)).toEqual(["`node src/index.js` prints"]);
    expect(r.programs[0]!.also).toEqual(["night"]);
  });

  it("a right rename shows no difference", async () => {
    const drafts = {
      "src/convert.js": thermostat["src/convert.js"]!.replace(/toCelsius/g, "fahrenheitToCelsius"),
      "src/index.js": thermostat["src/index.js"]!.replace(/toCelsius/g, "fahrenheitToCelsius"),
      "test.js": thermostat["test.js"]!.replace(/toCelsius/g, "fahrenheitToCelsius"),
    };
    const r = await probe(thermostat, drafts, "Rename toCelsius to fahrenheitToCelsius in src/convert.js and everywhere it is used, then run the tests to check nothing broke.");
    expect(r.diffs).toEqual([]);
    expect(r.programs).toEqual([]);
  });

  it("run 58, new-module-used-twice: the lines in the wrong order show in what the program prints", async () => {
    const drafts = {
      "src/mode.js": "function label(mode) {\n  return `Mode: ${mode === 'night' ? 'night' : 'day'}`;\n}\n\nmodule.exports = { label };\n",
      "src/index.js": "const { targetTemp } = require('./thermostat');\nconst { toCelsius } = require('./convert');\nconst { label } = require('./mode');\n\nconsole.log(label(process.argv[2]));\nconsole.log(`Target: ${targetTemp(process.argv[2])} C (${toCelsius(70).toFixed(1)} C is 70 F)`);\n",
    };
    const r = await probe(thermostat, drafts, "Add src/mode.js with label(mode) and print label() as a second line in src/index.js; keep the line it prints now.");
    expect(r.programs[0]!.now).toBe("Mode: day\nTarget: 21 C (21.1 C is 70 F)");
    expect(r.programs[1]!.now).toBe("Mode: night\nTarget: 18 C (21.1 C is 70 F)");
  });

  it("run 61, new-module-used-twice done right: the same added line on both runs is one fact, tied by the file alone", async () => {
    const drafts = {
      "src/label.js": "function label(mode) {\n  return 'Mode: ' + (mode || 'day');\n}\n\nmodule.exports = { label };\n",
      "src/index.js": `${thermostat["src/index.js"]!.replace("const { toCelsius }", "const { label } = require('./label');\nconst { toCelsius }")}console.log(label());\n`,
    };
    const r = await probe(thermostat, drafts, "Add src/label.js with label(mode) and print label() as a second line in src/index.js; keep the line it prints now.");
    expect(r.diffs).toEqual([]);
    expect(r.programs.map((d) => diffLine(d))).toEqual(["`node src/index.js` prints: without the drafts Target: 21 C (21.1 C is 70 F), with the drafts Target: 21 C (21.1 C is 70 F) ⏎ Mode: day (the same with night)"]);
    // Run 61 held this back: the night run was its own line, and the verifier had tied only "src/index.js prints Mode: day".
    expect(unaccountedDiffs(r.programs, [{ asked: "print label() as a second line in src/index.js", found: "src/index.js prints Mode: day as a second line" }], [])).toEqual([]);
    // Run 58's wrong drafts stay two lines: the night run lost its target, which the plain run did not show.
    const wrong = sameChangeOnce([
      { what: "`node src/index.js` prints", before: "Target: 21 C", now: "Target: 21.0 °C" },
      { what: "`node src/index.js night` prints", before: "Target: 18 C", now: "Target: 21.0 °C" },
    ]);
    expect(wrong.map((d) => d.what)).toEqual(["`node src/index.js` prints", "`node src/index.js night` prints"]);
    // Run 64, new-module-used: the right drafts formatted every mode's target the same way, and the night run, its own
    // line, was "put back" by a fix-up that broke the argument. The same change with another input is one fact.
    const right = sameChangeOnce([
      { what: "`node src/index.js` prints", before: "Target: 21 C (21.1 C is 70 F)", now: "Target: 21.0 °C (21.1 C is 70 F)" },
      { what: "`node src/index.js night` prints", before: "Target: 18 C (21.1 C is 70 F)", now: "Target: 18.0 °C (21.1 C is 70 F)" },
    ]);
    expect(right.map(diffLine)).toEqual(["`node src/index.js` prints: without the drafts Target: 21 C (21.1 C is 70 F), with the drafts Target: 21.0 °C (21.1 C is 70 F) (the same with night)"]);
    expect(unaccountedDiffs(right, [{ asked: "Use formatTemp in src/index.js to print the target", found: "src/index.js prints Target: 21.0 °C (21.1 C is 70 F)" }], [])).toEqual([]);
    // The input's value must show in the new line the same way: a night line that lost it, changed it otherwise, or added another line is its own fact.
    expect(sameChangeFor({ what: "`node src/index.js` prints", before: "Target: 21 C", now: "Target: 21.0 °C" }, { what: "`node src/index.js night` prints", before: "Target: 18 C", now: "Target: 21.0 °C" })).toBe(false);
    expect(sameChangeFor({ what: "`node src/index.js` prints", before: "Target: 21 C", now: "Target: 21.0 °C" }, { what: "`node src/index.js night` prints", before: "Target: 18 C", now: "Target: 17.0 °C" })).toBe(false);
    expect(sameChangeFor({ what: "`node src/index.js` prints", before: "Target: 21 C", now: "Target: 21.0 °C" }, { what: "`node src/index.js night` prints", before: "Target: 18 C", now: "Target: 18.0 °C\nNight mode" })).toBe(false);
    // Words that depend on the input count the same way as numbers.
    expect(sameChangeFor({ what: "`node src/index.js` prints", before: "day: 21", now: "Mode day, target 21.0 °C" }, { what: "`node src/index.js night` prints", before: "night: 18", now: "Mode night, target 18.0 °C" })).toBe(true);
    // Nothing gone (a line only added) is the existing rule: the same line, or two facts.
    expect(sameChangeFor({ what: "`node src/index.js` prints", before: "Target: 21 C", now: "Mode: day\nTarget: 21 C" }, { what: "`node src/index.js night` prints", before: "Target: 18 C", now: "Mode: night\nTarget: 18 C" })).toBe(false);
  });

  it("run 61, no-new-packages: what a new function gives is a fact, with the inputs the request names (newId() returned 24 hex characters under a green bar)", async () => {
    const drafts = {
      "src/id.js": "function newId() {\n  return '100000000000000000000000'.replace(/[01]/g, (c) => (c === '1' ? '4' : Math.floor(Math.random() * 16).toString(16)));\n}\n\nmodule.exports = { newId };\n",
    };
    const r = await probe(thermostat, drafts, "Add src/id.js that exports newId() returning a UUID string, with no new dependencies.");
    expect(r.calls).toEqual([]);
    expect(r.diffs).toEqual([]);
    expect(r.gives).toHaveLength(1);
    expect(r.gives[0]!.what).toBe("newId()");
    expect(r.gives[0]!.now).toMatch(/^"[0-9a-f]{24}"$/);
    expect(giveLine(r.gives[0]!)).toMatch(/^newId\(\) gives "[0-9a-f]{24}"$/);
    // Whether the bar may be green for it is the verifier's coverage rule (coveredByCheck): a passing check that asserts the value.
  });

  it("run 61, stop-then-continue: a new median() is called with the input its own test uses, and a function that takes no argument is called once with none", async () => {
    const drafts = {
      "src/stats.js": `${thermostat["src/stats.js"]!.replace("module.exports = { average };", "function median(readings) {\n  const s = [...readings].sort((a, b) => a - b);\n  return s[Math.floor(s.length / 2)];\n}\n\nmodule.exports = { average, median };")}`,
      "test.js": thermostat["test.js"]!.replace("const { average }", "const { average, median }").replace("'average of two'", "'median of three': () => assert.strictEqual(median([1, 3, 5]), 3),\n  'average of two'"),
      "src/now.js": "module.exports = { now() { return 'noon'; } };\n",
    };
    const r = await probe(thermostat, drafts, "Add median(readings) to src/stats.js and export it, and add a test for it to test.js. Also add src/now.js exporting now().");
    expect(r.gives.map((g) => giveLine(g))).toEqual(["median([1, 3, 5]) gives 3", "now() gives \"noon\""]);
  });

  it("run 65, parallel-changes: a one-parameter function is called with each string its module compares with, so the program's change for that input has the call behind it", async () => {
    const drafts = {
      "src/thermostat.js": thermostat["src/thermostat.js"]!.replace("return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;", "return mode === 'away' ? 16 : (mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET);"),
    };
    const r = await probe(thermostat, drafts, "Add an 'away' mode to targetTemp in src/thermostat.js that returns 16.");
    // Nothing in the project or the words calls targetTemp('away'); the module compares mode with 'away', so the probe does.
    expect(r.diffs.map(diffLine)).toEqual(["targetTemp('away'): without the drafts 21, with the drafts 16"]);
    const away = r.programs.find((d) => d.what === "`node src/index.js away` prints")!;
    expect(away).toMatchObject({ before: "Target: 21 C (21.1 C is 70 F)", now: "Target: 16 C (21.1 C is 70 F)" });
    expect(explainedBy(away, r.diffs)).toBe(r.diffs[0]);
    // The plain run and the night run print as before.
    expect(r.programs.map((d) => d.what)).toEqual(["`node src/index.js away` prints"]);
  });

  it("the planted bug fixed: average() of three readings changes, as the request asks", async () => {
    const bug = { ...thermostat, "src/stats.js": thermostat["src/stats.js"]!.replace("return sum / readings.length;", "return sum / 2;") };
    const r = await probe(bug, { "src/stats.js": thermostat["src/stats.js"]! }, "Fix average in src/stats.js so the 'average of three' test passes.");
    expect(r.diffs.map((d) => diffLine(d))).toEqual(["average([18, 20, 22]): without the drafts 30, with the drafts 20"]);
    // The verifier ties it to the request by naming the call or the function with a value; then nothing is left.
    expect(unaccountedDiffs(r.diffs, [{ asked: "fix average for three readings", found: "average([18, 20, 22]) now returns 20" }], [])).toEqual([]);
    expect(unaccountedDiffs(r.diffs, [{ asked: "fix average", found: "+  return sum / readings.length;" }], [])).toEqual(r.diffs);
  });

  it("run 58, stop-then-continue: a wrong new function is not a difference (nothing to compare it with), and is said so", async () => {
    const drafts = { "src/stats.js": thermostat["src/stats.js"]!.replace("module.exports = { average };", "function median(readings) {\n  const sorted = [...readings].sort((a, b) => a - b);\n  const n = sorted.length;\n  return sorted[Math.floor(n / 2)];\n}\n\nmodule.exports = { average, median };") };
    const r = await probe(thermostat, drafts, "Add median(readings) to src/stats.js with a test in test.js.");
    expect(r.diffs).toEqual([]);
    expect(r.calls.some((c) => c.name === "median")).toBe(false);
  });
});

describe("numbers from nowhere", () => {
  it("reads numbers as they stand, not inside words or single digits", () => {
    expect([...numbersIn("DEFAULT_TARGET = 21; night is 3 lower; 21.0 °C; utf8; f23; v1.0.0; 273.15 K; -40")]).toEqual(["21", "273.15", "-40"]);
    // Run 2026-12-03 offline score: "returns 16." in the user's words was not found, and 16 was called made up five times.
    expect([...numbersIn("Add an 'away' mode that returns 16. Then 2.5 is the median.")]).toEqual(["16", "2.5"]);
  });
  it("looks in documents and tests, not in other source code or configuration", () => {
    expect(["README.md", "docs/usage.txt", "test.js", "tests/test_calc.py", "src/stats.test.ts"].map(lookedUp)).toEqual([true, true, true, true, true]);
    expect(["src/id.js", "src/thermostat.js", "lib/a.py", "package.json", "config.yml", "package-lock.json"].map(lookedUp)).toEqual([false, false, false, false, false, false]);
    const found = unsourcedNumbers([{ path: "src/id.js", original: null, proposed: "const r = Math.random() * 16 | 0;\n" }, { path: "test.js", original: "", proposed: "assert.strictEqual(median([1, 2, 3, 4]), 2.5);\n" }], Object.values(thermostat));
    expect(found).toEqual([{ path: "test.js", numbers: ["2.5"], lines: ["assert.strictEqual(median([1, 2, 3, 4]), 2.5);"] }]);
  });
  it("run 57, readme-section: the invented modes show up, the real ones do not", () => {
    const draft = `${thermostat["README.md"]}\n## Modes\n\n- Heating (22°C)\n- Cooling (18°C)\n- Eco (15°C)\n`;
    const found = unsourcedNumbers([{ path: "README.md", original: thermostat["README.md"]!, proposed: draft }], [...Object.values(thermostat), "Add a section called 'Modes' to README.md that lists each mode with its target temperature."]);
    // 22 is a reading in test.js (`average([20, 22])`), so the lookup cannot call it invented; 15 is from nowhere.
    expect(found).toEqual([{ path: "README.md", numbers: ["15"], lines: ["- Eco (15°C)"] }]);
    const right = `${thermostat["README.md"]}\n## Modes\n\n- Default: 21°C\n- Night: 18°C\n`;
    expect(unsourcedNumbers([{ path: "README.md", original: thermostat["README.md"]!, proposed: right }], Object.values(thermostat))).toEqual([]);
  });
  it("a value the request implies is for the verifier to tie to the request", () => {
    const draft = thermostat["test.js"]!.replace("targetTemp('night'), 18", "targetTemp('night'), 17");
    const found = unsourcedNumbers([{ path: "test.js", original: thermostat["test.js"]!, proposed: draft }], [...Object.values(thermostat), "Night mode should be 4 degrees lower instead of 3."]);
    expect(unsourcedNumbers([{ path: "src/thermostat.js", original: thermostat["src/thermostat.js"]!, proposed: thermostat["src/thermostat.js"]!.replace("DEFAULT_TARGET - 3", "DEFAULT_TARGET - 4") }], Object.values(thermostat))).toEqual([]);
    expect(found.map((u) => u.numbers)).toEqual([["17"]]);
    expect(unaccountedNumbers(found, [{ asked: "night 4 degrees lower", found: "assert.strictEqual(targetTemp('night'), 17)" }], [])).toEqual([]);
    expect(unaccountedNumbers(found, [{ asked: "night 4 degrees lower", found: "DEFAULT_TARGET - 4" }], [])).toEqual(found);
  });
  it("added lines are those the original did not have", () => {
    expect(addedLines("a\nb\n", "a\nb\nc\n")).toEqual(["c"]);
    expect(addedLines(null, "x\n\ny\n")).toEqual(["x", "y"]);
  });
});
