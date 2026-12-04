"""WS-753 「恢复默认设备设置」后端回归。

恢复只改本机草稿里的**设备侧**字段，而且默认值只有一份（``new_device_cfg``）。
这里钉住六条容易坏掉的规则：

1. 只替换 pins / 每个输入的 code·label·mods / layout / gesture_enabled /
   encoder.mode·inverted / sleep；
2. 保留 keys[].action、encoder.actions、alias、name、trusted、chip、tz 与
   能力探测标志——动作与宏是本单的「不破坏」底线；
3. 12 键布局下 ``keys`` 长度仍是 12（F23/F24 填位，不截断动作）；
4. ``chip`` 为空或非空未知值一律 400，绝不按 ESP32 猜；
5. 已经全是默认值时 ``already_default`` 为真、``changed`` 为空、不再写日志；
6. 全程不向设备发任何 ``CFG:`` / ``CMD:``（``send`` 一次都没被调用），
   并且 ``preview`` 不写盘——确认框取消后存档逐字节不变。

断言全部打在生产实现上（HTTP 路由 / ``reset_device_defaults`` / 默认表
``DEFAULT_PINS`` / ``DEFAULT_KEYS`` / ``new_device_cfg``），没有在测试里复制
一份合并或默认值逻辑。

修复前：``/api/device/<id>/reset-defaults`` 不存在，请求落进 catch-all 的
``unknown action`` 404，本文件全部失败。

Run::

    cd host && python -m pytest test_reset_defaults.py -q
"""

import copy
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app


DEV = "AA:BB:CC:DD:EE:03"
BLE_NAME = "BindDeckLite-C3"


@pytest.fixture
def cfgfile(tmp_path, monkeypatch):
    """Point ``CONFIG_PATH`` at a tmp file and start from an empty archive."""
    path = tmp_path / "config.json"
    monkeypatch.setattr(app, "CONFIG_PATH", str(path))
    app._config = {"devices": {}, "settings": {"actions_enabled": True}}
    app._events.clear()
    assert app.save_config.__module__ == app.__name__, (
        "app.save_config is a stub leaked by an earlier test module"
    )
    return path


@pytest.fixture
def sent(monkeypatch):
    """Record every ``send()`` so a restore can be proven to stay host-side."""
    calls = []

    def fake_send(dev_id, cmd):
        calls.append((dev_id, cmd))
        return {"sent": False, "via": []}

    monkeypatch.setattr(app, "send", fake_send)
    return calls


@pytest.fixture
def client(cfgfile, sent):
    return app.app.test_client()


def scrambled_cfg(chip="C3"):
    """A C3 archive deliberately off the defaults in every device-side field."""
    cfg = app.new_device_cfg(chip, BLE_NAME)
    cfg.update({
        "alias": "书桌",
        "trusted": True,
        "tz": "CET-1CEST,M3.5.0,M10.5.0/3",
        "layout": app.LAYOUT_12KEY,
        "gesture_enabled": False,
        "pins": [8, 7, 6, 5, 4, 3, 2, 1, 0],
        "layout_supported": True,
        "mods_supported": True,
        "encdir_supported": True,
        "gesture_supported": True,
        "media_supported": True,
        "fw": {"version": "1.3.15", "chip": chip},
    })
    cfg["encoder"] = {
        "mode": 3,
        "inverted": True,
        "actions": {
            "CW": {"type": "launch", "value": "notepad", "macro": []},
            "CCW": {"type": "macro", "value": "",
                    "macro": [{"key": "ctrl+z"}]},
        },
    }
    cfg["sleep"] = {"enabled": False, "minutes": 30}
    for i, item in enumerate(cfg["keys"]):
        item["code"] = 0x04 + i
        item["label"] = "KC%d" % i
        item["mods"] = 0x03
        item["action"] = {"type": "macro", "value": "",
                          "macro": [{"key": "ctrl+alt+t"}]}
    cfg["keys"][9]["action"] = {"type": "url",
                                "value": "https://example.com", "macro": []}
    return cfg


def seed(cfg):
    with app._lock:
        app._config["devices"][DEV] = cfg


def test_reset_replaces_only_device_side_fields(client, cfgfile, sent):
    original = scrambled_cfg()
    seed(original)
    encoder_actions = copy.deepcopy(original["encoder"]["actions"])
    push_action = copy.deepcopy(original["keys"][9]["action"])

    res = client.post("/api/device/%s/reset-defaults" % DEV, json={})

    assert res.status_code == 200
    body = res.get_json()
    assert body["ok"] is True
    assert body["changed"] == list(app.RESET_DEFAULT_FIELDS)
    assert body["already_default"] is False

    cfg = body["cfg"]
    assert cfg["pins"] == app.DEFAULT_PINS["C3"]
    assert [k["code"] for k in cfg["keys"]] == app.DEFAULT_KEYS
    assert [k["label"] for k in cfg["keys"]] == app.DEFAULT_LABELS
    assert all(k["mods"] == 0 for k in cfg["keys"])
    assert app.layout_of(cfg) == app.LAYOUT_ENCODER
    assert cfg["gesture_enabled"] is True
    assert cfg["encoder"]["mode"] == 0
    assert cfg["encoder"]["inverted"] is False
    assert cfg["sleep"] == {"enabled": True, "minutes": 5}

    # 动作 / 宏 / 别名 / 身份 / 时区 / 能力探测结果原样保留。
    assert cfg["keys"][9]["action"] == push_action
    assert all(k["action"] == {"type": "macro", "value": "",
                               "macro": [{"key": "ctrl+alt+t"}]}
               for k in cfg["keys"][:9])
    assert cfg["encoder"]["actions"] == encoder_actions
    assert cfg["alias"] == "书桌"
    assert cfg["name"] == BLE_NAME
    assert cfg["trusted"] is True
    assert cfg["chip"] == "C3"
    assert cfg["tz"] == original["tz"]
    for flag in ("layout_supported", "mods_supported", "encdir_supported",
                 "gesture_supported", "media_supported"):
        assert cfg[flag] is True
    assert cfg["fw"] == original["fw"]

    # 恢复只改本机存档：一条 CFG:/CMD: 都没发。
    assert sent == []

    # 落盘的也是同一份结果。
    on_disk = json.loads(cfgfile.read_text(encoding="utf-8"))
    assert on_disk["devices"][DEV]["pins"] == app.DEFAULT_PINS["C3"]
    assert on_disk["devices"][DEV]["layout"] == app.LAYOUT_ENCODER

    # 一条 info 日志，不写具体引脚值。
    events = [e for e in app._events if e.get("dev") == DEV]
    assert len(events) == 1
    assert events[0]["level"] == "info"
    assert events[0]["text"] == app.t("log.reset_defaults")


def test_twelve_key_archive_keeps_twelve_entries(client):
    cfg = scrambled_cfg()
    assert len(cfg["keys"]) == app.INPUT_COUNT_12KEY
    seed(cfg)

    body = client.post("/api/device/%s/reset-defaults" % DEV,
                       json={}).get_json()

    assert len(body["cfg"]["keys"]) == app.INPUT_COUNT_12KEY
    # 后两位是 12 键布局的 F23/F24，不是被截断。
    assert body["cfg"]["keys"][10]["label"] == "F23"
    assert body["cfg"]["keys"][11]["label"] == "F24"
    assert body["cfg"]["keys"][11]["code"] == 0xFB


def test_chip_unknown_is_rejected_and_writes_nothing(client, cfgfile):
    cfg = scrambled_cfg()
    cfg["chip"] = ""
    seed(cfg)

    res = client.post("/api/device/%s/reset-defaults" % DEV, json={})

    assert res.status_code == 400
    body = res.get_json()
    assert body["error"] == "chip_unknown"
    assert body["error_code"] == "chip_unknown"
    # 拒绝时绝不按 ESP32 猜：存档一个字节都没写，内存里的引脚也没动。
    assert not cfgfile.exists()
    assert app._config["devices"][DEV]["pins"] == [8, 7, 6, 5, 4, 3, 2, 1, 0]
    assert len(app._events) == 0


def test_missing_archive_is_chip_unknown(client, cfgfile):
    res = client.post("/api/device/AA:BB:CC:DD:EE:99/reset-defaults", json={})

    assert res.status_code == 400
    assert res.get_json()["error"] == "chip_unknown"
    assert not cfgfile.exists()


@pytest.mark.parametrize("chip", ["ESP32-C3", "ESP32-S3", "esp32c3_2mb",
                                  "unknown"])
def test_nonempty_unknown_chip_is_rejected_not_guessed(client, cfgfile, chip):
    """WS-757：非空但不在白名单的 chip 也必须 400，不能落到 ESP32 表。"""
    cfg = scrambled_cfg()
    cfg["chip"] = chip
    seed(cfg)
    scrambled_pins = list(cfg["pins"])

    res = client.post("/api/device/%s/reset-defaults" % DEV, json={})

    assert res.status_code == 400
    body = res.get_json()
    assert body["error"] == "chip_unknown"
    assert body["error_code"] == "chip_unknown"
    # 草稿内存与 config.json 都没变，也没有写日志。
    assert not cfgfile.exists()
    assert app._config["devices"][DEV]["pins"] == scrambled_pins
    assert len(app._events) == 0


@pytest.mark.parametrize("chip,profile", [
    ("C3", "C3"), ("c3", "C3"), ("ESP32C3", "C3"), (" esp32c3 ", "C3"),
    ("esp32c3_16mb", "C3"), ("ESP32", "ESP32"), ("esp32", "ESP32"),
    ("esp32dev", "ESP32"),
])
def test_known_chip_spellings_are_normalised(client, chip, profile):
    """WS-757：已知写法先归一，C3 一律用 C3 引脚表，ESP32 用经典表。"""
    cfg = scrambled_cfg(profile)
    cfg["chip"] = chip
    seed(cfg)

    body = client.post("/api/device/%s/reset-defaults" % DEV,
                       json={}).get_json()

    assert body["ok"] is True
    assert body["cfg"]["pins"] == app.DEFAULT_PINS[profile]
    assert body["cfg"]["chip"] == chip


def test_reset_helper_rejects_unknown_chip_directly():
    """绕过 HTTP 也绝不猜：直接调生产函数同样拒绝。"""
    cfg = app.new_device_cfg("C3")

    with pytest.raises(ValueError):
        app.reset_device_defaults(cfg, "ESP32-S3")


def test_already_default_second_time(client):
    seed(scrambled_cfg())
    first = client.post("/api/device/%s/reset-defaults" % DEV,
                        json={}).get_json()
    assert first["already_default"] is False
    logged = len(app._events)

    second = client.post("/api/device/%s/reset-defaults" % DEV,
                         json={}).get_json()

    assert second["ok"] is True
    assert second["already_default"] is True
    assert second["changed"] == []
    # 已经默认时不写日志。
    assert len(app._events) == logged


def test_preview_does_not_touch_the_archive(client, cfgfile):
    cfg = scrambled_cfg()
    seed(cfg)

    res = client.post("/api/device/%s/reset-defaults" % DEV,
                      json={"preview": True})

    assert res.status_code == 200
    body = res.get_json()
    assert body["changed"] == list(app.RESET_DEFAULT_FIELDS)
    assert body["cfg"]["pins"] == app.DEFAULT_PINS["C3"]
    # 预览只算不存：config.json 没出现，内存里的存档也没被改。
    assert not cfgfile.exists()
    assert app._config["devices"][DEV]["pins"] == [8, 7, 6, 5, 4, 3, 2, 1, 0]
    assert app._config["devices"][DEV]["layout"] == app.LAYOUT_12KEY
    assert len(app._events) == 0


def test_esp32_uses_its_own_pin_table(client):
    cfg = scrambled_cfg("ESP32")
    seed(cfg)

    body = client.post("/api/device/%s/reset-defaults" % DEV,
                       json={}).get_json()

    assert body["cfg"]["pins"] == app.DEFAULT_PINS["ESP32"]
    assert body["cfg"]["pins"] != app.DEFAULT_PINS["C3"]
