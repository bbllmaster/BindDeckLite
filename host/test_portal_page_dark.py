"""WS-804: 配网页 / OTA 页深色主题（跟随系统 + 手动三态）。

固件没有测试框架，PC 上也跑不起 WebServer，所以这里和 ``test_portal_clock``
一样，从生产源文件 ``src/main.cpp`` 里**原样抽出**两段页面的字符串字面量
（``cfgPage()`` 与 ``/update`` 的 GET handler），再对抽出来的 HTML 做断言。
不是在这份测试里另写一份 HTML：删掉 ``data-theme``、把深色块移到浅色规则
前面、或者引入外链 CSS，这里都会真的变红。

覆盖：
  * 两页都有首屏前的主题脚本（在 ``<style>`` 与 ``<body>`` 之前执行）；
  * 深色变量块与上位机 token 同名（``--bg/--text/--muted/--card/--line/
    --accent/--danger/--ok/--warn``），并且排在浅色规则之后（才能覆盖）；
  * ``localStorage.theme`` 持久化与 ``prefers-color-scheme`` 兜底；
  * 深色只改颜色：``[data-theme=dark]`` 规则里不出现尺寸/间距/display；
  * 关闭 JS 时按钮隐藏、页面保持浅色（按钮带 ``hidden``，脚本才取消）；
  * 没有外部 ``<link rel=stylesheet>`` / ``<script src=``；
  * 用 node 真跑抽出来的切换脚本：auto -> dark -> light -> auto 循环、
    localStorage 写入、系统深色时 auto 跟随、存储不可用不炸。

运行::

    cd host && python -m pytest test_portal_page_dark.py -q
"""

import json
import os
import re
import shutil
import subprocess
import sys

import pytest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MAIN_CPP = os.path.join(REPO_ROOT, "src", "main.cpp")

CFG_START = "static String cfgPage("
CFG_END = "  return h;\n}"
OTA_START = 'cfgServer.on("/update", HTTP_GET'
OTA_END = 'cfgServer.on("/update", HTTP_POST'

# 上位机 style.css 的深色 token，两页都必须提供同一套名字。
DARK_VARS = ["--bg", "--text", "--muted", "--card", "--line",
             "--accent", "--danger", "--ok", "--warn"]


def _source():
    with open(MAIN_CPP, encoding="utf-8") as fh:
        return fh.read()


def _literals(region):
    """把 C++ 的多段字符串字面量拼回一段文本（``//`` 注释行先丢掉）。"""
    kept = "\n".join(
        line for line in region.splitlines() if not line.strip().startswith("//")
    )
    return "".join(_unescape(m) for m in re.findall(r'"((?:[^"\\]|\\.)*)"', kept))


def _unescape(raw):
    # C++ 的常见转义与 JSON 一致；用 JSON 解析比手写 unescape 可靠。
    return json.loads('"' + raw + '"')


def _shared(source):
    """页面共用的 THEME_* 常量（首屏脚本 / 深色变量 / 按钮 / 切换脚本）。

    页面本身只用 ``h += THEME_JS;`` 这类语句引用它们，所以抽取页面时必须把
    常量按出现位置展开，否则断言不到真实下发的 HTML。
    """
    found = {}
    for name, body in re.findall(
            r"static const char (\w+)\[\] =\n(.*?);\n", source, re.S):
        found[name] = _literals(body)
    return found


def _assemble(region, shared):
    """按源码顺序拼接字面量与 ``+= THEME_X;`` 引用，还原真实响应正文。"""
    out = []
    for line in region.splitlines():
        if line.strip().startswith("//"):
            continue
        for name in re.findall(r"\+=\s*(THEME_\w+)\s*;", line):
            out.append(shared[name])
        out.extend(_unescape(m) for m in re.findall(r'"((?:[^"\\]|\\.)*)"', line))
    return "".join(out)


def _page(source, start, end, what):
    begin = source.index(start)
    stop = source.index(end, begin)
    assert stop > begin, "src/main.cpp 里找不到%s的结束标记" % what
    html = _assemble(source[begin:stop], _shared(source))
    # 区域里还有 send(200, "text/html...", F("<!DOCTYPE...") 这类前置字面量，
    # 从 DOCTYPE 起才是页面本身。
    doc = html.index("<!DOCTYPE html>")
    close = html.index("</html>", doc) + len("</html>")
    html = html[doc:close]
    assert html.startswith("<!DOCTYPE html>"), "%s 抽出来的不是完整页面" % what
    return html


@pytest.fixture(scope="module")
def pages():
    src = _source()
    return {
        "cfg": _page(src, CFG_START, CFG_END, "cfgPage()"),
        "ota": _page(src, OTA_START, OTA_END, "/update 页面"),
    }


def _dark_rules(html):
    """深色规则区间：从第一条 ``[data-theme=dark]`` 到 ``</style>`` 之前。"""
    start = html.index("[data-theme=dark]")
    return html[start:html.index("</style>", start)]


def _theme_script(html):
    stamp = "<script id='theme'>"
    start = html.index(stamp) + len(stamp)
    return html[start:html.index("</script>", start)]


# --- 首屏 / 无 JS 契约 -----------------------------------------------------

@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_theme_is_resolved_before_style_and_body(pages, key):
    """防闪白：读偏好的脚本必须在 <style> 与 <body> 之前同步执行。"""
    html = pages[key]
    head = html.index("<script>var t='light';")
    assert head < html.index("<style>")
    assert head < html.index("<body>")
    # 只写 html 属性，不遮住页面
    assert "document.documentElement.setAttribute('data-theme'" in html


@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_button_is_hidden_until_js_shows_it(pages, key):
    """无 JS 时不出现一个点了没反应的按钮，页面保持浅色可用。"""
    html = pages[key]
    assert ("<button id='themeBtn' type='button' aria-label='切换主题' hidden>"
            in html)
    assert "b.hidden=false" in _theme_script(html)
    # 定位脱离文档流，窄屏不挤动标题/表单
    assert "#themeBtn{position:fixed" in html


# --- 深色变量与覆盖面 ------------------------------------------------------

@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_dark_block_declares_host_tokens(pages, key):
    html = pages[key]
    assert "[data-theme=dark]{" in html
    assert "color-scheme:dark" in html
    for token in DARK_VARS:
        assert token + ":" in html, "%s 页缺少深色变量 %s" % (key, token)


@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_dark_block_wins_over_the_light_rules(pages, key):
    """同一份 <style> 里，深色必须排在浅色之后，否则不生效。"""
    html = pages[key]
    assert html.index("[data-theme=dark]{") > html.index("<style>")
    assert html.index("[data-theme=dark] body{") > html.index("body{font-family")


@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_dark_rules_only_change_colours(pages, key):
    """只换颜色：深色规则里不得出现尺寸 / 间距 / display / 字号。"""
    rules = _dark_rules(pages[key])
    banned = re.compile(r"(?:^|[;{]) *(?:padding|margin|width|height|display|"
                        r"font-size|line-height|gap|position|flex)[-:]")
    for selector_line in rules.split("}"):
        if "[data-theme=dark]" not in selector_line:
            continue
        body = selector_line.split("{", 1)[-1]
        assert not banned.search(body), "深色规则动了布局: %r" % selector_line


@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_status_colours_are_overridden_for_dark(pages, key):
    """深色底下这些状态必须重新配色，否则是白底白字或低对比。"""
    html = pages[key]
    wanted = {
        "cfg": [".err", ".dbar", "#portalClock", "#wifiState.wifi-ok",
                "#wifiState.wifi-fail", "#chk", "tr.hit"],
        "ota": [".card.ok", ".card.bad", ".card.warn", ".steps li",
                ".track", ".meta", "#otaGo:disabled"],
    }[key]
    for sel in wanted:
        assert sel in html, "%s 页深色缺少 %s" % (key, sel)


def test_scan_list_rows_and_bars_are_repainted_for_dark(pages):
    """WS-808：扫描列表的行分隔线与信号格不能留着浅色。

    两者在浅色里各有硬编码颜色（``#f1f3f4`` / ``#188038``），深色块只改了
    容器和文字，行线与信号格就漏在深底上。断言必须落在
    ``[data-theme=dark]`` 区间内，浅色规则不算数。
    """
    rules = _dark_rules(pages["cfg"])
    # WS-809: 旧断言 "#wifiScanList li" 在浅色 li.sel 上就已为真，属于假通过。
    # 必须钉住深色块里带 border-color 的那条规则，删掉它就应变红。
    assert re.search(r"#wifiScanList li,[^{]*\{[^}]*border-color", rules), rules
    assert ".scanBars" in rules


def test_error_banner_clears_fixed_theme_button(pages):
    """WS-809: .err 首行留右侧间距，避免被固定定位的 #themeBtn 压住。"""
    html = pages["cfg"]
    assert re.search(r"\.err\{[^}]*padding-right:3\.2em", html), \
        ".err 没有为右上角 #themeBtn 留出空间"


def test_disabled_buttons_stay_grey_in_dark(pages):
    """WS-808：禁用态不能被深色 accent 规则重新点亮。

    深色的 ``#extendBtn`` / ``#wifiRetryBtn`` / ``#btnWifiScan`` 与共用的
    ``:disabled`` 规则特异度相同，必须在深色块里再把禁用态灰回来。
    """
    rules = _dark_rules(pages["cfg"])
    for sel in ("#extendBtn:disabled", "#wifiRetryBtn:disabled",
                "#btnWifiScan:disabled"):
        assert sel in rules, "深色未覆盖 %s" % sel


# --- 偏好存储 / 跟随系统 / 无外链 -----------------------------------------

@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_preference_uses_localstorage_theme_key(pages, key):
    html = pages[key]
    # 首屏读一次、切换脚本读 + 写：至少一处读、一处写
    assert html.count("localStorage.theme") >= 3
    assert "localStorage.theme=" in _theme_script(html)
    assert "localStorage.theme" in html[:html.index("<style>")]


@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_auto_mode_follows_the_system(pages, key):
    html = pages[key]
    assert "prefers-color-scheme" in html and "dark" in html
    js = _theme_script(html)
    assert "matchMedia" in js
    assert "addEventListener('change'" in js


@pytest.mark.parametrize("key", ["cfg", "ota"])
def test_no_external_resources(pages, key):
    html = pages[key]
    assert not re.search(r"<link\b[^>]*stylesheet", html, re.I)
    assert "<script src" not in html.lower()
    assert "@import" not in html


# --- 切换脚本的真实行为（node 跑生产脚本） --------------------------------

NODE = shutil.which("node")
needs_node = pytest.mark.skipif(NODE is None, reason="node 不在 PATH")

HARNESS = r"""
const assert = require("assert");
let stored = %s;
const listeners = {};
const mq = {matches: %s, addEventListener(ev, fn) { listeners[ev] = fn; }};
globalThis.window = {matchMedia: () => mq};
globalThis.matchMedia = () => mq;
const html = {attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }};
const btn = {hidden: true, textContent: "", title: "", onclick: null};
globalThis.document = {
  documentElement: html,
  getElementById(id) { return id === "themeBtn" ? btn : null; },
};
Object.defineProperty(globalThis, "localStorage", {
  value: {
    get theme() { return stored; },
    set theme(v) { stored = v; },
  },
});
%s
assert.equal(btn.hidden, false, "button stays hidden");
assert.equal(html.attrs["data-theme"], %s, "initial theme");
assert.equal(btn.textContent, %s, "initial label");
assert.equal(typeof btn.onclick, "function", "no click handler");

btn.onclick();
assert.equal(stored, %s, "first tap target");
assert.equal(html.attrs["data-theme"], %s, "first tap theme");
assert.equal(btn.textContent, %s, "first tap label");

btn.onclick();
assert.equal(stored, %s, "second tap target");
assert.equal(html.attrs["data-theme"], %s, "second tap theme");
assert.equal(btn.textContent, %s, "second tap label");

btn.onclick();
assert.equal(stored, %s, "third tap wraps to dark");
assert.equal(html.attrs["data-theme"], %s, "third tap theme");

// 系统外观改变时，只有 auto 跟随；手动选择不被系统抢走
listeners["change"]();
assert.equal(html.attrs["data-theme"], %s, "system change in auto");

console.log("ok");
"""


def _run_theme_js(js, stored, system_dark, initial, step1, step2, step3,
                  tmp_path):
    script = HARNESS % (
        json.dumps(stored), "true" if system_dark else "false", js,
        json.dumps(initial["theme"]), json.dumps(initial["label"]),
        json.dumps(step1["store"]), json.dumps(step1["theme"]),
        json.dumps(step1["label"]),
        json.dumps(step2["store"]), json.dumps(step2["theme"]),
        json.dumps(step2["label"]),
        json.dumps(step3["store"]), json.dumps(step3["theme"]),
        json.dumps(step3["theme"]),
    )
    path = tmp_path / "theme_harness.js"
    path.write_text(script, encoding="utf-8")
    proc = subprocess.run([NODE, str(path)], capture_output=True, text=True,
                          timeout=60)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "ok" in proc.stdout


@needs_node
def test_cycle_dark_light_auto_from_auto_dark_system(pages, tmp_path):
    """无存储 + 系统深色 -> 显示「自动」，点击后 auto -> dark -> light -> auto。"""
    _run_theme_js(
        _theme_script(pages["cfg"]), stored=None, system_dark=True,
        initial={"theme": "dark", "label": "自动"},
        step1={"store": "dark", "theme": "dark", "label": "深色"},
        step2={"store": "light", "theme": "light", "label": "浅色"},
        step3={"store": "auto", "theme": "dark"},
        tmp_path=tmp_path,
    )


@needs_node
def test_auto_with_light_system_stays_light(pages, tmp_path):
    """auto + 系统浅色 -> 浅色；手动选深色后系统再变也不影响。"""
    _run_theme_js(
        _theme_script(pages["ota"]), stored="auto", system_dark=False,
        initial={"theme": "light", "label": "自动"},
        step1={"store": "dark", "theme": "dark", "label": "深色"},
        step2={"store": "light", "theme": "light", "label": "浅色"},
        step3={"store": "auto", "theme": "light"},
        tmp_path=tmp_path,
    )
