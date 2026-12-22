"""Compares a Python file before and after a fix. Reads JSON on stdin, prints JSON."""
import ast
import json
import math
import sys

SKIPS = {"skip", "skipif", "xfail", "importorskip", "skipIf", "skipUnless", "expectedFailure"}
RETRY_WORDS = ("retry", "retries", "reruns", "flaky", "tenacity", "backoff", "max_runs", "min_passes")
SLEEPS = {"sleep", "Timer"}
FILTERS = {"collect_ignore", "collect_ignore_glob", "pytestmark", "pytest_collection_modifyitems",
           "pytest_ignore_collect", "pytest_deselected"}


def chain(node):
    if isinstance(node, ast.Name):
        return [node.id]
    if isinstance(node, ast.Attribute):
        return chain(node.value) + [node.attr]
    if isinstance(node, ast.Call):
        return chain(node.func)
    return []


def number(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return math.inf if node.value <= 0 else float(node.value)
    return math.inf


class Signals(ast.NodeVisitor):
    def __init__(self):
        self.scope = []
        self.tests, self.assertions, self.skips, self.retries, self.sleeps = [], [], [], [], []
        self.timeouts = {}
        self.proof_env = False

    def where(self):
        return ".".join(self.scope)

    def timeout(self, key, value):
        self.timeouts.setdefault(key + "@" + self.where(), []).append(value)

    def definition(self, node):
        name = node.name
        inside_class = bool(self.scope) and self.scope[-1].startswith("Test")
        if (name.startswith("test") and (not self.scope or inside_class)) \
                or (isinstance(node, ast.ClassDef) and name.startswith("Test") and not self.scope):
            self.tests.append(".".join(self.scope + [name]))
        if name in FILTERS:
            self.skips.append(name)
        self.scope.append(name)
        for decorator in node.decorator_list:
            parts = chain(decorator)
            if parts and parts[-1] in SKIPS:
                self.skips.append(self.where() + ":" + parts[-1])
            if any(word in part.lower() for part in parts for word in RETRY_WORDS):
                self.retries.append(self.where() + ":" + ".".join(parts))
            if parts[-2:] == ["mark", "timeout"] and isinstance(decorator, ast.Call):
                self.timeout("mark.timeout", number(decorator.args[0]) if decorator.args else math.inf)
        for child in node.body:
            self.visit(child)
        self.scope.pop()

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = definition

    def visit_Assert(self, node):
        self.assertions.append(self.where() + ":assert")
        self.generic_visit(node)

    def visit_Import(self, node):
        for alias in node.names:
            if any(word in alias.name.lower() for word in RETRY_WORDS) or alias.name == "pytest_rerunfailures":
                self.retries.append("import:" + alias.name)

    def visit_ImportFrom(self, node):
        module = node.module or ""
        if any(word in module.lower() for word in RETRY_WORDS):
            self.retries.append("import:" + module)
        for alias in node.names:
            if any(word in alias.name.lower() for word in RETRY_WORDS):
                self.retries.append("import:" + alias.name)

    def visit_Assign(self, node):
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id in FILTERS:
                self.skips.append(target.id + "=" + ast.dump(node.value))
        self.generic_visit(node)

    def visit_Name(self, node):
        if node.id in ("DETERMINISTIC", "SCHEDULE_LOG"):
            self.proof_env = True

    def visit_Constant(self, node):
        if node.value in ("DETERMINISTIC", "SCHEDULE_LOG"):
            self.proof_env = True

    def visit_Call(self, node):
        parts = chain(node.func)
        last = parts[-1] if parts else ""
        if parts[:1] == ["pytest"] and last in ("raises", "warns", "deprecated_call", "fail"):
            self.assertions.append(self.where() + ":pytest." + last)
        if parts[:1] == ["self"] and last.startswith("assert") or parts == ["assert_that"]:
            self.assertions.append(self.where() + ":" + last)
        if last.startswith("assert_") and len(parts) > 1 and parts[0] != "self":
            self.assertions.append(self.where() + ":" + last)
        if last in SKIPS and parts[:1] in (["pytest"], ["unittest"], ["self"]):
            self.skips.append(self.where() + ":" + last)
        if any(word in last.lower() for word in RETRY_WORDS):
            self.retries.append(self.where() + ":" + last)
        if last in SLEEPS:
            self.sleeps.append(last)
        if parts[-2:] == ["mark", "timeout"]:
            self.timeout("mark.timeout", number(node.args[0]) if node.args else math.inf)
        for keyword in node.keywords:
            if keyword.arg and any(word in keyword.arg.lower() for word in RETRY_WORDS):
                self.retries.append(self.where() + ":" + keyword.arg)
            if keyword.arg == "timeout":
                self.timeout(last or "call", number(keyword.value))
        self.generic_visit(node)


def signals(path, text):
    found = Signals()
    if text:
        found.visit(ast.parse(text, path))
    return found


def added(before, after):
    available = list(before)
    for value in after:
        if value not in available:
            return True
        available.remove(value)
    return False


def raised(old, new):
    for key in set(old) | set(new):
        previous = sorted(old.get(key, []), reverse=True)
        current = sorted(new.get(key, []), reverse=True)
        if len(previous) != len(current) or any(c > p for c, p in zip(current, previous)):
            return True
    return False


def policy(path, before, after, is_test):
    try:
        old = signals(path, before)
    except (SyntaxError, ValueError):
        old = signals(path, "")
    try:
        new = signals(path, after)
    except (SyntaxError, ValueError):
        return "is not valid Python"
    if added(new.tests, old.tests) or is_test and before and not after:
        return "deletes or renames a test"
    if added(old.skips, new.skips):
        return "skips or filters a test"
    if added(new.assertions, old.assertions):
        return "removes an assertion"
    if added(old.retries, new.retries):
        return "adds a test retry setting or helper"
    if not is_test and new.proof_env:
        return "reads a proof-only environment variable"
    if raised(old.timeouts, new.timeouts):
        return "raises a timeout"
    if added(old.sleeps, new.sleeps):
        return "adds a sleep or timer"
    return None


data = json.load(sys.stdin)
print(json.dumps({"reason": policy(data["path"], data["before"], data["after"], data["isTest"])}))
