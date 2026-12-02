# Contender 1: Claude

Claude Code, headless (`claude -p`), one session per attempt. Uses no GPU, so it can run while the
PC's GPU is busy, but only once Oskar says the comparison may start.

## Setup (once)

- Claude Code installed and signed in on the machine that runs it (WSL on the PC, or any Linux
  machine with Python 3.9 or newer). The comparison was prepared with `prepare.sh` there.
- Record which model is used. Default: the newest Opus available; pass it as the second argument so
  `run.json` names it.
- Nothing may give Claude more than the prompt: no `CLAUDE.md` in `~/agentic-compare` or above it,
  and `~/.claude/CLAUDE.md` moved aside for the run (the script refuses to start otherwise). Do not
  run it inside the kit checkout, which holds the answer key.

## Each attempt

```bash
cd ~/agentic-compare-kit
source ~/agentic-compare/venv/bin/activate
P=$(comparison/scripts/new-attempt.sh claude 1)
comparison/scripts/run-claude.sh "$P" claude-opus-5-5     # model id as you choose; time limit 240 min
~/agentic-compare/venv/bin/python -I comparison/scripts/score.py --base ~/agentic-compare --attempt "$P"
```

What `run-claude.sh` does: runs `claude -p "<prompt.txt>"` in a temporary copy of the attempt's
project (outside `~/agentic-compare`, so the hidden suite and other attempts are not beside it, then
copies the result back), with
`--permission-mode acceptEdits`, file tools allowed, shell commands limited to `python3` and
read-only tools (`ls`, `cat`, `head`, `tail`, `wc`, `grep`, `find`, `diff`), and `WebFetch` and
`WebSearch` turned off. It stops it after 240 minutes. It writes `claude-output.json` (the CLI's
result, with turns and cost), `final-message.md` and `run.json` (minutes, how it ended, model).

A command Claude is not allowed to run is refused and it carries on; that is the same for every
Claude attempt. Do not answer questions or nudge it during the run.
