"""按键自检（WS-782）的后端回归测试。

Why this file exists
--------------------
按键页的自检条只能来自 ``/api/status`` 的 ``press_stats``，而这个字段只有一
个来源：``_on_line`` 的 ``BTN:`` 分支。改动最容易坏在这三处，本文件逐条钉住：

1. 合法下标逐行累加 —— 1 秒内连按 3 颗必须记成 3 次，不能被单槽位
   ``last_press`` 覆盖掉；
2. 畸形行（``BTN:`` / ``BTN:id:abc`` / ``BTN:id:12``）只写日志，**不能落到
   0 号键** —— 旧解析在缺第三段时默认 0，会点亮并执行第 1 颗键；
3. 字段 additive：``last_press`` 语义不变，计数不写 ``config.json``、
   不参与保存。

测试 import 生产函数（``app._on_line`` / ``app._parse_btn_index`` /
``app.api_status``），不复制行解析或计数逻辑：把 ``host/app.py`` 里的实现改
坏，本文件就会失败。

修复前 ``press_stats`` 字段不存在、``_press_stats`` 未定义，本文件全部失败；
修复后全部通过。

Run::

    cd host && python -m pytest test_press_stats.py -q
"""

import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app


DEV = "t-key-self"


@pytest.fixture(autouse=True)
def _isolated_stats():
    """每个用例一张干净的计数表，且绝不写真实 config.json。"""
    original_save = app.save_config
    original_cfg = app._config
    calls = []

    def _save():
        calls.append(1)

    app._config = {"devices": {}, "settings": {"actions_enabled": False}}
    app.save_config = _save
    app._press_stats.clear()
    app._last_press.clear()
    try:
        yield calls
    finally:
        app._press_stats.clear()
        app._last_press.clear()
        app._config = original_cfg
        app.save_config = original_save


def _status():
    return app.app.test_client().get("/api/status").get_json()


def _press(idx, dev=DEV):
    app._on_line(dev, f"BTN:{dev}:{idx}")


def test_presses_accumulate_per_input():
    _press(0)
    _press(0)
    _press(3)

    stats = _status()["press_stats"][DEV]
    assert stats["counts"] == {"0": 2, "3": 1}
    assert stats["total"] == 3
    assert stats["last_index"] == 3
    assert isinstance(stats["age"], (int, float))
    assert 0 <= stats["age"] < 5


def test_three_keys_within_one_second_count_as_three():
    # 父任务验收第一条：1 秒内依次按 1、2、3 号键，计数必须是 3；
    # 单槽位的 last_press 只会留下最后一颗，旧行为下这里最多 1。
    _press(0)
    _press(1)
    _press(2)

    stats = _status()["press_stats"][DEV]
    assert stats["counts"] == {"0": 1, "1": 1, "2": 1}
    assert stats["total"] == 3
    assert stats["last_index"] == 2


def test_valid_index_eleven_is_counted():
    # 12 键布局的最后一个输入（原 A/B 相之一）不能因为 >=10 就被丢掉。
    for idx in range(12):
        _press(idx)

    stats = _status()["press_stats"][DEV]
    assert stats["total"] == 12
    assert stats["counts"]["11"] == 1
    assert stats["last_index"] == 11


@pytest.mark.parametrize(
    "line",
    [
        "BTN:",
        "BTN::",
        f"BTN:{DEV}",
        "BTN::x",
        f"BTN:{DEV}:abc",
        f"BTN:{DEV}:-1",
        f"BTN:{DEV}:12",
        f"BTN:{DEV}:",
        f"BTN:{DEV}:1_0",
        f"BTN:{DEV}:１２",  # 全角 12：不是 ASCII 数字
        "BTN:dev:²",  # isdigit() 为真但 int() 会抛，必须安全返回 -1
        f"BTN:{DEV}:999",
        "BTN:D1:" + "9" * 5000,      # WS-786: 超过 CPython int() 4300 位上限
    ],
)
def test_malformed_btn_never_lands_on_key_zero(line):
    app._events.clear()
    app._on_line(DEV, line)

    # 计数表里不能出现这台设备（一次合法按键都没有）。
    assert _status()["press_stats"].get(DEV) is None
    # 也不能点亮第 1 颗键：last_press 的 shape 不变，下标是 -1（不匹配任何行）。
    assert app._last_press[DEV][0] == -1
    # WS-786: 畸形行不该再写一条 info 级「按键 0」事件误导日志。
    assert not [e for e in app._events if e["kind"] == "key"], app._events


def test_parse_btn_index_rejects_oversized_digits_without_value_error():
    """WS-786: >4300 位 ASCII 数字曾经让 int(raw) 抛 ValueError。"""
    assert app._parse_btn_index("BTN:D1:" + "9" * 5000) == -1
    assert app._parse_btn_index("BTN:D1:" + "0" * 4301) == -1
    assert app._parse_btn_index("BTN:D1:00") == 0       # 两位以内仍按十进制解析


def test_parse_btn_index_accepts_only_plain_decimal_in_range():
    assert app._parse_btn_index(f"BTN:{DEV}:0") == 0
    assert app._parse_btn_index(f"BTN:{DEV}:9") == 9
    assert app._parse_btn_index(f"BTN:{DEV}:11") == 11
    assert app._parse_btn_index(f"BTN:{DEV}: 3 ") == 3
    for bad in ("BTN:", f"BTN:{DEV}", f"BTN:{DEV}:", f"BTN:{DEV}:x",
                f"BTN:{DEV}:12", f"BTN:{DEV}:-1", "BTN:dev:²"):
        assert app._parse_btn_index(bad) == -1


def test_field_shape_marks_devices_without_presses():
    app._config["devices"]["never-pressed"] = {"keys": []}
    snapshot = app._press_stats_snapshot()
    entry = snapshot["never-pressed"]
    assert entry["counts"] == {}
    assert entry["total"] == 0
    assert entry["last_index"] is None
    assert entry["age"] is None


def test_field_is_additive_and_last_press_unchanged():
    payload = _status()
    assert "press_stats" in payload
    assert payload["press_stats"] == {}
    _press(4)
    payload = _status()
    # 旧字段照旧：shape 是 {index, age}，0.9 s 闪烁依赖它。
    assert payload["last_press"][DEV]["index"] == 4
    assert isinstance(payload["last_press"][DEV]["age"], (int, float))
    assert "encoder_stats" in payload


def test_devices_do_not_share_counts():
    _press(0, "devA")
    _press(1, "devB")
    _press(1, "devB")

    stats = _status()["press_stats"]
    assert stats["devA"]["counts"] == {"0": 1}
    assert stats["devB"]["counts"] == {"1": 2}
    assert stats["devA"]["total"] == 1
    assert stats["devB"]["total"] == 2


def test_clearbond_reclaims_press_stats_and_last_press(monkeypatch, _isolated_stats):
    """WS-786: 换绑路径顺带清理 _press_stats 空条目，与 _last_press 同步。"""
    monkeypatch.setattr(app, "send",
                        lambda dev_id, cmd: {"sent": True, "via": ["ble"]})
    _press(2)
    assert DEV in app._press_stats and DEV in app._last_press

    resp = app.app.test_client().post(f"/api/device/{DEV}/clearbond")
    assert resp.status_code == 200

    assert DEV not in app._press_stats
    assert DEV not in app._last_press
    assert DEV not in _status()["press_stats"]
    assert _isolated_stats == [], "清理内存态不能写 config.json"


def test_counting_never_writes_config_json(tmp_path, monkeypatch, _isolated_stats):
    path = tmp_path / "config.json"
    payload = b'{"devices": {}, "settings": {}}\n'
    path.write_bytes(payload)
    monkeypatch.setattr(app, "CONFIG_PATH", str(path))

    _press(0)
    _press(7)
    _status()

    # 计数是视图数据：不落盘、不标脏、不进备份。
    assert _isolated_stats == []
    assert path.read_bytes() == payload
