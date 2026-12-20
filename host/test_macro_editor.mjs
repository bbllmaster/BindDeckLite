// WS-799：宏「重复 / 循环」编辑器回归用例。
//
// 跑法：cd host && node --test test_macro_editor.mjs
//
// 加载的是**生产** static/keys.js：parseMacro / formatMacro / lintMacroText /
// macroStructureIssues / mountMacroEditor。没有一份解析或校验逻辑是从生产
// 代码抄过来的副本 —— 把 repeat 的 number 输入改回 text、去掉「循环体必须带
// wait」的编辑期提示、或者让文本视图往返丢步骤，这里都会变红。
//
// 第二个用例守「常量同源」：直接解析 host/app.py 的 MACRO_REPEAT_MAX /
// MACRO_LOOP_MIN_WAIT_MS，与 keys.js 的值逐项比对 —— 前端放宽到 100000 而后
// 端只认 1000 的错位会被抓住。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const STATIC_DIR = new URL("./static/", import.meta.url);
const APP_PY = new URL("./app.py", import.meta.url);

/* ---------------- 最小 DOM 桩 ---------------- */

function makeEl(sel = "") {
  const el = {
    _sel: sel,
    _q: new Map(),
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
    hidden: false,
    disabled: false,
    children: [],
    focus() {},
    addEventListener() {},
    removeEventListener() {},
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
    remove() {},
    querySelector(s) {
      if (!this._q.has(s)) this._q.set(s, makeEl(s));
      return this._q.get(s);
    },
    querySelectorAll() { return []; },
    getAttribute(k) { return (this.attributes && this.attributes[k]) ?? null; },
    setAttribute(k, v) {
      this.attributes = this.attributes || {};
      this.attributes[k] = String(v);
    },
    removeAttribute(k) { if (this.attributes) delete this.attributes[k]; },
    insertAdjacentHTML() {},
    closest() { return null; },
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 0, width: 0 }; },
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
  };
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

/* ---------------- 载入生产 keys.js ---------------- */

function loadKeys(lang = "zh-CN") {
  const document = {
    body: makeEl("body"),
    documentElement: makeEl("html"),
    querySelector() { return makeEl("query"); },
    querySelectorAll() { return []; },
    getElementById(id) { return makeEl("#" + id); },
    createElement(tag) { return makeEl(tag); },
    createTextNode(t) { return { textContent: t }; },
    addEventListener() {},
    removeEventListener() {},
  };

  const sandbox = {
    document,
    console,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
    location: { href: "http://127.0.0.1/" },
    URLSearchParams,
    state: {
      cfg: { keys: [] },
      editingKey: null,
      macroView: "steps",
      running: {},
      stopping: {},
    },
    $: (sel, root) => (root || document).querySelector(sel),
    $$: (sel, root) => (root || document).querySelectorAll(sel),
    escapeHtml: (s) => String(s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    markDirty: () => {},
    toast() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  const run = (name) => vm.runInContext(
    readFileSync(new URL(name, STATIC_DIR), "utf8"), sandbox, { filename: name });
  run("i18n.js");
  sandbox.i18n.setMessages(
    JSON.parse(readFileSync(new URL(`../locales/${lang}.json`, STATIC_DIR), "utf8")), lang);

  const keysSrc = readFileSync(new URL("keys.js", STATIC_DIR), "utf8");
  vm.runInContext(keysSrc + `
globalThis.__macro = {
  parseMacro, parseMacroDetailed, formatMacro, formatMacroStep,
  serializeMacroSteps, cleanMacroSteps,
  lintMacroLine, lintMacroText, macroStructureIssues,
  mountMacroEditor, macroStepOptions, macroQuickInserts,
  MACRO_REPEAT_MAX, MACRO_LOOP_MIN_WAIT_MS,
};
`, sandbox, { filename: "keys.js" });

  return { sandbox, doc: sandbox.__macro };
}

const env = loadKeys();
const M = env.doc;

/** 挂一个宏编辑器，返回每一行的 innerHTML 与 action。 */
function mount(steps) {
  const action = { type: "macro", value: "", macro: steps };
  const holder = makeEl("#kdValueBox");
  M.mountMacroEditor(holder, action);
  const wrap = holder.children[0];
  assert.ok(wrap, "宏编辑器没有挂到 holder 上");
  const list = wrap.querySelector(".macro-steps");
  const rows = list.children.map((row) => row.innerHTML);
  const lint = wrap.querySelector('[data-lint="steps"]').innerHTML;
  return { action, rows, lint, list };
}

/* ---------------- 文本 ↔ 步骤 双向一致 ---------------- */

test("文本视图 repeat:3 + key:click 解析成两步，并原样写回", () => {
  const steps = M.parseMacro("repeat:3\nkey:click");
  // 跨 vm 上下文比较：数组原型不同，deepEqual 会误报，直接比字符串。
  assert.equal(steps.map((s) => s.type).join(","), "repeat,key");
  assert.equal(steps[0].value, "3");
  assert.equal(M.formatMacro(steps), "repeat:3\nkey:click");
});

test("loop 不带冒号也能解析，往返仍是 loop", () => {
  const steps = M.parseMacro("loop\nkey:space\nwait:500");
  assert.equal(steps.map((s) => s.type).join(","), "loop,key,delay");
  assert.equal(M.formatMacro(steps), "loop\nkey:space\nwait:500");
});

test("逐行解析保留 repeat 行原文（切视图不改写字面）", () => {
  const steps = M.parseMacroDetailed("repeat:7\nkey:a");
  assert.equal(steps[0].type, "repeat");
  assert.equal(steps[0]._raw, "repeat:7");
  assert.equal(steps[1]._raw, "key:a");
});

/* ---------------- 类型下拉 / 快捷插入 ---------------- */

test("类型下拉与快捷插入都有「重复」「循环」", () => {
  const types = M.macroStepOptions().map(([id]) => id);
  assert.ok(types.includes("repeat"), types.join(","));
  assert.ok(types.includes("loop"), types.join(","));

  const quick = M.macroQuickInserts().map(([id]) => id);
  assert.ok(quick.includes("repeat"), quick.join(","));
  assert.ok(quick.includes("loop"), quick.join(","));
});

/* ---------------- 行渲染：徽标 + number 输入 ---------------- */

test("重复行：number 输入 min=1 max=1000，行首徽标 ↻ ×3", () => {
  const { rows, action } = mount([
    { type: "repeat", value: "3" },
    { type: "key", value: "click" },
  ]);

  assert.match(rows[0], /↻ ×3/, rows[0]);
  assert.match(rows[0], /macro-badge/, rows[0]);
  assert.match(rows[0], /type="number"/, rows[0]);
  assert.match(rows[0], /min="1"/, rows[0]);
  assert.match(rows[0], /max="1000"/, rows[0]);
  // 编辑器只在真正改动时回写 action.value；这里直接断言序列化结果。
  assert.equal(
    M.serializeMacroSteps(M.parseMacroDetailed("repeat:3\nkey:click")),
    "repeat:3\nkey:click");
  assert.equal(action.value, "");
});

test("循环行：没有值输入，行首徽标 ↻ ∞", () => {
  const { rows, action } = mount([
    { type: "loop", value: "" },
    { type: "key", value: "space" },
    { type: "delay", value: 500 },
  ]);

  assert.match(rows[0], /↻ ∞/, rows[0]);
  assert.doesNotMatch(rows[0], /ms-value/, "循环不需要值输入");
  assert.equal(
    M.serializeMacroSteps(M.parseMacroDetailed("loop\nkey:space\nwait:500")),
    "loop\nkey:space\nwait:500");
});

/* ---------------- 编辑期 lint（不等导入） ---------------- */

test("loop 后面没有 wait：编辑期就提示循环体必须带等待", () => {
  const issues = M.lintMacroText("loop\nkey:click");
  assert.ok(issues.length >= 1, JSON.stringify(issues));
  assert.ok(issues.some((i) => i.message.includes("循环体必须包含")), JSON.stringify(issues));
  assert.equal(issues[0].line, 1);
});

test("loop + key + wait:500 没有 lint 问题", () => {
  assert.equal(M.lintMacroText("loop\nkey:space\nwait:500").length, 0);
});

test("wait 太短（10ms）在编辑期就是错误", () => {
  const issues = M.lintMacroText("loop\nkey:click\nwait:10");
  assert.ok(issues.some((i) => i.message.includes("循环体必须包含")), JSON.stringify(issues));
});

test("repeat 的值非法（0 / abc / 1001）在编辑期报错", () => {
  for (const value of ["0", "abc", "1001"]) {
    const issues = M.lintMacroText(`repeat:${value}\nkey:a`);
    assert.ok(issues.some((i) => i.message.includes("重复次数必须是 1–1000 的整数")),
      `${value}: ${JSON.stringify(issues)}`);
  }
});

test("嵌套与末尾无后继在编辑期报错", () => {
  const nested = M.lintMacroText("repeat:2\nrepeat:3\nkey:a");
  assert.ok(nested.some((i) => i.message.includes("不能嵌套")), JSON.stringify(nested));

  const trailing = M.lintMacroText("key:a\nrepeat:3");
  assert.ok(trailing.some((i) => i.message.includes("「重复」后面没有步骤")),
    JSON.stringify(trailing));

  const trailingLoop = M.lintMacroText("key:a\nloop");
  assert.ok(trailingLoop.some((i) => i.message.includes("「循环」后面没有步骤")),
    JSON.stringify(trailingLoop));
});

test("空行不影响结构 lint 的行号", () => {
  const issues = M.lintMacroText("loop\n\nkey:click");
  assert.equal(issues.length, 1, JSON.stringify(issues));
  assert.equal(issues[0].line, 1);
});

test("步骤视图里非法结构也会显示在 lint 区（不用切到文本视图）", () => {
  const { lint } = mount([
    { type: "loop", value: "" },
    { type: "key", value: "click" },
  ]);
  assert.ok(lint.includes("循环体必须包含"), lint);
});

/* ---------------- 行内编辑必须反映到文本视图 ---------------- */

// `parseMacroDetailed` 会给每步留一份 `_raw` 原文，切视图时原样输出。行内改过
// 值之后若还留着原文，文本视图会显示旧值、再切回步骤视图就丢掉这次修改。

function rowInput(list, i, sel) {
  const el = list.children[i].querySelector(sel);
  assert.ok(el, `第 ${i + 1} 行没有 ${sel}`);
  return el;
}

test("步骤视图改 repeat 次数后，序列化输出新值而不是原文", () => {
  const steps = M.parseMacroDetailed("repeat:3\nkey:click");
  const { action, list } = mount(steps);

  const valueEl = rowInput(list, 0, ".ms-value");
  valueEl.value = "5";
  valueEl.oninput();

  assert.equal(action.value, "repeat:5\nkey:click", action.value);
  assert.equal(action.macro[0].value, "5", JSON.stringify(action.macro));
});

test("步骤视图换掉 key 名称后，序列化输出新值而不是原文", () => {
  const steps = M.parseMacroDetailed("key:click");
  const { action, list } = mount(steps);

  const valueEl = rowInput(list, 0, ".ms-value");
  valueEl.value = "space";
  valueEl.oninput();

  assert.equal(action.value, "key:space", action.value);
});

test("步骤视图改 text 的逐字延迟后，序列化输出 text!N: 新值", () => {
  const steps = M.parseMacroDetailed("text!50:hello");
  const { action, list } = mount(steps);

  const delayEl = rowInput(list, 0, ".ms-delay");
  delayEl.value = "80";
  delayEl.oninput();

  assert.equal(action.value, "text!80:hello", action.value);
  assert.equal(action.macro[0].delay, 80, JSON.stringify(action.macro));
});

test("未编辑的步骤仍按原文输出（切视图不改写字面）", () => {
  const steps = M.parseMacroDetailed("repeat:3\nkey:click");
  const { action, list } = mount(steps);

  // 只改第二行，第一行保持原文（含 repeat:3 的写法，不被规范化成别的）。
  const valueEl = rowInput(list, 1, ".ms-value");
  valueEl.value = "space";
  valueEl.oninput();

  assert.equal(action.value, "repeat:3\nkey:space", action.value);
});

/* ---------------- 与后端常量同源 ---------------- */

test("MACRO_REPEAT_MAX / MACRO_LOOP_MIN_WAIT_MS 与 app.py 一致", () => {
  const src = readFileSync(APP_PY, "utf8");
  const num = (name) => {
    const m = new RegExp(`^${name}\\s*=\\s*(\\d+)`, "m").exec(src);
    assert.ok(m, `app.py 里找不到 ${name}`);
    return parseInt(m[1], 10);
  };
  assert.equal(M.MACRO_REPEAT_MAX, num("MACRO_REPEAT_MAX"));
  assert.equal(M.MACRO_LOOP_MIN_WAIT_MS, num("MACRO_LOOP_MIN_WAIT_MS"));
});

/* ---------------- WS-827：等待窗口 appwait ---------------- */

test("类型下拉与快捷插入都有「等待窗口」appwait", () => {
  const types = M.macroStepOptions().map(([id]) => id);
  assert.ok(types.includes("appwait"), types.join(","));
  const quick = M.macroQuickInserts().map(([id]) => id);
  assert.ok(quick.includes("appwait"), quick.join(","));
});

test("appwait 文本视图往返保留标题、冒号路径与秒数", () => {
  for (const text of ["appwait:登录:5", "appwait:C:\\Users", "appwait:MyApp"]) {
    const steps = M.parseMacro(text);
    assert.equal(steps.length, 1);
    assert.equal(steps[0].type, "appwait", text);
    assert.equal(M.formatMacro(steps), text);
  }
  assert.equal(M.parseMacro("appwait:登录:5")[0].value, "登录:5");
});

test("appwait 行渲染占位提示「窗口标题（可选 :秒）」", () => {
  const { rows } = mount([{ type: "appwait", value: "" }]);
  assert.match(rows[0], /placeholder="窗口标题（可选 :秒）"/, rows[0]);
});

test("appwait 空标题在编辑期就是 error（文本视图 + 步骤视图）", () => {
  for (const line of ["appwait:", "appwait:   ", "appwait::5"]) {
    const issues = M.lintMacroText(line);
    assert.ok(
      issues.some((i) => i.level === "error" && i.message.includes("缺少窗口标题")),
      `${line}: ${JSON.stringify(issues)}`);
  }
  assert.equal(M.lintMacroText("appwait:登录:5").length, 0);
  assert.equal(M.lintMacroText("appwait:C:\\Users").length, 0);

  const { lint } = mount([{ type: "appwait", value: "" }]);
  assert.ok(lint.includes("缺少窗口标题"), lint);
});
