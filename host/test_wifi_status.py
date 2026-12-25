"""WS-793: ``CMD:GET_WIFI`` sampling for the device-page WiFi item.

The firmware has always answered ``CMD:GET_WIFI``, but only the embedded
portal ever asked: on a normally running deck the SSID / IP were invisible on
the desktop.  ``read_sysinfo`` now sends the command alongside ``CMD:SYSINFO``
(same deadline, no extra timer) and caches the answer in the same per-device
record::

    WIFI_INFO:<ssid>,<ip>            connected
    WIFI_INFO:DISCONNECTED,0.0.0.0   not connected

What is guarded here
--------------------
  * the **production** parser / request path imported from ``app.py``; a copy
    of the parsing in this file would keep passing after the real one broke;
  * the SSID may contain commas (user-defined), so the IP is split off at the
    LAST comma — ``my,home,192.168.1.42`` is SSID ``my,home``;
  * a missing answer is *unknown*: no ``wifi`` record is invented, and a
    previous real record survives a timeout instead of becoming 「未连接」;
  * an unusable ``0.0.0.0`` never reaches the UI as an address.

Run::

    cd host && python -m pytest test_wifi_status.py -q
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app as host_app

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MAIN_CPP = os.path.join(REPO_ROOT, "src", "main.cpp")

SYS_LINE = "uptime=11520,reset=1,nvs=1,heap=98304,safe=0,boots=1"


# --- parser ---------------------------------------------------------------

def test_connected_line_parses_ssid_and_ip():
    assert host_app.parse_wifi_info("home,192.168.1.42") == {
        "connected": True, "ssid": "home", "ip": "192.168.1.42",
    }


def test_disconnected_line_is_not_connected():
    assert host_app.parse_wifi_info("DISCONNECTED,0.0.0.0") == {
        "connected": False, "ssid": "", "ip": "",
    }


def test_ssid_with_commas_is_kept_whole():
    """SSID 由用户命名，可能含逗号：IP 从最后一个逗号切，不能切碎 SSID。"""
    assert host_app.parse_wifi_info("my,home,10.0.0.2") == {
        "connected": True, "ssid": "my,home", "ip": "10.0.0.2",
    }


def test_chinese_and_spaced_ssid_is_verbatim():
    got = host_app.parse_wifi_info("我的 家,192.168.31.7")
    assert got["ssid"] == "我的 家"
    assert got["ip"] == "192.168.31.7"


def test_ssid_leading_and_trailing_spaces_are_verbatim():
    """WS-797: 合法 SSID 可含首尾空格；只去行尾 \\r\\n，不能对 SSID strip。"""
    got = host_app.parse_wifi_info(" home ,192.168.1.42\r\n")
    assert got == {"connected": True, "ssid": " home ", "ip": "192.168.1.42"}


def test_connected_without_a_usable_ip_drops_the_address():
    got = host_app.parse_wifi_info("home,0.0.0.0")
    assert got == {"connected": True, "ssid": "home", "ip": ""}


def test_malformed_lines_are_unknown_not_disconnected():
    assert host_app.parse_wifi_info("") is None
    assert host_app.parse_wifi_info("home") is None
    assert host_app.parse_wifi_info("   ") is None


# --- request path ---------------------------------------------------------

def _fake_deck(wifi_line=None, answer_sys=True, answer_wifi=True):
    """send() stub that answers on the same thread, like the BLE callback."""
    calls = []

    def fake_send(dev_id, cmd):
        calls.append(cmd)
        if cmd == "CMD:SYSINFO" and answer_sys:
            host_app._on_line(dev_id, "SYS:" + SYS_LINE)
        if cmd == "CMD:GET_WIFI" and answer_wifi and wifi_line is not None:
            host_app._on_line(dev_id, "WIFI_INFO:" + wifi_line)
        return {"sent": True, "via": ["ble"]}

    return fake_send, calls


def test_read_sysinfo_requests_wifi_and_caches_it(monkeypatch):
    fake_send, calls = _fake_deck("home,192.168.1.42")
    monkeypatch.setattr(host_app, "send", fake_send)
    # 采样只进内存：任何 save_config 都说明写进了 config.json。
    monkeypatch.setattr(host_app, "save_config",
                        lambda: (_ for _ in ()).throw(AssertionError("must not save")))
    dev = "dev-wifi-ok"
    host_app._sysinfo.pop(dev, None)

    result = host_app.read_sysinfo(dev, timeout=0.5)

    assert "CMD:SYSINFO" in calls and "CMD:GET_WIFI" in calls
    assert result["wifi"]["connected"] is True
    assert result["wifi"]["ssid"] == "home"
    assert result["wifi"]["ip"] == "192.168.1.42"
    assert result["wifi"]["at"]
    # /api/status 的 sysinfo 快照必须带上同一份记录。
    assert host_app.sysinfo_snapshot()[dev]["wifi"]["ssid"] == "home"


def test_disconnected_answer_is_recorded_as_disconnected(monkeypatch):
    fake_send, _ = _fake_deck("DISCONNECTED,0.0.0.0")
    monkeypatch.setattr(host_app, "send", fake_send)
    dev = "dev-wifi-down"
    host_app._sysinfo.pop(dev, None)

    result = host_app.read_sysinfo(dev, timeout=0.5)

    assert result["wifi"]["connected"] is False
    # 未连接时固件不带 SSID；不能把 DISCONNECTED 当 SSID 显示。
    assert result["wifi"]["ssid"] == ""


def test_no_wifi_answer_invents_no_record(monkeypatch):
    """超时 ≠ 未连接：采样成功但没回 WIFI_INFO 时，记录里不能出现 wifi。"""
    fake_send, _ = _fake_deck("home,192.168.1.42", answer_wifi=False)
    monkeypatch.setattr(host_app, "send", fake_send)
    dev = "dev-wifi-silent"
    host_app._sysinfo.pop(dev, None)

    result = host_app.read_sysinfo(dev, timeout=0.15)

    assert result["ok"] is True
    assert "wifi" not in result
    assert "wifi" not in host_app.sysinfo_snapshot()[dev]


def test_timeout_keeps_the_previous_wifi(monkeypatch):
    """上一次有真实应答、这一次超时：保留旧值，不能翻成「未连接」。"""
    dev = "dev-wifi-keep"
    host_app._sysinfo[dev] = {"ok": True, "supported": True,
                              "wifi": {"connected": True, "ssid": "home",
                                       "ip": "192.168.1.42", "at": 1.0}}
    monkeypatch.setattr(host_app, "send",
                        lambda dev_id, cmd: {"sent": True, "via": ["ble"]})

    result = host_app.read_sysinfo(dev, timeout=0.05)

    assert result["ok"] is False and result["reason"] == "timeout"
    assert result["wifi"]["ssid"] == "home"
    assert host_app.sysinfo_snapshot()[dev]["wifi"]["ip"] == "192.168.1.42"


def test_disconnected_link_keeps_the_previous_wifi(monkeypatch):
    """BLE 断了命令根本没送到：缓存原样保留，UI 自己加「离线」。"""
    dev = "dev-wifi-gone"
    host_app._sysinfo[dev] = {"ok": True, "supported": True,
                              "wifi": {"connected": True, "ssid": "home",
                                       "ip": "192.168.1.42", "at": 1.0}}
    monkeypatch.setattr(host_app, "send",
                        lambda dev_id, cmd: {"sent": False, "via": []})

    result = host_app.read_sysinfo(dev, timeout=0.05)

    assert result["reason"] == "disconnected"
    assert host_app.sysinfo_snapshot()[dev]["wifi"]["ssid"] == "home"


# --- firmware contract ----------------------------------------------------

def test_firmware_still_answers_the_documented_wifi_line():
    with open(MAIN_CPP, encoding="utf-8") as f:
        src = f.read()
    assert '"CMD:GET_WIFI"' in src
    assert '"WIFI_INFO:" + ssid + "," + WiFi.localIP().toString()' in src
    assert '"WIFI_INFO:DISCONNECTED,0.0.0.0"' in src
