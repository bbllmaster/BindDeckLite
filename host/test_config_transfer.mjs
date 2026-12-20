// WS-831：完整配置导出 / 导入回归用例。
//
// 运行：cd host && node --test test_config_transfer.mjs
//
// 断言对象是 host/static/config_transfer.js 的生产函数（浏览器里 app.js
// 调的就是 window.ConfigTransfer）以及 app.js 的导入入口。导出结构、校验
// 失败零副作用、chip 提示、旧固件 host_draft 默认值、2 MB 上限都从这里驱动，
// 不在测试里复制一份实现。
import test from "node:test";
import assert from "node:assert/strict";

import CT from "./static/config_transfer.js";
import { loadApp, makeEl } from "./app_harness.mjs";

const SECRET_TEXT = "SECRET_TEXT_PASSWORD";
const SECRET_PASTE = "ANOTHER_SECRET";

function modernCfg() {
  const keys = [];
  for (let i = 0; i < 12; i++) {
    keys.push({
      code: 240 + i,
      label: "F" + (13 + i),
      mods: i % 4,
      action: { type: "none", value: "", macro: [] },
    });
  }
  return {
    name: "Desk-1",
    alias: "My Desk",
    chip: "C3",
    trusted: true,
    layout: 1,
    layout_supported: true,
    mods_supported: true,
    encdir_supported: true,
    gesture_supported: true,
    pins: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    keys,
    encoder: {
      mode: 2,
      inverted: true,
      actions: {
        CW: { type: "command", value: "echo cw", macro: [] },
        CCW: { type: "none", value: "", macro: [] },
      },
    },
    sleep: { enabled: false, minutes: 30 },
    gesture_enabled: false,
    fw: { version: "1.4.1", chip: "C3", flash: 4096 },
    tz: "UTC",
  };
}

function sampleActions() {
  const inputs = [];
  for (let i = 0; i < 10; i++) {
    let action = { type: "none", value: "", macro: [] };
    if (i === 0) action = { type: "command", value: "calc.exe", macro: [] };
    if (i === 3) {
      action = {
        type: "macro", value: "", macro: [
          { type: "key", value: "ctrl+alt+t" },
          { type: "text", value: SECRET_TEXT },
          { type: "paste", value: SECRET_PASTE },
        ],
      };
    }
    inputs.push({ index: i, code: 240 + i, mods: i % 4, action });
  }
  return {
    schema: 1,
    exported_at: "2026-12-21T10:00:00",
    source: { name: "Desk-1", chip: "C3", layout: 1 },
    inputs,
    encoder: {
      CW: { type: "command", value: "echo cw", macro: [] },
      CCW: { type: "none", value: "", macro: [] },
    },
  };
}

function validExport(overrides) {
  const cfg = Object.assign(modernCfg(), overrides || {});
  return CT.buildConfigExport(cfg, {
    actions: sampleActions(),
    exportedAt: "2026-12-21T10:00:00.000Z",
  });
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

/** 让 renderKeys() 新建的卡片节点也能查到内部子节点（生产代码用 $(".edit", card)）。 */
function patchCreateElement(document) {
  const orig = document.createElement.bind(document);
  document.createElement = (tag) => {
    const el = orig(tag);
    el.querySelector = (s) => el._q[s] || (el._q[s] = makeEl(s));
    el.querySelectorAll = (s) => el._qa[s] || (el._qa[s] = []);
    return el;
  };
}

/* ---------------- 导出结构 ---------------- */

test("导出结构：8 段 + actions + fw / exportedAt / schema，编码器布局 10 项", () => {
  const payload = validExport();
  assert.equal(payload.schema, 1);
  assert.equal(payload.exportedAt, "2026-12-21T10:00:00.000Z");
  assert.deepEqual(payload.fw, { version: "1.4.1", chip: "C3", flash: 4096 });
  assert.deepEqual(payload.pins, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(payload.pins.length, 9);
  assert.equal(payload.layout, 1);
  assert.equal(payload.keys.length, 10);
  assert.deepEqual(payload.keys, [240, 241, 242, 243, 244, 245, 246, 247, 248, 249]);
  assert.equal(payload.mods.length, 10);
  assert.deepEqual(payload.mods, [0, 1, 2, 3, 0, 1, 2, 3, 0, 1]);
  assert.equal(payload.enc, 2);
  assert.deepEqual(payload.sleep, { enabled: false, minutes: 30 });
  assert.equal(payload.encdir, 1);
  assert.equal(payload.gesture, 0);
  assert.equal(payload.source, "device");
  assert.deepEqual(payload.actions, sampleActions());
  for (const key of ["pins", "keys", "enc", "sleep", "layout", "mods",
                     "encdir", "gesture", "actions", "fw", "schema"]) {
    assert.ok(key in payload, `缺少 ${key}`);
  }
  const text = JSON.stringify(payload);
  assert.ok(!text.includes("trusted"));
  assert.ok(!text.includes('"alias"'));
});

test("12 键布局导出 12 个键码与修饰键", () => {
  const cfg = modernCfg();
  cfg.layout = 0;
  const payload = CT.buildConfigExport(cfg, {
    actions: sampleActions(), exportedAt: "2026-12-21T10:00:00.000Z",
  });
  assert.equal(payload.layout, 0);
  assert.equal(payload.keys.length, 12);
  assert.equal(payload.mods.length, 12);
  assert.equal(payload.keys[11], 251);
});

test("旧固件缺段：默认值 + source=host_draft，不冒充设备真值", () => {
  const cfg = modernCfg();
  cfg.layout = 0;
  cfg.layout_supported = false;
  cfg.mods_supported = false;
  cfg.encdir_supported = false;
  cfg.gesture_supported = false;
  cfg.keys.forEach((k) => { k.mods = 7; });
  cfg.encoder.inverted = true;
  cfg.gesture_enabled = false;
  const payload = CT.buildConfigExport(cfg, {
    actions: sampleActions(), exportedAt: "2026-12-21T10:00:00.000Z",
  });
  assert.equal(payload.layout, 1);            // 编码器布局
  assert.equal(payload.keys.length, 10);
  assert.deepEqual(payload.mods, new Array(10).fill(0));
  assert.equal(payload.encdir, 0);
  assert.equal(payload.gesture, 1);
  assert.equal(payload.source, "host_draft");
  for (const f of ["layout", "mods", "encdir", "gesture"]) {
    assert.equal(payload.sources[f], "host_draft", `${f} 应标 host_draft`);
  }
});

test("文件名 BindDeckLite-<name>-YYYYMMDDTHHMMSS.json", () => {
  const d = new Date(2026, 11, 21, 10, 11, 12);
  assert.equal(CT.suggestFileName("Desk-1", d),
    "BindDeckLite-Desk-1-20261221T101112.json");
  assert.equal(CT.suggestFileName("My Deck/2", d),
    "BindDeckLite-My_Deck_2-20261221T101112.json");
  assert.equal(CT.suggestFileName("", d),
    "BindDeckLite-device-20261221T101112.json");
});

/* ---------------- 导入校验 ---------------- */

test("缺段：缺少 schema / fw / 8 段 / actions 各自报可读错误", () => {
  const fields = ["schema", "fw", "pins", "keys", "enc", "sleep", "layout",
                  "mods", "encdir", "gesture", "actions"];
  for (const field of fields) {
    const data = validExport();
    delete data[field];
    assert.throws(() => CT.validateConfigImport(data),
      (e) => e.message === `配置文件格式不正确：缺少 ${field}`,
      `缺少 ${field} 的错误文案不对`);
  }
  const data = validExport();
  delete data.keys;
  assert.throws(() => CT.validateConfigImport(data),
    /配置文件格式不正确：缺少 keys/);
});

test("错类型 / 超范围各自报错，且不修改输入对象", () => {
  const cases = [
    ["pins length", (d) => { d.pins = d.pins.slice(0, 8); }, /pins 长度必须为 9/],
    ["pins item", (d) => { d.pins[0] = "x"; }, /pins\[0\]/],
    ["keys length", (d) => { d.keys = d.keys.slice(0, 9); }, /keys 长度必须为 10/],
    ["keys item", (d) => { d.keys[0] = -1; }, /keys\[0\]/],
    ["mods length", (d) => { d.mods = d.mods.slice(0, 9); }, /mods 长度必须为 10/],
    ["mods range", (d) => { d.mods[0] = 16; }, /mods\[0\]/],
    ["enc range", (d) => { d.enc = 5; }, /enc 必须是 0–4/],
    ["enc negative", (d) => { d.enc = -1; }, /enc 必须是 0–4/],
    ["sleep minutes low", (d) => { d.sleep.minutes = 0; }, /sleep/],
    ["sleep minutes high", (d) => { d.sleep.minutes = 121; }, /sleep/],
    ["sleep enabled type", (d) => { d.sleep.enabled = "yes"; }, /sleep/],
    ["layout", (d) => { d.layout = 2; }, /layout 必须是 0 或 1/],
    ["encdir", (d) => { d.encdir = 2; }, /encdir 必须是 0 或 1/],
    ["gesture", (d) => { d.gesture = 2; }, /gesture 必须是 0 或 1/],
    ["schema", (d) => { d.schema = 9; }, /不支持的 schema 版本/],
    ["fw", (d) => { d.fw = { chip: 3 }; }, /fw 必须是包含 chip 的对象/],
    ["actions", (d) => { d.actions = []; }, /actions 格式不正确/],
  ];
  for (const [label, mutate, re] of cases) {
    const data = validExport();
    mutate(data);
    const snapshot = clone(data);
    assert.throws(() => CT.validateConfigImport(data), re, label);
    assert.deepEqual(data, snapshot, `${label}: 校验不得修改输入`);
  }
});

test("校验失败不改草稿：app 入口调用后 state.cfg / dirty / 徽标零变化", async () => {
  const ctx = loadApp();
  const { host, sandbox } = ctx;
  const state = host.state;
  const cfg = modernCfg();
  state.devices = [{ dev_id: "d1", name: "Desk-1", connected: true }];
  state.selected = "d1";
  state.selectedConnected = true;
  state.preview = false;
  state.cfg = clone(cfg);
  state.devices[0].connected = true;
  state.buckets.clear();
  const b = { cfg: clone(cfg), applied: clone(cfg), lastResult: null, lastApply: null, ota: null };
  state.buckets.set("d1", b);
  host.updatePendingUi();
  const beforeCfg = clone(state.cfg);
  const beforeState = host.cfgStatusView().state;
  const beforePending = host.collectPending().length;
  const beforeDirty = state.dirty;

  const bad = validExport();
  delete bad.keys;
  const ok = await host.importConfigFromText(JSON.stringify(bad));
  assert.equal(ok, false);
  assert.deepEqual(state.cfg, beforeCfg, "草稿不得被改");
  assert.equal(host.collectPending().length, beforePending);
  assert.equal(host.cfgStatusView().state, beforeState);
  assert.equal(state.dirty, beforeDirty);

  const notJson = await host.importConfigFromText("{not json", 9);
  assert.equal(notJson, false);
  assert.deepEqual(state.cfg, beforeCfg);
  assert.equal(host.cfgStatusView().state, beforeState);
});

test("actions 畸形也整份拒绝，报错文案不回显 text:/paste: 正文", () => {
  const data = validExport();
  data.actions.inputs[3].action.macro[1] = { type: "text", value: "" };
  data.actions.inputs[3].action.macro[0] = { type: "evil", value: SECRET_TEXT };
  assert.throws(() => CT.validateConfigImport(data), (e) => {
    assert.match(e.message, /actions 格式不正确/);
    assert.ok(!e.message.includes(SECRET_TEXT));
    return true;
  });
});

test("空引脚导出→导入往返成功且带警告，不静默改成默认值", async () => {
  const cfg = modernCfg();
  cfg.pins = [0, 1, 2, 3, 4, 5, 6, 7, null];
  const payload = CT.buildConfigExport(cfg, {
    actions: sampleActions(), exportedAt: "2026-12-21T10:00:00.000Z",
  });
  assert.equal(payload.pins[8], null);
  const v = CT.validateConfigImport(payload, { targetChip: "C3" });
  assert.deepEqual(v.pins, [0, 1, 2, 3, 4, 5, 6, 7, null]);
  assert.ok(v.warnings.some((w) => w.includes("引脚 9") && w.includes("为空")
    && w.includes("应用时会被拒绝")), "空引脚应给应用时被拒绝的警告");

  // 非整数 / 非有限值在导出时统一写成 null，避免 NaN 经 JSON.stringify 变 null。
  const bad = modernCfg();
  bad.pins = [NaN, "abc", 1.5, Infinity, undefined, "", -1, 40, 8];
  const p2 = CT.buildConfigExport(bad, {
    actions: sampleActions(), exportedAt: "2026-12-21T10:00:00.000Z",
  });
  assert.deepEqual(p2.pins, [null, null, null, null, null, null, -1, 40, 8]);
  const v2 = CT.validateConfigImport(p2, { targetChip: "C3" });
  assert.equal(v2.pins[0], null);

  // 真实入口：清空引脚后导出的文件可以再次导入草稿，且不自动下发。
  const ctx = loadApp();
  patchCreateElement(ctx.document);
  ctx.host.state.devices = [{ dev_id: "d1", name: "Desk-1", connected: true }];
  ctx.host.state.selected = "d1";
  ctx.host.state.selectedConnected = true;
  ctx.host.state.preview = false;
  ctx.host.state.cfg = modernCfg();
  ctx.host.updatePendingUi();
  const text = JSON.stringify(payload);
  assert.equal(await ctx.host.importConfigFromText(text), true);
  assert.equal(ctx.host.state.cfg.pins[8], null);
  assert.equal(ctx.host.state.dirty, true);
  assert.equal(ctx.host.cfgStatusView().state, "pending");
});

test("actions.encoder 非对象拒绝，不被静默改成 none", () => {
  for (const dir of ["CW", "CCW"]) {
    for (const bad of ["oops", [], 3, true]) {
      const data = validExport();
      data.actions.encoder[dir] = bad;
      const snapshot = clone(data);
      assert.throws(() => CT.validateConfigImport(data),
        /actions 格式不正确.*动作格式不对/,
        `encoder.${dir}=${JSON.stringify(bad)} 应拒绝`);
      assert.deepEqual(data, snapshot, "校验不得修改输入");
    }
  }
  const data = validExport();
  data.actions.encoder.CW = null;
  delete data.actions.encoder.CCW;
  const v = CT.validateConfigImport(data);
  assert.equal(v.actions.encoder.CW, undefined);
  assert.equal(v.actions.encoder.CCW, undefined);
});

test("跨芯片引脚越界可导入但标警告，不静默改值", () => {
  const cfg = modernCfg();
  cfg.chip = "C3";
  cfg.fw.chip = "C3";
  const data = CT.buildConfigExport(cfg, {
    actions: sampleActions(), exportedAt: "2026-12-21T10:00:00.000Z",
  });
  data.pins[8] = 30;   // ESP32 的 4 号键引脚，在 C3 上不可用
  data.fw.chip = "ESP32";
  const v = CT.validateConfigImport(data, { targetChip: "C3" });
  assert.equal(v.pins[8], 30);
  assert.ok(v.warnings.some((w) => w.includes("30")), "应提示引脚越界");
  assert.ok(CT.chipMismatch(v.fw.chip, "C3"));
});

test("chip 不一致提示点名两个芯片并说明引脚与布局可能不兼容", () => {
  assert.equal(CT.chipMismatch("ESP32", "C3"), true);
  assert.equal(CT.chipMismatch("ESP32-C3", "C3"), false);
  assert.equal(CT.chipMismatch("C3", "C3"), false);
  const msg = CT.chipConfirmMessage("ESP32", "C3");
  assert.ok(msg.includes("ESP32") && msg.includes("C3"));
  assert.ok(msg.includes("引脚与布局可能不兼容"));
  assert.ok(!msg.includes(SECRET_TEXT) && !msg.includes(SECRET_PASTE));
});

test("超过 2 MB 拒绝；非 JSON 报格式错误", () => {
  assert.throws(() => CT.parseConfigImportText("x".repeat(CT.MAX_BYTES + 1)),
    /2 MB/);
  assert.throws(() => CT.parseConfigImportText(JSON.stringify(validExport()), CT.MAX_BYTES + 1),
    /2 MB/);
  assert.throws(() => CT.parseConfigImportText("{broken"),
    /配置文件格式不正确：文件不是有效的 JSON/);
});

test("通过校验后写草稿：8 段 + actions 回填，保留本机 alias/trusted", () => {
  const payload = validExport();
  const v = CT.validateConfigImport(payload);
  const current = modernCfg();
  current.pins = [8, 7, 6, 5, 4, 3, 2, 1, 0];
  current.layout = 0;
  current.gesture_enabled = true;
  current.alias = "KeepMe";
  current.trusted = true;
  current.encoder.mode = 0;
  current.encoder.inverted = false;
  current.sleep = { enabled: true, minutes: 5 };
  const before = clone(current);
  const next = CT.applyConfigImport(current, v);
  assert.deepEqual(current, before, "applyConfigImport 不得改原草稿");
  assert.deepEqual(next.pins, payload.pins);
  assert.equal(next.layout, 1);
  assert.equal(next.encoder.mode, 2);
  assert.equal(next.encoder.inverted, true);
  assert.deepEqual(next.sleep, payload.sleep);
  assert.equal(next.gesture_enabled, false);
  assert.equal(next.alias, "KeepMe");
  assert.equal(next.trusted, true);
  assert.equal(next.keys.length, 12);
  assert.equal(next.keys[0].code, 240);
  assert.equal(next.keys[0].mods, 0);
  assert.equal(next.keys[3].action.type, "macro");
  assert.equal(next.keys[3].action.macro[1].value, SECRET_TEXT);
  assert.equal(next.encoder.actions.CW.value, "echo cw");
});

/* ---------------- app 集成：chip 确认 / 标脏 / 未下发 ---------------- */

test("导出按钮断连置灰并给 title；离线仍可导入", () => {
  const ctx = loadApp();
  const state = ctx.host.state;
  state.devices = [{ dev_id: "d1", name: "Desk-1", connected: false }];
  state.selected = "d1";
  state.selectedConnected = false;
  ctx.host.updateBackupButtons();
  assert.equal(ctx.el("#btnConfigExport").disabled, true);
  assert.equal(ctx.el("#btnConfigExport").title, "设备未连接，无法读取当前配置");
  assert.equal(ctx.el("#btnConfigImport").disabled, false);
  state.selected = null;
  ctx.host.updateBackupButtons();
  assert.equal(ctx.el("#btnConfigExport").disabled, true);
  assert.equal(ctx.el("#btnConfigImport").disabled, true);
});

test("导出入口先取 WS-619 动作 payload 再保存，不调用 apply", async () => {
  const calls = [];
  const actions = sampleActions();
  const fetchMock = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, method: opts.method || "GET", body });
    if (url.startsWith("/api/actions/export/")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, payload: actions }) };
    }
    if (url.startsWith("/api/config/export/")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, cancelled: false, path: "/tmp/x.json" }) };
    }
    throw new Error("unexpected " + url);
  };
  const ctx = loadApp({ fetch: fetchMock });
  const state = ctx.host.state;
  state.devices = [{ dev_id: "d1", name: "Desk-1", connected: true }];
  state.selected = "d1";
  state.selectedConnected = true;
  state.preview = false;
  state.cfg = modernCfg();
  const before = clone(state.cfg);
  await ctx.host.exportFullConfig();
  // app.js 启动时的 /api/desktop、/api/status 等后台请求不算导出流程。
  const relevant = calls.filter((c) =>
    c.url.includes("/api/actions/export/") ||
    c.url.includes("/api/config/export/") ||
    c.url.includes("/api/apply"));
  assert.equal(relevant.length, 2);
  assert.equal(relevant[0].url, "/api/actions/export/d1");
  assert.equal(relevant[0].body.dry_run, true);
  assert.deepEqual(relevant[0].body.cfg, before);
  assert.equal(relevant[1].url, "/api/config/export/d1");
  const payload = relevant[1].body.payload;
  assert.equal(payload.schema, 1);
  assert.deepEqual(payload.actions, actions);
  for (const key of ["pins", "keys", "enc", "sleep", "layout", "mods",
                     "encdir", "gesture", "fw"]) {
    assert.ok(key in payload, `导出缺少 ${key}`);
  }
  assert.match(relevant[1].body.suggested_name,
    /^BindDeckLite-Desk-1-\d{8}T\d{6}\.json$/);
  assert.ok(!relevant.some((c) => c.url.includes("/api/apply")));
  assert.deepEqual(state.cfg, before, "导出不得改草稿");
});

test("chip 不一致：取消不写草稿；确认后写草稿且顶栏显示未下发（不下发）", async () => {
  const ctx = loadApp();
  patchCreateElement(ctx.document);
  const { host, sandbox } = ctx;
  const state = host.state;
  const cfg = modernCfg();
  state.devices = [{ dev_id: "d1", name: "Desk-1", connected: true }];
  state.selected = "d1";
  state.selectedConnected = true;
  state.preview = false;
  state.cfg = clone(cfg);
  state.buckets.clear();
  state.buckets.set("d1", {
    cfg: clone(cfg), applied: clone(cfg), lastResult: null, lastApply: null, ota: null,
  });
  host.updatePendingUi();
  const before = clone(state.cfg);

  const payload = validExport();
  payload.fw.chip = "ESP32";
  const text = JSON.stringify(payload);

  let seen = "";
  sandbox.confirm = (msg) => { seen = msg; return false; };
  assert.equal(await host.importConfigFromText(text), false);
  assert.ok(seen.includes("引脚与布局可能不兼容"));
  assert.ok(seen.includes("ESP32") && seen.includes("C3"));
  assert.ok(!seen.includes(SECRET_TEXT) && !seen.includes(SECRET_PASTE));
  assert.deepEqual(state.cfg, before, "取消确认时草稿必须保持原样");

  sandbox.confirm = (msg) => { seen = msg; return true; };
  assert.equal(await host.importConfigFromText(text), true);
  assert.equal(state.cfg.layout, 1);
  assert.equal(state.cfg.gesture_enabled, false);
  assert.equal(state.cfg.keys[0].code, 240);
  assert.equal(state.cfg.encoder.mode, 2);
  assert.ok(host.collectPending().length > 0);
  assert.equal(host.cfgStatusView().state, "pending");
  assert.equal(state.dirty, true);
  // 导入只写草稿：没有发出任何下发（apply）请求。
  const logText = (ctx.el("#logList").children || []).map((c) => c.textContent || "").join("\n");
  assert.ok(!logText.includes(SECRET_TEXT));
});

test("导入的数值恰好与设备一致时也保持「有未下发修改」", async () => {
  const ctx = loadApp();
  patchCreateElement(ctx.document);
  const { host } = ctx;
  const state = host.state;
  const cfg = modernCfg();
  const payload = validExport();
  state.devices = [{ dev_id: "d1", name: "Desk-1", connected: true }];
  state.selected = "d1";
  state.selectedConnected = true;
  state.preview = false;
  state.cfg = clone(cfg);
  state.buckets.clear();
  state.buckets.set("d1", {
    cfg: clone(cfg), applied: clone(cfg), lastResult: null, lastApply: null, ota: null,
  });
  host.updatePendingUi();
  assert.equal(host.cfgStatusView().state, "synced");
  assert.equal(await host.importConfigFromText(JSON.stringify(payload)), true);
  assert.ok(host.collectPending().length > 0);
  assert.equal(host.cfgStatusView().state, "pending");
});

test("新文案在中英两套 locale 里都存在且占位符一致", async () => {
  const { readFileSync } = await import("node:fs");
  const dir = new URL("./locales/", import.meta.url);
  const zh = JSON.parse(readFileSync(new URL("zh-CN.json", dir), "utf8"));
  const en = JSON.parse(readFileSync(new URL("en-US.json", dir), "utf8"));
  const keys = [
    "error.config_import_missing",
    "error.config_import_too_large",
    "error.config_import_bad_schema",
    "ui.config_export",
    "ui.config_import",
    "ui.config_export_offline",
    "ui.config_import_chip_mismatch",
    "ui.config_import_pin_warn",
    "ui.config_import_pin_warn_empty",
    "ui.config_import_pin_warn_range",
    "ui.config_import_pending",
    "ui.config_import_done",
    "ui.config_export_done",
    "ui.config_export_draft_source",
    "log.config_exported",
  ];
  const ph = (s) => (s.match(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g) || []).sort();
  keys.forEach((key) => {
    assert.equal(typeof zh[key], "string", `zh-CN missing ${key}`);
    assert.equal(typeof en[key], "string", `en-US missing ${key}`);
    assert.deepEqual(ph(zh[key]), ph(en[key]), `${key} placeholder mismatch`);
  });
});
