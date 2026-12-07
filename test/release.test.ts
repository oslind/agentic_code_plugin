/**
 * scripts/release.mjs, which the Prepare release and Release workflows run: the version bump, the
 * CHANGELOG.md section, the version markers in the docs, and the notes the GitHub release gets.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { addChangelogSection, changelogSection, nextVersion, patchMarkers, prepare } from "../scripts/release.mjs";

describe("nextVersion", () => {
  it("bumps by name", () => {
    expect(nextVersion("0.7.0", "patch")).toBe("0.7.1");
    expect(nextVersion("0.7.3", "minor")).toBe("0.8.0");
    expect(nextVersion("0.7.3", "major")).toBe("1.0.0");
  });

  it("takes an exact version, with or without a v", () => {
    expect(nextVersion("0.7.0", "0.7.5")).toBe("0.7.5");
    expect(nextVersion("0.7.0", "v1.0.0")).toBe("1.0.0");
  });

  it("refuses a version that is not higher, or not X.Y.Z", () => {
    expect(() => nextVersion("0.7.0", "0.7.0")).toThrow(/not higher/);
    expect(() => nextVersion("0.7.0", "0.6.9")).toThrow(/not higher/);
    expect(() => nextVersion("0.7.0", "0.8")).toThrow(/X\.Y\.Z/);
    expect(() => nextVersion("0.7.0", "0.8.0-beta")).toThrow(/X\.Y\.Z/);
  });
});

describe("CHANGELOG.md", () => {
  const log = "# Changelog\n\nIntro.\n\n## 0.7.0 (2026-12-05)\n\n- Old.\n\n### Sub\n\n- More.\n\n## 0.6.1 (2026-11-07)\n\n- Older.\n";

  it("adds the new section above the newest one", () => {
    const out = addChangelogSection(log, "0.8.0", "2026-12-20", "- New.");
    expect(out.indexOf("## 0.8.0 (2026-12-20)\n\n- New.\n")).toBeLessThan(out.indexOf("## 0.7.0"));
    expect(out.startsWith("# Changelog\n\nIntro.\n\n## 0.8.0")).toBe(true);
  });

  it("starts a file when there is none, and leaves a placeholder for empty notes", () => {
    const out = addChangelogSection("", "0.8.0", "2026-12-20", "  ");
    expect(out).toMatch(/^# Changelog\n/);
    expect(changelogSection(out, "0.8.0")).toMatch(/Write what changed here/);
  });

  it("keeps level-two headings in the notes from ending the section", () => {
    const out = addChangelogSection(log, "0.8.0", "2026-12-20", "## What's Changed\n* #63\n");
    expect(changelogSection(out, "0.8.0")).toBe("### What's Changed\n* #63");
  });

  it("refuses a second section for the same version", () => {
    expect(() => addChangelogSection(log, "0.7.0", "2026-12-20", "- x")).toThrow(/already has/);
  });

  it("reads one version's section, sub-headings included, and nothing for an unknown version", () => {
    expect(changelogSection(log, "0.7.0")).toBe("- Old.\n\n### Sub\n\n- More.");
    expect(changelogSection(log, "0.6.1")).toBe("- Older.");
    expect(changelogSection(log, "0.7")).toBe("");
    expect(changelogSection(log, "0.9.0")).toBe("");
  });
});

describe("version markers", () => {
  it("leaves the markers alone when they hold no version (docs that name the markers)", () => {
    const text = "between `<!-- release:version -->` and `<!-- /release:version -->` markers";
    expect(patchMarkers(text, "0.8.0")).toBe(text);
  });

  it("replaces every marked version and nothing else", () => {
    const text = "v <!-- release:version -->0.7.0<!-- /release:version --> and 0.7.0 and <!-- release:version -->0.6.1<!-- /release:version -->";
    expect(patchMarkers(text, "0.8.0")).toBe(
      "v <!-- release:version -->0.8.0<!-- /release:version --> and 0.7.0 and <!-- release:version -->0.8.0<!-- /release:version -->",
    );
  });
});

describe("prepare", () => {
  let root = "";
  afterEach(() => root && rmSync(root, { recursive: true, force: true }));

  it("bumps package.json and the lockfile, adds the CHANGELOG section and patches README and docs", () => {
    root = mkdtempSync(join(tmpdir(), "release-"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", version: "0.7.0" }, null, 2));
    writeFileSync(
      join(root, "package-lock.json"),
      JSON.stringify({ name: "x", version: "0.7.0", packages: { "": { name: "x", version: "0.7.0" }, "node_modules/a": { version: "0.7.0" } } }, null, 2),
    );
    writeFileSync(join(root, "README.md"), "Current: <!-- release:version -->0.7.0<!-- /release:version -->\n");
    mkdirSync(join(root, "docs", "sub"), { recursive: true });
    writeFileSync(join(root, "docs", "sub", "a.md"), "<!-- release:version -->0.7.0<!-- /release:version -->\n");
    writeFileSync(join(root, "docs", "b.md"), "No marker, 0.7.0 stays.\n");

    const { version, changed } = prepare(root, "patch", "- Fixed it.", "2026-12-20");

    expect(version).toBe("0.7.1");
    expect(changed.sort()).toEqual(["CHANGELOG.md", "README.md", join("docs", "sub", "a.md"), "package-lock.json", "package.json"].sort());
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe("0.7.1");
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
    expect([lock.version, lock.packages[""].version, lock.packages["node_modules/a"].version]).toEqual(["0.7.1", "0.7.1", "0.7.0"]);
    expect(changelogSection(readFileSync(join(root, "CHANGELOG.md"), "utf8"), "0.7.1")).toBe("- Fixed it.");
    expect(readFileSync(join(root, "README.md"), "utf8")).toContain(">0.7.1<");
    expect(readFileSync(join(root, "docs", "b.md"), "utf8")).toBe("No marker, 0.7.0 stays.\n");
  });
});

describe("the repository's own CHANGELOG.md", () => {
  it("has notes for the version in package.json", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(changelogSection(readFileSync("CHANGELOG.md", "utf8"), pkg.version)).not.toBe("");
  });
});
