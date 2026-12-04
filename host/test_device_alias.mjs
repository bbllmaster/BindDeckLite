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
//
// WS-744 追加：改名请求返回前切到另一台设备时，别名只能写回提交时那台，
// 当前设备的 hero / 编辑草稿 / 成功提示都不能被污染；编辑态中重绘不放回
// 铅笔；IME 组词确认的 keyCode 229 不当作提交。
import test from "node:test";
import assert from "node:assert/strict";

import LogDevice from "./static/log_device.js";
import { loadApp, makeEl } from "./app_harness.mjs";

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
  // 部分浏览器组词确认时 isComposing 已翻回 false，只能靠 keyCode 229 兜底。
  assert.equal(host.aliasKeyAction({ key: "Enter", keyCode: 229 }), "");
  assert.equal(host.aliasKeyAction(null), "");
});

/* ---------------- WS-744：改名中途切设备 ---------------- */

/** 侧栏行的 DOM 桩：renderDevices 只增量写这几个子节点。 */
function deviceRow() {
  const li = makeEl("li");
  li._dot = makeEl("span");
  li._name = makeEl("b");
  li._sub = makeEl("small");
  return li;
}

function twoDevices() {
  return [
    { dev_id: A, name: NAME_A, connected: true },
    { dev_id: B, name: NAME_B, connected: true },
  ];
}

test("改名中途切设备：别名写回提交时那台，B 的 hero / 草稿 / 提示都不动", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const urls = [];
  const { host, el } = loadApp({
    fetch: async (url) => {
      // 启动时的 /api/status 等照样断网（和默认桩一致），只放行改名请求。
      if (!url.includes("/alias")) throw new Error("no network in test");
      urls.push(url);
      await gate;
      return { ok: true, status: 200, json: async () => ({ ok: true, alias: DESK }) };
    },
  });

  const s = host.state;
  s.devices = twoDevices();
  s.selected = A;
  s.cfg = { dev_id: A, name: NAME_A };
  s.buckets.set(A, { cfg: { dev_id: A, name: NAME_A } });
  s.buckets.set(B, { cfg: { dev_id: B, name: NAME_B } });
  s.deviceRows.set(A, deviceRow());
  s.deviceRows.set(B, deviceRow());

  el("#devName").textContent = NAME_A;
  el("#devAliasEditor").hidden = false;
  el("#devAliasInput").value = DESK;
  // 启动时的断网提示不属于本次改名，先清掉再做「没弹成功提示」的断言。
  el("#noticeCenter").children.length = 0;

  const pending = host.saveAlias();
  // 请求还在飞：用户切到 B 并开始改 B 的名字。
  s.selected = B;
  s.cfg = { dev_id: B, name: NAME_B };
  el("#devName").textContent = NAME_B;
  el("#devAliasEditor").hidden = false;
  el("#devAliasInput").value = "客厅";
  release();
  await pending;

  // 请求打的是提交时那台（A），不是切换后的 B。
  assert.deepEqual(urls, [`/api/device/${encodeURIComponent(A)}/alias`]);
  // A 的缓存与侧栏行拿到新名字。
  assert.equal(s.buckets.get(A).cfg.alias, DESK);
  assert.equal(s.devices.find((d) => d.dev_id === A).alias, DESK);
  // B 的当前配置没有被打上 A 的别名，hero / 编辑草稿原样保留。
  assert.equal("alias" in s.cfg, false);
  assert.equal(el("#devName").textContent, NAME_B);
  assert.equal(el("#devAliasInput").value, "客厅");
  // 也不弹 A 的「已重命名为…」成功提示。
  assert.equal(el("#noticeCenter").children.length, 0);
});

test("编辑态中重绘不放回铅笔，取消后才恢复", () => {
  const { host, el } = loadApp();
  host.state.selected = A;
  host.state.cfg = { dev_id: A, name: NAME_A };

  el("#devAliasEditor").hidden = false;
  host.syncAliasRenameButton();
  assert.equal(el("#btnRenameDevice").hidden, true, "编辑态不应出现铅笔");

  el("#devAliasEditor").hidden = true;
  host.syncAliasRenameButton();
  assert.equal(el("#btnRenameDevice").hidden, false, "非编辑态仍可点铅笔");

  host.state.selected = null;
  host.syncAliasRenameButton();
  assert.equal(el("#btnRenameDevice").hidden, true, "没有选中设备时不显示铅笔");
});

/* ---------------- WS-763：走真实 selectDevice() 的切设备路径 ---------------- */

/**
 * selectDevice() 切到已有缓存的设备时会重绘按键卡，生产代码在
 * `document.createElement` 出来的卡片里再查 `.edit` / `.test`。桩节点不解析
 * innerHTML，默认查不到子节点，这里让新建节点的子查询总能拿到一个桩 —— 只影响
 * 本次切设备调用链，不动共享 harness 里既有的 null 语义。
 */
function permissiveChildren(doc) {
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const node = create(tag);
    node.querySelector = (sel) => node._q[sel] || (node._q[sel] = makeEl(sel));
    // 生产代码用的是现代 DOM 的 Element.append / prepend，桩节点只有
    // appendChild / insertBefore。
    node.append = (...kids) => kids.forEach((k) => node.appendChild(k));
    node.prepend = (...kids) => {
      const first = node.children[0] || null;
      kids.forEach((k) => node.insertBefore(k, first));
    };
    return node;
  };
}

/** A 选中且编辑态打开、B 已有缓存：切设备用例的共同起点。 */
function aliasApp(fetchImpl) {
  const app = loadApp({ fetch: fetchImpl });
  const { host, el } = app;
  permissiveChildren(app.sandbox.document);
  const s = host.state;
  s.devices = twoDevices();
  s.buckets.set(A, { cfg: { dev_id: A, name: NAME_A } });
  s.buckets.set(B, { cfg: { dev_id: B, name: NAME_B } });
  s.deviceRows.set(A, deviceRow());
  s.deviceRows.set(B, deviceRow());
  s.selected = A;
  s.cfg = s.buckets.get(A).cfg;
  el("#devName").textContent = NAME_A;
  el("#devAliasEditor").hidden = false;
  el("#devAliasInput").value = DESK;
  return { host, el, s };
}

/** 只放行改名请求，其余和默认桩一样断网；顺便记录请求 URL。 */
function aliasFetch(handler) {
  const urls = [];
  const fetch = async (url, opts) => {
    if (!url.includes("/alias")) throw new Error("no network in test");
    urls.push(url);
    return handler(url, opts);
  };
  return { urls, fetch };
}

const aliasUrl = (devId) => `/api/device/${encodeURIComponent(devId)}/alias`;
const failedAliasResponse = () => ({
  ok: false, status: 500, statusText: "ERR",
  json: async () => ({ ok: false, error: "写盘失败" }),
});

test("切走后请求失败：错误行留给 B，只弹一条 bad 提示", async () => {
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  const { urls, fetch } = aliasFetch(async () => {
    await gateA;
    return failedAliasResponse();
  });
  const { host, el } = aliasApp(fetch);
  el("#noticeCenter").children.length = 0;

  const pendingA = host.saveAlias();
  // 真实切换入口：selectDevice() → closeAliasEditor()，不手改 state.selected。
  await host.selectDevice(B);
  assert.equal(host.state.selected, B);
  releaseA();
  await pendingA;

  // 请求只打了提交时那台（A），失败也不能写进 B 的错误行。
  assert.deepEqual(urls, [aliasUrl(A)]);
  assert.equal(el("#devAliasError").textContent, "");
  assert.equal(el("#devAliasError").hidden, true);
  // 只剩一条提示，且是 bad 的错误原因（不是成功提示）。
  const notices = el("#noticeCenter").children;
  assert.equal(notices.length, 1);
  assert.equal(notices[0].classList.contains("bad"), true);
});

test("切到 B 后保存：aliasSaving 已复位，会真的对 B 再发一次请求", async () => {
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  const { urls, fetch } = aliasFetch(async (url) => {
    if (url === aliasUrl(A)) {
      await gateA;
      return failedAliasResponse();
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, alias: "客厅" }) };
  });
  const { host, el } = aliasApp(fetch);

  const pendingA = host.saveAlias();
  await host.selectDevice(B);
  releaseA();
  await pendingA;
  assert.equal(urls.length, 1, "上一轮只应发出 A 的那次请求");

  // 切到 B 后重新编辑并保存：上一轮遗留的 busy 若没复位，这里会直接 return。
  el("#devAliasEditor").hidden = false;
  el("#devAliasInput").value = "客厅";
  await host.saveAlias();

  assert.deepEqual(urls, [aliasUrl(A), aliasUrl(B)]);
  assert.equal(host.state.cfg.alias, "客厅");
  // 成功保存后编辑态关闭，铅笔按选中态回到可见。
  assert.equal(el("#devAliasEditor").hidden, true);
});

test("devAliasEditor 缺失时 renderDeviceMeta 不抛错，铅笔按选中态显示", () => {
  const { host, el, sandbox } = loadApp();
  const doc = sandbox.document;
  const realQuerySelector = doc.querySelector.bind(doc);
  // 裁剪过的页面 / 旧模板里可能没有编辑框节点。
  doc.querySelector = (sel) => (sel === "#devAliasEditor" ? null : realQuerySelector(sel));
  host.state.selected = A;
  host.state.cfg = { dev_id: A, name: NAME_A };

  assert.doesNotThrow(() => host.renderDeviceMeta());
  assert.equal(el("#btnRenameDevice").hidden, false, "没有编辑框时应显示铅笔");

  host.state.selected = null;
  assert.doesNotThrow(() => host.syncAliasRenameButton());
  assert.equal(el("#btnRenameDevice").hidden, true, "没有选中设备时不显示铅笔");
});
