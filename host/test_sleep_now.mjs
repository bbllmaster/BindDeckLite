// WS-707：「现在休眠…」按钮门控与确认框的回归用例。
//
// 运行：cd host && node --test test_sleep_now.mjs
//
// 背景：电脑蓝牙连着设备时固件永远不自动休眠（每轮刷新空闲计时），所以「这几
// 颗键到底能不能叫醒它」只能手动点一次。这一次必须保证设备醒得回来，因此按钮
// 的门控比别的按钮都严：未连接 / 固件 < 1.3.15 / 未信任存档 / 有未下发改动 /
// 没有可唤醒输入 / OTA 进行中，任一成立都要置灰并写明原因，且一条
// CMD:SLEEPNOW 都不发。
//
// 本文件在假 DOM 上加载**生产** static/app.js，直接调它的 sleepNowGate() /
// renderSleepWake() / sleepConfirmText() / requestSleepNow()。断言的是真实
// 判定与真实渲染结果，没有在这里复制门控或文案拼装逻辑：把 app.js 里任一条
// 门控删掉，对应用例就会变红。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const STATIC_DIR = new URL("./static/", import.meta.url);

/* ---------------- 最小 DOM 桩 ---------------- */

function makeEl(sel = "") {
  const el = {
    _sel: sel,
    tagName: String(sel || "div").toUpperCase(),
    dataset: {},
    style: {},
    classList: {
      _set: new Set(),
      add(...c) { c.forEach((x) => this._set.add(x)); },
      remove(...c) { c.forEach((x) => this._set.delete(x)); },
      toggle(c, on) {
        if (on === undefined) {
          this._set.has(c) ? this._set.delete(c) : this._set.add(c);
        } else if (on) this._set.add(c);
        else this._set.delete(c);
      },
      contains(c) { return this._set.has(c); },
    },
    textContent: "",
    _html: "",
    title: "",
    type: "",
    value: "",
    checked: false,
    hidden: false,
    disabled: false,
    attributes: {},
    children: [],
    addEventListener() {},
    removeEventListener() {},
    appendChild(c) { this.children.push(c); return c; },
    insertBefore(c) { this.children.push(c); return c; },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      return c;
    },
    querySelector(s) { return makeEl(s); },
    querySelectorAll() { return []; },
    get options() { return this.children.filter((c) => c.tagName === "OPTION"); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    removeAttribute(k) { delete this.attributes[k]; },
    focus() {},
    insertAdjacentHTML() {},
    closest() { return null; },
    remove() {},
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 0, width: 0 }; },
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
  };
  Object.defineProperty(el, "innerHTML", {
    get() { return el._html; },
    set(v) { el._html = v; if (v === "") el.children.length = 0; },
  });
  Object.defineProperty(el, "className", {
    get() { return [...el.classList._set].join(" "); },
    set(v) { el.classList._set = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  return el;
}

/** C3 默认引脚：GPIO0–5 能唤醒，7/8 与编码器按压（GPIO10）不能。 */
const C3_PINS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
/** 经典 ESP32 默认引脚：只有按键 1（GPIO13）单键唤醒，其余 RTC 键需同时按住。 */
const ESP32_PINS = [13, 12, 14, 27, 32, 33, 25, 26, 4];

/** 与 app.py wake_inputs() 同形状的可唤醒数据（C3 默认引脚）。 */
function c3Wake() {
  return {
    wake: [0, 1, 2, 3, 4, 5],
    no_wake: [
      { index: 6, pin: 6, reason: "non-rtc" },
      { index: 7, pin: 7, reason: "non-rtc" },
      { index: 8, pin: 8, reason: "non-rtc" },
      { index: 9, pin: 10, reason: "non-rtc" },
    ],
  };
}

/** 经典 ESP32 默认引脚的可唤醒数据：ext1 那一档要一起按住。 */
function esp32Wake() {
  return {
    wake: [0],
    no_wake: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({
      index: i, pin: ESP32_PINS[i], reason: "ext1-all-low",
    })).concat([{ index: 9, pin: 5, reason: "non-rtc" }]),
  };
}

/** 所有输入都在非 RTC 脚上：一颗能唤醒的键都没有。 */
function noWake() {
  return {
    wake: [],
    no_wake: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({
      index: i, pin: 19, reason: "range",
    })).concat([{ index: 9, pin: 5, reason: "non-rtc" }]),
  };
}

function makeCfg(over) {
  return Object.assign({
    name: "t1",
    chip: "C3",
    trusted: true,
    layout: 1,                       // LAYOUT_ENCODER
    layout_supported: true,
    pins: C3_PINS.slice(),
    keys: [],
    encoder: { mode: 0, inverted: false, actions: { CW: { type: "none" }, CCW: { type: "none" } } },
    sleep: { enabled: true, minutes: 5 },
    tz: "",
    gesture_enabled: true,
    gesture_supported: true,
    fw: { version: "1.3.15", model: "Lite", chip: "C3", build: "", flash: 4096 },
  }, over || {});
}

async function loadApp() {
  const registry = {};
  const document = {
    body: makeEl("body"),
    documentElement: makeEl("html"),
    querySelector(sel) {
      if (!registry[sel]) registry[sel] = [makeEl(sel)];
      return registry[sel][0];
    },
    querySelectorAll(sel) { return registry[sel] || []; },
    getElementById(id) { return this.querySelector("#" + id); },
    createElement(sel) { return makeEl(sel); },
    createTextNode(t) { return { textContent: t }; },
    addEventListener() {},
    removeEventListener() {},
  };
  [
    "#sleepWake", "#sleepConnNote", "#sleepBlocked", "#btnSleepNow",
    "#sleepEnabled", "#sleepMinutes", "#btnApply", "#cfgStatus", "#cfgPopover",
    "#cfgStatusText", "#noticeCenter", "#logList", "#logEmpty", "#pinGrid",
    "#deviceList", "#statusDot", "#statusText", "#statusSub",
  ].forEach((sel) => { registry[sel] = [makeEl(sel)]; });
  registry["#cfgPopover"][0].hidden = true;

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
    location: { href: "http://127.0.0.1/" },
    alert() {},
    confirm() { return false; },
    addEventListener() {},
    removeEventListener() {},
    URLSearchParams,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  const run = (name) => vm.runInContext(
    readFileSync(new URL(name, STATIC_DIR), "utf8"), sandbox, { filename: name });
  run("i18n.js");
  sandbox.i18n.setMessages(
    JSON.parse(readFileSync(new URL("../locales/zh-CN.json", STATIC_DIR), "utf8")), "zh-CN");
  run("log_follow.js");
  run("log_device.js");
  run("log_export.js");
  run("reconnect_sync.js");
  run("cfg_status.js");
  run("keys.js");
  run("ota_compat.js");

  const appSrc = readFileSync(new URL("app.js", STATIC_DIR), "utf8");
  vm.runInContext(appSrc + `
globalThis.__host = {
  state, sleepNowGate, renderSleepWake, renderSleepNow, sleepConfirmText,
  requestSleepNow, sleepWakeData, formatWakeList, fwAtLeast,
};
`, sandbox, { filename: "app.js" });

  const host = sandbox.__host;
  assert.ok(host, "app.js 没有导出宿主函数");

  // init() 在加载时就发了请求（harness 里全部失败）；等它的拒绝链跑完。
  await new Promise((resolve) => setImmediate(resolve));

  return { host, registry, sandbox };
}

/** 一份可用的页面状态：已连接、可信、新固件、无待下发。 */
function prime(host, over) {
  const o = over || {};
  host.state.preview = false;
  host.state.selected = "t1";
  host.state.devices = [{ dev_id: "t1", connected: o.connected !== false }];
  host.state.selectedConnected = o.connected !== false;
  host.state.cfg = makeCfg(o.cfg);
  host.state.wakeInputs = o.wake === undefined ? c3Wake() : o.wake;
  host.state.wakeSupported = o.wakeSupported !== false;
  host.state.ota = o.ota || null;
  host.state.reconnectDirty = {};
  host.state.readStatus = {};
  host.state.pendingIgnored = {};
  host.state.reconnectSynced = {};
  host.state.connSince = {};
  // 已下发快照：默认与当前配置一致 → collectPending() 为空。
  const applied = o.applied === undefined ? JSON.parse(JSON.stringify(host.state.cfg)) : o.applied;
  host.state.buckets = new Map([["t1", {
    cfg: host.state.cfg, applied, lastResult: null, lastApply: null,
    ota: null, otaFile: null, otaStep: null,
  }]]);
  return host.state;
}

/** 把 /api/device/t1/sleep 换成假后端并记录调用。 */
function stubSleep(sandbox, reply) {
  const calls = [];
  sandbox.api = async (url, opts) => {
    calls.push({ url, opts });
    return reply || { ok: true, result: "ok", wake: "0,1,2,3,4,5" };
  };
  return calls;
}

/* ---------------- 用例：门控 ---------------- */

test("条件齐备：按钮可用、不显示置灰原因，可唤醒行仍按 #sleepWake 渲染", async () => {
  const { host, registry } = await loadApp();
  prime(host, {});

  host.renderSleepWake();

  const btn = registry["#btnSleepNow"][0];
  assert.equal(btn.disabled, false, "已连接 + 1.3.15 + 可信 + 无待下发 + 有可唤醒键 → 可点");
  assert.equal(registry["#sleepBlocked"][0].hidden, true, "可用时不该有置灰说明");
  assert.equal(host.sleepNowGate().ok, true);
  assert.match(registry["#sleepWake"][0].textContent, /按键 1–6/, "可唤醒行仍是 WS-542 那份文案");
  assert.equal(registry["#sleepWake"][0].hidden, false);
});

test("未连接：置灰并写「设备未连接」", async () => {
  const { host, registry } = await loadApp();
  prime(host, { connected: false });

  host.renderSleepWake();

  assert.equal(registry["#btnSleepNow"][0].disabled, true);
  assert.equal(host.sleepNowGate().reason, "ui.sleep_gate_offline");
  assert.match(registry["#sleepBlocked"][0].textContent, /设备未连接/);
  assert.equal(registry["#sleepBlocked"][0].hidden, false, "置灰时必须写明原因");
});

test("旧固件 1.3.14：置灰、写原因，且一条 CMD:SLEEPNOW 都不发", async () => {
  const { host, registry, sandbox } = await loadApp();
  prime(host, { cfg: { fw: { version: "1.3.14", model: "Lite", chip: "C3", build: "", flash: 4096 } } });
  const calls = stubSleep(sandbox);
  sandbox.confirm = () => {
    throw new Error("旧固件不该弹确认框");
  };

  host.renderSleepNow();
  assert.equal(registry["#btnSleepNow"][0].disabled, true);
  assert.equal(host.sleepNowGate().reason, "ui.sleep_gate_version");
  assert.match(registry["#sleepBlocked"][0].textContent, /1\.3\.15/);

  await host.requestSleepNow();
  assert.deepEqual(calls, [], "旧固件：请求根本不该发出去");
});

test("版本未读到（空字符串）：按「固件不够新」置灰，不冒险", async () => {
  const { host, registry } = await loadApp();
  prime(host, { cfg: { fw: { version: "", model: "", chip: "", build: "", flash: 0 } } });

  host.renderSleepNow();

  assert.equal(registry["#btnSleepNow"][0].disabled, true);
  assert.equal(host.sleepNowGate().reason, "ui.sleep_gate_version");
});

test("1.3.15 的预发布（1.3.15-dev）不算 1.3.15：与后端 version_tuple 同规则", async () => {
  const { host } = await loadApp();
  prime(host, { cfg: { fw: { version: "1.3.15-dev", model: "Lite", chip: "C3", build: "", flash: 4096 } } });

  assert.equal(host.fwAtLeast("1.3.15-dev", "1.3.15"), false);
  assert.equal(host.fwAtLeast("1.3.15", "1.3.15"), true);
  assert.equal(host.fwAtLeast("1.3.15+main.abc", "1.3.15"), true);
  assert.equal(host.sleepNowGate().ok, false);
});

test("未信任存档：置灰并提示先从设备读取", async () => {
  const { host, registry } = await loadApp();
  prime(host, { cfg: { trusted: false } });

  host.renderSleepNow();

  assert.equal(registry["#btnSleepNow"][0].disabled, true);
  assert.equal(host.sleepNowGate().reason, "ui.sleep_gate_untrusted");
  assert.match(registry["#sleepBlocked"][0].textContent, /从设备读取/);
});

test("有未下发的引脚修改：置灰并提示先应用配置", async () => {
  const { host, registry } = await loadApp();
  const applied = makeCfg();
  applied.pins = [19, 1, 2, 3, 4, 5, 6, 7, 8];   // 按键 1 改到 GPIO19（非 RTC）
  prime(host, { applied });

  host.renderSleepNow();

  assert.equal(registry["#btnSleepNow"][0].disabled, true);
  assert.equal(host.sleepNowGate().reason, "ui.sleep_gate_pending");
  assert.match(registry["#sleepBlocked"][0].textContent, /先应用配置/);
});

test("没有可唤醒输入：置灰并说明「休眠后只能拔插 USB」", async () => {
  const { host, registry } = await loadApp();
  prime(host, { wake: noWake() });

  host.renderSleepNow();

  assert.equal(registry["#btnSleepNow"][0].disabled, true);
  assert.equal(host.sleepNowGate().reason, "ui.sleep_gate_no_wake");
  assert.match(registry["#sleepBlocked"][0].textContent, /拔插 USB/);
});

test("OTA 进行中：沿用既有 OTA 锁文案，置灰", async () => {
  const { host, registry } = await loadApp();
  prime(host, { ota: { status: "uploading" } });

  host.renderSleepNow();

  assert.equal(registry["#btnSleepNow"][0].disabled, true);
  assert.equal(host.sleepNowGate().reason, "ui.locked_ota");
});

/* ---------------- 用例：确认框 ---------------- */

test("确认框：唤醒名单与 #sleepWake 逐字一致，并点名后果", async () => {
  const { host, registry } = await loadApp();
  prime(host, {});

  host.renderSleepWake();
  const wakeLine = registry["#sleepWake"][0].textContent;
  const confirmText = host.sleepConfirmText();

  assert.ok(wakeLine.includes(host.formatWakeList(c3Wake().wake)));
  assert.ok(confirmText.includes(host.formatWakeList(c3Wake().wake)),
    "确认框里的名单必须与可唤醒行同一份数据、同一套格式化");
  assert.match(confirmText, /立即断开蓝牙进入深睡/);
  assert.match(confirmText, /不保证发键/, "不能承诺「按一下就叫醒并发键」");
  assert.match(confirmText, /拔插 USB/);
});

test("经典 ESP32：ext1 那一档在确认框里写明「需同时按住」，不写单键", async () => {
  const { host } = await loadApp();
  prime(host, { wake: esp32Wake() });

  const text = host.sleepConfirmText();

  assert.match(text, /只有 按键 1 能叫醒它/, "ext0 指定的那一颗才是单键");
  assert.match(text, /需同时按住/, "ext1-all-low 那一档必须写「一起按住」");
  assert.match(text, /按键 2–9/);
});

/* ---------------- 用例：请求 ---------------- */

test("确认后 POST /api/device/<id>/sleep 并给出「已请求休眠」提示", async () => {
  const { host, sandbox, registry } = await loadApp();
  prime(host, {});
  const calls = stubSleep(sandbox, { ok: true, result: "ok", wake: "0,1,2,3,4,5" });
  let asked = null;
  sandbox.confirm = (text) => {
    asked = text;
    return true;
  };

  await host.requestSleepNow();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/device/t1/sleep");
  assert.equal(calls[0].opts.method, "POST");
  assert.ok(asked && asked.includes(host.formatWakeList(c3Wake().wake)));
  assert.equal(registry["#noticeCenter"][0].children.length, 1, "成功要有一条提示");
});

test("用户取消确认框：一条请求都不发", async () => {
  const { host, sandbox } = await loadApp();
  prime(host, {});
  const calls = stubSleep(sandbox);
  sandbox.confirm = () => false;

  await host.requestSleepNow();

  assert.deepEqual(calls, []);
});

test("设备回 no_wake：提示「仍保持唤醒」，不抛错", async () => {
  const { host, sandbox, registry } = await loadApp();
  prime(host, {});
  stubSleep(sandbox, { ok: false, result: "no_wake", wake: "" });
  sandbox.confirm = () => true;

  await host.requestSleepNow();

  const notice = registry["#noticeCenter"][0].children[0];
  assert.ok(notice, "no_wake 也要给用户一句话");
  assert.match(notice.children[0].textContent, /仍保持唤醒/);
});

test("timeout：按「已请求、未确认」提示，不写 error", async () => {
  const { host, sandbox, registry } = await loadApp();
  prime(host, {});
  stubSleep(sandbox, { ok: false, result: "timeout", wake: "" });
  sandbox.confirm = () => true;

  await host.requestSleepNow();

  const notice = registry["#noticeCenter"][0].children[0];
  assert.ok(notice);
  assert.match(notice.children[0].textContent, /未收到确认/);
  assert.ok(!notice.classList.contains("bad"), "超时不是错误样式");
});
