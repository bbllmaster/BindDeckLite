// WS-585 按键页「键位列表 + 常驻检查器」的前端回归用例。
//
// 运行：node --test host/test_key_editor.mjs
//
// 背景：按键页从「10 张摘要卡 + 右侧抽屉」改成「键位行列表 + 常驻检查器」。
// 这一改动的风险点不是样式，而是三件容易静默坏掉的事：
//   1. 10 / 12 个输入必须都渲染出来（少一行就等于丢了一个键）；
//   2. 行尾「测试」必须仍是 hover / 键盘 focus 可见、且仍叫 .test，
//      否则 setCardRunning 找不到按钮，停止入口消失；
//   3. 列表与检查器必须是同一份 DOM —— 两套内容同时可见就等于两个编辑入口。
//
// 这里加载**生产脚本** host/static/keys.js + app.js 在假 DOM 上真跑
// renderKeys / openKeyDrawer / applyRunningState，并直接读生产 style.css
// 断言可⻅性规则；没有一份逻辑是从生产代码抄过来的副本。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const STATIC_DIR = new URL("./static/", import.meta.url);
const TEMPLATE = new URL("./templates/index.html", import.meta.url);

/* ---------------- 最小 DOM 桩 ---------------- */

function makeEl(sel = "") {
  const el = {
    _sel: sel,
    _q: null,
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
    value: "",
    checked: false,
    hidden: false,
    disabled: false,
    children: [],
    addEventListener() {},
    removeEventListener() {},
    appendChild(c) { this.children.push(c); return c; },
    insertBefore(c, ref) {
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      return c;
    },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      return c;
    },
    // createElement 出来的节点在同一个选择器上必须拿到同一个桩：
    // setCardRunning 反复取 .test 并改写它的文案，换新对象就丢了状态。
    querySelector(s) {
      if (!this._q) this._q = new Map();
      if (!this._q.has(s)) this._q.set(s, makeEl(s));
      return this._q.get(s);
    },
    querySelectorAll() { return []; },
    get options() { return []; },
    getAttribute() { return null; },
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    insertAdjacentHTML() {},
    closest() { return null; },
    remove() {},
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 0, width: 0 }; },
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
  };
  // 真实 DOM 里 className 与 classList 是同一份状态；生产代码两种写法都用
  // （card.className = "keycard …" 之后又要 classList.contains("press")）。
  // 生产代码用 grid.innerHTML = "" 清空列表：桩必须跟着清掉子节点，
  // 否则第二次 render 会翻倍（10 → 20 行）。
  Object.defineProperty(el, "innerHTML", {
    get() { return el._html; },
    set(v) {
      el._html = String(v);
      if (v === "") el.children.length = 0;
    },
  });
  Object.defineProperty(el, "className", {
    get() { return [...el.classList._set].join(" "); },
    set(v) { el.classList._set = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  return el;
}

/** 等一轮宏任务，让 init() 的串行 await 跑到 bindKeyDrawer。 */
const flush = () => new Promise((r) => setImmediate(r));

/** 载入生产 script，返回可断言的宿主对象。 */
async function loadApp() {
  const registry = {};
  const body = makeEl("body");
  const docListeners = {};
  const grid = makeEl("#keyGrid");
  const gridCards = () => grid.children.filter((c) => c.classList.contains("keycard"));

  const document = {
    body,
    documentElement: makeEl("html"),
    querySelector(sel) {
      if (registry[sel]) return registry[sel][0];
      if (sel === "#keyGrid") return grid;
      // 生产 keys.js 的 refreshKeyCard() 用 `.keycard[data-idx="N"]` 找卡片；
      // 桩若每次都新建节点，改写就会落到一个游离对象上，摘要文本永远断言不到。
      const card = /^\.keycard\[data-idx="(\d+)"\]$/.exec(sel);
      if (card) {
        return gridCards()[parseInt(card[1], 10)] || makeEl(sel);
      }
      return makeEl(sel);
    },
    querySelectorAll(sel) {
      if (sel === ".keycard") return gridCards();
      return registry[sel] || [];
    },
    getElementById(id) { return this.querySelector("#" + id); },
    createElement(sel) { return makeEl(sel); },
    createTextNode(t) { return { textContent: t }; },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener() {},
  };

  const sandbox = {
    document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
    // init() 会起轮询定时器：这里让它们不注册，脚本跑完就退出。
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
  // WS-714：按键行摘要复用它的 macroStepDisplay / actionDisplay（脱敏规则
  // 只有一份）。生产 index.html 也在 keys.js 之前加载这个文件。
  run("actions_io_preview.js");
  run("keys.js");

  // 弹窗默认收起，否则 bindKeyDrawer 的 Esc 会以为有模态弹窗打开而提前返回。
  ["#helpModal", "#otaModal", "#updateModal"].forEach((sel) => {
    const m = makeEl(sel);
    m.hidden = true;
    registry[sel] = [m];
  });
  ["#keyHint", "#keyDrawer", "#keyDrawerBody", "#keyDrawerTitle", "#kdTest",
    "#btnKeyDrawerClose", "#keyDrawerBackdrop", "#noticeCenter",
    // WS-720：抽屉的动作参数容器；具名注册后 document.querySelector 每次都
    // 返回同一个桩，用例才能读到 renderActionInput 真正挂上去的子节点。
    "#kdValueBox"].forEach((sel) => {
    registry[sel] = [makeEl(sel)];
  });
  registry["#keyDrawerBackdrop"][0].hidden = true;

  run("portal_state.js");
  const appSrc = readFileSync(new URL("app.js", STATIC_DIR), "utf8");
  vm.runInContext(appSrc + `
globalThis.__host = {
  state, renderKeys, applyRunningState, highlightKeys, openKeyDrawer, closeKeyDrawer,
  setCardRunning, inputCount, keyHidText, syncKeySelection,
  ensureModsCapability, redetectModsCapability,
  // WS-661：旧（修复前）app.js 没有这个函数，导出 null 让用例断言失败，
  // 而不是让整份 harness 在 eval 阶段就抛 ReferenceError。
  ensureMediaCapability: typeof ensureMediaCapability === "function" ? ensureMediaCapability : null,
  // WS-665：切语言时两组 optgroup 的 label 要分别换，不能只改第一个。
  retranslateKeyDrawer: typeof retranslateKeyDrawer === "function" ? retranslateKeyDrawer : null,
  // WS-665：判成不支持后要有「重新检测」入口（?reset=1）。
  redetectMediaCapability: typeof redetectMediaCapability === "function" ? redetectMediaCapability : null,
  // WS-696：命令动作只回 started，toast 走单独的文案分支。
  testKeyAction: typeof testKeyAction === "function" ? testKeyAction : null,
  // WS-720：命令动作的工作目录（抽屉 / 编码器卡共用渲染与草稿）。
  renderActionInput: typeof renderActionInput === "function" ? renderActionInput : null,
  actionForType: typeof actionForType === "function" ? actionForType : null,
  keyActionTitle: typeof keyActionTitle === "function" ? keyActionTitle : null,
  keyActionSummary: typeof keyActionSummary === "function" ? keyActionSummary : null,
};
`, sandbox, { filename: "app.js" });

  const host = sandbox.__host;
  // 服务端返回的键码表：renderKeys 只按它取标签。
  host.state.keycodes = [
    { code: 0, label: "不发键" },
    ...[240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251].map((code, i) => ({
      code, label: "F" + (13 + i),
    })),
  ];
  host.state.modDefs = [
    { id: "modCtrl", bit: 1, label: "Ctrl" },
    { id: "modShift", bit: 2, label: "Shift" },
    { id: "modAlt", bit: 4, label: "Alt" },
    { id: "modWin", bit: 8, label: "Win" },
  ];
  sandbox.api = async (path) => {
    if (String(path) === "/api/keycodes") return { keys: host.state.keycodes, mods: host.state.modDefs };
    return { ok: true };
  };
  host.state.selected = "t1";
  host.state.preview = false;
  // init() 是串行的 async：跑完它才注册好 document 上的 Esc 监听。
  // 首轮 pollStatus 会因为「没有设备」把 selected 清空，这里再钉回来。
  await flush();
  await flush();
  host.state.selected = "t1";
  host.state.preview = false;   // 没有设备时 pollStatus 会置 true，钉回「已在编辑」
  host.state.cfg = null;

  return { host, sandbox, grid, document, docListeners, registry };
}

/** 造一份 n 个输入的设备配置；actions 里给第 3 个键一个宏，覆盖「有动作」分支。 */
function makeCfg(total) {
  const keys = [];
  for (let i = 0; i < total; i++) {
    keys.push({
      code: i === 9 ? 249 : 240 + i,
      label: i === 9 ? "F22" : "F" + (13 + i),
      mods: i === 1 ? 3 : 0,
      action: i === 2
        ? { type: "macro", value: "key:Tab", macro: [{ type: "key", value: "Tab" }] }
        : { type: "none", value: "", macro: [] },
    });
  }
  return { layout: 1, keys, pins: [], encoder: { mode: 0, actions: {} }, chip: "C3" };
}

/* ---------------- 用例：渲染 ---------------- */

test("编码器布局：渲染 10 个输入，每行是「编号|键名|HID|动作|状态点」", async () => {
  const { host, grid } = await loadApp();
  host.state.cfg = makeCfg(10);
  host.renderKeys();

  assert.equal(grid.children.length, 10, "10 键布局必须渲染 10 行");

  const row = grid.children[0].innerHTML;
  assert.match(row, /class="kc-main edit"/, "整行必须是编辑入口");
  assert.match(row, /class="kc-num"/);
  assert.match(row, /class="kc-title"/);
  assert.match(row, /<kbd class="kc-hid">/, "HID 键码用 kbd 胶囊承载");
  assert.match(row, /class="kc-act"/);
  assert.match(row, /class="kc-live"/, "状态点必须还在（press/running 靠它发光）");
  assert.match(row, /class="kc-test test"/, "行尾测试入口仍叫 .test");
  assert.doesNotMatch(row, /class="btn/, "常驻按钮降为 0：行内不再有 .btn");
});

test("12 键布局：渲染 12 个输入，第 10–12 行标成扩展键", async () => {
  const { host, grid } = await loadApp();
  const cfg = makeCfg(12);
  cfg.layout = 0;
  host.state.cfg = cfg;
  host.renderKeys();

  assert.equal(grid.children.length, 12);
  assert.equal(host.inputCount(), 12);
  assert.ok(grid.children[9].classList.contains("extended"));
  assert.ok(!grid.children[8].classList.contains("extended"));
});

/* ---------------- 用例：测试 icon 的 hover / focus 可见性 ---------------- */

/** 读生产样式表；先剥掉注释，否则规则选择器会带上上一段注释的尾巴。 */
function readCss() {
  return readFileSync(new URL("style.css", STATIC_DIR), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

function cssBlock(css, marker) {
  const at = css.indexOf(marker);
  assert.ok(at >= 0, "找不到 CSS 片段：" + marker);
  const open = css.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error("CSS 片段没有闭合：" + marker);
}

/** 取某条规则（选择器可写多个，逗号分隔）在给定 CSS 文本里的声明。 */
function declsFor(css, selector) {
  const out = [];
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = rule.exec(css))) {
    const sels = m[1].split(",").map((s) => s.trim());
    if (sels.includes(selector)) out.push(m[2]);
  }
  return out.join(";");
}

test("行尾测试 icon：默认不可见，hover / 键盘 focus / 执行中显形", () => {
  const css = readCss();

  assert.match(declsFor(css, ".kc-test"), /opacity:\s*0\b/,
    "测试 icon 默认必须收起（10 个常驻按钮的观感就是这一步去掉的）");
  assert.match(declsFor(css, ".kc-test:focus-visible"), /opacity:\s*1\b/,
    "键盘 focus 必须让 icon 显形，否则 Tab 过去看不见也点不到");
  assert.match(css, /\.keycard:hover \.kc-test/, "hover 行时显示测试 icon");
  assert.match(declsFor(css, ".keycard.running .kc-test"), /opacity:\s*1\b/,
    "执行中/可停止时 icon 必须常驻，不能藏起来");
});

/* ---------------- 用例：检查器与抽屉互斥 ---------------- */

test("检查器与窄屏抽屉是同一份 DOM：只有一套编辑内容", () => {
  const html = readFileSync(TEMPLATE, "utf8");

  const count = (re) => (html.match(re) || []).length;
  assert.equal(count(/id="keyDrawer"/g), 1, "只能有一个 #keyDrawer");
  assert.equal(count(/id="keyDrawerBody"/g), 1, "只能有一个 #keyDrawerBody");
  assert.equal(count(/id="keysActionsHint"/g), 1, "状态行只应出现一次（已移入检查器）");

  const drawerAt = html.indexOf('id="keyDrawer"');
  const hintAt = html.indexOf('id="keysActionsHint"');
  assert.ok(hintAt > drawerAt, "「上位机动作」状态行必须在检查器内部，不再占页面顶部");

  const css = readCss();
  const wide = cssBlock(css, "@media (min-width: 1280px)");
  const narrow = cssBlock(css, "@media (max-width: 1279px)");

  assert.match(declsFor(wide, ".keys-layout"), /grid-template-columns:[^;]*380px/,
    "≥1280 是 1fr + 380px 的列表/检查器双栏");
  assert.match(declsFor(wide, "#keyDrawerBackdrop"), /display:\s*none/,
    "宽屏检查器常驻，遮罩必须禁用");
  assert.match(declsFor(narrow, ".key-drawer"), /display:\s*none/,
    "<1280 检查器默认收起，变成抽屉");
  assert.match(declsFor(narrow, ".key-drawer.open"), /display:\s*flex/,
    "只有 .open 的抽屉才出现 —— 与常驻检查器互斥");
  assert.match(declsFor(css, ".key-head"), /display:\s*none/,
    "列头只在行形态出现，卡片形态不能留下无主表头");
});

test("点一行打开检查器：选中态跟着走，关闭后清掉", async () => {
  const { host, grid, registry, docListeners } = await loadApp();
  host.state.cfg = makeCfg(10);
  host.renderKeys();

  // 选一个**有上位机动作**的键（第 3 行是宏）：检查器的「测试动作」按钮
  // 只有这一支会去读按钮标题，空动作的键走不到那里。
  const card = grid.children[2];
  card.querySelector(".edit").onclick();

  assert.equal(host.state.editingKey, 2, "行点击应把检查器切到该下标");
  assert.ok(card.classList.contains("selected"), "选中的行要有左侧色条");
  assert.ok(registry["#keyDrawer"][0].classList.contains("open"));
  assert.equal(registry["#keyDrawerBackdrop"][0].hidden, false, "窄屏抽屉需要遮罩");
  assert.match(registry["#keyDrawerBody"][0].innerHTML, /kdHid/, "检查器渲染出 HID 选择器");
  const kdTest = registry["#kdTest"][0];
  assert.equal(kdTest.textContent, "测试动作");
  assert.ok(kdTest.title, "检查器的测试按钮标题必须落到 DOM 上（曾引用未定义常量而抛错）");

  // Esc 关闭（生产 bindKeyDrawer 注册在 document 上）。
  (docListeners.keydown || []).forEach((fn) => fn({ key: "Escape" }));
  assert.equal(host.state.editingKey, null);
  assert.ok(!card.classList.contains("selected"));
  assert.ok(!registry["#keyDrawer"][0].classList.contains("open"));
  assert.equal(registry["#keyDrawerBackdrop"][0].hidden, true);
});

/* ---------------- 用例：press / running 实时反馈 ---------------- */

test("press：只有最新按下的那一行高亮", async () => {
  const { host, grid } = await loadApp();
  host.state.cfg = makeCfg(10);
  host.renderKeys();

  host.highlightKeys({ t1: { index: 3, age: 0.1 } });
  assert.ok(grid.children[3].classList.contains("press"));
  assert.ok(!grid.children[2].classList.contains("press"));

  // 0.9 秒之后不再算「刚按下」，高亮必须自己消失。
  host.highlightKeys({ t1: { index: 3, age: 1.4 } });
  assert.ok(!grid.children[3].classList.contains("press"));
});

test("running：执行中的行带 running 且行尾变成停止，结束后复原", async () => {
  const { host, grid } = await loadApp();
  host.state.cfg = makeCfg(10);
  host.renderKeys();

  host.state.running = { t1: { "2": 1.5 } };
  host.state.stopping = {};
  host.applyRunningState();

  const card = grid.children[2];
  assert.ok(card.classList.contains("running"), "执行中的行要能看出来");
  assert.equal(card.querySelector(".test").textContent, "停止", "执行中行尾就是止损入口");

  host.state.running = {};
  host.applyRunningState();
  assert.ok(!card.classList.contains("running"));
  assert.equal(card.querySelector(".test").textContent, "测试动作");
});

/* ---------------- 用例：WS-696 命令只回「已启动」 ---------------- */

/** 取最近一条 toast 的文案与级别（生产 showNotice 渲染进 #noticeCenter）。 */
function lastNotice(registry) {
  const center = registry["#noticeCenter"][0];
  const item = center.children[center.children.length - 1];
  return { text: item.children[0].textContent, kind: item.classList.contains("ok") ? "ok" : "" };
}

test("WS-696：命令动作只回 started 时，toast 是「已启动」而不是「动作执行成功」", async () => {
  // 生产入口：keys.js 的 testKeyAction（vm 桩加载，不是副本）。
  // 修复前它只看 r.ok，会在命令还没跑完时弹「动作执行成功：command」。
  const { host, sandbox, registry } = await loadApp();
  host.state.cfg = makeCfg(10);
  host.state.selected = "t1";
  host.state.running = {};
  sandbox.api = async () => ({ ok: true, started: true, error: "" });

  await host.testKeyAction(
    { action: { type: "command", value: "ping -n 3 127.0.0.1" } }, 2, null);

  assert.deepEqual(lastNotice(registry), {
    text: "命令已启动，结果稍后写入日志", kind: "ok",
  });
});

test("WS-696：非命令动作仍用原「动作执行成功」toast（逐字不变）", async () => {
  const { host, sandbox, registry } = await loadApp();
  host.state.cfg = makeCfg(10);
  host.state.selected = "t1";
  host.state.running = {};
  sandbox.api = async () => ({ ok: true, error: "" });

  await host.testKeyAction({ action: { type: "url", value: "https://example.com" } }, 2, null);

  assert.deepEqual(lastNotice(registry), { text: "动作执行成功：url", kind: "ok" });
});

/* ---------------- 用例：WS-550 门控为 False 时摘要一致性 ---------------- */

test("WS-550：mods_supported=false 时摘要只显示主键（显示 == 实际下发）", async () => {
  // 直接调用生产 keys.js 的 keyHidText（由 loadApp 的 vm 桩加载，非副本）。
  const { host } = await loadApp();
  const item = { code: 240, label: "F13", mods: 1 };   // Ctrl + F13

  // state.cfg 可能为空（未选设备）：不能抛错，保持原有修饰键显示。
  host.state.cfg = null;
  assert.equal(host.keyHidText(item), "Ctrl + F13", "state.cfg 为空时保持原行为");

  // 能力未知 / 明确支持：照常显示修饰键。
  host.state.cfg = { mods_supported: true };
  assert.equal(host.keyHidText(item), "Ctrl + F13", "支持时显示 Ctrl");
  host.state.cfg = {};
  assert.equal(host.keyHidText(item), "Ctrl + F13", "unknown 时照常显示");

  // 关键回归：mods_supported=false 时 apply_device 一条 CFG:MODS 都不发，
  // 摘要绝不能再显示「Ctrl」（修复前这里返回 "Ctrl + F13"）。
  host.state.cfg = { mods_supported: false };
  assert.equal(host.keyHidText(item), "F13",
    "门控为 False 时摘要只显示主键，不出现「显示 Ctrl、实际不发」");
});

/* ---------------- 用例：WS-618 结论写回 / 重新检测 ---------------- */

test("WS-618：结论由 unknown 写回 false 后摘要卡立即只显示主键", async () => {
  // 生产入口：app.js 的 ensureModsCapability()（vm 桩加载，不是副本）。
  // 修复前它只调 renderKeyDrawer()，抽屉关着时摘要卡一直停在「Ctrl + F13」。
  const { host, sandbox, grid } = await loadApp();
  const cfg = makeCfg(10);
  cfg.mods_supported = null;          // VERSION 变化后重探的初始态
  cfg.keys[0].mods = 1;               // Ctrl + F13
  host.state.cfg = cfg;
  host.state.editingKey = null;       // 抽屉关着：只有摘要卡会变
  host.renderKeys();
  assert.equal(grid.children[0].querySelector(".kc-hid").textContent, "Ctrl + F13",
    "结论未知时摘要照常显示修饰键");

  sandbox.api = async () => ({ sent: true, supported: false, reason: "unsupported" });
  await host.ensureModsCapability();

  assert.equal(cfg.mods_supported, false);
  assert.equal(grid.children[0].querySelector(".kc-hid").textContent, "F13",
    "写回 false 后摘要卡必须重绘：显示 == 实际下发");
});

test("WS-618：旧固件点「重新检测」不会暂时打开修饰键门控", async () => {
  // 修复前 redetectModsCapability() 先把 cfg.mods_supported 清成 null，
  // 超时结果又是 null —— 抽屉与摘要都退回「支持」，apply_device 会发 CFG:MODS。
  const { host, sandbox, grid } = await loadApp();
  const cfg = makeCfg(10);
  cfg.mods_supported = false;         // 已判定旧固件
  cfg.keys[0].mods = 1;
  host.state.cfg = cfg;
  host.state.editingKey = null;
  host.renderKeys();
  assert.equal(grid.children[0].querySelector(".kc-hid").textContent, "F13");

  let calledPath = null;
  sandbox.api = async (path) => {
    calledPath = String(path);
    return { sent: true, supported: null, reason: "probe_timeout" };
  };
  await host.redetectModsCapability();

  assert.match(calledPath, /\/mods\?reset=1$/, "重新检测要带 ?reset=1");
  assert.equal(cfg.mods_supported, false, "未定论的重探必须保留原 false 结论");
  assert.equal(host.keyHidText(cfg.keys[0]), "F13",
    "重探期间/之后摘要都不能重新出现修饰键");
  assert.equal(grid.children[0].querySelector(".kc-hid").textContent, "F13");
});

/* ---------------- 用例：WS-661 按键媒体键 ---------------- */

// 服务端 /api/keycodes 里 7 个媒体键的 label（与 locales 同源）。标签文本本身
// 由生产表提供，这里只按 code 取，避免在测试里另存一份文案。
const MEDIA_CODES = [461, 438, 437, 439, 482, 489, 490];
const MEDIA_LABELS = {
  461: "播放/暂停", 438: "上一曲", 437: "下一曲", 439: "停止",
  482: "静音", 489: "音量 +", 490: "音量 −",
};

/** 往桩的键码表里补上媒体键（真实顺序：键盘 → 媒体 → 特殊 0）。 */
function withMedia(host) {
  host.state.keycodes = host.state.keycodes
    .filter((k) => k.code !== 0)
    .concat(MEDIA_CODES.map((code) => ({ code, label: MEDIA_LABELS[code] })),
            [{ code: 0, label: "不发键" }]);
}

test("WS-661：支持时下拉出现「媒体键」分组，且「特殊」仍在最后", async () => {
  const { host, sandbox } = await loadApp();
  withMedia(host);
  host.state.cfg = { media_supported: true, mods_supported: true };

  const html = sandbox.keyOptions(240);
  assert.match(html, /<optgroup[^>]*label="媒体键">/, "支持的固件要看到媒体分组");
  assert.match(html, /value="461"/, "播放/暂停 = 256 + 0xCD = 461");
  assert.match(html, />播放\/暂停</, "媒体项用中文标签，不显示数字");
  const mediaAt = html.indexOf("媒体键");
  const specialAt = html.indexOf("特殊");
  assert.ok(mediaAt > 0 && specialAt > mediaAt,
    "「特殊」必须排在媒体分组之后 —— 未知键码回退第一项时不能落到 0");
});

test("WS-661：旧固件（不支持 / 未定论）不列媒体分组，已选中的那一项仍显示", async () => {
  const { host, sandbox } = await loadApp();
  withMedia(host);

  for (const verdict of [false, null]) {
    host.state.cfg = { media_supported: verdict, mods_supported: true };
    const html = sandbox.keyOptions(240);
    assert.doesNotMatch(html, /<optgroup[^>]*label="媒体键">/,
      "没有明确 MEDIA:1 就不能让用户选媒体键");
    assert.doesNotMatch(html, /value="437"/);
  }

  // 存档里已经是媒体码时至少保留选中项，否则下拉会退回第一项、显示成 F13。
  host.state.cfg = { media_supported: false, mods_supported: true };
  const kept = sandbox.keyOptions(461);
  assert.match(kept, /value="461" selected/);
  assert.match(kept, /播放\/暂停/);
});

test("WS-661：选中媒体键时修饰键整块禁用并说明，摘要显示中文标签", async () => {
  const { host, registry } = await loadApp();
  withMedia(host);
  const cfg = makeCfg(10);
  cfg.media_supported = true;
  cfg.mods_supported = true;
  cfg.keys[0] = {
    code: 461, label: "播放/暂停", mods: 3,   // 以前可能残留 Ctrl+Shift
    action: { type: "none", value: "", macro: [] },
  };
  host.state.cfg = cfg;
  host.renderKeys();
  host.openKeyDrawer(0);

  const body = registry["#keyDrawerBody"][0].innerHTML;
  const boxes = body.match(/<input type="checkbox"[^>]*>/g) || [];
  assert.ok(boxes.length >= 4, "修饰键行仍然渲染出来（只是禁用）");
  assert.ok(boxes.every((b) => /\bdisabled\b/.test(b)),
    "媒体键没有修饰位，4 个复选框必须全部禁用");
  assert.match(body, /媒体键不支持修饰键/);
  assert.doesNotMatch(body, /当前固件不支持修饰键/,
    "这是媒体键的无修饰说明，不是旧固件的「升级固件」提示");

  // 摘要：中文标签，且绝不能出现 Ctrl（consumer 报告没有修饰位）。
  assert.equal(host.keyHidText(cfg.keys[0]), "播放/暂停");
  assert.doesNotMatch(host.keyHidText(cfg.keys[0]), /Ctrl/);
});

test("WS-661：HID 下拉切到媒体键会清掉修饰掩码", async () => {
  const { host, registry } = await loadApp();
  withMedia(host);
  const cfg = makeCfg(10);
  cfg.media_supported = true;
  cfg.mods_supported = true;
  cfg.keys[0].mods = 5;                     // Ctrl + Alt，先有旧掩码
  host.state.cfg = cfg;
  host.renderKeys();

  // 生产代码用 $("#kdHid").onchange 绑定：先把选择器登记到桩 registry，
  // 再开抽屉，才能拿到同一个节点并触发真实处理器。
  registry["#kdHid"] = [makeEl("#kdHid")];
  host.openKeyDrawer(0);
  registry["#kdHid"][0].onchange({ target: { value: "489" } });

  assert.equal(cfg.keys[0].code, 489);
  assert.equal(cfg.keys[0].label, "音量 +");
  assert.equal(cfg.keys[0].mods, 0, "媒体键不允许组合出 Ctrl+音量+");
});

test("WS-661：能力探测 True 后分组出现，False 后隐藏", async () => {
  const { host, sandbox } = await loadApp();
  withMedia(host);
  host.state.cfg = { media_supported: null, mods_supported: true };
  sandbox.api = async (path) => {
    assert.match(String(path), /\/media$/, "探测走 /api/device/<id>/media");
    return { sent: true, supported: true };
  };
  await host.ensureMediaCapability();
  assert.equal(host.state.cfg.media_supported, true);
  assert.match(sandbox.keyOptions(240), /<optgroup[^>]*label="媒体键">/);

  host.state.cfg = { media_supported: null, mods_supported: true };
  sandbox.api = async () => ({ sent: true, supported: false });
  await host.ensureMediaCapability();
  assert.equal(host.state.cfg.media_supported, false);
  assert.doesNotMatch(sandbox.keyOptions(240), /<optgroup[^>]*label="媒体键">/);
});

/* ---------------- 用例：WS-665 评审修复 ---------------- */

test("WS-665：切语言后「媒体键」与「特殊」两组 label 各自换，不会串组", async () => {
  // 修复前 retranslateKeyDrawer() 用 $("#kdHid optgroup")（querySelector 取第一个）
  // 去写「特殊」组；而 keyOptions() 现在先输出媒体组，于是媒体组被写成「特殊」，
  // 真正的特殊组停在旧语言。这里给两组各注册一个桩，按生产选择器观察。
  const { host, sandbox, registry } = await loadApp();
  withMedia(host);
  const cfg = makeCfg(10);
  cfg.media_supported = true;
  cfg.mods_supported = true;
  host.state.cfg = cfg;
  host.renderKeys();
  host.openKeyDrawer(0);

  const body = registry["#keyDrawerBody"][0];
  assert.match(body.innerHTML, /data-group="media"/, "媒体组要带 data-group 标识");
  assert.match(body.innerHTML, /data-group="special"/, "特殊组要带 data-group 标识");

  // 生产代码用属性选择器取节点：桩按同一选择器注册，才能观察到属性改写。
  const mediaOg = makeEl('optgroup[data-group="media"]');
  const specialOg = makeEl('optgroup[data-group="special"]');
  mediaOg.label = "媒体键";
  specialOg.label = "特殊";
  registry['#kdHid optgroup[data-group="media"]'] = [mediaOg];
  registry['#kdHid optgroup[data-group="special"]'] = [specialOg];

  const en = JSON.parse(
    readFileSync(new URL("../locales/en-US.json", STATIC_DIR), "utf8"));
  sandbox.i18n.setMessages(en, "en-US");
  host.retranslateKeyDrawer();

  assert.equal(mediaOg.label, "Media keys",
    "媒体组的 label 必须写成「Media keys」，不能是「Special」");
  assert.equal(specialOg.label, "Special", "特殊组也要跟着换，并且只改自己");
});

test("WS-665：判成不支持后有「重新检测」，超时不提前打开门控", async () => {
  // 修复前只有提示文字，没有调用 /media?reset=1 的入口：两次丢包就永久隐藏媒体组。
  const { host, sandbox, registry } = await loadApp();
  withMedia(host);
  const cfg = makeCfg(10);
  cfg.media_supported = false;
  cfg.mods_supported = true;
  cfg.keys[0] = {
    code: 461, label: "播放/暂停", mods: 0,
    action: { type: "none", value: "", macro: [] },
  };
  host.state.cfg = cfg;
  host.renderKeys();

  registry["#kdMediaRedetect"] = [makeEl("#kdMediaRedetect")];
  host.openKeyDrawer(0);
  const body = registry["#keyDrawerBody"][0];
  assert.match(body.innerHTML, /当前固件不支持媒体键/);
  assert.match(body.innerHTML, /id="kdMediaRedetect"/, "提示旁要有「重新检测」按钮");

  let calledPath = null;
  sandbox.api = async (path) => {
    calledPath = String(path);
    return { sent: true, supported: null, reason: "probe_timeout" };
  };
  registry["#kdMediaRedetect"][0].onclick();
  // 重探是 async：flush 两轮让它跑完。
  await flush();
  await flush();

  assert.match(calledPath, /\/media\?reset=1$/, "重新检测要清后端计数（?reset=1）");
  assert.equal(cfg.media_supported, false,
    "未定论的重探必须保留原 false 结论，不能暂时放开媒体键");
  assert.match(registry["#keyDrawerBody"][0].innerHTML, /当前固件不支持媒体键/);
});

/* ---------------- 用例：WS-714 按键行摘要带动作目标 ----------------
 * 生产入口：app.js 的 renderKeys() → keys.js 的 refreshKeyCard()。这里读的是
 * 真实渲染出来的 .kc-act 文本与 .kc-main 的 title，不是另写一份摘要逻辑。
 */

/** 用一行配置跑一次生产渲染，返回该行的行内摘要与悬停全文。 */
async function summarize(action) {
  const ctx = await loadApp();
  const cfg = makeCfg(10);
  cfg.keys[0].action = action;
  ctx.host.state.cfg = cfg;
  ctx.host.renderKeys();
  const card = ctx.grid.children[0];
  return {
    text: card.querySelector(".kc-act").textContent,
    title: card.querySelector(".kc-main").title,
    ctx,
  };
}

test("WS-714：执行命令只显示首词，后面的参数用 … 省略；title 是完整命令行", async () => {
  const { text, title } = await summarize({ type: "command", value: "git pull --rebase" });
  assert.equal(text, "执行命令 · git …");
  assert.equal(title, "执行命令 · git pull --rebase", "悬停要能看到完整命令行");
});

test("WS-714：执行命令单个 token 不加省略号", async () => {
  const { text, title } = await summarize({ type: "command", value: "shutdown" });
  assert.equal(text, "执行命令 · shutdown");
  assert.equal(title, "执行命令 · shutdown");
});

test("WS-714：启动程序只显示文件名，带空格的引号路径不能被截成 C:\\Program", async () => {
  const { text, title } = await summarize({
    type: "launch",
    value: '"C:\\Program Files\\VideoLan\\VLC\\vlc.exe" --fullscreen',
  });
  assert.equal(text, "启动程序 · vlc.exe");
  assert.doesNotMatch(text, /Program Files/, "行内不显示目录");
  assert.match(title, /C:\\Program Files\\VideoLan\\VLC\\vlc\.exe/, "title 含完整路径");
  assert.match(title, /^启动程序 · /, "title 与行内同源，同一套类型文案");
});

test("WS-714：命令首词是带空格的引号路径时取 basename", async () => {
  const { text, title } = await summarize({
    type: "command",
    value: '"C:\\Program Files\\Git\\bin\\bash.exe" -c "npm run build"',
  });
  assert.equal(text, "执行命令 · bash.exe …");
  assert.match(title, /^执行命令 · "C:\\Program Files\\Git\\bin\\bash\.exe" -c /);
});

test("WS-714：网址去掉 userinfo 与查询串，行内与 title 都不泄露", async () => {
  const { text, title } = await summarize({
    type: "url",
    value: "https://user:pw@example.com/a/b?token=1",
  });
  assert.equal(text, "打开网址 · example.com/a/b");
  assert.equal(title, "打开网址 · https://example.com/a/b", "title 保留完整路径但不带查询串");
  for (const s of [text, title]) {
    assert.doesNotMatch(s, /user:pw/, "账号口令不能出现在行内或 title");
    assert.doesNotMatch(s, /token=1/, "查询串不能出现在行内或 title");
  }
});

test("WS-714：网址无 scheme 照常显示主机与路径", async () => {
  const { text, title } = await summarize({ type: "url", value: "github.com/bbllmaster" });
  assert.equal(text, "打开网址 · github.com/bbllmaster");
  assert.equal(title, "打开网址 · github.com/bbllmaster");
  for (const s of [text, title]) {
    assert.doesNotMatch(s, /undefined|null|·\s*$/, "解析失败不能留下空白或 undefined");
  }
});

test("WS-714：网址保留端口，末尾斜杠不显示", async () => {
  const { text } = await summarize({ type: "url", value: "https://Example.com:8080/" });
  assert.equal(text, "打开网址 · Example.com:8080");
});

test("WS-714：宏显示步数与首步，text: 正文只给长度且不进 title", async () => {
  const { text, title } = await summarize({
    type: "macro",
    value: "key:ctrl+alt+t\ntext:hunter2\nwait:200",
    macro: [
      { type: "key", value: "ctrl+alt+t" },
      { type: "text", value: "hunter2" },
      { type: "delay", value: 200 },
    ],
  });
  assert.equal(text, "宏 · 3 步 · key:ctrl+alt+t");
  assert.match(title, /^宏 · 3 步 · key:ctrl\+alt\+t -> text\(7 chars\) -> delay:200$/);
  for (const s of [text, title]) {
    assert.doesNotMatch(s, /hunter2/, "宏正文不能出现在行内或 title");
  }
});

test("WS-714：宏首步是 text: 时也不带正文", async () => {
  const { text, title } = await summarize({
    type: "macro",
    value: "text:hunter2",
    macro: [{ type: "text", value: "hunter2" }],
  });
  assert.equal(text, "宏 · 1 步 · text(7 chars)");
  assert.doesNotMatch(title, /hunter2/);
});

test("WS-714：值为空只显示类型，不出现孤零零的 ·", async () => {
  const cases = [
    [{ type: "launch", value: "" }, "启动程序"],
    [{ type: "url", value: "   " }, "打开网址"],
    [{ type: "command", value: "" }, "执行命令"],
    [{ type: "macro", value: "", macro: [] }, "宏 · 0 步"],
    [{ type: "macro", value: "key:Tab", macro: "oops" }, "宏 · 0 步"],
    [{ type: "none", value: "", macro: [] }, "仅 HID"],
    [{ type: "media", value: "" }, "媒体键"],
  ];
  for (const [action, want] of cases) {
    const { text, title } = await summarize(action);
    assert.equal(text, want, "空目标时只显示类型：" + JSON.stringify(action));
    assert.equal(title, want, "title 同样不留孤零零的 ·");
    assert.doesNotMatch(text, /·\s*$/, "行内不能以分隔符结尾");
  }
});

test("WS-714：action 为 null / 缺字段时不抛错、不显示 undefined", async () => {
  for (const action of [null, {}, { type: "url" }]) {
    const { text, title } = await summarize(action);
    assert.ok(text && !/undefined|null/.test(text), "摘要不能为空或 undefined：" + JSON.stringify(action));
    assert.equal(title, text);
  }
});

test("WS-714：英文界面用英文类型词，分隔符不变", async () => {
  const ctx = await loadApp();
  const cfg = makeCfg(10);
  cfg.keys[0].action = { type: "launch", value: "C:\\tools\\vlc.exe" };
  cfg.keys[1].action = { type: "command", value: "git pull --rebase" };
  ctx.host.state.cfg = cfg;
  ctx.host.renderKeys();

  const en = JSON.parse(readFileSync(new URL("../locales/en-US.json", STATIC_DIR), "utf8"));
  ctx.sandbox.i18n.setMessages(en, "en-US");
  ctx.host.renderKeys();

  assert.equal(ctx.grid.children[0].querySelector(".kc-act").textContent, "Launch · vlc.exe");
  assert.equal(ctx.grid.children[0].querySelector(".kc-main").title, "Launch · C:\\tools\\vlc.exe");
  assert.equal(ctx.grid.children[1].querySelector(".kc-act").textContent, "Run command · git …");
});

/* ---------------- 用例：WS-718 宏 url:/browser: 步骤脱敏 + 畸形网址 ----------------
 * WS-716 评审打回的两类泄露：宏里的 url:/browser: 步骤原样透传整段网址；
 * 网址口令里带 / 或 ? 时 authority 被切早、userinfo 漏出来。
 * 仍走生产入口 renderKeys() → refreshKeyCard()，断言行内与 title 两处。
 */

test("WS-718：宏首步是 url: 时只显示 host/path，查询串不进行内与 title", async () => {
  const { text, title } = await summarize({
    type: "macro",
    value: "url:https://hooks.example.com/notify?token=SECRET123",
    macro: [{ type: "url", value: "https://hooks.example.com/notify?token=SECRET123" }],
  });
  assert.equal(text, "宏 · 1 步 · url:hooks.example.com/notify");
  assert.equal(title, "宏 · 1 步 · url:hooks.example.com/notify");
  for (const s of [text, title]) {
    assert.doesNotMatch(s, /SECRET123|token=/, "查询串不能出现在行内或 title");
  }
});

test("WS-718：宏首步是 browser: 时去掉 userinfo 与查询串", async () => {
  const { text, title } = await summarize({
    type: "macro",
    value: "browser:https://user:pw@intranet.example.com/admin?session=x",
    macro: [{ type: "browser", value: "https://user:pw@intranet.example.com/admin?session=x" }],
  });
  assert.equal(text, "宏 · 1 步 · browser:intranet.example.com/admin");
  assert.equal(title, "宏 · 1 步 · browser:intranet.example.com/admin");
  for (const s of [text, title]) {
    assert.doesNotMatch(s, /user:pw|session=/, "账号口令与查询串不能出现在行内或 title");
  }
});

test("WS-718：宏里 url: 不是首步时 title 也只拼脱敏后的值", async () => {
  const { text, title } = await summarize({
    type: "macro",
    value: "key:ctrl+l\nurl:https://user:pw@example.com/a?token=1",
    macro: [
      { type: "key", value: "ctrl+l" },
      { type: "url", value: "https://user:pw@example.com/a?token=1" },
    ],
  });
  assert.equal(text, "宏 · 2 步 · key:ctrl+l");
  assert.equal(title, "宏 · 2 步 · key:ctrl+l -> url:example.com/a");
  for (const s of [text, title]) {
    assert.doesNotMatch(s, /user:pw|token=/, "title 里的后续步骤同样不能泄露");
  }
});

test("WS-718：口令带 / 的畸形网址退回只显示类型，不露出半截口令", async () => {
  const { text, title } = await summarize({ type: "url", value: "https://u:p/ss@example.com/a" });
  assert.equal(text, "打开网址", "解析不出合法主机时只显示类型");
  assert.equal(title, "打开网址");
  for (const s of [text, title]) {
    assert.doesNotMatch(s, /u:p|ss@|example\.com/, "畸形网址不能露出半截 userinfo");
  }
});

test("WS-718：口令带 ? 的畸形网址退回只显示类型", async () => {
  const { text, title } = await summarize({ type: "url", value: "https://user:pa?ss@example.com/a" });
  assert.equal(text, "打开网址");
  assert.equal(title, "打开网址");
  for (const s of [text, title]) {
    assert.doesNotMatch(s, /user:pa/, "半截口令不能出现在行内或 title");
  }
});

test("WS-718：非 // 的 scheme（mailto:）不把收件人当成 userinfo", async () => {
  const { text, title } = await summarize({ type: "url", value: "mailto:someone@example.com" });
  assert.equal(text, "打开网址", "没有 authority 的 scheme 退回类型，不显示被截断的地址");
  assert.equal(title, "打开网址");
  assert.doesNotMatch(text, /example\.com/);
});

test("WS-718：首屏渲染的 title 属性就是脱敏后的全文（不靠 refreshKeyCard 补）", async () => {
  const ctx = await loadApp();
  const cfg = makeCfg(10);
  cfg.keys[0].action = {
    type: "macro",
    value: "browser:https://user:pw@intranet.example.com/admin?session=x",
    macro: [{ type: "browser", value: "https://user:pw@intranet.example.com/admin?session=x" }],
  };
  ctx.host.state.cfg = cfg;
  ctx.host.renderKeys();

  // harness 的 innerHTML 是桩，不会解析成 DOM：首屏 title 只能从模板串上断言。
  const html = ctx.grid.children[0].innerHTML;
  assert.match(html, /title="宏 · 1 步 · browser:intranet\.example\.com\/admin"/,
    "首屏按钮属性要带脱敏后的 title");
  assert.doesNotMatch(html, /user:pw|session=/, "首屏 HTML 也不能泄露 userinfo 与查询串");
});

/* ---------------- 用例：WS-719 无 scheme 的 host:port 不能被当成 scheme ----------------
 * WS-718 的「非 // 的 scheme 一律退回类型」写宽了：`example.com:8080` 里的
 * `example.com:` 也命中该正则，整条目标被吃掉（与父任务验收「网址带端口：
 * 显示 example.com:8080」相违，`localhost:3000` 这类内网地址是真实用法）。
 * 现在冒号后是纯数字端口时按 host[:port] 解析；`mailto:` / 畸形 userinfo 仍退回类型。
 */

test("WS-719：无 scheme 带端口的网址照常显示主机与端口", async () => {
  const { text, title } = await summarize({ type: "url", value: "example.com:8080" });
  assert.equal(text, "打开网址 · example.com:8080");
  assert.equal(title, "打开网址 · example.com:8080");
});

test("WS-719：无 scheme 带端口与路径的网址照常显示主机、端口与路径", async () => {
  const { text, title } = await summarize({ type: "url", value: "example.com:8080/a/b" });
  assert.equal(text, "打开网址 · example.com:8080/a/b");
  assert.equal(title, "打开网址 · example.com:8080/a/b");
});

test("WS-719：localhost:port 这类本地地址不能丢目标", async () => {
  const { text, title } = await summarize({ type: "url", value: "localhost:3000" });
  assert.equal(text, "打开网址 · localhost:3000");
  assert.equal(title, "打开网址 · localhost:3000");
});

test("WS-719：带端口的网址仍去掉查询串", async () => {
  const { text } = await summarize({ type: "url", value: "example.com:8080/a?token=1" });
  assert.equal(text, "打开网址 · example.com:8080/a");
  assert.doesNotMatch(text, /token=1/);
});

test("WS-719：协议相对网址 //example.com/x 照常显示主机与路径", async () => {
  const { text, title } = await summarize({ type: "url", value: "//example.com/x" });
  assert.equal(text, "打开网址 · example.com/x");
  assert.equal(title, "打开网址 · example.com/x");
});

test("WS-719：宏首步是脱敏后为空的 url: 时不出现悬空冒号", async () => {
  const { text, title } = await summarize({
    type: "macro",
    value: "url:https://",
    macro: [{ type: "url", value: "https://" }],
  });
  assert.equal(text, "宏 · 1 步 · url");
  assert.equal(title, "宏 · 1 步 · url");
  assert.doesNotMatch(text, /url:$/, "空值不能留下悬空的冒号");
});

/* ---------------- WS-720：命令动作的可选工作目录 ---------------- */

/** 深度优先按 class 找桩节点（抽屉的目录行是嵌套的 div.browse-row）。 */
function findByClass(el, cls) {
  if (!el || !el.classList) return null;
  if (el.classList.contains(cls)) return el;
  for (const child of el.children || []) {
    const hit = findByClass(child, cls);
    if (hit) return hit;
  }
  return null;
}

function cfgWithCommandCwd(cwd) {
  const cfg = makeCfg(10);
  cfg.keys[2] = {
    code: 242, label: "F15", mods: 0,
    action: { type: "command", value: "git pull", macro: [], cwd },
  };
  return cfg;
}

test("WS-720：抽屉的 command 分支出现工作目录输入并预填已保存值", async () => {
  const { host, registry } = await loadApp();
  host.state.cfg = cfgWithCommandCwd("D:\\proj");
  host.renderKeys();
  host.openKeyDrawer(2);

  const holder = registry["#kdValueBox"][0];
  const cwdInput = findByClass(holder, "cwd");
  assert.ok(cwdInput, "执行命令必须渲染「工作目录（可选）」输入，否则只能继续用 cd /d 绕");
  assert.equal(cwdInput.value, "D:\\proj");
  assert.match(cwdInput.placeholder, /启动目录/, "placeholder 要说明默认是上位机启动目录");
  assert.ok(cwdInput.title, "目录输入要有 title 说明相对命令在该目录执行");
  assert.ok(findByClass(holder, "browse"), "要有「选择…」目录选择按钮（复用 /api/browse kind=dir）");
});

test("WS-720：编码器卡同一个渲染函数也有目录输入（窄栏两个入口一致）", async () => {
  const { host, document } = await loadApp();
  const holder = document.createElement("div");
  const action = { type: "command", value: "npm run dev", macro: [], cwd: "" };

  host.renderActionInput(holder, { action },
                         { dataset: { idx: "enc-CW" } });

  const cwdInput = findByClass(holder, "cwd");
  assert.ok(cwdInput, "编码器卡的方向动作也走 renderActionInput，必须同样有目录行");
  assert.equal(cwdInput.value, "");
});

test("WS-720：切走动作类型再切回，已填目录仍在，命令文本照旧清空", async () => {
  const { host, registry } = await loadApp();
  const cfg = cfgWithCommandCwd("");
  host.state.cfg = cfg;
  host.renderKeys();
  host.openKeyDrawer(2);

  const item = cfg.keys[2];
  const holder = registry["#kdValueBox"][0];
  const cwdInput = findByClass(holder, "cwd");
  cwdInput.value = "D:\\work dir\\项目";
  cwdInput.oninput();
  assert.equal(item.action.cwd, "D:\\work dir\\项目", "输入即写回动作（草稿同步）");

  // #kdAct 的 onchange 走生产 actionForType()：类型换了，value 清空，目录保留。
  item.action = host.actionForType("url", { dataset: { idx: "2" } });
  assert.equal(item.action.type, "url");
  assert.equal(item.action.cwd, undefined, "目录只属于命令动作");

  item.action = host.actionForType("command", { dataset: { idx: "2" } });
  assert.equal(item.action.cwd, "D:\\work dir\\项目",
               "切回执行命令时目录不能丢（草稿里存着）");
  assert.equal(item.action.value, "", "命令文本仍按旧行为清空");
});

test("WS-720：清除按钮同时清掉草稿，再切回来不会复活旧目录", async () => {
  const { host, registry } = await loadApp();
  const cfg = cfgWithCommandCwd("D:\\proj");
  host.state.cfg = cfg;
  host.renderKeys();
  host.openKeyDrawer(2);

  const item = cfg.keys[2];
  const holder = registry["#kdValueBox"][0];
  findByClass(holder, "cwd-clear").onclick();
  assert.equal(item.action.cwd, "");
  assert.equal(findByClass(holder, "cwd").value, "");

  item.action = host.actionForType("url", { dataset: { idx: "2" } });
  item.action = host.actionForType("command", { dataset: { idx: "2" } });
  assert.equal(item.action.cwd, undefined, "清空后不应从草稿里带回旧值");
});

test("WS-720：悬停标题追加目录，行内摘要仍只有「类型 · 首词 …」", async () => {
  const withCwd = await summarize({
    type: "command", value: "git pull", macro: [], cwd: "D:\\proj",
  });
  assert.equal(withCwd.text, "执行命令 · git …",
               "行内摘要不能被目录污染（WS-714 的首词区分度要保留）");
  assert.equal(withCwd.title, "执行命令 · git pull · 目录 D:\\proj",
               "两个都跑 git pull 的键靠悬停区分");

  const quoted = await summarize({
    type: "command", value: "git pull", macro: [], cwd: '"D:\\My Project"',
  });
  assert.equal(quoted.title, "执行命令 · git pull · 目录 D:\\My Project",
               "粘贴的带引号路径在标题里也不显示引号");

  const plain = await summarize({ type: "command", value: "git pull", macro: [] });
  assert.equal(plain.title, "执行命令 · git pull", "没有目录时标题与以前逐字一致");
});

/* ---------------- WS-724：草稿不能跨设备串味 ---------------- */

/** 把抽屉里的 #kdAct 接到桩上，和真页面一样走 keys.js 的 onchange 接线。 */
function bindActSelect(registry) {
  registry["#kdAct"] = [makeEl("#kdAct")];
  return registry["#kdAct"][0];
}

test("WS-724：设备 A 填过的目录不得出现在设备 B 的同号键上", async () => {
  const { host, registry } = await loadApp();

  // 设备 A：3 号键是 command，目录 D:\projA；打开抽屉即把目录写进草稿。
  host.state.selected = "dev-A";
  host.state.cfg = cfgWithCommandCwd("D:\\projA");
  host.renderKeys();
  const actA = bindActSelect(registry);
  host.openKeyDrawer(2);

  // 切到设备 B：同号键也是 command，但目录为空。
  host.closeKeyDrawer(false);
  host.state.selected = "dev-B";
  host.state.cfg = cfgWithCommandCwd("");
  host.renderKeys();
  host.openKeyDrawer(2);

  // 真实接线：切到「打开网址」再切回「执行命令」。
  actA.onchange({ target: { value: "url" } });
  actA.onchange({ target: { value: "command" } });

  const actionB = host.state.cfg.keys[2].action;
  assert.equal(actionB.type, "command");
  assert.equal(actionB.cwd, undefined,
               "B 的按键不能带着 A 的目录 —— 那正是「错目录执行」（device:input 草稿键）");
});

test("WS-724：同设备重开抽屉时空目录会覆盖旧草稿", async () => {
  const { host, registry } = await loadApp();

  host.state.selected = "dev-A";
  host.state.cfg = cfgWithCommandCwd("D:\\projA");
  host.renderKeys();
  const act = bindActSelect(registry);
  host.openKeyDrawer(2);

  // 配置被外部换掉（导入 / 重新读取）：同号键的目录变空，抽屉必须重新认值。
  host.closeKeyDrawer(false);
  host.state.cfg = cfgWithCommandCwd("");
  host.renderKeys();
  host.openKeyDrawer(2);

  act.onchange({ target: { value: "url" } });
  act.onchange({ target: { value: "command" } });
  assert.equal(host.state.cfg.keys[2].action.cwd, undefined,
               "空 cwd 也要写进草稿，否则旧草稿会在切回命令时复活");
});

/* ---------------- 用例：WS-775 标点与符号 ---------------- */

// 服务器 /api/keycodes 的 punct（顺序即下拉顺序），label 就是字符本身。
const PUNCT_CODES = [96, 45, 61, 91, 93, 92, 59, 39, 44, 46, 47];
const PUNCT_LABELS = {
  96: "`", 45: "-", 61: "=", 91: "[", 93: "]", 92: "\\",
  59: ";", 39: "'", 44: ",", 46: ".", 47: "/",
};

/** 按服务端表顺序补上符号项（键盘码 → 符号 → 媒体 → 特殊 0）。 */
function withPunct(host) {
  const punct = PUNCT_CODES.map((code) => ({ code, label: PUNCT_LABELS[code] }));
  const before = host.state.keycodes.filter((k) => k.code !== 0 && k.code < 256);
  const media = host.state.keycodes.filter((k) => k.code >= 256);
  const zero = host.state.keycodes.filter((k) => k.code === 0);
  host.state.keycodes = before.concat(punct, media, zero);
  host.state.punct = PUNCT_CODES.slice();
}

test("WS-775：punct 存在时渲染「标点与符号」组，位置在媒体组之后、特殊组之前", async () => {
  const { host, sandbox } = await loadApp();
  withMedia(host);
  withPunct(host);
  host.state.cfg = { media_supported: true, mods_supported: true };

  const html = sandbox.keyOptions(240);
  assert.match(html, /<optgroup data-group="punct" label="标点与符号">/,
    "符号组要有自己的分组名与 data-group");
  const mediaAt = html.indexOf('data-group="media"');
  const punctAt = html.indexOf('data-group="punct"');
  const specialAt = html.indexOf('data-group="special"');
  assert.ok(mediaAt > 0 && punctAt > mediaAt && specialAt > punctAt,
    "顺序必须是 普通 → 媒体 → 标点与符号 → 特殊");

  // 组内 11 项一个不少，且按服务端顺序。
  const group = html.slice(punctAt, html.indexOf("</optgroup>", punctAt));
  const values = [...group.matchAll(/value="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(values, PUNCT_CODES, "符号组条目与顺序必须来自 punct 列表");

  // 选中符号时仍能在组内选中（不会退回第一项）。
  assert.match(sandbox.keyOptions(91), /value="91" selected/);
});

test("WS-775：符号组从普通段取出，普通与媒体两组的条目和顺序不变", async () => {
  const { host, sandbox } = await loadApp();
  withMedia(host);
  host.state.cfg = { media_supported: true, mods_supported: true };

  const before = sandbox.keyOptions(240);
  withPunct(host);
  const after = sandbox.keyOptions(240);

  const plain = (html) => html.split("<optgroup")[0];
  assert.equal(plain(after), plain(before),
    "普通段必须还是原来那 12 个 F13–F24，位置与顺序不变");
  const media = (html) => {
    const at = html.indexOf('data-group="media"');
    return html.slice(at, html.indexOf("</optgroup>", at));
  };
  assert.equal(media(after), media(before), "媒体组的条目和顺序也不能被动过");
});

test("WS-775：旧后端没有 punct 字段时整组不渲染，界面与改动前一致", async () => {
  const { host, sandbox } = await loadApp();
  // loadApp() 的 /api/keycodes 桩不含 punct —— 正是旧后端的样子。
  // （state 在 vm 沙箱里，跨 realm 的数组不能 deepStrictEqual，只看长度。）
  assert.equal(host.state.punct.length, 0);
  const html = sandbox.keyOptions(240);
  assert.doesNotMatch(html, /data-group="punct"/, "没有 punct 就不能出现空组/新组");
  assert.doesNotMatch(html, /标点与符号/);
  // 每个键码仍然只出现一次，顺序不变。
  const values = [...html.matchAll(/value="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(values, [240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 0]);
});

test("WS-775：切语言时符号组的分组名按 data-group 重写", async () => {
  const { host, sandbox, registry } = await loadApp();
  withMedia(host);
  withPunct(host);
  const cfg = makeCfg(10);
  cfg.media_supported = true;
  cfg.mods_supported = true;
  host.state.cfg = cfg;
  host.renderKeys();
  host.openKeyDrawer(0);

  assert.match(registry["#keyDrawerBody"][0].innerHTML, /data-group="punct"/,
    "抽屉里的下拉要真的有这个组，下面的属性重写才有意义");
  const punctOg = makeEl('optgroup[data-group="punct"]');
  punctOg.label = "标点与符号";
  registry['#kdHid optgroup[data-group="punct"]'] = [punctOg];

  const en = JSON.parse(
    readFileSync(new URL("../locales/en-US.json", STATIC_DIR), "utf8"));
  sandbox.i18n.setMessages(en, "en-US");
  host.retranslateKeyDrawer();

  assert.equal(punctOg.label, "Punctuation / symbols",
    "optgroup 的 label 是属性，data-i18n 改不到，必须按 data-group 重写");
});
