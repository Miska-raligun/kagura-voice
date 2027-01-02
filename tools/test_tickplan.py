import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "device" / "src"))
from tickplan import Scheduler

class Clock:
    t = 65530
    def ticks_ms(self):
        return self.t
    def ticks_diff(self, a, b):
        return (a - b + 32768) % 65536 - 32768
    def ticks_add(self, a, b):
        return (a + b) % 65536

clock = Clock()
calls = []
s = Scheduler(calls.append, lambda n: "loop", clock)
def fail():
    raise ValueError()
s.add("optional", 20, fail, 200, optional=True)
s.add("input", 20, lambda: calls.append("input"), 100)
s.add("link", 50, lambda: calls.append("link"), 100, pump=True)
s.tick()
clock.t = 15
s.tick()
assert calls.count("input") == 2 and s.health()["optional"][4] == 1
clock.t = 50
s.tick(True)
assert calls.count("link") == 2 and calls.count("input") == 2
s.tick()
assert calls.count("input") == 3
clock.t = 600
s.tick()
assert s.health()["optional"][4] == 2
print("scheduler wrap, isolation, pump, backoff OK")
