/**
 * Comparison on tomlkit, attempt 24: a hand-written helper left `OutOfOrderTableProxy.validate(self, current_idx)`
 * after a return, and a fix-up turned `DateTime.__new__`'s parameters into `*args, **kwargs`. Both reviews accepted
 * them. The review is now told both by rule.
 */
import { describe, expect, it } from "vitest";
import { publicSignatures, signatureHints, unreachableLines, unreachableProblems } from "../src/changes/unsafe";
import { draftsForReview } from "../src/coordinator/review";
import { DRAFT_PROBLEMS_HEADING } from "../src/changes/moduleStyle";

const ORIGINAL = [
  "class Container:",
  "    def _validate(self, key):",
  "        idx = self._map.get(key)",
  "        if not isinstance(idx, tuple):",
  "            return",
  "        if self._parsed:",
  "            self._cache[key] = idx",
  "            return",
  "        Proxy.validate(self, idx)",
  "",
].join("\n");

const BROKEN = [
  "class Container:",
  "    def _validate(self, key):",
  "        idx = self._map.get(key)",
  "        if not isinstance(idx, tuple):",
  "            return",
  "        if self._parsed:",
  "            self._remember(key, idx)",
  "            return",
  "",
  "    def _remember(self, key, idx):",
  "        self._cache[key] = idx",
  "        return (",
  "            key,",
  "            idx,",
  "        )",
  "        Proxy.validate(self, idx)",
  "",
].join("\n");

describe("lines after a return in the same block", () => {
  it("finds the line a moved helper left after its return, past a return over several lines", () => {
    expect(unreachableLines("pkg/container.py", BROKEN)).toEqual([{ line: 16, text: "Proxy.validate(self, idx)", exit: 12, word: "return" }]);
    expect(unreachableLines("pkg/container.py", ORIGINAL)).toEqual([]);
  });

  it("says so to the review as a problem, and that the original ran the line", () => {
    const problems = unreachableProblems([{ path: "pkg/container.py", original: ORIGINAL, proposed: BROKEN }]);
    expect(problems).toEqual(["pkg/container.py line 16 (`Proxy.validate(self, idx)`) comes right after the `return` on line 12 in the same block, so it never runs. The original file runs this line: what it does is lost."]);
    const drafts = draftsForReview([{ path: "pkg/container.py", original: ORIGINAL, proposed: BROKEN }]);
    expect(drafts).toContain(`${DRAFT_PROBLEMS_HEADING}\n- ${problems[0]}`);
  });

  it("leaves out branches, handlers, a block's end and what the original already had", () => {
    const py = ["def f(x):", "    try:", "        return g(x)", "    except KeyError:", "        raise", "    finally:", "        log()", "    if x:", "        return 1", "    else:", "        return 2", ""].join("\n");
    expect(unreachableLines("a.py", py)).toEqual([]);
    const dead = ["def f():", "    return 1", "    print('never')", ""].join("\n");
    expect(unreachableProblems([{ path: "a.py", original: dead, proposed: dead.replace("1", "2") }])).toEqual([]);
    // A return inside a one-line if is not a block's exit.
    expect(unreachableLines("a.py", ["def f(x):", "    if x: return 1", "    return 2", ""].join("\n"))).toEqual([]);
  });

  it("reads JavaScript too, where a hoisted function or a case after a return is fine", () => {
    const js = ["function f(x) {", "  return x + 1;", "  log(x);", "}", "function g(k) {", "  switch (k) {", "    case 1:", "      return 'a';", "    case 2:", "      return 'b';", "  }", "  return k;", "  function helper() {}", "}", ""].join("\n");
    expect(unreachableLines("src/a.js", js)).toEqual([{ line: 3, text: "log(x);", exit: 2, word: "return" }]);
    // A return that goes on over lines (a template, an object) is not read: only one that ends on its line.
    expect(unreachableLines("src/a.ts", ["function p() {", "  return `a", "  ${b}`;", "  c();", "}", ""].join("\n"))).toEqual([]);
    expect(unreachableLines("README.md", "return\nx\n")).toEqual([]);
  });
});

describe("public parameters a draft changes", () => {
  const ITEMS = [
    "class DateTime(Item, datetime):",
    "    def __new__(",
    "        cls,",
    "        year: int,",
    "        month: int,",
    "        tzinfo: tzinfo | None,",
    "        trivia: Trivia | None = None,",
    "        fold: int = 0,",
    "        **kwargs: object,",
    "    ) -> DateTime:",
    "        return datetime.__new__(cls, year, month, tzinfo=tzinfo, fold=fold)",
    "",
    "    def _new(self, result):",
    "        def inner(a, b):",
    "            return a",
    "        return result",
    "",
    "def item(value, _parent=None, _sort_keys=False):",
    "    return value",
    "",
    "def _format(value: time) -> str:",
    "    return str(value)",
    "",
  ].join("\n");

  it("reads public functions and methods as a caller sees them", () => {
    const sigs = publicSignatures("tomlkit/items.py", ITEMS);
    expect([...sigs.keys()]).toEqual(["DateTime.__new__", "item"]);
    expect(sigs.get("DateTime.__new__")!.params).toBe("cls, year, month, tzinfo, trivia=None, fold=0, **kwargs");
    expect(publicSignatures("tomlkit/_utils.py", ITEMS).size).toBe(0);
    expect(publicSignatures("tomlkit/__init__.py", "def parse(s):\n    pass\n").size).toBe(1);
  });

  it("tells the review when the parameters change or a public function goes", () => {
    const after = ITEMS.replace(/ {8}year: int,\n {8}month: int,\n {8}tzinfo: tzinfo \| None,\n {8}trivia: Trivia \| None = None,\n {8}fold: int = 0,\n {8}\*\*kwargs: object,/, "        *args,\n        **kwargs,").replace("def item(value", "def _item(value");
    const hints = signatureHints([{ path: "tomlkit/items.py", original: ITEMS, proposed: after }]);
    expect(hints).toEqual([
      "The drafts change the parameters of the public `DateTime.__new__` in tomlkit/items.py: (cls, year, month, tzinfo, trivia=None, fold=0, **kwargs) becomes (cls, *args, **kwargs). A call made the old way (by a parameter's name, or relying on a default) can now fail or do something else. A change that keeps the library's behaviour keeps a public function's parameters; unless the user's own words ask for this, ask to restore them.",
      "The drafts remove the public `item` from tomlkit/items.py. Code that uses it breaks. A change that keeps the library's behaviour keeps it; unless the user's own words ask to remove it, ask to put it back.",
    ]);
    expect(draftsForReview([{ path: "tomlkit/items.py", original: ITEMS, proposed: after }])).toContain(`- ${hints[0]}`);
  });

  it("says nothing for types, private names, nested functions or a new file", () => {
    const typed = ITEMS.replace("year: int,", "year: 'int',").replace("def _format(value: time)", "def _format(value: time, extra=1)").replace("def inner(a, b)", "def inner(a)");
    expect(signatureHints([{ path: "tomlkit/items.py", original: ITEMS, proposed: typed }])).toEqual([]);
    expect(signatureHints([{ path: "tomlkit/items.py", original: null, proposed: ITEMS }])).toEqual([]);
  });
});
