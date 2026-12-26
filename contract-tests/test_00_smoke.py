"""框架自检：服务端起得来、假服务商可控、模拟设备收得到 push。"""
import json
import subprocess
import sys
import threading
import time

from conftest import Server, wav


def test_health(srv):
    assert srv.get("/health").json()["status"] == "ok"


def test_fake_control(srv):
    srv.fake_asr("讲个笑话")
    srv.fake_llm("从前有座山。")
    r = srv.post("/chat", data=wav(), headers={"X-Device-Id": "smoke"})
    assert r.status_code == 200
    log = srv.fake_log()
    assert log["asr"] == 1 and log["llm"][0]["message"].endswith("讲个笑话")
    assert log["tts"][-1]["text"] == "从前有座山。"


def test_device_receives_push(srv, device):
    r = srv.post("/push", json={"text": "开饭啦", "device_id": device.id})
    assert r.status_code == 200
    msg = device.wait("push")
    assert msg["type"] == "push" and msg["url"].startswith("/push-audio/")


def test_restart_reads_config_after_old_process_exits():
    """重启拉起的新进程先等旧进程退出再读设置：旧进程退出前还会写配置，先读的话刚改的设置不生效"""
    old = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    s = Server(api_token="old", extra_env={"KAGURA_RESTART_WAIT_PID": str(old.pid)})

    def finish():
        time.sleep(3)
        f = s.data / "kagura-test-config.json"
        f.write_text(json.dumps({**json.loads(f.read_text(encoding="utf-8")), "api_token": "new"}), encoding="utf-8")
        old.kill()
        old.wait()
    t = threading.Thread(target=finish)
    t.start()
    try:
        s.api_token = "new"
        s.start()
        assert s.get("/api/monitor/state").status_code == 200
        assert s.get("/api/monitor/state", headers={"X-Api-Token": "old"}).status_code == 401
    finally:
        t.join()
        s.stop()
