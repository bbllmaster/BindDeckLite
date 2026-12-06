/**
 * 按键自检的计数口径（WS-782）。
 *
 * 按键页每行只有一次 0.9 秒的闪烁（`last_press`，单槽位）。连按两颗时前一
 * 颗已被覆盖，轮询再慢一点连最后一颗也错过 —— 分不清「没接通」和「没看到」。
 * 后端因此按 `dev_id × 下标` 累计 `press_stats`，这里把「原始累计值 → 这一刻
 * 该显示什么」收敛成纯函数，UI 与 Node 测试共用同一份实现：
 *
 *   - `counts[idx]` = 累计值减去「清零」时的基线（清零不发 HTTP、不写设备）；
 *   - `rows[idx].seen` = 本次（清零之后）按下过，行尾状态点因此实心 / 空心；
 *   - `triggered` = 可见输入（0..total-1）里按下过的个数，分母随布局变；
 *   - `last` = 最近一次按下的下标 + 年龄，超过 5 s 回落，清零前的旧事件不算；
 *   - `frozen` = 设备断开 / 未选中 / 预览，计数停住，文案改成「收不到按键事件」。
 *
 * 浏览器挂 `window.PressStats`，Node 测试直接 import 同一个文件 —— 测试断言
 * 的就是生产代码本身，改坏这里的口径会真的变红。
 *
 * 基线记的是整张 counts 快照，不是时间戳：`/api/status` 只给累计计数和一个
 * 相对年龄，没有「清零之后来了几条」的服务端游标，只记时间减不掉清零前的
 * 累计值。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.PressStats = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /** 固件最多上报 12 个输入（12 键布局）；编码器布局只用前 10 个。 */
  const MAX_INPUTS = 12;

  /** 「最近」的保留窗口（秒）。与编码器自检一致。 */
  const RECENT_WINDOW_S = 5;

  /** 非负整数计数：脏数据（缺字段 / 字符串 / 负数）按 0 处理，不抛错。 */
  function count(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.floor(n));
  }

  /** 把 0..11 的计数表补齐成定长对象，字符串键（JSON）也认。 */
  function normalizeCounts(raw) {
    const out = {};
    for (let i = 0; i < MAX_INPUTS; i++) out[i] = count(raw && raw[i]);
    return out;
  }

  /**
   * 记一条清零基线。
   *
   * @param {object|null} counts 这台设备的原始 `press_stats[devId].counts`
   * @returns {object} 0..11 -> 非负整数
   */
  function makeBaseline(counts) {
    return normalizeCounts(counts);
  }

  /**
   * 把「本次已按 N 次」并进行 title。
   *
   * 合并而不是覆盖：行 title 原本是 HID / 动作摘要，自检只是追加一段。
   * N = 0 时原样返回，避免没按过的行也挂一条「已按 0 次」。
   *
   * @param {string} base   原有 title
   * @param {number} n      本次计数
   * @param {string} suffix 已本地化的片段（进入 locales，不在这里拼中文）
   */
  function withCount(base, n, suffix) {
    const text = String(base == null ? "" : base).trim();
    const extra = String(suffix == null ? "" : suffix).trim();
    if (!extra || count(n) <= 0) return text;
    return text ? text + " · " + extra : extra;
  }

  /**
   * 自检条 / 行状态这一刻的视图。
   *
   * @param {object} input
   *   stats     {object|null} `/api/status` 的 `press_stats` 整张表；
   *             `null` / 缺失 = 旧后端，`available:false`，自检条隐藏
   *   devId     {string}      当前选中设备
   *   total     {number}      可见输入数（10 或 12），分母
   *   baseline  {object}      「清零」基线，见 makeBaseline
   *   connected {boolean}     设备当前是否连着
   * @returns {{available: boolean, total: number, counts: object,
   *            rows: Array<{count: number, seen: boolean}>,
   *            triggered: number, last: {index: number, age: number}|null,
   *            frozen: boolean}}
   */
  function view(input) {
    const o = input || {};
    const table = o.stats;
    if (!table || typeof table !== "object") {
      return {
        available: false, total: 0, counts: {}, rows: [],
        triggered: 0, last: null, frozen: false,
      };
    }

    const total = Math.min(MAX_INPUTS, Math.max(0, Math.floor(Number(o.total) || 0)));
    const raw = (o.devId && table[o.devId]) || null;
    const base = o.baseline && typeof o.baseline === "object" ? o.baseline : null;
    const rawCounts = raw && typeof raw.counts === "object" ? raw.counts : null;

    const counts = {};
    const rows = [];
    let triggered = 0;
    for (let i = 0; i < MAX_INPUTS; i++) {
      // 基线之后只算新增的那几条。服务端重启会把累计值归零，负数不可能出现
      // 但要夹住，免得显示成 -2。
      const n = Math.max(0, count(rawCounts && rawCounts[i]) - (base ? count(base[i]) : 0));
      const seen = n > 0;
      counts[i] = n;
      rows.push({ count: n, seen });
      // 分母只算可见输入：切回 10 输入后，第 11/12 行计数仍在 rows 里，
      // 但不参与「已触发 x/N」。
      if (i < total && seen) triggered++;
    }

    const lastIndex = raw ? Number(raw.last_index) : NaN;
    const ageRaw = raw ? Number(raw.age) : NaN;
    const hasAge = Number.isFinite(ageRaw) && ageRaw >= 0;
    const last =
      o.connected !== false &&
      hasAge &&
      ageRaw <= RECENT_WINDOW_S &&
      Number.isInteger(lastIndex) &&
      lastIndex >= 0 &&
      lastIndex < total &&
      counts[lastIndex] > 0
        ? { index: lastIndex, age: Math.max(0, ageRaw) }
        : null;

    return {
      available: true,
      total,
      counts,
      rows,
      triggered,
      last,
      frozen: o.connected === false,
    };
  }

  return { MAX_INPUTS, RECENT_WINDOW_S, makeBaseline, withCount, view };
});
