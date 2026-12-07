# Changelog

Every released version of Agentic Code, newest first. Each GitHub release carries the VSIX and its SHA-256 checksum.

## 0.7.1 (2026-12-07)

### What's Changed
* Add extension skeleton with local model provider and task store by @oslind in https://github.com/oslind/agentic_code_plugin/pull/1
* Add coordinator, context budgeting and tool policy for small models by @oslind in https://github.com/oslind/agentic_code_plugin/pull/2
* Add parallel workers with worktrees, verification and approved merges by @oslind in https://github.com/oslind/agentic_code_plugin/pull/3
* Add recovery: resume, retry with context, per-task cancel and cleanup by @oslind in https://github.com/oslind/agentic_code_plugin/pull/4
* Make vsce packaging work and document VSIX install by @oslind in https://github.com/oslind/agentic_code_plugin/pull/5
* Add a Cline-style chat sidebar with Plan/Act modes and saved conversations by @oslind in https://github.com/oslind/agentic_code_plugin/pull/6
* Show the model in use and explain model-not-found errors by @oslind in https://github.com/oslind/agentic_code_plugin/pull/7
* Fall back when the model server rejects structured output by @oslind in https://github.com/oslind/agentic_code_plugin/pull/8
* Chat: sub-agent visibility, research, per-project checks, direct messages and auto-approve by @oslind in https://github.com/oslind/agentic_code_plugin/pull/9
* Answer project questions with read-only research, even when the model plans by @oslind in https://github.com/oslind/agentic_code_plugin/pull/10
* Catch reading plans that summarise or combine findings by @oslind in https://github.com/oslind/agentic_code_plugin/pull/11
* Treat a plan as a change only when a task is told to edit by @oslind in https://github.com/oslind/agentic_code_plugin/pull/12
* Treat writing a summary to a file as a change by @oslind in https://github.com/oslind/agentic_code_plugin/pull/13
* Drop git: review sub-agents' changes in the chat (v0.3.0) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/14
* Make Act mode act on change requests (v0.3.1) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/15
* Show a receipt of every file the sub-agents touched (v0.3.2) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/16
* Show sub-agent drafts before it asks a question (v0.3.3) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/17
* Let the coordinator send more researchers after a first research round (v0.3.4) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/18
* Stop button that stops the coordinator and all sub-agents (v0.3.5) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/19
* Stop projects from changing security settings, keep secrets out of checks (v0.3.8) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/22
* Redesign the chat as an orchestration dashboard (v0.4.0) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/23
* Reopen finished sub-agents, and explain checks (v0.4.1) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/24
* Require approval for every write and command of a reopened sub-agent (v0.4.2) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/25
* Let sub-agents ask the coordinator, and let it keep tabs on them (v0.4.5) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/28
* Treat research reports as untrusted data and keep their provenance (v0.4.4) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/27
* End research with one answer that combines every report (v0.4.3) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/26
* Show commands in the extension's own project terminal (v0.4.6) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/21
* Harden the project terminal and widen sensitive files (v0.4.7) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/29
* Render model replies in the chat as safe markdown (v0.4.8) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/30
* Make 504 model timeouts rare (v0.4.9) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/31
* Never stop a slow model request on our side; warn when the server goes silent (v0.4.10) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/32
* Always a final reply, live thinking, chat stays at latest message, clearer accepted drafts (v0.4.11) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/33
* Let sub-agents run commands, shown in the terminal and the chat (v0.5.1) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/35
* More talk between sub-agents and the coordinator, and continue after a follow-up update (v0.5.2) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/34
* Harden the coordinator's reviews and model use (v0.5.3) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/37
* Coordinator verifies a request before calling it done, with fix-up rounds (v0.6.0) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/36
* Revert an accepted draft, and retry failed sub-agents automatically by @oslind in https://github.com/oslind/agentic_code_plugin/pull/39
* Fail closed on unexplained "not done" verdicts; fence the coordinator's request in fix-ups (v0.6.1) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/38
* Add opt-in end-to-end tests against a real local model by @oslind in https://github.com/oslind/agentic_code_plugin/pull/40
* Resume unfinished runs after a VS Code restart by @oslind in https://github.com/oslind/agentic_code_plugin/pull/41
* Combine drafts of the same file instead of losing one by @oslind in https://github.com/oslind/agentic_code_plugin/pull/42
* Fix the resume checkpoint test after #42 by @oslind in https://github.com/oslind/agentic_code_plugin/pull/43
* Refactor the coordinator: split chatController, structured routing, one oversight setting by @oslind in https://github.com/oslind/agentic_code_plugin/pull/44
* Simplify the chat dashboard: Needs you strip, Result card, Changes tab, Settings view by @oslind in https://github.com/oslind/agentic_code_plugin/pull/45
* Fix the two failures from the first live e2e run on qwen3:8b by @oslind in https://github.com/oslind/agentic_code_plugin/pull/46
* Fix v0.6.1 audit findings: scratch outside the project, fenced file tree, bounded reads by @oslind in https://github.com/oslind/agentic_code_plugin/pull/47
* Make the final reply name commands that failed by @oslind in https://github.com/oslind/agentic_code_plugin/pull/48
* Cap replies at 8192 tokens by default and keep them inside the context by @oslind in https://github.com/oslind/agentic_code_plugin/pull/49
* Never show a coordinator reply that stops partway as a complete answer by @oslind in https://github.com/oslind/agentic_code_plugin/pull/50
* Compact long conversations so they keep fitting a small model's context by @oslind in https://github.com/oslind/agentic_code_plugin/pull/51
* Let sub-agents summarize their older steps instead of forgetting them by @oslind in https://github.com/oslind/agentic_code_plugin/pull/52
* Add skills for the coordinator and sub-agents by @oslind in https://github.com/oslind/agentic_code_plugin/pull/53
* Role harnesses for sub-agents: researcher, editor and tester by @oslind in https://github.com/oslind/agentic_code_plugin/pull/55
* Behaviour diff: what the drafts changed in what the code does, found by running by @oslind in https://github.com/oslind/agentic_code_plugin/pull/58
* A check covers a change only when it asserts the new output or value; a reading never makes the bar green by @oslind in https://github.com/oslind/agentic_code_plugin/pull/59
* Run 64's misses closed by rule: the asked change's visible effects, a rename check for a new value, the asked fix of an old failure, a number the tied code gives, and ES module check scripts by @oslind in https://github.com/oslind/agentic_code_plugin/pull/60
* Release 0.7.0 by @oslind in https://github.com/oslind/agentic_code_plugin/pull/61
* Release 0.7.0: live-run fixes, the e2e suite and benchmark, the behaviour diff and verification by rule by @oslind in https://github.com/oslind/agentic_code_plugin/pull/54
* Fix the findings of two security audits of 0.7.0 by @oslind in https://github.com/oslind/agentic_code_plugin/pull/62
* Add a release pipeline (Prepare release + Release workflows) by @oslind in https://github.com/oslind/agentic_code_plugin/pull/70

### New Contributors
* @oslind made their first contribution in https://github.com/oslind/agentic_code_plugin/pull/1

**Full Changelog**: https://github.com/oslind/agentic_code_plugin/commits/v0.7.1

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
