/**
 * A text check on check commands that refuses ones that obviously point
 * outside the project (absolute paths, `..`, `~`, variables, sudo/ssh).
 *
 * It is NOT a sandbox. Commands start in the project folder, but they run as
 * the user with the user's environment: `python -c ...`, `node -e ...`,
 * `curl`, or any script in the project can read other files and use the
 * network, and this check cannot see what they do. The real protection is
 * that every command waits for the user's approval unless the user turned
 * on "Run commands" in their own settings.
 */
/**
 * What an approval says about any command, truthfully (audit of PR #54): the scratch copy keeps pending changes
 * apart from the user's files, but it is not a sandbox. A command runs as the user and can change real files.
 */
export const COMMAND_RISK_PLAIN =
  "It is not sandboxed: like any command it runs as you, so it can read and change files anywhere your account can, your project included, and use the network. Only allow it if you trust it.";
/** The same warning for a command that runs in the scratch copy. Every command approval uses one of the two. */
export const COMMAND_RISK =
  "It runs in a copy of the project that has the pending changes, but that copy is not a sandbox: like any command it runs as you, so it can read and change files anywhere your account can, your project included, and use the network. Only allow it if you trust it.";

export function commandLeavesProject(command: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const raw = command.trim();
  if (!raw) return "The command is empty.";
  if (raw.length > 500) return "The command is too long.";
  if (/[\r\n]/.test(raw)) return "The command must be one line.";
  // Second audit of 0.7.0, F8: a bidi override or zero-width character makes an approval card show a command other
  // than the one that runs, so such a command is refused, not escaped.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return "The command contains a control or invisible character.";
  // Substitutions and variables can expand to any path, e.g. $HOME, $_, $(pwd)/.. or cmd.exe's %USERPROFILE%.
  // ($1 and the like stay allowed: awk '{print $1}' is common and they are not paths in a one-line command.)
  // Second audit of 0.7.0, F4: cmd.exe also expands %CD:~0,3% and other %...% forms, so on Windows any %...% pair is
  // refused (elsewhere date +"%Y%m%d" stays allowed).
  const cmdVariable = platform === "win32" ? /%[^%\s]+%/ : /%[A-Za-z_][\w()]+%|%[A-Za-z_][\w()]*:[^%]*%/;
  if (/`|\$\(|\$\{|\$[A-Za-z_]/.test(raw) || cmdVariable.test(raw)) return "Variables, `$(...)` and backticks are not allowed, because they can point outside the project.";
  // Gemini audit MED-5: quotes and backslashes join text in a shell (cat .""./x is cat ../x), so the path checks
  // also look at the command with them taken out.
  // cmd.exe drops a caret before any character (cd ^.^. is cd ..), so on Windows carets are taken out too.
  const bare = raw.replace(platform === "win32" ? /["'\\^]/g : /["'\\]/g, "");
  for (const c of raw === bare ? [raw] : [raw, bare]) {
    const outside = pathLeaves(c);
    if (outside) return outside;
  }
  if (/(^|[\s;&|(])(sudo|su|doas|ssh|scp|rsync|chroot)(\s|$)/.test(bare)) return "This command can reach outside the project.";
  // A bare cd (or pushd/chdir) goes to the home folder, or prints the folder on Windows.
  if (/(^|[;&|(])\s*(cd|pushd|chdir)\s*($|[;&|)])/i.test(bare)) return "`cd` with no folder goes to the home folder, which is outside the project.";
  // Downloaded text piped into a shell or interpreter runs code nobody has seen.
  if (/\|\s*(sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd|python3?|node|perl|ruby|php)(\.exe)?\b/i.test(bare)) return "Piping text into a shell or interpreter is not allowed, because it runs code nobody has seen.";
  return undefined;
}

/**
 * The path checks of commandLeavesProject. A path starts after a space, `=`, `:`, a quote, a bracket, a shell
 * operator, `,` or `{` (brace expansion: {cat,/etc/passwd}) or `@` (curl -d @/etc/passwd).
 */
function pathLeaves(c: string): string | undefined {
  // Second audit of 0.7.0, F4: `..` as any path segment, also after a folder (src/../..).
  if (/(^|[\s=:'"(;&|<>,{@[\\/])\.\.(?=$|[\\/\s'";&|<>),}\]])/.test(c)) return "`..` is not allowed, because it leads out of the project.";
  if (/(^|[\s=:'"(;&|<>,{@[])~(?=$|[\\/\s'";&|<>),}\]])/.test(c) || /(^|[\s=:'"(;&|<>,{@[])~[A-Za-z_]/.test(c)) return "`~` (the home folder) is outside the project.";
  // Absolute paths. /dev/null is the one exception, for discarding output.
  const withoutNull = c.replace(/(^|[\s=:'"(;&|<>,{@[])\/dev\/null(?=$|[\s'";&|<>)])/g, "$1");
  if (/(^|[\s=:'"(;&|<>,{@[])\//.test(withoutNull)) return "Absolute paths are not allowed; use paths relative to the project.";
  if (/(^|[\s=:'"(;&|<>,{@[])[A-Za-z]:[\\/]/.test(c) || /(^|[\s'"])\\\\/.test(c)) return "Absolute paths are not allowed; use paths relative to the project.";
  return undefined;
}
