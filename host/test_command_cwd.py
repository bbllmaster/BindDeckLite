"""WS-720: ``command`` actions can run inside an optional working directory.

Every assertion drives the production functions (``run_action`` /
``_clean_action`` / ``_validate_action`` / ``build_actions_export`` /
``validate_actions_import`` / ``merge_actions_import``) — nothing here is a
copy of the logic under test.  ``subprocess.Popen`` is faked, so no shell is
spawned.

What fails on the pre-fix code:

* ``Popen`` got no ``cwd`` kwarg, so a relative ``git pull`` ran in whatever
  directory the host happened to start in.
* A missing / non-directory working directory still started the process and
  reported "started", leaving only a bare exit code as the symptom.
* ``cwd`` was dropped by ``_clean_action`` / ``_validate_action``, so a backup
  round-trip silently lost it.

Run::

    cd host && python -m pytest test_command_cwd.py -q
"""

import os
import sys
from unittest import mock

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app as host_app


class _FakeProc:
    """Stand-in for ``subprocess.Popen``: only ``wait()`` is used."""

    def wait(self):
        return 0


def _rows(kind="action", predicate=lambda e: True):
    return [e for e in list(host_app._events)
            if e["kind"] == kind and predicate(e)]


def _run(value="git pull", cwd=None, dev_id="dev-1", idx=2):
    """Run one command action with a faked ``Popen`` and return (result, popen)."""
    host_app._events.clear()
    action = {"type": "command", "value": value}
    if cwd is not None:
        action["cwd"] = cwd
    with mock.patch.object(host_app.subprocess, "Popen",
                           return_value=_FakeProc()) as popen:
        result = host_app.run_action(action, dev_id, idx=idx)
    return result, popen


# ---------------------------------------------------------------------------
# 执行：cwd 透传
# ---------------------------------------------------------------------------

def test_cwd_is_passed_to_popen(tmp_path):
    result, popen = _run(cwd=str(tmp_path))

    assert result["ok"] is True and result.get("started") is True
    assert popen.call_args.kwargs["cwd"] == str(tmp_path), \
        "工作目录必须作为 cwd 交给 Popen，而不是拼进命令行"
    assert popen.call_args.args[0] == "git pull", "命令本身一个字都不能改"


def test_start_log_names_the_directory(tmp_path):
    _run(cwd=str(tmp_path))

    row = _rows(predicate=lambda e: e["level"] == "info")[0]
    assert f"目录 {tmp_path}" in row["text"], \
        "「命令已启动」行尾要写目录，否则退出码为 1 时看不出是目录不对"


def test_empty_cwd_keeps_the_old_behaviour(tmp_path):
    for cwd in (None, "", "   "):
        result, popen = _run(cwd=cwd)
        assert result["ok"] is True
        assert "cwd" not in popen.call_args.kwargs, \
            "空目录必须完全不传 cwd（与 WS-720 之前逐字一致）"
        row = _rows(predicate=lambda e: e["level"] == "info")[0]
        assert "目录" not in row["text"], "空目录时日志里不能出现目录段"


def test_space_and_chinese_path_are_not_mangled(tmp_path):
    work = tmp_path / "My Project" / "项目"
    work.mkdir(parents=True)

    result, popen = _run(cwd=str(work))

    assert result["ok"] is True
    assert popen.call_args.kwargs["cwd"] == str(work)


def test_pasted_quoted_path_is_unwrapped(tmp_path):
    result, popen = _run(cwd=f'"{tmp_path}"')

    assert result["ok"] is True
    assert popen.call_args.kwargs["cwd"] == str(tmp_path), \
        "Explorer「复制为路径」带的首尾引号必须去掉，否则 isdir 永远为假"


def test_cwd_is_trimmed(tmp_path):
    _, popen = _run(cwd=f"  {tmp_path}  ")
    assert popen.call_args.kwargs["cwd"] == str(tmp_path)


# ---------------------------------------------------------------------------
# 执行：目录不可用 —— 不启动、不置运行态、日志与 toast 同一条
# ---------------------------------------------------------------------------

def test_missing_directory_never_starts(tmp_path):
    missing = str(tmp_path / "not-exist")

    result, popen = _run(cwd=missing)

    assert result["ok"] is False
    assert "started" not in result, "目录不可用时不能声称已启动"
    assert popen.call_count == 0, "目录不可用时一个进程都不能起"
    assert missing in result["error"] and "目录不存在" in result["error"]

    warns = _rows(predicate=lambda e: e["level"] == "warn")
    assert len(warns) == 1
    assert warns[0]["text"] == result["error"], \
        "日志行与 toast 必须是同一条文案（同一路径、同一原因）"
    assert "命令已启动" not in warns[0]["text"]


def test_file_path_is_rejected_as_cwd(tmp_path):
    a_file = tmp_path / "a.txt"
    a_file.write_text("x", encoding="utf-8")

    result, popen = _run(cwd=str(a_file))

    assert result["ok"] is False
    assert popen.call_count == 0
    assert "不是目录" in result["error"]


def test_missing_directory_writes_one_row_even_after_record(tmp_path):
    """WS-724: ``run_action`` + ``_record_action_result`` must not log twice.

    The runtime path always ends with ``_record_action_result``; before the
    fix its generic "动作失败: … 工作目录不可用 …" row repeated the warn
    ``run_action`` had already written (acceptance says one row).
    """
    missing = str(tmp_path / "not-exist")
    host_app._events.clear()
    action = {"type": "command", "value": "git pull", "cwd": missing}

    with mock.patch.object(host_app.subprocess, "Popen") as popen:
        result = host_app.run_action(action, "dev-1", idx=2)
        host_app._record_action_result("dev-1", 2, action, result)

    assert popen.call_count == 0
    rows = _rows(predicate=lambda e: e["kind"] == "action")
    assert len(rows) == 1, \
        f"目录不可用只允许一条 warn，实测 {len(rows)} 条：{[r['text'] for r in rows]}"
    assert rows[0]["text"] == result["error"] == \
        f"工作目录不可用：{missing}（目录不存在）"


# ---------------------------------------------------------------------------
# 清洗 / 校验：保留、剥离引号、丢弃非字符串与超长
# ---------------------------------------------------------------------------

def test_clean_action_keeps_command_cwd():
    cleaned = host_app._clean_action(
        {"type": "command", "value": "npm run dev",
         "macro": [], "cwd": '  "D:\\proj"  '})
    assert cleaned["cwd"] == "D:\\proj", "导出时保留目录并去掉引号/空白"


def test_clean_action_drops_cwd_for_other_types():
    cleaned = host_app._clean_action(
        {"type": "url", "value": "https://x", "cwd": "D:\\proj"})
    assert "cwd" not in cleaned, "目录只属于命令动作，别的类型不导出"


def test_clean_action_without_cwd_keeps_old_shape():
    cleaned = host_app._clean_action(
        {"type": "command", "value": "calc.exe", "macro": []})
    assert cleaned == {"type": "command", "value": "calc.exe", "macro": []}, \
        "没有目录时导出结构必须与旧版逐字相同（不升 schema）"


def test_clean_action_drops_overlong_cwd_like_import():
    """WS-724: export must apply the same cap as import.

    Before the fix a 261-char cwd was exported and then dropped on import,
    so a backup round-trip lost the directory with only a warn.
    """
    host_app._events.clear()
    long_cwd = "C:\\" + "a" * host_app.COMMAND_CWD_MAX_LEN   # 超过 260
    cleaned = host_app._clean_action(
        {"type": "command", "value": "git pull", "macro": [], "cwd": long_cwd})

    assert "cwd" not in cleaned, "超长目录在导出侧就丢掉，别写出导不回来的备份"
    warns = _rows(kind="config", predicate=lambda e: e["level"] == "warn")
    assert warns and long_cwd in warns[0]["text"]

    # 恰好 260 字符仍然保留（上限本身是合法的）。
    at_limit = "C:\\" + "a" * (host_app.COMMAND_CWD_MAX_LEN - 3)
    assert len(at_limit) == host_app.COMMAND_CWD_MAX_LEN
    assert host_app._clean_action(
        {"type": "command", "value": "git pull", "cwd": at_limit})["cwd"] == at_limit


@pytest.mark.parametrize("bad", [123, {"x": 1}, ["D:\\proj"], True, None])
def test_validate_action_drops_non_string_cwd(bad):
    out = host_app._validate_action(
        {"type": "command", "value": "git pull", "cwd": bad}, "K1")
    assert "cwd" not in out


def test_validate_action_keeps_and_quotes_are_stripped():
    out = host_app._validate_action(
        {"type": "command", "value": "git pull", "cwd": ' "D:\\My Project" '},
        "K1")
    assert out["cwd"] == "D:\\My Project"


def test_validate_action_drops_overlong_cwd_with_warn():
    host_app._events.clear()
    long_cwd = "C:\\" + "a" * host_app.COMMAND_CWD_MAX_LEN   # 超过 260
    out = host_app._validate_action(
        {"type": "command", "value": "git pull", "cwd": long_cwd}, "K1")

    assert "cwd" not in out, "超过 Windows 路径上限的目录丢弃，不整份拒绝"
    warns = _rows(kind="config", predicate=lambda e: e["level"] == "warn")
    assert warns and long_cwd in warns[0]["text"]


def test_validate_action_accepts_missing_cwd():
    out = host_app._validate_action(
        {"type": "command", "value": "git pull"}, "K1")
    assert out == {"type": "command", "value": "git pull", "macro": []}


# ---------------------------------------------------------------------------
# 备份往返：含 cwd 保留，旧备份 → 空
# ---------------------------------------------------------------------------

def _cfg(command_action):
    cfg = host_app.new_device_cfg("ESP32", "Deck")
    cfg["keys"][0]["action"] = command_action
    return cfg


def test_backup_roundtrip_keeps_cwd():
    cfg = _cfg({"type": "command", "value": "git pull", "macro": [],
                "cwd": "D:\\proj"})

    payload = host_app.build_actions_export(cfg)
    validated = host_app.validate_actions_import(payload)
    fresh = _cfg({"type": "none", "value": "", "macro": []})
    host_app.merge_actions_import(fresh, validated)

    assert fresh["keys"][0]["action"]["cwd"] == "D:\\proj"


def test_old_backup_without_cwd_imports_as_empty():
    payload = host_app.build_actions_export(
        _cfg({"type": "command", "value": "git pull", "macro": []}))
    # 旧备份：动作里根本没有 cwd 字段。
    assert "cwd" not in payload["inputs"][0]["action"]

    validated = host_app.validate_actions_import(payload)
    fresh = _cfg({"type": "none", "value": "", "macro": []})
    host_app.merge_actions_import(fresh, validated)

    assert fresh["keys"][0]["action"].get("cwd", "") == ""
    assert fresh["keys"][0]["action"]["type"] == "command"
