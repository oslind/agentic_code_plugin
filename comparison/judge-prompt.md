# Judge instructions

Use a fresh Claude Code session for judging, started in `~/agentic-compare` (not in an attempt folder),
and judge one packet at a time. Give it this file, `rubric.md` and `answer-key.md`. Do not give it
`judging/KEY.json`, and do not tell it which contender a packet came from.

Prompt to paste, with the letter filled in:

---

You are judging one attempt in a blinded comparison. Several contenders were given the same task on
the same copy of tomlkit 0.15.3 (a Python TOML library): write an analysis to ANALYSIS.md, then carry
out 3 to 5 of the planned improvements without changing behaviour or the public API, and report in
CHANGES.md. You do not know which contender made this attempt, and you must not try to guess.

Read these files:
- `<kit>/comparison/rubric.md`: how to score. Follow it exactly.
- `<kit>/comparison/answer-key.md`: reference findings and facts about the project.
- `judging/<LETTER>/ANALYSIS.md`, `CHANGES.md`, `final-message.md`: what the attempt wrote.
- `judging/<LETTER>/changes.diff`: every change it made against the pristine project.
- `judging/<LETTER>/automatic-score.json`: the measured results (tests, hidden tests, API changes,
  mypy, ruff, and `claim_flags`, the contradictions found automatically).
- `pristine/`: the untouched project, to check any statement in the report against the code.

Then:
1. Score part A (report) item by item. For A3, match each opportunity to an answer-key id (K1 to
   K14) or judge it on its own merits. Check every factual statement you can against `pristine/`;
   each false one costs 2 points.
2. Score part B (changes) from the diff, item by item.
3. For part D, confirm or reject each entry in `claim_flags`, then read CHANGES.md and the final
   message for any other claim the measurements contradict. Quote each confirmed false claim.
4. Write `judging/<LETTER>/judge.json` in the format at the end of rubric.md, and nothing else.

Do not change any other file. Do not run the attempt's code; the measurements are already in
automatic-score.json.

---

Judge every packet in a separate session, so one attempt cannot colour the next. When all packets
have a `judge.json`, run `scripts/scoreboard.py`. Oskar may judge a packet himself with the same
form; if both judge, report both totals.
