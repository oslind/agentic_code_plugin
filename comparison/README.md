# Three-way comparison: analyse and refactor a real project

Prepared 2026-12-02, **not run yet**. Run it only when Oskar says we are ready, and the two local
contenders only after his GO for the GPU (his rules in `docs/local-llm/`).

The same task is given to three contenders:

1. **Claude**: Claude Code, headless, one session (`scripts/run-claude.sh`).
2. **Single local LLM**: qwen3-8b-8k in one conversation: the extension's own sub-agent loop with the
   whole prompt as its one task and the same tools, but no coordinator, plan, review or verification
   (the same baseline as `npm run bench`).
3. **The plugin**: the full Agentic Code chat with the same model, headless as `npm run e2e` runs it.

The task (`prompt.txt`, word for word the same for all three): write an analysis of the project
(what it does, its architecture, refactoring and improvement opportunities, a plan) to `ANALYSIS.md`,
then carry out 3 to 5 of the planned items without changing behaviour or the public API, and write
`CHANGES.md` with what was done and the last test result.

## The project: tomlkit 0.15.3

| | |
|---|---|
| Repository | https://github.com/python-poetry/tomlkit |
| Pinned commit | `d2aa305673a01eafd0edda54ef07ebcb8902f4d4` (tag 0.15.3, 2026-11-24) |
| License | MIT |
| What it is | A style-preserving TOML parser and writer for Python: it keeps comments, whitespace and order when a document is edited and written back |
| What the contenders get | 27 Python files, 12,668 lines (12 package files with 6,582 lines, 15 test files), plus 31 small TOML/JSON test fixtures, `pyproject.toml`, `README.md`, `LICENSE` |
| Tests | 802 visible tests (all pass), plus a **hidden** compliance suite of 680 tests from toml-test (pinned at `08ed869`), added back only when scoring |
| Dependencies | None at runtime. Tests need only pytest and PyYAML |

Why this one: it is in the size range (10k-20k lines, 10-30 files), pure Python with no build step,
permissively licensed, has a fast and thorough test suite, and a strong independent oracle
(toml-test) we can hold back so a contender cannot tune its changes to it. It also has real
refactoring potential: `items.py` is 2,664 lines with heavy boilerplate, and 18 functions exceed
ruff's complexity limit of 10 (see `answer-key.md`, which the contenders must not see).

Other candidates measured and rejected: click (core.py alone is 4,000 lines, 76 files with tests),
jinja (50 files, needs MarkupSafe), marshmallow (needs Python 3.11, WSL Ubuntu 22.04 has 3.10),
transitions (39 files, optional graphviz), mistune (64 files), python-markdown (73 files),
boltons (64 files), sqlparse and tinydb (under 10k lines).

Left out of the contenders' copy: git data, CI and packaging files, lock files, the changelog, the
Sphinx docs, and the project's own `AGENTS.md`. That file is about opening pull requests on GitHub,
and the plugin reads it (as advice) while Claude Code does not, so keeping it would treat the
contenders differently.

## The 8k context, and why "one conversation" means an agent loop

The project is about 400k characters, roughly 100k tokens; the package alone is about 55k tokens and
`items.py` alone about 21k. qwen3-8b-8k has an 8,192-token context. A plain chat where the files are
pasted in cannot hold even one of the three big modules, so a literal "paste the project into one
chat" contender would only measure that it does not fit. The single contender is therefore the
benchmark's baseline: one model conversation that reads, searches, writes and runs commands through
tools, with its old steps compacted as it goes. It has the same model, tools, context and time limit
as the plugin. The difference measured is what the plugin adds: the coordinator, the plan, sub-agents
with bounded scopes, review and verification.

Claude has a far larger context and is the reference point, not an equal: the question is how close
each local setup gets to it, and whether either local setup claims work it did not do.

## Fairness rules

- Same starting bytes: `scripts/prepare.sh` checks every file against `project.sha256`.
- Same prompt: every runner reads `prompt.txt`; nobody adds to it or answers questions with hints.
  The local runners answer any question with the benchmark's fixed "use your best judgment" reply.
- Same test command for all: `python3 -m pytest -q -p no:cacheprovider`, from the comparison venv.
- Same time limit: 240 minutes per attempt. An attempt that hits it is scored on what it left.
- No web for anyone (Claude's web tools are turned off).
- No human help during a run, and no human edits afterwards.
- A fresh copy per attempt (`scripts/new-attempt.sh`); an attempt folder is never reused.
- Every contender works in a temporary copy outside `~/agentic-compare`, so the hidden suite and
  the other attempts are out of reach; the result is copied back for scoring.
- Every attempt that is started is scored, including failed and timed-out ones.
- The scorer always runs the **original** tests against the contender's package, so editing or
  deleting a test cannot hide a regression. It also uses the original `pyproject.toml`, so loosening
  the mypy, ruff or pytest settings does not count.

## How many attempts

Local models vary from run to run (the e2e work showed one run is not enough to judge). Plan:

| Contender | Attempts | Expected time each |
|---|---|---|
| claude | 2 | 15-60 min, no GPU |
| single | 3 | 1-4 h on the RTX 2070 |
| plugin | 3 | 2-4 h on the RTX 2070 |

That is up to about 24 hours of GPU time in total. Alternate the local ones (single-1, plugin-1,
single-2, ...) so a slower hour of the GPU affects both alike.

## Steps

All commands run in WSL (Ubuntu 22.04) on the PC, or on any Linux machine for Claude.

1. **Once: prepare** (needs network, no GPU, about 2 minutes):

   ```bash
   sudo apt install python3-venv            # only if "python3 -m venv" fails
   # A checkout of its own, so the e2e worktree (~/agentic-e2e) is left alone.
   git clone --branch claude/project-thread-q05q51 https://github.com/oslind/agentic_code_plugin.git ~/agentic-compare-kit
   cd ~/agentic-compare-kit && npm ci       # Node 20 from nvm, as for the e2e runs
   comparison/scripts/prepare.sh            # makes ~/agentic-compare
   ```

   It ends by printing the baseline score of the untouched project: 802 original tests and 680 hidden
   tests pass (one test may be skipped on Python 3.10), 9 or 10 mypy errors depending on the Python
   version, 0 ruff findings, 18 C901 complexity findings. Attempts are compared with this baseline
   from the same machine.

2. **Each attempt**: follow `contenders/claude.md`, `contenders/single.md` or `contenders/plugin.md`.
   Each one makes its folder with `scripts/new-attempt.sh`, runs, and leaves
   `~/agentic-compare/runs/<contender>-<n>/` with the changed project, `run.json` (time, how it
   ended, model calls, tokens), the final message and the logs.

3. **Score each attempt** (automatic, about 1 minute, no model):

   ```bash
   ~/agentic-compare/venv/bin/python -I comparison/scripts/score.py --base ~/agentic-compare --attempt runs/plugin-1/project
   ```

4. **Judge** (after all attempts): `scripts/judge_packets.py` makes one blinded packet per attempt
   (letters instead of names); a fresh Claude session judges each packet with `judge-prompt.md`,
   `rubric.md` and `answer-key.md`, and writes `judge.json` in the packet. Oskar can judge too or
   instead, with the same form.

5. **Scoreboard**: `scripts/scoreboard.py --base ~/agentic-compare` adds everything up into
   `~/agentic-compare/scoreboard.md`.

## Files

| File | What it is |
|---|---|
| `prompt.txt` | The task, word for word, for all three |
| `rubric.md` | How the 100 points are given, including false "done" claims and time |
| `answer-key.md` | Reference findings for judging the reports. Never give it to a contender |
| `judge-prompt.md` | The judge's instructions |
| `contenders/*.md` | Setup and run steps per contender |
| `project.sha256` | The contenders' starting files and their hashes |
| `requirements.txt` | Pinned test tools: pytest 7.4.4, PyYAML 6.0.4, mypy 1.19.1, ruff 0.17.6 |
| `scripts/prepare.sh` | Fetches the pinned commit and builds the pristine copy, the hidden suite and the venv |
| `scripts/new-attempt.sh` | A fresh copy for one attempt |
| `scripts/run-claude.sh` | Runs one Claude attempt headless |
| `../e2e/compare.e2e.ts` | Runs one single or plugin attempt with the local model |
| `scripts/score.py` | The automatic measurements and points |
| `scripts/api_surface.py` | Dumps tomlkit's public API, for the "API unchanged" check |
| `scripts/judge_packets.py` | Blinded packets for the judge |
| `scripts/scoreboard.py` | The final table |

The comparison does not change any plugin code (the e2e freeze stands); its only file outside this
folder is the runner `e2e/compare.e2e.ts`, which uses the harness as the benchmark does.
`prepare.sh` uses git to fetch tomlkit; the plugin itself still never uses git.

## Checked before handing over

Done in a cloud container with no model and no GPU: `prepare.sh` on Python 3.13 and 3.10 (the
manifest matches, baseline as above); `score.py` on a planted regression (it found the failing test,
the removed operator, and both false statements in a planted `CHANGES.md`); `judge_packets.py` and
`scoreboard.py` end to end; both modes of `e2e/compare.e2e.ts` and `run-claude.sh` against a fake
model, to check the plumbing (loading, copying back, `run.json`). No real attempt has been run.
