// WS-788: OTA image chip_id vs device chip — front-end regression.
//
// Run:  cd host && node --test test_ota_chip.mjs
//
// Two parts, both against production code, nothing copied:
//   1. `host/static/ota_chip.js` imported directly: image-header parsing
//      (known / unknown / short buffer) and the six match groups.
//   2. The real `host/static/app.js` loaded into a fake DOM, going through
//      handleOtaFile → renderOta → #btnOtaNext, asserting the fourth row
//      ("chip"), the actionable error block and the button gate. A separate
//      case proves a mismatch never reaches /api/ota/.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import OtaChip from "./static/ota_chip.js";

const { otaImageChip, otaChipMatch } = OtaChip;
const STATIC_DIR = new URL("./static/", import.meta.url);

/* ---------------- images ---------------- */

const CHIP_ID = { esp32: 0x0000, s2: 0x0002, c3: 0x0005, s3: 0x0009, unknown: 0x0013 };

/** A minimal app-only image: header + app descriptor magic + version text. */
function imageBuffer(chipId, size = 0x80, version = "1.3.15") {
  const bytes = new Uint8Array(size);
  bytes[0] = 0xe9;
  bytes[1] = 1;
  bytes[12] = chipId & 0xff;
  bytes[13] = (chipId >> 8) & 0xff;
  bytes[0x20] = 0x32; bytes[0x21] = 0x54;
  bytes[0x22] = 0xcd; bytes[0x23] = 0xab;
  const enc = new TextEncoder().encode(version);
  bytes.set(enc.subarray(0, 31), 0x30);
  return bytes.buffer;
}

function fakeOtaFile(name, chipId, version = "1.3.15") {
  const buffer = imageBuffer(chipId, 0x80, version);
  return { name, size: buffer.byteLength, arrayBuffer: async () => buffer };
}

/* ---------------- part 1: production pure functions ---------------- */

test("otaImageChip: 已知 chip_id 映射成芯片名", () => {
  assert.equal(otaImageChip(imageBuffer(CHIP_ID.esp32)).name, "ESP32");
  assert.equal(otaImageChip(imageBuffer(CHIP_ID.c3)).name, "ESP32-C3");
  assert.equal(otaImageChip(imageBuffer(CHIP_ID.s2)).name, "ESP32-S2");
  assert.equal(otaImageChip(imageBuffer(CHIP_ID.s3)).name, "ESP32-S3");
  assert.equal(otaImageChip(imageBuffer(0x000c)).name, "ESP32-C2");
  const c3 = otaImageChip(imageBuffer(CHIP_ID.c3));
  assert.equal(c3.id, 0x0005);
  assert.equal(c3.known, true);
});

test("otaImageChip: 未知 id → known=false + 原始十六进制", () => {
  const chip = otaImageChip(imageBuffer(CHIP_ID.unknown));
  assert.equal(chip.known, false);
  assert.equal(chip.hex, "0x0013");
  assert.equal(chip.name, "");
});

test("otaImageChip: 不足 24 字节 → 未知且不抛错", () => {
  for (const size of [0, 1, 23]) {
    const chip = otaImageChip(new Uint8Array(size).buffer);
    assert.equal(chip.known, false, `size ${size}`);
    assert.equal(chip.id, null);
    assert.equal(chip.hex, "");
  }
  assert.equal(otaImageChip(null).known, false);
});

test("otaChipMatch: ESP32 ↔ C3 双向都是 mismatch", () => {
  const c3 = otaImageChip(imageBuffer(CHIP_ID.c3));
  const esp = otaImageChip(imageBuffer(CHIP_ID.esp32));
  const a = otaChipMatch(c3, "ESP32");
  assert.equal(a.level, "mismatch");
  assert.equal(a.imageName, "ESP32-C3");
  assert.equal(a.deviceName, "ESP32");
  assert.equal(a.prefix, "ota_binddecklite_esp32_");
  assert.equal(otaChipMatch(esp, "C3").level, "mismatch");
});

test("otaChipMatch: C3 包 × C3 设备（4 MB 与 16 MB 同 chip_id）→ ok", () => {
  for (const size of [0x80, 0x40000]) {
    const chip = otaImageChip(imageBuffer(CHIP_ID.c3, size));
    assert.equal(otaChipMatch(chip, "C3").level, "ok");
    assert.equal(otaChipMatch(chip, "ESP32-C3").level, "ok");
  }
});

test("otaChipMatch: S2 包 × ESP32 设备 → mismatch（不是同族就放行）", () => {
  const s2 = otaImageChip(imageBuffer(CHIP_ID.s2));
  const m = otaChipMatch(s2, "ESP32");
  assert.equal(m.level, "mismatch");
  assert.equal(m.imageName, "ESP32-S2");
});

test("otaChipMatch: 未知 chip_id + 设备已知 → block（原始 id 挡住）", () => {
  const m = otaChipMatch(otaImageChip(imageBuffer(CHIP_ID.unknown)), "ESP32");
  assert.equal(m.level, "unknown");
  assert.equal(m.reason, "image");
  assert.equal(m.imageHex, "0x0013");
  assert.equal(m.block, true, "设备芯片已知时表外 id 必须挡住");
});

test("otaChipMatch: 设备芯片为空 → unknown 且不阻断，绝不按 ESP32 猜", () => {
  const c3 = otaImageChip(imageBuffer(CHIP_ID.c3));
  for (const raw of ["", null, undefined, "  ", "who-knows"]) {
    const m = otaChipMatch(c3, raw);
    assert.equal(m.level, "unknown", String(raw));
    assert.equal(m.reason, "device");
    assert.equal(m.deviceKnown, false);
    assert.equal(m.block, false, "没有可比对象，不能误伤合法升级");
  }
  // 设备未知时，连表外镜像 id 也不阻断。
  assert.equal(otaChipMatch(otaImageChip(imageBuffer(CHIP_ID.unknown)), "").block, false);
});

test("otaChipMatch: block 三态（mismatch / 镜像未知 / 设备未知）", () => {
  const c3 = otaImageChip(imageBuffer(CHIP_ID.c3));
  const unknown = otaImageChip(imageBuffer(CHIP_ID.unknown));
  assert.equal(otaChipMatch(c3, "ESP32").block, true, "mismatch → block");
  assert.equal(otaChipMatch(unknown, "ESP32").block, true, "镜像 id 表外 + 设备已知 → block");
  assert.equal(otaChipMatch(c3, "").block, false, "设备未知 → 不阻断");
  assert.equal(otaChipMatch(c3, "C3").block, false, "ok → 不阻断");
  // 未读数（null）与超短镜像同样按设备是否已知决定。
  assert.equal(otaChipMatch(null, "ESP32").block, true);
  assert.equal(otaChipMatch(otaImageChip(new Uint8Array(8).buffer), "ESP32").block, true);
  assert.equal(otaChipMatch(null, "").block, false);
});

/* ---------------- part 2: production UI ---------------- */

function makeEl(sel = "") {
  const el = {
    _sel: sel,
    _text: "",
    tagName: String(sel || "div").toUpperCase(),
    dataset: {}, style: {}, children: [], attributes: {},
    title: "", value: "", checked: false, hidden: false, disabled: false, type: "",
    parentNode: null,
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
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    append(...cs) { cs.forEach((c) => this.appendChild(c)); },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      return c;
    },
    remove() {},
    setAttribute(k, v) { this.attributes[k] = String(v); },
    removeAttribute(k) { delete this.attributes[k]; },
    getAttribute(k) { return this.attributes[k] ?? null; },
    focus() {}, click() {}, insertAdjacentHTML() {}, closest() { return null; },
    querySelector(s) { return (this._q && this._q[s]) || makeEl(s); },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 0, width: 0 }; },
    scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    get options() { return []; },
  };
  Object.defineProperty(el, "textContent", {
    get() { return this._text; },
    set(v) { this._text = String(v == null ? "" : v); this.children.length = 0; },
  });
  Object.defineProperty(el, "innerHTML", {
    get() { return el._html || ""; },
    set(v) { el._html = String(v); },
  });
  Object.defineProperty(el, "className", {
    get() { return [...el.classList._set].join(" "); },
    set(v) { el.classList._set = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  return el;
}

function deviceCfg(chip) {
  return {
    name: "t1", chip, trusted: true, layout: 1,
    fw: { version: "1.3.14", chip },
    pins: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    keys: Array.from({ length: 10 }, (_, i) => ({
      code: 104 + i, mods: 0, action: { type: "none" },
    })),
    encoder: { mode: 0, inverted: false, actions: { CW: { type: "none" }, CCW: { type: "none" } } },
    sleep: { enabled: true, minutes: 5 },
  };
}

async function loadApp(fwChip = "ESP32") {
  const registry = {};
  let fetchCalls = 0;
  const document = {
    body: makeEl("body"),
    documentElement: makeEl("html"),
    querySelector(sel) {
      if (!registry[sel]) registry[sel] = [makeEl(sel)];
      return registry[sel][0];
    },
    querySelectorAll(sel) { return registry[sel] || []; },
    getElementById(id) { return this.querySelector("#" + id); },
    createElement(tag) { return makeEl(tag); },
    createTextNode(t) { return { textContent: t }; },
    addEventListener() {}, removeEventListener() {},
  };
  [
    "#otaModal", "#otaCheckName", "#otaCheckSize", "#otaCheckSha", "#otaCheckChip",
    "#otaCheckState", "#otaCheckError", "#btnOtaNext", "#btnOtaStart", "#btnOtaClose",
    "#btnOtaPick", "#btnOtaRepick", "#btnOtaBack", "#btnOtaRetry", "#btnOtaDone",
    "#btnOtaCancel", "#otaCompat", "#otaCompatTitle", "#otaCompatBody",
    "#otaCompatList", "#otaCompatHint", "#otaRiskAckRow", "#otaRiskAck",
    "#btnOtaCompatRead", "#otaConfirmCompat", "#otaConfirmDevice",
    "#otaConfirmVersions", "#otaConfirmFile", "#otaConfirmSha", "#otaStatusText",
    "#otaFileLine", "#otaProgressBar", "#otaHint",
  ].forEach((sel) => { registry[sel] = [makeEl(sel)]; });
  registry["#otaModal"][0].hidden = false;

  const sandbox = {
    document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    fetch: async () => { fetchCalls += 1; throw new Error("no network in the harness"); },
    navigator: { userAgent: "node" },
    location: { href: "http://127.0.0.1/" },
    alert() {},
    confirm() { return false; },
    addEventListener() {}, removeEventListener() {},
    URLSearchParams,
    TextEncoder,
    __fetchCalls: () => fetchCalls,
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
  run("ota_compat.js");
  run("ota_chip.js");            // 与 index.html 同一份脚本、同一顺序
  run("keys.js");
  run("portal_state.js");

  vm.runInContext(readFileSync(new URL("app.js", STATIC_DIR), "utf8") + `
globalThis.__host = {
  state, handleOtaFile, renderOta, startOta, otaDeviceChip, otaChipMatchForDevice,
  otaChipRowText,
};
`, sandbox, { filename: "app.js" });

  const host = sandbox.__host;
  assert.ok(host, "app.js 没有导出测试入口");
  await new Promise((resolve) => setImmediate(resolve));

  host.state.selected = "d1";
  host.state.preview = false;
  host.state.sessionRead = {};
  host.state.mediaBase = 256;
  host.state.devices = [{ dev_id: "d1", connected: true, fw: { version: "1.3.14", chip: fwChip } }];
  host.state.cfg = deviceCfg(fwChip);
  return { host, registry, sandbox };
}

test("UI: ESP32 设备选 C3 包 → 芯片行不匹配、错误块点名、下一步禁用", async () => {
  const { host, registry } = await loadApp("ESP32");
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_c3_v1.3.15.bin", CHIP_ID.c3));

  assert.equal(host.state.ota.status, "ready");
  assert.equal(registry["#otaCheckChip"][0].textContent, "ESP32-C3 ≠ 当前设备 ESP32");
  assert.equal(registry["#otaCheckChip"][0].classList.contains("bad"), true);
  assert.equal(registry["#btnOtaNext"][0].disabled, true, "不匹配必须禁用「下一步」");

  const err = registry["#otaCheckError"][0];
  assert.equal(err.hidden, false);
  assert.match(err.textContent, /ESP32-C3/);
  assert.match(err.textContent, /当前设备是 ESP32/);
  assert.match(err.textContent, /ota_binddecklite_esp32_/, "要点名该下载哪个包");
});

test("UI: 改选 esp32 包 → 与设备一致、可继续", async () => {
  const { host, registry } = await loadApp("ESP32");
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_esp32_v1.3.15.bin", CHIP_ID.esp32));

  assert.equal(registry["#otaCheckChip"][0].textContent, "ESP32 · 与设备一致");
  assert.equal(registry["#otaCheckChip"][0].classList.contains("bad"), false);
  assert.equal(registry["#btnOtaNext"][0].disabled, false);
  assert.equal(registry["#otaCheckError"][0].hidden, true);
});

test("UI: C3 设备（4 MB 与 16 MB 包）都放行", async () => {
  const { host, registry } = await loadApp("C3");
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_c3_v1.3.15.bin", CHIP_ID.c3));
  assert.equal(registry["#otaCheckChip"][0].textContent, "ESP32-C3 · 与设备一致");
  assert.equal(registry["#btnOtaNext"][0].disabled, false);

  // 16 MB 包同一 chip_id，只是镜像更大 —— 这一层不按容量拦。
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_c3_16mb_v1.3.15.bin", CHIP_ID.c3));
  assert.equal(registry["#btnOtaNext"][0].disabled, false);
});

test("UI: S2 镜像在 ESP32 上显示原始名并挡住", async () => {
  const { host, registry } = await loadApp("ESP32");
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_s2_v1.3.15.bin", CHIP_ID.s2));
  assert.equal(registry["#otaCheckChip"][0].textContent, "ESP32-S2 ≠ 当前设备 ESP32");
  assert.equal(registry["#btnOtaNext"][0].disabled, true);
});

test("UI: 未知 chip_id 显示原始十六进制并挡住、零请求", async () => {
  const { host, registry, sandbox } = await loadApp("ESP32");
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_x_v1.3.15.bin", CHIP_ID.unknown));

  assert.equal(registry["#otaCheckChip"][0].textContent,
    "0x0013 · 无法确认芯片是否匹配 · 已阻止升级");
  assert.equal(registry["#btnOtaNext"][0].disabled, true, "设备已知 + 表外 id 必须挡住");
  const err = registry["#otaCheckError"][0];
  assert.equal(err.hidden, false);
  assert.match(err.textContent, /0x0013/);
  assert.match(err.textContent, /当前设备 ESP32/);
  assert.match(err.textContent, /ota_binddecklite_esp32_/);

  const before = sandbox.__fetchCalls();
  await host.startOta();
  assert.equal(sandbox.__fetchCalls(), before, "被挡住时一个请求都不该发");
  assert.equal(host.state.otaStep, "check");

  registry["#btnOtaNext"][0].onclick();
  assert.equal(host.state.otaStep, "check", "绕过按钮也进不了确认页");
});

test("UI: 镜像本身没通过校验时不叠芯片噪声", async () => {
  const { host, registry } = await loadApp("ESP32");
  // 文件名合规、长度够，但没有 0xE9 头 —— status 会是 invalid。
  const bytes = new Uint8Array(0x80);
  bytes[12] = 0x13;                        // 表外 chip_id，本可触发 block
  await host.handleOtaFile({
    name: "ota_binddecklite_esp32_v1.3.15.bin",
    size: bytes.length,
    arrayBuffer: async () => bytes.buffer,
  });

  assert.equal(host.state.ota.status, "invalid");
  assert.equal(registry["#otaCheckChip"][0].classList.contains("bad"), false,
    "非镜像文件不该把芯片行标红");
  assert.doesNotMatch(registry["#otaCheckError"][0].textContent, /0x0013/,
    "错误块只写镜像本身的问题");
  assert.equal(registry["#btnOtaNext"][0].disabled, true);
});

test("UI: 设备芯片未知（旧固件无 FW_CHIP）→ 只提示、不阻断", async () => {
  const { host, registry } = await loadApp("");
  host.state.cfg.fw = {};
  host.state.devices[0].fw = { version: "1.2.9" };   // 旧固件没有 chip 字段
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_c3_v1.3.15.bin", CHIP_ID.c3));

  // 镜像名照出来，便于用户自己核对；但没有设备芯片可比，不阻断。
  assert.equal(registry["#otaCheckChip"][0].textContent, "ESP32-C3 · 无法确认芯片是否匹配");
  assert.equal(registry["#btnOtaNext"][0].disabled, false);
  assert.equal(registry["#otaCheckError"][0].hidden, true);
});

test("UI: 表外 id 行内阻止文案在中英两套 locale 都存在，且不阻断时不多写", async () => {
  const { host, sandbox } = await loadApp("ESP32");
  const unknown = otaChipMatch(otaImageChip(imageBuffer(CHIP_ID.unknown)), "ESP32");
  assert.equal(unknown.block, true);
  assert.equal(host.otaChipRowText(unknown),
    "0x0013 · 无法确认芯片是否匹配 · 已阻止升级");

  const zh = JSON.parse(readFileSync(new URL("./locales/zh-CN.json", import.meta.url), "utf8"));
  const en = JSON.parse(readFileSync(new URL("./locales/en-US.json", import.meta.url), "utf8"));
  assert.equal(zh["ota.chip_blocked"], "已阻止升级");
  assert.equal(typeof en["ota.chip_blocked"], "string");

  sandbox.i18n.setMessages(en, "en-US");
  assert.equal(host.otaChipRowText(unknown),
    "0x0013 · Cannot confirm the chip matches · Upgrade blocked");
  // 设备未知（不阻断）时不能写「已阻止升级」。
  const unblocked = otaChipMatch(otaImageChip(imageBuffer(CHIP_ID.unknown)), "");
  assert.equal(unblocked.block, false);
  assert.equal(host.otaChipRowText(unblocked),
    "0x0013 · Cannot confirm the chip matches");
});

test("UI: 判据只认 fw.chip，不拿 state.cfg.chip 兜底", async () => {
  const { host, registry } = await loadApp("C3");
  // 存档里的 chip 与 fw.chip 打架时，以设备上报的 fw.chip 为准。
  host.state.cfg.chip = "ESP32";
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_c3_v1.3.15.bin", CHIP_ID.c3));
  assert.equal(host.otaDeviceChip(), "C3");
  assert.equal(registry["#btnOtaNext"][0].disabled, false,
    "若用 cfg.chip 判，这里会把合法升级挡掉");
});

test("UI: mismatch 时不进确认页、不发 /api/ota 请求", async () => {
  const { host, registry, sandbox } = await loadApp("ESP32");
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_c3_v1.3.15.bin", CHIP_ID.c3));

  registry["#btnOtaNext"][0].onclick();
  assert.equal(host.state.otaStep, "check", "脚本/键盘绕过按钮也不能进确认页");

  const before = sandbox.__fetchCalls();
  await host.startOta();
  assert.equal(sandbox.__fetchCalls(), before, "mismatch 时一个请求都不该发");
  assert.equal(host.state.otaStep, "check", "被挡回校验页，不是确认页");
});

test("UI: 停在确认页时切到另一颗芯片的设备 → 退回校验页并禁用", async () => {
  const { host, registry } = await loadApp("C3");
  await host.handleOtaFile(fakeOtaFile("ota_binddecklite_c3_v1.3.15.bin", CHIP_ID.c3));
  registry["#btnOtaNext"][0].onclick();
  assert.equal(host.state.otaStep, "confirm");
  assert.equal(registry["#btnOtaStart"][0].disabled, false);

  // 切到一台 ESP32：state.cfg / /api/status 的 fw.chip 都换成 ESP32。
  host.state.selected = "d2";
  host.state.devices = [{ dev_id: "d2", connected: true, fw: { version: "1.3.14", chip: "ESP32" } }];
  host.state.cfg = deviceCfg("ESP32");
  host.renderOta();

  assert.equal(host.state.otaStep, "check", "不能带旧「通过」留在确认页");
  assert.equal(registry["#btnOtaNext"][0].disabled, true);
  assert.equal(registry["#btnOtaStart"][0].disabled, true);
  assert.match(registry["#otaCheckChip"][0].textContent, /当前设备 ESP32/);
});
