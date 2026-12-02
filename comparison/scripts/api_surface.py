"""Prints the public API of the tomlkit package found in a folder, as JSON.

    python -I api_surface.py <folder that holds tomlkit/>

The public API is every public name in the modules users import from, whose
object is defined inside tomlkit, and for each class its public methods and
properties, including the dunder methods it defines itself (operators,
pickling, the dict and list protocols). Parameters are compared by name, kind and default only; type
annotations may change freely in a refactor.
"""

from __future__ import annotations

import importlib
import inspect
import json
import sys


MODULES = [
    "tomlkit",
    "tomlkit.api",
    "tomlkit.items",
    "tomlkit.container",
    "tomlkit.exceptions",
    "tomlkit.parser",
    "tomlkit.toml_document",
    "tomlkit.toml_file",
]


def params(obj: object) -> list[str] | None:
    try:
        sig = inspect.signature(obj)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    out = []
    for p in sig.parameters.values():
        default = "" if p.default is inspect.Parameter.empty else f"={stable_repr(p.default)}"
        out.append(f"{p.kind.name}:{p.name}{default}")
    return out


def stable_repr(value: object) -> str:
    # Sets print in hash order, which changes from one Python process to the next.
    if isinstance(value, (set, frozenset)):
        return f"{type(value).__name__}({sorted(map(repr, value))})"
    return repr(value)


def ours(obj: object) -> bool:
    return str(getattr(obj, "__module__", "") or "").startswith("tomlkit")


def describe_class(cls: type) -> dict[str, object]:
    members: dict[str, object] = {}
    for name in dir(cls):
        # Private names are free to change; dunders (operators, pickling, container protocol) are behaviour.
        if name.startswith("_") and not (name.startswith("__") and name.endswith("__")):
            continue
        if name in ("__dict__", "__weakref__", "__module__", "__doc__", "__annotations__", "__slots__", "__orig_bases__", "__parameters__", "__abstractmethods__", "__firstlineno__", "__static_attributes__"):
            continue
        raw = inspect.getattr_static(cls, name, None)
        # Only what tomlkit defines: methods inherited from int, dict, list... are the base type's.
        owner = next((k for k in cls.__mro__ if name in vars(k)), None)
        if owner is None or not ours(owner):
            continue
        if name.startswith("__") and name not in ("__init__", "__new__"):
            # A dunder's parameter names are not API (a generated operator may take *args): only that it exists.
            members[name] = "present"
        elif isinstance(raw, property):
            members[name] = "property"
        elif isinstance(raw, (staticmethod, classmethod)):
            members[name] = params(raw.__func__)
        elif callable(raw):
            members[name] = params(raw)
        else:
            members[name] = "attribute"
    return members


def main(folder: str) -> None:
    sys.dont_write_bytecode = True
    sys.path.insert(0, folder)
    surface: dict[str, object] = {}
    for mod_name in MODULES:
        try:
            mod = importlib.import_module(mod_name)
        except Exception as exc:  # noqa: BLE001 - a broken import is a result here
            surface[mod_name] = {"__import_error__": f"{type(exc).__name__}: {exc}"}
            continue
        names = getattr(mod, "__all__", None) or [n for n in vars(mod) if not n.startswith("_")]
        entries: dict[str, object] = {}
        for name in sorted(set(names)):
            obj = getattr(mod, name, None)
            if obj is None or inspect.ismodule(obj) or not ours(obj):
                continue
            if inspect.isclass(obj):
                entries[name] = {"class": describe_class(obj)}
            elif callable(obj):
                entries[name] = {"function": params(obj)}
        surface[mod_name] = entries
    json.dump(surface, sys.stdout, indent=1, sort_keys=True)


if __name__ == "__main__":
    main(sys.argv[1])
