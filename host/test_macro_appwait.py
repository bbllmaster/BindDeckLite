"""WS-827: 宏 ``appwait:<title>[:seconds]`` 回归用例。

驱动**生产**实现：``app._macro_appwait_value``（解析）、
``app.validate_actions_import``（导入闸门）、``app.run_action``（真实宏执行
器）、``app._win_window_title``（Windows 标题读取）。没有在测试里复制任何
解析或轮询逻辑 —— 改坏生产代码这些用例会变红。

覆盖四条执行路径（命中 / 超时 / 取消 / 非 Windows）、解析边界（标题带冒号、
带秒、非正整数、上限钳制、空标题）与日志级别。Windows API 通过
``_win_foreground_hwnd`` + ``_win_window_title`` 打桩，``time.sleep`` 打桩
并按真实时长扣减，因此不需要真的等 10 秒，也不依赖宿主机平台。

跑法::

    cd host && python -m pytest test_macro_appwait.py -q
"""

import os
import sys
import threading
from unittest import mock

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app as host_app


# --- helpers ---------------------------------------------------------------

class _StubKeyboard:
    """记录发送内容；宏入口需要 keyboard 非空，但不真正发键。"""

    def __init__(self):
        self.sent = []
        self.written = []
        self.released = 0

    def send(self, keys, *args, **kwargs):
        self.sent.append(str(keys))

    def write(self, text, *args, **kwargs):
        self.written.append(str(text))

    def release_all(self):
        self.released += 1


@pytest.fixture(autouse=True)
def _clean_events():
    host_app._events.clear()
    yield
    host_app._events.clear()


def _run(steps, cancel=None, sleep_side_effect=None):
    kb = _StubKeyboard()
    action = {"type": "macro", "value": "等待窗口宏", "macro": steps}
    with mock.patch.object(host_app, "_load_keyboard", return_value=kb), \
            mock.patch.object(host_app, "_paste_text", return_value=True), \
            mock.patch.object(host_app.time, "sleep") as sleep:
        if sleep_side_effect is not None:
            sleep.side_effect = sleep_side_effect
        result = host_app.run_action(action, "dev-1", cancel=cancel)
    return result, kb, sleep


def _backup(macro):
    return {
        "schema": host_app.ACTIONS_EXPORT_SCHEMA,
        "inputs": [{
            "index": 0, "code": 0, "mods": 0,
            "action": {"type": "macro", "value": "", "macro": macro},
        }],
    }


def _events(level=None, kind="action"):
    return [e for e in host_app._events
            if e["kind"] == kind and (level is None or e["level"] == level)]


def _texts(kind="action"):
    return [e["text"] for e in host_app._events if e["kind"] == kind]


# --- 常量与解析 ------------------------------------------------------------

def test_constants_match_contract():
    assert host_app.MACRO_APPWAIT_DEFAULT_SECONDS == 10
    assert host_app.MACRO_APPWAIT_MAX_SECONDS == 300
    assert host_app.MACRO_APPWAIT_POLL_MS == 150


def test_parse_plain_title_uses_default_seconds():
    assert host_app._macro_appwait_value(
        {"type": "appwait", "value": "登录"}) == ("登录", 10)


def test_parse_title_with_seconds():
    assert host_app._macro_appwait_value(
        {"type": "appwait", "value": "登录:5"}) == ("登录", 5)


def test_parse_colon_in_title_is_not_split_as_seconds():
    """``appwait:C:\\Users`` 整段都是标题，路径里的冒号不被当成超时。"""
    assert host_app._macro_appwait_value(
        {"type": "appwait", "value": "C:\\Users"}) == ("C:\\Users", 10)


def test_parse_colon_path_with_trailing_seconds():
    assert host_app._macro_appwait_value(
        {"type": "appwait", "value": "C:\\Users:7"}) == ("C:\\Users", 7)


def test_parse_non_positive_or_non_digit_tail_stays_in_title():
    for raw in ("登录:0", "登录:-5", "登录:abc", "登录:"):
        assert host_app._macro_appwait_value(
            {"type": "appwait", "value": raw}) == (raw, 10), raw


def test_parse_clamps_timeout_to_max_seconds():
    assert host_app._macro_appwait_value(
        {"type": "appwait", "value": "登录:99999"}) == ("登录", 300)


def test_parse_empty_title_is_empty():
    assert host_app._macro_appwait_value(
        {"type": "appwait", "value": ""})[0] == ""
    assert host_app._macro_appwait_value(
        {"type": "appwait", "value": "   "})[0] == ""
    assert host_app._macro_appwait_value(
        {"type": "appwait", "value": ":5"})[0] == ""


# --- 导入闸门 --------------------------------------------------------------

def test_import_rejects_empty_appwait_title():
    for raw in ("", "   ", ":5"):
        with pytest.raises(host_app.ActionsImportError) as exc:
            host_app.validate_actions_import(
                _backup([{"type": "appwait", "value": raw}]))
        assert "appwait" in str(exc.value)
        assert "缺少窗口标题" in str(exc.value)


def test_import_accepts_valid_appwait_and_keeps_legacy_steps():
    validated = host_app.validate_actions_import(_backup([
        {"type": "app", "value": "notepad"},
        {"type": "appwait", "value": "登录:5"},
        {"type": "text", "value": "hello"},
    ]))
    steps = validated["inputs"][0]["action"]["macro"]
    assert [s["type"] for s in steps] == ["app", "appwait", "text"]


# --- Windows 标题读取 ------------------------------------------------------

def test_win_window_title_reads_over_getwindowtextw():
    class _FakeUser32:
        def __init__(self):
            self.calls = []

        def GetWindowTextW(self, hwnd, buf, size):
            self.calls.append((hwnd, size))
            buf.value = "Untitled - Notepad"
            return len(buf.value)

    fake = _FakeUser32()
    with mock.patch.object(host_app, "_win32_api", return_value=(fake, None)):
        assert host_app._win_window_title(4321) == "Untitled - Notepad"
    assert fake.calls == [(4321, 512)]


def test_win_window_title_empty_without_window_or_api():
    with mock.patch.object(host_app, "_win32_api", return_value=None):
        assert host_app._win_window_title(4321) == ""
    with mock.patch.object(host_app, "_win32_api",
                           return_value=(object(), None)):
        assert host_app._win_window_title(0) == ""


# --- 执行：命中 ------------------------------------------------------------

def test_hit_logs_ok_and_continues_next_step():
    steps = [
        {"type": "appwait", "value": "Login:5"},
        {"type": "key", "value": "enter"},
    ]
    with mock.patch.object(host_app.sys, "platform", "win32"), \
            mock.patch.object(host_app, "_win_foreground_hwnd",
                              return_value=777) as hwnd, \
            mock.patch.object(host_app, "_win_window_title",
                              side_effect=["Desktop", "My LOGIN Dialog"]) as title:
        result, kb, sleep = _run(steps)

    assert result["ok"] is True
    assert kb.sent == ["enter"], "命中后后续步骤必须执行"
    assert hwnd.call_count == 2
    assert title.call_count == 2
    assert all(c.args == (777,) for c in title.call_args_list)
    ok_rows = _events(level="ok")
    assert len(ok_rows) == 1
    assert ok_rows[0]["text"] == "等待窗口「Login」出现"
    # 轮询有间隔：至少休眠过一次，且每次分片都 ≤50 ms。
    assert sleep.call_count >= 1
    assert all(c.args[0] <= 0.05 + 1e-9 for c in sleep.call_args_list)


# --- 执行：超时 ------------------------------------------------------------

def test_timeout_logs_warn_and_continues_next_step():
    steps = [
        {"type": "appwait", "value": "登录:1"},
        {"type": "key", "value": "enter"},
    ]
    with mock.patch.object(host_app.sys, "platform", "win32"), \
            mock.patch.object(host_app, "_win_foreground_hwnd",
                              return_value=1), \
            mock.patch.object(host_app, "_win_window_title",
                              return_value="无标题 - 记事本") as title:
        result, kb, sleep = _run(steps)

    assert result["ok"] is True
    assert kb.sent == ["enter"], "超时不能中断宏"
    assert title.call_count >= 2, "必须轮询多次"
    warn_rows = _events(level="warn")
    assert len(warn_rows) == 1
    assert warn_rows[0]["text"] == "等待窗口「登录」超时（1 秒）"
    assert _events(level="ok") == []
    # 取消分片 ≤50 ms，不是整段 sleep(1)。
    assert sleep.call_count >= 1
    assert all(c.args[0] <= 0.05 + 1e-9 for c in sleep.call_args_list)


def test_timeout_uses_default_ten_seconds():
    steps = [{"type": "appwait", "value": "登录"}]
    with mock.patch.object(host_app.sys, "platform", "win32"), \
            mock.patch.object(host_app, "_win_foreground_hwnd",
                              return_value=1), \
            mock.patch.object(host_app, "_win_window_title", return_value="x"):
        _result, _kb, sleep = _run(steps)
    # 10 s / 50 ms 分片 = 200 次睡眠；证明默认超时确实是 10 秒。
    assert sleep.call_count == 200
    assert sum(c.args[0] for c in sleep.call_args_list) == pytest.approx(10.0)
    assert _events(level="warn")[0]["text"] == "等待窗口「登录」超时（10 秒）"


# --- 执行：取消 ------------------------------------------------------------

def test_cancel_returns_cancelled_promptly_and_skips_next_step():
    cancel = threading.Event()
    slices = []

    def _sleep(sec):
        slices.append(sec)
        cancel.set()

    steps = [
        {"type": "appwait", "value": "登录:60"},
        {"type": "key", "value": "enter"},
    ]
    with mock.patch.object(host_app.sys, "platform", "win32"), \
            mock.patch.object(host_app, "_win_foreground_hwnd",
                              return_value=1), \
            mock.patch.object(host_app, "_win_window_title",
                              return_value="无标题 - 记事本"):
        result, kb, _sleep_mock = _run(steps, cancel=cancel,
                                       sleep_side_effect=_sleep)

    assert result["cancelled"] is True
    assert result["step"] == 1
    assert result["step_type"] == "appwait"
    assert kb.sent == [], "停止后后续步骤不能执行"
    assert slices, "取消只在分片之间生效"
    assert all(s <= 0.05 + 1e-9 for s in slices), slices
    assert _events(level="warn") == [], "取消不是超时"
    assert _events(level="ok") == []


# --- 执行：非 Windows ------------------------------------------------------

@pytest.mark.parametrize("platform", ["darwin", "linux"])
def test_non_windows_logs_note_and_continues(platform):
    steps = [
        {"type": "appwait", "value": "登录:60"},
        {"type": "key", "value": "enter"},
    ]
    with mock.patch.object(host_app.sys, "platform", platform), \
            mock.patch.object(host_app, "_win_foreground_hwnd",
                              return_value=1) as hwnd, \
            mock.patch.object(host_app, "_win_window_title",
                              return_value="登录") as title:
        result, kb, sleep = _run(steps)

    assert result["ok"] is True
    assert kb.sent == ["enter"], "非 Windows 不中断宏"
    hwnd.assert_not_called()
    title.assert_not_called()
    sleep.assert_not_called()
    notes = _events(level="note")
    assert len(notes) == 1
    assert notes[0]["text"] == "当前平台不支持窗口检测"
    assert _events(level="warn") == []
    assert _events(level="error", kind="action") == []


# --- 日志安全 --------------------------------------------------------------

def test_log_contains_only_appwait_title_not_other_step_body():
    steps = [
        {"type": "appwait", "value": "SecretLogin:1"},
        {"type": "text", "value": "hunter2"},
    ]
    with mock.patch.object(host_app.sys, "platform", "win32"), \
            mock.patch.object(host_app, "_win_foreground_hwnd",
                              return_value=1), \
            mock.patch.object(host_app, "_win_window_title", return_value="x"):
        result, _kb, _sleep = _run(steps)

    assert result["ok"] is True
    joined = " ".join(_texts())
    assert "SecretLogin" in joined
    assert "hunter2" not in joined
