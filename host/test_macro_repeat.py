"""WS-799: 宏的 ``repeat`` / ``loop`` 执行与导入校验回归用例。

这些用例驱动**生产**实现：``app.run_action``（真实的宏执行器）、
``app.validate_actions_import``（真实的导入校验）、``app.macro_summary``
（真实的日志摘要），不在这里复制一份循环逻辑 —— 把生产代码改坏（去掉
wait 闸门、去掉步数 / 墙钟上限、停止时不 releaseAll）这里就会变红。

两条硬约束是本文件的核心：

* ``loop`` 的循环体必须带 ≥50 ms 的 ``wait``，否则整份导入被拒 —— 这是
  「每秒上千次点击」的闸门；执行器自己也要再挡一次（``POST /api/config``
  原样收下 ``keys``、编辑器自动保存不看红字 lint，导入根本不是唯一入口）；
* 循环运行时有步数与墙钟双重上限，停止 / 异常退出必须清理按键，不留按下
  的键（真实 ``keyboard`` 没有 ``release_all``，靠逐个 ``release``）。

跑法::

    cd host && python -m pytest test_macro_repeat.py -q
"""

import os
import sys
import threading
import time
from unittest import mock

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app as host_app


# --- helpers ---------------------------------------------------------------

class _StubKeyboard:
    """记录发送内容；``release_all`` 计数用于断言停止路径的清理。"""

    def __init__(self, on_send=None):
        self.sent = []
        self.written = []
        self.released = 0
        self._on_send = on_send

    def send(self, keys, *args, **kwargs):
        self.sent.append(str(keys))
        if self._on_send is not None:
            self._on_send(self)

    def write(self, text, *args, **kwargs):
        self.written.append(str(text))

    def release_all(self):
        self.released += 1


@pytest.fixture(autouse=True)
def _clean_events():
    host_app._events.clear()
    yield
    host_app._events.clear()


def _run(steps, kb=None, cancel=None):
    """通过生产 ``run_action`` 执行一个宏；机器侧全部打桩。"""
    kb = kb or _StubKeyboard()
    action = {"type": "macro", "value": "宏", "macro": steps}
    with mock.patch.object(host_app, "_load_keyboard", return_value=kb):
        with mock.patch.object(host_app, "_paste_text", return_value=True):
            with mock.patch.object(host_app, "_open_target"):
                with mock.patch.object(host_app.subprocess, "Popen"):
                    result = host_app.run_action(action, "dev-1", cancel=cancel)
    return result, kb


def _backup(macro):
    """一份最小可导入的动作备份，宏挂在第 1 个输入上。"""
    return {
        "schema": host_app.ACTIONS_EXPORT_SCHEMA,
        "inputs": [{
            "index": 0, "code": 0, "mods": 0,
            "action": {"type": "macro", "value": "", "macro": macro},
        }],
    }


def _rejects(macro):
    """导入必须整份拒绝，返回错误文案（断言用）。"""
    with pytest.raises(host_app.ActionsImportError) as exc:
        host_app.validate_actions_import(_backup(macro))
    return str(exc.value)


# --- repeat ----------------------------------------------------------------

def test_repeat_runs_the_next_step_n_times():
    """``repeat:3`` + ``key:click`` → 点击 3 次，其余步骤不受影响。"""
    result, kb = _run([
        {"type": "repeat", "value": "3"},
        {"type": "key", "value": "click"},
        {"type": "key", "value": "enter"},
    ])

    assert result["ok"] is True, result
    assert kb.sent == ["click", "click", "click", "enter"], kb.sent


def test_repeat_ten_times_of_text():
    """``repeat:10`` + ``text:hello`` → 输入 10 次（父任务验收项）。"""
    result, kb = _run([
        {"type": "repeat", "value": 10},          # int 也接受：手写配置常见
        {"type": "text", "value": "hello"},
    ])

    assert result["ok"] is True, result
    assert kb.written == ["hello"] * 10, kb.written


def test_repeat_does_not_repeat_the_following_following_step():
    """语义是「只作用于紧随其后的一步」，不是「包裹后面所有步骤」。"""
    result, kb = _run([
        {"type": "repeat", "value": "2"},
        {"type": "key", "value": "a"},
        {"type": "key", "value": "b"},
    ])

    assert result["ok"] is True, result
    assert kb.sent == ["a", "a", "b"], kb.sent


def test_repeat_count_is_clamped_for_a_hand_edited_config():
    """绕过导入（手改 config.json）的超大次数在执行器里被夹到上限。"""
    with mock.patch.object(host_app, "MACRO_REPEAT_MAX", 5):
        result, kb = _run([
            {"type": "repeat", "value": "999999"},
            {"type": "key", "value": "a"},
        ])

    assert result["ok"] is True, result
    assert kb.sent == ["a"] * 5, kb.sent


@pytest.mark.parametrize("value", ["", "abc", "1.5", "-2", "0", None])
def test_invalid_repeat_value_sends_once_not_max(value):
    """非法次数只能退化成 1 次，绝不能放大成上限 1000 次连点。

    ``POST /api/config`` 原样收下宏，编辑器清空 number 输入得到 ``""``；
    旧实现在 ``count is None`` 时取 ``MACRO_REPEAT_MAX``，用户看到红字校验
    却在按键时被连发 1000 次。
    """
    step = {"type": "repeat"} if value is None else {"type": "repeat", "value": value}
    result, kb = _run([step, {"type": "key", "value": "a"}])

    assert result["ok"] is True, result
    assert kb.sent == ["a"], kb.sent


# --- loop: the runtime bounds ---------------------------------------------

def test_loop_stops_at_the_step_limit_and_warns():
    """步数上限先到：循环自动停、记一条 warn、宏仍算成功。"""
    with mock.patch.object(host_app, "MACRO_LOOP_MAX_STEPS", 3):
        with mock.patch.object(host_app, "MACRO_LOOP_MAX_SECONDS", 30):
            result, kb = _run([
                {"type": "loop"},
                {"type": "key", "value": "space"},
                {"type": "delay", "value": 50},
            ])

    assert result["ok"] is True, result
    assert result.get("loop_capped") is True, result
    assert kb.sent == ["space", "space", "space"], kb.sent
    assert kb.released >= 1, "自动停止同样要清理按键"
    warns = [e for e in host_app._events if e["level"] == "warn"]
    assert warns, "到限必须记一条 warn"
    assert "1000" in warns[0]["text"] or "3" in warns[0]["text"], warns[0]["text"]


def test_loop_stops_at_the_wall_clock_limit():
    """墙钟上限先到：即使步数上限还远，也会在 ~1 个 wait 周期内停。"""
    with mock.patch.object(host_app, "MACRO_LOOP_MAX_STEPS", 100000):
        with mock.patch.object(host_app, "MACRO_LOOP_MAX_SECONDS", 0.15):
            started = time.monotonic()
            result, kb = _run([
                {"type": "loop"},
                {"type": "key", "value": "space"},
                {"type": "delay", "value": 50},
            ])
            elapsed = time.monotonic() - started

    assert result["ok"] is True, result
    assert result.get("loop_capped") is True, result
    assert elapsed < 3, f"墙钟上限没生效，跑了 {elapsed:.2f}s"
    assert 2 <= len(kb.sent) <= 6, kb.sent
    assert [e for e in host_app._events if e["level"] == "warn"]


def test_loop_body_is_step_plus_pacing_delay():
    """``loop / key:space / wait:500`` 每轮 = 一次空格 + 500 ms 等待。"""
    with mock.patch.object(host_app, "MACRO_LOOP_MAX_STEPS", 2):
        result, kb = _run([
            {"type": "loop"},
            {"type": "key", "value": "space"},
            {"type": "delay", "value": 500},
        ])

    assert result["ok"] is True, result
    assert kb.sent == ["space", "space"], kb.sent


# --- loop: the runtime gate (no import involved) --------------------------
#
# 导入校验不是唯一入口：``POST /api/config`` 把 ``keys`` 原样收下，宏编辑器
# 的自动保存也不看红字 lint。执行器必须自己再挡一次，否则「每秒上千次点击」
# 只要一条没走导入的配置就能复现。

def test_loop_without_wait_is_refused_by_the_runner():
    """未经导入的 ``loop`` + ``key:click``：一次都不许发。"""
    result, kb = _run([
        {"type": "loop"},
        {"type": "key", "value": "click"},
    ])

    assert result["ok"] is False, result
    assert kb.sent == [], kb.sent
    assert "50" in result["error"], result
    warns = [e for e in host_app._events if e["level"] == "warn"]
    assert warns, "运行时拒绝必须记一条 warn"
    assert "50" in " ".join(e["text"] for e in warns), warns


def test_loop_with_short_wait_is_refused_by_the_runner():
    """10 ms 的等待同样挡在执行器入口，不自动抬高。"""
    result, kb = _run([
        {"type": "loop"},
        {"type": "key", "value": "click"},
        {"type": "delay", "value": 10},
    ])

    assert result["ok"] is False, result
    assert kb.sent == [], kb.sent
    assert "50" in result["error"], result


def test_loop_with_a_delay_body_still_runs_from_the_runner():
    """纯计时器循环（循环体就是 wait）是安全的，执行器照常跑。"""
    with mock.patch.object(host_app, "MACRO_LOOP_MAX_STEPS", 2):
        result, kb = _run([
            {"type": "loop"},
            {"type": "delay", "value": 50},
        ])

    assert result["ok"] is True, result
    assert kb.sent == [], kb.sent


# --- loop: stop / cleanup --------------------------------------------------

def test_stop_during_loop_is_prompt_and_releases_keys():
    """循环中停止：立即退出（1 个 wait 周期内）、结果 cancelled、清理按键。"""
    cancel = threading.Event()
    kb = _StubKeyboard(on_send=lambda _kb: cancel.set())

    with mock.patch.object(host_app, "MACRO_LOOP_MAX_STEPS", 100000):
        started = time.monotonic()
        result, kb = _run([
            {"type": "loop"},
            {"type": "key", "value": "click"},
            {"type": "delay", "value": 50},
        ], kb=kb, cancel=cancel)
        elapsed = time.monotonic() - started

    assert result["cancelled"] is True, result
    assert elapsed < 2, f"停止没有在 1 个 wait 周期内生效：{elapsed:.2f}s"
    assert len(kb.sent) == 1, kb.sent
    assert kb.released >= 1, "停止路径必须 release_all，不能留下按住的键"


def test_exception_mid_macro_releases_keys():
    """执行器异常退出也必须清理按键（不能带着按下的 Ctrl 退出）。"""
    class _Boom(_StubKeyboard):
        def send(self, keys, *args, **kwargs):
            raise RuntimeError("boom")

    kb = _Boom()
    result, _ = _run([{"type": "key", "value": "ctrl"}], kb=kb)

    assert result["ok"] is False, result
    assert kb.released >= 1, "异常路径必须 release_all"


class _RealKeyboardShim:
    """生产 ``keyboard`` 模块的形状：没有 ``release_all``，只有 ``release``。

    ``_StubKeyboard.release_all`` 是测试桩独有的钩子，真实停止路径走的是
    「逐个 release 修饰键」的回退分支；这个桩专门覆盖那条分支。
    """

    def __init__(self, on_send=None):
        self.sent = []
        self.released = []
        self._on_send = on_send

    def send(self, keys, *args, **kwargs):
        self.sent.append(str(keys))
        if self._on_send is not None:
            self._on_send(self)

    def write(self, text, *args, **kwargs):
        pass

    def release(self, key):
        self.released.append(str(key))


def test_stop_during_loop_releases_every_held_key_without_release_all():
    """真实 ``keyboard`` 没有 ``release_all``：停止时逐个 release 修饰键。"""
    cancel = threading.Event()
    kb = _RealKeyboardShim(on_send=lambda _kb: cancel.set())

    with mock.patch.object(host_app, "MACRO_LOOP_MAX_STEPS", 100000):
        result, kb = _run([
            {"type": "loop"},
            {"type": "key", "value": "click"},
            {"type": "delay", "value": 50},
        ], kb=kb, cancel=cancel)

    assert result["cancelled"] is True, result
    assert sorted(kb.released) == sorted(host_app.MACRO_HELD_KEYS), kb.released


# --- import validation: the hard gates ------------------------------------

def test_loop_without_wait_is_rejected():
    """``loop`` + ``key:click``（无 wait）整份拒绝 —— 本单最重要的闸门。"""
    message = _rejects([
        {"type": "loop"},
        {"type": "key", "value": "click"},
    ])
    assert "50" in message, message
    assert "等待" in message, message


def test_loop_with_short_wait_is_rejected():
    """wait < 50 ms 同样拒绝：50 ms 是硬下限，不自动抬高。"""
    message = _rejects([
        {"type": "loop"},
        {"type": "key", "value": "click"},
        {"type": "delay", "value": 10},
    ])
    assert "50" in message, message


def test_loop_with_a_delay_body_is_accepted():
    """循环体本身就是 wait（纯计时器）是安全的，允许。"""
    host_app.validate_actions_import(_backup([
        {"type": "loop"},
        {"type": "delay", "value": 100},
    ]))


def test_loop_with_key_and_wait_is_accepted():
    """父任务验收的形态：loop + key:space + wait:500。"""
    host_app.validate_actions_import(_backup([
        {"type": "loop"},
        {"type": "key", "value": "space"},
        {"type": "delay", "value": 500},
    ]))


@pytest.mark.parametrize("value", ["0", "-1", "abc", "", "1001", "1.5"])
def test_repeat_value_must_be_a_positive_int_within_max(value):
    message = _rejects([
        {"type": "repeat", "value": value},
        {"type": "key", "value": "click"},
    ])
    assert "重复次数" in message, message


def test_repeat_at_the_end_is_rejected():
    message = _rejects([{"type": "repeat", "value": "3"}])
    assert "没有步骤可重复" in message, message


def test_loop_at_the_end_is_rejected():
    message = _rejects([{"type": "loop"}])
    assert "没有步骤可循环" in message, message


@pytest.mark.parametrize("macro", [
    [{"type": "repeat", "value": "2"}, {"type": "repeat", "value": "2"},
     {"type": "key", "value": "a"}],
    [{"type": "repeat", "value": "2"}, {"type": "loop"},
     {"type": "delay", "value": 100}],
    [{"type": "loop"}, {"type": "repeat", "value": "2"},
     {"type": "key", "value": "a"}],
    [{"type": "loop"}, {"type": "loop"}, {"type": "delay", "value": 100}],
])
def test_nesting_is_rejected(macro):
    message = _rejects(macro)
    assert "嵌套" in message, message


def test_total_send_budget_is_enforced():
    """最坏情况发送次数超过 5000 → 导入拒绝（而不是运行时截断）。"""
    macro = []
    for _ in range(6):
        macro += [{"type": "repeat", "value": "1000"},
                  {"type": "key", "value": "a"}]
    message = _rejects(macro)
    assert str(host_app.MACRO_TOTAL_SEND_BUDGET) in message, message


def test_old_macro_without_flow_steps_is_untouched():
    """旧宏（只有 7 种步骤）导入 / 执行行为与今天完全一致。"""
    host_app.validate_actions_import(_backup([
        {"type": "key", "value": "ctrl+alt+t"},
        {"type": "text", "value": "hello"},
        {"type": "delay", "value": 100},
        {"type": "paste", "value": "pw"},
        {"type": "url", "value": "https://example.com"},
        {"type": "browser", "value": "default"},
        {"type": "app", "value": "notepad.exe"},
    ]))


def test_old_macro_over_the_send_budget_still_imports():
    """预算只针对 ``repeat`` / ``loop``：纯旧步骤多长都不该被拒。

    旧宏里「一步 = 一次发送」是既有行为，把 5001 个 ``key`` 判成超预算就是
    给老用户凭空加了一道今天没有的闸门。
    """
    macro = [{"type": "key", "value": "a"}] * (host_app.MACRO_TOTAL_SEND_BUDGET + 1)

    host_app.validate_actions_import(_backup(macro))


# --- summary / redaction ---------------------------------------------------

def test_summary_shows_repeat_and_loop_without_the_body():
    summary = host_app.macro_summary({"type": "macro", "value": "", "macro": [
        {"type": "repeat", "value": "3"},
        {"type": "key", "value": "click"},
        {"type": "loop"},
        {"type": "text", "value": "hunter2"},
        {"type": "delay", "value": 500},
    ]})

    assert "重复 ×3" in summary, summary
    assert "循环" in summary, summary
    assert "hunter2" not in summary, "循环体正文绝不能进日志"


def test_text_inside_a_loop_stays_redacted_in_the_log():
    """循环里的 text: 仍按既有规则脱敏：日志只有字符数。"""
    # 2 步就够验证脱敏；不 patch 会跑满 30 s 墙钟上限。
    with mock.patch.object(host_app, "MACRO_LOOP_MAX_STEPS", 2):
        result, _ = _run([
            {"type": "loop"},
            {"type": "text", "value": "hunter2"},
            {"type": "delay", "value": 50},
        ])
    host_app._record_action_result("dev-1", 0,
                                   {"type": "macro", "value": "",
                                    "macro": [{"type": "loop"},
                                              {"type": "text", "value": "hunter2"},
                                              {"type": "delay", "value": 50}]},
                                   result)

    text = " ".join(e["text"] for e in host_app._events)
    assert "hunter2" not in text, text
    assert "text(7 字符)" in text, text
