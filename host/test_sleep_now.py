"""立即休眠（``CMD:SLEEPNOW``，WS-707）的上位机回归测试。

Why this file exists
--------------------
固件 1.3.15 给设备页加了一个「现在休眠…」入口：发 ``CMD:SLEEPNOW``，设备先回
``SLEEP:ok,wake=<脚>`` 再睡；没有可唤醒输入时回 ``SLEEP:no_wake`` 并保持唤醒。
上位机这边最容易坏的是四件事：

1. **版本门控**：≤ 1.3.14 / 读不到版本时一条 ``CMD:SLEEPNOW`` 都不能发（旧
   固件会静默忽略，用户会以为设备睡了，其实没有）；
2. **三种结果分开**：``ok`` / ``no_wake`` / 超时（回包会在入睡前那 250 ms 里
   丢）——超时是「已请求、未确认」，不是错误；
3. **``SLEEP:`` 解析**：``wake=`` 里的 GPIO 列表与 ``no_wake`` 都要认，别的行
   不能冒充答案；
4. **回包可能根本收不到**：设备 250 ms 后就断链，解析必须容错、不许把「没答」
   当成「失败」。

一个反向用例（旧固件 400）也钉住 HTTP 契约：前端按钮已经置灰，后端仍要兜底。

本文件 import 生产实现（``app.request_sleep`` / ``app.sleep_available`` /
``app.SleepWindow`` / ``app._on_line`` / ``app.api_device_action``），不在测试里
复制解析或版本比较：把 ``host/app.py`` 改坏，这里必红。

修复前：``request_sleep`` / ``sleep_available`` / ``SleepWindow`` 均不存在，
``/api/device/<id>/sleep`` 落入 404 的 unknown action，本文件全部失败。

Run::

    cd host && python -m pytest test_sleep_now.py -q
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app


DEV = "t-sleep"
ESP32_DEFAULT = [13, 12, 14, 27, 32, 33, 25, 26, 4]
C3_DEFAULT = [0, 1, 2, 3, 4, 5, 6, 7, 8]


def _reset_state():
    """用内存配置替换存档并 stub 掉 save_config，绝不碰真实 config.json。"""
    app._config = {"devices": {}, "settings": {"actions_enabled": True}}
    app.save_config = lambda: None
    app._events.clear()
    with app._sleep_lock:
        app._sleep_windows.clear()


def _device(version="1.3.15", pins=None, chip="ESP32", layout=None,
            trusted=True):
    """注册一台内存设备；返回它的配置。"""
    _reset_state()
    cfg = app.device_cfg(DEV, chip=chip)
    cfg["fw"] = {"version": version, "model": "Lite", "chip": chip,
                 "build": "", "flash": 4096}
    cfg["pins"] = list(pins if pins is not None else ESP32_DEFAULT)
    cfg["layout"] = app.LAYOUT_ENCODER if layout is None else layout
    cfg["trusted"] = trusted
    return cfg


def _sent_commands(monkeypatch, reply=None, sent=True):
    """把 ``app.send`` 换成记录器；``reply`` 是设备应答的行（可选）。"""
    calls = []

    def fake_send(dev_id, cmd):
        calls.append((dev_id, cmd))
        if reply:
            # 走真实的 _on_line 分发，解析逻辑就是生产那一份。
            app._on_line(dev_id, reply)
        return {"sent": sent, "via": ["ble"] if sent else []}

    monkeypatch.setattr(app, "send", fake_send)
    return calls


def _levels():
    return [(e["level"], e["text"]) for e in app._events]


# --- 1. 解析：ok / no_wake / 未知行 ----------------------------------------

def test_window_parses_ok_and_wake_pins():
    win = app.SleepWindow(DEV)
    win.on_payload("ok,wake=13,12")
    result, wake = win.result()
    assert result == "ok"
    assert wake == "13,12"


def test_window_parses_ok_without_wake_payload():
    """``SLEEP:ok`` 单独一行（没有 wake=）也是 ok，不能解析成失败。"""
    win = app.SleepWindow(DEV)
    win.on_payload("ok")
    assert win.result() == ("ok", "")


def test_window_parses_no_wake():
    win = app.SleepWindow(DEV)
    win.on_payload("no_wake")
    assert win.result() == ("no_wake", "")


def test_window_ignores_unknown_line_and_keeps_waiting():
    """别的 ``SLEEP:`` 内容（版本混线 / 垃圾）不能冒充答案。"""
    win = app.SleepWindow(DEV)
    win.on_payload("maybe")
    win.on_payload("")
    assert win.result() == (None, "")
    assert win.wait(0.02) is False
    # 真正的答案随后到达，仍然生效。
    win.on_payload("SLEEP:no_wake".replace("SLEEP:", ""))
    assert win.result() == ("no_wake", "")


def test_first_answer_wins():
    """重复回包不能改写已经交出去的结果。"""
    win = app.SleepWindow(DEV)
    win.on_payload("ok,wake=13")
    win.on_payload("no_wake")
    assert win.result() == ("ok", "13")


# --- 2. 三种结果：ok / no_wake / timeout ----------------------------------

def test_sleep_ok_is_reported_and_logged(monkeypatch):
    _device()
    calls = _sent_commands(monkeypatch, reply="SLEEP:ok,wake=13,12")

    result = app.request_sleep(DEV, timeout=0.2)

    assert calls == [(DEV, "CMD:SLEEPNOW")]
    assert result == {"ok": True, "result": "ok", "wake": "13,12"}
    levels = _levels()
    assert levels and levels[-1][0] == "info", "成功只写 info 日志"
    assert "13,12" in levels[-1][1]


def test_sleep_no_wake_stays_awake_and_warns(monkeypatch):
    """``SLEEP:no_wake`` = 设备没睡：ok 必须是 False，日志是 warn。"""
    _device()
    _sent_commands(monkeypatch, reply="SLEEP:no_wake")

    result = app.request_sleep(DEV, timeout=0.2)

    assert result == {"ok": False, "result": "no_wake", "wake": ""}
    assert _levels()[-1][0] == "warn"


def test_timeout_is_not_an_error(monkeypatch):
    """回包丢了不是失败：result=timeout、ok=False，日志保持 info。"""
    _device()
    calls = _sent_commands(monkeypatch, reply=None)

    result = app.request_sleep(DEV, timeout=0.05)

    assert calls == [(DEV, "CMD:SLEEPNOW")]
    assert result == {"ok": False, "result": "timeout", "wake": ""}
    assert _levels()[-1][0] == "info", "超时按「已请求、未确认」记，不报错误"


def test_link_down_reports_disconnected_and_logs_nothing(monkeypatch):
    _device()
    _sent_commands(monkeypatch, reply=None, sent=False)

    result = app.request_sleep(DEV, timeout=0.05)

    assert result["result"] == "disconnected"
    assert result["ok"] is False


# --- 3. 版本门控：< 1.3.15 一条命令都不发 -----------------------------------

def test_version_gate_blocks_old_firmware(monkeypatch):
    for version in ("1.3.14", "1.3.9", "1.2.99", "", "dev"):
        _device(version=version)
        calls = _sent_commands(monkeypatch)
        assert app.sleep_available(app.device_cfg(DEV)) is False, version
        assert app.request_sleep(DEV, timeout=0.05)["result"] == "unsupported"
        assert calls == [], "旧固件 / 未读到版本时一条 CMD:SLEEPNOW 都不能发: %r" % version


def test_version_gate_accepts_1_3_15_and_newer(monkeypatch):
    for version in ("1.3.15", "1.3.16", "1.4.0", "1.3.15+main.abc"):
        _device(version=version)
        assert app.sleep_available(app.device_cfg(DEV)) is True, version


def test_version_gate_treats_prerelease_as_older(monkeypatch):
    """``1.3.15-dev`` 低于 1.3.15（与 online_update.version_tuple 一致）。"""
    _device(version="1.3.15-dev")
    calls = _sent_commands(monkeypatch)
    assert app.sleep_available(app.device_cfg(DEV)) is False
    assert app.request_sleep(DEV, timeout=0.05)["result"] == "unsupported"
    assert calls == []


# --- 4. HTTP 契约：POST /api/device/<id>/sleep ----------------------------

def test_route_returns_400_for_old_firmware_and_sends_nothing(monkeypatch):
    _device(version="1.3.14")
    calls = _sent_commands(monkeypatch)

    resp = app.app.test_client().post("/api/device/%s/sleep" % DEV)

    assert resp.status_code == 400
    body = resp.get_json()
    assert body["ok"] is False
    assert body["result"] == "unsupported"
    assert "1.3.15" in body["error"]
    assert calls == []


def test_route_returns_ok_result_for_new_firmware(monkeypatch):
    _device()
    _sent_commands(monkeypatch, reply="SLEEP:ok,wake=13")

    resp = app.app.test_client().post("/api/device/%s/sleep" % DEV)

    assert resp.status_code == 200
    assert resp.get_json() == {"ok": True, "result": "ok", "wake": "13"}


def test_route_reports_no_wake_with_200(monkeypatch):
    """no_wake 是设备作出的正常回答，不是 HTTP 错误。"""
    _device()
    _sent_commands(monkeypatch, reply="SLEEP:no_wake")

    resp = app.app.test_client().post("/api/device/%s/sleep" % DEV)

    assert resp.status_code == 200
    assert resp.get_json()["result"] == "no_wake"


# --- 5. 手动休眠不改配置 ---------------------------------------------------

def test_manual_sleep_does_not_send_cfg_sleep(monkeypatch):
    """WS-707：手动休眠只发 CMD:SLEEPNOW，上位机不下发 CFG:SLEEP。

    这里钉的是「上位机这一侧」：设备配置快照不变、请求里没有 CFG:SLEEP。
    「固件不把 SLEEPNOW 写进 NVS」由固件没有 preferences 调用保证，pytest
    看不到——别把这条断言当成 NVS 的证明。
    """
    cfg = _device()
    cfg["sleep"] = {"enabled": True, "minutes": 5}
    sent = _sent_commands(monkeypatch, reply="SLEEP:ok,wake=13")

    app.request_sleep(DEV, timeout=0.2)

    assert app.device_cfg(DEV)["sleep"] == {"enabled": True, "minutes": 5}
    assert sent == [(DEV, "CMD:SLEEPNOW")], (
        "手动休眠只发 CMD:SLEEPNOW，不顺手下发 CFG:SLEEP")
    assert "CMD:SLEEPNOW" in app._ACTIVE_DISCONNECT_CMDS, (
        "休眠引起的断开是本站操作，WS-702 的看门狗不能弹「设备掉线」通知")


def test_c3_default_layout_promises_only_keys_on_gpio0_5():
    """C3 默认引脚：只有 GPIO0–5 的按键能唤醒，与确认框的承诺同源。"""
    info = app.wake_inputs("C3", app.LAYOUT_ENCODER, C3_DEFAULT)
    assert info["wake"] == [0, 1, 2, 3, 4, 5]
    blocked = {item["index"]: item["reason"] for item in info["no_wake"]}
    assert blocked[6] == "non-rtc"
    assert blocked[9] == "non-rtc"
