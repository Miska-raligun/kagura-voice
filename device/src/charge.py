"""Local USB charging gate. The PMIC retains control of voltage, current and termination."""
import M5
import cfg
import ujson

_policy = {"mode": "auto", "low": 80, "high": 90, "rev": ""}
_gate = None
_once = False
_usb = None
_mv = None
_vbus = None
_level = None
_candidate = None
_count = 0
_error = ""
_seq = 0
_known = False
_hold = True
_supported = False


def _valid(p):
    if not isinstance(p, dict):
        return False
    lo, hi = p.get("low"), p.get("high")
    return (p.get("mode") in ("auto", "protect", "desk", "custom")
            and type(lo) is int and type(hi) is int and 20 <= lo <= hi - 5 and hi <= 100
            and isinstance(p.get("rev"), str) and 0 < len(p["rev"]) <= 64)


def boot():
    global _policy, _seq, _known, _supported
    _supported = hasattr(M5.Power, "setBatteryCharge") and hasattr(M5.Power, "getVBUSVoltage")
    for i in (0, 1):
        try:
            with open(cfg.data("charge%d.json" % i)) as f:
                n, p = ujson.loads(f.read(384))
            if type(n) is int and n > _seq and _valid(p):
                _seq, _policy = n, p
                _known = True
        except Exception:
            pass


def receive(p):
    global _policy, _once, _seq, _count, _error, _known, _hold
    if not _supported or not _valid(p) or p["rev"] == _policy["rev"]:
        return
    clean = {k: p[k] for k in ("mode", "low", "high", "rev")}
    # Never resume a temporary override on reboot or replay of the same heartbeat.
    n = _seq + 1
    try:
        with open(cfg.data("charge%d.json" % (n % 2)), "w") as f:
            f.write(ujson.dumps([n, clean]))
    except Exception:
        _error = "save"
        return
    _seq, _policy, _known = n, clean, True
    _hold = True
    _once = p.get("once") is True and _usb is True and clean["mode"] != "auto"
    _count = 0
    _error = ""


def _read(name, high):
    try:
        v = getattr(M5.Power, name)()
        if type(v) is int and 0 <= v <= high:
            return v
    except Exception:
        pass
    return None


def tick(log):
    global _hold, _usb, _mv, _vbus, _level, _count, _candidate, _gate, _once, _error
    _vbus = _read("getVBUSVoltage", 15000)
    _mv = _read("getBatteryVoltage", 6000)
    _level = _read("getBatteryLevel", 100)
    if _vbus is not None:
        present = _vbus >= 3900
        if _usb is not None and present != _usb:
            log("power: USB " + ("connected" if present else "disconnected"))
            _count = 0
        _usb = present
        if not present:
            _once = False
            _hold = True
    if not _known or not _supported:
        return
    p = _policy
    if _level == 100:
        _once = False
    if p["mode"] == "auto" or _usb is False:
        target = True
    elif _vbus is None or _level is None or not _mv:
        _count = 0
        if _error != "save":
            _error = "read"
        return
    elif _once or _level <= p["low"]:
        target = True
    elif _level >= p["high"]:
        target = False
    else:
        target = not _hold
    if _error == "read":
        _error = ""
    if target == _gate:
        if _usb and p["mode"] != "auto" and not _once:
            _hold = not target
        if _error == "write":
            _error = ""
        _count = 0
        return
    if target != _candidate:
        _candidate, _count = target, 0
    _count += 1
    if _count < 2 and p["mode"] != "auto" and _usb and _level > 10:
        return
    _count = 0
    try:
        if M5.Power.setBatteryCharge(int(target)) is False:
            raise OSError()
    except Exception:
        if _error != "write":
            log("power: charge control unavailable")
        _error = "write"
        return
    _gate = target
    if _usb and p["mode"] != "auto" and not _once:
        _hold = not target
    if _error == "write":
        _error = ""
    log("power: {} {} bat={}%".format(p["mode"], "allow" if target else "pause", _level))


def status():
    return {"v": 1, "supported": _supported, "policy": _policy, "once": _once,
            "allowed": _gate, "err": _error, "usb": _vbus, "mv": _mv}
