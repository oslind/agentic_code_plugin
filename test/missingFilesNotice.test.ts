/**
 * Comparison attempt 5 (tomlkit, 2026-12-08): the final reply said "Created tests/test_container.py (basic
 * imports/tests)", taken from a sub-agent's report. No such file was in the project and no draft of it was ever
 * made. A file the reply names by its path is looked up, and the reply starts with what the lookup found.
 */
import { describe, expect, it } from "vitest";
import { filesNotThere, withMissingFilesNotice } from "../src/chat/runLoop";
import { pathsNamed } from "../src/coordinator/runFacts";

const REPLY = [
  "- **Analysis completed**:",
  "  - Refactored Parser._parse_string (lines 871-893) in tomlkit/parser.py for readability.",
  "  - Created tests/test_container.py (basic imports/tests).",
  "- **Failed/unfinished**:",
  "  - Tests/test_container.py and tests/test_container_updates.py failed due to IndentationError in container.py.",
  "See https://example.org/docs/guide.html and ../other/notes.md.",
].join("\n");
const PROJECT = ["tomlkit/parser.py", "tomlkit/container.py", "tests/test_container_updates.py", "README.md"];
const onDisk = (files: string[]) => async (p: string) => !files.includes(p);

describe("the file paths a text names", () => {
  it("are the ones with a folder in front, each once, without addresses and paths that lead out of the project", () => {
    expect(pathsNamed(REPLY)).toEqual(["tomlkit/parser.py", "tests/test_container.py", "Tests/test_container.py", "tests/test_container_updates.py"]);
    expect(pathsNamed("Run ./scripts/build.sh, then see container.py and v1.2.")).toEqual(["scripts/build.sh"]);
  });
});

describe("a final reply that names a file which is not there (comparison attempt 5)", () => {
  it("names the file that is neither in the project nor drafted, once, whatever its letter case in the reply", async () => {
    expect(await filesNotThere(REPLY, [], PROJECT, onDisk(PROJECT))).toEqual(["tests/test_container.py"]);
  });

  it("leaves a file alone that the run drafted, in any state", async () => {
    expect(await filesNotThere(REPLY, ["tests/test_container.py"], PROJECT, onDisk(PROJECT))).toEqual([]);
  });

  it("takes a path as there with folders above it left out, or with a folder in front of the project's own path", async () => {
    const project = ["src/tomlkit/parser.py", "docs/guide.md", "a.js"];
    expect(await filesNotThere("Changed tomlkit/parser.py and myproject/docs/guide.md.", [], project, onDisk(project))).toEqual([]);
    // A file at the top of the project does not stand for every file of that name.
    expect(await filesNotThere("Added lib/a.js.", [], project, onDisk(project))).toEqual(["lib/a.js"]);
  });

  it("says nothing about a path that is on disk though not listed, or that cannot be looked up", async () => {
    expect(await filesNotThere("Built dist/bundle.js.", [], PROJECT, async () => false)).toEqual([]);
    expect(
      await filesNotThere("Built dist/bundle.js.", [], PROJECT, async () => {
        throw new Error("no access");
      }),
    ).toEqual([]);
  });

  it("starts the reply with what was looked up, and with what follows if the reply says the file was made", () => {
    const out = withMissingFilesNotice(REPLY, ["tests/test_container.py"]);
    expect(out).toBe(`\`tests/test_container.py\` is not in your project, and no draft of this run creates it: where the reply below says it was created or changed, that did not happen.\n\n${REPLY}`);
    expect(withMissingFilesNotice("x", ["a/b.py", "c/d.py"])).toMatch(/^`a\/b\.py`, `c\/d\.py` are not in your project, and no draft of this run creates them: where the reply below says they were created or changed/);
    expect(withMissingFilesNotice(REPLY, [])).toBe(REPLY);
  });
});
