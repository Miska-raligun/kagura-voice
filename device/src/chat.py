"""Kagura Voice 设备端 —— 对话主流程：录音→上传→播放、模式切换、IMU 摇晃彩蛋与本体感觉。
"""

import M5
from M5 import *
import time
import math
import gc
import ubinascii
import ujson
import requests as urequests

import cfg
import hw
import clock
import ui
import snd
import cam
import feel
import diag
import netsvc

_imu_shake_times  = []       # 超阈值时间戳列表


_imu_last_shake   = 0        # 上次触发彩蛋的时间


_imu_available    = False    # IMU 是否可用


# ── 模式切换 ──────────────────────────────────────────────────

def toggle_continuous():
    """摇晃切换连续对话模式。开启时自动关闭声控唤醒（两者互斥）。"""
    cfg.St.continuous = not cfg.St.continuous
    if cfg.St.continuous:
        cfg.St.wake = False
    ui.draw_state("continuous_on" if cfg.St.continuous else "continuous_off")
    time.sleep(0.8)
    ui.draw_state("idle")


def cycle_role():
    """顶栏 ROLE 键：切到下一个角色，播新角色的问候（用它自己的音色），背景图同时换掉。"""
    cfg.St.busy = True
    cfg.St.last_activity = time.time()
    try:
        ui.draw_state("processing")
        netsvc.mqtt_ping()
        resp = urequests.post(cfg.SERVER_BASE + "/role/cycle",
                              headers={"X-Device-Id": cfg.DEVICE_ID},
                              timeout=cfg.REQUEST_TIMEOUT_SHORT)
        if resp.status_code != 200:
            print("cycle role err:", resp.status_code)
            resp.close()
            ui.draw_state("error")
            time.sleep(1)
            return
        ui.set_role(resp.headers.get("X-Role", ""))
        ui._update_chat_text("", resp.headers.get("X-Reply-Text", ""))
        ui.draw_state("playing")
        snd.stream_play(resp)
        resp.close()
    except OSError as e:
        print("cycle role net err:", e)
        ui.draw_state("error")
        time.sleep(1)
    finally:
        cfg.St.busy = False
        ui.draw_state("idle")


def toggle_wake_mode():
    """长按切换声控唤醒模式。开启时自动关闭连续对话（两者互斥）。"""
    cfg.St.wake = not cfg.St.wake
    if cfg.St.wake:
        cfg.St.continuous = False
    else:
        hw._mic_off()   # 退出唤醒模式时释放常开的麦克风
    ui.draw_state("wake_on" if cfg.St.wake else "wake_off")
    time.sleep(0.8)   # Bug 3 Fix: 1.5→0.8s，缩短切换反馈时间
    ui.draw_state("idle")


# ── 主对话（普通） ────────────────────────────────────────────

_post_mv_ok = True    # 固件 requests 能直接发 memoryview（不能就退回 bytes 复制一份）


def _want_stream(hdrs):
    """边生成边播：只在内存流式播放可用时请求（见 cfg.STREAM_REPLY）；异步对话跟着它走（cfg.ASYNC_CHAT）"""
    if cfg.STREAM_REPLY and cfg.PLAY_STREAMING and not snd._stream_bad:
        hdrs["X-Stream"] = "1"
        if cfg.ASYNC_CHAT:
            hdrs["X-Async"] = "1"


def _cancel_reply(rid):
    """告诉服务端别再做了（按住屏幕取消、播放中被点停）"""
    try:
        r = urequests.post(cfg.SERVER_BASE + "/chat/cancel/" + rid,
                           headers={"X-Device-Id": cfg.DEVICE_ID}, timeout=cfg.REQUEST_TIMEOUT_SHORT)
        r.close()
    except Exception as e:
        print("cancel err:", e)


def _poll_reply(rid):
    """异步对话：长轮询取回复的下一段（见 cfg.ASYNC_CHAT）。

    返回 (resp, why)：有 resp 就是一段流式音频，照常 stream_play；没有时 why 说明原因：
    "done" 说完了 / "cancel" 按住屏幕取消 / "error" / "timeout"。
    每次最多阻塞 ASYNC_POLL_WAIT 秒，两次之间保活 MQTT、喂狗、看触摸——任务多长都不掉线。
    """
    url = cfg.SERVER_BASE + "/chat/reply/" + rid + "?wait=" + str(cfg.ASYNC_POLL_WAIT)
    t_end = time.time() + cfg.ASYNC_MAX_SECS
    errors = 0
    cfg.St.awaiting = True       # 等的这段时间收到的推送入队，别当重复推送丢掉
    try:
        while time.time() < t_end:
            hw._wdt_feed()
            netsvc.mqtt_check()
            if snd._touched():
                diag.dbg("async cancel")
                _cancel_reply(rid)
                hw.drain_touch()
                hw.touch_reset()
                return None, "cancel"
            netsvc.mqtt_ping()
            try:
                r = urequests.get(url, headers={"X-Device-Id": cfg.DEVICE_ID},
                                  timeout=cfg.REQUEST_TIMEOUT_CHAT)
            except OSError as e:
                errors += 1
                print("poll err:", e)
                if errors >= 3:
                    return None, "error"
                time.sleep(1)
                continue
            errors = 0
            # 长任务期间设备一直在跟服务端说话：别让死人开关 / 网络自愈误判失联
            cfg.St.last_ok_ms = time.ticks_ms()
            if r.status_code == 200:
                return r, "ok"
            done = r.headers.get("X-Reply-Done", "") == "1"
            code = r.status_code
            note = r.headers.get("X-Reply-Status", "")
            r.close()
            if code == 204 and not done:
                # 还在想：把她正在干的事（"在搜网页"…）显示出来，没有就清掉。内容没变不会重画
                ui.set_note(note)
                ui.draw_state("processing")
                continue
            return None, ("done" if code == 204 else "error")
        return None, "timeout"
    finally:
        cfg.St.awaiting = False
        ui.set_note("")


def _start_reply(resp):
    """POST 的回应：202 = 异步对话，拿编号、先显示自己说的话，再取第一段；其余原样返回。
    返回 (resp, rid, why)，rid 为 None 表示同步回复。"""
    if resp.status_code != 202:
        return resp, None, "ok"
    rid = resp.headers.get("X-Reply-Id", "")
    user = resp.headers.get("X-User-Text", "")
    ui.set_role(resp.headers.get("X-Role", ""))
    resp.close()
    ui._update_chat_text(user, "")
    ui.draw_state("processing")
    r, why = _poll_reply(rid)
    return r, rid, why


def _play_rest(rid):
    """异步回复的后续段：agent 中途去跑工具，前面说完的已经播了，剩下的一段段取来接着播。
    播放中被点停 = 不想听了，通知服务端取消。返回播放的字节数。"""
    total = 0
    while True:
        if snd.last_play.get("stopped"):
            _cancel_reply(rid)
            return total
        ui.draw_state("processing")
        r, why = _poll_reply(rid)
        if r is None:
            return total
        more = r.headers.get("X-Reply-More", "") == "1"
        ui._update_chat_text(r.headers.get("X-User-Text", ""), r.headers.get("X-Reply-Text", ""))
        ui.draw_state("playing")
        n = snd.stream_play(r)
        r.close()
        diag.dbg(snd.stream_summary())
        if n > 0:
            total += n
        if not more:
            return total


def _fetch_full_text(partial):
    """边生成边播时屏幕上只有首句：播完取全文刷新。失败无所谓，只是屏显少几个字"""
    if not partial:
        return
    try:
        r = urequests.get(cfg.SERVER_BASE + "/chat/last", headers={"X-Device-Id": cfg.DEVICE_ID},
                          timeout=cfg.REQUEST_TIMEOUT_SHORT)
        if r.status_code == 200:
            j = r.json()
            ui._update_chat_text(j.get("user_b64", ""), j.get("reply_b64", ""))
        r.close()
    except Exception as e:
        print("chat/last err:", e)


def _post_wav(wav, hdrs):
    """上传录音。wav 是共享录音缓冲的 memoryview：socket.write 认缓冲协议，
    直接发就不用为 30 秒录音再复制近 1MB。固件的 requests 万一只认 bytes/str
    （TypeError），退回 bytes() 并记住，本次开机不再试。"""
    global _post_mv_ok
    if _post_mv_ok:
        try:
            return urequests.post(cfg.SERVER_URL, data=wav, headers=hdrs,
                                  timeout=cfg.REQUEST_TIMEOUT_CHAT)
        except TypeError as e:
            print("post memoryview unsupported:", e)
            _post_mv_ok = False
    return urequests.post(cfg.SERVER_URL, data=bytes(wav), headers=hdrs,
                          timeout=cfg.REQUEST_TIMEOUT_CHAT)

def record_and_send():
    """
    录音 → 发送服务端 → 播放回复。
    若 St.continuous 开启则播完立刻进入下一轮录音；
    她说话时被点停 = 插话（cfg.BARGE_IN）：不回待机，直接听下一句，没开口再回待机；
    退出连续模式的路子（LRN 2026-10-19，旧版只有"录音时长按"一条，
    一有点声音就触发新一轮，用户掐不准时机，只能关机）：
      ① 听的时候轻点或长按屏幕；② 说"退出/不聊了/再见"之类（服务端回 X-Cont-Exit）；
      ③ 连续 CONT_EMPTY_EXIT 次识别为空；④ CONT_IDLE_EXIT_SECS 内没有一轮有效对话。
    """
    cfg.St.busy = True
    cfg.St.stage = "chat"
    cfg.St.last_activity = time.time()
    gc.collect()
    empties = 0                 # 连续"识别为空"的次数
    last_real = time.time()     # 最近一轮有效对话（或进入本函数）的时刻
    barge = False               # 这一轮是点停回复之后直接接着听的（插话）

    try:
        while True:
            hw._wdt_feed()
            if cfg.St.continuous and time.time() - last_real > cfg.CONT_IDLE_EXIT_SECS:
                diag.dbg("cont exit: idle")
                toggle_continuous()
                return
            ui.draw_state("recording")
            barged, barge = barge, False
            # 整段 WAV（指向共享录音缓冲，零复制）。插话那一轮少等一会儿：多半只是想让她停
            wav = snd._record_audio(cfg.BARGE_WAIT_CHUNKS if barged else 0)
            if wav is not None and len(wav) > 44:
                # 门槛/峰值/有没有缝：识别不灵时先看这行。空录音不记——
                # 连续模式没人说话时每 10 秒一条，会把环形日志里的证据挤掉
                diag.dbg(snd.rec_summary())

            if wav is None:            # 用户长按中断录音 → 退出当前模式
                if cfg.St.continuous:
                    toggle_continuous()
                elif cfg.St.wake:
                    toggle_wake_mode()
                return

            if len(wav) <= 44:
                if cfg.St.continuous:
                    continue          # 连续模式：没人说话就接着听，别停 1 秒、别闪屏
                if barged:
                    break             # 点停之后没接话：只是不想听了，安静回待机
                ui.draw_state("no_speech")
                time.sleep(1)
                break

            ui.draw_state("processing")
            gc.collect()

            try:
                hdrs = {"X-Device-Id": cfg.DEVICE_ID,
                        # 服务端据此决定是否过滤"嗯/啊"这类免手模式误触
                        "X-Mode": "continuous" if cfg.St.continuous
                                  else ("wake" if cfg.St.wake else "single")}
                lt = clock.get_local_time_header()
                if lt:
                    hdrs["X-Local-Time"] = lt
                feel._feel_headers(hdrs)      # 体感层：把"刚才被摸过"随对话一起捎过去
                _want_stream(hdrs)
                netsvc.mqtt_ping()            # 下面最多阻塞 60 秒，先保活
                resp = _post_wav(wav, hdrs)
                resp, rid, why = _start_reply(resp)
                if resp is None:
                    # 异步回复：取消了 / 没话说（done）/ 出错。取消不算错误，不闪错误屏
                    if why in ("error", "timeout"):
                        ui.draw_state("error")
                        time.sleep(2)
                    if not cfg.St.continuous:
                        break
                    continue
                if resp.status_code != 200:
                    print("chat err:", resp.text)
                    resp.close()
                    ui.draw_state("error")
                    time.sleep(2)
                    if not cfg.St.continuous:
                        break
                    continue
                ui.set_role(resp.headers.get("X-Role", ""))   # 角色切换后这里换图
                if resp.headers.get("X-Asr-Empty", "") == "1" and cfg.St.continuous:
                    # 连续模式下没听清就别播"没听清"了——环境噪声能让它一直念叨。
                    # 悄悄接着听，攒够次数自动退出
                    resp.close()
                    empties += 1
                    if empties >= cfg.CONT_EMPTY_EXIT:
                        diag.dbg("cont exit: {} empty".format(empties))
                        toggle_continuous()
                        return
                    continue
                empties = 0
                last_real = time.time()
                cont_exit = resp.headers.get("X-Cont-Exit", "") == "1"
                need_photo = resp.headers.get("X-Need-Photo", "") == "1"
                vol_cmd = resp.headers.get("X-Volume", "")
                ui._update_chat_text(resp.headers.get("X-User-Text", ""),
                                  resp.headers.get("X-Reply-Text", ""))
                if vol_cmd in ("up", "down"):
                    hw._volume_adjust(vol_cmd)    # 先调音量，这条回复就按新音量播
                # 边下边播：收到 2 秒就出声，播放期间 MQTT 照常保活。
                # 不用 resp.content（整段进堆 + 读完前喂不上狗，见 snd.py 播放段口径）
                partial = resp.headers.get("X-Reply-Partial", "") == "1"
                more = rid is not None and resp.headers.get("X-Reply-More", "") == "1"
                ui.draw_state("playing")
                n = snd.stream_play(resp)
                resp.close()
                diag.dbg(snd.stream_summary())
                if more:
                    rest = _play_rest(rid)
                    if n > 0:
                        n += rest
                _fetch_full_text(partial or more)
            except OSError as e:
                print("network err:", e)
                ui.draw_state("error")
                time.sleep(2)
                if not cfg.St.continuous:
                    break
                continue

            if n <= 0:
                print("reply save failed")
                ui.draw_state("error")
                time.sleep(2)
                if not cfg.St.continuous:
                    break
                continue
            print("WAV size:", n)
            gc.collect()
            if cont_exit:
                # 用户说了"退出/不聊了"：播完告别语就收（单次模式下这个头无害）
                if cfg.St.continuous:
                    toggle_continuous()
                elif cfg.St.wake:
                    toggle_wake_mode()
                return

            # 这条回复是被点停的：不再接着拍照（"我看看"被打断 = 不用看了）
            stopped = bool(snd.last_play.get("stopped"))

            # ── 语音触发拍照：播完简短应答后立即拍照并发送 /chat-vision ──
            if need_photo and not stopped:
                gc.collect()   # 回复 WAV 是直接落盘的，堆里本来就没有它
                wav_b64 = ubinascii.b2a_base64(wav).decode("utf-8").strip()
                del wav       # 只是放掉对共享录音缓冲的引用（缓冲本身常驻）
                gc.collect()
                ui.draw_state("camera")
                image_b64 = cam.capture_photo()
                ui.draw_state("processing")
                payload = ujson.dumps({"wav": wav_b64, "image": image_b64 or ""})
                try:
                    v_hdrs = {"X-Device-Id": cfg.DEVICE_ID,
                              "Content-Type": "application/json"}
                    lt2 = clock.get_local_time_header()
                    if lt2:
                        v_hdrs["X-Local-Time"] = lt2
                    feel._feel_headers(v_hdrs)
                    _want_stream(v_hdrs)
                    netsvc.mqtt_ping()
                    resp2 = urequests.post(
                        cfg.VISION_URL,
                        data=payload.encode("utf-8"),
                        headers=v_hdrs,
                        timeout=cfg.REQUEST_TIMEOUT_CHAT,
                    )
                    resp2, rid2, why2 = _start_reply(resp2)
                    if resp2 is None:
                        if why2 in ("error", "timeout"):
                            ui.draw_state("error")
                            time.sleep(2)
                    elif resp2.status_code == 200:
                        partial2 = resp2.headers.get("X-Reply-Partial", "") == "1"
                        more2 = rid2 is not None and resp2.headers.get("X-Reply-More", "") == "1"
                        ui._update_chat_text(resp2.headers.get("X-User-Text", ""), resp2.headers.get("X-Reply-Text", ""))
                        ui.draw_state("playing")
                        n2 = snd.stream_play(resp2)
                        resp2.close()
                        if more2:
                            _play_rest(rid2)
                        _fetch_full_text(partial2 or more2)
                        if n2 <= 0:
                            ui.draw_state("error")
                            time.sleep(2)
                        gc.collect()
                    else:
                        resp2.close()
                        ui.draw_state("error")
                        time.sleep(2)
                except OSError as e:
                    print("vision follow-up err:", e)
                    ui.draw_state("error")
                    time.sleep(2)

            if not cfg.St.continuous:
                netsvc.mqtt_check()   # 趁 St.busy=True 消费掉 OpenClaw 触发的重复 push
                if cfg.BARGE_IN and snd.last_play.get("stopped"):
                    # 插话：她说话时被点停（含拍照后那条回复）→ 直接听下一句。
                    # 点停时手已经抬起（播放那边 drain 过），这里作废这次按下，
                    # 不然录音循环会把它当成"说完了"的轻点
                    diag.dbg("barge-in")
                    hw.touch_reset()
                    barge = True
                    continue
                break

            # ── 连续模式：轮间检查主动播报 ───────────────────────────
            netsvc.mqtt_check()

            # 旧版这里有个 1.5 秒的"长按退出"窗口，期间麦克风是关的——
            # 人习惯回复一结束就接话，正好落进这个聋区。录音循环本身就认长按退出，
            # 窗口是多余的，直接进下一轮
            hw.drain_touch()

        ui.draw_state("idle")
        time.sleep(1)
        hw.drain_touch()
    finally:
        # 无论从哪个出口离开都要还原 busy。卡在 True 等于整台设备装死：
        # 触摸不响应、心跳不发（heartbeat_tick 跳过 busy）、网络自愈不跑、
        # 也不会自动休眠——而播放里任何一个异常都能把它留在 True 上。
        cfg.St.busy = False


# ── IMU 摇晃检测 ─────────────────────────────────────────────

def init_imu():
    """尝试初始化 IMU，失败则静默跳过。"""
    global _imu_available
    try:
        val = M5.Imu.getAccel()
        if val is not None:
            _imu_available = True
            print("IMU: available")
    except Exception as e:
        print("IMU: not available:", e)
        _imu_available = False


def imu_tick():
    """主循环调用：一次采样同时喂给摇晃彩蛋和触觉检测。

    合并读取不是为了省那 1ms I2C，是为了两个检测器看到的是同一个样本——
    分开读会出现"摇晃检测到尖峰、触觉那边读到的却是尖峰之间的谷值"，
    于是一次摇晃被同时算成三次轻拍。
    """
    if not _imu_available or cfg.St.busy:
        return
    try:
        acc = M5.Imu.getAccel()
        if acc is None:
            return
        ax, ay, az = acc
        # 总加速度幅值（静止时约等于重力 1g）
        magnitude = math.sqrt(ax * ax + ay * ay + az * az)
    except Exception:
        return

    if cfg.TOUCH_FEEL_ENABLED:
        try:
            feel._imu_feel_detect(magnitude)
        except Exception as e:
            print("[feel] imu err:", e)
    _imu_shake_detect(magnitude)


def _imu_shake_detect(magnitude):
    """摇晃彩蛋：500ms 内 IMU_SHAKE_COUNT 次超阈值。"""
    global _imu_shake_times, _imu_last_shake

    now = time.time()
    if now - _imu_last_shake < cfg.IMU_SHAKE_COOLDOWN:
        return

    if magnitude > cfg.IMU_SHAKE_G:
        now_ms = time.ticks_ms()
        _imu_shake_times.append(now_ms)
        _imu_shake_times[:] = [t for t in _imu_shake_times if time.ticks_diff(now_ms, t) < 500]
        if len(_imu_shake_times) >= cfg.IMU_SHAKE_COUNT:
            _imu_shake_times.clear()
            _imu_last_shake = now
            _show_shake_easter_egg()
    else:
        if _imu_shake_times:
            now_ms = time.ticks_ms()
            _imu_shake_times[:] = [t for t in _imu_shake_times if time.ticks_diff(now_ms, t) < 500]


def _show_shake_easter_egg():
    """显示摇晃彩蛋图片 2 秒，打开连续对话（已经开着就保持），再调 /shake 让她主动开口。

    以前是「切换」连续对话：开着时再摇 = 只关掉、不调 /shake（2026-12-01，主人「摇一摇触发不了对话了，但是有图片显示」）。
    摇一摇打开的连续对话在待机时会一直开着——「两分钟没人说话自动关」只在听的循环里才算，
    主人听完她那句没接话，下一次摇就成了「关掉」：彩蛋图照出、Continuous OFF 一闪，她不说话。
    现在每次摇她都开口；关连续对话：听的时候长按、说「再见」、两分钟没人说话。
    """
    global _imu_last_shake
    cfg.St.busy = True
    cfg.St.last_activity = time.time()
    try:
        if ui.portrait.active:
            ui.draw_state("shake")
        else:
            try:
                ui._ui_invalidate()       # 彩蛋图整屏覆盖，之后必须整屏重建
                with open(ui.img_path("img_shake"), "rb") as f:
                    Lcd.drawJpg(f.read(), 0, 0)
            except Exception as e:
                print("[shake] img_shake.jpg unavailable, falling back to kaomoji:", e)
                ui.draw_state("shake")
        time.sleep(2)
        if not cfg.St.continuous:
            toggle_continuous()       # 打开（顺带关掉声控唤醒）；开着就不动
        ui.draw_state("processing")
        code = 0
        try:
            hdrs = {"X-Device-Id": cfg.DEVICE_ID}
            lt = clock.get_local_time_header()
            if lt:
                hdrs["X-Local-Time"] = lt
            resp = urequests.get(cfg.SERVER_BASE + "/shake", headers=hdrs, timeout=cfg.REQUEST_TIMEOUT_SHORT)
            code = resp.status_code
            resp.close()
        except OSError as e:
            print("shake network err:", e)
        if code != 200:
            # 以前不看状态码：429 / 出错时屏幕上什么都没有，只能猜
            diag.dbg("shake http {}".format(code))
            ui.draw_state("error")
            time.sleep(1)
        ui.draw_state("idle")
        hw.touch_reset()
        hw.drain_touch()
        _imu_last_shake = time.time()
    finally:
        cfg.St.busy = False
