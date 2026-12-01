"""WS-732: 「配网中」的期望离线记录必须让设备行活下来，又必须自己过期。

点「进入配网模式」后设备主动断 BLE 并停止广播，默认 5 分钟、最长 30 分钟，
比 ``ble_link.STALE_AFTER``（90 s）长得多。没有这条记录，``/api/status`` 里的
设备会消失，界面于是提示「未发现设备 / 请给设备上电」。

本文件断言的是**生产实现**：``app.device_list``、``/api/device/<id>/portal``
的真实路由、``app._link_watch_sample`` 的看门狗、以及
``ble_link.BleLinkManager._prune_stale``。没有在这里重写一份判定逻辑，所以
把硬上限删掉、把 ``sent:false`` 也记上、或者让看门狗照常弹通知，都会让这
些用例真的变红。

    cd host && python -m pytest test_portal_state.py -q
"""

import copy
import time

import pytest

import app as app_module
import ble_link
import desktop
import i18n

BASE = 1_700_000_000.0


class BleakDeviceNotFoundError(Exception):
    """Same *name* as bleak's error: ``conn_reason`` dispatches on it."""


def portal_records():
    """The in-memory record table (empty before WS-732 exists at all)."""
    return getattr(app_module, "_expected_offline", {})


def retained_rows():
    """Rows kept past the hard cap (WS-736)."""
    return getattr(app_module, "_offline_rows", {})


@pytest.fixture(autouse=True)
def _isolated_state():
    """The portal record / watchdog state are process-global; never leak them."""
    saved_config = copy.deepcopy(app_module._config)
    saved_tray = dict(desktop.STATE)
    i18n.set_lang("zh-CN")
    portal_records().clear()
    retained_rows().clear()
    app_module._link_state.clear()
    app_module._link_active_until.clear()
    app_module._link_recovered_at.clear()
    app_module._link_active_global_until = 0.0
    app_module._link_watch_quit = False
    try:
        yield
    finally:
        portal_records().clear()
        retained_rows().clear()
        app_module._link_state.clear()
        app_module._link_active_until.clear()
        app_module._link_recovered_at.clear()
        app_module._link_active_global_until = 0.0
        app_module._link_watch_quit = False
        app_module._config.clear()
        app_module._config.update(saved_config)
        desktop.STATE.update(saved_tray)
        i18n.set_lang("zh-CN")


def _archive(dev_id="d1", name="Desk"):
    """One device with a local archive, so the row's config is the archive's."""
    app_module.device_cfg(dev_id, name=name)
    app_module._config["devices"][dev_id]["name"] = name


def _no_ble(monkeypatch, devices=None):
    """No BLE stack: the manager reports exactly what the test says it does."""
    monkeypatch.setattr(app_module.ble, "devices", lambda: list(devices or []))
    monkeypatch.setattr(app_module, "save_config", lambda: True)


def _sent(monkeypatch, ok):
    monkeypatch.setattr(app_module.ble, "send", lambda dev_id, cmd: ok)
    monkeypatch.setattr(app_module, "_udp_send", lambda cmd: False)


def _age_portal(dev_id, seconds):
    """把一条配网记录整体往前拨：模拟 ``seconds`` 秒过去（不伪造时钟）。"""
    rec = portal_records()[dev_id]
    for field in ("since", "soft_until", "hard_until"):
        rec[field] -= seconds
    return rec


def test_portal_send_keeps_the_row_after_the_link_is_pruned(monkeypatch):
    """BOOT_CFG 发出去了 → 即使 ble.devices() 已经没有它，也补一行「配网中」。"""
    _no_ble(monkeypatch)
    _archive()
    _sent(monkeypatch, True)

    res = app_module.app.test_client().post("/api/device/d1/portal")

    assert res.get_json()["sent"] is True
    assert res.get_json()["expected_offline"] == "portal"
    row = next(d for d in app_module.device_list() if d["dev_id"] == "d1")
    assert row["connected"] is False
    assert row["expected_offline"] == "portal"
    assert row["expected_offline_soft"] is False
    # 配置取本机存档，不是 host 默认值（默认名是 dev_id / 默认键码 F13…）。
    assert row["name"] == "Desk"
    # 记录只在内存里，不写进 config.json。
    assert "expected_offline" not in app_module._config["devices"]["d1"]


def test_unsent_command_records_nothing(monkeypatch):
    """sent:false → 仍是原来的「未发送」，绝不出现「配网中」。"""
    _no_ble(monkeypatch)
    _archive()
    _sent(monkeypatch, False)

    body = app_module.app.test_client().post("/api/device/d1/portal").get_json()

    assert body["sent"] is False
    assert portal_records() == {}
    assert [d["dev_id"] for d in app_module.device_list()] == []


def test_reboot_is_not_an_expected_offline(monkeypatch):
    """只有 BOOT_CFG 记记录；重启 / 清配对 / 休眠都不算。"""
    _no_ble(monkeypatch)
    _archive()
    _sent(monkeypatch, True)
    client = app_module.app.test_client()

    for action in ("reboot", "clearbond"):
        client.post(f"/api/device/d1/{action}")

    assert portal_records() == {}


def test_hard_cap_keeps_the_row_as_plain_disconnected(monkeypatch):
    """超过 30 分钟：不再是「配网中」，但**这一行必须还在**（WS-736 must fix）。

    父任务验收原文：「满 30 分钟未回，Then 行保留、状态回落「未连接」、重新扫描
    可用。」旧实现在这里把行整行删掉，界面于是回到「未发现设备 / 请给设备上电」，
    与 /api/status 的空 devices 一起把用户引去查供电。
    """
    _no_ble(monkeypatch, [{"dev_id": "d1", "name": "Desk", "address": "AA:BB",
                           "connected": True, "last_error": None}])
    _archive()
    _sent(monkeypatch, True)
    assert app_module.app.test_client().post("/api/device/d1/portal").get_json()["sent"] is True
    # 设备随即断开，链路被回收：之后再没有 BLE 数据可读，只剩那条记录。
    monkeypatch.setattr(app_module.ble, "devices", lambda: [])
    _age_portal("d1", app_module.PORTAL_HARD_SECONDS + 1)

    # 设备行还在，而且是普通的「未连接」：expected_offline 为 None，
    # 配置仍取本机存档（不是 host 默认值），地址/失败原因都清空。
    # （旧实现走到这里就是空列表——界面于是回到「未发现设备」。）
    rows = app_module.device_list()
    assert [d["dev_id"] for d in rows] == ["d1"]
    row = rows[0]
    assert row["connected"] is False
    assert row["expected_offline"] is None
    assert row["expected_offline_age"] is None
    assert row["expected_offline_soft"] is False
    assert row["name"] == "Desk"
    assert row["address"] == "AA:BB", "副标题还要有地址可写，不能只剩一个名字"
    assert row["last_error"] is None
    assert "expected_offline" not in app_module._config["devices"]["d1"]

    # 判定已经结束：portal 记录没了，BLE 的 offline_guard 也必须是 False
    # （否则链路永远不被回收、按钮永远置灰、「重新扫描」不生效）。
    assert app_module.expected_offline_entry("d1") is None
    assert portal_records() == {}
    assert app_module.expected_offline_active("d1") is False
    assert "d1" in retained_rows()

    # /api/status 用的是同一份 device_list()：前端拿到的 devices 不能是空数组，
    # 否则 state.selected 被清空、主区域切默认预览。
    status = app_module.app.test_client().get("/api/status").get_json()
    assert [d["dev_id"] for d in status["devices"]] == ["d1"]
    assert status["devices"][0]["expected_offline"] is None


def test_rescan_reclaims_the_retained_row(monkeypatch):
    """硬上限之后那一行保留到用户点「重新扫描」；扫描本身失败则不清。"""
    _no_ble(monkeypatch)
    _archive()
    now = time.time()
    app_module.mark_expected_offline("d1", now=now - app_module.PORTAL_HARD_SECONDS - 1)
    assert [d["dev_id"] for d in app_module.device_list()] == ["d1"]
    client = app_module.app.test_client()

    # 适配器关着 / 扫描失败：不能因为一次失败的扫描把桌上的设备从列表里抹掉。
    monkeypatch.setattr(app_module.ble, "discover", lambda timeout=6.0: [])
    monkeypatch.setattr(app_module.ble, "last_scan",
                        {"at": time.time(), "seen": 0, "found": 0, "error": "adapter off"})
    client.get("/api/scan")
    assert [d["dev_id"] for d in app_module.device_list()] == ["d1"]

    # 扫描正常完成（没找到它）：用户已经主动重新发现，这一行回收。
    monkeypatch.setattr(app_module.ble, "last_scan",
                        {"at": time.time(), "seen": 0, "found": 0, "error": None})
    client.get("/api/scan")
    assert app_module.device_list() == []
    assert retained_rows() == {}


def test_rescan_does_not_drop_a_live_portal_record(monkeypatch):
    """配网窗口内「重新扫描」只补充其他设备，不能删掉「配网中」的那一行。"""
    _no_ble(monkeypatch)
    _archive()
    app_module.mark_expected_offline("d1")
    monkeypatch.setattr(app_module.ble, "discover", lambda timeout=6.0: [])
    monkeypatch.setattr(app_module.ble, "last_scan",
                        {"at": time.time(), "seen": 0, "found": 0, "error": None})

    app_module.app.test_client().get("/api/scan")

    row = next(d for d in app_module.device_list() if d["dev_id"] == "d1")
    assert row["expected_offline"] == "portal"


def test_reconnect_reclaims_the_retained_row(monkeypatch):
    """设备重连后，保底行交给 BLE 的那份数据，不再挂着一张「旧行」。"""
    _archive()
    now = time.time()
    app_module.mark_expected_offline("d1", now=now - app_module.PORTAL_HARD_SECONDS - 1)
    assert [d["dev_id"] for d in app_module.device_list()] == ["d1"]
    assert "d1" in retained_rows()

    _no_ble(monkeypatch, [{"dev_id": "d1", "name": "Desk", "address": "AA:BB",
                           "connected": True, "last_error": None}])
    row = next(d for d in app_module.device_list() if d["dev_id"] == "d1")

    assert row["connected"] is True
    assert row["expected_offline"] is None
    assert retained_rows() == {}


def test_soft_flag_after_five_minutes(monkeypatch):
    """5 分钟内是「通常 5 分钟恢复」，超过换「可能已在手机延长」。"""
    _no_ble(monkeypatch)
    _archive()
    now = time.time()

    app_module.mark_expected_offline("d1", now=now - 60)
    assert app_module.device_list()[0]["expected_offline_soft"] is False

    app_module.mark_expected_offline("d1", now=now - app_module.PORTAL_SOFT_SECONDS - 5)
    row = app_module.device_list()[0]
    assert row["expected_offline"] == "portal"
    assert row["expected_offline_soft"] is True


def test_link_still_up_right_after_the_command_shows_portal(monkeypatch):
    """命令发出到固件重启的约 250 ms 里，顶栏就该是「配网中」，不先闪已连接。"""
    _no_ble(monkeypatch, [{"dev_id": "d1", "name": "Desk", "address": "AA:BB",
                           "connected": True, "last_error": None}])
    _archive()
    now = time.time()
    app_module.mark_expected_offline("d1", now=now)

    row = app_module.device_list()[0]
    assert row["connected"] is False
    assert row["expected_offline"] == "portal"


def test_command_that_never_took_effect_clears_itself(monkeypatch):
    """3 秒后设备还连着 = 命令没生效：记录作废，不让界面干等 30 分钟。"""
    _no_ble(monkeypatch, [{"dev_id": "d1", "name": "Desk", "address": "AA:BB",
                           "connected": True, "last_error": None}])
    _archive()
    now = time.time()
    app_module.mark_expected_offline("d1", now=now - app_module.PORTAL_TRANSITION_SECONDS - 1)

    row = app_module.device_list()[0]
    assert row["connected"] is True
    assert row["expected_offline"] is None
    assert portal_records() == {}


def test_second_portal_request_restarts_the_window(monkeypatch):
    """同一台设备再进一次配网：以新的 since 重置，不叠加。"""
    _no_ble(monkeypatch)
    _archive()
    _sent(monkeypatch, True)
    now = time.time()
    app_module.mark_expected_offline("d1", now=now - 1700)   # 快到硬上限
    app_module.mark_expected_offline("d1", now=now)          # 重新进入配网

    rec = app_module.expected_offline_entry("d1")
    assert rec is not None
    assert rec["hard_until"] == pytest.approx(now + app_module.PORTAL_HARD_SECONDS)


def _dev(connected, dev_id="d1", name="Deck"):
    return {"dev_id": dev_id, "name": name, "address": "AA:BB",
            "connected": connected, "last_error": None}


def _watch(monkeypatch, now):
    rows, notes = [], []

    def fake_add_event(kind, text, dev="", level="info"):
        rows.append({"kind": kind, "text": str(text), "dev": dev, "level": level})

    monkeypatch.setattr(app_module, "add_event", fake_add_event)
    monkeypatch.setattr(app_module.desktop, "notify",
                        lambda title, body: notes.append((title, body)))
    app_module._config["settings"]["notify_on_disconnect"] = True
    desktop.STATE["tray_active"] = True
    desktop.STATE["window_hidden"] = True
    return rows, notes


def test_watchdog_keeps_quiet_while_the_deck_is_in_portal(monkeypatch):
    """配网中的断开是本机操作，不是掉线：写日志可以，托盘通知不行。"""
    rows, notes = _watch(monkeypatch, BASE)
    now = time.time()
    app_module.mark_expected_offline("d1", now=now)

    app_module._link_watch_sample(now=now - 120, devices=[_dev(True)])
    app_module._link_watch_sample(now=now + 1, devices=[_dev(False)])

    assert notes == []
    assert len(rows) == 1
    assert rows[0]["level"] == "warn"
    # 「本站操作触发」后缀复用了 WS-702 的既有语义。
    assert rows[0]["text"].endswith(i18n.t("log.link_active_suffix"))


def test_watchdog_says_portal_restored_instead_of_reconnected(monkeypatch):
    """设备回来了：一条「已从配网模式恢复」，不是「已重新连接」，且记录清空。"""
    rows, notes = _watch(monkeypatch, BASE)
    now = time.time()
    app_module.mark_expected_offline("d1", now=now)

    app_module._link_watch_sample(now=now - 120, devices=[_dev(True)])
    app_module._link_watch_sample(now=now + 1, devices=[_dev(False)])
    rows.clear()
    app_module._link_watch_sample(now=now + 30, devices=[_dev(True)])

    texts = [r["text"] for r in rows]
    assert texts == [i18n.t("log.portal_restored")]
    assert i18n.t("log.link_reconnected", name="Deck") not in texts
    assert notes == []
    assert portal_records() == {}


def test_prune_stale_spares_an_expected_offline_link():
    """90 秒没扫到 / 连上时，预期离线的链路与缓存地址都不能被回收。"""
    mgr = ble_link.BleLinkManager(offline_guard=lambda dev_id: dev_id == "d1")
    link = ble_link.BleLink("AA:BB", "d1", "Deck", mgr)
    link._last_seen = time.monotonic() - ble_link.STALE_AFTER - 10
    mgr._links["AA:BB"] = link
    mgr._links_by_dev["d1"] = link
    mgr._known["AA:BB"] = {"dev_id": "d1", "name": "Deck"}

    mgr._prune_stale()

    assert "AA:BB" in mgr._links
    assert "AA:BB" in mgr._known
    assert link.stopped is False

    # 记录过期（guard 返回 False）后，下一次 prune 立刻回收。
    mgr._offline_guard = lambda dev_id: False
    mgr._prune_stale()
    assert "AA:BB" not in mgr._links
    assert "AA:BB" not in mgr._known
    assert link.stopped is True


def test_link_error_is_not_logged_during_portal(monkeypatch):
    """配网期间不写红色 error 日志，但 ``last_error`` 必须留着（WS-736 should fix）。

    每次重连失败都会走 ``_note_link_error()``。顶栏正说「配网中」，日志却让用户
    去查供电，两个信号打架；退出配网后的「已从配网模式恢复」又依赖
    ``last_error`` 从有到无这条边，所以只压日志，不压状态。
    """
    diags = []
    mgr = ble_link.BleLinkManager(offline_guard=lambda dev_id: dev_id == "d1",
                                  on_diag=lambda dev_id, text, level:
                                      diags.append((level, text)))
    link = ble_link.BleLink("AA:BB", "d1", "Deck", mgr)
    err = BleakDeviceNotFoundError("device not found")

    mgr._note_link_error(link, err)
    assert diags == []
    assert link.last_error is not None
    assert link.last_error["kind"] == "BleakDeviceNotFoundError"

    # 在窗口外（或退出配网后）照旧上报一次；窗口内那次已经把这个原因记在
    # ``link.last_error`` 上，所以这里换一个原因才能看到新的日志行。
    mgr._offline_guard = lambda dev_id: False
    mgr._note_link_error(link, Exception("connect failed"))
    assert [level for level, _ in diags] == ["error"]
    assert "connect failed" in diags[0][1]

    # 恢复仍然是「失败 -> 恢复」两条，而不是只剩恢复。
    mgr._note_link_connected(link)
    assert [level for level, _ in diags] == ["error", "ok"]
    assert link.last_error is None
