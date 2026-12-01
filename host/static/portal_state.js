/**
 * 「配网中」的界面判定（WS-732）。
 *
 * 点「进入配网模式」后设备主动断 BLE 并停止广播，默认 5 分钟、最长 30 分钟。
 * 后端为此在内存里记一条期望离线记录，`/api/status` 的每台设备多给三个字段：
 *
 *   expected_offline       "portal" 或 null
 *   expected_offline_age   记录存活的秒数
 *   expected_offline_soft  是否已超过 5 分钟（文案要改成「可能已在手机延长」）
 *
 * 这里把「这一台设备现在该显示成什么」收敛成纯函数：顶栏两行、侧栏行、按键页
 * 提示和按钮门控都只读这一份结论，浏览器与 Node 测试跑的是同一个文件。
 *
 * 三条硬边界：
 *   - 已连上（即使记录还没被 BLE 回调清掉）不再是「配网中」；
 *   - 记录超过 30 分钟一律回落成普通「未连接」，界面不能永久停在配网中；
 *   - 没有记录（例如 `sent:false`）时返回 null/空串，界面与改动前逐字一致。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.PortalState = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  // 文案表在 i18n.js；Node 测试直接 require，浏览器取 window.i18n。
  const i18n =
    typeof module === "object" && module && module.exports
      ? require("./i18n.js")
      : root && root.i18n;
  const t = (code, params) => (i18n && i18n.t ? i18n.t(code, params) : code);

  /** 与 app.py 的 PORTAL_SOFT_SECONDS / PORTAL_HARD_SECONDS 对齐。 */
  const SOFT_SECONDS = 300;
  const HARD_SECONDS = 1800;

  /** 设备广播名：`BindDeckLite-XXXX`，XXXX 就是 dev_id。 */
  function hotspotName(dev) {
    const id = dev && dev.dev_id ? String(dev.dev_id) : "";
    if (id) return "BindDeckLite-" + id;
    return (dev && dev.name) || "BindDeckLite";
  }

  /**
   * 这台设备是否处于「配网中」，是则返回渲染需要的两个事实。
   *
   * `soft` 之后文案换成「可能已在手机延长」，但行和圆点都不变；超过
   * `HARD_SECONDS` 直接返回 null —— 后端本来就会删掉过期记录，这里再判一次是
   * 为了防止一条旧响应或时钟抖动把界面永久钉在「配网中」。
   */
  function record(dev) {
    if (!dev || dev.connected) return null;
    if (dev.expected_offline !== "portal") return null;
    const age = Number(dev.expected_offline_age);
    if (Number.isFinite(age) && age >= HARD_SECONDS) return null;
    return {
      hotspot: hotspotName(dev),
      soft: dev.expected_offline_soft === true ||
        (Number.isFinite(age) && age >= SOFT_SECONDS),
    };
  }

  /** 顶栏三件套；null = 按原来的已连接 / 未连接分支渲染。 */
  function topbar(dev) {
    const p = record(dev);
    if (!p) return null;
    return {
      dot: "dot portal",
      text: t("ui.portal_topbar"),
      sub: t(p.soft ? "ui.portal_topbar_sub_aged" : "ui.portal_topbar_sub",
        { hotspot: p.hotspot }),
    };
  }

  /** 侧栏行副标题；null = 交给 DeviceRow 的地址 / 失败原因 / 刚按下。 */
  function rowText(dev) {
    const p = record(dev);
    return p ? t("ui.portal_row", { hotspot: p.hotspot }) : null;
  }

  /** 按键页标题下的一行说明；空串 = 隐藏。 */
  function keysNote(dev) {
    return record(dev) ? t("ui.portal_keys_note") : "";
  }

  /** 配网期间设备收不到任何 CFG:/CMD:，这些按钮一律置灰。 */
  function blocksActions(dev) {
    return !!record(dev);
  }

  /** 置灰按钮的统一 title；null = 不写 title。 */
  function actionTitle(dev) {
    return record(dev) ? t("ui.portal_action_title") : null;
  }

  return {
    SOFT_SECONDS,
    HARD_SECONDS,
    hotspotName,
    record,
    topbar,
    rowText,
    keysNote,
    blocksActions,
    actionTitle,
  };
});
