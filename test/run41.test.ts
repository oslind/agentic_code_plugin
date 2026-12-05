/**
 * Run 41, one-edit-in-long-file: the sub-agent changed f23 to 230, undid it after an old test failed, and reported the
 * change. The run left no draft, and verification said "done" with "found" the plan's own sentence. With nothing
 * changed, a part is met only by a line of the project as it is, or of an output.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatSession } from "../src/chat/session";
import { programPartsUnmet, Verifier } from "../src/chat/verifier";
import { buildVerifyMessages, guardVerification, notInDrafts } from "../src/coordinator/verify";
import { TaskStore } from "../src/state/taskStore";

const TABLE = "function f22() {\n  return 22;\n}\nfunction f23() {\n  // value 23\n  return 23;\n}\n";
const ASKED = "In src/table.js, change f23 so it returns 230 instead of 23. Change nothing else.";
const task = { title: "Change f23", status: "done", summary: "Changed f23 to return 230.", facts: { drafted: [], commands: [] } };

describe("a run that changed nothing (run 41, one-edit-in-long-file)", () => {
  it("is not verified on a sentence that is not in the project", () => {
    const v = guardVerification(
      { verdict: "done", verified: "The drafts modify f23 in src/table.js to return 230.", missing: [], parts: [{ asked: ASKED, found: "In src/table.js, modify function f23 to return 230 instead of 23. Change nothing else.", met: true }] },
      { checks: [], tasks: [task], drafts: "", noDrafts: true, unchangedFiles: `--- src/table.js\n${TABLE}`, userMessages: [ASKED] },
    );
    expect(v.verified).toBe(false);
    expect(v.missing[0]).toMatch(/^Not shown: In src\/table\.js, change f23.*no file was changed.*Make the change, or, if the file already does exactly this, change nothing and quote the line/);
    expect(v.adjusted).toMatch(/no file was changed and nothing in the project shows the request already met/);
  });

  it("is verified when the code already does it and the verdict quotes the line (already-done)", () => {
    const v = guardVerification(
      { verdict: "done", verified: "src/table.js already returns 23 from f23.", missing: [], parts: [{ asked: "f23 returns 23 in src/table.js", found: "src/table.js: return 23;", met: true }] },
      { checks: [], tasks: [task], drafts: "", noDrafts: true, unchangedFiles: `--- src/table.js\n${TABLE}`, userMessages: ["Make sure f23 returns 23 in src/table.js."] },
    );
    expect(v.verified).toBe(true);
  });

  it("needs a part to show it at all", () => {
    const v = guardVerification({ verdict: "done", verified: "Done.", missing: [] }, { checks: [], tasks: [task], drafts: "", noDrafts: true, userMessages: [ASKED] });
    expect(v.verified).toBe(false);
    expect(v.manualReview).toBe(true);
  });

  it("is unchanged for a run with drafts", () => {
    const v = guardVerification({ verdict: "done", verified: "Done.", missing: [], parts: [{ asked: ASKED, found: "+  return 230;", met: true }] }, { checks: [], tasks: [task], drafts: "--- src/table.js\n-  return 23;\n+  return 230;", userMessages: [ASKED] });
    expect(v.verified).toBe(true);
  });

  it("shows the model the named files as they are", () => {
    const [, user] = buildVerifyMessages({ userMessages: [ASKED], request: ASKED, tasks: [task], drafts: "", checks: [], round: 0, noDrafts: true, unchangedFiles: `--- src/table.js\n${TABLE}` }, 16384);
    expect(user!.content).toMatch(/Checked by rule: no file was changed[\s\S]*source="the files the request names, as they are now \(unchanged\)"[\s\S]*return 23;/);
  });
});

describe("the verifier reads the named files when nothing was drafted", () => {
  let tmp: string;
  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  it("passes the files the user's words name, and nothing when a draft changes a file", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "run41-"));
    const root = path.join(tmp, "project");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(path.join(root, "src/table.js"), TABLE);
    await fs.writeFile(path.join(root, "src/other.js"), "module.exports = 1;\n");
    const session = { host: { log: () => undefined }, tasks: new TaskStore(path.join(tmp, "state")), conversations: {} } as unknown as ChatSession;
    const verifier = new Verifier(session) as unknown as { unchanged(r: string, n: Map<string, unknown>, s: string): Promise<{ noDrafts?: boolean; unchangedFiles?: string }> };
    const none = await verifier.unchanged(root, new Map(), ASKED);
    expect(none.noDrafts).toBe(true);
    expect(none.unchangedFiles).toContain("--- src/table.js\nfunction f22");
    expect(none.unchangedFiles).not.toContain("other.js");
    // A draft that ends as the file was is no change either.
    expect((await verifier.unchanged(root, new Map([["src/table.js", { path: "src/table.js", original: TABLE, proposed: TABLE }]]), ASKED)).noDrafts).toBe(true);
    expect(await verifier.unchanged(root, new Map([["src/table.js", { path: "src/table.js", original: TABLE, proposed: TABLE.replace("23;", "230;") }]]), ASKED)).toEqual({});
  });
});

describe("a quote of the removed line shows a removal (run 41, remove-export)", () => {
  const drafts = "--- src/thermostat.js\n   return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;\n }\n-module.exports = { targetTemp, DEFAULT_TARGET };\n+module.exports = { targetTemp };";
  it("is found among the removed lines, cut short or with its file name", () => {
    expect(notInDrafts("src/thermostat.js: - module.exports = { targetTemp, DEFAULT_TARGET };", drafts)).toEqual([]);
    expect(notInDrafts("- module.exports = { targetTemp, DEFAULT_TARGET", drafts)).toEqual([]);
    expect(notInDrafts("- module.exports = { targetTemp, DEFAULT_TARGET };\n+ module.exports = { targetTemp };", drafts)).toEqual([]);
  });
  it("is still caught when the drafts did not remove it", () => {
    expect(notInDrafts("- module.exports = { targetTemp, DEFAULT_TARGET, warm };", drafts)).toEqual(["- module.exports = { targetTemp, DEFAULT_TARGET, warm };"]);
    expect(notInDrafts("- return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;", drafts)).toHaveLength(1);
  });
});

describe("a part not met that names a program that ran goes to the diagnosis (run 41, new-module-used)", () => {
  const runs = [{ line: "node src/index.js", before: "Target: 21 C", now: "Target: 21.0 °C °C" }, { line: "node test.js", before: "ok", now: "ok" }];
  it("carries the part and what the program printed with and without the drafts, and is never tried on a copy", () => {
    const broken = programPartsUnmet(["Not as asked: Use it in src/index.js to print the target (the drafts have: + console.log(...))."], runs);
    expect(broken).toEqual([{ line: "node src/index.js", output: expect.stringMatching(/not met:\nNot as asked: Use it in src\/index\.js[\s\S]*printed:\nTarget: 21\.0 °C °C$/), before: "Target: 21 C", printsWrong: true }]);
  });
  it("leaves out parts about other files and other missing work", () => {
    expect(programPartsUnmet(["Not as asked: list each mode in README.md.", "Make `npm test` pass again"], runs)).toEqual([]);
  });
});
