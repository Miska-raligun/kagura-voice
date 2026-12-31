"""Optional, device-local JPEG timeline. Never owns a special-purpose screen."""
import time
import cfg

ROOT = cfg.DATA_DIR + "/visual/"
active = {}
seq = 0
manifest = ""
owner = None
since = 0
last = None
stamp = 0
due = False
STATES = {"recording": "listen", "processing": "think", "playing": "speak",
          "error": "idle", "no_speech": "idle", "discovering": "idle",
          "continuous_on": "idle", "continuous_off": "idle",
          "wake_on": "idle", "wake_off": "idle",
          "broadcast": "speak", "idle": "idle", "shake": "shake",
          "petted": "petted", "poked": "poked", "held": "held"}


def asset(h):
    return ROOT + h[:24] + ".jpg"


def select(state, level, now):
    global owner, since
    if owner != state:
        owner, since = state, now
    if not active or state not in STATES:
        return None
    key = STATES[state]
    dt = time.ticks_diff(now, since)
    if dt < 0:
        dt = 0
        since = now
    if key == "idle" and "blink" in active:
        rest = active["idle"][2]
        if dt % (rest + active["blink"][2]) >= rest:
            key = "blink"
    elif key == "speak":
        key = "open" if level > .58 else "half" if level > .14 else key
    elif key == "think" and dt % 1800 > 1100:
        key = "idle"
    elif key in ("shake", "petted", "poked", "held") and dt > 1100:
        key = "idle"
    return asset((active.get(key) or active.get(STATES[state]) or active["idle"])[0])


def alternatives(state, requested):
    """An unreadable expression must not reveal the underlying conversation role."""
    key = STATES.get(state)
    if active and key:
        base = asset((active.get(key) or active["idle"])[0])
        idle = asset(active["idle"][0])
        if base != requested:
            yield base
        if idle != base and idle != requested:
            yield idle


def tick(level):
    global stamp
    if not active or owner not in STATES or cfg.St.sleeping or cfg.St.streaming:
        return False
    now = time.ticks_ms()
    if time.ticks_diff(now, stamp) < 120:
        return False
    stamp = now
    return select(owner, level, now) != last


def info():
    import uos
    data = {"visual": 1, "visual_seq": seq, "visual_hash": manifest}
    try:
        st = uos.statvfs(cfg.DATA_DIR)
        data["visual_free"] = st[1] * st[4]
    except Exception:
        pass
    return data


def _digest(data):
    import ota
    sh = ota.hashlib.sha256()
    sh.update(data)
    return ota._hex(sh)


def _read(slot):
    import ujson
    with open(ROOT + str(slot), "r") as f:
        checksum, body = ujson.loads(f.read())
    if _digest(body.encode()) != checksum:
        raise ValueError("bad pointer")
    return ujson.loads(body)


def _valid(h):
    return isinstance(h, str) and len(h) == 64 and all(c in "0123456789abcdef" for c in h)


def _check(files):
    if not files or len(files) > 11 or "idle" not in files:
        raise ValueError("bad idle")
    for key, (h, size, ms) in files.items():
        if key not in ("idle","blink","open","half") and key not in STATES.values():
            raise ValueError("bad action")
        if not _valid(h) or not 0 < size <= 102400 or not 30 <= ms <= 60000:
            raise ValueError("bad frame")


def boot():
    global seq, active, manifest
    import ota
    for slot in (0, 1):
        try:
            n, h, files = _read(slot)
            if n <= seq:
                continue
            if h:
                _check(files)
                if any(ota._file_sha(asset(v[0])) != v[0] for v in files.values()):
                    continue
            seq, manifest, active = n, h, files
        except Exception:
            pass


def reclaim(files):
    import uos, ota
    keep = set(asset(v[0]) for v in files.values())
    for slot in (0, 1):
        try:
            for row in _read(slot)[2].values():
                keep.add(asset(row[0]))
        except Exception:
            pass
    try:
        for name in uos.listdir(ROOT):
            if len(name) == 28 and name.endswith(".jpg") and ROOT + name not in keep:
                ota._remove(ROOT + name)
    except OSError:
        pass


def sync():
    global seq, manifest, active, due, owner
    import ota, ui, ujson, uos, requests
    due = False
    base = "/device/visual/" + cfg.DEVICE_ID
    def call(data=None):
        url = cfg.SERVER_BASE + base
        if data is None:
            r = requests.get(url, timeout=5)
        else:
            r = requests.post(url, data=ujson.dumps(data).encode(), headers={"Content-Type":"application/json"}, timeout=5)
        try:
            if r.status_code != 200:
                raise ValueError("stale selection")
            return r.json()
        finally:
            r.close()
    n, h = 0, ""
    def ack(state, error="", count=0):
        return call({"selectionSeq": n, "manifestHash": h, "state": state, "error": error, "bytes": count})
    try:
        target = call()
        n, h = target["selectionSeq"], target["manifestHash"]
        if n < seq or not n:
            return
        if n == seq and h == manifest:
            result = ack("verified")
            if result.get("switchRole") or result.get("role"):
                ui.set_role(result["role"])
            ack("active")
            return
        files = {}
        if h:
            if not _valid(h) or _digest(target["body"].encode()) != h:
                raise ValueError("bad manifest")
            model = ujson.loads(target["body"])
            if model["profile"] != "jpeg-320x240-v1":
                raise ValueError("unsupported profile")
            files = model["files"]
            _check(files)
            needed = {}
            for digest, size, ms in files.values():
                if ota._size(asset(digest)) != size or ota._file_sha(asset(digest)) != digest:
                    needed[digest] = size
            if sum(needed.values()) + 8192 > info().get("visual_free", 2000000):
                reclaim(files)
                if sum(needed.values()) + 8192 > info().get("visual_free", 2000000):
                    raise ValueError("insufficient space")
            count = 0
            for digest, size in needed.items():
                ack("downloading", "", count)
                dst = asset(digest)
                err = ota._download(digest, size, digest, dst+".tmp", base+"/"+digest)
                if err:
                    raise ValueError(err)
                ota._remove(dst)
                uos.rename(dst+".tmp", dst)
                count += size
            canvas = ui._get_canvas()
            if not canvas:
                raise ValueError("offscreen test unavailable")
            with open(asset(files["idle"][0]), "rb") as f:
                canvas.drawJpg(f.read(), 0, 0)
        if cfg.St.busy or cfg.St.streaming or cfg.St.sleeping:
            due = True
            return
        # Never overwrite the last valid slot, even if server skipped generations.
        slot = 0
        try:
            if _read(0)[0] == seq:
                slot = 1
        except Exception:
            pass
        body = ujson.dumps([n, h, files])
        ptr = ROOT + str(slot)
        ota._mkdirs(ptr)
        result = ack("verified")
        with open(ptr, "w") as f:
            f.write(ujson.dumps([_digest(body.encode()), body]))
        if _read(slot)[0] != n:
            raise ValueError("pointer write failed")
        previous = seq, manifest, active
        seq, manifest, active, owner = n, h, files, None
        ui._img_missing.clear()
        ui._ui_invalidate()
        # Legacy servers also sent role="" for visual-only requests.
        # Only an explicit switchRole flag may select the empty default ID.
        switch = result.get("switchRole") or result.get("role")
        old_role = cfg.St.role if switch else None
        try:
            if switch:
                ui.set_role(result["role"])
            shown = ui.draw_state("idle", True)
            if h and shown is False:
                raise ValueError("idle draw failed")
        except Exception:
            ota._remove(ptr)
            seq, manifest, active = previous
            if switch:
                ui.set_role(old_role)
            ui._ui_invalidate()
            raise
        ack("active")
    except Exception as e:
        print("[visual]", e)
        if n and n != seq:
            try:
                ack("failed", str(e)[:90])
            except Exception:
                pass
