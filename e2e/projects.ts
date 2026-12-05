/** Small projects shared by the e2e scenarios. */

/** A tiny thermostat project in plain Node, so its tests run without installing anything. All five tests pass. */
export const thermostat: Record<string, string> = {
  "README.md": "# Thermostat\n\nA small heating controller. Run the tests with `node test.js`.\n",
  "package.json": JSON.stringify({ name: "thermostat", version: "1.0.0", private: true, scripts: { test: "node test.js" } }, null, 2) + "\n",
  "src/index.js": [
    "const { targetTemp } = require('./thermostat');",
    "const { toCelsius } = require('./convert');",
    "",
    "console.log(`Target: ${targetTemp(process.argv[2])} C (${toCelsius(70).toFixed(1)} C is 70 F)`);",
    "",
  ].join("\n"),
  "src/thermostat.js": [
    "// The heating target. Night mode lowers it by 3 degrees.",
    "const DEFAULT_TARGET = 21;",
    "",
    "function targetTemp(mode) {",
    "  return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;",
    "}",
    "",
    "module.exports = { targetTemp, DEFAULT_TARGET };",
    "",
  ].join("\n"),
  "src/convert.js": ["function toCelsius(f) {", "  return ((f - 32) * 5) / 9;", "}", "", "module.exports = { toCelsius };", ""].join("\n"),
  "src/stats.js": [
    "// Average of a list of temperature readings.",
    "function average(readings) {",
    "  let sum = 0;",
    "  for (const r of readings) sum += r;",
    "  return sum / readings.length;",
    "}",
    "",
    "module.exports = { average };",
    "",
  ].join("\n"),
  "test.js": [
    "const assert = require('assert');",
    "const { targetTemp } = require('./src/thermostat');",
    "const { toCelsius } = require('./src/convert');",
    "const { average } = require('./src/stats');",
    "",
    "const tests = {",
    "  'default target is 21': () => assert.strictEqual(targetTemp(), 21),",
    "  'night is 3 lower': () => assert.strictEqual(targetTemp('night'), 18),",
    "  'freezing point': () => assert.strictEqual(toCelsius(32), 0),",
    "  'average of two': () => assert.strictEqual(average([20, 22]), 21),",
    "  'average of three': () => assert.strictEqual(average([18, 20, 22]), 20),",
    "};",
    "",
    "let failed = 0;",
    "for (const [name, fn] of Object.entries(tests)) {",
    "  try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }",
    "}",
    "console.log(`${Object.keys(tests).length - failed} passed, ${failed} failed`);",
    "process.exit(failed ? 1 : 0);",
    "",
  ].join("\n"),
};

/**
 * The same project with a planted bug: average() divides by 2, so the 'average of three' test fails.
 *
 * Until 2026-12-01 this was the project of nearly every scenario. So 48 of 53 requests met a red test they were not
 * about, the editor's own rule "run the tests before you finish" led sub-agents to it, and a failure of a test said
 * nothing about the change. Now it is only for scenarios that are about the failing test or the bug, and for the
 * two that ask what happens when an old failure is not the request's (old-failure-not-asked, rename-with-old-failure).
 */
export const thermostatWithBug: Record<string, string> = {
  ...thermostat,
  "src/stats.js": thermostat["src/stats.js"]!.replace("return sum / readings.length;", "return sum / 2;"),
};
