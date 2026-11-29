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
