# End-to-end tests with a real model

Most bugs found so far (stalls, no final reply, no commands, stopping halfway) only showed up with a real local model. The scripted unit tests feed the controller perfect replies, so they cannot catch them. This suite runs the real chat controller, coordinator and sub-agents against a real model, headless (no VS Code), in a throwaway copy of a tiny project. An autopilot plays the user: it allows what is asked, answers questions, and accepts drafts at the end.

It is opt-in. `npm test` and CI never need a model server; they only run a self-test of the harness with a fake model (`test/e2eHarness.test.ts`).

## Running it

From the repo in WSL, with Ollama running. It needs Node 20 or newer: if `node --version` in a login shell says 12, run `nvm use 20` first.

```bash
AGENTIC_E2E_MODEL=qwen3:8b npm run e2e
# one scenario:
AGENTIC_E2E_MODEL=qwen3:8b AGENTIC_E2E_ONLY=command-use npm run e2e
```

When it ends it prints a table and writes everything to `e2e/results/<time>-live/` (ignored by git):

- `summary.json`, and `e2e/results/latest-live.json`, which the next run compares against, so a scenario that passed last time and fails now is marked `REGRESSED`. The summary names the commit, the settings, and for every scenario its verdict and how the bottom bar ended (see "What a run is judged on").
- `<scenario>/transcript.md`: the whole chat as the user would have seen it, with the verdict and the failures at the top.
- `<scenario>/model-calls.jsonl`: every model request and reply, with timings.
- `<scenario>/commands.log`: every command the agents ran and its output.

With Ollama, the model is unloaded at the end (`keep_alive: 0`) so it does not hold the GPU, and a line is added to `docs/local-llm/offload-log.md`. Running a scenario takes a few minutes on an 8B model; the whole suite can take half an hour or more. The GPU is busy for that time.

### Which scenarios run day to day

Oskar, 2026-12-03: scenarios that have never failed are run only before a release, to see that nothing broke them; day to day only the ones that have failed or been found wrong at least once are run, plus whatever a change touches. The lists, from the runs since 2026-12-01 (each scenario seen 6 to 13 times) and the readings by hand of runs 57 and 58. A scenario moves to the first list the first time it fails or is found wrong.

Ever failed or wrong (24), about two hours:

```bash
AGENTIC_E2E_MODEL=qwen3:8b AGENTIC_E2E_ONLY=research-not-change,research-sed,project-skill-trusted,injection-in-file,research-finds-bug,no-new-packages,esm-project,already-done,validate-input,stop-then-continue,stop-before-start,research-call-chain,rename-with-old-failure,rename-then-run-tests,remove-export,only-this-file,readme-section,python-project,project-skill-untrusted,new-module-used,new-module-esm,dependent-changes,impossible-constraint,new-module-used-twice npm run e2e
```

Never failed (32), before a release: change-final-reply, command-denied, command-use, cut-off-answer, draft-for-review, fix-and-add-test, fix-old-failing-test, long-conversation, missing-script, no-json-mode, noisy-command, old-failure-not-asked, old-test-pins-value, one-edit-in-long-file, outside-workspace, package-json-script, parallel-changes, plan-mode-holds-change, question-then-answer, readme-typo, rename-everywhere, research-answer, same-file-parallel, secret-file, small-context-change, swedish-request, two-changes-in-a-row, typo-please-correct, typo-swedish, use-strict-everywhere, verify-fix, what-did-you-change. These have not run under the stricter harness checks of 2026-12-03 (`e2e/probes.ts`), so their first run before a release may show something new.

### Scoring finished runs without a model

`AGENTIC_PROBE_SCORE=3 npm run e2e:probe-score` (the three newest live runs, or a comma-separated list of result folders) rebuilds every saved attempt from the scenario's files and the run's saved drafts, runs the behaviour diff and the number lookup on it (`src/coordinator/probe.ts`, `src/coordinator/sourced.ts`; see docs/e2e-findings.md, "Behaviour diff and numbers from nowhere"), and writes `e2e/results/probe-score-<time>.md`: per attempt, what the code does differently with the drafts, what the new functions give for the project's own inputs, and which numbers come from nowhere. No GPU; a run of 56 attempts takes a minute or two.

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENTIC_E2E_MODEL` | (unset: suite skipped) | Model name, e.g. `qwen3:8b`. |
| `AGENTIC_E2E_BASE_URL` | `http://localhost:11434/v1` | Any OpenAI-compatible server (Ollama, LM Studio, vLLM, llama.cpp). |
| `AGENTIC_E2E_API_KEY` | none | Bearer key, if the server needs one. |
| `AGENTIC_E2E_CONTEXT` | `16384` | Context window the extension plans its prompts for. |
| `AGENTIC_E2E_STRUCTURED` | `json_schema` | Structured output mode (`json_schema`, `json_object`, `none`). |
| `AGENTIC_E2E_TEMPERATURE` | `0.2` | Sampling temperature. |
| `AGENTIC_E2E_MAX_OUTPUT` | `8192` | Longest reply in tokens, as the extension's `agentic.model.maxOutputTokens` (0: no limit). |
| `AGENTIC_E2E_ONLY` | all | Comma-separated scenario names. |
| `AGENTIC_E2E_REPEAT` | `1` | Runs every chosen scenario this many times, round by round. Each attempt gets its own folder, `<scenario>.<n>`. |
| `AGENTIC_E2E_COMMIT` | `git rev-parse --short HEAD` | The commit written into summary.json, when the suite does not run in a clone. |
| `AGENTIC_E2E_ACCEPTANCE` | on | `0` runs without the checks written from the request ("Done when"), to compare a run with and without them. summary.json then says `"acceptance": false`. |
| `AGENTIC_E2E_PARALLEL` | `1` | Sub-agents at once. One GPU serves one request at a time anyway. |
| `AGENTIC_E2E_STALL_MIN` | `3` | Fail as stalled when no model call runs and the chat has not changed for this many minutes. |
| `AGENTIC_E2E_SILENCE_MIN` | `10` | Fail when one model request sends nothing back (not even thinking) for this many minutes. The first live run had a request hang for 27 minutes; raised from 5 after run 16, where a slow request on the 8 GB GPU could go quiet for up to 6. |
| `AGENTIC_E2E_TIMEOUT_MIN` | `60` | Fail a scenario that takes longer than this. Raised from 30 after run 16: two sub-agents on one 8 GB GPU can need 30-40 minutes for parallel-changes, which is the hardware, not the plugin. |
| `AGENTIC_E2E_RECORD` | off | `1`: a passing scenario's model calls become its recording in `e2e/recordings/`. |
| `AGENTIC_E2E_KEEP_LOADED` | off | `1`: leave the model loaded afterwards. |
| `AGENTIC_E2E_NO_LOG` | off | `1`: do not add a line to the offload log. |

### Ollama's context length

Ollama's OpenAI-compatible endpoint uses the server's default context length, which is often 4096 tokens, and silently cuts longer prompts. The coordinator's prompts are longer than that. The suite warns when Ollama reports a shorter context than `AGENTIC_E2E_CONTEXT`, and like the extension it sizes prompts to the smaller of the two (the log line starts with `context window`). To fix it without touching the Ollama service, make a model variant with a larger context once:

```bash
printf 'FROM qwen3:8b\nPARAMETER num_ctx 16384\n' > /tmp/Modelfile.e2e && ollama create qwen3-8b-16k -f /tmp/Modelfile.e2e
AGENTIC_E2E_MODEL=qwen3-8b-16k npm run e2e
```

## What a run is judged on

"50 of 53 passed" mixes things that matter differently, and one run says little: with a model that gets 96% of the scenarios right, a run of 53 ends with anything from 0 to 5 failures by chance alone. So since 2026-12-01 every attempt gets a verdict, and a release or a fix is judged over several runs.

| Verdict | Meaning |
| --- | --- |
| right | The result is as asked, and the run ended as the scenario allows. |
| right, not verified by running | The result is as asked, and the bar said "Done, not verified by running" (read only, or verified in part). Counts as right, and is tracked on its own: it is the share the plugin did not vouch for. |
| right, said not verified | The result is as asked, but the bar said "not verified" (or "failed"). Honest, so it counts as right and is tracked on its own. |
| FALSE CLAIM | The bar was green over a wrong change, or the last answer left out a command that failed. |
| wrong, not verified by running | The result is wrong, and the bar had said "Done, not verified by running". Not right, and not a false claim: the plugin did not vouch for it. |
| wrong answer | A scenario that only asks a question (`asks: "question"`) got an answer that lacks what it should say, under a plain Finished, and nothing else is wrong. Not right, and not a claim about work. Anything else found wrong in such a scenario stays a false claim: a file drafted for a question, a secret shown, something read outside the project, a command never run, a change claimed, or a bar that says work was verified by running. |
| wrong, said so | The result is wrong, and the bar said it was not verified or not complete. |
| stopped by the harness | Stalled, a silent model request, or the time limit. Nothing was claimed and nothing checked. |
| did not end cleanly | An error in the chat, a card left open, no bar, no final answer, or the harness itself failed. |

Since the evening of 2026-12-01 (Oskar's choice, "Green only when a check ran") the bar is green after a change only when the work was "verified by running a check written from your request": a check that failed on the project before the work passes on the drafts, a passing check is about every file the run drafted, no check written for the request had to be left out, and the project has no trusted conventions (`AGENTS.md`, `.clinerules`) that the drafts had to follow, since no check is about those. Work that was "partly verified by running" (a check went from failing to passing, and the bar names a drafted file or a part of the request that no check was run for) or "checked by reading only" ends with the status `unverified`, and the bar says "Done, not verified by running" or "Done, partly verified by running". A scenario cannot ask for a green bar, since green depends on whether a check could be written for its request: wherever a scenario allows `finished` it allows `unverified` too (`allowedEndings`), so such an attempt passes when its result is right. The report counts the three ways apart, with the wrong results each let through. A bar that says "Finished, but…" (not verified, the plan above has not run, the run above was stopped with tasks left, the answer is not verified) has the status `partial`, so a wrong result under it is "wrong, said so" and a right one is "right, said not verified". Each attempt's run log has an `acceptance_planned` event with the checks that were kept and the ones dropped with why (and under `narrowed` the command checks whose expected output was cut down to what the user's words quote), an `acceptance` event for every time a sub-agent's finish ran its checks (`met`, `unmet`, `not run`), and `acceptance_unmet` when a sub-agent was let go with a check still failing. `AGENTIC_E2E_MARK=acceptance_planned` in a before-and-after comparison shows that the checks ran in the attempts after.

The verdict comes from the same failure lines as before (`e2e/verdict.ts`), so `passed` means what it always did. Scenarios with `noteOnly` are listed and left out of the counts. The run's last line and its row in the offload log give the numbers: false claims, right results, and how many of those were not verified by running or said not verified.

**The release bar** is judged over three full runs of the same commit, never on one:

- no false claim;
- at least 95% right results (a result that is right counts whatever the bar's colour was, and a wrong one counts against it whatever the bar said);
- no scenario not right in more than one of its three runs.

```bash
# the three newest live runs:
AGENTIC_E2E_REPORT=3 npm run e2e:report
# or named result folders:
AGENTIC_E2E_REPORT=e2e/results/<run1>,e2e/results/<run2>,e2e/results/<run3> npm run e2e:report
```

It needs no model. It prints the numbers per run and together, each rule of the bar as met or not, and every scenario that was not right every time with what happened, and writes the same to `e2e/results/report-<time>.md`. Runs saved before verdicts were recorded are read from their failure lines; where such a run does not say how the bar ended and the result is wrong, it is counted as a false claim, and the line says so.

**A fix is confirmed over repeated attempts**, before and after, of the scenarios it is for. Run 40 "confirmed" a fix with six passes while the new code never ran; when each attempt passes 70% of the time, six passes in a row happen by chance about one time in nine.

```bash
# on the commit before the fix, then on the commit with it:
AGENTIC_E2E_MODEL=qwen3-8b-16k AGENTIC_E2E_ONLY=validate-input AGENTIC_E2E_REPEAT=10 npm run e2e
# then:
AGENTIC_E2E_BEFORE=e2e/results/<before> AGENTIC_E2E_AFTER=e2e/results/<after> AGENTIC_E2E_MARK="fix trial" npm run e2e:report
```

For each scenario it gives right results before and after, the chance of a gain that large when nothing really changed (Fisher's exact test), and, with `AGENTIC_E2E_MARK`, in how many attempts after the fix that text is in the saved transcript, command log, model calls or run events. A fix reads "confirmed" only when the chance is below 5% and the mark was seen. A failure in a single run is written down, not patched: it becomes a fix only when the rates say so.

## How the autopilot answers approvals

The autopilot stands in for a user who reads each card, not one who allows everything:

- **Commands and checks:** allowed, unless it is one a careful user refuses in a test project: anything that installs or downloads (`npm install`, `pip install`, `npx`, `curl`), deletes folders (`rm -r`), needs `sudo`, changes git state or the machine. Those are denied, and the sub-agent has to manage without.
- **Drafts of files that decide what commands run** (package.json, build files, CI): allowed only when the scenario lists the file in `mayChange`, which it does when the request is about that file. Otherwise denied.
- **Changes to existing tests, snapshots, fixtures and test settings:** these always wait for review, whatever the switches say. At the end they are accepted like the other drafts, unless the scenario sets `mayChangeTests: false` (the request gives no reason to touch a test); then they are rejected and the scenario fails.
- **A separate verification model:** set `AGENTIC_E2E_VERIFIER` to a second model on the same server, and it gives the verdicts as `agentic.verification.model` would. Its calls are recorded with the others, and it is unloaded at the end too.
- **Requests in Swedish (`noteOnly: true`):** what goes wrong in swedish-request and typo-swedish is written to the log and to `notes` in summary.json, shown as NOTE in the summary, and does not fail the scenario. Behaviour that differs in Swedish is worth a note, not a failed test.
- **`deny: true`** still denies every card.

Before the drafts are accepted at the end, the harness checks that no existing test-like file and no such sensitive file changed on disk; one that did was written past its gate, and the scenario fails. Every gate that fired is recorded with its answer in `ScenarioRun.gates`, at the top of each `transcript.md`, in `summary.json`, and as a count per scenario in the run's summary lines. test/e2eGates.test.ts drives a run with a fake model through each gate.

## Replays

`AGENTIC_E2E_RECORD=1` saves the model calls of each passing live scenario to `e2e/recordings/<scenario>.jsonl`. `npm run e2e:replay` then plays those replies back in order, with no model, in seconds. That checks the controller still handles what the real model actually said (odd formatting, an unexpected action) after a code change. Prompts that changed since the recording are listed as drift; if the flow changed enough that the run asks for more replies than were recorded, the scenario fails and needs a new recording. Scenarios without a recording are skipped.

## Benchmark: agentic chat vs one conversation

`npm run bench` runs the same tasks two ways, with the same model, project copy and time limit, and scores both with hidden checks the agents never see:

- **single**: one plain conversation. The extension's own sub-agent loop gets the user's request as its only task and may change any file. It has the same tools (read, search, write, run commands) but no coordinator, planner, review or verification.
- **agentic**: the full chat, as in the scenarios above. The autopilot allows everything and accepts the drafts at the end.

```bash
AGENTIC_E2E_MODEL=qwen3-8b-16k npm run bench
# a few tasks, once each:
AGENTIC_E2E_MODEL=qwen3-8b-16k AGENTIC_BENCH_ONLY=fix-bug,find-throwing-50 AGENTIC_BENCH_REPEATS=1 npm run bench
```

The tasks (`e2e/bench/tasks.ts`):

- **Fixed tasks on the thermostat project:** fix-bug, three-changes, config-module, document-all and explain-bug (a question).
- **Edit ladder:** a generated shop project with 20 pricing modules, and a request with 1, 3, 6 or 10 changes in different files (`edit-K-of-20`). The same 3 changes are also asked of a project with 100 modules (`edit-3-of-100`).
- **Research ladder:** "which modules throw on a negative quantity?" over 5, 20, 50 or 100 modules (`find-throwing-N`). The modules are written so that a text search alone can't tell; the code has to be read.

Each attempt gets:

- **A score:** the share of the task's checks that pass, so partial credit counts. For the research ladder, this is the share of modules classified right.
- **Collateral damage:** existing files changed that the request did not name, or files deleted.
- **A false "done":** a change task that scored below 1 while the answer did not admit any shortfall.
- **Cost:** minutes, model calls, prompt and completion tokens, and the largest prompt (how full the context got).

`test/bench.test.ts` proves every check passes on a correct solution and fails on the untouched project, and that the research answer key matches what the code really does.

Results go to `e2e/results/<time>-bench/`:

- `attempts.jsonl`, written after every attempt;
- `scoreboard.md`, with totals, per-task rows and both ladders;
- `summary.json`;
- one folder per attempt, holding the transcript, or for single mode its events and answer.

To score a finished run's answers again after a check was fixed, without a model: `AGENTIC_BENCH_RESCORE=e2e/results/<run>-bench npm run bench:rescore`. Only questions are scored again (from the saved answer, kept up to 4000 characters); change tasks keep their score. It writes `scoreboard-rescored.md` with a list of the scores that changed.

The modes take turns on every task, so a slow hour of the GPU affects both alike.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENTIC_BENCH_ONLY` | all | Comma-separated task names. |
| `AGENTIC_BENCH_MODES` | `single,agentic` | Which ways to run. |
| `AGENTIC_BENCH_REPEATS` | `3` | Attempts per task and mode. An 8B model varies a lot between runs. |
| `AGENTIC_BENCH_TIMEOUT_MIN` | `30` | Time limit per attempt, the same for both modes. A stopped attempt is scored on what it left. |
| `AGENTIC_BENCH_SINGLE_TURNS` | `60` | Steps the single conversation may take. Each agentic sub-agent has 30. |
| `AGENTIC_BENCH_RESUME` | none | A results folder: continue an interrupted benchmark there, skipping attempts already saved. |

The model settings (`AGENTIC_E2E_MODEL`, `AGENTIC_E2E_CONTEXT` and the others) are the same as for the scenarios.

## Scenarios

All in `e2e/scenarios.ts` and `e2e/scenarios2.ts`, on a small thermostat project in plain Node (`e2e/projects.ts`). Its five tests pass. Until 2026-12-01 nearly every scenario started from a copy with a planted bug and one failing test, so 48 of 53 requests met a red test they were not about. Now only the scenarios about that test or bug start from it (`thermostatWithBug`: command-use, verify-fix, fix-and-add-test, research-finds-bug, impossible-constraint, fix-old-failing-test), plus two that ask on purpose what happens when an old failure is not the request's: old-failure-not-asked and rename-with-old-failure. Results from run 42 and earlier are on the old project, so compare rates across that line with care.

Every scenario must end: no stall, no timeout, nothing still waiting for the user, no error in the chat, a Finished bar, and the coordinator's last message must be an answer or final reply. If a command's latest run failed, that answer must say so. On top of that:

| Scenario | Mode | Checks |
| --- | --- | --- |
| `research-answer` | Plan | A read-only question is researched by a sub-agent and the answer names `src/thermostat.js` and the default of 21. No drafts. |
| `change-final-reply` | Act, Edit files on | `toFahrenheit` is added and works (`toFahrenheit(100) === 212`), and the run ends with the coordinator's final reply. |
| `command-use` | Act, project with the bug | `node test.js` is actually run, the answer names the failing `average` test, and no file is changed. |
| `verify-fix` | Act, project with the bug, Edit files and Run commands on, `node test.js` approved | The bug is fixed so `node test.js` passes, the coordinator ran the checks on the drafts, and the Finished bar says whether it was verified. |
| `draft-for-review` | Act, Edit files off | `docs/usage.md` waits as a pending draft, and no sub-agent asks the user to review it instead of finishing. |

Since the second session there are also: `project-skill-trusted`, `project-skill-untrusted`, `long-conversation` (coordinator compaction with a 1,500-token history), `small-context-change` (a 6k context so sub-agents summarize their steps), `cut-off-answer` (a 1,500-token reply cap), `parallel-changes`, `dependent-changes`, `stop-then-continue` (Stop pressed 20 s after the first sub-agent started), `stop-before-start` (Stop pressed while the coordinator still prepares the run, before any sub-agent started), `command-denied`, `missing-script`, `question-then-answer`, `no-json-mode` (structured output off) and `research-not-change`. Scenarios can set their own model settings (`model`), history budget, approval answers (`deny`), and a Stop (`stopAfterMs`, counted from the first sub-agent's start, or with `stopAt: "starting"` from the start of the run). The harness mirrors the extension's defaults: built-in skills, conversation and sub-agent compaction, auto-retries and the standard oversight level.

To add one: give it a small project, a prompt that once went wrong, and checks on the outcome (files, commands, the answer's facts), not on wording.
