// WS-782：按键页「按键自检」的计数口径回归用例。
//
// 运行：cd host && node --test test_press_stats.mjs
//
// 断言对象是 host/static/press_stats.js 里的**生产函数**（浏览器里 app.js 调
// 的就是 window.PressStats 这一份），不在这里复制一份判定逻辑。改动清零基线、
// 分母、切设备隔离、旧后端缺字段的分支，都会让这里真的变红。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import PressStats from "./static/press_stats.js";

const { makeBaseline, view, withCount } = PressStats;

const DEV = "aa:bb";
const OTHER = "cc:dd";

/** 这台设备的原始累计值；各用例只覆盖自己关心的字段。 */
const statsFor = (counts, over) => ({
  [DEV]: Object.assign(
    { counts: counts || {}, total: 0, last_index: null, age: null },
    over,
  ),
});

const at = (stats, over) =>
  view(Object.assign({ stats, devId: DEV, total: 10, connected: true }, over));

test("累加：三颗键各按一次 → 已触发 3/10，三行都 seen", () => {
  const v = at(
    statsFor({ 0: 1, 1: 1, 2: 1, 3: 0 }, { total: 3, last_index: 2, age: 0.4 }),
  );
  assert.equal(v.available, true);
  assert.equal(v.triggered, 3);
  assert.equal(v.rows[0].seen, true);
  assert.equal(v.rows[2].seen, true);
  assert.equal(v.rows[3].seen, false);
  assert.deepEqual(v.last, { index: 2, age: 0.4 });
  assert.equal(v.frozen, false);
});

test("清零基线：只算基线之后的增量，清零前按过的行重新变空心", () => {
  const baseline = makeBaseline({ 0: 1, 2: 2 });

  // 清零那一刻：0 号 1 次、2 号 2 次；之后 0 号再按 2 次、3 号 1 次。
  const v = at(statsFor({ 0: 3, 2: 2, 3: 1 }, { total: 4, last_index: 3, age: 0.2 }), {
    baseline,
  });
  assert.equal(v.rows[0].count, 2);
  assert.equal(v.rows[0].seen, true);
  assert.equal(v.rows[2].count, 0, "清零前按过、之后没按 → 计数 0");
  assert.equal(v.rows[2].seen, false, "清零前的按键必须重新变成空心");
  assert.equal(v.rows[3].seen, true);
  assert.equal(v.triggered, 2);
});

test("清零后什么都没按：未触发集合是全部，最近为空", () => {
  const counts = { 0: 1, 4: 3, 9: 2 };
  const baseline = makeBaseline(counts);
  const v = at(statsFor(counts, { total: 5, last_index: 9, age: 0.3 }), { baseline });
  assert.equal(v.triggered, 0);
  assert.deepEqual(v.rows.map((r) => r.seen), new Array(12).fill(false));
  assert.deepEqual(v.rows.map((r) => r.count), new Array(12).fill(0));
  // 最近一条事件发生在清零之前：不能还挂着「按键 N」。
  assert.equal(v.last, null);
});

test("基线按设备隔离：A 清零不影响 B，切回 A 仍生效", () => {
  const stats = {
    [DEV]: { counts: { 0: 5 }, total: 5, last_index: 0, age: 3 },
    [OTHER]: { counts: { 0: 5 }, total: 5, last_index: 0, age: 3 },
  };
  const baselineA = makeBaseline(stats[DEV].counts);

  const a = view({ stats, devId: DEV, total: 10, connected: true, baseline: baselineA });
  const b = view({ stats, devId: OTHER, total: 10, connected: true });

  assert.equal(a.triggered, 0, "A 清零后应是 0");
  assert.equal(b.triggered, 1, "B 没有基线，仍显示自己按过");
  assert.equal(b.rows[0].count, 5);
});

test("分母随布局：12 键第 11/12 行计数，切回 10 输入后计数保留但不计入分母", () => {
  const stats = statsFor({ 9: 1, 10: 1, 11: 2 }, { total: 4, last_index: 11, age: 0.1 });

  const twelve = at(stats, { total: 12 });
  assert.equal(twelve.triggered, 3, "9/10/11 三行都可见时算 3 个");
  assert.equal(twelve.rows[11].count, 2);
  assert.equal(twelve.triggered <= twelve.total, true);

  const ten = at(stats, { total: 10 });
  assert.equal(ten.total, 10);
  assert.equal(ten.triggered, 1, "切回 10 输入后第 11/12 行不在分母里");
  assert.equal(ten.rows[10].count, 1, "计数本身保留，切回 12 键还能看到");
  assert.equal(ten.rows[11].count, 2);
  assert.equal(ten.last, null, "最近落在不可见的 11 号行上时不该显示");
});

test("旧后端没有 press_stats → available=false（整条隐藏，不显示成 0/N）", () => {
  const empty = {
    available: false, total: 0, counts: {}, rows: [], triggered: 0,
    last: null, frozen: false,
  };
  assert.deepEqual(view({ stats: null, devId: DEV, total: 10 }), empty);
  assert.deepEqual(view({ stats: undefined, devId: DEV, total: 10 }), empty);
  assert.deepEqual(view({ devId: DEV, total: 10 }), empty);

  // 后端支持、这台设备还没按过：可用且全 0（自检条从连上就显示 0/10）。
  const idle = at({});
  assert.equal(idle.available, true);
  assert.equal(idle.triggered, 0);
  assert.equal(idle.last, null);
});

test("断开 / 预览：frozen=true，计数保持最后值，最近清空", () => {
  const v = at(statsFor({ 0: 2, 1: 1 }, { total: 3, last_index: 1, age: 0.2 }), {
    connected: false,
  });
  assert.equal(v.frozen, true);
  assert.equal(v.triggered, 2);
  assert.equal(v.rows[0].count, 2);
  assert.equal(v.last, null, "收不到事件时不能还写「按键 2 · 0.2 秒前」");
});

test("脏数据不抛错：缺字段 / 负数 / 字符串 / 越界下标按 0 或忽略", () => {
  const v = at(
    statsFor({ 0: "x", 1: -4, 2: "3" }, { total: 3, last_index: "nope", age: "soon" }),
  );
  assert.equal(v.counts[0], 0);
  assert.equal(v.counts[1], 0);
  assert.equal(v.counts[2], 3);
  assert.equal(v.last, null);
});

test("title 合并：没有按过保持原摘要，按过才追加且不改原摘要", () => {
  assert.equal(withCount("F13", 0, "本次已按 0 次"), "F13");
  assert.equal(withCount("F13", 1, "本次已按 1 次"), "F13 · 本次已按 1 次");
  assert.equal(withCount("", 2, "本次已按 2 次"), "本次已按 2 次");
  assert.equal(withCount("F13", 2, ""), "F13");
});

test("生产页面真的接上了这套口径（纯函数没接进渲染层也要变红）", () => {
  const app = readFileSync(new URL("./static/app.js", import.meta.url), "utf8");
  assert.match(app, /PressStats\.view\(/, "renderKeySelfCheck 没有调用生产纯函数");
  assert.match(app, /PressStats\.makeBaseline\(/, "清零没有记前端基线");
  assert.match(app, /classList\.toggle\("unchecked"/, "行状态没有贴 .unchecked（空心环）");
  assert.match(app, /classList\.toggle\("seen"/, "行状态没有贴 .seen（实心点）");

  // 清零必须是纯前端：不发请求、不标脏、不写设备。
  const clear = app.match(/function clearKeySelfCheck\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(clear, "找不到 clearKeySelfCheck");
  assert.doesNotMatch(clear[0], /markDirty|fetch\(|api\(/, "清零不能发请求或标脏");
  assert.doesNotMatch(clear[0], /CFG:/, "清零不能写设备");

  // 自检条按 dev_id 记基线，切设备不会串。
  assert.match(app, /state\.keyBaseline\[devId\]/, "基线没有按设备隔离");

  const html = readFileSync(new URL("./templates/index.html", import.meta.url), "utf8");
  const mod = html.indexOf("/static/press_stats.js");
  const appTag = html.indexOf("/static/app.js");
  assert.ok(mod > 0 && mod < appTag, "press_stats.js 必须在 app.js 之前加载");
  assert.match(html, /id="keySelfCheck"/);
  assert.match(html, /id="keySelfCount"/);
  assert.match(html, /id="btnKeySelfClear"/);
});

test("自检条文案在中英两套 locale 里都存在，占位符一致", () => {
  const dir = new URL("./locales/", import.meta.url);
  const zh = JSON.parse(readFileSync(new URL("zh-CN.json", dir), "utf8"));
  const en = JSON.parse(readFileSync(new URL("en-US.json", dir), "utf8"));
  [
    "ui.key_self_session",
    "ui.key_self_count",
    "ui.key_self_recent",
    "ui.key_self_paused",
    "ui.key_self_times",
    "ui.key_self_clear",
    "ui.key_self_clear_title",
  ].forEach((key) => {
    assert.equal(typeof zh[key], "string", `zh-CN 缺少 ${key}`);
    assert.equal(typeof en[key], "string", `en-US 缺少 ${key}`);
    const ph = (s) => (s.match(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g) || []).sort();
    assert.deepEqual(ph(zh[key]), ph(en[key]), `${key} 的中英占位符不一致`);
  });
});
