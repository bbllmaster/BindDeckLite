"""WS-837: 配网页「旋转方向反转」开关（hidden 成对提交 + encInverted 回写）。

固件没有测试框架，PC 上也跑不起 WebServer，所以这里和 ``test_portal_page_dark``
一样，从生产源文件 ``src/main.cpp`` 里**原样抽出** ``cfgPage()`` 的页面拼装段与
``/keys`` POST 处理器，再对抽出来的真实源码 / 页面字面量做断言——不是在这份
测试里另写一份 HTML。

覆盖：
  * ``cfgPage()`` 里存在 ``name='encdir'`` 的 checkbox（value=1）与配套的
    ``type='hidden' name='encdir' value='0'``，且 checkbox 排在 hidden 之前
    （ESP32 WebServer::arg() 取第一个同名参数：勾选 -> 1，取消勾选 -> 0）；
  * ``checked`` 由 ``encInverted``（校验失败时取 ``form->encInverted``）决定；
  * 12 键布局下两个输入都 disable，并显示「12 键布局无编码器」；
  * ``KeysForm`` 带 ``encInverted`` 字段用于重绘回显；
  * ``/keys`` POST 仅接受精确的 ``0``/``1``，非法值忽略并记一行日志，不改原值；
  * 12 键布局（``form.encOn == false``）忽略 encdir；
  * 成功路径把 ``encInverted`` 写回并在同一分支调用 ``saveConfig()``（仅改方向
    也落 NVS，不因其他字段未变而跳过）。

运行::

    cd host && python -m pytest test_portal_encdir.py -q
"""

import json
import os
import re

import pytest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MAIN_CPP = os.path.join(REPO_ROOT, "src", "main.cpp")

CFG_START = "static String cfgPage("
CFG_END = "static const char* otaUpdateErrorText"
KEYS_START = 'cfgServer.on("/keys", HTTP_POST, []() {'
KEYS_END = 'cfgServer.on("/exit", HTTP_POST, []() {'


def _source():
    with open(MAIN_CPP, encoding="utf-8") as fh:
        return fh.read()


def _region(source, start, end, what):
    begin = source.index(start)
    stop = source.index(end, begin)
    assert stop > begin, "src/main.cpp 里找不到%s的结束标记" % what
    return source[begin:stop]


def _unescape(raw):
    return json.loads('"' + raw + '"')


def _literals(region):
    """把一段 C++ 源码里的字符串字面量按源码顺序拼回文本（丢掉 // 注释行）。"""
    kept = "\n".join(
        line for line in region.splitlines() if not line.strip().startswith("//")
    )
    return "".join(_unescape(m) for m in re.findall(r'"((?:[^"\\]|\\.)*)"', kept))


@pytest.fixture(scope="module")
def src():
    return _source()


@pytest.fixture(scope="module")
def cfg_region(src):
    return _region(src, CFG_START, CFG_END, "cfgPage()")


@pytest.fixture(scope="module")
def keys_region(src):
    return _region(src, KEYS_START, KEYS_END, "/keys POST 处理器")


@pytest.fixture(scope="module")
def encdir_snippet(cfg_region):
    """cfgPage() 里 WS-837 新增的那一段（从注释锚点到自动休眠前）。"""
    start = cfg_region.index("WS-837: rotation-direction switch")
    stop = cfg_region.index("bool sleepOn =", start)
    return cfg_region[start:stop]


def _serialized_pairs(encdir_snippet, checked):
    """浏览器对成对 checkbox+hidden 的提交规则（按 DOM 顺序）。

    checkbox 未勾选 -> 只发 hidden；勾选 -> 先发 checkbox 再发 hidden。
    返回提交的 ``(name, value)`` 列表。
    """
    cb_at = encdir_snippet.index("type='checkbox' name='encdir' value='1'")
    hid_at = encdir_snippet.index("type='hidden' name='encdir' value='0'")
    assert cb_at < hid_at, "checkbox 必须排在 hidden 之前（arg() 取第一个）"
    pairs = []
    if checked:
        pairs.append(("encdir", "1"))
    pairs.append(("encdir", "0"))
    return pairs


def _first_arg(pairs, name):
    """等价于 ESP32 WebServer::arg(name)：返回第一个同名参数。"""
    for k, v in pairs:
        if k == name:
            return v
    return ""


# --- 页面标记：checkbox + 成对 hidden 字段 ---------------------------------

def test_checkbox_and_paired_hidden_exist(encdir_snippet):
    """必须同时有 checkbox(value=1) 与 hidden(value=0)，否则取消勾选存不进 0。"""
    assert "type='checkbox' name='encdir' value='1'" in encdir_snippet
    assert "type='hidden' name='encdir' value='0'" in encdir_snippet
    assert "旋转方向反转" in encdir_snippet


def test_checkbox_comes_before_hidden_so_first_arg_wins(encdir_snippet):
    """ESP32 WebServer::arg() 返回第一个同名参数：checkbox 必须在 hidden 前。

    反了的话勾选会提交 "0" 在前、"1" 在后，arg() 读到的永远是 0（只能关不能开）。
    """
    cb_at = encdir_snippet.index("type='checkbox' name='encdir' value='1'")
    hid_at = encdir_snippet.index("type='hidden' name='encdir' value='0'")
    assert cb_at < hid_at, (
        "hidden value=0 排在 checkbox 前面了：arg(\"encdir\") 会永远读到 0"
    )


def test_checked_is_bound_to_enc_inverted(encdir_snippet, cfg_region):
    """初始值回显：checked 取当前 encInverted；校验失败重绘取提交值。"""
    assert "bool selEncInv = form ? form->encInverted : encInverted;" in encdir_snippet
    assert re.search(
        r"if\s*\(\s*selEncInv\s*\)\s*h\s*\+=\s*\" checked\";", encdir_snippet
    ), "checked 必须由 selEncInv（encInverted / form->encInverted）决定"
    # KeysForm 必须带 encInverted 字段，供 /keys 校验失败重绘回显提交值。
    keys_form = _region(_source(), "struct KeysForm {", "};", "KeysForm")
    assert re.search(r"\bbool\s+encInverted\s*;", keys_form)
    assert "encInverted(false)" in keys_form


def test_twelve_key_layout_disables_both_inputs_with_reason(encdir_snippet):
    """12 键布局无编码器：checkbox 与 hidden 都 disable，并写明原因。"""
    assert "12 键布局无编码器" in encdir_snippet
    # 两个输入各有一条 disabled 分支（checkbox 一条、hidden 一条）。
    disabled_branches = re.findall(
        r"if\s*\(\s*!selLayoutEnc\s*\)\s*h\s*\+=\s*\"\s*disabled\"\s*;",
        encdir_snippet,
    )
    assert len(disabled_branches) >= 2, (
        "12 键布局下 checkbox 与 hidden 都必须 disabled，否则 hidden 仍会提交 0"
    )


# --- 提交语义：取消勾选保存 -> 0（核心回归） -------------------------------

def test_unchecked_checkbox_submits_zero(encdir_snippet):
    """取消勾选保存 -> 提交 encdir=0（核心回归）。

    修复前（没有 hidden 字段）取消勾选时浏览器根本不发 encdir，服务器保持旧值
    1，开关只能开不能关。这里按浏览器真实序列化 + WebServer::arg 取第一个参数
    的语义验证抽出来的 HTML 顺序；再配合下面的 POST 用例确认服务端把 "0" 写回
    false。
    """
    pairs = _serialized_pairs(encdir_snippet, checked=False)
    assert pairs == [("encdir", "0")]
    assert _first_arg(pairs, "encdir") == "0", "取消勾选必须让 arg(\"encdir\") 读到 0"


def test_checked_checkbox_submits_one(encdir_snippet):
    pairs = _serialized_pairs(encdir_snippet, checked=True)
    assert pairs == [("encdir", "1"), ("encdir", "0")]
    assert _first_arg(pairs, "encdir") == "1", "勾选必须让 arg(\"encdir\") 读到 1"


def test_zero_value_maps_to_false_one_to_true(keys_region):
    """服务端规则：精确 0/1 -> encInverted = (v == "1")，0 写回 false。"""
    expr = 'form.encInverted = (v == "1");'
    assert expr in keys_region
    # 源码里的规则是把 encInverted 设为 (v == "1")，因此取消勾选提交 "0" -> false。
    for v, want in (("0", False), ("1", True)):
        assert (v == "1") is want


# --- /keys POST：解析、拒绝非法值、写回与 saveConfig ---------------------

def test_post_accepts_only_exact_zero_or_one_and_rejects_with_log(keys_region):
    """非法值（2 / 非数字 / 空）该字段被拒绝、保持原值，只记一行日志。"""
    assert 'cfgServer.hasArg("encdir")' in keys_region
    assert re.search(r'String v = cfgServer\.arg\("encdir"\);', keys_region)
    assert 'v == "0" || v == "1"' in keys_region
    assert 'form.encInverted = (v == "1");' in keys_region
    assert "portal encdir REJECTED" in keys_region
    # 非法分支只 log，不改 form.encInverted（保持初始化时的原值）。
    assert keys_region.index("form.encInverted = encInverted;") < keys_region.index(
        'String v = cfgServer.arg("encdir");'
    )
    reject_at = keys_region.index("portal encdir REJECTED")
    reject_branch = keys_region[reject_at:].split("}")[0]
    assert "form.encInverted" not in reject_branch


def test_post_writes_back_enc_inverted_and_calls_save_config(keys_region):
    """成功路径写回 encInverted，且同一分支无条件 saveConfig()（仅改方向也生效）。"""
    assert re.search(
        r'if\s*\(\s*encDirValid\s*\)\s*encInverted\s*=\s*form\.encInverted\s*;',
        keys_region,
    )
    assign_at = keys_region.index("if (encDirValid) encInverted = form.encInverted;")
    save_block = keys_region[assign_at:]
    assert "saveConfig();" in save_block, "写回方向后必须在成功分支调用 saveConfig()"
    assign_line = "if (encDirValid) encInverted = form.encInverted;\n"
    between = save_block[len(assign_line):save_block.index("saveConfig();")]
    assert "if (" not in between and "else" not in between, (
        "saveConfig() 必须无条件执行，不能因其他字段未变而跳过"
    )


def test_post_init_echo_and_twelve_key_guard(keys_region):
    """校验失败回显提交值；12 键布局忽略 encdir（不随表单生效）。"""
    assert re.search(
        r"if\s*\(\s*form\.encOn\s*&&\s*cfgServer\.hasArg\(\"encdir\"\)\s*\)",
        keys_region,
    ), "12 键布局（form.encOn=false）必须忽略 encdir"
    assert "form.encInverted = encInverted;" in keys_region


def test_does_not_touch_cfg_protocol():
    """不新增 CFG/CMD 命令；原有 CFG:ENCDIR 协议保持原样。"""
    src = _source()
    assert src.count('data.startsWith("CFG:ENCDIR:")') == 1
    encblock = src[src.index('data.startsWith("CFG:ENCDIR:")'):]
    encblock = encblock[:encblock.index('data == "CFG:ENCDIR"')]
    assert 'v == "0" || v == "1"' in encblock
    assert "saveConfig();" in encblock
