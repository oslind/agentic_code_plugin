import * as path from "path";
import { promises as fs } from "fs";
import picomatch from "picomatch";

/**
 * Line breaks, tabs and other control characters, Unicode format characters
 * (bidi overrides, zero-width) and line/paragraph separators. External audit
 * of 0.7.0, finding 1: picomatch (through 4.0.7, the latest release, CVE-2026-138148)
 * lets "**" skip a path segment that holds a line break, so "src/a\n/.env"
 * did not match "**\/.env". Such names are refused before any glob sees them.
 */
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Whether a path holds a character that glob matching cannot be trusted with (see CONTROL). */
export function hasControlChars(p: string): boolean {
  return CONTROL.test(p);
}

/**
 * Normalizes a model-supplied path to a POSIX path relative to the workspace.
 * Returns undefined for anything that could escape it, and for any path with
 * a control character (hasControlChars), so no policy check ever matches one.
 */
export function normalizeWorkspacePath(p: string): string | undefined {
  if (hasControlChars(p)) return undefined;
  const trimmed = p.trim().replace(/\\/g, "/");
  if (trimmed === "" || path.posix.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    return undefined;
  }
  const normal = path.posix.normalize(trimmed).replace(/^\.\//, "");
  if (normal === "." || normal === ".." || normal.startsWith("../")) {
    return undefined;
  }
  return normal.replace(/\/+$/, "");
}

export function matchesAny(file: string, globs: string[], options: { nocase?: boolean } = {}): boolean {
  return globs.length > 0 && picomatch(globs, { dot: true, nocase: options.nocase ?? false })(file);
}

/** The literal directory prefix of a glob, up to its first wildcard segment. */
export function staticPrefix(glob: string): string {
  const segments = glob.split("/");
  const fixed: string[] = [];
  for (const s of segments) {
    if (/[*?[\]{}()!]/.test(s)) break;
    fixed.push(s);
  }
  return fixed.join("/");
}

/**
 * Conservative check for whether two sets of globs could match the same file.
 * It may report overlap that is not real, never the other way round.
 */
export function scopesOverlap(a: string[], b: string[]): boolean {
  return a.some((ga) => b.some((gb) => globsOverlap(ga, gb)));
}

function globsOverlap(a: string, b: string): boolean {
  const pa = staticPrefix(a);
  const pb = staticPrefix(b);
  const aLiteral = pa === a;
  const bLiteral = pb === b;
  if (aLiteral && bLiteral) return a === b;
  if (aLiteral) return matchesAny(a, [b]);
  if (bLiteral) return matchesAny(b, [a]);
  // Two wildcards: they can meet if one fixed directory contains the other.
  return pa === "" || pb === "" || pa === pb || pa.startsWith(pb + "/") || pb.startsWith(pa + "/");
}

/**
 * Paths of picked files relative to a folder, for attaching to a prompt.
 * Links are followed first, so a link inside the folder that points outside
 * is dropped like any other file outside it.
 */
export async function relativeInside(realRoot: string, files: string[], realpath: (p: string) => Promise<string> = (p) => fs.realpath(p)): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) {
    const real = await realpath(f).catch(() => undefined);
    if (!real) continue;
    const rel = normalizeWorkspacePath(path.relative(realRoot, real));
    if (rel) out.push(rel);
  }
  return [...new Set(out)];
}
