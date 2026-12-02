#!/usr/bin/env bash
# Builds the comparison's fixed starting point from the pinned tomlkit commit.
#
#   comparison/scripts/prepare.sh [BASE]        (BASE defaults to ~/agentic-compare)
#
# BASE/pristine   the project every contender starts from (never edited)
# BASE/hidden     the held-back compliance suite, added back only by score.py
# BASE/venv       Python with the pinned test tools (pytest, PyYAML, mypy, ruff)
# BASE/baseline   what the scorer measures on the untouched project
#
# Then make one fresh copy per attempt with new-attempt.sh. This script uses git
# to fetch the pinned commit; the plugin itself never touches git.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$HERE/.." && pwd)"
BASE="${1:-$HOME/agentic-compare}"
REPO_URL="https://github.com/python-poetry/tomlkit.git"
COMMIT="d2aa305673a01eafd0edda54ef07ebcb8902f4d4"         # tag 0.15.3
CORPUS_URL="https://github.com/toml-lang/toml-test.git"
CORPUS_COMMIT="08ed8697864548b3cdb4b8decbf496bef47e1c82"  # tomlkit's submodule pin at 0.15.3

PY="${PYTHON:-python3}"
"$PY" -c 'import sys; assert sys.version_info >= (3, 9), "Python 3.9 or newer is needed"'

mkdir -p "$BASE"
cd "$BASE"

if [ ! -d src/.git ]; then
  git clone --quiet "$REPO_URL" src
fi
git -C src fetch --quiet origin "$COMMIT" 2>/dev/null || true
git -C src -c advice.detachedHead=false checkout --quiet "$COMMIT"
if [ ! -d corpus/.git ]; then
  git clone --quiet "$CORPUS_URL" corpus
fi
git -C corpus -c advice.detachedHead=false checkout --quiet "$CORPUS_COMMIT"

# The project the contenders see. Left out: git data, packaging and CI files, lock
# files, the changelog, Sphinx docs, and the project's AGENTS.md (it is about
# opening pull requests, and Claude Code does not read it while the plugin does,
# so it would treat the contenders differently). The compliance suite is held back.
rm -rf pristine hidden
mkdir -p pristine hidden/tests
cp -r src/tomlkit pristine/tomlkit
cp -r src/tests pristine/tests
cp src/pyproject.toml src/README.md src/LICENSE pristine/
rm -rf pristine/tests/toml-test pristine/tests/test_toml_tests.py
find pristine -name '__pycache__' -prune -exec rm -rf {} +

cp src/tests/test_toml_tests.py hidden/tests/
mkdir -p hidden/tests/toml-test
cp -r corpus/tests hidden/tests/toml-test/tests

# Every file must match the kit's manifest, so all contenders and all machines start from the same bytes.
( cd pristine && find . -type f | LC_ALL=C sort | sed 's|^\./||' | while read -r f; do sha256sum "$f"; done ) > pristine.sha256
if ! diff -q "$KIT/project.sha256" pristine.sha256 >/dev/null; then
  echo "The snapshot differs from comparison/project.sha256:" >&2
  diff "$KIT/project.sha256" pristine.sha256 | head -20 >&2
  exit 1
fi
chmod -R a-w pristine hidden

if [ ! -x venv/bin/python ]; then
  "$PY" -m venv venv
fi
venv/bin/python -m pip install --quiet --disable-pip-version-check -r "$KIT/requirements.txt"

# The baseline: what the untouched project scores, measured the same way as an attempt.
rm -rf baseline
venv/bin/python -I "$KIT/scripts/score.py" --base "$BASE" --attempt pristine --out baseline --label baseline
echo
echo "Ready in $BASE. Make an attempt folder with: $KIT/scripts/new-attempt.sh <contender> <n>"
