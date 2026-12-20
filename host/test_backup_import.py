"""WS-831：完整配置导入的存档落盘与 WS-619 行为回归用例。

前端校验通过后只写 state.cfg 草稿，再经既有 /api/config/<dev> 落盘；
这里断言草稿里的 8 组字段（含 gesture_enabled 与动作）原样保存、不触发
任何 CFG:/CMD:，以及既有动作导入格式与行为未受影响。

运行::

    cd host && python -m pytest test_backup_import.py -q
"""

import copy
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))
import app as host_app


@pytest.fixture
def client(monkeypatch, tmp_path):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"devices": {}, "settings": {}},
                               ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(host_app, "CONFIG_PATH", str(path))
    host_app._config = {
        "devices": {}, "settings": {},
        "skipped_version": "", "last_update": {}, "update_fail_count": 0,
        "update_channel": "stable", "lang": "system",
    }
    host_app.app.config["TESTING"] = True
    return host_app.app.test_client(), path


def _draft_cfg():
    cfg = host_app.new_device_cfg("ESP32", "MyDeck")
    cfg["pins"] = [13, 12, 14, 27, 32, 33, 25, 26, 4]
    cfg["layout"] = 1
    cfg["keys"][0] = {
        "code": 256, "label": "F13", "mods": 3,
        "action": {"type": "command", "value": "calc.exe", "macro": []},
    }
    cfg["keys"][3] = {
        "code": 243, "label": "F16", "mods": 6,
        "action": {"type": "macro", "value": "", "macro": [
            {"type": "key", "value": "ctrl+alt+t"},
            {"type": "text", "value": "SECRET_TEXT"},
        ]},
    }
    cfg["encoder"] = {
        "mode": 2, "inverted": True,
        "actions": {
            "CW": {"type": "command", "value": "echo cw", "macro": []},
            "CCW": {"type": "none", "value": "", "macro": []},
        },
    }
    cfg["sleep"] = {"enabled": False, "minutes": 30}
    cfg["gesture_enabled"] = False
    return cfg


def test_config_post_persists_imported_draft_fields_without_cfg(
        client, monkeypatch):
    c, path = client
    draft = _draft_cfg()
    before = path.read_bytes()
    calls = []
    monkeypatch.setattr(host_app.ble, "send",
                        lambda dev_id, cmd: calls.append((dev_id, cmd)) or True)
    resp = c.post("/api/config/dev1", json=draft)
    assert resp.status_code == 200
    assert resp.get_json()["ok"] is True
    # 只落草稿：不发任何 CFG:/CMD:。
    assert calls == []

    saved = json.loads(path.read_text(encoding="utf-8"))["devices"]["dev1"]
    assert saved["pins"] == draft["pins"]
    assert saved["layout"] == 1
    assert saved["sleep"] == {"enabled": False, "minutes": 30}
    assert saved["gesture_enabled"] is False
    assert saved["encoder"]["mode"] == 2
    assert saved["encoder"]["inverted"] is True
    assert saved["encoder"]["actions"] == draft["encoder"]["actions"]
    assert saved["keys"][0]["code"] == 256
    assert saved["keys"][0]["mods"] == 3
    assert saved["keys"][0]["action"] == draft["keys"][0]["action"]
    assert saved["keys"][3]["mods"] == 6
    assert saved["keys"][3]["action"] == draft["keys"][3]["action"]
    assert len(saved["keys"]) == 12
    # trusted 由读取/下发结论决定，草稿 POST 不能篡改。
    assert saved["trusted"] is False
    assert json.loads(path.read_text(encoding="utf-8"))["devices"]["dev1"] != {}
    assert before != path.read_bytes()


def test_config_post_gesture_toggle_survives_reload(client, monkeypatch):
    c, path = client
    host_app._config["devices"]["dev1"] = host_app.new_device_cfg("ESP32", "D")
    host_app._config["devices"]["dev1"]["gesture_enabled"] = True
    host_app.save_config()
    resp = c.post("/api/config/dev1", json={"gesture_enabled": False})
    assert resp.status_code == 200
    assert resp.get_json()["config"]["gesture_enabled"] is False
    saved = json.loads(path.read_text(encoding="utf-8"))["devices"]["dev1"]
    assert saved["gesture_enabled"] is False


def test_ws619_actions_import_still_only_touches_actions(client, monkeypatch):
    c, path = client
    cfg = _draft_cfg()
    cfg["gesture_enabled"] = True
    host_app._config["devices"]["dev1"] = cfg
    host_app.save_config()
    payload = host_app.build_actions_export(cfg)
    payload["inputs"][1]["action"] = {
        "type": "url", "value": "https://example.com", "macro": []}
    calls = []
    monkeypatch.setattr(host_app.ble, "send",
                        lambda dev_id, cmd: calls.append((dev_id, cmd)) or True)
    resp = c.post("/api/actions/import/dev1", json=payload)
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["ok"] is True and body["dirty"] is True
    assert calls == []
    after = json.loads(path.read_text(encoding="utf-8"))["devices"]["dev1"]
    # WS-619 仍只覆盖动作与 code/mods，不碰引脚 / 休眠 / 布局 / 手势。
    assert after["pins"] == cfg["pins"]
    assert after["sleep"] == cfg["sleep"]
    assert after["layout"] == cfg["layout"]
    assert after["gesture_enabled"] is True
    assert after["keys"][1]["action"]["value"] == "https://example.com"
    # 非法 schema 整份拒绝、config.json 不变。
    before = path.read_bytes()
    bad = copy.deepcopy(payload)
    bad["schema"] = 99
    resp = c.post("/api/actions/import/dev1", json=bad)
    assert resp.status_code == 400
    assert path.read_bytes() == before
