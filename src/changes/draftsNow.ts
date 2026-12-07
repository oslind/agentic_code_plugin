import { createHash } from "crypto";
import { safeFileName } from "../context/untrusted";

/**
 * The drafted files in the copy a command is about to run in: files the user has not accepted, which the command
 * can load and run. Second audit of 0.7.0, F2: an approval of `npm test` is an approval to run these, so the card
 * says how many there are, and a remembered approval holds only while they stay exactly as they were.
 */
export interface DraftsNow {
  count: number;
  /** The drafted paths, sorted. */
  paths: string[];
  /** A hash of every drafted path and its text. Two copies with the same drafts have the same one. */
  fingerprint: string;
}

export function draftsOf(changes: ReadonlyMap<string, string>): DraftsNow {
  const paths = [...changes.keys()].sort();
  const hash = createHash("sha256");
  for (const p of paths) {
    const text = changes.get(p)!;
    // Lengths first, so no path or text can be read as part of another.
    hash.update(`${Buffer.byteLength(p)}:${Buffer.byteLength(text)}:`).update(p).update(text);
  }
  return { count: paths.length, paths, fingerprint: hash.digest("hex") };
}

export const NO_DRAFTS: DraftsNow = draftsOf(new Map());

/**
 * What an approval card says about the drafts a command will run, in fixed wording with escaped file names.
 * `again` is set when the same command was allowed for the rest of the run before, for other drafts.
 */
export function draftsLine(drafts: DraftsNow | undefined, again = false): string {
  const before = again ? "You allowed this command earlier in this run, but the drafts have changed since, so I ask again. " : "";
  if (!drafts) return before;
  if (drafts.count === 0) return `${before}No drafted files are in the copy it runs in. `;
  const shown = drafts.paths.slice(0, 3).map(safeFileName).join(", ");
  const more = drafts.count > 3 ? ` and ${drafts.count - 3} more` : "";
  return `${before}The copy it runs in holds ${drafts.count} drafted file${drafts.count === 1 ? "" : "s"} you have not accepted (${shown}${more}), and the command can run ${drafts.count === 1 ? "it" : "them"}. `;
}
