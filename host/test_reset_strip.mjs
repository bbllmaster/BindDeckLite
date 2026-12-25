// WS-845：设备页状态条第 7 项「上次复位」回归用例。
//
// 运行：cd host && node --test test_reset_strip.mjs
//
// 断言对象是 host/static/app.js 里的**生产函数**（renderStatusStrip /
// resetStripText），DOM 桩来自 app_harness.mjs，浏览器里跑的就是同一份代码。
// 复位码文案由真实的 host/app.py.reset_reason_text() 生成（同一事实源），
// 避免测试把错误的码表固化成预期；另有前后端逐码一致性用例防漂移。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadApp, readText, HOST_DIR } from "./app_harness.mjs";

const DEV = "aa:bb";

/** 从真实后端取 esp_reset_reason() 文案，不在测试里复制生产码表。
 *  Windows runner 的 Python stdout 默认 cp1252，无法写出 RESET_REASON_TEXT 的中文；
 *  同时用 -X utf8 与 PYTHONIOENCODING 强制 UTF-8，避免子进程因编码失败。 */
const BACKEND_RESETS = JSON.parse(execFileSync("python", [
  "-X", "utf8",
  "-c",
  "import app, json; print(json.dumps({str(c): app.reset_reason_text(c) for c in list(range(16)) + [99]}, ensure_ascii=False))",
], {
  cwd: fileURLToPath(HOST_DIR),
  encoding: "utf8",
  env: { ...process.env, PYTHONIOENCODING: "utf-8" },
}));

/** ESP-IDF 5.5 esp_reset_reason_t 真实码值锚点：防止前后端一起改错。 */
const ESP_IDF_ANCHORS = {
  2: "外部复位", 3: "软件重启", 4: "软件崩溃（panic）",
  5: "中断看门狗", 6: "任务看门狗", 7: "看门狗",
  8: "深度睡眠唤醒", 9: "掉电（欠压）", 11: "USB 复位",
};
const WDT_CODES = [5, 6, 7];
const labelOf = (code) => BACKEND_RESETS[String(code)].replace(/\(\d+\)$/, "");

/** 装上设备页状态条需要的 state，再跑生产 renderStatusStrip。 */
function render(opts = {}) {
  const { connected = true, supported = true, flash, wifi } = opts;
  const reset = "reset" in opts ? opts.reset : BACKEND_RESETS["1"];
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

test("后端锚点：真实 app.py 文案与 ESP-IDF 5.5 esp_reset_reason_t 码值一致", () => {
  for (const [code, label] of Object.entries(ESP_IDF_ANCHORS)) {
    assert.equal(BACKEND_RESETS[code], `${label}(${code})`);
  }
});

test("前后端逐码一致：0–15 的 strip 文案与 app.py reset_reason_text() 对齐，仅 5/6/7 告警", () => {
  const { host } = render();
  for (let code = 1; code <= 15; code++) {
    const backend = BACKEND_RESETS[String(code)];
    const expected = labelOf(code);
    const bad = WDT_CODES.includes(code);
    for (const reset of [backend, code]) {
      const pure = host.resetStripText({ display: { reset } }, true);
      assert.ok(pure, `code=${code} 不应隐藏`);
      assert.equal(pure.text, expected, `code=${code} 文案应与后端一致`);
      assert.equal(pure.bad, bad, `code=${code} 告警态错误`);
      assert.equal(pure.title, bad ? "设备反复重启，检查引脚 / 电源 / 看门狗配置" : "");
    }
    const { el } = render({ reset: backend });
    assert.equal(el("#stripResetCell").hidden, false, `code=${code} 应显示`);
    assert.equal(el("#stripReset").textContent, expected, `code=${code} 首屏文案应与后端一致`);
    assert.equal(el("#stripReset").classList.contains("bad"), bad, `code=${code} 首屏告警态错误`);
    assert.equal(el("#stripReset").title, bad ? "设备反复重启，检查引脚 / 电源 / 看门狗配置" : "");
  }
  // 0 / 未知码按后端输出也不显示。
  assert.equal(host.resetStripText({ display: { reset: BACKEND_RESETS["0"] } }, true), null);
  assert.equal(host.resetStripText({ display: { reset: BACKEND_RESETS["99"] } }, true), null);
});

test("reset=1（上电）：末尾出现「上次复位」格，正常色", () => {
  const { el, host } = render({ reset: BACKEND_RESETS["1"] });

  assert.equal(el("#stripResetCell").hidden, false);
  assert.equal(el("#stripReset").textContent, labelOf(1));
  assert.equal(el("#stripReset").classList.contains("bad"), false);
  assert.equal(el("#stripReset").title, "");
  assert.equal(el("#devStatusStrip").classList.contains("reset-hidden"), false);
  const pure = host.resetStripText({ display: { reset: BACKEND_RESETS["1"] } }, true);
  assert.equal(pure.text, labelOf(1));
  assert.equal(pure.bad, false);
  assert.equal(pure.title, "");
  // 其余格不受影响。
  assert.equal(el("#stripConn").textContent, "已连接");
  assert.equal(el("#stripUptime").textContent, "3 小时 12 分");
  assert.equal(el("#stripHeap").textContent, "96 KB");
  assert.equal(el("#stripFw").textContent, "1.3.30");
});

test("reset=5 / 6 / 7（中断 / 任务 / 通用看门狗）：.bad 红字 + 反复重启 title", () => {
  for (const code of WDT_CODES) {
    for (const reset of [BACKEND_RESETS[String(code)], code]) {
      const { el } = render({ reset });

      assert.equal(el("#stripResetCell").hidden, false, `reset=${String(reset)} 应显示`);
      assert.equal(el("#stripReset").textContent, labelOf(code));
      assert.equal(el("#stripReset").classList.contains("bad"), true);
      assert.match(el("#stripReset").title, /设备反复重启/);
      assert.match(el("#stripResetCell").title, /设备反复重启/);
    }
  }
});

test("reset=2 / 3 / 4 / 8 / 9 / 11（非看门狗）：各自中文文案，且不加告警态", () => {
  for (const code of [2, 3, 4, 8, 9, 11]) {
    const { el } = render({ reset: BACKEND_RESETS[String(code)] });

    assert.equal(el("#stripResetCell").hidden, false, `code=${code} 应显示`);
    assert.equal(el("#stripReset").textContent, labelOf(code));
    assert.equal(el("#stripReset").classList.contains("bad"), false);
    assert.equal(el("#stripReset").title, "");
  }
});

test("0 / 其它码 / 空值 / 未知文案：整格隐藏", () => {
  for (const reset of [0, "0", BACKEND_RESETS["0"], "未知",
                        BACKEND_RESETS["99"], 99, "", null, undefined, "abc"]) {
    const { el } = render({ reset });

    assert.equal(el("#stripResetCell").hidden, true, `reset=${String(reset)} 应隐藏`);
    assert.equal(el("#stripReset").textContent, "—");
    assert.equal(el("#stripReset").classList.contains("bad"), false);
    assert.equal(el("#devStatusStrip").classList.contains("reset-hidden"), true);
  }
});

test("旧固件（info.supported === false / 无 SYS:）：整格隐藏", () => {
  const { el } = render({ supported: false, reset: BACKEND_RESETS["1"], connected: false });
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
  const normal = render({ reset: BACKEND_RESETS["1"], connected: false });
  assert.equal(normal.el("#stripResetCell").hidden, false);
  assert.equal(normal.el("#stripReset").textContent, labelOf(1) + " · 离线");
  assert.equal(normal.el("#stripReset").classList.contains("bad"), false);

  const wdt = render({ reset: BACKEND_RESETS["6"], connected: false });
  assert.equal(wdt.el("#stripReset").textContent, labelOf(6) + " · 离线");
  assert.equal(wdt.el("#stripReset").classList.contains("bad"), true);
  assert.match(wdt.el("#stripReset").title, /设备反复重启/);
});

test("七格全显示时列数为 7，任一可选格隐藏时列数随之减少", () => {
  const full = render({
    flash: 16384,
    wifi: { connected: true, ssid: "home", ip: "192.168.1.42", at: 1 },
    reset: BACKEND_RESETS["1"],
  });
  assert.equal(full.el("#stripFlash").hidden, false);
  assert.equal(full.el("#stripWifi").hidden, false);
  assert.equal(full.el("#stripResetCell").hidden, false);
  for (const cls of ["flash-hidden", "wifi-hidden", "reset-hidden"]) {
    assert.equal(full.el("#devStatusStrip").classList.contains(cls), false, `${cls} 不应存在`);
  }

  const noWifi = render({ flash: 16384, reset: BACKEND_RESETS["1"] });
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
