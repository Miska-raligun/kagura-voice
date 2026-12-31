"""Run with CPython, no network, firmware or display required."""
import hashlib
import json
import os
import sys
import tempfile
import time
from types import SimpleNamespace as NS
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "device/src"))
with tempfile.TemporaryDirectory() as tmp:
    cfg = NS(DATA_DIR=tmp, DEVICE_ID="test", SERVER_BASE="", St=NS(busy=False, sleeping=False, streaming=False, role="old"))
    sys.modules.update(cfg=cfg, uos=os, ujson=json)
    import portrait as p
    time.ticks_diff = lambda x,y: x-y
    time.ticks_ms = lambda: 4020
    sha = lambda data: hashlib.sha256(data).hexdigest()
    downloads, events, draws = [], [], []
    def download(h,n,d,path,url):
        downloads.append(h)
        Path(path).parent.mkdir(exist_ok=True)
        Path(path).write_bytes(frames[h])
        return ""
    def reply(payload):
        return NS(status_code=200, json=lambda:payload, close=lambda:None)
    binding = {}
    def post(url,data,**kwargs):
        events.append(json.loads(data)["state"])
        return reply(binding if events[-1]=="verified" else {})
    sys.modules.update(ota=NS(hashlib=hashlib,_hex=lambda h:h.hexdigest(),_file_sha=lambda f:sha(Path(f).read_bytes()),
        _size=lambda f:os.path.getsize(f) if os.path.exists(f) else -1,_download=download,
        _remove=lambda f:Path(f).unlink(missing_ok=True),_mkdirs=lambda f:None),
        ui=NS(_get_canvas=lambda:NS(drawJpg=lambda b,x,y:draws.append(b)),_ui_invalidate=lambda:None,
        draw_state=lambda *args:True,_img_missing=set(),set_role=lambda role:setattr(cfg.St,"role",role)),
        requests=NS(get=lambda *a,**k:reply(target),post=post))
    frames={sha(b):b for b in [b"a",b"b",b"c"]}
    a,b,c=frames
    def select(n,h):
        body=json.dumps(dict(profile="jpeg-320x240-v1",files=dict(idle=[h,1,4000],blink=[b,1,140],open=[b,1,140])))
        global target
        target=dict(selectionSeq=n,manifestHash=sha(body.encode()),body=body)
        p.sync()
    select(1,a)
    assert events[-2:]==["verified","active"] and draws==[b"a"]
    assert p.select("idle",0,0)==p.asset(a) and p.select("idle",0,4020)==p.asset(b)
    assert p.select("playing",1,0)==p.asset(b)
    for state in ("error","no_speech","continuous_on","continuous_off","wake_on","wake_off","discovering"):
        assert p.select(state,0,0)==p.asset(a)
    for state in ("camera","streaming","wifi_setup"):
        assert p.select(state,0,0) is None
    assert list(p.alternatives("playing",p.asset(b)))==[p.asset(a)]
    p.active["speak"]=[c,1,800]
    assert list(p.alternatives("playing",p.asset(b)))==[p.asset(c),p.asset(a)]
    assert not list(p.alternatives("idle",p.asset(a)))
    del p.active["speak"]
    p.owner="idle"
    cfg.St.sleeping=True
    assert not p.tick(1)
    cfg.St.sleeping=False
    binding.update(role="")
    select(3,c)
    assert cfg.St.role=="old"  # old server, visual only
    binding.update(switchRole=True)
    select(4,a)
    assert cfg.St.role==""
    binding.clear()
    assert downloads==[a,b,c] and p.seq==4
    Path(p.ROOT+"0").write_bytes(b"power loss")
    p.seq=0
    p.boot()
    assert p.seq==3 and p.active["idle"][0]==c
    binding.update(switchRole=True,role="other")
    sys.modules["ui"].draw_state=lambda *args:False
    select(5,a)
    assert events[-1]=="failed" and p.seq==3 and cfg.St.role==""
    binding.clear()
    sys.modules["ui"].draw_state=lambda *args:True
    p.info=lambda:dict(visual_free=1)
    select(5,a)
    assert events[-1]=="failed" and p.seq==3
    print("simulated LCD, audio level, camera, sleep, cache, torn slot, space: OK")
