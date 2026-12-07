# Contender 2: a single local LLM in one conversation

qwen3-8b-8k (Ollama, context 8,192) in one conversation: the extension's own sub-agent loop
(`Worker`) gets the whole prompt as its only task, may change any file in the project, and has the
same tools as the plugin's sub-agents (read, search, write, run the test command). There is no
coordinator, plan, review or verification. This is the baseline `npm run bench` already uses
(`e2e/bench/single.ts`); see README.md for why a plain paste-the-code chat cannot be the contender
with an 8k context.

## Before each run: Oskar's GPU rules

- Ask Oskar for a GO before loading the model; say "starting" and "released".
- Stop at once if he says "pause" (Ctrl+C; the attempt is then scored as stopped).
- The runner unloads the model afterwards and adds a row to `docs/local-llm/offload-log.md` in the
  kit checkout; commit that row afterwards, as for the e2e runs.
- Never change or reinstall the Ollama service.
- Do not run while the e2e judged runs use the GPU.

## Setup (once)

As README.md step 1: the kit checkout `~/agentic-compare-kit` with `npm ci`, Node 20 (nvm), and
`prepare.sh` done. The model `qwen3-8b-8k` exists in Ollama (it is the one the e2e runs use).

## Each attempt

```bash
cd ~/agentic-compare-kit
source ~/agentic-compare/venv/bin/activate      # so python3 -m pytest works for the model's commands
P=$(comparison/scripts/new-attempt.sh single 1)
AGENTIC_COMPARE=1 AGENTIC_COMPARE_MODE=single AGENTIC_COMPARE_PROJECT="$P" \
AGENTIC_E2E_MODEL=qwen3-8b-8k AGENTIC_E2E_CONTEXT=8192 \
  npx tsc -p tsconfig.e2e.json && npx vitest run --config vitest.e2e.config.mts e2e/compare.e2e.ts
~/agentic-compare/venv/bin/python -I comparison/scripts/score.py --base ~/agentic-compare --attempt "$P"
```

Settings and their defaults: `AGENTIC_COMPARE_TIMEOUT_MIN=240`, `AGENTIC_COMPARE_SINGLE_TURNS=300`
(steps the one conversation may take; the benchmark's 60 is far too few for this task),
`AGENTIC_E2E_TEMPERATURE=0.2`. Keep them the same for every single attempt.

The runner loads the attempt's copy, runs the conversation, writes what it wrote back into the copy
(also when it timed out), and leaves `run.json`, `final-message.md`, `events.log` and
`model-calls.jsonl` in the attempt folder.

## Neutral write results (from 2026-12-07)

The worker's write result is the plugin's review wording ("This is a draft ... say it is ready for
review"). A plain single conversation never sees that, and in single-1 it made qwen stop after the
analysis. Oskar chose to rerun single with a neutral result instead ("The file is written for this
task. Carry on with the rest of the request."); the runner rewrites only what the model sees, and
`run.json` records `draftWording`. `AGENTIC_COMPARE_DRAFT_WORDING=plugin` restores the old wording.
single-1 (plugin wording) is kept as recorded; single-2 is the rerun.
