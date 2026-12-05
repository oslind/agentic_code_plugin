import { describe, expect, it } from "vitest";
import { checkToolCall, isProtectedPath, isSensitivePath } from "../src/tools/policy";
import { toolCallSchema, workerTurnSchema } from "../src/tools/protocol";

const ctx = { fileScope: ["src/auth/**", "package.json"], allowedChecks: ["test", "lint"] };
const verdict = (call: unknown) => checkToolCall(toolCallSchema.parse(call), ctx).verdict;

describe("checkToolCall", () => {
  it("allows writes inside the task's scope", () => {
    expect(verdict({ tool: "write_file", path: "src/auth/login.ts", content: "" })).toBe("allow");
  });
  it("denies writes outside the scope and outside the workspace", () => {
    expect(verdict({ tool: "write_file", path: "src/ui/x.ts", content: "" })).toBe("deny");
    expect(verdict({ tool: "replace_in_file", path: "../x", search: "a", replace: "b" })).toBe("deny");
    expect(verdict({ tool: "write_file", path: "src/auth/../../etc/x", content: "" })).toBe("deny");
  });
  it("denies secrets and git internals even in scope", () => {
    expect(checkToolCall({ tool: "write_file", path: ".git/config", content: "" }, { ...ctx, fileScope: ["**"] }).verdict).toBe("deny");
    expect(verdict({ tool: "read_file", path: "src/auth/.env" })).toBe("deny");
  });
  it("asks before a sub-agent drafts a sensitive file, since checks would run with it (Gemini audit HIGH-1)", () => {
    expect(verdict({ tool: "write_file", path: "package.json", content: "{}" })).toBe("ask");
    expect(isSensitivePath("package.json")).toBe(true);
    for (const f of ["Makefile", "sub/CMakeLists.txt", "pyproject.toml", "setup.py", "tox.ini", "justfile", "Taskfile.yml", "build.gradle", "build.gradle.kts", "pom.xml", "Cargo.toml", "Dockerfile", "BUILD.bazel", "pkg/BUILD", "WORKSPACE", "MODULE.bazel", "defs.bzl", "SConstruct", "lib/SConscript", "Jenkinsfile", "azure-pipelines.yml"]) {
      expect(isSensitivePath(f), f).toBe(true);
    }
    expect(isSensitivePath("src/make.ts")).toBe(false);
    expect(isProtectedPath(".agentic/runs/x.json")).toBe(true);
    expect(isProtectedPath("src/a.ts")).toBe(false);
  });
  it("only runs configured checks", () => {
    expect(verdict({ tool: "run_check", name: "test" })).toBe("allow");
    expect(verdict({ tool: "run_check", name: "rm -rf /" })).toBe("deny");
  });
  it("allows reads anywhere in the workspace", () => {
    expect(verdict({ tool: "read_file", path: "src/ui/x.ts" })).toBe("allow");
  });
});

describe("workerTurnSchema", () => {
  it("rejects unknown tools", () => {
    expect(workerTurnSchema.safeParse({ thought: "x", call: { tool: "shell", cmd: "ls" } }).success).toBe(false);
  });
});

describe("reopened sub-agents", () => {
  it("must ask before every write and every command, even ones that are allowed in a run", () => {
    const ctx = { fileScope: ["src/**"], allowedChecks: ["test"], knownCommands: new Map([["test", "npm test"]]) };
    const write = { tool: "write_file" as const, path: "src/a.ts", content: "x" };
    const edit = { tool: "replace_in_file" as const, path: "src/a.ts", search: "a", replace: "b" };
    const known = { tool: "request_check" as const, name: "test", command: "npm test", reason: "verify" };
    expect(checkToolCall(write, ctx).verdict).toBe("allow");
    expect(checkToolCall(known, ctx).verdict).toBe("allow");
    const run = { tool: "run_check" as const, name: "test" };
    expect(checkToolCall(run, ctx).verdict).toBe("allow");
    for (const call of [write, edit, known, run]) expect(checkToolCall(call, { ...ctx, followUp: true }).verdict).toBe("ask");
    // The card names the real command, and an unknown check is still refused.
    expect(checkToolCall(run, { ...ctx, followUp: true })).toMatchObject({ reason: expect.stringContaining("`npm test`") });
    expect(checkToolCall({ tool: "run_check", name: "nope" }, { ...ctx, followUp: true }).verdict).toBe("deny");
    // Its file scope and the protected files still hold.
    expect(checkToolCall({ ...write, path: "README.md" }, { ...ctx, followUp: true }).verdict).toBe("deny");
    expect(checkToolCall({ ...write, path: "src/.env" }, { ...ctx, followUp: true }).verdict).toBe("deny");
  });
});

describe("the scripts of a run's acceptance checks", () => {
  it("can never be drafted by a sub-agent, whatever its files are", () => {
    for (const f of [".agentic-check-1.cjs", ".agentic-check-2.mjs", ".agentic-check-3.py", "sub/.agentic-check-1.cjs"]) expect(isProtectedPath(f), f).toBe(true);
    expect(isProtectedPath("agentic-check.js")).toBe(false);
    expect(checkToolCall({ tool: "write_file", path: ".agentic-check-1.cjs", content: "process.exit(0)" }, { fileScope: ["**"], allowedChecks: [] }).verdict).toBe("deny");
  });
});
