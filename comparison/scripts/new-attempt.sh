#!/usr/bin/env bash
# Makes a fresh, writable copy of the pristine project for one attempt.
#
#   comparison/scripts/new-attempt.sh <contender> <n> [BASE]
#
# contender: claude | single | plugin. Prints the attempt's project folder.
set -euo pipefail
CONTENDER="${1:?contender: claude, single or plugin}"
N="${2:?attempt number}"
BASE="${3:-$HOME/agentic-compare}"
case "$CONTENDER" in claude|single|plugin) ;; *) echo "contender must be claude, single or plugin" >&2; exit 1;; esac
DIR="$BASE/runs/$CONTENDER-$N"
if [ -e "$DIR" ]; then echo "$DIR already exists; pick another number" >&2; exit 1; fi
mkdir -p "$DIR"
cp -r "$BASE/pristine" "$DIR/project"
chmod -R u+w "$DIR/project"
find "$DIR/project" -name '__pycache__' -prune -exec rm -rf {} +
printf '{"contender": "%s", "attempt": %s, "created": "%s"}\n' "$CONTENDER" "$N" "$(date -u +%FT%TZ)" > "$DIR/run.json"
echo "$DIR/project"
