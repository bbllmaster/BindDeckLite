// WS-753：「恢复默认设备设置…」按钮门控、确认框与 already_default 的回归用例。
//
// 运行：cd host && node --test test_reset_defaults.mjs
//
// 本文件在假 DOM 上加载**生产** static/app.js（经 app_harness.mjs），直接调
// resetDefaultsGate() / renderResetDefaults() / resetDefaultsConfirmText() /
// requestResetDefaults()。断言的是真实门控、真实文案拼装与真实请求次序，
// 没有在这里复制任何一份默认引脚 / 键码表——它们只在后端 new_device_cfg()。
//
// 背景：恢复只改本机草稿，但只要门控漏一条（OTA / 配网 / 芯片未知）或确认框
// 少写一条警告，用户就会在错误的时机把 C3 的引脚写成 ESP32 的、或者把 12 键
// 板写成 10 键，而顶栏看起来一切正常。所以这些判断必须钉住。
import test from "node:test";
import assert from "node:assert/strict";
import { loadApp } from "./app_harness.mjs";

const C3_PINS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const SCRAMBLED_PINS = [8, 7, 6, 5, 4, 3, 2, 1, 0];

function keyItems(labels, mods = 0) {
  return labels.map((label, i) => ({
    code: 0xF0 + i,
    label,
    mods,
    action: { type: "none", value: "", macro: [] },
  }));
}

/** 12 键布局、引脚被打乱、修饰键非零的 C3 存档。 */
function scrambledCfg() {
  return {
    name: "BindDeckLite-C3",
    chip: "C3",
    trusted: true,
    layout: 0,                        // LAYOUT_12KEY
    layout_supported: true,
    pins: SCRAMBLED_PINS.slice(),
    keys: keyItems(["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8",
                    "F9", "F10", "F11", "F12"], 3),
    encoder: { mode: 3, inverted: true, actions: { CW: {}, CCW: {} } },
    sleep: { enabled: false, minutes: 30 },
    gesture_enabled: false,
    gesture_supported: true,
    tz: "",
  };
}

/** 后端 new_device_cfg("C3") 的形状（这里只是响应，不是默认值的第二份定义）。 */
function defaultCfg() {
  return {
    name: "BindDeckLite-C3",
    chip: "C3",
    trusted: true,
    layout: 1,
    layout_supported: true,
    pins: C3_PINS.slice(),
    keys: keyItems(["F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20",
                    "F21", "F22", "F23", "F24"]),
    encoder: { mode: 0, inverted: false, actions: { CW: {}, CCW: {} } },
    sleep: { enabled: true, minutes: 5 },
    gesture_enabled: true,
    gesture_supported: true,
    tz: "",
  };
}

function fresh() {
  const harness = loadApp();
  const { host, el, sandbox } = harness;
  const t = (key) => sandbox.i18n.t(key);
  return { ...harness, host, el, sandbox, t };
}

/** 一台已选中、已连接、非配网、非 OTA 的 C3。 */
function selectC3(ctx, cfg = scrambledCfg()) {
  const state = ctx.host.state;
  state.devices = [{ dev_id: "AA:BB:CC:DD:EE:03", name: "BindDeckLite-C3",
                     connected: true }];
  state.selected = "AA:BB:CC:DD:EE:03";
  state.selectedConnected = true;
  state.preview = false;
  state.cfg = cfg;
  state.ota = null;
  return state;
}

/* ---------------- 门控 ---------------- */

test("未选中设备（预览）时置灰并说明原因", () => {
  const ctx = fresh();
  const state = ctx.host.state;
  state.selected = null;
  state.preview = true;
  state.cfg = null;

  const gate = ctx.host.resetDefaultsGate();
  ctx.host.renderResetDefaults();

  assert.equal(gate.ok, false);
  assert.equal(gate.reason, "ui.reset_defaults_gate_no_device");
  assert.equal(ctx.el("#btnResetDefaults").disabled, true);
  assert.equal(ctx.el("#btnResetDefaults").title,
    ctx.t("ui.reset_defaults_gate_no_device"));
});

test("OTA 中置灰，理由与其它锁一致", () => {
  const ctx = fresh();
  const state = selectC3(ctx);
  state.ota = { status: "uploading", percent: 10 };

  const gate = ctx.host.resetDefaultsGate();
  ctx.host.renderResetDefaults();

  assert.equal(gate.ok, false);
  assert.equal(gate.reason, "ui.locked_ota");
  assert.equal(ctx.el("#btnResetDefaults").disabled, true);
  assert.equal(ctx.el("#btnResetDefaults").title, ctx.t("ui.locked_ota"));
});

test("配网中置灰，理由是配网不是设备坏了", () => {
  const ctx = fresh();
  const state = selectC3(ctx);
  state.devices = [{ dev_id: "AA:BB:CC:DD:EE:03", name: "BindDeckLite-C3",
                     connected: false, expected_offline: "portal",
                     expected_offline_age: 10, expected_offline_soft: false }];
  state.selectedConnected = false;

  const gate = ctx.host.resetDefaultsGate();
  ctx.host.renderResetDefaults();

  assert.equal(gate.ok, false);
  assert.equal(gate.reason, "ui.portal_action_title");
  assert.equal(ctx.el("#btnResetDefaults").disabled, true);
  assert.equal(ctx.el("#btnResetDefaults").title,
    ctx.t("ui.portal_action_title"));
});

test("芯片未知时置灰：绝不按 ESP32 猜", () => {
  const ctx = fresh();
  const state = selectC3(ctx);
  state.cfg = Object.assign(scrambledCfg(), { chip: "" });

  const gate = ctx.host.resetDefaultsGate();
  ctx.host.renderResetDefaults();

  assert.equal(gate.ok, false);
  assert.equal(gate.reason, "ui.reset_defaults_gate_chip");
  assert.equal(ctx.el("#btnResetDefaults").disabled, true);
  assert.equal(ctx.el("#btnResetDefaults").title,
    ctx.t("ui.reset_defaults_gate_chip"));
});

test("已选中的 C3 可用，title 为空", () => {
  const ctx = fresh();
  selectC3(ctx);

  const gate = ctx.host.resetDefaultsGate();
  ctx.host.renderResetDefaults();

  assert.equal(gate.ok, true);
  assert.equal(gate.reason, "");
  assert.equal(ctx.el("#btnResetDefaults").disabled, false);
  assert.equal(ctx.el("#btnResetDefaults").title, "");
});

/* ---------------- 确认框文案 ---------------- */

test("确认框只列会变的项，逐项「当前值 → 默认值」", () => {
  const ctx = fresh();
  const before = scrambledCfg();
  selectC3(ctx, before);

  const text = ctx.host.resetDefaultsConfirmText({
    cfg: defaultCfg(),
    changed: ["pins", "keys", "layout", "encoder_mode", "encoder_inverted",
              "gesture_enabled", "sleep"],
    already_default: false,
  }, before);

  // 引脚：打乱值 → C3 默认，且写明动作与宏保留、只改本机。
  assert.ok(text.includes(
    "按键引脚：8, 7, 6, 5, 4, 3, 2, 1, 0 → 0, 1, 2, 3, 4, 5, 6, 7, 8"), text);
  // 12 键布局：默认映射到 F24，并注明修饰键清零。
  assert.ok(text.includes("按键映射：F1–F12 → F13–F24（修饰键清零）"), text);
  assert.ok(text.includes("按键布局：12 键（无编码器） → 编码器（9 键 + EC11）"), text);
  assert.ok(text.includes("编码器模式：撤销 / 重做 → 音量"), text);
  assert.ok(text.includes("编码器方向：反转（顺时针 = 减小） → 默认（顺时针 = 增大）"), text);
  assert.ok(text.includes("双击第 10 输入进配网：关闭 → 开启"), text);
  assert.ok(text.includes("自动休眠：关闭 → 开启，5 分钟"), text);
  assert.ok(text.includes("动作、宏与别名不受影响"), text);
  // 两条警告都在：12 键会掉键，非默认接线会全部失效。
  assert.ok(text.includes("第 10–12 键不再存在"), text);
  assert.ok(text.includes("按键会全部失效"), text);
  // 已连接时不写离线提示。
  assert.ok(!text.includes("设备当前离线"), text);
});

test("只变布局时不列引脚 / 键码项，也不写自定义引脚警告", () => {
  const ctx = fresh();
  const before = scrambledCfg();
  selectC3(ctx, before);
  const after = Object.assign(defaultCfg(), {
    pins: before.pins, keys: before.keys,
  });

  const text = ctx.host.resetDefaultsConfirmText({
    cfg: after, changed: ["layout"], already_default: false,
  }, before);

  assert.ok(text.includes("按键布局：12 键（无编码器） → 编码器（9 键 + EC11）"), text);
  assert.ok(!text.includes("按键引脚："), text);
  assert.ok(!text.includes("按键映射："), text);
  assert.ok(!text.includes("按键会全部失效"), text);
  // 12 键布局仍然要警告第 10–12 键消失。
  assert.ok(text.includes("第 10–12 键不再存在"), text);
});

test("设备离线时注明只写本机存档", () => {
  const ctx = fresh();
  const before = scrambledCfg();
  const state = selectC3(ctx, before);
  state.selectedConnected = false;

  const text = ctx.host.resetDefaultsConfirmText({
    cfg: defaultCfg(), changed: ["pins"], already_default: false,
  }, before);

  assert.ok(text.includes("设备当前离线：恢复只写入本机存档"), text);
});

/* ---------------- already_default / 请求次序 ---------------- */

test("already_default 只弹提示：不改草稿、不再发第二个请求", async () => {
  const ctx = fresh();
  const before = scrambledCfg();
  const state = selectC3(ctx, before);
  const calls = [];
  const confirms = [];
  ctx.sandbox.confirm = (text) => { confirms.push(text); return true; };
  ctx.sandbox.fetch = async (path, opts) => {
    // 页面初始化还会拉 /api/keycodes 等只读数据；本用例只看恢复接口。
    if (path.indexOf("/reset-defaults") < 0) {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
    }
    calls.push({ path, opts });
    return { ok: true, status: 200, statusText: "OK",
             json: async () => ({ ok: true, cfg: before, changed: [],
                                  already_default: true }) };
  };

  await ctx.host.requestResetDefaults();

  assert.equal(calls.length, 1, "already_default 不应再发保存请求");
  assert.equal(calls[0].opts.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].opts.body), { preview: true });
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0], ctx.t("ui.reset_defaults_noop"));
  assert.equal(state.cfg, before, "草稿对象不能被替换");
  assert.equal(state.dirty, false, "already_default 不改草稿，也不置脏");
});

test("确认后把后端 cfg 写回草稿并置脏，两次请求都是本机接口", async () => {
  const ctx = fresh();
  const before = scrambledCfg();
  const after = defaultCfg();
  const state = selectC3(ctx, before);
  // 与真实选中设备时一样，先有一份「已下发快照」作基线，pending 才算得出来。
  state.buckets.set("AA:BB:CC:DD:EE:03", {
    cfg: before,
    applied: JSON.parse(JSON.stringify(before)),
    lastResult: null, lastApply: null, ota: null, otaFile: null, otaStep: null,
  });
  const calls = [];
  ctx.sandbox.confirm = () => true;
  // 渲染与引脚重算不是本用例的断言对象：用空实现隔离，避免假 DOM 噪音。
  ctx.sandbox.renderKeys = () => {};
  ctx.sandbox.renderEncoder = () => {};
  ctx.sandbox.renderPins = () => {};
  ctx.sandbox.renderDeviceMeta = () => {};
  ctx.sandbox.renderCfgStatus = () => {};
  ctx.sandbox.validatePins = () => [];
  ctx.sandbox.fetch = async (path, opts) => {
    if (path.indexOf("/reset-defaults") < 0) {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
    }
    calls.push({ path, opts });
    const payload = {
      ok: true, cfg: after, changed: ["pins", "layout"],
      already_default: false,
    };
    return { ok: true, status: 200, statusText: "OK", json: async () => payload };
  };

  await ctx.host.requestResetDefaults();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].path, "/api/device/AA%3ABB%3ACC%3ADD%3AEE%3A03/reset-defaults");
  assert.deepEqual(JSON.parse(calls[0].opts.body), { preview: true });
  assert.deepEqual(JSON.parse(calls[1].opts.body), {});
  // 只调本机存档接口：既没有 /api/apply，也没有任何设备动作。
  assert.ok(calls.every((c) => c.path.indexOf("/api/apply") < 0));
  assert.equal(state.cfg, after);
  assert.equal(ctx.host.state.dirty, true, "恢复后应进入「有未下发修改」");
});
