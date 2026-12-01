"""烧录到 /flash/main.py —— 把 src 目录加进 sys.path 并启动。

设备目录布局：
    /flash/main.py               本文件
    /flash/kagura/src/*.py       代码
    /flash/kagura/resource/*     图片资源（自行上传，jpg/png/bmp）
    /flash/kagura/data/*         运行时状态（自动创建）
    /flash/kagura/src.bak/*      管理界面更新代码时的旧代码备份（新代码跑通后删除）

启动失败必须看得见：黑屏什么都不告诉你，红屏能直接指出缺哪个模块。
所以这里把 traceback 同时打到 REPL、屏幕和 /flash/boot_error.log
（写 /flash 根目录而不是 data/，因为失败时那个目录可能还没建出来）。

管理界面更新设备代码（ota.py）之后，新代码起不来或连续复位 3 次，这里自动换回旧代码。
本文件自己不经 OTA 更新（它坏了就只能接 USB 救），换新版要手动传一次。

首次接入只要传这一个文件（2026-12，主人「第一次接入设备，岂不是还要一个文件一个文件传过去？」）：
开机发现 /flash/kagura/src/app.py 不在，就连 WiFi、在局域网里找到服务端，把代码和图从服务端拉下来（同管理界面
「更新设备代码」那套清单，逐个校验大小和 sha256），装完复位。没网 / 找不到服务端就在屏幕上说，20 秒后再试。
管理界面「设备 → 添加硬件设备」下载的这个文件，下面两行已经填好了 WiFi 和服务端地址；固件包里的留空：
用 M5Burner 烧录时配好的 WiFi、局域网里广播找服务端。
"""

import sys

_OTA_BASE = "/flash/kagura"
_SETUP_WIFI = None          # 管理界面生成时换成 ("WiFi 名", "密码")
_SETUP_SERVERS = ()         # 管理界面生成时换成 ("http://192.168.1.10:5000",)


def _ota_rollback(base, m):
    """把管理界面装的新代码换回 src.bak/ 里的旧代码（ota.py 装代码时备份的）。"""
    import uos
    src, bak = base + "/src", base + "/src.bak"
    try:
        names = uos.listdir(bak)
    except OSError:
        names = []
    for name in names:
        try:
            uos.remove(src + "/" + name)
        except OSError:
            pass
        uos.rename(bak + "/" + name, src + "/" + name)
    for name in m.get("added", []):           # 这次新加的模块：旧版本里没有，删掉
        try:
            uos.remove(src + "/" + name)
        except OSError:
            pass
    try:
        for name in uos.listdir(src):
            if name.endswith(".new"):
                uos.remove(src + "/" + name)
        uos.rmdir(bak)
    except OSError:
        pass
    for f in ("/data/ota_pending.json", "/data/ota_state.json"):
        try:
            uos.remove(base + f)
        except OSError:
            pass
    try:                                       # 开机上报会把这行带给服务端
        with open(base + "/data/crash.log", "a") as f:
            f.write("ota rollback: new code {} failed to boot, restored backup\n".format(m.get("ver", "?")))
    except OSError:
        pass


def _ota_guard(base, failed=False, max_boots=3):
    """刚 OTA 过（data/ota_pending.json 还在）：起不来就回滚；反复复位 max_boots 次也回滚。
    返回 True = 回滚了，调用方应复位。新代码心跳成功一次后 ota.py 会删掉这个标记。"""
    import ujson
    mark = base + "/data/ota_pending.json"
    try:
        with open(mark) as f:
            m = ujson.load(f)
    except Exception:
        return False
    m["boots"] = m.get("boots", 0) + 1
    if failed or m["boots"] > max_boots:
        _ota_rollback(base, m)
        return True
    with open(mark, "w") as f:
        ujson.dump(m, f)
    return False


def _need_install(base):
    """代码还没装（首次接入）：app.py 不在。装的时候 app.py 最后写，所以它在 = 别的都装好了。"""
    import uos
    try:
        uos.stat(base + "/src/app.py")
        return False
    except OSError:
        return True


def _say(title, lines=(), bg=0x0b1f33):
    """装代码时的屏幕：只用最底层 API（kagura 的模块还没装上），英文（固件不一定带中文字体）。"""
    print("[setup]", title, "|", " / ".join(lines))
    try:
        from M5 import Lcd, Widgets
        Widgets.fillScreen(bg)
        Lcd.setFont(Widgets.FONTS.DejaVu18)
        Lcd.setTextColor(0xffffff, bg)
        Lcd.drawString(title, 10, 10)
        y = 46
        for ln in lines:
            while ln and y < 232:
                Lcd.drawString(ln[:28], 10, y)
                ln = ln[28:]
                y += 24
    except Exception:
        pass


def _setup_wifi(base, wifi):
    """连上 WiFi：UIFlow2 里配好的（M5Burner 烧录时填的）开机会自己连；没有就用生成文件时填的，或者上次装好后存的 wifi.json。"""
    import network
    import time
    w = network.WLAN(network.STA_IF)
    try:
        w.active(True)
    except Exception:
        pass
    for _ in range(40):
        if w.isconnected():
            return True
        time.sleep(0.25)
    creds = wifi
    if not creds:
        try:
            import ujson
            with open(base + "/data/wifi.json") as f:
                j = ujson.load(f)
            if j.get("ssid"):
                creds = (j["ssid"], j.get("password", ""))
        except Exception:
            pass
    if not creds:
        return False
    try:
        w.connect(creds[0], creds[1])
    except Exception as e:
        print("[setup] wifi connect err:", e)
        return False
    for _ in range(80):
        if w.isconnected():
            return True
        time.sleep(0.25)
    return False


def _setup_server(servers):
    """找服务端：先试生成文件时写进来的地址，再在局域网里广播（同 netsvc.discover_server：KAGURA_DISCOVER → KAGURA_HERE）。"""
    import requests
    for base in servers:
        try:
            r = requests.get(base + "/health", timeout=4)
            ok = r.status_code == 200 and "kagura" in r.text
            r.close()
            if ok:
                return base
        except Exception as e:
            print("[setup]", base, "unreachable:", e)
    import usocket
    s = usocket.socket(usocket.AF_INET, usocket.SOCK_DGRAM)
    try:
        try:
            s.setsockopt(usocket.SOL_SOCKET, usocket.SO_BROADCAST, 1)
        except Exception:
            pass
        s.settimeout(2)
        for _ in range(5):
            try:
                s.sendto(b"KAGURA_DISCOVER", ("255.255.255.255", 5001))
                data, addr = s.recvfrom(32)
                if data.strip() == b"KAGURA_HERE":
                    return "http://{}:5000".format(addr[0])
            except OSError:
                pass
    finally:
        s.close()
    return ""


def _setup_get(server, p, dest, n, h):
    """下载一个文件到 dest，边写边算 sha256；大小或 sha256 对不上就抛错（dest 删掉）。"""
    import requests
    import uos
    try:
        import hashlib
        sh = hashlib.sha256()
    except Exception:
        sh = None
    total = 0
    r = requests.get(server + "/device/file?p=" + p, timeout=20)
    try:
        if r.status_code != 200:
            raise OSError("{}: http {}".format(p, r.status_code))
        raw = getattr(r, "raw", None)
        with open(dest, "wb") as f:
            if raw is None or not hasattr(raw, "readinto"):
                data = r.content
                f.write(data)
                if sh is not None:
                    sh.update(data)
                total = len(data)
            else:
                buf = bytearray(4096)
                mv = memoryview(buf)
                while total < n:
                    k = raw.readinto(buf)
                    if not k:
                        break
                    f.write(mv[:k])
                    if sh is not None:
                        sh.update(mv[:k])
                    total += k
    finally:
        r.close()
    err = ""
    if total != n:
        err = "{}: size {}/{}".format(p, total, n)
    elif sh is not None:
        import ubinascii
        if ubinascii.hexlify(sh.digest()).decode() != h:
            err = "{}: sha256 mismatch".format(p)
    if err:
        try:
            uos.remove(dest)
        except OSError:
            pass
        raise OSError(err)


def _install(base, wifi=None, servers=()):
    """首次接入：从服务端把代码和图装上。返回 True = 装好了（调用方复位）；False = 没网 / 没找到服务端（调用方等一会再试）。"""
    import uos
    import ujson
    import requests
    try:
        import M5
        from M5 import Widgets
        M5.begin()
        Widgets.setRotation(1)
    except Exception:
        pass
    _say("Kagura setup", ("Connecting WiFi...",))
    if not _setup_wifi(base, wifi):
        _say("Kagura setup: no WiFi", ("Set WiFi when flashing", "UIFlow2 in M5Burner,", "or download main.py from", "Kagura admin: Devices >", "Add device (with WiFi).", "Retrying in 20s..."), 0x402000)
        return False
    _say("Kagura setup", ("WiFi OK", "Looking for Kagura server..."))
    server = _setup_server(servers)
    if not server:
        _say("Kagura setup: no server", ("Start Kagura on your PC,", "same WiFi / LAN as this", "device; allow it through", "the firewall.", "Retrying in 20s..."), 0x402000)
        return False
    r = requests.get(server + "/device/files?scope=all", timeout=10)
    try:
        if r.status_code != 200:
            raise OSError("file list: http {}".format(r.status_code))
        m = r.json()
    finally:
        r.close()
    files = [e for e in m.get("files", []) if isinstance(e, dict) and _setup_path_ok(e.get("p", ""))]
    if not any(e["p"] == "src/app.py" for e in files):
        raise OSError("server has no device code")
    files.sort(key=lambda e: e["p"] == "src/app.py")       # app.py 最后写：装到一半断电，下次开机还会接着装
    for d in ("", "/src", "/resource", "/data"):
        try:
            uos.mkdir(base + d)
        except OSError:
            pass
    for i, e in enumerate(files):
        _say("Kagura setup", ("Server: " + server[7:], "Downloading {}/{}".format(i + 1, len(files)), e["p"]))
        dest = base + "/" + e["p"]
        parts = e["p"].split("/")
        for j in range(2, len(parts)):                     # resource/<角色>/ 这种子目录
            try:
                uos.mkdir(base + "/" + "/".join(parts[:j]))
            except OSError:
                pass
        _setup_get(server, e["p"], dest + ".part", e["n"], e["h"])
        try:
            uos.remove(dest)
        except OSError:
            pass
        uos.rename(dest + ".part", dest)
    # 记成管理界面装的（ota.py 的 ota_state.json）：以后「更新设备代码」只下载变了的
    st = {"files": {}}
    try:
        with open(base + "/data/ota_state.json") as f:
            st = ujson.load(f)
        if not isinstance(st.get("files"), dict):
            st["files"] = {}
    except Exception:
        pass
    for e in files:
        st["files"][e["p"]] = e["h"]
    with open(base + "/data/ota_state.json", "w") as f:
        ujson.dump(st, f)
    if wifi:                                               # 生成文件时填的 WiFi 存下来：之后断网重连、重启都用它（同 wifisetup 的格式）
        try:
            with open(base + "/data/wifi.json", "w") as f:
                ujson.dump({"ssid": wifi[0], "password": wifi[1], "open": not wifi[1]}, f)
        except Exception as ex:
            print("[setup] wifi save err:", ex)
    _say("Kagura setup", ("Installed {} files.".format(len(files)), "Restarting..."), 0x0b3320)
    return True


def _setup_path_ok(p):
    """只装 src/<模块>.py 和 resource/…（同服务端 devicefiles.checkPath），别让清单把文件写到别处。"""
    return (p.startswith("src/") or p.startswith("resource/")) and ".." not in p and "//" not in p and not p.endswith("/")


try:
    if _ota_guard(_OTA_BASE):
        import machine
        machine.reset()
except Exception as e:                     # noqa: BLE001 —— 回滚逻辑本身出错也别挡住开机
    print("ota guard err:", e)

# 首次接入（或者代码被删光了）：从服务端装上，装好复位；没网 / 没找到服务端就 20 秒后再试
if _need_install(_OTA_BASE):
    import time
    while True:
        try:
            if _install(_OTA_BASE, _SETUP_WIFI, _SETUP_SERVERS):
                import machine
                time.sleep(1)
                machine.reset()
        except Exception as e:             # noqa: BLE001
            try:
                sys.print_exception(e)
            except Exception:
                print("setup failed:", e)
            _say("Kagura setup failed", (str(e)[:84], "Retrying in 20s..."), 0x400000)
        time.sleep(20)

sys.path.insert(0, _OTA_BASE + "/src")

try:
    import app
    app.main()
except Exception as e:                     # noqa: BLE001 —— 引导层要兜住一切
    try:                                   # 刚换的新代码起不来：回滚并复位，不停在红屏
        if _ota_guard(_OTA_BASE, failed=True):
            import machine
            machine.reset()
    except Exception:
        pass
    try:
        sys.print_exception(e)             # REPL
    except Exception:
        print("boot failed:", e)

    try:                                   # 落盘，断电也能回看
        with open("/flash/boot_error.log", "w") as _f:
            sys.print_exception(e, _f)
    except Exception:
        pass

    try:                                   # 上屏：只用最底层 API，不碰 kagura 模块
        import M5
        from M5 import Lcd, Widgets
        M5.begin()
        Widgets.setRotation(1)
        Widgets.fillScreen(0x400000)
        Lcd.setFont(Widgets.FONTS.DejaVu18)
        Lcd.setTextColor(0xffffff, 0x400000)
        Lcd.drawString("BOOT FAILED", 10, 10)
        msg = "{}: {}".format(type(e).__name__, e)
        y = 40
        while msg and y < 230:             # 逐行折断，屏幕只有 320px 宽
            Lcd.drawString(msg[:30], 10, y)
            msg = msg[30:]
            y += 22
        Lcd.drawString("see /flash/boot_error.log", 10, 215)
    except Exception:
        pass
