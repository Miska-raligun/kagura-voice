import runpy
from pathlib import Path
from types import SimpleNamespace


def test_scd40():
    tick = runpy.run_path(str(Path(__file__).resolve().parents[1] / "device/src/scd40.py"))["tick"]
    g = tick.__globals__
    writes = []
    frame = bytearray()
    assert g["_crc"](b"\xbe\xef") == 0x92
    for word in (765, 24211, 32768):
        pair = word.to_bytes(2, "big")
        frame.extend(pair + bytes([g["_crc"](pair)]))
    g["_bus"] = SimpleNamespace(writeto=lambda a, b: writes.append((a,b)), readfrom=lambda a,n: frame)
    g["time"] = SimpleNamespace(ticks_ms=lambda: ms, ticks_add=int.__add__, ticks_diff=int.__sub__)
    for ms in (0, 499, 500, 5700, 5702):
        tick()
    assert writes == [(98, b"\x3f\x86"), (98, b"\x21\xb1"), (98, b"\xec\x05")]
    assert g["snapshot"]() == {"co2_ppm": 765, "temperature_c": 19.65, "humidity_pct": 50}
    frame[2] ^= 1
    for ms in (10702, 10704):
        tick()
    assert g["snapshot"]() is None and g["_phase"] == 0
    frame[2] ^= 1
    for ms in (70704, 71204, 76404, 76406):
        tick()
    assert g["snapshot"]()["co2_ppm"] == 765
