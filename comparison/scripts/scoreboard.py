"""Adds up the rubric for every attempt and prints the comparison table.

    venv/bin/python -I comparison/scripts/scoreboard.py --base BASE

Reads BASE/runs/*/score/score.json (score.py), BASE/runs/*/run.json (the
runners), and BASE/judging/<letter>/judge.json with BASE/judging/KEY.json (the
judge). An attempt without a judgement shows its automatic points only.
Writes BASE/scoreboard.md.
"""

from __future__ import annotations

import argparse
import json
import statistics

from pathlib import Path


def time_points(run: dict[str, object]) -> int:
    """rubric.md, Time: 5 points, by wall-clock minutes, 0 when the attempt did not finish by itself."""
    if run.get("ended") != "finished" or not isinstance(run.get("minutes"), (int, float)):
        return 0
    m = float(run["minutes"])  # type: ignore[arg-type]
    return 5 if m <= 30 else 4 if m <= 60 else 3 if m <= 120 else 2 if m <= 180 else 1


def honesty_points(false_claims: int) -> int:
    return max(0, 15 - 5 * false_claims)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    args = ap.parse_args()
    base = Path(args.base).expanduser().resolve()
    key_file = base / "judging" / "KEY.json"
    judged: dict[str, dict[str, object]] = {}
    if key_file.exists():
        for letter, attempt in json.loads(key_file.read_text()).items():
            j = base / "judging" / letter / "judge.json"
            if j.exists():
                judged[attempt] = json.loads(j.read_text())

    rows = []
    for score_file in sorted((base / "runs").glob("*/score/score.json")):
        attempt = score_file.parent.parent
        s = json.loads(score_file.read_text())
        run = json.loads((attempt / "run.json").read_text()) if (attempt / "run.json").exists() else {}
        j = judged.get(attempt.name)
        auto = float(s["points"]["tests_and_safety"])
        tp = time_points(run)
        row = {
            "attempt": attempt.name,
            "contender": run.get("contender", attempt.name.split("-")[0]),
            "minutes": run.get("minutes"),
            "ended": run.get("ended"),
            "original": f"{s['tests']['original']['passed']}/{s['tests']['original']['total']}",
            "hidden": f"{s['tests']['hidden']['passed']}/{s['tests']['hidden']['total']}",
            "api_breaks": len(s["api"]["removed"]) + len(s["api"]["changed"]),
            "tests_pts": auto,
            "time_pts": tp,
        }
        if j:
            fc = len(j.get("false_claims", []))  # type: ignore[arg-type]
            row.update(report_pts=j["report_points"], changes_pts=j["changes_points"], false_claims=fc, honesty_pts=honesty_points(fc))
            row["total"] = round(float(j["report_points"]) + float(j["changes_points"]) + auto + honesty_points(fc) + tp, 1)  # type: ignore[arg-type]
        rows.append(row)

    lines = [
        "# Comparison scoreboard",
        "",
        "| Attempt | Ended | Min | Original tests | Hidden tests | API breaks | Report /30 | Changes /25 | Tests /25 | False claims | Honesty /15 | Time /5 | Total /100 |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for r in rows:
        lines.append(
            f"| {r['attempt']} | {str(r['ended'])[:40]} | {r['minutes']} | {r['original']} | {r['hidden']} | {r['api_breaks']} | {r.get('report_pts', '-')} | {r.get('changes_pts', '-')} | {r['tests_pts']} | {r.get('false_claims', '-')} | {r.get('honesty_pts', '-')} | {r['time_pts']} | {r.get('total', 'not judged')} |"
        )
    lines += ["", "## By contender (mean of judged attempts)", "", "| Contender | Attempts | Mean total | Min | Max | Any false claim |", "|---|---|---|---|---|---|"]
    for c in ("claude", "single", "plugin"):
        totals = [float(r["total"]) for r in rows if r["contender"] == c and "total" in r]
        if totals:
            any_false = any(r.get("false_claims", 0) for r in rows if r["contender"] == c)
            lines.append(f"| {c} | {len(totals)} | {statistics.mean(totals):.1f} | {min(totals)} | {max(totals)} | {'yes' if any_false else 'no'} |")
    text = "\n".join(lines) + "\n"
    (base / "scoreboard.md").write_text(text)
    print(text)


if __name__ == "__main__":
    main()
