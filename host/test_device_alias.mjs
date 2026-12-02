// WS-740 设备别名的前端回归：显示名统一走 alias || name。
//
// 运行：node --test host/test_device_alias.mjs
//
// 断言的是两份**生产实现**：
//   * host/static/log_device.js 的 deviceDisplayName / deviceOptions /
//     rowDeviceLabel / logCopyText —— 日志标签、下拉与单行复制共用；
//   * host/static/app.js 的 devDisplayName —— 侧栏、顶栏、hero、OTA 确认页
//     走同一套规则（经 app_harness 加载生产脚本，不复制逻辑）。
//
// 修复前：deviceDisplayName() 只读 name，app.js 没有 devDisplayName，
// 本文件全部失败。
import test from "node:test";
import assert from "node:assert/strict";

import LogDevice from "./static/log_device.js";
import { loadApp } from "./app_harness.mjs";

const { deviceDisplayName, deviceOptions, rowDeviceLabel, logCopyText } = LogDevice;

const A = "AA:BB:CC:DD:EE:01";
const B = "AA:BB:CC:DD:EE:02";
const NAME_A = "BindDeckLite-A1B2";
const NAME_B = "BindDeckLite-B2C3";
const DESK = "书桌";

const WITH_ALIAS = [
  { dev_id: A, name: NAME_A, alias: DESK, connected: true },
  { dev_id: B, name: NAME_B, connected: true },
];

test("deviceDisplayName 优先取 alias，其次 name，未知设备退回 dev", () => {
  assert.equal(deviceDisplayName(A, WITH_ALIAS), DESK);
  assert.equal(deviceDisplayName(B, WITH_ALIAS), NAME_B);
  assert.equal(deviceDisplayName("AA:BB:CC:DD:EE:09", WITH_ALIAS), "AA:BB:CC:DD:EE:09");
  assert.equal(deviceDisplayName("", WITH_ALIAS), "");
});

test("纯空白别名（手改过的旧存档）回退到 BLE 名", () => {
  const devices = [{ dev_id: A, name: NAME_A, alias: "   ", connected: true }];
  assert.equal(deviceDisplayName(A, devices), NAME_A);
});

test("旧后端没有 alias 字段时行为与改动前一致", () => {
  const legacy = [{ dev_id: A, name: NAME_A, connected: true }];
  assert.equal(deviceDisplayName(A, legacy), NAME_A);
  assert.equal(rowDeviceLabel(A, legacy, [A, B]), NAME_A);
});

test("日志行标签与「设备」下拉都用别名", () => {
  const union = [A, B];
  assert.equal(rowDeviceLabel(A, WITH_ALIAS, union), DESK);
  const options = deviceOptions([A, B], [], WITH_ALIAS);
  assert.deepEqual(options.map((o) => o.value), ["", A, B]);
  assert.equal(options[1].label, DESK);
  assert.equal(options[2].label, NAME_B);
});

test("单行复制文本带别名：HH:MM:SS [kind] [书桌] 正文", () => {
  const event = { time: "12:00:00", kind: "ble", dev: A, text: "hello" };
  assert.equal(logCopyText(event, WITH_ALIAS), "12:00:00 [ble] [书桌] hello");
  // 没设别名的设备仍用 BLE 名；无设备归属的行不加设备段。
  assert.equal(
    logCopyText({ ...event, dev: B }, WITH_ALIAS),
    "12:00:00 [ble] [BindDeckLite-B2C3] hello",
  );
  assert.equal(
    logCopyText({ ...event, dev: "" }, WITH_ALIAS),
    "12:00:00 [ble] hello",
  );
});

test("app.js 的 devDisplayName 与日志模块同一规则", () => {
  const { host } = loadApp();
  assert.equal(typeof host.devDisplayName, "function");
  assert.equal(host.devDisplayName({ alias: DESK, name: NAME_A }), DESK);
  assert.equal(host.devDisplayName({ alias: "  ", name: NAME_A }), NAME_A);
  assert.equal(host.devDisplayName({ name: NAME_B }), NAME_B);
  assert.equal(host.devDisplayName({ dev_id: A }), A);
  assert.equal(host.devDisplayName(null), "");
  // trim 后的别名才是显示名（服务端也 trim，这里再兜一层）。
  assert.equal(host.devDisplayName({ alias: "  客厅  ", name: NAME_A }), "客厅");
});

test("别名按 Unicode 字符计：24 通过、25 拒绝、emoji 算 1", () => {
  const { host } = loadApp();
  assert.equal(host.normalizeAlias("  书桌  "), "书桌");
  assert.equal(host.normalizeAlias("   "), "");
  assert.equal(host.normalizeAlias(null), "");

  assert.equal(host.aliasTooLong("书".repeat(24)), false);
  assert.equal(host.aliasTooLong("书".repeat(25)), true);
  assert.equal(host.aliasTooLong("😀".repeat(24)), false);
  assert.equal(host.aliasTooLong("😀".repeat(25)), true);
});

test("编辑框按键：Enter 保存、Esc 取消、IME 组词中的 Enter 不提交", () => {
  const { host } = loadApp();
  assert.equal(host.aliasKeyAction({ key: "Enter" }), "save");
  assert.equal(host.aliasKeyAction({ key: "Escape" }), "cancel");
  assert.equal(host.aliasKeyAction({ key: "a" }), "");
  assert.equal(host.aliasKeyAction({ key: "Enter", isComposing: true }), "");
  assert.equal(host.aliasKeyAction(null), "");
});
