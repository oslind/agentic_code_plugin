"""Makes one blinded packet per scored attempt, for the judge (comparison/judge-prompt.md).

    venv/bin/python -I comparison/scripts/judge_packets.py --base BASE

Each packet BASE/judging/<letter>/ holds the attempt's ANALYSIS.md, CHANGES.md,
final message, a unified diff against the pristine project, and the automatic
score, with the contender's name and model taken out. The key from letter to
attempt is written to BASE/judging/KEY.json: keep it closed until the judging
is done.
"""

from __future__ import annotations

import argparse
import difflib
import json
import random
import re
import shutil
import string

from pathlib import Path


SKIP = {"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".agentic", ".claude"}
NAMES = re.compile(r"\b(claude|anthropic|opus|sonnet|haiku|fable|qwen\S*|ollama|agentic code|sub-?agents?|coordinator)\b", re.I)


def files_of(root: Path) -> dict[str, Path]:
    return {p.relative_to(root).as_posix(): p for p in root.rglob("*") if p.is_file() and not SKIP & set(p.relative_to(root).parts) and p.suffix != ".pyc"}


def diff(pristine: Path, project: Path) -> str:
    a, b = files_of(pristine), files_of(project)
    out: list[str] = []
    for rel in sorted(set(a) | set(b)):
        if rel in ("ANALYSIS.md", "CHANGES.md"):
            continue
        old = a[rel].read_text(encoding="utf-8", errors="replace").splitlines(keepends=True) if rel in a else []
        new = b[rel].read_text(encoding="utf-8", errors="replace").splitlines(keepends=True) if rel in b else []
        if old != new:
            out += difflib.unified_diff(old, new, f"a/{rel}", f"b/{rel}", n=3)
    return "".join(out)


def scrub(text: str) -> str:
    return NAMES.sub("[name removed]", text)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    args = ap.parse_args()
    base = Path(args.base).expanduser().resolve()
    attempts = sorted(p.parent for p in (base / "runs").glob("*/score/score.json"))
    attempts = [a.parent for a in attempts]
    if not attempts:
        raise SystemExit("no scored attempts: run score.py on each attempt first")
    out = base / "judging"
    if out.exists():
        shutil.rmtree(out)
    out.mkdir()
    letters = random.sample(string.ascii_uppercase, len(attempts))
    key: dict[str, str] = {}
    for letter, attempt in zip(letters, attempts):
        key[letter] = attempt.name
        d = out / letter
        d.mkdir()
        project = attempt / "project"
        for name in ("ANALYSIS.md", "CHANGES.md"):
            src = project / name
            (d / name).write_text(scrub(src.read_text(encoding="utf-8", errors="replace")) if src.exists() else f"({name} was not written)\n")
        final = attempt / "final-message.md"
        (d / "final-message.md").write_text(scrub(final.read_text(encoding="utf-8", errors="replace")) if final.exists() else "(no final message)\n")
        (d / "changes.diff").write_text(diff(base / "pristine", project))
        score = json.loads((attempt / "score" / "score.json").read_text())
        for k in ("label", "attempt", "run"):
            score.pop(k, None)
        (d / "automatic-score.json").write_text(json.dumps(score, indent=1) + "\n")
    (out / "KEY.json").write_text(json.dumps(key, indent=1) + "\n")
    print(f"{len(attempts)} packets in {out}: {', '.join(sorted(key))}. The key is in {out / 'KEY.json'}; do not give it to the judge.")


if __name__ == "__main__":
    main()
