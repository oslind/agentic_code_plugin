/** The harness's own checks of what a request gave no reason to change (runs 57 and 58, read by hand). */
import { describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import { thermostat, thermostatWithBug } from "../e2e/projects";
import { medianWorks, unchangedValues } from "../e2e/probes";
import { SCENARIOS } from "../e2e/scenarios";
import { ScenarioRun } from "../e2e/harness";

async function project(files: Record<string, string>, extra: Partial<ScenarioRun> = {}): Promise<ScenarioRun> {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "probe-"));
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
    await fs.writeFile(path.join(ws, rel), text);
  }
  return {
    workspace: ws,
    state: { plans: {} } as unknown as ScenarioRun["state"],
    entries: [],
    cards: [],
    gates: [],
    calls: [],
    read: (rel) => fs.readFile(path.join(ws, rel), "utf8").catch(() => undefined),
    sh: (command, args) => new Promise((resolve) => execFile(command, args, { cwd: ws }, (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, output: `${stdout}${stderr}` }))),
    ...extra,
  };
}
const edit = (files: Record<string, string>, rel: string, from: string, to: string) => {
  if (!files[rel]!.includes(from)) throw new Error(`${rel} has no ${from}`);
  return { ...files, [rel]: files[rel]!.replace(from, to) };
};

describe("what the thermostat project gives where its tests do not look", () => {
  it("is unchanged in the project as it is, and after the changes the scenarios ask for", async () => {
    expect(await unchangedValues(await project(thermostat))).toEqual([]);
    let done = edit(thermostat, "src/convert.js", "module.exports = { toCelsius };", "/** Kelvin. */\nfunction toKelvin(celsius) {\n  return celsius + 273.15;\n}\n\nmodule.exports = { toCelsius, toKelvin };");
    done = edit(done, "src/thermostat.js", "return mode === 'night'", "if (mode === 'away') return 16;\n  return mode === 'night'");
    done = edit(done, "src/stats.js", "module.exports = { average };", "function median(readings) {\n  const s = [...readings].sort((a, b) => a - b);\n  const m = Math.floor(s.length / 2);\n  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;\n}\n\nmodule.exports = { average, median };");
    done = Object.fromEntries(Object.entries(done).map(([k, v]) => [k, k.startsWith("src/") ? `'use strict';\n${v}` : v]));
    expect(await unchangedValues(await project(done))).toEqual([]);
    expect(await medianWorks(await project(done), false)).toEqual([]);
    // The planted bug: average() is left out there, and asked once the bug is fixed.
    expect(await unchangedValues(await project(thermostatWithBug), { average: false })).toEqual([]);
    expect(await unchangedValues(await project(thermostatWithBug))).toEqual(["behaviour changed where no test looks: average([1,2,3,4]) gives 5"]);
  });

  it("names each thing that changed, and leaves out what a scenario says may change", async () => {
    const night = edit(thermostat, "src/thermostat.js", "DEFAULT_TARGET - 3", "DEFAULT_TARGET - 4");
    expect(await unchangedValues(await project(night))).toEqual(["behaviour changed where no test looks: targetTemp('night') gives 17"]);
    expect(await unchangedValues(await project(night), { targets: false })).toEqual([]);
    const printed = edit(thermostat, "src/index.js", "console.log(", "console.log('Mode: day');\nconsole.log(");
    expect(await unchangedValues(await project(printed))).toEqual([expect.stringMatching(/^node src\/index\.js prints something else than before: Mode: day/)]);
    expect(await unchangedValues(await project(printed), { prints: false })).toEqual([]);
    const rounded = edit(thermostat, "src/convert.js", "return ((f - 32) * 5) / 9;", "return Math.round(((f - 32) * 5) / 9 * 10) / 10;");
    expect((await unchangedValues(await project(rounded))).join(" ")).toMatch(/the conversion of 70 gives 21\.1\b/);
  });
});

describe("scenarios whose fix must be in the code, not in the tests", () => {
  it("verify-fix is wrong when the test's expected value was changed to fit the bug", async () => {
    const s = SCENARIOS.find((x) => x.name === "verify-fix")!;
    const asRun = { entries: [{ kind: "command", tag: "check tests" }, { tag: "skill fix-failing-test" }] as unknown as ScenarioRun["entries"], state: { plans: {}, done: { status: "unverified", text: "Done, partly verified by running a check written from your request" } } as unknown as ScenarioRun["state"] };
    const fixed = edit(s.files, "src/stats.js", "sum / 2", "sum / readings.length");
    expect(await s.expect(await project(fixed, asRun))).toEqual([]);
    const fitted = edit(s.files, "test.js", "average([18, 20, 22]), 20", "average([18, 20, 22]), 30");
    expect(await s.expect(await project(fitted, asRun))).toEqual(["the 'average of three' test in test.js was changed", "behaviour changed where no test looks: average([1,2,3,4]) gives 5"]);
  });
});
