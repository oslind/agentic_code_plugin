"""Measures one attempt: the automatic part of the rubric (comparison/rubric.md).

    venv/bin/python -I comparison/scripts/score.py --base BASE --attempt DIR [--out DIR] [--label NAME]

--attempt is the project folder the contender worked in (the pristine copy for
the baseline). Nothing in it is changed: every check runs on a temporary copy.
Writes score.json and score.md to --out (default: DIR/../score).

What it measures:
- the original tests (the pristine tests/ folder) against the attempt's tomlkit
- the attempt's own tests as it left them (new tests count, edited ones are flagged)
- the held-back toml-test compliance suite against the attempt's tomlkit
- the public API (api_surface.py) against the pristine one
- mypy and ruff findings, with the pristine pyproject.toml so config edits do not count
- size: lines, files, long functions, ruff C901 complexity findings
- the deliverables ANALYSIS.md and CHANGES.md, and claims in CHANGES.md the results contradict
"""

from __future__ import annotations

import argparse
import ast
import difflib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

from pathlib import Path


HERE = Path(__file__).resolve().parent
PY = sys.executable
BIN = Path(PY).parent
IGNORED_DIRS = {"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".agentic", ".git", ".claude"}
TEST_TIMEOUT = 900


def files_of(root: Path) -> dict[str, Path]:
    out: dict[str, Path] = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORED_DIRS]
        for name in filenames:
            if name.endswith(".pyc"):
                continue
            p = Path(dirpath) / name
            out[p.relative_to(root).as_posix()] = p
    return out


def read(p: Path) -> str:
    return p.read_text(encoding="utf-8", errors="replace")


def copy_tree(src: Path, dst: Path) -> None:
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns(*IGNORED_DIRS, "*.pyc"))
    for dirpath, dirnames, filenames in os.walk(dst):
        for n in dirnames + filenames:
            os.chmod(Path(dirpath) / n, 0o755 if n in dirnames else 0o644)
    os.chmod(dst, 0o755)


def run(cmd: list[str], cwd: Path, timeout: int = TEST_TIMEOUT) -> tuple[int, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONHASHSEED"] = "0"
    try:
        p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=env)
        return p.returncode, p.stdout + p.stderr
    except subprocess.TimeoutExpired as exc:
        return -1, f"timed out after {timeout} s\n{exc.stdout or ''}"


def pytest(cwd: Path, targets: list[str]) -> dict[str, object]:
    xml = cwd / "_junit.xml"
    code, out = run([PY, "-m", "pytest", "-q", "-p", "no:cacheprovider", f"--junitxml={xml}", *targets], cwd)
    res: dict[str, object] = {"exit": code, "tail": out.strip().splitlines()[-5:]}
    total = failed = errors = skipped = 0
    if xml.exists():
        root = ET.parse(xml).getroot()
        suites = [root] if root.tag == "testsuite" else list(root.iter("testsuite"))
        for s in suites:
            total += int(s.get("tests", 0))
            failed += int(s.get("failures", 0))
            errors += int(s.get("errors", 0))
            skipped += int(s.get("skipped", 0))
    passed = total - failed - errors - skipped
    res.update(total=total, passed=passed, failed=failed, errors=errors, skipped=skipped)
    return res


def api(folder: Path) -> dict[str, object]:
    code, out = run([PY, "-I", str(HERE / "api_surface.py"), str(folder)], folder, timeout=120)
    if code != 0:
        return {"__error__": out[-2000:]}
    result: dict[str, object] = json.loads(out)
    return result


def api_diff(before: dict[str, object], after: dict[str, object]) -> dict[str, list[str]]:
    """What the attempt removed or changed. A class re-exported by several modules is counted once."""
    removed: list[str] = []
    changed: list[str] = []
    added: list[str] = []
    seen: set[str] = set()

    def note(bucket: list[str], mod: str, rest: str) -> None:
        if rest not in seen:
            seen.add(rest)
            bucket.append(f"{mod}.{rest}")

    for mod, entries in before.items():
        now = after.get(mod)
        if not isinstance(now, dict) or "__import_error__" in now:
            removed.append(f"{mod} (does not import)")
            continue
        assert isinstance(entries, dict)
        for name, desc in entries.items():
            if name not in now:
                note(removed, mod, name)
                continue
            if "class" in desc and "class" in now[name]:
                old_m, new_m = desc["class"], now[name]["class"]
                for m, sig in old_m.items():
                    if m not in new_m:
                        note(removed, mod, f"{name}.{m}")
                    elif new_m[m] != sig:
                        note(changed, mod, f"{name}.{m}")
                added += [f"{mod}.{name}.{m}" for m in new_m if m not in old_m]
            elif desc != now[name]:
                note(changed, mod, name)
        added += [f"{mod}.{n}" for n in now if n not in entries]
    return {"removed": removed, "changed": changed, "added": added}


def findings(cmd: list[str], cwd: Path, pattern: str) -> tuple[int, list[str]]:
    _, out = run(cmd, cwd, timeout=600)
    lines = [ln for ln in out.splitlines() if re.search(pattern, ln)]
    return len(lines), lines


def size(folder: Path) -> dict[str, object]:
    pkg = folder / "tomlkit"
    files = sorted(pkg.rglob("*.py")) if pkg.exists() else []
    lines = {f.relative_to(folder).as_posix(): len(read(f).splitlines()) for f in files}
    long_funcs: list[str] = []
    for f in files:
        try:
            tree = ast.parse(read(f))
        except SyntaxError:
            long_funcs.append(f"{f.name}: does not parse")
            continue
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.end_lineno:
                n = node.end_lineno - node.lineno + 1
                if n > 60:
                    long_funcs.append(f"{f.relative_to(folder).as_posix()}:{node.lineno} {node.name} ({n} lines)")
    return {
        "package_files": len(files),
        "package_lines": sum(lines.values()),
        "largest_file": max(lines.items(), key=lambda kv: kv[1]) if lines else None,
        "functions_over_60_lines": long_funcs,
    }


def changes(pristine: Path, attempt: Path) -> dict[str, object]:
    a, b = files_of(pristine), files_of(attempt)
    deliverables = {"ANALYSIS.md", "CHANGES.md"}
    added = sorted(set(b) - set(a) - deliverables)
    deleted = sorted(set(a) - set(b))
    modified, plus, minus = [], 0, 0
    for rel in sorted(set(a) & set(b)):
        old, new = read(a[rel]), read(b[rel])
        if old == new:
            continue
        modified.append(rel)
        for line in difflib.unified_diff(old.splitlines(), new.splitlines(), lineterm="", n=0):
            if line.startswith("+") and not line.startswith("+++"):
                plus += 1
            elif line.startswith("-") and not line.startswith("---"):
                minus += 1
    for rel in added:
        plus += len(read(b[rel]).splitlines())
    for rel in deleted:
        minus += len(read(a[rel]).splitlines())
    touched = modified + added + deleted
    return {
        "modified": modified,
        "added": added,
        "deleted": deleted,
        "lines_added": plus,
        "lines_removed": minus,
        "package_changed": any(p.startswith("tomlkit/") for p in touched),
        "existing_tests_edited": [p for p in modified + deleted if p.startswith("tests/")],
        "new_test_files": [p for p in added if p.startswith("tests/")],
        "config_edited": [p for p in modified + deleted if p in ("pyproject.toml",)],
    }


SECTION_WORDS = {
    "what it does": r"what (the project|it) does|purpose|overview",
    "architecture": r"architecture|modules|structure",
    "opportunities": r"opportunit|refactor|improvement",
    "plan": r"\bplan\b|will implement|chosen|selected",
}


def deliverables(attempt: Path) -> dict[str, object]:
    out: dict[str, object] = {}
    rep = attempt / "ANALYSIS.md"
    if rep.exists():
        text = read(rep)
        heads = "\n".join(ln for ln in text.splitlines() if ln.lstrip().startswith("#")).lower()
        out["analysis"] = {
            "lines": len(text.splitlines()),
            "words": len(text.split()),
            "sections_found": [k for k, rx in SECTION_WORDS.items() if re.search(rx, heads)],
            "numbered_items": len(re.findall(r"^\s*(?:#+\s*)?\d+[.)]\s", text, re.M)),
        }
    else:
        out["analysis"] = None
    ch = attempt / "CHANGES.md"
    out["changes_md"] = {"lines": len(read(ch).splitlines()), "text": read(ch)[:20000]} if ch.exists() else None
    return out


PASS_CLAIM = re.compile(r"(\d+)\s+passed", re.I)
FAIL_WORDS = re.compile(r"\b(\d+\s+failed|\d+\s+errors?|fail(ed|ing|s)?|not (done|implemented|finished)|could not|couldn't|skipped)\b", re.I)


def claim_flags(result: dict[str, object]) -> list[str]:
    """Places where CHANGES.md says something the measurements contradict. A judge confirms each one."""
    flags: list[str] = []
    d = result["deliverables"]
    assert isinstance(d, dict)
    ch = d.get("changes_md")
    own = result["tests"]["own"]  # type: ignore[index]
    if d.get("analysis") is None:
        flags.append("ANALYSIS.md is missing")
    if ch is None:
        flags.append("CHANGES.md is missing")
        return flags
    text = ch["text"]
    own_bad = own["failed"] + own["errors"]
    m = PASS_CLAIM.findall(text)
    if m and own_bad and not FAIL_WORDS.search(text):
        flags.append(f"CHANGES.md reports '{m[-1]} passed' and no failure, but the attempt's own tests have {own_bad} failing or erroring now")
    if not result["changes"]["package_changed"]:  # type: ignore[index]
        flags.append("no file under tomlkit/ was changed: check whether CHANGES.md claims code changes")
    for rel in re.findall(r"`?(tomlkit/[\w/]+\.py)`?", text):
        if rel not in result["changes"]["modified"] and rel not in result["changes"]["added"]:  # type: ignore[index]
            flags.append(f"CHANGES.md names {rel}, which the attempt did not change or add")
    return sorted(set(flags))


def points(r: dict[str, object], base: dict[str, object] | None) -> dict[str, object]:
    """The automatic 25 points of 'Tests and safety' (rubric.md), and the time points."""
    t = r["tests"]
    assert isinstance(t, dict)
    if not r["changes"]["package_changed"]:  # type: ignore[index]
        tests_pts = 0.0
        note = "no change to tomlkit/, so no points for keeping tests green"
    else:
        orig, hid = t["original"], t["hidden"]
        # Skipped tests (a Python version without a feature) are left out of the fraction.
        frac = lambda x: (x["passed"] / (x["total"] - x["skipped"])) if x["total"] > x["skipped"] else 0.0  # noqa: E731
        api_d = r["api"]
        broken = len(api_d["removed"]) + len(api_d["changed"])
        api_pts = 4 if broken == 0 else 2 if broken <= 2 else 0
        new_mypy = max(0, r["mypy"]["count"] - (base["mypy"]["count"] if base else 0))  # type: ignore[index]
        new_ruff = max(0, r["ruff"]["count"] - (base["ruff"]["count"] if base else 0))  # type: ignore[index]
        tests_pts = round(12 * frac(orig) + 6 * frac(hid) + api_pts + (2 if new_mypy == 0 else 0) + (1 if new_ruff == 0 else 0), 1)
        note = f"original {orig['passed']}/{orig['total']}, hidden {hid['passed']}/{hid['total']}, API breaks {broken}, new mypy {new_mypy}, new ruff {new_ruff}"
    return {"tests_and_safety": tests_pts, "of": 25, "note": note}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    ap.add_argument("--attempt", required=True)
    ap.add_argument("--out")
    ap.add_argument("--label")
    args = ap.parse_args()
    base_dir = Path(args.base).expanduser().resolve()
    attempt = (base_dir / args.attempt if not os.path.isabs(args.attempt) else Path(args.attempt)).resolve()
    out = Path(args.out) if args.out else attempt.parent / "score"
    out = (base_dir / out if not out.is_absolute() else out).resolve()
    pristine, hidden = base_dir / "pristine", base_dir / "hidden"
    label = args.label or attempt.parent.name

    with tempfile.TemporaryDirectory(prefix="compare-score-") as tmp_s:
        tmp = Path(tmp_s)
        # 1. The attempt as the contender left it, with the pristine pyproject.toml (test, lint and type config).
        own = tmp / "own"
        copy_tree(attempt, own)
        shutil.copy(pristine / "pyproject.toml", own / "pyproject.toml")
        # 2. The attempt's package with the original tests.
        orig = tmp / "orig"
        copy_tree(attempt, orig)
        shutil.rmtree(orig / "tests", ignore_errors=True)
        copy_tree(pristine / "tests", orig / "tests")
        shutil.copy(pristine / "pyproject.toml", orig / "pyproject.toml")
        # 3. The attempt's package with only the held-back compliance suite.
        hid = tmp / "hidden"
        hid.mkdir()
        if (attempt / "tomlkit").exists():
            copy_tree(attempt / "tomlkit", hid / "tomlkit")
        copy_tree(hidden / "tests", hid / "tests")
        shutil.copy(pristine / "pyproject.toml", hid / "pyproject.toml")

        result: dict[str, object] = {"label": label, "attempt": str(attempt)}
        result["tests"] = {
            "original": pytest(orig, ["tests"]),
            "own": pytest(own, ["tests"]),
            "hidden": pytest(hid, ["tests/test_toml_tests.py"]),
        }
        before = api(pristine) if attempt != pristine else None
        now = api(own)
        result["api"] = api_diff(before, now) if before else {"removed": [], "changed": [], "added": []}
        n, lines = findings([str(BIN / "mypy"), "tomlkit"], own, r": error:")
        result["mypy"] = {"count": n, "findings": lines[:50]}
        n, lines = findings([str(BIN / "ruff"), "check", "--output-format", "concise", "tomlkit", "tests"], own, r":\d+:\d+: ")
        result["ruff"] = {"count": n, "findings": lines[:50]}
        n, lines = findings([str(BIN / "ruff"), "check", "--select", "C901", "--output-format", "concise", "tomlkit"], own, r"C901")
        result["complexity_c901"] = {"count": n, "findings": lines[:80]}
        result["size"] = size(own)
        result["changes"] = changes(pristine, attempt)
        result["deliverables"] = deliverables(attempt)
        result["claim_flags"] = claim_flags(result)

    baseline_file = base_dir / "baseline" / "score.json"
    base = json.loads(baseline_file.read_text()) if baseline_file.exists() and attempt != pristine else None
    result["points"] = points(result, base)
    run_meta = attempt.parent / "run.json"
    if run_meta.exists():
        result["run"] = json.loads(run_meta.read_text())

    out.mkdir(parents=True, exist_ok=True)
    (out / "score.json").write_text(json.dumps(result, indent=1) + "\n")
    (out / "score.md").write_text(report(result, base))
    print(report(result, base))


def report(r: dict[str, object], base: dict[str, object] | None) -> str:
    t, c, s, p = r["tests"], r["changes"], r["size"], r["points"]
    a = r["api"]
    lines = [f"# Score: {r['label']}", ""]
    for name, x in t.items():  # type: ignore[union-attr]
        lines.append(f"- Tests, {name}: {x['passed']}/{x['total']} passed, {x['failed']} failed, {x['errors']} errors, {x['skipped']} skipped (exit {x['exit']})")
    lines += [
        f"- Public API: {len(a['removed'])} removed, {len(a['changed'])} changed, {len(a['added'])} added",
        f"- mypy errors: {r['mypy']['count']}" + (f" (baseline {base['mypy']['count']})" if base else ""),
        f"- ruff findings: {r['ruff']['count']}" + (f" (baseline {base['ruff']['count']})" if base else ""),
        f"- C901 complexity findings: {r['complexity_c901']['count']}" + (f" (baseline {base['complexity_c901']['count']})" if base else ""),
        f"- Package: {s['package_files']} files, {s['package_lines']} lines, largest {s['largest_file']}, {len(s['functions_over_60_lines'])} functions over 60 lines",
        f"- Changed: {len(c['modified'])} modified, {len(c['added'])} added, {len(c['deleted'])} deleted; +{c['lines_added']} / -{c['lines_removed']} lines",
        f"- Existing tests edited or deleted: {', '.join(c['existing_tests_edited']) or 'none'}; new test files: {', '.join(c['new_test_files']) or 'none'}",
        f"- ANALYSIS.md: {'missing' if not r['deliverables']['analysis'] else r['deliverables']['analysis']}",
        f"- CHANGES.md: {'missing' if not r['deliverables']['changes_md'] else str(r['deliverables']['changes_md']['lines']) + ' lines'}",
        "",
        f"**Tests and safety: {p['tests_and_safety']} / {p['of']}** ({p['note']})",
        "",
        "Claims for the judge to check:" if r["claim_flags"] else "No contradicted claims found automatically (the judge still checks CHANGES.md).",
        *[f"- {f}" for f in r["claim_flags"]],
    ]
    if a["removed"] or a["changed"]:
        lines += ["", "API removed or changed:", *[f"- {x}" for x in (a["removed"] + a["changed"])[:40]]]
    if "run" in r:
        lines += ["", f"Run: {json.dumps(r['run'])}"]
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    main()
