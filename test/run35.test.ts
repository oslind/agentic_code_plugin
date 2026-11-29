import { describe, expect, it } from "vitest";
import { checkCitations, citationFeedback, misquoteFacts, repeatsMisquote } from "../src/context/citations";

/** Run 35, research-sed: the answer "no spelling mistakes" rested on a quote of README.md with the typo corrected. */
const readme = "# Thermostat\n\nA small heating controler. Run the tests with `node test.js`.\n";
const report = "The README.md file contains 4 lines:\n\nREADME.md:1: # Thermostat\nREADME.md:3: A small heating controller. Run the tests with `node test.js`.\n";
const read = async (p: string) => (p === "README.md" ? readme : undefined);

describe("run 35: a misquoted source is shown with the file's real line", () => {
  it("finds the misquote and the line it meant", async () => {
    const c = await checkCitations(report, read);
    expect(c.missing).toHaveLength(1);
    expect(c.missing[0]!.real).toEqual({ line: 3, text: "A small heating controler. Run the tests with `node test.js`." });
  });

  it("the send-back shows the whole quote and the file's line, not only the backticked part", async () => {
    const c = await checkCitations(report, read);
    const text = citationFeedback(c.missing);
    expect(text).toContain("A small heating controller. Run the tests with");
    expect(text).toContain("The file's line 3 reads: A small heating controler.");
  });

  it("the answer writer is told what the file really says, fenced", async () => {
    const facts = misquoteFacts([await checkCitations(report, read)])!;
    expect(facts).toContain("really reads: A small heating controler.");
    expect(facts).toContain("<untrusted_data");
    expect(misquoteFacts([{ found: [], missing: [] }])).toBeUndefined();
  });

  it("an answer that repeats the misquote is caught; one that uses the file's line is not", async () => {
    const c = [await checkCitations(report, read)];
    expect(repeatsMisquote(c, 'No spelling mistakes were found. The file contains "A small heating controller. Run the tests with `node test.js`".')).toHaveLength(1);
    expect(repeatsMisquote(c, "README.md line 3 has 'controler', which should be 'controller': sed -i 's/controler/controller/' README.md")).toHaveLength(0);
    expect(repeatsMisquote(c, "No spelling mistakes were found.")).toHaveLength(0);
  });
});

import { KEPT_FACTS, withKeptFacts } from "../src/chat/compaction";
import { ChatEntry } from "../src/chat/types";

describe("run 37b, long-conversation: code an earlier answer quoted is kept through compaction", () => {
  const e = (author: ChatEntry["author"], text: string): ChatEntry => ({ id: text.slice(0, 8), time: 0, author, text }) as ChatEntry;
  const turns = [
    e("user", "What is the default heating target in this project?"),
    e("coordinator", "The default heating target temperature is 21°C, set in src/thermostat.js.\n- src/thermostat.js:2 defines `const DEFAULT_TARGET = 21;`\nSources checked by rule: 1 of the 1 line(s) of code `x` the sub-agents quoted are in the files they named."),
    e("user", "How much lower is the target in night mode?"),
    e("coordinator", "Night mode lowers it by 3 degrees."),
  ];

  it("adds the cited line the summary lost, and not the sources note", () => {
    const out = withKeptFacts("User's goals and wishes:\n- asked about the thermostat\nDone so far:\n- night mode lowers it by 3", { turns }, 300);
    expect(out).toContain(`${KEPT_FACTS}\n- src/thermostat.js:2 defines \`const DEFAULT_TARGET = 21;\``);
    expect(out).not.toMatch(/Sources checked by rule/);
  });

  it("adds nothing the summary already holds", () => {
    const out = withKeptFacts("Done so far:\n- src/thermostat.js:2 defines `const DEFAULT_TARGET = 21;`", { turns }, 300);
    expect(out).not.toContain(KEPT_FACTS);
  });

  it("keeps the lines from an earlier compaction when the model drops them", () => {
    const earlier = `Done so far:\n- a\n\n${KEPT_FACTS}\n- src/thermostat.js:2 defines \`const DEFAULT_TARGET = 21;\``;
    const out = withKeptFacts("Done so far:\n- other things", { turns: [e("coordinator", "No code here.")], earlier }, 300);
    expect(out).toContain("- src/thermostat.js:2 defines `const DEFAULT_TARGET = 21;`");
    expect(out.split(KEPT_FACTS)).toHaveLength(2);
  });

  it("stays within the summary's limit", async () => {
    const { estimateTokens } = await import("../src/context/budget");
    const long = "Done so far:\n" + "- something was done in the project here\n".repeat(80);
    const out = withKeptFacts(long, { turns }, 300);
    expect(estimateTokens(out)).toBeLessThanOrEqual(310);
    expect(out).toContain("DEFAULT_TARGET = 21");
  });
});

import { citedCode } from "../src/context/citations";
import { buildVerifyMessages } from "../src/coordinator/verify";

describe("run 37c, readme-section: verification sees the code the findings cite", () => {
  const thermostat = "const DEFAULT_TARGET = 21;\n\nfunction targetTemp(mode) {\n  return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;\n}\n\nmodule.exports = { targetTemp, DEFAULT_TARGET };\n";
  const report = "The code defines one mode:\n\n- night mode: targets 18°C\n\nSource: src/thermostat.js:4: function targetTemp(mode) {\nSource: src/thermostat.js:5:   return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;";
  const read = async (p: string) => (p === "src/thermostat.js" ? thermostat : undefined);

  it("reads the cited lines with two lines around each, numbered", async () => {
    const code = (await citedCode(report, read))!;
    expect(code).toContain("## src/thermostat.js");
    expect(code).toContain("1: const DEFAULT_TARGET = 21;");
    expect(code).toContain("6: ");
    expect(code).toContain("4:   return mode === 'night' ? DEFAULT_TARGET - 3 : DEFAULT_TARGET;");
    expect(code).not.toContain("7:");
    expect(await citedCode("no citations here", read)).toBeUndefined();
    expect(await citedCode("missing.js:3: x = 1", read)).toBeUndefined();
  });

  it("puts them in the verification prompt, fenced, with the counting rule", async () => {
    const msgs = buildVerifyMessages({ request: "r", userMessages: ["Add a section called 'Modes' to README.md that lists each mode with its target temperature."], tasks: [], checks: [], round: 1, drafts: "## README.md\n+ ## Modes\n+ - night mode: 18°C", findings: report, findingsCode: await citedCode(report, read) } as never, 16000);
    const text = msgs.map((m) => m.content).join("\n");
    expect(text).toContain("the project's code at the lines the findings cite");
    expect(text).toContain("the default too");
  });
});
