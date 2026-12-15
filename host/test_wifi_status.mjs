// WS-793：设备页状态条第 5 项（WiFi）的三态回归用例。
//
// 运行：cd host && node --test test_wifi_status.mjs
//
// 断言对象是 host/static/app.js 里的**生产函数**（renderStatusStrip /
// wifiStripText），DOM 桩来自 app_harness.mjs，浏览器里跑的就是同一份代码。
// 最容易错的一条是「超时 ≠ 未连接」：没有 WiFi 记录时必须整项隐藏。
import test from "node:test";
import assert from "node:assert/strict";

import { loadApp } from "./app_harness.mjs";

const DEV = "aa:bb";

/** 装上设备页状态条需要的 state，再跑生产 renderStatusStrip。 */
function render({ wifi, connected = true, info = undefined, infoPresent = true, flash } = {}) {
  const ctx = loadApp();
  const { host, el } = ctx;
  host.state.preview = false;
  host.state.selected = DEV;
  host.state.devices = [{ dev_id: DEV, connected, name: "Deck", address: "aa:bb" }];
  host.state.cfg = { fw: { version: "1.3.30", ...(flash !== undefined ? { flash } : {}) } };

  const record = info !== undefined
    ? info
    : {
        ok: true, supported: true, at: 1700000000,
        display: { uptime: "3 小时 12 分", heap: "96 KB", reset: "上电(1)", nvs: "可用" },
        ...(wifi ? { wifi } : {}),
      };
  host.state.sysinfo = infoPresent && record ? { [DEV]: record } : {};

  host.renderStatusStrip();
  return { ctx, host, el };
}

test("已连接：显示 SSID · IP，与配网页返回值逐字一致", () => {
  const { el, host } = render({
    wifi: { connected: true, ssid: "home", ip: "192.168.1.42", at: 1 },
  });

  assert.equal(el("#stripWifi").hidden, false);
  assert.equal(el("#stripWifiValue").textContent, "home · 192.168.1.42");
  assert.equal(el("#devStatusStrip").classList.contains("wifi-hidden"), false);
  // 前四项不受影响。
  assert.equal(el("#stripConn").textContent, "已连接");
  assert.equal(el("#stripUptime").textContent, "3 小时 12 分");
  assert.equal(el("#stripHeap").textContent, "96 KB");
  assert.equal(el("#stripFw").textContent, "1.3.30");
  // 纯函数本身也断言一次：文案不是 DOM 桩凑出来的。
  assert.equal(
    host.wifiStripText({ wifi: { connected: true, ssid: "home", ip: "192.168.1.42" } }, true),
    "home · 192.168.1.42",
  );
});

test("未连接：显示「未连接」置灰，不出现 0.0.0.0", () => {
  const { el } = render({
    wifi: { connected: false, ssid: "", ip: "", at: 1 },
  });

  assert.equal(el("#stripWifi").hidden, false);
  assert.equal(el("#stripWifiValue").textContent, "未连接");
  assert.equal(el("#stripWifiValue").classList.contains("muted"), true);
  assert.ok(!el("#stripWifiValue").textContent.includes("0.0.0.0"));
});

test("无记录（旧固件 / 还没采到 / 超时）：整项隐藏，不渲染成「未连接」", () => {
  const { el } = render({ wifi: null });

  assert.equal(el("#stripWifi").hidden, true);
  assert.equal(el("#stripWifiValue").textContent, "—");
  // 四列铺满，不留空列。
  assert.equal(el("#devStatusStrip").classList.contains("wifi-hidden"), true);
  // 其余四项照旧。
  assert.equal(el("#stripUptime").textContent, "3 小时 12 分");
});

test("从未有采样记录：同样整项隐藏", () => {
  const { el } = render({ info: null, infoPresent: false });

  assert.equal(el("#stripWifi").hidden, true);
  assert.equal(el("#devStatusStrip").classList.contains("wifi-hidden"), true);
});

test("旧固件（SYSINFO 不支持）且有上次 WiFi：仍显示上次值并标注离线", () => {
  const { el } = render({
    info: {
      ok: false, supported: false, at: 1, reason: "timeout",
      wifi: { connected: true, ssid: "home", ip: "192.168.1.42", at: 1 },
    },
    connected: false,
  });

  assert.equal(el("#stripWifi").hidden, false);
  assert.equal(el("#stripWifiValue").textContent, "home · 192.168.1.42 · 离线");
});

test("BLE 断开：保留上次 SSID · IP 并标注「离线」，不变成「未连接」", () => {
  const { el } = render({
    connected: false,
    wifi: { connected: true, ssid: "home", ip: "192.168.1.42", at: 1 },
  });

  assert.equal(el("#stripWifi").hidden, false);
  assert.equal(el("#stripWifiValue").textContent, "home · 192.168.1.42 · 离线");
  assert.ok(!el("#stripWifiValue").textContent.includes("未连接"));
});

test("断开且上次就是未连接：显示「未连接 · 离线」", () => {
  const { el } = render({
    connected: false,
    wifi: { connected: false, ssid: "", ip: "", at: 1 },
  });

  assert.equal(el("#stripWifiValue").textContent, "未连接 · 离线");
});

test("IP 为 0.0.0.0：只显示 SSID，绝不把 0.0.0.0 给用户看", () => {
  const { el } = render({
    wifi: { connected: true, ssid: "home", ip: "0.0.0.0", at: 1 },
  });

  assert.equal(el("#stripWifiValue").textContent, "home");
  assert.ok(!el("#stripWifiValue").textContent.includes("0.0.0.0"));
});

test("SSID 原样显示：中文、空格、逗号都不转义不截断", () => {
  const { el } = render({
    wifi: { connected: true, ssid: "我的 家,5G", ip: "10.0.0.2", at: 1 },
  });

  assert.equal(el("#stripWifiValue").textContent, "我的 家,5G · 10.0.0.2");
});

test("连上了但 SSID 与 IP 都不可用：按未知处理，不硬造文案", () => {
  const { el, host } = render({
    wifi: { connected: true, ssid: "", ip: "0.0.0.0", at: 1 },
  });

  assert.equal(host.wifiStripText({ wifi: { connected: true, ssid: "", ip: "0.0.0.0" } }, true), null);
  assert.equal(el("#stripWifi").hidden, true);
});

// WS-820：闪存容量格（读 state.cfg.fw.flash，KB）。
test("闪存 16384 KB：显示 16 MB，且与 WiFi 各自独立显示", () => {
  const { el } = render({
    flash: 16384,
    wifi: { connected: true, ssid: "home", ip: "192.168.1.42", at: 1 },
  });

  assert.equal(el("#stripFlash").hidden, false);
  assert.equal(el("#stripFlashValue").textContent, "16 MB");
  assert.equal(el("#devStatusStrip").classList.contains("flash-hidden"), false);
  assert.equal(el("#stripWifi").hidden, false);
});

test("闪存 4096 KB：显示 4 MB", () => {
  const { el } = render({ flash: 4096 });

  assert.equal(el("#stripFlash").hidden, false);
  assert.equal(el("#stripFlashValue").textContent, "4 MB");
});

test("闪存为 0 / 缺失 / 非数字：整格隐藏，不显示 0 MB", () => {
  for (const flash of [0, undefined, null, "abc"]) {
    const { el } = render({ flash });

    assert.equal(el("#stripFlash").hidden, true, `flash=${String(flash)} 应隐藏`);
    assert.equal(el("#stripFlashValue").textContent, "—");
    assert.equal(el("#devStatusStrip").classList.contains("flash-hidden"), true);
    assert.ok(!el("#stripFlashValue").textContent.includes("0 MB"));
  }
});

test("非标准容量按 Math.round(kb/1024) 输出，不硬编码白名单", () => {
  const { el } = render({ flash: 32768 });

  assert.equal(el("#stripFlash").hidden, false);
  assert.equal(el("#stripFlashValue").textContent, "32 MB");
});

test("BLE 断开：闪存格保留上次值，不清空", () => {
  const { el } = render({ connected: false, flash: 16384 });

  assert.equal(el("#stripFlash").hidden, false);
  assert.equal(el("#stripFlashValue").textContent, "16 MB");
});
