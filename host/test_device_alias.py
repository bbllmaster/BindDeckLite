"""WS-740 设备别名的后端回归。

别名（``devices.<id>.alias``）只是本机的**显示名**：BLE 名 ``name`` 仍然是
排障用的真值，别名不进固件、不进动作备份。这里钉住五条容易坏掉的规则：

1. 保存后 ``config.json``、``/api/config``、``/api/status`` 都能读到，且
   ``name`` 一个字节都没变；
2. 清空（含纯空白）是**删键**，不是存空串；
3. 超过 24 个 Unicode 字符被拒绝，且拒绝请求不写盘（文件字节不变）；
4. ``device_cfg()`` 刷新 BLE 名时**不得**覆盖 ``alias``；
5. 旧 ``config.json`` 没有 ``alias`` 时，浏览 ``/api/status`` 不改写文件。

全部断言都打在生产实现上（``api_device_alias`` / ``device_cfg`` /
``device_alias`` / ``/api/status``），没有在测试里复制校验或合并逻辑。

修复前：``/api/device/<id>/alias`` 不存在，请求落进 catch-all 的
``unknown action`` 404，``/api/status`` 设备对象也没有 ``alias`` 字段，
本文件全部失败。

Run::

    cd host && python -m pytest test_device_alias.py -q
"""

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app


DEV = "AA:BB:CC:DD:EE:01"
BLE_NAME = "BindDeckLite-A1B2"
ALIAS = "书桌"


@pytest.fixture
def cfgfile(tmp_path, monkeypatch):
    """Point ``CONFIG_PATH`` at a tmp file and start from an empty archive."""
    path = tmp_path / "config.json"
    monkeypatch.setattr(app, "CONFIG_PATH", str(path))
    app._config = {"devices": {}, "settings": {"actions_enabled": True}}
    app._events.clear()
    app._read_status.clear()
    app._bond_queried.clear()
    with app._lock:
        app._expected_offline.clear()
        app._offline_rows.clear()
    assert app.save_config.__module__ == app.__name__, (
        "app.save_config is a stub leaked by an earlier test module"
    )
    return path


@pytest.fixture
def sent(monkeypatch):
    """Record every ``send()`` so a rename can be proven not to touch the deck."""
    calls = []

    def fake_send(dev_id, cmd):
        calls.append((dev_id, cmd))
        return {"sent": False, "via": []}

    monkeypatch.setattr(app, "send", fake_send)
    return calls


@pytest.fixture
def client(cfgfile, sent, monkeypatch):
    """Flask client with one connected deck in the BLE snapshot."""
    monkeypatch.setattr(app.ble, "devices", lambda: [
        {"dev_id": DEV, "name": BLE_NAME, "address": "AA:BB:CC:DD:EE:01",
         "connected": True, "last_error": None},
    ])
    return app.app.test_client()


def _on_disk(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _alias_in_cfg(cfg):
    """``config.json`` 里是否还留着 alias 键（清空必须删键）。"""
    return "alias" in cfg


def _status_row(client):
    body = client.get("/api/status").get_json()
    return next(d for d in body["devices"] if d["dev_id"] == DEV)


# --- 1. 读写往返 ---------------------------------------------------------

def test_rename_roundtrip_reaches_archive_config_and_status(client, cfgfile, sent):
    # 真实顺序：设备先在侧栏出现（/api/status 建档并写入 BLE 名），
    # 用户才能在设备页 hero 上改名。
    assert _status_row(client)["name"] == BLE_NAME
    sent_before = list(sent)

    r = client.post("/api/device/%s/alias" % DEV, json={"alias": "  %s  " % ALIAS})
    assert r.status_code == 200
    assert r.get_json() == {"ok": True, "alias": ALIAS}

    cfg = _on_disk(cfgfile)["devices"][DEV]
    assert cfg["alias"] == ALIAS
    # 别名只影响显示，BLE 名（name）保持原样。
    assert cfg["name"] == BLE_NAME

    assert client.get("/api/config/%s" % DEV).get_json()["alias"] == ALIAS

    row = _status_row(client)
    assert row["alias"] == ALIAS
    assert row["name"] == BLE_NAME

    # 改名只写本机存档，一条 CFG:/CMD: 都不发（状态轮询自己的 GET_BOND 不算）。
    assert sent == sent_before


def test_alias_boundary_is_24_unicode_characters(client, cfgfile):
    r = client.post("/api/device/%s/alias" % DEV, json={"alias": "书" * 24})
    assert r.status_code == 200
    assert _on_disk(cfgfile)["devices"][DEV]["alias"] == "书" * 24

    # emoji 也按字符计，不是按 UTF-8 字节。
    r = client.post("/api/device/%s/alias" % DEV, json={"alias": "😀" * 24})
    assert r.status_code == 200


# --- 2. 清空 = 删键 ------------------------------------------------------

def test_clear_and_whitespace_remove_the_key(client, cfgfile):
    client.post("/api/device/%s/alias" % DEV, json={"alias": ALIAS})
    assert "alias" in _on_disk(cfgfile)["devices"][DEV]

    r = client.post("/api/device/%s/alias" % DEV, json={"alias": "   "})
    assert r.status_code == 200
    assert r.get_json() == {"ok": True, "alias": ""}
    assert not _alias_in_cfg(_on_disk(cfgfile)["devices"][DEV])

    r = client.post("/api/device/%s/alias" % DEV, json={"alias": ""})
    assert r.status_code == 200
    assert not _alias_in_cfg(_on_disk(cfgfile)["devices"][DEV])


# --- 3. 过长拒绝且不写盘 ------------------------------------------------

def test_too_long_is_rejected_without_writing(client, cfgfile):
    # 先建出存档作为基线：拒绝请求必须让文件字节保持不变。
    client.get("/api/config/%s" % DEV)
    before = cfgfile.read_bytes()

    r = client.post("/api/device/%s/alias" % DEV, json={"alias": "书" * 25})
    assert r.status_code == 400
    body = r.get_json()
    assert body["ok"] is False
    assert "24" in body["error"]
    assert body["code"] == "error.alias_too_long"

    assert cfgfile.read_bytes() == before
    assert app.device_alias(DEV) == ""


# --- 4. device_cfg() 不覆盖 alias --------------------------------------

def test_device_cfg_refreshes_name_but_keeps_alias(client):
    client.post("/api/device/%s/alias" % DEV, json={"alias": ALIAS})

    cfg = app.device_cfg(DEV, chip="C3", name="BindDeckLite-ZZZZ")
    assert cfg["alias"] == ALIAS
    assert cfg["name"] == "BindDeckLite-ZZZZ"
    assert cfg["chip"] == "C3"


# --- 5. 旧 config 不改写 ------------------------------------------------

def test_legacy_config_without_alias_is_not_rewritten(monkeypatch, cfgfile):
    legacy_cfg = app.new_device_cfg("ESP32", BLE_NAME)
    path = cfgfile
    path.write_text(json.dumps({
        "devices": {DEV: legacy_cfg},
        "settings": {"actions_enabled": True},
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    before = path.read_bytes()

    app.load_config()
    monkeypatch.setattr(app.ble, "devices", lambda: [
        {"dev_id": DEV, "name": BLE_NAME, "address": "AA", "connected": False,
         "last_error": None},
    ])
    row = _status_row(app.app.test_client())

    assert row["alias"] == ""
    assert row["name"] == BLE_NAME
    assert path.read_bytes() == before, "浏览状态不应改写旧 config.json"


# --- 写盘失败：内存与文件都保留旧值 ------------------------------------

def test_write_failure_keeps_the_old_alias(client, cfgfile, monkeypatch):
    client.post("/api/device/%s/alias" % DEV, json={"alias": ALIAS})
    before = cfgfile.read_bytes()

    monkeypatch.setattr(app, "save_config", lambda: False)
    r = client.post("/api/device/%s/alias" % DEV, json={"alias": "客厅"})

    assert r.status_code == 500
    body = r.get_json()
    assert body["ok"] is False
    assert body["code"] == "error.alias_save_failed"
    # 内存回滚：下一次读取仍是旧别名，不会把失败的那次当成生效。
    assert app.device_alias(DEV) == ALIAS
    assert cfgfile.read_bytes() == before


# --- 非字符串 alias 直接 400（WS-744 nit）-------------------------------

def test_non_string_alias_is_rejected_and_not_written(client, cfgfile):
    # 先建出存档作为基线：拒绝请求必须让文件字节保持不变。
    client.get("/api/config/%s" % DEV)
    before = cfgfile.read_bytes()

    for raw in (True, 12345, None, ["书桌"]):
        r = client.post("/api/device/%s/alias" % DEV, json={"alias": raw})
        assert r.status_code == 400, raw
        body = r.get_json()
        assert body["ok"] is False
        assert body["code"] == "error.alias_invalid"

    # 没有把 true 强转成 "True" 写进存档。
    assert cfgfile.read_bytes() == before
    assert app.device_alias(DEV) == ""


def test_blank_body_still_clears_the_alias(client, cfgfile):
    # 空 body / 缺字段是「清空」，不是 400：只有显式给了非字符串才拒绝。
    client.post("/api/device/%s/alias" % DEV, json={"alias": ALIAS})
    r = client.post("/api/device/%s/alias" % DEV, json={})
    assert r.status_code == 200
    assert r.get_json() == {"ok": True, "alias": ""}
    assert not _alias_in_cfg(_on_disk(cfgfile)["devices"][DEV])
