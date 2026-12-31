"""Optional Port A SCD40. One short bus operation per scheduled step."""
import time

_bus = None
_due = None
_phase = 0
_last = None
_at = 0
label = ""


def _crc(pair):
    crc = 255
    for byte in pair:
        crc ^= byte
        for _ in range(8):
            crc = ((crc << 1) ^ (0x31 if crc & 128 else 0)) & 255
    return crc


def _decode(data):
    if len(data) != 9:
        raise ValueError()
    for i in (0, 3, 6):
        if _crc(data[i:i+2]) != data[i+2]:
            raise ValueError()
    ppm = data[0] * 256 + data[1]
    if not ppm or ppm > 40000:
        raise ValueError()
    return {"co2_ppm": ppm,
            "temperature_c": round(-45 + 175 * (data[3]*256 + data[4]) / 65535, 2),
            "humidity_pct": round(100 * (data[6]*256 + data[7]) / 65535, 2)}


def snapshot():
    if _last is not None and 0 <= time.ticks_diff(time.ticks_ms(), _at) < 15000:
        return _last


def tick():
    global _bus, _due, _phase, _last, _at, label
    now = time.ticks_ms()
    if _due is not None and time.ticks_diff(now, _due) < 0:
        return
    try:
        if _phase == 0:
            if _bus is None:
                from machine import SoftI2C, Pin
                _bus = SoftI2C(sda=Pin(2), scl=Pin(1), freq=100000, timeout=10000)
            _bus.writeto(0x62, b"\x3f\x86")
            _phase, delay = 1, 500
        elif _phase == 1:
            _bus.writeto(0x62, b"\x21\xb1")
            _phase, delay = 2, 5200
        elif _phase == 2:
            _bus.writeto(0x62, b"\xec\x05")
            _phase, delay = 3, 2
        else:
            _last = _decode(_bus.readfrom(0x62, 9))
            _at = now
            label = "CO2 %dppm  %.1fC  %d%%" % (
                _last["co2_ppm"], _last["temperature_c"], round(_last["humidity_pct"]))
            _phase, delay = 2, 5000
    except Exception:
        _last, label = None, ""
        _phase, delay = 0, 60000
    _due = time.ticks_add(time.ticks_ms(), delay)
