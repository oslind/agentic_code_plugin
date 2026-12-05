import { describe, expect, it } from "vitest";
import { checkedExpectations, printingFiles, programFile } from "../src/coordinator/expectedOutput";

/** Run 38, new-module-used: the expectation went on the new module instead of the file the user said prints. */
const words = "Create src/format.js with formatTemp(celsius) that returns the number with one decimal followed by ' °C' (formatTemp(21) returns '21.0 °C'). Use it in src/index.js to print the target.";

describe("run 38: what must be printed is checked on the file the user names as printing", () => {
  it("reads the printing file from the user's words, not every file named", () => {
    expect(printingFiles(words)).toEqual(["src/index.js"]);
    expect(printingFiles("Create src/format.js exporting formatResult(n). Use it in src/main.js so it prints the sum as 'Result: 5'.")).toEqual(["src/main.js"]);
    expect(printingFiles("Add a test to test.js for average([]).")).toEqual([]);
    expect(programFile("node src/index.js")).toBe("src/index.js");
    expect(programFile("python3 ./app.py --x")).toBe("app.py");
  });

  it("moves an expectation the model put on the module to the named program", () => {
    const runs = [
      { line: "node src/format.js", now: "" },
      { line: "node src/index.js", before: "Target: 21 C", now: "Target: 21 C" },
    ];
    expect(checkedExpectations([{ command: "node src/format.js", shows: "21.0 °C" }], words, runs)).toEqual([{ command: "node src/index.js", shows: "21.0 °C" }]);
    expect(checkedExpectations([{ command: "node src/index.js", shows: "'21.0 °C'" }], words, runs)).toEqual([{ command: "node src/index.js", shows: "21.0 °C" }]);
  });

  it("drops it when the named program did not run cleanly, rather than checking another file", () => {
    expect(checkedExpectations([{ command: "node src/format.js", shows: "21.0 °C" }], words, [{ line: "node src/format.js", now: "" }])).toEqual([]);
  });

  it("keeps the model's pick when the words name no printing file", () => {
    const w = "Make formatTemp(21) return '21.0 °C' everywhere.";
    expect(checkedExpectations([{ command: "node src/index.js", shows: "21.0 °C" }], w, [{ line: "node src/index.js", now: "x" }])).toEqual([{ command: "node src/index.js", shows: "21.0 °C" }]);
  });

  it("still never takes text that is not in the user's words", () => {
    expect(checkedExpectations([{ command: "node src/index.js", shows: "Target: 21.0 °C" }], words, [{ line: "node src/index.js", now: "x" }])).toEqual([]);
  });
});
