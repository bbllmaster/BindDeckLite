"""WS-831：完整配置导出后端回归用例。

导出文件的 8 段 + 元信息由前端 config_transfer.js 组装，动作段由
/api/actions/export/<dev> 的 dry_run 复用 WS-619 的 build_actions_export()；
/api/config/export/<dev> 只负责把整份 JSON 写到用户选定的路径。
断言全部驱动生产视图与生产函数。

运行::

    cd host && python -m pytest test_backup_export.py -q
"""

import copy
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))
import app as host_app


def _cfg():
    cfg = host_app.new_device_cfg("ESP32", "MyDeck")
    cfg["keys"][0]["action"] = {
        "type": "command", "value": "calc.exe", "macro": []}
    cfg["keys"][3]["action"] = {
        "type": "macro", "value": "", "macro": [
            {"type": "key", "value": "ctrl+alt+t"},
            {"type": "text", "value": "SECRET_TEXT"},
        ]}
    cfg["encoder"]["actions"]["CW"] = {
        "type": "command", "value": "echo cw", "macro": []}
    return cfg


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


def _full_payload(cfg):
    """模拟前端打包后的完整配置（actions 段来自生产 build_actions_export）。"""
    return {
        "schema": 1,
        "exportedAt": "2026-12-21T10:00:00.000Z",
        "fw": {"version": "1.4.1", "chip": "ESP32", "flash": 4096},
        "pins": list(cfg["pins"]),
        "keys": [k["code"] for k in cfg["keys"][:10]],
        "enc": 2,
        "sleep": {"enabled": False, "minutes": 30},
        "layout": 1,
        "mods": [k["mods"] for k in cfg["keys"][:10]],
        "encdir": 1,
        "gesture": 0,
        "source": "device",
        "actions": host_app.build_actions_export(cfg),
    }


def test_dry_run_reuses_ws619_actions_serialization_without_side_effects(
        client, monkeypatch):
    c, path = client
    draft = _cfg()
    draft["pins"] = [13, 12, 14, 27, 32, 33, 25, 26, 4]
    before = path.read_bytes()
    events_before = len(host_app._events)
    monkeypatch.setattr(host_app.desktop, "browse",
                        lambda *a, **k: (_ for _ in ()).throw(
                            AssertionError("dry_run must not open a dialog")))
    resp = c.post("/api/actions/export/dev1",
                  json={"dry_run": True, "cfg": draft})
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["ok"] is True
    assert body["payload"] == host_app.build_actions_export(draft)
    assert set(body["payload"]) == {"schema", "exported_at", "source",
                                    "inputs", "encoder"}
    assert path.read_bytes() == before
    assert len(host_app._events) == events_before


def test_config_export_route_writes_full_json_and_never_sends_cfg(
        client, monkeypatch):
    c, path = client
    cfg = _cfg()
    host_app._config["devices"]["dev1"] = cfg
    host_app.save_config()
    before = path.read_bytes()
    payload = _full_payload(cfg)
    out = path.parent / "BindDeckLite-MyDeck-20261221T101112.json"
    seen = {}

    def _fake_browse(kind, default_name=""):
        seen["kind"] = kind
        seen["default_name"] = default_name
        return {"ok": True, "path": str(out)}

    monkeypatch.setattr(host_app.desktop, "browse", _fake_browse)
    monkeypatch.setattr(host_app.ble, "send",
                        lambda *a, **k: (_ for _ in ()).throw(
                            AssertionError("export must not send CFG/CMD")))
    resp = c.post("/api/config/export/dev1", json={
        "payload": payload,
        "suggested_name": "BindDeckLite-MyDeck-20261221T101112.json",
    })
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["ok"] is True and body["cancelled"] is False
    assert seen["kind"] == "save"
    assert seen["default_name"] == "BindDeckLite-MyDeck-20261221T101112.json"
    text = out.read_text(encoding="utf-8")
    assert '\n  "schema"' in text
    written = json.loads(text)
    assert written == payload
    # 只写导出文件：config.json 一个字节都不动（trusted 等运行状态不落进导出）。
    assert path.read_bytes() == before


def test_config_export_cancel_and_bad_payload_have_no_side_effects(
        client, monkeypatch):
    c, path = client
    host_app._config["devices"]["dev1"] = _cfg()
    before = path.read_bytes()
    monkeypatch.setattr(host_app.desktop, "browse",
                        lambda kind, default_name="": {"ok": True, "path": ""})
    resp = c.post("/api/config/export/dev1",
                  json={"payload": _full_payload(host_app._config["devices"]["dev1"]),
                        "suggested_name": "x.json"})
    assert resp.status_code == 200
    assert resp.get_json()["cancelled"] is True

    for bad in ({}, {"schema": 1}, {"schema": 1, "fw": {}},
                {"schema": 1, "fw": {}, "pins": [], "keys": [], "enc": 0,
                 "sleep": {}, "layout": 1, "mods": [], "encdir": 0,
                 "gesture": 1}):
        resp = c.post("/api/config/export/dev1", json={"payload": bad})
        assert resp.status_code == 400, bad
        assert resp.get_json()["ok"] is False
    assert path.read_bytes() == before


def test_ws619_actions_export_shape_is_unchanged():
    cfg = _cfg()
    payload = host_app.build_actions_export(copy.deepcopy(cfg))
    assert payload["schema"] == host_app.ACTIONS_EXPORT_SCHEMA == 1
    assert set(payload) == {"schema", "exported_at", "source", "inputs",
                            "encoder"}
    assert set(payload["source"]) == {"name", "chip", "layout"}
    assert all(set(i) == {"index", "code", "mods", "action"}
               for i in payload["inputs"])
    assert set(payload["encoder"]) == {"CW", "CCW"}
    assert "pins" not in payload and "sleep" not in payload
