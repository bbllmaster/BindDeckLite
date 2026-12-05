"""标点与符号键码组（WS-775）的上位机回归测试。

Why this file exists
--------------------
固件一直能发 0x20–0x7E 的 ASCII usage（``src/nimble_hid.cpp`` 的 ``ASCII_MAP``），
``CFG:KEYS`` 也一直接受 0..255，但上位机键码表只列了功能键 / 编辑键 / 修饰键 /
字母数字 / 媒体键，所以 ``Ctrl + [``、``Ctrl + -``、``Ctrl + /`` 这类组合根本
配不出来。WS-775 往 ``KEY_CODES`` 补了 11 个不加 Shift 的符号，并让
``/api/keycodes`` 用 additive 字段 ``punct`` 告诉前端它们的顺序。

本文件钉住四件容易静默坏掉的事：

1. 11 项都在、顺序固定（US 键盘从左到右），且**插在字母数字之后、媒体键之前**
   ——「特殊」与「不发键」必须仍居末位；
2. ``punct`` 只描述分组，``keys`` 里每一项都必须有字符 label（下拉、摘要、回读
   共用这一份），``_key_label(91) == "["``；
3. 下发未被媒体能力过滤误伤：符号码 < 256，``CFG:KEYS`` 原样发 91，相邻输入
   不串位；
4. 动作备份往返保留 code 与 label（91 不会变成 F13）。

这些测试 import 生产函数（``app.KEY_CODES`` / ``app.PUNCT_KEYS`` /
``app._key_label`` / ``app.build_actions_export`` / ``app.validate_actions_import`` /
``app.merge_actions_import`` / ``app.apply_device``），不复制键码表：把
``host/app.py`` 改坏，本文件就会失败。

Run::

    cd host && python -m pytest test_keycodes_punct.py -q
"""

import copy
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app


DEV = "t-punct"
C3_PINS = [0, 1, 2, 3, 4, 5, 6, 7, 8]

# The 11 unshifted symbols, in the order the dropdown shows them.
PUNCT = [
    ("`", 96), ("-", 45), ("=", 61),
    ("[", 91), ("]", 93), ("\\", 92),
    (";", 59), ("'", 39),
    (",", 44), (".", 46), ("/", 47),
]
PUNCT_CODES = [code for _label, code in PUNCT]


# --- 键码表 ---------------------------------------------------------------

def test_punct_entries_live_between_digits_and_media_keys():
    codes = [code for _label, code in app.KEY_CODES]
    start = codes.index(PUNCT_CODES[0])
    assert codes[start:start + len(PUNCT_CODES)] == PUNCT_CODES, \
        "11 项符号必须按文档顺序连续排列"
    assert codes[start - 1] == ord("9"), \
        "符号组要追加在字母数字之后（普通组顺序不变）"
    assert app.is_media_code(codes[start + len(PUNCT_CODES)]), \
        "符号组必须在媒体键之前，媒体段仍连续"
    assert codes[-1] == 0, "「不发键」必须仍在末尾，否则未知键码会显示成它"
    assert codes.count(0) == 1


def test_key_codes_carry_the_character_as_label():
    by_code = {code: label for label, code in app.KEY_CODES}
    for label, code in PUNCT:
        assert by_code[code] == label, "label 直接用字符本身（回读/摘要共用）"
        assert app._key_label(code) == label, "_key_label 对符号返回字符，不是数字"
    assert all(0 <= code <= 255 for code in PUNCT_CODES), \
        "符号是普通键盘 usage，不能落进媒体段"


def test_api_exposes_punct_in_order_without_disturbing_keys():
    data = app.app.test_client().get("/api/keycodes").get_json()
    assert data["punct"] == PUNCT_CODES, \
        "顺序由服务端唯一定义：前端只按这个列表分组成员"
    keys = {entry["code"]: entry["label"] for entry in data["keys"]}
    for label, code in PUNCT:
        assert keys[code] == label, "keys 数组必须自然包含这些条目"
    assert data["keys"][-1]["code"] == 0, "特殊哨兵仍在最后"


# --- 下发：符号码不被媒体能力过滤 -----------------------------------------

def _device(layout=app.LAYOUT_12KEY):
    """Register an in-memory device; never touch the real host/config.json."""
    app._config = {"devices": {}, "settings": {"actions_enabled": True}}
    app.save_config = lambda: None
    app._events.clear()
    cfg = app.new_device_cfg("C3", DEV)
    cfg["pins"] = list(C3_PINS)
    cfg["layout"] = layout
    cfg["layout_supported"] = True
    cfg["mods_supported"] = True
    app._config["devices"][DEV] = cfg
    return cfg


def _fake_send(sent, reported):
    def _send(dev_id, cmd):
        sent.append(cmd)
        if cmd.startswith("CFG:KEYS:"):
            reported["keys"] = cmd[len("CFG:KEYS:"):]
        if cmd == "CMD:GET_CFG":
            app._on_line(dev_id, "CFG_KEYS:" + reported["keys"])
            app._on_line(dev_id, "CFG_PINS:" + ",".join(str(p) for p in C3_PINS))
            app._on_line(dev_id, "CFG_ENC:0")
            app._on_line(dev_id, "CFG_SLEEP:1,5")
            app._on_line(dev_id, "CFG_TZ:")
            app._on_line(dev_id, "CFG_LAYOUT:0")
            return {"sent": True, "via": ["ble"]}
        app._on_line(dev_id, "ACK:" + cmd)
        return {"sent": True, "via": ["ble"]}

    return _send


def test_apply_sends_the_bracket_code_and_keeps_other_inputs():
    """按键 1 = `[` + Ctrl，按键 2 保持默认：CFG:KEYS 原样发 91、不串位。"""
    cfg = _device()
    cfg["keys"][0]["code"] = 91
    cfg["keys"][0]["label"] = "["
    cfg["keys"][0]["mods"] = 1                      # Ctrl

    sent = []
    reported = {"keys": ""}
    original_send = app.send
    app.send = _fake_send(sent, reported)
    try:
        result = app.apply_device(DEV)
    finally:
        app.send = original_send

    keys_line = next(c for c in sent if c.startswith("CFG:KEYS:"))
    values = keys_line[len("CFG:KEYS:"):].split(",")
    assert len(values) == 12, "12 键布局仍是 12 个值"
    assert values[0] == "91", "符号码 < 256，必须原样下发"
    assert values[1] == str(0xF1), "相邻输入不串位"
    assert "CFG:MODS:" in "\n".join(sent)
    mods_line = next(c for c in sent if c.startswith("CFG:MODS:"))
    assert mods_line[len("CFG:MODS:"):].split(",")[0] == "1", "Ctrl 修饰位随之下发"

    item = next(i for i in result["items"] if i["field"] == "keys")
    assert item["status"] == "ok", item
    assert result["media_blocked"] == [], "符号不是媒体码，不能被能力过滤"


# --- 备份往返 -------------------------------------------------------------

def test_backup_roundtrip_keeps_punct_code_and_label():
    cfg = app.new_device_cfg("ESP32-C3", "d")
    cfg["keys"][0]["code"] = 91
    cfg["keys"][0]["label"] = app._key_label(91)
    cfg["keys"][1]["code"] = 96
    cfg["keys"][1]["label"] = app._key_label(96)

    payload = app.build_actions_export(cfg)
    assert [item["code"] for item in payload["inputs"][:2]] == [91, 96]

    validated = app.validate_actions_import(copy.deepcopy(payload))
    fresh = app.new_device_cfg("ESP32-C3", "d")
    app.merge_actions_import(fresh, validated)

    assert fresh["keys"][0]["code"] == 91
    assert fresh["keys"][0]["label"] == "["
    assert fresh["keys"][1]["code"] == 96
    assert fresh["keys"][1]["label"] == "`"

    # 再导出一次：code / label 不变（不是往返一次就漂成 F13）。
    again = app.build_actions_export(fresh)
    assert [item["code"] for item in again["inputs"][:2]] == [91, 96]
    assert fresh["keys"][0]["label"] == "["
