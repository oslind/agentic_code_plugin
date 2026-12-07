import { DraftsNow } from "../changes/draftsNow";

/** Who holds a remembered approval for the coordinator's own commands (acceptance checks, verification, probes). */
export const COORDINATOR = "coordinator";

/** What "Allow for the rest of this run" covers, in fixed wording on every card that offers it. */
export const REMEMBER_NOTE = "\"Allow for the rest of this run\" covers this command by me while the drafts stay as they are now; I ask again when they change.";

/**
 * The commands the user allowed "for the rest of this run". Second audit of 0.7.0, F2 (Oskar chose "Tighten
 * approvals", 2026-12-07): an approval was kept by command text alone, so the same text later ran other code, for any
 * sub-agent. Now it belongs to the one who asked (a sub-agent, or the coordinator) and holds only while the drafts
 * in the copy are exactly the ones it was given for.
 */
export class RunApprovals {
  /** "holder\0command" to the fingerprint of the drafts the approval was given for. */
  private readonly remembered = new Map<string, string>();
  /** Commands that ran because "Run commands" was on. They run again without asking only while it stays on. */
  private readonly bySwitch = new Set<string>();

  private key(holder: string, command: string): string {
    return `${holder}\u0000${command}`;
  }

  /**
   * Whether this holder may run the command on these drafts without asking again: the drafts are the ones the
   * approval was given for, or the copy holds no drafts at all (then the command runs only the project's own
   * accepted files, which every approval of it covers). Never the other way round: an approval given for the
   * project as it is does not cover drafts.
   */
  allows(holder: string, command: string, drafts: DraftsNow | undefined): boolean {
    // Drafts not known: nothing remembered can be shown to cover them, so the user is asked (fail closed).
    if (!drafts) return false;
    const had = this.remembered.get(this.key(holder, command));
    return had !== undefined && (had === drafts.fingerprint || drafts.count === 0);
  }

  /** Whether this holder was allowed the command before, for drafts that have changed since. */
  stale(holder: string, command: string, drafts: DraftsNow | undefined): boolean {
    if (!drafts) return false;
    const had = this.remembered.get(this.key(holder, command));
    return had !== undefined && !this.allows(holder, command, drafts);
  }

  remember(holder: string, command: string, drafts: DraftsNow | undefined): void {
    if (!drafts) return;
    this.remembered.set(this.key(holder, command), drafts.fingerprint);
  }

  /** A command "Run commands" let through, such as a check a sub-agent added while the switch was on. */
  rememberSwitch(command: string): void {
    this.bySwitch.add(command);
  }

  /** Whether the switch covers this command: it must be on now, and have let the command through before. */
  allowsBySwitch(commandsSwitch: boolean, command: string): boolean {
    return commandsSwitch && this.bySwitch.has(command);
  }
}
