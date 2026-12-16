# Changelog

Every released version of Agentic Code, newest first. Each GitHub release carries the VSIX and its SHA-256 checksum.

## 0.9.0 (2026-12-16)

Breaking up long functions on a small local model: everything from PR #73. It builds on 0.8.0's survey and task sizing, for requests such as "analyse this package and refactor what you find", on qwen3:8b with an 8k context window.

Measured with the three-way comparison on tomlkit (analyse and refactor the package; qwen3:8b at 8,192 tokens, Ollama, RTX 2070 8 GB, `agentic.delegation.survey` set to `always`): **70.7 of 100 as run** (0.8.0: 60.2). The strict reading gives 58.7, and counting only the drafts the review accepted gives 60.0. One run varies by about ten points. Claude scored 97 on the same task. The e2e scenario set was not run on this version.

### Moving lines into a new function

- **`extract_function`**: the extension itself moves a part of a function into a new function, in Python and JavaScript. A sub-agent gives the part's line numbers, the text of its first and last line, and a name. The extension writes the new function after the one the lines came from and puts the call in their place. It passes in the names the lines read that were set before them, and it gives back the names that are read after them. A move it cannot make safely is refused with the reason, for example lines that are not whole statements, a return that not every path reaches, a loop jump out of the lines, or a name set only on some paths. A refusal also names the longest lines inside the part that can move. If earlier drafts moved the lines, they are found again by their first and last line. New Python functions take their types from the function they came out of. The edit is a draft like any other, under the same **Edit files** approval and sensitive-file rules.
- **The tool is offered only to a task on a part of a function** in Python or JavaScript. Before the sub-agent starts, its note tries the move and gives the exact call, or the tool's reason for refusing.

### Parts of a long function

- **A function too large for one sub-agent is listed by its parts**: the blocks of code directly inside it, each with its lines and its first line of code. A part never cuts a branch (`elif`, `else`, `except`, `finally`). A function's own first line, a signature over several lines and a docstring are in no part. In Python, a set or dict written over several lines counts as one piece.
- **Parts wait for whatever the task they replace waited for**, so a part of a change that waits for a report is held for the report too.
- **"lines 1084-1127", "(1084-1127)" and lists of ranges are all read as parts.** Lines that were a part before earlier drafts changed the file are followed to the part they are now.
- **A part's note** (one for each part the task names, up to three) says where a new function goes, which names to pass in and give back, the lines where the part returns, and any `break` or `continue` that cannot move.

### Planning

- **Changes are planned from what the report chooses.** Code tasks that wait for a report or for research, directly or through another task, are planned again from all of that work once it is done. If your message names the document they wait for (an `ANALYSIS.md`), it is written from your message and the code. The planner's guesses about what it will choose are left out.
- **A document you ask for that no task writes** (such as `CHANGES.md`) goes to the task that names it, when that task writes no code.
- **A change whose files a report will pick** is held until the report is done instead of being refused. If no plan can be made after research, the answer says that nothing was changed.
- **A fix-up plan keeps to the places already chosen**: a size send-back offers it no other place.
- **A document about the work is never held back by a failure.** A task that writes only prose (Markdown, reStructuredText, AsciiDoc, or a capitalised name such as `CHANGES`) still starts when a task it waits for failed, and it writes that task as not done.

### Known limits

- In the tomlkit run, a fix-up task changed a function the report never chose (`Container._validate_table_candidate`). Its review accepted the change as "preserving error checks". In fact it lets a table that is defined twice through, and no test catches it. Reviews still cannot catch a weakened check that the tests do not cover.

## 0.8.0 (2026-12-13)

Large tasks on a small local model: everything from PR #72. Built for requests about a whole project, such as "analyse this package and refactor what you find", on qwen3:8b at an 8k context window.

Measured with the three-way comparison on tomlkit (analyse and refactor the package; qwen3:8b at 8,192 tokens, Ollama, RTX 2070 8 GB, `agentic.delegation.survey` set to `always`): **60.2 of 100 as run** (0.7.1: 9.1), 51.9 by the strict reading, and 25.0 counting only the drafts the review accepted (that run's review accepted no code draft). One run varies by about ten points: the ten runs since the task skills scored 47 to 61. Claude scored 97 on the same task. The e2e scenario set was not run on this version.

### Reading the whole project

- **Survey** (`agentic.delegation.survey`, user settings only, off by default because it adds one model call per part). The extension measures the code (files, functions and classes with their lines, imports), deals it out in parts that fit the window, and gives each part to a reader: one model call with those lines fenced as data and no tools. Every line is read once, and what was not read is said. Points are checked against the lines by rule and go to the planner, the sub-agents and the report's writer, the longest functions first. `coordinator` reads the whole code when the coordinator says its research needs it; `always` does so for every first research round. `agentic.delegation.surveyReaders` (default 60) caps the readers.

### Fitting the model's window

- **The window is read from the server** (Ollama, LM Studio, llama.cpp, vLLM). `agentic.model.contextWindow` is now `0` by default (follow the server); a number is your own upper limit. The model line shows the window in use.
- **Tokens are counted at the model's own rate**, code with line numbers apart from other text. Every sub-agent request has a hard limit, and its notes give way by priority so the task is never cut.
- **Tasks are sized to what one sub-agent can hold.** A plan with a task on something larger goes back to the planner once with the measured sizes; a plan made from a finished report splits the report's places into parts instead of swapping in others. A sub-agent is shown the lines of the function its task names.
- **`replace_lines`**: sub-agents change several lines by their numbers.

### Planning

- **Two task skills, `research` and `change`**, and a coordinator skill, `coordinate`, for how to plan, review and reply.
- **Code that waits for a finding is planned after it is found**, from what was found. One writer per document.

### Holding the work to what it did

- **A failed task's drafts are set aside**: out of later tasks' copy, out of "Accept all", still under Changes. A task that ran out of steps is not planned again, and a sub-agent may give its task up.
- **A draft that adds failures is not accepted.** A sub-agent's own commands run with and without its drafts; new linter, type-checker or compiler findings send it back and keep its drafts from being written automatically.
- **Each draft is described by rule** (lines added and removed, functions new, changed or gone, a function with no body). Documents, reviews, verification and the final reply are held to it; a file path or number a document gives is looked up.
- **A run does not end on a broken fix-up**: fix-up drafts that leave the tests failing are taken back where a run ends, and the final reply starts with any file it names that is not there.

### Security

- The window questions go only to your `agentic.model.baseUrl`, never follow a redirect, and carry the API key only where a chat request would. Readers have no tools and see the code fenced as data. See `docs/security.md`.

## 0.7.1 (2026-12-07)

Security fixes from three external audits of 0.7.0, and the first release made by the release pipeline. No new features. Measured with unit tests only: the changes below have not had a real-model (qwen3:8b) e2e run.

### Security fixes (PR #62)

- **Writes only after a passed review.** Drafts are written to your project automatically only when the coordinator's review of the task passed; a draft combined with a task that did not pass is held, and runs outside the chat write nothing while reviews are on.
- **Real paths only.** A write through a link or another letter case of a path is refused. Paths with control or line-separator characters are refused and counted as secret (picomatch's `**` skipped such path parts).
- **Fenced tool results.** Every file text, file list, search hit and command output a sub-agent sees is fenced as project data; sub-agent and command text in the coordinator's history goes in as fenced "run notes", never as its own words.
- **Tighter command approvals.** "Allow for the rest of this run" now covers one asker and one set of drafts; new drafts ask again. A card that holds a code block or a script outside the allowed list never gets a one-click Allow, and a cut preview says so. Fix trials ask one by one when Run commands is off.
- **Checks you chose.** Only checks from your user settings or ones you approved run without asking; project-supplied checks are labelled and unticked. Settings that pick the model or raise load (model, tuning, default mode, delegation and worker limits, chat history size) are user-only.
- **API key transport.** A key is sent only over https or to a loopback http address, and never follows a redirect.
- **Secrets and sensitive files.** More credential files count as secret (database, Vault, Docker, Azure Functions, any `*KEY`/`*_PWD` variable is kept out of checks); tsconfig, Prettier config, AGENTS.md, CLAUDE.md and the extension's probe files are sensitive. A missing file and an unreadable one are no longer treated alike. The extension's own storage files are private to you (0700/0600).
- **No eval of project text.** The behaviour probe reads literal arguments only and passes them as data.

### Release and supply chain

- Releases are now cut by GitHub Actions (PR #70): a tagged GitHub release with the VSIX and its SHA-256 checksum. See docs/releasing.md.
- CI runs `npm audit`, pins every action to a commit SHA and has Dependabot; vitest is 4.x.

## 0.7.0 (2026-12-05)

Everything since 0.6.1 (2026-11-07), from PR #54 and the PRs merged into it (#55, #58, #59, #60). Measured on qwen3:8b at 8k context, Ollama, RTX 2070 8 GB.

### What "done" means now

- **Green only when a check ran.** The Finished bar is green only when a check written from your request went from failing to passing on a copy of the project with all drafts. Work that was only read ends "Done, not verified by running", and the final reply says so.
- **Done-when checks.** Before the work, the coordinator writes checks from your words (a script or a command with what it must print), runs them on the project before and after, and sends a sub-agent back when one still fails. A check that fails inside its own code, or miscopies a number from your request, is set aside as unusable and never chases the code.
- **Behaviour diff.** At verification the extension calls the functions the drafts touched, with the inputs your project and your request already hold, on copies without and with the drafts, and runs your entry programs the same way. Anything that changed and that nothing in your request asks for is listed as "Not tied to the request" and keeps the bar from green. What a new function returns is shown to the verifier as a fact.
- **Numbers from nowhere.** A number a draft adds to documentation or tests that is in neither your words nor the project is named and must be accounted for.
- **Failed commands are named.** A command that failed the last time it ran in a request is appended to the final reply when the model leaves it out.
- **A check covers a change only when it asserts it.** A passing check that asks for a fragment of a program's output does not make the whole output "verified"; the bar says what was checked by reading only.
- **The asked change's own effects are one fact.** A program printing the new value once the asked function gives it, or the same change seen with another input, is not held against the work as a second, untied change; a change that turns an old failure's actual value into the value its test expected is the fix you asked for; a number the tied code gives is not "from nowhere".
- **A rename changes no value.** A check that asks a renamed function for a value its old name did not give is set aside, and a rename task's drafts pass a review by rule only when they changed nothing but the name.
- **Where a line is printed is checked.** When your words put a printed line in a place ("as a second line", "on the last line"), the program's output is checked for that place, whatever a reader concluded.
- **Check scripts in your project's module style.** In an ES module project the "done when" scripts import assert and your files the way your project does.

### Sub-agents

- **Role harnesses**: researcher, editor and tester roles with their own tools, limits and reports; a tester's last test run is recorded by the extension and shown in the outcome.
- **Diagnose, then fix**: when a check fails on the drafts, the coordinator diagnoses what the drafts broke before delegating a fix-up; failures that were there before the request are reported and left alone, not chased.
- **Your words win**: "only change X" and "no new dependencies" are enforced from your request; a module of named exports is not turned into a single export unless you ask; a request for the tests to pass is a fix request.
- **Research**: batches get the code of the helpers their files call; a researcher is told what you asked; another round is sent for files no report names; many-file answers are sorted file by file.
- A separate model can be configured for verification (`agentic.verification.model`), user-level setting.

### Chat

- Stop works before the first sub-agent starts; a final reply closes every run; the outcome lists what each sub-agent did, with the extension's notes.
- A review from the chat is over only when its own line is in the chat; cut-off replies are never shown as complete.

### Security and audits

- Fixes from three audits (PR #55's security audit, a whole-repository audit, a second audit of the role harnesses): model-written text is fenced everywhere it is shown, drafts that weaken tests wait for you, test runs are isolated, trusted project files stay advice and never instructions.

### For developers: the e2e suite

- 56 real-model scenarios (`npm run e2e`), a verdict per attempt (right, right but not verified, false claim, wrong and admitted, …), a report that judges runs together, probes that ask the code itself, an offline scorer for the behaviour diff, and the agentic-vs-single benchmark. Findings for every run in docs/e2e-findings.md.

### Known limits

- With qwen3:8b the plugin is honest about what it could not verify: the release gate run (run 64, 40 scenarios) had 0 false claims and 36 of 38 results right; the 13 scenarios the last fixes touch were rerun (run 65: 0 false claims, 10 of 13 right) and the six that failed there once more on the final code (run 66: 0 false claims, 6 of 6 right). The hard scenarios (new modules wired into programs, renames next to an old failure, UUID generation) still often end "not verified" with the drafts for your review, and qwen3:8b sometimes prints a new line in the wrong place or rounds a value unasked; the rules keep that honest, they cannot make the model right. Larger models for the reading steps are the next lever.
