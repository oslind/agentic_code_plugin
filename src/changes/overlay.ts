import picomatch from "picomatch";
import { PendingChange } from "../state/types";
import { normalizeWorkspacePath } from "../tools/paths";
import { FileHead, ProjectFiles, readIfThere, SandboxError, WorkspaceSandbox } from "../tools/sandbox";

/** One draft of a sub-agent, as saved in its checkpoint. */
export interface DraftSnapshot {
  path: string;
  original: string | null;
  content: string;
  /** What the draft was built on (see PendingChange.basis), so a resumed draft is still combined, not swapped in. */
  basis?: string | null;
}

/**
 * The project as one sub-agent sees it: the files on disk, plus changes that
 * earlier tasks of the run proposed, plus this sub-agent's own writes.
 * Writes never reach the disk here; they become pending changes the user
 * reviews. Paths are still checked against the real project folder, so a
 * pending change can never point outside it.
 */
export class OverlayFiles implements ProjectFiles {
  /** This sub-agent's writes, by normalized path. */
  readonly writes = new Map<string, string>();
  /** The text on disk when a file was first written here; null if it did not exist. */
  private readonly originals = new Map<string, string | null>();
  /** What this sub-agent saw when it first wrote a file: an earlier draft of the run, or the file on disk (null if none). */
  private readonly bases = new Map<string, string | null>();

  constructor(
    private readonly disk: WorkspaceSandbox,
    /** Pending changes from earlier tasks of the run, by path. */
    private readonly base: ReadonlyMap<string, string> = new Map(),
  ) {}

  get root(): string {
    return this.disk.root;
  }

  private norm(relPath: string): string {
    const p = normalizeWorkspacePath(relPath);
    if (!p) throw new SandboxError(`'${relPath}' is outside the workspace`);
    return p;
  }

  async readFile(relPath: string, maxBytes?: number): Promise<string> {
    const p = this.norm(relPath);
    const own = this.writes.get(p) ?? this.base.get(p);
    return own ?? this.disk.readFile(p, maxBytes);
  }

  async readHead(relPath: string, maxBytes: number): Promise<FileHead> {
    const p = this.norm(relPath);
    const own = this.writes.get(p) ?? this.base.get(p);
    if (own === undefined) return this.disk.readHead(p, maxBytes);
    const bytes = Buffer.from(own, "utf8");
    return { text: bytes.subarray(0, maxBytes).toString("utf8"), size: bytes.length, truncated: bytes.length > maxBytes };
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const p = this.norm(relPath);
    // Confinement is checked against the real folder even though nothing is written yet.
    await this.disk.resolveForWrite(p);
    // Null only for a file that is not there. One that cannot be read whole is not a new file (Gemini audit, F-11).
    if (!this.originals.has(p)) this.originals.set(p, await readIfThere(this.disk, p));
    if (!this.bases.has(p)) this.bases.set(p, this.base.get(p) ?? this.originals.get(p) ?? null);
    this.writes.set(p, content);
  }

  async listFiles(glob = "**", limit = 2000, onSkipped?: (rel: string, why: string) => void): Promise<string[]> {
    const onDisk = await this.disk.listFiles(glob, limit, onSkipped);
    const match = picomatch(glob, { dot: true });
    const extra = [...this.base.keys(), ...this.writes.keys()].filter((p) => match(p));
    return [...new Set([...onDisk, ...extra])].sort().slice(0, limit);
  }

  /**
   * The user accepted this text for `relPath` while the sub-agent was still
   * working, so it is on disk now. Later drafts are compared with it.
   */
  rebase(relPath: string, onDisk: string): void {
    this.originals.set(this.norm(relPath), onDisk);
    this.bases.set(this.norm(relPath), onDisk);
  }

  /** The text this sub-agent's draft of `relPath` was built on. See {@link PendingChange.basis}. */
  basisOf(relPath: string): string | null | undefined {
    return this.bases.get(this.norm(relPath));
  }

  /** This sub-agent's writes with the text each file had before, so they can be restored after a restart. */
  snapshot(): DraftSnapshot[] {
    return [...this.writes].map(([p, content]) => ({ path: p, original: this.originals.get(p) ?? null, content, basis: this.bases.get(p) }));
  }

  /**
   * Puts back writes saved by snapshot(), for a sub-agent that continues
   * after VS Code restarted. Paths are checked like any write.
   */
  async restore(drafts: DraftSnapshot[]): Promise<void> {
    for (const d of drafts) {
      const p = this.norm(d.path);
      await this.disk.resolveForWrite(p);
      this.originals.set(p, d.original);
      this.bases.set(p, d.basis !== undefined ? d.basis : (this.base.get(p) ?? d.original));
      this.writes.set(p, d.content);
    }
  }

  /** Every file this sub-agent and the tasks before it changed, with its current text. For checks. */
  allChanges(): Map<string, string> {
    return new Map([...this.base, ...this.writes]);
  }

  /**
   * This sub-agent's writes as pending changes. Writes that ended up identical to the file on disk are left out, and
   * so are writes identical to the text it built on (an earlier task's draft): the sub-agent changed nothing there.
   *
   * Comparison on tomlkit, attempt 23: a task's writes of items.py ended where an earlier task's draft had left the
   * file. Its draft was recorded all the same and took the earlier one's place, its review was shown the earlier
   * task's change as its own and accepted it, and the final reply claimed a change nobody made. Now the earlier
   * draft keeps its place, and this sub-agent has no draft of that file.
   */
  pending(taskId: string): PendingChange[] {
    const out: PendingChange[] = [];
    for (const [p, proposed] of this.writes) {
      const original = this.originals.get(p) ?? null;
      // Run 10, already-done: a file written back as it was, but without its final newline, showed as "updated".
      if (sameText(original, proposed) || sameText(this.bases.get(p), proposed)) continue;
      out.push({ path: p, taskId, original, proposed, status: "pending" });
    }
    return out;
  }

  /**
   * This sub-agent's own change: its pending changes, each against the text it built on (an earlier task's draft,
   * or the file on disk) instead of the file on disk. What earlier tasks drafted is not in it. For its review.
   */
  ownChanges(taskId: string): PendingChange[] {
    return this.pending(taskId).map((c) => {
      const basis = this.bases.get(c.path);
      return basis === undefined ? c : { ...c, original: basis };
    });
  }
}

/** The same text, or the same but for whitespace at the end. */
function sameText(a: string | null | undefined, b: string): boolean {
  return a !== undefined && a !== null && (a === b || a.replace(/\s+$/, "") === b.replace(/\s+$/, ""));
}

/** The run's pending changes that later tasks build on, by path. Rejected changes are left out; accepted ones are on disk. */
export function pendingBase(changes: PendingChange[] | undefined): Map<string, string> {
  return new Map((changes ?? []).filter((c) => c.status === "pending").map((c) => [c.path, c.proposed]));
}

/**
 * The pending changes as they would be with the drafts of `tasks` taken back, by path: where one of those tasks'
 * drafts is the one that waits for a file, the other sub-agent's draft it replaced or was combined with waits again
 * (`under`), and a file with nothing under it is left out, so it reads as it is on disk. This is what
 * TaskStore.setAsideDrafts leaves when it is called for those tasks until none of their drafts waits, without
 * changing anything.
 */
export function pendingWithout(changes: PendingChange[] | undefined, tasks: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of changes ?? []) {
    if (c.status !== "pending") continue;
    let kept: PendingChange | undefined = c;
    while (kept && tasks.has(kept.taskId)) kept = kept.under;
    if (kept) out.set(c.path, kept.proposed);
  }
  return out;
}
