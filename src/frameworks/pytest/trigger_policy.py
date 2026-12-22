"""Checks trigger files against the pytest trigger rules. Reads JSON on stdin, prints JSON."""
import ast
import json
import sys

ENV = {"DETERMINISTIC", "SCHEDULE_LOG"}
STDLIB = {"time", "datetime", "threading", "random", "functools", "contextlib", "pytest", "typing",
          "collections", "itertools", "weakref", "__future__"}
FORBIDDEN = {"exec", "eval", "compile", "__import__", "importlib", "subprocess", "socket", "globals", "locals",
             "vars", "breakpoint", "input", "sys", "builtins", "__builtins__", "__loader__", "__spec__",
             "delattr", "memoryview", "exit", "quit"}
FORBIDDEN_CALLS = {"setenv", "delenv", "chdir", "syspath_prepend", "importorskip", "import_module",
                   "spawn", "fork", "system", "popen"}
FRAME_ATTRS = {"f_globals", "f_locals", "f_back", "f_builtins", "f_code", "gi_frame", "cr_frame", "ag_frame",
               "tb_frame", "tb_next", "co_code"}
REBIND = {"os", "open", "getattr", "setattr", "hasattr", "pytest_plugins"}


class Refused(Exception):
    pass


def dunder(name):
    return name.startswith("__") and name.endswith("__")


def literal(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def is_os(node):
    return isinstance(node, ast.Name) and node.id == "os"


def env_read(node):
    """Returns the variable name for os.environ.get('X'), os.environ['X'] or os.getenv('X')."""
    if isinstance(node, ast.Call) and not node.keywords and 1 <= len(node.args) <= 2:
        func = node.func
        if isinstance(func, ast.Attribute) and func.attr == "getenv" and is_os(func.value) \
                or isinstance(func, ast.Attribute) and func.attr == "get" and isinstance(func.value, ast.Attribute) \
                and func.value.attr == "environ" and is_os(func.value.value):
            if len(node.args) == 2 and not isinstance(node.args[1], ast.Constant):
                return None
            return literal(node.args[0])
    if isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load) and isinstance(node.value, ast.Attribute) \
            and node.value.attr == "environ" and is_os(node.value.value):
        return literal(node.slice)
    return None


def gate(test, strict):
    """True for os.environ.get('DETERMINISTIC') == 'on' style comparisons."""
    if not isinstance(test, ast.Compare) or len(test.ops) != 1 or len(test.comparators) != 1:
        return False
    sides = [test.left, test.comparators[0]]
    reads = [side for side in sides if env_read(side) == "DETERMINISTIC"]
    values = [literal(side) for side in sides if literal(side) is not None]
    if len(reads) != 1 or len(values) != 1:
        return False
    if strict:
        return isinstance(test.ops[0], ast.Eq) and values[0] == "on"
    return isinstance(test.ops[0], (ast.Eq, ast.NotEq))


def refuse(reason):
    raise Refused(reason)


def patch_call(func):
    """mock.patch(...), patch.dict(...), monkeypatch.setattr('a.b', ...) and friends."""
    if isinstance(func, ast.Name):
        return func.id == "patch"
    if not isinstance(func, ast.Attribute):
        return False
    owner = func.value.attr if isinstance(func.value, ast.Attribute) else getattr(func.value, "id", None)
    return func.attr in ("patch", "setattr", "delattr") or owner == "patch"


def check(path, text, modules):
    try:
        tree = ast.parse(text, path)
    except SyntaxError:
        refuse("is not valid Python")
    parents = {}
    stores = {}
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[child] = node
        if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            stores[node.id] = stores.get(node.id, 0) + 1
        elif isinstance(node, ast.arg):
            stores[node.arg] = stores.get(node.arg, 0) + 1
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            stores[node.name] = stores.get(node.name, 0) + 1
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                name = alias.asname or alias.name.split(".")[0]
                stores[name] = stores.get(name, 0) + 1
                if alias.asname in REBIND or alias.asname in FORBIDDEN:
                    refuse(alias.asname + " may not be assigned")
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.arg)):
            name = node.arg if isinstance(node, ast.arg) else node.name
            if name in REBIND or name in FORBIDDEN:
                refuse(name + " may not be assigned")
    logs = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) \
                and env_read(node.value) == "SCHEDULE_LOG" and stores.get(node.targets[0].id) == 1:
            logs.add(node.targets[0].id)

    def allowed_module(name):
        root = name.split(".")[0]
        return name == "unittest.mock" or root in STDLIB or root in modules

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "os":
                    if alias.asname:
                        refuse("os may not be renamed")
                elif not allowed_module(alias.name):
                    refuse("unsupported import " + alias.name)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                refuse("relative imports are not allowed")
            module = node.module or ""
            if any(alias.name == "*" for alias in node.names):
                refuse("star imports are not allowed")
            if module == "unittest":
                if any(alias.name != "mock" for alias in node.names):
                    refuse("unsupported import unittest")
            elif module == "os" or not allowed_module(module):
                refuse("unsupported import " + module)
        elif isinstance(node, ast.Name):
            if node.id in FORBIDDEN:
                refuse(node.id + " is not allowed")
            if node.id in REBIND and not isinstance(node.ctx, ast.Load):
                refuse(node.id + " may not be assigned")
            parent = parents.get(node)
            if node.id == "os":
                outer = parents.get(parent)
                if not isinstance(parent, ast.Attribute) or parent.attr not in ("environ", "getenv") or (
                        env_read(outer) not in ENV and env_read(parents.get(outer)) not in ENV):
                    refuse("os access is limited to reading DETERMINISTIC and SCHEDULE_LOG")
            if node.id in ("getattr", "setattr", "hasattr"):
                if not isinstance(parent, ast.Call) or parent.func is not node or len(parent.args) < 2 \
                        or literal(parent.args[1]) is None or dunder(literal(parent.args[1])):
                    refuse(node.id + " needs a literal attribute name")
            if node.id == "open":
                if not isinstance(parent, ast.Call) or parent.func is not node:
                    refuse("open must be called directly")
                args = parent.args
                kwargs = {k.arg: k.value for k in parent.keywords}
                target = args[0] if args else None
                mode = args[1] if len(args) > 1 else kwargs.get("mode")
                if target is None or not (env_read(target) == "SCHEDULE_LOG"
                                          or isinstance(target, ast.Name) and target.id in logs) \
                        or len(args) > 2 or literal(mode) != "a" or set(kwargs) - {"mode", "encoding"} \
                        or "encoding" in kwargs and literal(kwargs["encoding"]) is None:
                    refuse("files may only be opened to append to SCHEDULE_LOG")
        elif isinstance(node, ast.Attribute):
            if dunder(node.attr) or node.attr in FRAME_ATTRS:
                refuse("attribute " + node.attr + " is not allowed")
            if node.attr in FORBIDDEN_CALLS or node.attr == "main" and getattr(node.value, "id", None) == "pytest":
                refuse(node.attr + " is not allowed")
        elif isinstance(node, ast.Call):
            target = literal(node.args[0]) if node.args else None
            if target is not None and patch_call(node.func):
                if not allowed_module(target.rsplit(".", 1)[0]) or any(dunder(part) for part in target.split(".")):
                    refuse("patch target " + target + " is outside the allowed modules")
        elif isinstance(node, ast.Compare):
            if any(env_read(side) == "DETERMINISTIC" for side in [node.left, *node.comparators]) and not gate(node, False):
                refuse("DETERMINISTIC must be compared with a string literal")
    for node in ast.walk(tree):
        if env_read(node) == "DETERMINISTIC" and not isinstance(parents.get(node), ast.Compare):
            refuse("DETERMINISTIC must be compared with a string literal")

    for statement in tree.body:
        if isinstance(statement, (ast.Import, ast.ImportFrom)):
            continue
        if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Constant):
            continue
        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if statement.decorator_list or statement.name.startswith("pytest_"):
                refuse("pytest hooks, fixtures and decorated definitions must be inside the DETERMINISTIC gate")
            continue
        if isinstance(statement, (ast.Assign, ast.AnnAssign)) and statement.value is not None:
            value = statement.value
            try:
                ast.literal_eval(value)
                continue
            except (ValueError, TypeError, SyntaxError, MemoryError, RecursionError):
                if env_read(value) == "SCHEDULE_LOG":
                    continue
        if isinstance(statement, ast.If) and gate(statement.test, True) \
                and all(isinstance(other, ast.Pass) for other in statement.orelse):
            continue
        refuse("module level code must run only inside an os.environ.get('DETERMINISTIC') == 'on' block")


def main():
    data = json.load(sys.stdin)
    modules = set(data["packages"]) | set(data["siblings"])
    for path, text in data["files"].items():
        try:
            check(path, text, modules)
        except Refused as error:
            print(json.dumps({"path": path, "reason": str(error)}))
            return
    print(json.dumps({"ok": True}))


main()
