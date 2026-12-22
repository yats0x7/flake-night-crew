"""Shuffles the run with a seed and writes per-test evidence for the crew."""
import json
import os
import random

import pytest

_tests = {}
_errors = {}
_collection_errors = []
_collected = None


def _assertion(item, excinfo):
    path = str(item.path)
    for entry in reversed(excinfo.traceback):
        if str(entry.path) == path:
            try:
                with open(path, encoding="utf-8") as source:
                    return source.read().splitlines()[entry.lineno].strip()
            except (OSError, IndexError):
                return ""
    return ""


def pytest_collection_modifyitems(session, config, items):
    seed = os.environ.get("NIGHT_PYTEST_SEED")
    if seed is not None:
        random.Random(int(seed)).shuffle(items)


def pytest_collection_finish(session):
    global _collected
    _collected = [item.nodeid for item in session.items]


def pytest_collectreport(report):
    if report.failed:
        _collection_errors.append(report.nodeid)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    report = outcome.get_result()
    if report.failed and call.excinfo is not None and item.nodeid not in _errors:
        excinfo = call.excinfo
        _errors[item.nodeid] = {
            "name": excinfo.typename,
            "message": (str(excinfo.value).splitlines() or [""])[0],
            "assertion": _assertion(item, excinfo),
        }


def pytest_runtest_logreport(report):
    current = _tests.get(report.nodeid)
    if report.failed:
        _tests[report.nodeid] = "failed"
    elif current == "failed":
        return
    elif report.skipped:
        _tests[report.nodeid] = "skipped"
    elif report.when == "call" or current is None:
        _tests[report.nodeid] = "passed"


def pytest_sessionfinish(session, exitstatus):
    path = os.environ.get("NIGHT_PYTEST_REPORT")
    if not path:
        return
    tests = [
        {"nodeid": nodeid, "outcome": _tests.get(nodeid), "error": _errors.get(nodeid)}
        for nodeid in (_collected or [])
    ]
    evidence = {
        "exitstatus": int(exitstatus),
        "rootdir": str(session.config.rootpath),
        "interrupted": bool(session.shouldstop or session.shouldfail),
        "collectionErrors": _collection_errors,
        "collected": len(_collected) if _collected is not None else -1,
        "tests": tests,
    }
    with open(path, "w", encoding="utf-8") as report:
        json.dump(evidence, report)
