// Release helper for the two release workflows (.github/workflows/release-prepare.yml and release.yml),
// also runnable by hand. See docs/releasing.md.
//
//   node scripts/release.mjs prepare <patch|minor|major|X.Y.Z> [notes-file]
//     Bumps package.json and package-lock.json, adds a CHANGELOG.md section for the new version (from
//     notes-file, or a placeholder), and patches every version marker in README.md and docs/. Prints the
//     new version. Refuses a version that is not higher than the current one.
//   node scripts/release.mjs notes <X.Y.Z>
//     Prints the CHANGELOG.md section of that version (empty when there is none).
//   node scripts/release.mjs next <patch|minor|major|X.Y.Z>
//     Prints the version a prepare would make, changing nothing.
//   node scripts/release.mjs version
//     Prints the version in package.json.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import process from "process";
import { fileURLToPath } from "url";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
/** A version written in documentation: `<!-- release:version -->0.7.0<!-- /release:version -->`. */
const MARKER = /(<!-- release:version -->)\d+\.\d+\.\d+(<!-- \/release:version -->)/g;
const CHANGELOG_HEAD = "# Changelog\n\nEvery released version of Agentic Code, newest first. Each GitHub release carries the VSIX and its SHA-256 checksum.\n";

/** The version after `current` for a bump name, or the explicit version, which must be higher. */
export function nextVersion(current, bump) {
  const cur = parse(current);
  let next;
  if (bump === "major") next = [cur[0] + 1, 0, 0];
  else if (bump === "minor") next = [cur[0], cur[1] + 1, 0];
  else if (bump === "patch") next = [cur[0], cur[1], cur[2] + 1];
  else next = parse(bump);
  if (compare(next, cur) <= 0) throw new Error(`${next.join(".")} is not higher than the current version ${current}`);
  return next.join(".");
}

function parse(version) {
  const m = SEMVER.exec(String(version).trim().replace(/^v/, ""));
  if (!m) throw new Error(`"${version}" is not a version of the form X.Y.Z`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** CHANGELOG.md text with a section for `version` added above the newest one. */
export function addChangelogSection(text, version, date, notes) {
  // A "## " line inside the notes (GitHub's generated "## What's Changed") would end the section early.
  const body = (notes ?? "").trim().replace(/^## /gm, "### ") || "- Write what changed here before merging the release pull request.";
  const section = `## ${version} (${date})\n\n${body}\n`;
  if (!text || !text.trim()) return `${CHANGELOG_HEAD}\n${section}`;
  if (changelogSection(text, version) !== "") throw new Error(`CHANGELOG.md already has a section for ${version}`);
  const first = text.search(/^## /m);
  if (first < 0) return `${text.trimEnd()}\n\n${section}`;
  return `${text.slice(0, first)}${section}\n${text.slice(first)}`;
}

/** The body of the CHANGELOG.md section for `version`, or "" when there is none. */
export function changelogSection(text, version) {
  const lines = (text ?? "").split("\n");
  const start = lines.findIndex((l) => new RegExp(`^## \\[?${version.replace(/\./g, "\\.")}\\]?(\\s|$)`).test(l));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^## /.test(lines[i])) { end = i; break; }
  return lines.slice(start + 1, end).join("\n").trim();
}

/** Text with every version marker set to `version`. */
export function patchMarkers(text, version) {
  return text.replace(MARKER, `$1${version}$2`);
}

function docFiles(root) {
  const files = ["README.md"].map((f) => join(root, f)).filter((f) => existsSync(f));
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".md")) files.push(p);
    }
  };
  walk(join(root, "docs"));
  return files;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Applies a release to the repository at `root`. Returns the new version and the files it changed. */
export function prepare(root, bump, notes, date = new Date().toISOString().slice(0, 10)) {
  const pkgPath = join(root, "package.json");
  const pkg = readJson(pkgPath);
  const version = nextVersion(pkg.version, bump);
  const changed = [];

  pkg.version = version;
  writeJson(pkgPath, pkg);
  changed.push("package.json");

  const lockPath = join(root, "package-lock.json");
  if (existsSync(lockPath)) {
    const lock = readJson(lockPath);
    lock.version = version;
    if (lock.packages?.[""]) lock.packages[""].version = version;
    writeJson(lockPath, lock);
    changed.push("package-lock.json");
  }

  const logPath = join(root, "CHANGELOG.md");
  const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  writeFileSync(logPath, addChangelogSection(log, version, date, notes));
  changed.push("CHANGELOG.md");

  for (const file of docFiles(root)) {
    const text = readFileSync(file, "utf8");
    const patched = patchMarkers(text, version);
    if (patched !== text) {
      writeFileSync(file, patched);
      changed.push(file.slice(root.length + 1));
    }
  }
  return { version, changed };
}

function main(argv) {
  const [cmd, arg, notesFile] = argv;
  const root = process.cwd();
  if (cmd === "prepare" && arg) {
    const notes = notesFile ? readFileSync(notesFile, "utf8") : "";
    const { version, changed } = prepare(root, arg, notes);
    process.stderr.write(`Release ${version}: changed ${changed.join(", ")}\n`);
    process.stdout.write(`${version}\n`);
  } else if (cmd === "notes" && arg) {
    const logPath = join(root, "CHANGELOG.md");
    const text = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    const section = changelogSection(text, parse(arg).join("."));
    if (section) process.stdout.write(`${section}\n`);
  } else if (cmd === "next" && arg) {
    process.stdout.write(`${nextVersion(readJson(join(root, "package.json")).version, arg)}\n`);
  } else if (cmd === "version") {
    process.stdout.write(`${readJson(join(root, "package.json")).version}\n`);
  } else {
    process.stderr.write("usage: node scripts/release.mjs prepare <patch|minor|major|X.Y.Z> [notes-file] | next <patch|minor|major|X.Y.Z> | notes <X.Y.Z> | version\n");
    process.exit(2);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`release: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
