// WS-845：设备页状态条第 7 项「上次复位」回归用例。
//
// 运行：cd host && node --test test_reset_strip.mjs
//
// 断言对象是 host/static/app.js 里的**生产函数**（renderStatusStrip /
// resetStripText），DOM 桩来自 app_harness.mjs，浏览器里跑的就是同一份代码。
import test from "node:test";
import assert from "node:assert/strict";
import { loadApp, readText } from "./app_harness.mjs";

const DEV = "aa:bb";

/** 装上设备页状态条需要的 state，再跑生产 renderStatusStrip。 */
function render(opts = {}) {
  const { connected = true, supported = true, flash, wifi } = opts;
  const reset = "reset" in opts ? opts.reset : "上电(1)";
  const ctx = loadApp();
  const { host, el } = ctx;
  host.state.preview = false;
  host.state.selected = DEV;
  host.state.devices = [{ dev_id: DEV, connected, name: "Deck", address: "aa:bb" }];
  host.state.cfg = { fw: { version: "1.3.30", ...(flash !== undefined ? { flash } : {}) } };

  const info = {
    ok: supported !== false, supported, at: 1700000000,
    display: { uptime: "3 小时 12 分", heap: "96 KB", reset, nvs: "可用" },
    ...(wifi ? { wifi } : {}),
  };
  host.state.sysinfo = { [DEV]: info };

  host.renderStatusStrip();
  return { ctx, host, el };
}

test("reset=1（上电 / 掉电）：末尾出现「上次复位」格，正常色", () => {
  const { el, host } = render({ reset: "上电(1)" });

  assert.equal(el("#stripResetCell").hidden, false);
  assert.equal(el("#stripReset").textContent, "掉电重启 / 上电复位");
  assert.equal(el("#stripReset").classList.contains("bad"), false);
  assert.equal(el("#stripReset").title, "");
  assert.equal(el("#devStatusStrip").classList.contains("reset-hidden"), false);
  const pure = host.resetStripText({ display: { reset: "上电(1)" } }, true);
  assert.equal(pure.text, "掉电重启 / 上电复位");
  assert.equal(pure.bad, false);
  assert.equal(pure.title, "");
  // 其余格不受影响。
  assert.equal(el("#stripConn").textContent, "已连接");
  assert.equal(el("#stripUptime").textContent, "3 小时 12 分");
  assert.equal(el("#stripHeap").textContent, "96 KB");
  assert.equal(el("#stripFw").textContent, "1.3.30");
});

test("reset=2 / 3（看门狗）：.bad 红字 + 反复重启 title", () => {
  for (const [reset, label] of [["外部复位(2)", "硬件看门狗复位"],
                                 ["中断看门狗(3)", "软件看门狗复位"],
                                 [2, "硬件看门狗复位"],
                                 [3, "软件看门狗复位"]]) {
    const { el } = render({ reset });

    assert.equal(el("#stripResetCell").hidden, false, `reset=${String(reset)} 应显示`);
    assert.equal(el("#stripReset").textContent, label);
    assert.equal(el("#stripReset").classList.contains("bad"), true);
    assert.match(el("#stripReset").title, /设备反复重启/);
    assert.match(el("#stripResetCell").title, /设备反复重启/);
  }
});

test("reset=4..7：各自中文文案，且不加告警态", () => {
  const cases = [
    ["软件重启(4)", "软件重启"],
    ["深度睡眠唤醒(5)", "深度睡眠唤醒"],
    ["USB 复位(6)", "USB-CDC 重新枚举"],
    ["未知(7)", "未知"],
  ];
  for (const [reset, label] of cases) {
    const { el } = render({ reset });

    assert.equal(el("#stripResetCell").hidden, false, `reset=${reset} 应显示`);
    assert.equal(el("#stripReset").textContent, label);
    assert.equal(el("#stripReset").classList.contains("bad"), false);
    assert.equal(el("#stripReset").title, "");
  }
});

test("0 / 其它码 / 空值 / 未知文案：整格隐藏", () => {
  for (const reset of [0, "0", "未知", "未知(99)", 99, "", null, undefined, "abc"]) {
    const { el } = render({ reset });

    assert.equal(el("#stripResetCell").hidden, true, `reset=${String(reset)} 应隐藏`);
    assert.equal(el("#stripReset").textContent, "—");
    assert.equal(el("#stripReset").classList.contains("bad"), false);
    assert.equal(el("#devStatusStrip").classList.contains("reset-hidden"), true);
  }
});

test("旧固件（info.supported === false / 无 SYS:）：整格隐藏", () => {
  const { el } = render({ supported: false, reset: "上电(1)", connected: false });
  assert.equal(el("#stripResetCell").hidden, true);
  assert.equal(el("#stripReset").textContent, "—");
  assert.equal(el("#devStatusStrip").classList.contains("reset-hidden"), true);

  const ctx = loadApp();
  ctx.host.state.preview = false;
  ctx.host.state.selected = DEV;
  ctx.host.state.devices = [{ dev_id: DEV, connected: true }];
  ctx.host.state.sysinfo = {};
  ctx.host.renderStatusStrip();
  assert.equal(ctx.el("#stripResetCell").hidden, true);
});

test("断连：保留上次值并追加「· 离线」", () => {
  const normal = render({ reset: "上电(1)", connected: false });
  assert.equal(normal.el("#stripResetCell").hidden, false);
  assert.equal(normal.el("#stripReset").textContent, "掉电重启 / 上电复位 · 离线");
  assert.equal(normal.el("#stripReset").classList.contains("bad"), false);

  const wdt = render({ reset: "中断看门狗(3)", connected: false });
  assert.equal(wdt.el("#stripReset").textContent, "软件看门狗复位 · 离线");
  assert.equal(wdt.el("#stripReset").classList.contains("bad"), true);
  assert.match(wdt.el("#stripReset").title, /设备反复重启/);
});

test("七格全显示时列数为 7，任一可选格隐藏时列数随之减少", () => {
  const full = render({
    flash: 16384,
    wifi: { connected: true, ssid: "home", ip: "192.168.1.42", at: 1 },
    reset: "上电(1)",
  });
  assert.equal(full.el("#stripFlash").hidden, false);
  assert.equal(full.el("#stripWifi").hidden, false);
  assert.equal(full.el("#stripResetCell").hidden, false);
  for (const cls of ["flash-hidden", "wifi-hidden", "reset-hidden"]) {
    assert.equal(full.el("#devStatusStrip").classList.contains(cls), false, `${cls} 不应存在`);
  }

  const noWifi = render({ flash: 16384, reset: "上电(1)" });
  assert.equal(noWifi.el("#devStatusStrip").classList.contains("wifi-hidden"), true);
  assert.equal(noWifi.el("#devStatusStrip").classList.contains("flash-hidden"), false);
  assert.equal(noWifi.el("#devStatusStrip").classList.contains("reset-hidden"), false);

  const fixedPlusReset = render();
  assert.equal(fixedPlusReset.el("#devStatusStrip").classList.contains("flash-hidden"), true);
  assert.equal(fixedPlusReset.el("#devStatusStrip").classList.contains("wifi-hidden"), true);
  assert.equal(fixedPlusReset.el("#devStatusStrip").classList.contains("reset-hidden"), false);

  const onlyFixed = render({ reset: null });
  assert.equal(onlyFixed.el("#devStatusStrip").classList.contains("reset-hidden"), true);
});

test("index.html 状态条末尾是默认 hidden 的第 7 格「上次复位」", () => {
  const html = readText("templates/index.html");
  const strip = html.match(/<div class="dev-status-strip[^"]*"[\s\S]*?<\/div>\s*<!-- 详细信息/);
  assert.ok(strip, "状态条后必须紧跟「详细信息」");
  assert.match(strip[0], /<div id="stripResetCell" hidden><span data-i18n="ui\.last_reset">上次复位<\/span><b id="stripReset">—<\/b><\/div>/);
  assert.ok(strip[0].indexOf('id="stripResetCell"') > strip[0].indexOf('id="stripWifi"'));
  // 详细信息里的 reset 行保持原样，不在此改动范围。
  assert.match(html, /<details class="dev-detail" id="sysDetail">/);
});

test("≤760 px 布局断言：状态条 7 格不溢出、无横向滚动", () => {
  const css = readText("static/style.css");
  assert.ok(/@media \(min-width: 761px\)\s*\{\s*\.dev-status-strip\s*\{\s*grid-template-columns:\s*repeat\(7,\s*minmax\(0,\s*1fr\)\);/.test(css),
    "宽屏 7 格平分整行");
  assert.ok(/\.dev-status-strip\.wifi-hidden\.flash-hidden\.reset-hidden\s*\{\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/.test(css),
    "可选三格隐藏时 4 格平分整行");
  assert.ok(/@media \(max-width: 760px\)\s*\{\s*\.dev-status-strip\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);\s*\}\s*\}/.test(css),
    "≤760 px 应切为 2 列，避免 7 格横向溢出");
  assert.ok(/\.dev-status-strip > div\s*\{[^}]*min-width:\s*0;/.test(css), "状态条格允许收缩");
  assert.ok(/\.dev-status-strip b\s*\{[^}]*overflow-wrap:\s*anywhere;/.test(css), "状态条值允许换行");
  // 告警态红字沿用现有 .bad 规则。
  assert.ok(/\.dev-status-strip b\.bad\s*\{\s*color:\s*var\(--warn\);\s*\}/.test(css), "告警态沿用 .bad 红字");
});
