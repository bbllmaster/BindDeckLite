// WS-732：「配网中」五个渲染分支的回归用例。
//
// 运行：cd host && node --test test_portal_state.mjs
//
// 背景：点「进入配网模式」后设备主动断 BLE，默认 5 分钟、最长 30 分钟。以前
// 90 秒后设备行就消失，顶栏变成「未发现设备」，主区域切回默认配置预览——用户
// 被引导去查供电，而设备就在桌上、热点还开着。
//
// 本文件在假 DOM 上加载**生产** static/app.js + static/portal_state.js，直接调
// 它们真实渲染出来的顶栏 / 侧栏行 / 按键页提示 / 按钮门控。判定逻辑没有在这里
// 复制一份：把 portal_state.js 的任何一条分支删掉、或者 app.js 不再调用它，这
// 里的用例就会变红。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import PortalState from "./static/portal_state.js";

const STATIC_DIR = new URL("./static/", import.meta.url);
const ZH = JSON.parse(readFileSync(new URL("../locales/zh-CN.json", STATIC_DIR), "utf8"));

/* ---------------- 最小 DOM 桩 ---------------- */

function makeEl(sel = "") {
  const el = {
    _sel: sel,
    tagName: String(sel || "div").toUpperCase(),
    dataset: {}, style: {}, attributes: {}, children: [],
    textContent: "", _html: "", title: "", value: "", checked: false,
    hidden: false, disabled: false, tabIndex: 0,
    classList: {
      _set: new Set(),
      add(...c) { c.forEach((x) => this._set.add(x)); },
      remove(...c) { c.forEach((x) => this._set.delete(x)); },
      toggle(c, on) {
        if (on === undefined) this._set.has(c) ? this._set.delete(c) : this._set.add(c);
        else if (on) this._set.add(c);
        else this._set.delete(c);
      },
      contains(c) { return this._set.has(c); },
    },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    insertBefore(c, ref) {
      const i = ref ? this.children.indexOf(ref) : -1;
      c.parentNode = this;
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      return c;
    },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.parentNode = null;
      return c;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    querySelector(s) { return makeEl(s); },
    querySelectorAll() { return []; },
    get options() { return this.children.filter((c) => c.tagName === "OPTION"); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    removeAttribute(k) { delete this.attributes[k]; },
    focus() {}, insertAdjacentHTML() {}, closest() { return null; },
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 0, width: 0 }; },
    scrollTop: 0, scrollHeight: 0, clientHeight: 0,
  };
  Object.defineProperty(el, "innerHTML", {
    get() { return el._html; },
    set(v) { el._html = String(v); if (v === "") el.children.length = 0; },
  });
  Object.defineProperty(el, "className", {
    get() { return [...el.classList._set].join(" "); },
    set(v) { el.classList._set = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  return el;
}

/** 把测试要检查的节点预先登记，其余 `$("<sel>")` 由桩按需创建。 */
const REGISTER = [
  "#statusDot", "#statusText", "#statusSub",
  "#deviceList", "#keysPortalNote",
  "#btnApply", "#btnPing", "#btnRefresh", "#btnPortal", "#btnReboot",
  "#btnSleepNow", "#sleepWake", "#sleepBlocked",
  "#cfgStatus", "#cfgPopover", "#noticeCenter", "#logList", "#logEmpty",
];

async function loadApp() {
  const registry = {};
  const document = {
    body: makeEl("body"),
    documentElement: makeEl("html"),
    querySelector(sel) {
      if (!registry[sel]) registry[sel] = makeEl(sel);
      return registry[sel];
    },
    querySelectorAll(sel) { return []; },
    getElementById(id) { return this.querySelector("#" + id); },
    createElement(tag) { return makeEl(tag); },
    createTextNode(t) { return { textContent: t }; },
    addEventListener() {}, removeEventListener() {},
  };
  REGISTER.forEach((sel) => { registry[sel] = makeEl(sel); });
  registry["#cfgPopover"].hidden = true;
  registry["#keysPortalNote"].hidden = true;

  const sandbox = {
    document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    fetch: async () => { throw new Error("no network in the harness"); },
    navigator: { userAgent: "node" },
    location: { href: "http://127.0.0.1/", search: "" },
    alert() {},
    confirm() { return false; },
    addEventListener() {}, removeEventListener() {},
    URLSearchParams,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  const run = (name) => vm.runInContext(
    readFileSync(new URL(name, STATIC_DIR), "utf8"), sandbox, { filename: name });
  run("i18n.js");
  sandbox.i18n.setMessages(ZH, "zh-CN");
  run("log_follow.js");
  run("log_device.js");
  run("log_export.js");
  run("reconnect_sync.js");
  run("cfg_status.js");
  run("device_row.js");
  run("portal_state.js");
  run("keys.js");
  run("ota_compat.js");

  const appSrc = readFileSync(new URL("app.js", STATIC_DIR), "utf8");
  vm.runInContext(appSrc + `
globalThis.__host = {
  state, renderTopbar, renderDevices, renderPortalNote, applyPortalLock,
  portalBlocked, sleepNowGate,
};
`, sandbox, { filename: "app.js" });

  const host = sandbox.__host;
  assert.ok(host, "app.js 没有导出宿主函数");

  // init() 在加载时就发了请求（harness 里全部失败）；等它的拒绝链跑完。
  await new Promise((resolve) => setImmediate(resolve));

  return { host, registry, sandbox };
}

/** 最小可渲染状态：选中一台本来已连接、本机有存档的设备。 */
function prime(host, devOver) {
  const dev = Object.assign({
    dev_id: "A1B2",
    name: "Desk",
    address: "AA:BB:CC:DD:EE:FF",
    connected: true,
    last_error: null,
    chip: "ESP32",
    fw: { version: "1.3.15", chip: "ESP32" },
    bond: { bound: true, addr: "" },
    read: null,
  }, devOver || {});
  host.state.preview = false;
  host.state.selected = dev.dev_id;
  host.state.selectedConnected = !!dev.connected;
  host.state.devices = [dev];
  host.state.deviceRows = new Map();
  host.state.ota = null;
  host.state.readStatus = {};
  host.state.reconnectDirty = {};
  host.state.pendingIgnored = {};
  host.state.reconnectSynced = {};
  host.state.connSince = {};
  host.state.lastPress = {};
  host.state.scan = null;
  host.state.cfg = {
    name: dev.name,
    trusted: true,
    chip: "ESP32",
    layout: 1,
    pins: [13, 12, 14, 27, 32, 33, 25, 26, 4],
    keys: [],
    encoder: { mode: 0, inverted: false, actions: { CW: { type: "none" }, CCW: { type: "none" } } },
    sleep: { enabled: true, minutes: 5 },
    fw: dev.fw,
  };
  const applied = JSON.parse(JSON.stringify(host.state.cfg));
  host.state.buckets = new Map([[dev.dev_id, {
    cfg: host.state.cfg, applied, lastResult: null, lastApply: null,
    ota: null, otaFile: null, otaStep: null,
  }]]);
  return dev;
}

/** 配网中的一台设备（`/api/status` 的字段原样）。 */
function portalDev(over) {
  return Object.assign({
    connected: false,
    expected_offline: "portal",
    expected_offline_age: 12.0,
    expected_offline_soft: false,
    last_error: { at: 1, kind: "BleakDeviceNotFoundError", text: "设备不在范围内" },
  }, over || {});
}

/** 一次完整渲染：顶栏 + 侧栏 + 按键页提示 + 按钮门控。 */
function renderAll(host, registry, dev, status) {
  host.renderTopbar(dev, status || { ble_ok: true });
  host.renderDevices();
  host.renderPortalNote();
  host.applyPortalLock();
  return {
    text: registry["#statusText"].textContent,
    sub: registry["#statusSub"].textContent,
    dot: registry["#statusDot"].className,
    row: registry["#deviceList"].children[0],
    note: registry["#keysPortalNote"],
  };
}

const btn = (registry, id) => registry["#" + id];

/* ---------------- 用例 ---------------- */

test("配网中：顶栏「配网中」+ 热点名，侧栏行仍在且琥珀点，按钮置灰带 title", async () => {
  const { host, registry } = await loadApp();
  const dev = prime(host, portalDev());

  const out = renderAll(host, registry, dev);

  assert.equal(out.text, ZH["ui.portal_topbar"], "顶栏主文案必须是「配网中」");
  assert.equal(out.sub, "热点 BindDeckLite-A1B2 · 通常 5 分钟内自动恢复");
  assert.equal(out.dot, "dot portal", "顶栏圆点走配网琥珀色");

  assert.ok(out.row, "侧栏必须还有这一行——设备并没有不见");
  assert.equal(out.row._sub.textContent, "配网中 · 热点 BindDeckLite-A1B2");
  assert.equal(out.row._sub.className, "portal");
  assert.equal(out.row._dot.className, "dot portal");
  assert.equal(out.row._name.textContent, "Desk", "名字取本机存档，不是 dev_id");

  assert.equal(out.note.hidden, false);
  assert.match(out.note.textContent, /上次存档/);

  ["btnApply", "btnPing", "btnRefresh", "btnReboot", "btnPortal"].forEach((id) => {
    assert.equal(btn(registry, id).disabled, true, `${id} 在配网期间必须置灰`);
    assert.equal(btn(registry, id).title, ZH["ui.portal_action_title"]);
  });
  assert.equal(host.sleepNowGate().reason, "ui.portal_action_title");
  assert.equal(host.portalBlocked(), true);
});

test("满 5 分钟：副文案改成「可能已在手机延长」，行与按钮都不回落", async () => {
  const { host, registry } = await loadApp();
  const dev = prime(host, portalDev({
    expected_offline_age: 301.0,
    expected_offline_soft: true,
  }));

  const out = renderAll(host, registry, dev);

  assert.equal(out.text, ZH["ui.portal_topbar"]);
  assert.equal(out.sub, "热点 BindDeckLite-A1B2 · 配网中（可能已在手机延长）");
  assert.ok(out.row, "5 分钟后行仍然保留");
  assert.equal(out.row._sub.className, "portal");
  assert.equal(btn(registry, "btnApply").disabled, true);
});

test("满 30 分钟：回落成普通「未连接」，行保留、重新扫描可用（按钮恢复）", async () => {
  const { host, registry } = await loadApp();
  // WS-736：后端在硬上限处只清 expected_offline，设备行继续保留。这里额外
  // 模拟一条还没刷新的旧响应（记录字段还在、age 已到硬上限），确认界面自己
  // 也不会把「配网中」钉住。
  const dev = prime(host, portalDev({
    expected_offline_age: PortalState.HARD_SECONDS,
    expected_offline_soft: true,
    // 硬上限之后就是一条普通的「未连接」，不再挂着配网期间的连接失败原因。
    last_error: null,
  }));

  const out = renderAll(host, registry, dev);

  assert.equal(out.text, ZH["ui.disconnected"]);
  assert.equal(out.dot, "dot warn");
  assert.equal(out.sub, "Desk · 固件 1.3.15 · ESP32");
  assert.equal(out.row._sub.textContent, "AA:BB:CC:DD:EE:FF", "副标题回到地址");
  assert.equal(out.note.hidden, true);
  assert.equal(btn(registry, "btnApply").disabled, false);
  assert.equal(host.portalBlocked(), false);
});

test("重连清除：已连上时即使记录还在，也不再是「配网中」", async () => {
  const { host, registry } = await loadApp();
  const dev = prime(host, portalDev({ connected: true }));

  const out = renderAll(host, registry, dev);

  assert.equal(out.text, ZH["ui.connected"]);
  assert.equal(out.dot, "dot ok");
  assert.equal(out.row._sub.textContent, "AA:BB:CC:DD:EE:FF");
  assert.equal(out.note.hidden, true);
  assert.equal(btn(registry, "btnApply").disabled, false);
});

test("sent:false / 旧后端：没有记录时与改动前逐字一致", async () => {
  const { host, registry } = await loadApp();
  const dev = prime(host, { connected: false, last_error: null });

  const out = renderAll(host, registry, dev);

  assert.equal(out.text, ZH["ui.disconnected"]);
  assert.equal(out.dot, "dot warn");
  assert.equal(out.sub, "Desk · 固件 1.3.15 · ESP32");
  assert.equal(out.row._sub.textContent, "AA:BB:CC:DD:EE:FF");
  assert.equal(out.note.hidden, true);
  assert.equal(out.note.textContent, "");
  assert.equal(btn(registry, "btnApply").disabled, false);
  assert.equal(host.portalBlocked(), false);
});
