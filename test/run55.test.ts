/**
 * Run 55, already-done: "Make sure toCelsius(212) returns 100 in src/convert.js." was researched by a sub-agent whose
 * whole task was "src/convert.js". It reviewed the file, reported "Missing input validation ... Suggested fix", was
 * sent back by the rule that looks up quoted source lines, and both versions of its report went on to the planner.
 */
import { describe, expect, it } from "vitest";
import { researchPurpose } from "../src/chat/coordinatorChat";
import { latestReports, learnedSoFar, researchFindings } from "../src/chat/scope";
import { ChatEntry } from "../src/chat/types";

const ASKED = "Make sure toCelsius(212) returns 100 in src/convert.js.";

describe("a researcher is told what the user asked", () => {
  it("gives the user's own message, word for word, after the task", () => {
    const purpose = researchPurpose("src/convert.js", ASKED);
    expect(purpose).toMatch(/^What this research is for\. The user's own message, word for word:\nMake sure toCelsius\(212\) returns 100 in src\/convert\.js\.\n\nYour task above is your part of it\. Report what the files show about what the user asks\. You only read/);
  });

  it("says nothing when there are no words of the user's, or when the question already holds them", () => {
    expect(researchPurpose("src/convert.js", undefined)).toBe("");
    expect(researchPurpose("src/convert.js", "  ")).toBe("");
    // A question the extension made from the user's words by rule (a batch of files, a question too wide to split).
    expect(researchPurpose(`Answer the user's question for each of these 2 file(s), and only these: "${ASKED}"\nFiles: a.js, b.js`, `${ASKED}\n`)).toBe("");
    expect(researchPurpose("Which modules\n  throw?", "Which modules throw?")).toBe("");
  });

  it("keeps a long message to a size a small model can carry", () => {
    expect(researchPurpose("src/a.js", "x".repeat(5000)).length).toBeLessThan(1800);
  });
});

describe("a report a sub-agent replaced is no longer what it says", () => {
  const entry = (e: Partial<ChatEntry>): ChatEntry => ({ id: String(Math.random()), time: "t", author: "agent", text: "", ...e }) as ChatEntry;
  const first = "src/convert.js:1: Missing input validation for non-numeric values. Suggested fix: add type checking.";
  const second = "src/convert.js:2: return ((f - 32) * 5) / 9; toCelsius(212) returns 100.";
  const scope = [
    entry({ author: "user", text: ASKED }),
    entry({ kind: "report", runId: "r1", taskId: "research-1", agentName: "src/convert.js", text: first }),
    entry({ kind: "review", author: "coordinator", runId: "r1", taskId: "research-1", text: "Sent back by rule." }),
    entry({ kind: "report", runId: "r1", taskId: "research-1", agentName: "src/convert.js", text: second }),
    entry({ kind: "report", runId: "r1", taskId: "research-2", agentName: "test.js", text: "test.js has no test for toCelsius." }),
  ];

  it("leaves the earlier version out of what the planner, the reviews and verification are given", () => {
    expect(latestReports(scope).map((e) => e.text)).toEqual([ASKED, "Sent back by rule.", second, "test.js has no test for toCelsius."]);
    const learned = learnedSoFar(scope)!;
    expect(learned).not.toMatch(/Missing input validation/);
    expect(learned).toBe(`- [report from sub-agent "src/convert.js"] ${second}\n- [report from sub-agent "test.js"] test.js has no test for toCelsius.`);
    expect(researchFindings(scope)).toBe(`- ${second}\n- test.js has no test for toCelsius.`);
  });

  it("keeps the reports of other runs, and what the coordinator added after a follow-up", () => {
    const more = [
      ...scope,
      entry({ kind: "report", runId: "r2", taskId: "research-1", agentName: "src/convert.js", text: "A later round's report." }),
      entry({ kind: "report", author: "coordinator", runId: "r1", taskId: "research-1", agentName: "src/convert.js", text: 'Update from "src/convert.js" after you talked with it again: it also rounds.' }),
    ];
    const learned = learnedSoFar(more)!;
    expect(learned).toMatch(/toCelsius\(212\) returns 100\.[\s\S]*A later round's report\.[\s\S]*it also rounds\./);
    expect(learned).not.toMatch(/Missing input validation/);
  });
});
