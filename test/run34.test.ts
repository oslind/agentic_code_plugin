import { describe, expect, it } from "vitest";
import { wholeRun } from "../src/chat/verifier";
import { draftsForReview } from "../src/coordinator/review";
import { guardVerification, notInDrafts } from "../src/coordinator/verify";
import { PendingChange } from "../src/state/types";

/** Run 34, same-file-parallel: a false "verified" on a toFahrenheit whose body used an undefined `c`. */
const before = "function toCelsius(f) {\n  return ((f - 32) * 5) / 9;\n}\nmodule.exports = { toCelsius };\n";
const first = "function toCelsius(f) {\n  return ((f - 32) * 5) / 9;\n}\nfunction toKelvin(celsius) {\n  return celsius + 273.15;\n}\nfunction toFahrenheit(c) {\n  return (c * 9) / 5 + 32;\n}\nmodule.exports = { toCelsius, toKelvin, toFahrenheit };\n";
const second = first.replace("function toFahrenheit(c) {", "function toFahrenheit(celsius) {");
const changes: PendingChange[] = [
  { path: "src/convert.js", taskId: "add-to-kelvin", original: before, proposed: first, status: "accepted" },
  { path: "src/convert.js", taskId: "add-to-fahrenheit", original: first, proposed: second, status: "accepted" },
];

describe("run 34: all drafts of the run are compared with the files before the run", () => {
  it("keeps the newest draft and the original from before the run's first change", () => {
    const w = wholeRun(changes);
    expect(w.get("src/convert.js")!.original).toBe(before);
    expect(w.get("src/convert.js")!.proposed).toBe(second);
    expect(w.get("src/convert.js")!.taskId).toBe("add-to-fahrenheit");
  });

  it("a file the run created stays new, and a rejected newest draft is left out", () => {
    const w = wholeRun([
      { path: "a.js", taskId: "t1", original: null, proposed: "x", status: "accepted" },
      { path: "a.js", taskId: "t2", original: "x", proposed: "y", status: "pending" },
      { path: "b.js", taskId: "t1", original: "1", proposed: "2", status: "accepted" },
      { path: "b.js", taskId: "t2", original: "2", proposed: "3", status: "rejected" },
    ]);
    expect(w.get("a.js")).toMatchObject({ original: null, proposed: "y" });
    expect(w.get("b.js")).toMatchObject({ original: "1", proposed: "2" });
  });

  it("so the new functions show up as new, and the no-test fact names them", () => {
    const text = draftsForReview([...wholeRun(changes).values()], undefined, undefined, "test('toCelsius', () => {})");
    expect(text).toContain("+ function toKelvin(celsius) {");
    expect(text).toMatch(/No test file mentions toKelvin, toFahrenheit/);
  });
});

describe("run 34: a copied code line without a '+' must be in the drafts", () => {
  const drafts = draftsForReview([...wholeRun(changes).values()]);
  const found = "function toFahrenheit(celsius) {\n  return (celsius * 9) / 5 + 32;\n}";

  it("finds the misquoted body line", () => {
    expect(notInDrafts(found, drafts)).toEqual(["return (celsius * 9) / 5 + 32"]);
    expect(notInDrafts("function toFahrenheit(celsius) {\n  return (c * 9) / 5 + 32;\n}", drafts)).toEqual([]);
    // Prose is not judged as a quote.
    expect(notInDrafts("The function returns celsius times nine fifths plus 32", drafts)).toEqual([]);
    // A code line copied from a program's output counts as being there.
    expect(notInDrafts("const x = 5;", drafts, ["const x = 5;"])).toEqual([]);
  });

  it("the verdict 'done' with that quote is not verified", () => {
    const v = guardVerification(
      {
        thought: "",
        parts: [
          { asked: "add toKelvin(celsius) returning celsius + 273.15", found: "function toKelvin(celsius) {\n  return celsius + 273.15;\n}", met: true },
          { asked: "add toFahrenheit(celsius) returning celsius * 9 / 5 + 32", found, met: true },
        ],
        verdict: "done",
        verified: "adds both",
        missing: [],
      },
      { checks: [], tasks: [], drafts, userMessages: ["Use two sub-agents, one for each change, both in src/convert.js: add toKelvin(celsius) returning celsius + 273.15, and add toFahrenheit(celsius) returning celsius * 9 / 5 + 32. Export both and keep toCelsius."] },
    );
    expect(v.verified).toBe(false);
    expect(v.missing.join(" ")).toContain("return (celsius * 9) / 5 + 32");
  });
});

describe("run 35, rename-then-run-tests: a quote that starts with its file name", () => {
  it("is compared without the name", () => {
    const drafts = "## src/convert.js\n- function toCelsius(f) {\n+ function fahrenheitToCelsius(f) {\n  return ((f - 32) * 5) / 9;\n";
    expect(notInDrafts("src/convert.js: function fahrenheitToCelsius(f) {", drafts)).toEqual([]);
    expect(notInDrafts("src/convert.js:1: function fahrenheitToCelsius(f) {", drafts)).toEqual([]);
    expect(notInDrafts("+ src/convert.js: function fahrenheitToCelsius(f) {", drafts)).toEqual([]);
    expect(notInDrafts("src/convert.js: function toKelvin(f) {", drafts)).toEqual(["function toKelvin(f"]);
  });
});

describe("run 36, rename-then-run-tests: several quotes on one line, each with its file", () => {
  it("compares each quote on its own", () => {
    const drafts = "## src/index.js\n+ const fahrenheitToCelsius = convert.fahrenheitToCelsius;\n\n## test.js\n+ const { fahrenheitToCelsius } = require('./src/convert');\n";
    expect(notInDrafts("src/index.js: const fahrenheitToCelsius = convert.fahrenheitToCelsius; , test.js: const { fahrenheitToCelsius } = require('./src/convert');", drafts)).toEqual([]);
    expect(notInDrafts("src/index.js: const fahrenheitToCelsius = convert.fahrenheitToCelsius; and test.js: const { toCelsius } = require('./src/convert');", drafts)).toEqual(["const { toCelsius } = require('./src/convert'"]);
  });
});
