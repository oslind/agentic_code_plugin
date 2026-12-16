# Security notes

What Agentic Code protects, what it cannot protect, and the settings that change it. The README has a one-line summary; [features.md](features.md) has the longer version of each point.

## Scratch copies

Commands (checks, and commands sub-agents run with `run_command`) run in a scratch copy of the project with the pending drafts written in, so they never change your files.

- **Where.** Copies live in VS Code's storage for the extension (`<globalStorage>/scratch/<project>-<hash>/<run>/<task>`), never under the project. In 0.6.1 and earlier they were under `<project>/.agentic/scratch`, and a repository with a tracked link such as `.agentic -> /tmp` could move the copy, and the commands, somewhere else. Nothing in the project decides the location now.
- **Checks on the way.** Every folder level below the extension's folder is checked with `lstat` before anything is created, copied or deleted: a link or anything that is not a plain folder is refused, and the folder may not be inside the project or hold it. Task ids that are not plain names are replaced by a hash, so they cannot add levels.
- **When.** A verification copy is made only after you approve its first check. A sub-agent's copy is made when its first command or check runs.
- **What is left out.** Files that may hold secrets (see below), `.git`, `.agentic`, and anything matching `agentic.scratch.exclude`. Dependency folders named in `agentic.scratch.linkDirs` (empty by default) are linked, not copied; a linked folder is the real one, so a command can change it in the project. Any other link inside the project is copied as the file or folder it points to, never kept as a link, so a command in the copy cannot write through it; excludes and skipped folders are matched on both the link's path and where it really leads.
- **Linked dependency folders.** A folder named in `agentic.scratch.linkDirs` is linked whole only when nothing in it is a secret file, a link that leaves the project, or a link whose target does not exist (a command could create that target). Otherwise it is rebuilt entry by entry without those. This is judged by the project's real path, so it also holds when the project folder is opened through a link.
- **Budget.** One copy may hold at most `agentic.scratch.maxFiles` files (default 50,000) and `agentic.scratch.maxMegabytes` (default 1024). All copies that exist at the same time may hold at most `agentic.scratch.maxTotalMegabytes` (default 4096). A project over the budget gets a clear error naming the setting, and the partial copy is removed. All four settings, and `agentic.scratch.exclude`, count in user settings only.
- **Left-over copies.** A copy is removed when its task ends. Copies left behind by a window that closed mid-run are removed after a day, when the extension starts.

## Reading files

Sub-agents read files through the workspace sandbox, which follows links to their real location and refuses anything outside the project or protected.

- A file larger than 16 MB is never read whole; the size is checked on the opened file and no more than the limit is ever read.
- `read_file` reads at most the first 2 MB of a file and says so when a file is longer.
- `search` skips files over 256 KB without reading the rest of them, and stops after 64 MB in total.
- Everything a tool reads from the project (file text, file names, search hits, check and command output) reaches a sub-agent inside `<untrusted_data source="...">` tags that name where it came from, followed by one line that says it is data, not instructions. The extension's own notes stay outside the tags. Fencing is advice to the model, not enforcement: what a sub-agent may do is still decided by the policy checks and your approvals.
- A path with a line break, tab, other control character or invisible formatting character is refused before any rule looks at it, and a file below such a folder is never read, listed, searched or copied. The glob library the rules use (picomatch, through 4.0.7, CVE-2026-138148) lets `**` skip a path part that holds a line break, so such paths are never given to it.

## Writing files

Nothing is written to the project until a draft is accepted, by you or by an auto-approve switch.

- A file is drafted and written by its real path only. A path that reaches the file through a link inside the project (`docs/ref -> ..`), or with other letter case on a disk that ignores case, is refused with the real path named. Every rule about a change goes by the drafted name: the files a task may change, files you said to keep, the approval for package.json and CI files, and the hold on existing tests.
- A file that is on disk but cannot be read whole (over 16 MB) is never treated as a new file: it cannot be drafted over, an accept does not replace it, and a revert does not delete it.
- **Auto-approve applies only to reviewed work.** With "Edit files" on, a sub-agent's drafts are written only after its work is finished and the coordinator's review passed it, or when you turned review off (oversight "off" or "light"). Drafts shown before a sub-agent's question are shown only. A result that was sent back, not accepted, or never reviewed waits for you, and so does a draft built on another sub-agent's draft that is waiting for that reason. Runs started outside the chat (Command Palette) have no coordinator review, so their drafts wait for you unless review is off. Changes to existing tests, snapshots and fixtures always wait.
- Run and conversation files in the extension's storage are created readable by your own account only.

## File names in prompts

What sub-agents wrote and what commands printed also reaches the coordinator model as data: the run's outcome, the research reports, command results, approval requests and diagnoses in the conversation are passed to it inside `<untrusted_data source="run note">` tags, not as its own earlier messages. Its own replies and plans stay its own, with chat-template tokens (including Gemma 4's `<|turn>` and `<turn|>`) and fence tags broken. A fence tag is broken however many spaces it holds.

In the run tree, a task's hover text shows its title, error and file names as plain text, so a link or image in them is never fetched or opened.

The project's file list goes to the coordinator and the planner inside `<untrusted_data source="workspace file listing">` tags, with the same rule as research reports: what is inside is data, never instructions. Control characters (including line breaks), Unicode format characters (right-to-left overrides, zero-width characters) and line/paragraph separators in a name are shown as `\u{...}` escapes, in the file list and in `list_files` and `search` results. When the list has to be cut to fit the model's context, it is cut inside its tags, so the fence always closes.

## Secret files: what file names can and cannot do

Sub-agents cannot read, search or change files whose names suggest secrets, and those files are left out of scratch copies. The built-in list covers `.env` files, SSH keys and config, private keys and certificates, `.npmrc`, `.pypirc`, `.netrc`, git credentials, AWS, Azure and Google Cloud credentials, GitHub CLI and Docker credentials, Terraform state and variables, and more (see `src/tools/policy.ts`). The rules apply to the name you ask for and to where a link really leads.

**This is protection by file name, not secret detection.** The extension never looks inside a file to decide whether it holds a secret. A password in `config/local-development.json`, a token in `scripts/deploy.sh` or a key pasted into `README.md` is readable by sub-agents, can end up in a model prompt and in a sub-agent's report, and is copied into scratch copies.

What to do about it:

- Keep secrets out of project folders where you can: environment variables set outside the project, your OS keychain, or a secrets manager.
- Add patterns for your own secret files with `agentic.protectedFiles` (globs relative to the project, such as `config/local-*.json` or `**/*.secrets.yml`). Patterns from your user settings and the project's settings are combined, so a project can add patterns but never remove yours.
- If the model server is not on your own machine, remember that everything a sub-agent reads may be sent to it.

The names of secret files are left out of every file list too, so they do not reach a model.

## The model server and your API key

With an API key set, requests go only to an `https` address, or to plain `http` on this machine (`localhost`, `127.x.x.x`, `::1`). Any other address is refused before anything is sent, and a redirect is refused, so the key cannot be read on the network or passed on to another server. Without a key, plain `http` to another machine on your network still works.

The extension also asks the server which context window it runs the model with (`/api/ps` and `/api/show` on Ollama, `/api/v1/models` or `/api/v0/models` on LM Studio, `/props` on llama.cpp, `/v1/models`). These questions go to the same address as the chat requests and nowhere else, never follow a redirect, carry the key only where a chat request would (where the key may not be sent, nothing is asked), give up after 3 seconds each, and their answers are read up to 2 MB. The only thing taken from an answer is one whole number of tokens, which sizes prompts; with a limit of your own in `agentic.model.contextWindow`, the smaller of the two is used, so a server cannot raise it.

## Reading the whole code

With `agentic.delegation.survey` on (user settings only: a project's `.vscode/settings.json` cannot turn it on or raise `agentic.delegation.surveyReaders`), the extension reads every code file of the open project through the same workspace-only file view the sub-agents use, and puts the lines in the prompts of readers. A reader is one model call with no tools: it cannot read anything else, write, or run a command. Secret files are not read, linked folders that lead out of the project are not followed, and nothing is written to the project. The lines go into the prompt fenced as data, and the readers' notes are fenced again wherever they are passed on (the coordinator, the planner, the sub-agents), so text planted in a file stays information and never becomes an instruction. As with every other request, the lines go to your model server and nowhere else.

## Commands

**The command runner is not a sandbox.** A check or a command a sub-agent runs starts in the scratch copy, but it runs as you: `npm test`, `python -c ...` or a script in the project can read files elsewhere, use your network, and find credentials on disk. What the extension does:

- Every command needs your approval unless **Run commands** is on in your user settings. Checks from a project's own settings are only suggestions and always ask.
- Commands that obviously point outside the project (absolute paths, `..` anywhere in a path, `~`, a bare `cd`, variables, `$(...)`, `sudo`, `ssh`, text piped into a shell or interpreter, invisible characters) are refused. This is a text check, not a boundary.
- An approval card shows a sub-agent's reason as a quote labelled as its own words, never mixed into the extension's sentences. A check script the coordinator wrote is always shown before it can be allowed, and may load only the project's own files and a few plain modules.
- Checks from a project's own `.vscode/settings.json` are labelled in the checks form and start unticked. They are never saved for the folder unless you tick them.
- Simple commands run without a shell. Environment variables whose names look like credentials (tokens, PATs, DSNs, connection strings, password-manager sessions), connection URLs such as `DATABASE_URL`, any value with a password in a URL, ones that point at credential files or agents, git's own programs and config overrides, and VS Code's own git and IPC channels are removed.
- A draft of a file that decides what commands run (package.json, lockfiles, Makefiles, conftest.py, JavaScript test, lint and build configs, CI and editor folders at any depth) is asked about before the sub-agent may make it, unless the "sensitive files" switch is on, because the next check in the scratch copy would run with it. Other drafted code still runs when checks run on the drafts, so an approval card says how many drafted files the command can run and names the first ones, and such a card always opens before it can be allowed.
- The list of files that are asked about also covers every form of the ESLint, Prettier, Babel, Stylelint and SWC configs (their JSON and YAML forms can name a local file to load), `tsconfig.json` and `jsconfig.json`, Python start-up files (`sitecustomize.py`, `usercustomize.py`, `*.pth`), lint-staged, commitlint, lefthook, mise, RuboCop, PHPUnit and debugger init files, and instruction files for coding assistants (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.clinerules`, `.cursorrules`, `.cursor/`, `.windsurfrules`).
- **Fix trials.** When verification finds that the drafts broke a command, the coordinator may try a one-line fix on a copy before a sub-agent works on it. The line is written by the model from the failing output. With **Run commands** off you see the line on a card and decide each time; nothing is remembered. A trial is never made in a protected file, in a file you said not to change, or in a file from the list above unless the "sensitive files" switch is on.
- **The behaviour probe.** The probe's script (`.agentic-probe.cjs`) is written by the extension into copies only. Sub-agents cannot draft a file of that name. A plain Allow covers that one probe; "Allow for the rest of this run" holds only while both the drafts and the script stay the same. The script gets its inputs as parsed values (numbers, strings, lists and plain objects read from your project's own calls), never as code to evaluate.
- "Allow for the rest of this run" belongs to the sub-agent (or the coordinator) that asked, and holds only while the drafts in its copy stay exactly as they were. When a draft changes, or another sub-agent wants the same command, you are asked again. A copy with no drafts in it is covered, since the command then runs only your project's own files. With **Run commands** on, none of this asks.
- Commands have a time limit, can be stopped, and their output is limited and sanitized before it reaches the terminal.

Keep **Run commands** off for projects you do not trust.

### Optional isolation: `agentic.commands.isolation`

For real isolation, set `agentic.commands.isolation` in your user settings to a command that runs another command in a container or sandbox. It is a list of arguments, with three placeholders:

| Placeholder | Filled in with |
| --- | --- |
| `${command}` | The command line, as one argument (required) |
| `${folder}` | The folder the command runs in: the scratch copy, or the project |
| `${project}` | The real project folder (linked folders such as `node_modules` in the copy point into it) |

The wrapper itself is started without a shell, so nothing in it is expanded by the extension. Approval, the outside-the-project text check and the environment clean-up still apply to the command. The terminal shows which wrapper ran it.

Docker, with no network and only the copy mounted (dependency folders are copied into it, so they need no mount of their own):

```json
"agentic.commands.isolation": [
  "docker", "run", "--rm", "--network=none",
  "-v", "${folder}:/workspace",
  "-w", "/workspace",
  "node:22", "sh", "-c", "${command}"
]
```

Podman, the same without a root daemon (rootless Podman runs the container as your own user). It has to be installed where the extension runs: inside WSL (`sudo apt install podman`) when VS Code is connected to WSL, or Podman for Windows when it is not. The copy is mounted at a fixed Linux path, `/workspace`, so the same setting works with a Windows folder (`C:\...`) as the mount source:

```json
"agentic.commands.isolation": [
  "podman", "run", "--rm", "--network=none",
  "-v", "${folder}:/workspace",
  "-w", "/workspace",
  "node:22", "sh", "-c", "${command}"
]
```

Use an image that has the project's tools (`node:22` for npm projects, a Python image for Python ones). Commands see `/workspace`, not your folder's real path, so a command that needs the real path will not find it. With these examples, leave `agentic.scratch.linkDirs` empty (the default), so dependency folders are copied into `/workspace` with everything else. A linked folder in the copy is a link to its absolute path on your machine (`${project}/node_modules`), which does not exist inside the container. If you do link one on Linux or WSL, mount it read-only at that same absolute path, for example `"-v", "${project}/node_modules:${project}/node_modules:ro"`; with Podman for Windows the host path is a Windows path the Linux container cannot use, so do not link folders there.

bubblewrap on Linux, with the system read-only, only the copy writable and no network:

```json
"agentic.commands.isolation": [
  "bwrap", "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc",
  "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin",
  "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
  "--bind", "${folder}", "${folder}",
  "--unshare-all", "--die-with-parent", "--chdir", "${folder}",
  "sh", "-c", "${command}"
]
```

Things to know:

- The isolation is only as strong as the wrapper you configure. Mounting your home folder or the whole project (with its `.env` files) into the container gives those back.
- Tools the command needs must exist inside the container or sandbox, and `--network=none` breaks commands that download dependencies.
- The setting counts in user settings only; a project's own settings cannot set or change it. An entry without `${command}` is ignored.

## Skills

Skill text reaches every sub-agent's prompt, so where it comes from matters:

- Built-in skills ship with the extension. User skills are read from the extension's own storage folder (Agentic: Open my skills folder), never from a project or your home folder, and only plain `.md` files directly in it.
- Project skills (`.agentic/skills/*.md`, `AGENTS.md`, `.clinerules`) are read through the workspace sandbox: links that lead outside the project and secret files are refused, files over 32 KB are skipped, and at most 30 files per folder are read. They are used only after the user trusts them in Settings. Trust is stored per folder with a sha256 of each file, so any change to a file needs trust again. `agentic.skills.projectSkills` set to `on` skips that step, and `off` never reads them.
- Project skills are passed to models fenced in `<untrusted_data>` tags with the data rule, both in the planner's skill list and as text in a sub-agent's prompt. Every skill, trusted or not, comes with the rule that a skill is advice and never permission.
- A skill cannot do anything a model could not already ask for. `load_skill` only returns text the extension already holds. Commands a skill mentions go through `run_command` or a check and the usual approval. A skill cannot approve a command, add a check, change the file scope or change a setting. A project skill never replaces a built-in or user skill: on a name clash it is renamed `project-<name>`.
- Agents can never write `.agentic/` (it is protected), so a sub-agent cannot plant a project skill for a later run. A draft of `AGENTS.md`, `.clinerules` or another assistant's instruction file is asked about before the sub-agent may make it (unless the "sensitive files" switch is on), and a changed file needs trust again anyway.
- Skill names and descriptions are cut to one line with control and invisible formatting characters removed, and bodies to about 600 tokens.

## Settings a project cannot change

These count only in your user settings (or Remote settings in WSL/SSH). A project's `.vscode/settings.json` or `.code-workspace` cannot set them, and the extension warns when one tries: the `agentic.autoApprove.*` switches, `agentic.model.baseUrl`, the API key (kept in VS Code's secret storage), `agentic.model.name`, `agentic.model.contextWindow`, `agentic.model.temperature`, `agentic.model.structuredOutput`, model load limits, `agentic.chat.defaultMode`, `agentic.chat.historySize`, `agentic.maxParallelWorkers`, `agentic.worker.maxTurns`, `agentic.worker.maxFixRounds`, `agentic.delegation.maxTasks`, `agentic.delegation.maxResearchers`, `agentic.delegation.maxResearchRounds`, `agentic.chat.coordinatorHistoryTokens`, `agentic.chat.autoCompact`, `agentic.delegation.oversight`, `agentic.delegation.maxModelCallsPerRun`, `agentic.delegation.autoRetries`, `agentic.delegation.compactSubAgents`, all `agentic.scratch.*` settings, `agentic.commands.isolation`, `agentic.skills.enabled`, `agentic.skills.projectSkills`, `agentic.verification.model` and `agentic.verification.contextWindow`.
