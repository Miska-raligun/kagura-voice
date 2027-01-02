"""Cooperative, wrap-safe scheduler. No callbacks run concurrently."""
import time


class Task:
    def __init__(self, name, period, fn, limit, optional, pump):
        self.name, self.period, self.fn = name, period, fn
        self.limit, self.optional, self.pump = limit, optional, pump
        self.last = self.ok = self.due = None
        self.ms = self.peak = self.errors = self.streak = self.slow = 0
        self.running = False


class Scheduler:
    def __init__(self, report, stage, clock=time):
        self.tasks = []
        self.report, self.stage, self.clock = report, stage, clock

    def add(self, name, period, fn, limit, optional=False, pump=False):
        if period <= 0 or limit <= 0 or any(t.name == name for t in self.tasks):
            raise ValueError(name)
        self.tasks.append(Task(name, period, fn, limit, optional, pump))

    def tick(self, pump=False):
        c = self.clock
        for t in self.tasks:
            if t.running or (pump and not t.pump):
                continue
            start = c.ticks_ms()
            if t.due is not None and c.ticks_diff(start, t.due) < 0:
                continue
            t.running = True
            t.last = start
            prev = self.stage(t.name)
            try:
                t.fn()
                t.ok = c.ticks_ms()
                t.streak = 0
            except Exception as err:
                t.errors += 1
                t.streak += 1
                if t.streak == 1 or t.streak % 10 == 0:
                    self.report("task {} error {} #{}".format(t.name, type(err).__name__, t.streak))
                if not t.optional and t.streak >= 10:
                    raise
            finally:
                end = c.ticks_ms()
                t.ms = c.ticks_diff(end, start)
                t.peak = max(t.peak, t.ms)
                if t.ms > t.limit:
                    t.slow += 1
                delay = t.period
                if t.optional and t.streak:
                    delay = min(60000, max(250, delay) << min(6, t.streak))
                t.due = c.ticks_add(end if t.streak or t.ms >= delay else start, delay)
                t.running = False
                self.stage(prev)

    def health(self):
        # Keep heartbeat compact. No raw audio, sensor or exception data.
        return {t.name: [t.last, t.ok, t.ms, t.peak, t.errors, t.streak, t.slow] for t in self.tasks}
