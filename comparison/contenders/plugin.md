# Contender 3: the plugin

The full Agentic Code chat in Act mode with qwen3-8b-8k (context 8,192): coordinator, plan,
sub-agents with file scopes, review, acceptance checks and verification. It runs headless through the
e2e harness (`e2e/harness.ts`), the same code the extension runs, so it is timed, recorded and
repeatable. The autopilot answers cards as a reviewing user would (the same rules as the e2e runs),
the configured check is the test command, held changes to existing tests are rejected (the prompt
forbids them), and all other drafts are accepted at the end.

Which plugin commit: whatever `claude/project-thread-q05q51` is based on. It is PR #54's branch as
of 2026-12-02 (`68d4263`). To compare a later plugin version, update the kit branch from PR #54 first
and record the commit; run all plugin attempts on one commit.

## Before each run: Oskar's GPU rules

The same as `single.md`: his GO before loading the model, "starting" and "released", stop on
"pause", never while the e2e runs use the GPU, and commit the offload-log row afterwards.

## Each attempt

```bash
cd ~/agentic-compare-kit
source ~/agentic-compare/venv/bin/activate
P=$(comparison/scripts/new-attempt.sh plugin 1)
AGENTIC_COMPARE=1 AGENTIC_COMPARE_MODE=plugin AGENTIC_COMPARE_PROJECT="$P" \
AGENTIC_E2E_MODEL=qwen3-8b-8k AGENTIC_E2E_CONTEXT=8192 \
  npx tsc -p tsconfig.e2e.json && npx vitest run --config vitest.e2e.config.mts e2e/compare.e2e.ts
~/agentic-compare/venv/bin/python -I comparison/scripts/score.py --base ~/agentic-compare --attempt "$P"
```

`AGENTIC_COMPARE_TIMEOUT_MIN=240` and `AGENTIC_E2E_PARALLEL=1` (one sub-agent at a time on one GPU,
as measured on 2026-11-26) are the defaults. The attempt folder gets `run.json`,
`final-message.md`, `transcript.md`, `commands.log`, the chat state and `model-calls.jsonl`.

## Optional: a look in the real extension

Not scored. To see the same task in VS Code, open a fresh attempt copy (`new-attempt.sh plugin 90`)
as the workspace with the extension installed from this commit, add the check
`python3 -m pytest -q -p no:cacheprovider` when asked, paste `prompt.txt` in Act mode, and accept the
drafts at the end. Useful for screenshots; the headless runs are the ones compared.
