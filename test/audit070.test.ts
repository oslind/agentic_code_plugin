/**
 * External security audits of release 0.7.0 (2026-12-07): regression tests.
 * Finding 1: picomatch (through 4.0.7, CVE-2026-138148) lets "**" skip a path segment that holds a line break,
 * so a secret below such a folder did not match "**\/.env". Paths with control characters are refused before any
 * glob sees them, and count as secret wherever the file system lists them.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import picomatch from "picomatch";
import { afterEach, describe, expect, it } from "vitest";
import { ScratchCopy } from "../src/changes/scratch";
import { hasControlChars, normalizeWorkspacePath } from "../src/tools/paths";
import { checkToolCall, isProtectedPath, isSecretPath } from "../src/tools/policy";
import { WorkspaceSandbox } from "../src/tools/sandbox";
import { executeTool } from "../src/worker/tools";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "audit070-")));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text);
  }
  return root;
}

const BREAKS = ["\n", "\r", "\r\n", "\u2028", "\u2029", "\u0085", "\t", "\u0000", "\u202e", "\u200b"];
const SECRETS = (b: string) => [`src/private${b}/.env`, `a${b}b/.ssh/id_rsa`, `x/${b}/credentials.json`, `deep/er${b}/k/.aws/credentials`, `c${b}/server.pem`];

describe("finding 1: secret files below a folder whose name holds a line break", () => {
  it("the glob library really has the gap, so the extension must not rely on it", () => {
    // If this starts failing, picomatch was fixed upstream: keep the checks below anyway.
    expect(picomatch("**/.env", { dot: true })("src/private\n/.env")).toBe(false);
  });

  it("refuses model-supplied paths with control characters before any policy check", () => {
    for (const b of BREAKS) {
      expect(hasControlChars(`src/a${b}b.js`), JSON.stringify(b)).toBe(true);
      expect(normalizeWorkspacePath(`src/a${b}b.js`), JSON.stringify(b)).toBeUndefined();
    }
    expect(normalizeWorkspacePath("src/a b.js")).toBe("src/a b.js");
    expect(hasControlChars("src/åäö/日本.js")).toBe(false);
  });

  it("counts every such path as secret and protected, and the policy denies reads and writes", () => {
    for (const b of BREAKS) {
      for (const p of SECRETS(b)) {
        expect(isSecretPath(p), JSON.stringify(p)).toBe(true);
        expect(isProtectedPath(p), JSON.stringify(p)).toBe(true);
        for (const call of [
          { tool: "read_file" as const, path: p },
          { tool: "read_files" as const, paths: ["src/ok.js", p] },
          { tool: "write_file" as const, path: p, content: "x" },
          { tool: "search" as const, query: "x", glob: p },
          { tool: "list_files" as const, glob: p },
        ]) {
          const d = checkToolCall(call, { fileScope: ["**"], allowedChecks: [] });
          expect(d.verdict, `${call.tool} ${JSON.stringify(p)}`).toBe("deny");
          // The refusal escapes the path, so the name cannot start a line of its own.
          if (d.verdict === "deny") expect(hasControlChars(d.reason)).toBe(false);
        }
      }
    }
  });

  it.runIf(process.platform !== "win32")("a real file below such a folder is never read, listed, searched or copied", async () => {
    const root = await project({ "src/private\n/.env": "TOKEN=hunter2\n", "src/ok.js": "const TOKEN = 1;\n" });
    const sandbox = await WorkspaceSandbox.create(root);
    await expect(sandbox.readFile("src/private\n/.env")).rejects.toThrow(/cannot be read/);
    expect(await sandbox.listFiles("**")).toEqual(["src/ok.js"]);
    const ctx = { sandbox, checks: [] };
    for (const call of [
      { tool: "search" as const, query: "TOKEN" },
      { tool: "list_files" as const, glob: "**" },
      { tool: "read_file" as const, path: "src/private\n/.env" },
      { tool: "read_files" as const, paths: ["src/private\n/.env"] },
    ]) {
      const out = await executeTool(call, ctx);
      expect(out.output, call.tool).not.toContain("hunter2");
      expect(out.output, call.tool).not.toMatch(/private\n/);
    }
    const copy = await new ScratchCopy(root, ["t"], []).sync(new Map());
    expect(await fs.readdir(path.join(copy, "src"))).toEqual(["ok.js"]);
  });
});
