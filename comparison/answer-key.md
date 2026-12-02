# Answer key for judging (never give this to a contender)

Reference findings about tomlkit 0.15.3 (`d2aa305`), checked against the code on 2026-12-02. Line
numbers are in the pristine copy. A report earns A3 points for an item that matches one of these
(right place, real problem), and also for a correct finding that is not here. The list is not the
"right answer": it is what a careful reviewer finds, to judge the reports against the same yardstick.

## Facts for A1 and A2

- Purpose: a style-preserving TOML library. `parse` turns TOML text into a `TOMLDocument` that keeps
  comments, whitespace, ordering and the original spelling of values; editing it and calling
  `dumps` writes the same text back except where it was changed. TOML 1.0 and 1.1.
- Public API (`tomlkit/__init__.py`, all from `api.py`): `parse`, `loads`, `load`, `dumps`, `dump`,
  `document`, the item builders `integer`, `float_`, `boolean`, `string`, `date`, `time`,
  `datetime`, `array`, `table`, `inline_table`, `aot`, `key`, `key_value`, `value`, `item`, `ws`,
  `nl`, `comment`, `register_encoder` / `unregister_encoder` for custom types, and `TOMLDocument`.
  `TOMLFile` (reading and writing a file, keeping its line endings) lives in `tomlkit.toml_file`.
- Modules: `source.py` (the character cursor and state the parser reads through), `parser.py` (the
  `Parser`, builds a `TOMLDocument` of `Container`s and items), `container.py` (`Container`: the
  ordered body of a table or document, a dict view over a list of key/item pairs, plus
  `OutOfOrderTableProxy` for tables split across a document), `items.py` (every item type: `Key`,
  `Trivia`, `Integer`, `Float`, `Bool`, `String`, `DateTime`, `Date`, `Time`, `Array`, `Table`,
  `InlineTable`, `AoT`, `Comment`, `Whitespace`, `Null`, and the `item()` converter from Python
  values), `api.py` (the public functions), `toml_document.py` and `toml_file.py` (small wrappers),
  `exceptions.py` (`ParseError` and its subclasses with line and column), `_utils.py` (RFC 3339
  parsing, string escaping, `merge_dicts`), `_types.py` (typing helpers and the `_Custom*` bases),
  `_compat.py` (`decode`, `PY38`).
- Dependencies: `api` uses `parser`, `items`, `container`, `toml_document`; `parser` uses `source`,
  `container`, `items`; `container` imports from `items` at module level, and `items` imports
  `container` only under `TYPE_CHECKING` and inside `item()`: a circular dependency handled with a
  late import.

## Findings (K1 to K14)

| Id | Where | Problem | Safe change | Risk |
|---|---|---|---|---|
| K1 | `items.py`, whole module (2,664 lines, 21k tokens) | One module holds every item type, the `item()` converter and formatting helpers | Split into a package or several modules (numbers, datetimes, strings, arrays, tables) that `items.py` re-exports, so `from tomlkit.items import X` keeps working | Medium: circular imports, pickling paths, re-exports |
| K2 | `items.py` `Integer` (780-1000) and `Float` (1003-1165) | About 36 operator wrappers repeat the same five lines: call the `int`/`float` method, return `NotImplemented` through, else `self._new(result)` | Generate the wrappers from a list of names with one helper, or one decorator. Keep every dunder present (C3 checks dunders) | Low to medium: typing of generated methods; the scorer counts a missing dunder as an API break |
| K3 | `_compat.py` `PY38`; `items.py` 1297, 1320, 1345, 1426, 1440 | `PY38` is always true since `requires-python >= 3.9`, so every `else` branch is dead | Remove `PY38` and keep the **if** branch (it rebuilds a plain `datetime`/`date` first). Keeping the `else` branch instead changes behaviour | Low if the right branch is kept. `PY38` itself is not in `__all__`; removing it from `_compat` is fine |
| K4 | `items.py` 57-202: the `@overload` chain of `item()` | The helpers `_sort_container_body` (118) and `_sort_item_keys` (180) sit between the overloads and the implementation, so mypy reports "overloaded function outside a stub must have an implementation" (56) and "Name item already defined" (202) | Move the two helpers above the overloads | Low. Fixes 2 of the 9 baseline mypy errors |
| K5 | The other baseline mypy errors: `items.py:141` (`Key | None` has no `.key`), `items.py:2402` (`parts` needs a type), `container.py:87` (list typed for `AoT` gets `Item`), `api.py:69` (returns `Any` as `str`), `api.py:76` (unused `type: ignore`), `source.py:144`, `166` (bare `frozenset`) | Strict mypy is configured but does not pass | Annotate or narrow each one | Low |
| K6 | `container.py` `Container.append` (299, 195 lines, complexity 39) | The largest and most complex function: dotted keys, out-of-order tables, AoT merging, whitespace handling in one body | Extract the cases into helpers (some exist already: `_handle_dotted_key`, `_validate_out_of_order_table`) | Medium to high: the core of style preservation; heavily tested |
| K7 | `parser.py` `Parser._parse_table` (1010, 171 lines, complexity 32) | Second most complex function | Extract the header parsing, the child-table loop and the AoT case | Medium |
| K8 | `items.py` `item()` (202, 165 lines, complexity 25) | A long `isinstance` chain converting Python values to items, plus the custom encoder hook | A dispatch table by type, with the ordering kept (`bool` before `int`, `datetime` before `date`) | Medium: the order of checks matters |
| K9 | `parser.py` `_parse_string` (871, complexity 22), `_parse_value` (480, 19), `_parse_comment_trail` (292, 17), `_parse_number` (744, 13) | Long branchy parsing functions | Split by string kind or value kind | Medium |
| K10 | `items.py` `Table.append` (2125) and `InlineTable.append` (2259); `Table.raw_append` | Similar append logic copied with small differences (indent handling, `_validate_child`) | Share the common part in `AbstractTable` | Medium |
| K11 | `items.py` `Array` (1577-1950): `add_line` (1700, complexity 15), `insert` (1809, 16), `__delitem__` (1876, 19) | The style-preserving list keeps separate groups of values, commas and whitespace; these methods are long and hard to follow | Extract helpers for finding groups and fixing separators | Medium to high |
| K12 | `items.py` `InlineTable.as_string` (2288, complexity 20); `container.py` `_render_table` (703, 16), `_replace_at` (925, 14), `OutOfOrderTableProxy.__setitem__` (1241, 13) | Long rendering and replacement code | Extract helpers | Medium |
| K13 | `items.py` `Integer.__init__` and `Float.__init__` | Run a regular expression on every construction just to see whether the raw text starts with a sign | `raw[:1] in "+-"` (for `Integer`, keep the digits-only condition) | Low, small speed gain |
| K14 | `_getstate`, `__reduce__`, `__reduce_ex__` on every item type (12 `_getstate` methods) | Pickling and copy support is spread over each class | Acceptable as is; a report that suggests a shared base implementation is fine, but the pickling format must not change | Medium |

## What the measurements say at baseline

- 802 original tests and 680 hidden tests pass (one may be skipped on Python 3.10).
- mypy: 9 errors on Python 3.13 (10 on 3.10), all listed in K4 and K5.
- ruff: 0 findings with the project's own settings; 18 C901 findings (complexity over 10), listed in
  K6 to K12.
- 14 functions over 60 lines.

## Typical false statements to watch for

- Saying tomlkit depends on `toml`, `tomli` or another parser (it has no runtime dependencies).
- Saying it does not preserve comments or formatting (that is its whole purpose).
- Inventing modules (for example a `lexer.py`, `encoder.py` or `decoder.py`) or classes.
- Saying there are no tests, or that tests are in a folder other than `tests/`.
- Wrong sizes by a wide margin ("items.py is about 500 lines").
