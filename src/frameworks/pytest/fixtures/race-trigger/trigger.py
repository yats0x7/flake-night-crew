"""Holds the first checkout's read of the last lamp until the second checkout reads it too."""
import os
import threading

from shop.store import MemoryStore


def mark(event):
    with open(LOG, "a", encoding="utf-8") as log:
        log.write(event + "\n")


if os.environ.get("DETERMINISTIC") == "on":
    LOG = os.environ.get("SCHEDULE_LOG")
    original = MemoryStore.get_product
    guard = threading.Lock()
    reads = {}
    gates = {}
    expired = set()

    def get_product(self, sku):
        product = original(self, sku)
        if sku != "lamp":
            return product
        key = id(self)
        # The test adds one lamp to each cart before both checkouts start, so reads 3 and 4 are the checkouts.
        with guard:
            reads[key] = count = reads.get(key, 0) + 1
            gate = gates.setdefault(key, threading.Event())
            if count == 3:
                mark("armed")
        if count == 3:
            if not gate.wait(0.2):
                with guard:
                    if not gate.is_set():
                        expired.add(key)
                        mark("deadline")
        elif count == 4:
            with guard:
                if key in expired:
                    mark("late")
                else:
                    mark("paired")
                    gate.set()
        return product

    MemoryStore.get_product = get_product
