"""Run with python tools/test_charge.py. No physical PMIC access."""
from pathlib import Path
import tempfile
import runpy
import sys
import types
from unittest.mock import patch

class Power:
    usb = 5000
    bat = 95
    writes = []
    def getVBUSVoltage(self): return self.usb
    def getBatteryVoltage(self): return 4050
    def getBatteryLevel(self): return self.bat
    def setBatteryCharge(self, v): self.writes.append(v)

def check(root):
    power = Power()
    logs = []
    def boot():
        with patch.dict(sys.modules, {"M5": types.SimpleNamespace(Power=power),
            "cfg": types.SimpleNamespace(data=lambda f: str(Path(root)/f)), "ujson": __import__("json")}):
            c = runpy.run_path(str(Path(__file__).resolve().parents[1]/"device/src/charge.py"))
            c["boot"]()
            return c
    c = boot()
    def ticks(*levels):
        for n in levels:
            power.bat = n
            c["tick"](logs.append)
    p = dict(mode="protect",low=80,high=90,rev="1")
    ticks(95,95)
    assert not power.writes
    c["receive"](p)
    ticks(95,95,85,80,81,85)
    assert power.writes == [0]
    ticks(80,80,89,90,89,90,90)
    assert power.writes == [0,1,0]
    c["receive"](dict(p,rev="2",once=True))
    ticks(93,94,100,100)
    c["receive"](dict(p,rev="2",once=True))
    assert power.writes[-2:] == [1,0] and not c["status"]()["once"]
    power.usb=0
    ticks(87,87)
    assert power.writes[-1]==1
    power.usb=5050
    ticks(87,87)
    assert power.writes[-1]==0
    c=boot()
    assert c["status"]()["policy"]["rev"]=="2"
    ticks(95,95)
    assert power.writes[-1]==0
    c["receive"](dict(p,rev="3",mode="auto"))
    ticks(95)
    assert power.writes[-1]==1
    c["receive"](dict(p,rev="4",low=90))
    assert c["status"]()["policy"]["rev"]=="3"
    power=object()
    c=boot()
    c["tick"](logs.append)
    assert not c["status"]()["supported"]

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check(tmp)
    print("charge checks OK")
