#!/usr/bin/env bash
# Runs ONE Claude attempt headless with Claude Code, on a folder made by new-attempt.sh.
#
#   source ~/agentic-compare/venv/bin/activate
#   comparison/scripts/run-claude.sh ~/agentic-compare/runs/claude-1/project [model]
#
# Same prompt (prompt.txt), same project copy and same time limit as the local
# contenders. Edits are accepted automatically inside the folder; shell commands
# are limited to Python and read-only tools; web tools are off, since the local
# contenders have no web. Uses no GPU.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$HERE/.." && pwd)"
PROJECT="$(cd "${1:?give the project folder of the attempt}" && pwd)"
MODEL="${2:-}"
ATTEMPT="$(dirname "$PROJECT")"
LIMIT_MIN="${COMPARE_TIMEOUT_MIN:-240}"

command -v claude >/dev/null || { echo "Claude Code (claude) is not installed" >&2; exit 1; }
python3 -m pytest --version >/dev/null 2>&1 || { echo "python3 -m pytest does not run: activate the comparison venv first" >&2; exit 1; }
python3 - "$ATTEMPT/run.json" <<'EOF' || exit 1
import json, sys
m = json.load(open(sys.argv[1]))
if m.get("contender") != "claude": sys.exit(f"{sys.argv[1]} was made for {m.get('contender')!r}, not 'claude'")
if m.get("finished"): sys.exit("this attempt has already been run; make a new attempt folder")
EOF
if [ -s "$HOME/.claude/CLAUDE.md" ]; then
  echo "~/.claude/CLAUDE.md has content; move it aside for the run so Claude gets only the prompt" >&2
  exit 1
fi

ARGS=(-p "$(cat "$KIT/prompt.txt")" --output-format json --permission-mode acceptEdits
  --allowedTools "Read" "Edit" "Write" "Glob" "Grep" "Bash(python3:*)" "Bash(ls:*)" "Bash(cat:*)" "Bash(head:*)" "Bash(tail:*)" "Bash(wc:*)" "Bash(grep:*)" "Bash(find:*)" "Bash(diff:*)"
  --disallowedTools "WebFetch" "WebSearch")
[ -n "$MODEL" ] && ARGS+=(--model "$MODEL")

# Claude works on a copy in a temporary folder, away from ~/agentic-compare, so the hidden suite
# and other attempts are not next to it; the result is copied back afterwards.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/compare-claude-XXXXXX")"
cp -r "$PROJECT" "$WORK/project"

STARTED="$(date -u +%FT%TZ)"
T0=$(date +%s)
set +e
( cd "$WORK/project" && timeout "${LIMIT_MIN}m" claude "${ARGS[@]}" < /dev/null ) > "$ATTEMPT/claude-output.json" 2> "$ATTEMPT/claude-stderr.log"
CODE=$?
set -e
T1=$(date +%s)
rm -rf "$PROJECT"
cp -r "$WORK/project" "$PROJECT"
rm -rf "$WORK"

python3 - "$ATTEMPT" "$STARTED" "$((T1 - T0))" "$CODE" "${MODEL:-default}" <<'EOF'
import datetime, json, sys
from pathlib import Path
attempt, started, secs, code, model = Path(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
meta = json.loads((attempt / "run.json").read_text())
try:
    out = json.loads((attempt / "claude-output.json").read_text())
except Exception:
    out = {}
ended = "timed out" if code == 124 else "finished" if code == 0 and not out.get("is_error") else f"error (exit {code})"
(attempt / "final-message.md").write_text(str(out.get("result", "")) + "\n")
meta.update(
    model=model,
    started=started,
    finished=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    minutes=round(secs / 60, 1),
    ended=ended,
    turns=out.get("num_turns"),
    cost_usd=out.get("total_cost_usd"),
    session_id=out.get("session_id"),
)
(attempt / "run.json").write_text(json.dumps(meta, indent=2) + "\n")
print(f"claude: {ended} after {meta['minutes']} min; run.json and final-message.md written in {attempt}")
EOF
