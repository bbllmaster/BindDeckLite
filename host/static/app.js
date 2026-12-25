/* BindDeckLite host UI — vanilla JS, no build step. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

// 文案存 key 而不是译文：模块加载时 t() 一次会把语言冻结在那一刻，
// 之后切换到英文，这些卡片仍是中文。
const ENCODER_MODES = [
  { id: 0, nameKey: "ui.enc_mode_volume", descKey: "ui.enc_mode_volume_desc" },
  { id: 1, nameKey: "ui.enc_mode_zoom", desc: "Ctrl + / Ctrl -" },
  { id: 2, nameKey: "ui.enc_mode_tabs", desc: "Ctrl + Tab / Ctrl + Shift + Tab" },
  { id: 3, nameKey: "ui.enc_mode_undo", desc: "Ctrl + Z / Ctrl + Y" },
  { id: 4, nameKey: "ui.enc_mode_actions", descKey: "ui.enc_mode_actions_desc" },
];

const ACTION_TYPES = [
  { id: "none", nameKey: "ui.act_none" },
  { id: "launch", nameKey: "ui.act_launch" },
  { id: "url", nameKey: "ui.act_url" },
  { id: "command", nameKey: "ui.act_command" },
  { id: "media", nameKey: "ui.act_media" },
  { id: "macro", nameKey: "ui.act_macro" },
];

const modeName = (m) => (m.nameKey ? t(m.nameKey) : m.name || "");
const modeDesc = (m) => (m.descKey ? t(m.descKey) : m.desc || "");
const actionName = (a) => (a && a.nameKey ? t(a.nameKey) : (a && a.name) || "");

const MEDIA_KEYS = ["volume up", "volume down", "volume mute", "play/pause", "next track", "previous track"];

// 测试按钮空闲态的固定提示。执行中临时换成「仍在执行」，结束后恢复成这一句，
// 而不是把 title 清空。
const testBtnIdleTitle = () => t("ui.test_btn_title");

// 宏输入框 placeholder 里展示的键名列表（映射规则见 host/app.py 的
// MACRO_KEY_NAMES）。这里只是提示，真正的归一化在主机端完成。
const macroKeyHint = () =>
  "Tab Enter Esc Space Backspace Insert Delete Home End PageUp PageDown " +
  "Left Right Up Down LCtrl RCtrl LShift RShift LAlt RAlt LWin RWin " +
  t("ui.macro_key_hint");

// 按键引脚校验。判定规则只有一份，在 host/app.py 的 validate_pins()
// 里（与固件 isValidButtonPin / isValidPinSet 对齐）。这里只负责把当前 9 个
// 值交给只读的 /api/defaults 取回逐行错误，不在 JS 里再抄一遍规则。
const PIN_COUNT = 9;

/* ---------------- 按键布局 ----------------
 * 固件回报 LAYOUT:1（编码器，10 输入）或 LAYOUT:0（12 键，12 输入）。
 * 旧固件不回这一行 → 配置里没有 layout 字段 → 仍按 10 输入渲染，
 * 行为与今天完全一致。 */
const INPUT_COUNT_ENCODER = 10;
const INPUT_COUNT_12KEY = 12;
const LAYOUT_ENCODER = 1;
const LAYOUT_12KEY = 0;

function layoutOf() {
  return Number((state.cfg || {}).layout) === LAYOUT_12KEY ? LAYOUT_12KEY : LAYOUT_ENCODER;
}

function is12Key() {
  return layoutOf() === LAYOUT_12KEY;
}

function inputCount() {
  return is12Key() ? INPUT_COUNT_12KEY : INPUT_COUNT_ENCODER;
}

/**
 * 第 i 个输入的显示名（0 起）；第 10 个在两种布局下含义不同。
 *
 * `cfg` 可选：OTA 风险列表要按**设备快照**的布局取名字，不能被抽屉里未下发的
 * 布局草稿带偏（WS-688）。不传时仍用当前编辑中的配置。
 */
function inputTitle(i, cfg) {
  const layout12 = Number(((cfg || state.cfg) || {}).layout) === LAYOUT_12KEY;
  if (i < 9) return t("ui.input_button_n_js", { n: i + 1 });
  if (i === 9) return layout12 ? t("ui.input_button_10_config") : t("ui.input_encoder_press");
  return layout12
    ? t("ui.input_button_extra_js", { n: i + 1 })
    : t("ui.input_button_n_js", { n: i + 1 });
}
// 停止输入 300 ms 后才校验：13 改成 1 会先经过空串，不能每敲一个字符就飘红。
const PIN_VALIDATE_DEBOUNCE_MS = 300;

const state = {
  devices: [],
  selected: null,
  deviceRows: new Map(), // dev_id -> <li>，增量渲染用，避免轮询时清空重建
  // dev_id -> { cfg, applied, lastResult, lastApply, ota, otaFile, otaStep }
  // 每台设备各自保存草稿、待下发基线与上次下发结果，切换设备不丢。
  buckets: new Map(),
  selectedConnected: false,
  cfg: null,
  keycodes: [],
  // WS-661: 媒体键码段起点（= 256，/api/keycodes 的 media_base）。键码 >= 它
  // 属于媒体键（256 + consumer usage），下拉按它分组。
  mediaBase: 256,
  // WS-775: 标点与符号组的键码（/api/keycodes 的 punct）。旧后端没有该字段，
  // 保持空数组即整组不渲染。
  punct: [],
  // WS-546: 修饰键定义（bit / id / label），顺序由服务器给出（Ctrl→Shift→Alt→Win）。
  modDefs: [],
  logSeq: 0,
  logFollow: true,     // 日志是否跟随最新行；上滚即暂停
  logPending: 0,       // 暂停期间新到达、尚未查看的行数
  logFilter: { kind: "", level: "", q: "", dev: "" }, // 日志页的客户端过滤（不影响轮询与 seq）
  logMoreOpen: false, // WS-587：二级过滤（类型 / 设备）折叠区是否展开
  dirty: false,
  saveTimer: null,
  preview: false,
  desktop: null,
  ota: null,           // {status, sent, acked, total, percent, error, filename, sha256, version}
  otaFile: null,       // File object chosen by the user
  otaStep: null,       // pick / check / confirm / upload / result
  editingKey: null,    // 抽屉里正在编辑的按键下标；null = 未打开
  keyDrawerReturn: null, // 关闭抽屉后要还焦点的卡片按钮
  macroView: null,     // 宏编辑器上次用的视图：steps / text
  running: {},         // dev_id -> {"<idx>": 已运行秒数}，来源 /api/status
  stopping: {},        // dev_id -> {"<idx>": true}，已发出停止请求、等状态确认
  scan: null,          // 最近一次扫描的结论，来源 /api/status
  // WS-740：最近一次 /api/status 原始响应，改名后重算顶栏副文案用。
  lastStatus: null,
  // WS-637：dev_id -> {index, age}，最近一次输入，来源 /api/status 的 last_press。
  // 侧栏行据此短暂显示「按键 N / 输入 N」；旧后端没有这个字段时是空对象。
  lastPress: {},
  encRunning: {},     // dev_id -> {"CW"|"CCW": 已运行秒数}，来源 /api/status
  // WS-641：dev_id -> {cw, ccw, last_dir, age}，编码器自检的原始计数。
  // null = 旧后端没有该字段，自检条保持隐藏。
  encoderStats: null,
  // WS-641：dev_id -> {cw, ccw, at}，「清零」只记前端基线（不发请求）。
  encBaseline: {},
  // WS-782：dev_id -> {counts, total, last_index, age}，按键自检的原始计数。
  // null = 旧后端没有该字段，自检条保持隐藏（不能显示成「按过 0 次」）。
  pressStats: null,
  // WS-782：dev_id -> {0..11: n}，「清零」只记前端基线（不发请求）。
  keyBaseline: {},
  readStatus: {},     // dev_id -> {at, fields, ok}，来源 /api/status 的 read 字段
  // WS-512：本次会话里成功从设备读取过的设备。下发确认用它避免重复骚扰；
  // 它不同于 trusted（trusted 会落盘，会话读取只活在内存）。
  sessionRead: {},
  // WS-596：本会话对这台设备点了「先忽略」——只关掉顶栏的「配置未确认」提示。
  // 按设备记，不写 config、不改 trusted、不解除下发确认；重新选中该设备或
  // 它断开重连后清空（WS-512 原文「只关掉本次会话的提示条」）。WS-599：一直
  // 离线的设备不算「断开」，状态轮询不会清掉刚点的忽略。
  pendingIgnored: {},
  sysinfo: {},        // dev_id -> 运行状态采样，来源 /api/device/<id>/sysinfo 与 /api/status
  sysinfoBusy: {},    // dev_id -> true 表示已有一条采样请求在等回包（防重复请求）
  pinErrors: [],      // 当前引脚表单的逐行错误，来源 /api/defaults 的 pinErrors
  pinRules: null,     // 当前 chip 的引脚规则/提示，来源 /api/defaults 的 pinRules
  wakeInputs: null,   // WS-542：可唤醒输入，来源 /api/defaults 的 wakeInputs
  wakeSupported: true, // WS-542：固件 >= 1.3.9 才显示「可唤醒输入」行
  pinValidateSeq: 0,  // 每次校验自增，丢弃过期响应（防抖 / 快速切换设备时乱序）
  pinValidateTimer: null,
  // WS-561：每台设备这次「连上」的时刻（ms）。断开即清，重连算新周期。
  connSince: {},
  // WS-561：本连接周期已对过账的设备。掉线重连 / 重新选中后重置。
  reconnectSynced: {},
  // WS-561：有未下发修改时记 {count}，只提示不覆盖；apply / 手动读取成功后清。
  reconnectDirty: {},
  // WS-561：每台设备一条待执行的对账定时器（稳定窗口 2 s）。
  reconcileTimers: {},
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    // 后端 400 会带 {ok:false,error:"按键 3 不能为空"}，把它显示出来，
    // 别再让用户只看到 "400 BAD REQUEST"。
    let body = null;
    try {
      body = await res.json();
    } catch (_) {
      /* 不是 JSON：退回状态码文案 */
    }
    const detail = (body && (body.error || body.reason)) || "";
    const code = (body && (body.error_code || body.reason_code)) || "";
    const url = (body && body.release_url) || "";
    // 错误码要一起给用户：只报一句「更新失败」的话，用户没法反馈。
    // 完整报文挂在 err.payload 上，需要 Release 链接的界面自己取。
    let text = detail || `${res.status} ${res.statusText}`;
    if (code) text += t("ui.error_code_suffix", { code });
    const err = new Error(text);
    err.payload = body || null;
    err.status = res.status;   // WS-561：旧后端没有 refresh 端点时按 404 静默跳过
    err.error_code = code;
    err.release_url = url;
    throw err;
  }
  return res.json();
}

/* ---------------- 按设备分桶 ---------------- */
function bucketFor(devId) {
  let b = state.buckets.get(devId);
  if (!b) {
    b = {
      cfg: null,
      applied: null,      // 已下发到设备的快照，用来算「待下发 N 项」
      lastResult: null,   // 上一次下发的逐项结果（失败时用于常驻浮层）
      lastApply: null,    // { at, failed }
      ota: null,
      otaFile: null,
      otaStep: null,
    };
    state.buckets.set(devId, b);
  }
  return b;
}

function snapshotCfg(cfg) {
  return JSON.parse(JSON.stringify(cfg || {}));
}

/** 离开当前设备前，把活动状态写回它的桶。 */
function saveCurrentBucket() {
  if (!state.selected) return;
  const b = bucketFor(state.selected);
  b.cfg = state.cfg;
  b.ota = state.ota;
  b.otaFile = state.otaFile;
  b.otaStep = state.otaStep;
}

function sameJson(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
}

function cfgLayout(cfg) {
  return Number((cfg || {}).layout) === LAYOUT_12KEY ? LAYOUT_12KEY : LAYOUT_ENCODER;
}

function firstChangedIndex(next, prev) {
  const a = Array.isArray(next) ? next : [];
  const b = Array.isArray(prev) ? prev : [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (!sameJson(a[i], b[i])) return i;
  }
  return 0;
}

/** 当前设备相对「已下发快照」的改动；返回空数组表示没有待下发项。 */
function collectPending() {
  const b = state.selected ? bucketFor(state.selected) : null;
  if (!b || !b.applied || !state.cfg) return [];
  const cfg = state.cfg;
  const base = b.applied;
  const out = [];
  if (!sameJson(cfg.keys, base.keys)) {
    out.push({ field: "keys", label: t("ui.keys_title"), tab: "keys", index: firstChangedIndex(cfg.keys, base.keys) });
  }
  if (cfgLayout(cfg) !== cfgLayout(base)) {
    out.push({ field: "layout", label: t("ui.layout_label"), tab: "device" });
  }
  if (!sameJson(cfg.pins, base.pins)) {
    out.push({ field: "pins", label: t("ui.group_pins"), tab: "device", index: firstChangedIndex(cfg.pins, base.pins) });
  }
  if (!sameJson(cfg.sleep, base.sleep)) {
    out.push({ field: "sleep", label: t("ui.sleep_card"), tab: "device" });
  }
  // WS-561：编码器模式在生产配置里是 `encoder.mode`（配置里没有 `enc` 键，
  // 那是协议/回读字段名）。只比模式：`encoder.actions` 是纯上位机的旋转动作，
  // 改它不该算「待下发」。取值器与 changedFields 共用同一份实现。
  const encMode = window.ReconnectSync.encoderMode;
  if (!sameJson(encMode(cfg), encMode(base))) {
    out.push({ field: "enc", label: t("ui.panel_encoder"), tab: "encoder" });
  }
  // WS-629：旋转方向反转（设备侧 CFG:ENCDIR）与编码器模式并列接入 dirty /
  // 待下发判定。取值器与 reconnect_sync.changedFields 共用同一份实现，避免
  // 「改了反转却算 0 项」导致顶栏不亮、readDeviceConfig 不弹确认、重连对账
  // 覆盖本机值。不要动 encoder.actions（纯上位机动作，从不下发）。
  const encInverted = window.ReconnectSync.encoderInverted;
  if (!sameJson(encInverted(cfg), encInverted(base))) {
    out.push({ field: "encdir", label: t("ui.encoder_dir_label"), tab: "encoder" });
  }
  // WS-672：双击第 10 个输入进配网（设备侧 CFG:GESTURE）。取值器与
  // changedFields 共用，避免「关了开关却算 0 项」。
  const gestureEnabled = window.ReconnectSync.gestureEnabled;
  if (!sameJson(gestureEnabled(cfg), gestureEnabled(base))) {
    out.push({ field: "gesture", label: t("ui.layout_gesture_label"), tab: "device" });
  }
  // WS-831：导入的完整配置即使数值碰巧与上次下发快照相同，也是「尚未
  // 下发」的草稿；直到下一次应用/读取成功前顶栏都必须显示待下发。
  if (b.importedPending) {
    out.push({ field: "import", label: t("ui.config_import_pending"), tab: "device" });
  }
  return out;
}

function updatePendingUi() {
  const items = collectPending();
  // WS-561：重连后只提示过一次「有未下发修改」，用户把改动撤回到基线后
  // 这条提示就不成立了，顺手清掉（apply / 手动读取成功另有清除入口）。
  if (state.selected && state.reconnectDirty[state.selected] && !items.length) {
    delete state.reconnectDirty[state.selected];
    renderReadStatus();
  }
  const apply = $("#btnApply");
  if (apply) {
    apply.textContent = t("ui.apply_config");
    apply.classList.toggle("dirty", !!items.length);
  }
  state.dirty = !!items.length;
  // 顶栏徽标与 popover 都只渲染这一份结论（WS-584）。
  renderCfgStatus();
  // WS-707：有未下发的引脚/布局修改时休眠按钮必须置灰（算出来的可唤醒输入
  // 已经不是设备上跑的那一份）。
  renderSleepNow();
}

/* ---------------- WS-561 重连自动对账 ----------------
 *
 * 手机配网页是引脚 / 编码器模式 / 休眠的正式入口：改完设备重启、BLE 恢复，
 * 上位机自动重连。以前重连只补运行状态，表单还是本机存档的旧值；用户之后
 * 点「应用配置」时，全量下发会把手机上的改动静默写回旧值。
 *
 * 这里在「断开 → 连接」和「切到已连接设备」两个时机，静默向设备读一次
 * （复用 WS-409 的 /api/device/<id>/refresh），以设备值为准重绘；有未下发
 * 修改时只提示、绝不覆盖，也不替用户下发。
 */

const RECONNECT_STABLE_MS = window.ReconnectSync.STABLE_MS;
// 稳定窗口之外再给回读 3 秒上限：链路慢也不能拖住 loadSysinfo / 状态轮询。
const RECONNECT_READ_TIMEOUT_MS = 3000;
// 字段 → 组名 i18n key，与日志拼接共用 reconnect_sync.js 的同一张表。
const SYNC_FIELD_KEYS = window.ReconnectSync.LABEL_KEYS;

/** 该设备这次连接的「有未下发修改」提示；没有则 null。 */
function reconnectNotice(devId) {
  return (devId && state.reconnectDirty[devId]) || null;
}

/** 断开或换连接周期：清计时、已对账标记与提示。 */
function resetReconnectCycle(devId) {
  if (!devId) return;
  // WS-599：只有「本轮之前确实连着」才算一次连接周期结束。设备一直是离线的
  // 时候，状态轮询每 1.2 秒都会走到这里；若无条件清 pendingIgnored，用户刚
  // 点的「先忽略」会在一个轮询周期内被抹掉。断开发生在忽略之前，不该反过来
  // 清掉它。
  const wasConnected = !!state.connSince[devId];
  delete state.connSince[devId];
  delete state.reconnectSynced[devId];
  // WS-596：连接周期结束即结束本次会话对这台设备的「先忽略」，重连后提示重新出现。
  if (wasConnected) delete state.pendingIgnored[devId];
  if (state.reconcileTimers[devId]) {
    clearTimeout(state.reconcileTimers[devId]);
    delete state.reconcileTimers[devId];
  }
  // 断开后「设备已重新连接」这句话不再成立，提示一起收掉。
  if (state.reconnectDirty[devId]) {
    delete state.reconnectDirty[devId];
    if (state.selected === devId) {
      updatePendingUi();
      renderReadStatus();
    }
  }
}

/** 每轮状态轮询更新「这次连接从什么时候开始」，断开即结束本周期。 */
function syncConnectionCycles(devices) {
  const now = Date.now();
  const seen = new Set();
  (devices || []).forEach((d) => {
    const id = d.dev_id;
    if (!id) return;
    seen.add(id);
    if (d.connected) {
      if (!state.connSince[id]) state.connSince[id] = now;
    } else {
      resetReconnectCycle(id);
    }
  });
  // 已经从扫描列表里消失的设备也按断开处理，避免内存里留旧周期。
  Object.keys(state.connSince).forEach((id) => {
    if (!seen.has(id)) resetReconnectCycle(id);
  });
}

/** 设备当前是否已连接（状态轮询的结论）。 */
function deviceConnected(devId) {
  const d = state.devices.find((x) => x.dev_id === devId);
  return !!(d && d.connected);
}

/** 排一次对账：等本设备连接稳定 2 秒再跑，断开/切设备会取消。 */
function queueReconcile(devId) {
  if (!devId) return;
  if (state.reconcileTimers[devId]) {
    clearTimeout(state.reconcileTimers[devId]);
    delete state.reconcileTimers[devId];
  }
  if (!state.connSince[devId]) state.connSince[devId] = Date.now();
  const wait = Math.max(0, RECONNECT_STABLE_MS - (Date.now() - state.connSince[devId]));
  state.reconcileTimers[devId] = setTimeout(() => {
    delete state.reconcileTimers[devId];
    reconcileDeviceConfig(devId);
  }, wait);
}

async function reconcileDeviceConfig(devId) {
  if (!devId || state.preview || state.selected !== devId) return;
  const dev = state.devices.find((d) => d.dev_id === devId);
  if (!dev || !dev.connected || !state.cfg) return;

  const pending = collectPending();
  const verdict = window.ReconnectSync.shouldReconcile({
    trusted: state.cfg.trusted === true,
    pendingCount: pending.length,
    otaBusy: otaBusy(),
    connectedForMs: Date.now() - (state.connSince[devId] || Date.now()),
    reconciledThisCycle: !!state.reconnectSynced[devId],
  });
  if (!verdict.ok) {
    // 唯一需要落到界面上的分支：有未下发修改时只提示、不发请求。
    if (verdict.reason === "pending") {
      state.reconnectDirty[devId] = { count: pending.length };
      updatePendingUi();
      renderReadStatus();
    }
    return;
  }

  // 先记「本周期已对账」：失败也不重试，避免旧固件每次轮询都打一遍。
  state.reconnectSynced[devId] = true;
  // 挂起的自动保存必须先停掉：它会在 500 ms 后把前端旧副本写回服务端，
  // 把这次刚读回的设备真值覆盖掉（对照 readDeviceConfig 的同款处理）。
  // 放弃对账的分支要把用户原本的改动重新挂上，别让编辑丢掉落盘。
  const wasDirty = state.dirty;
  cancelPendingSave();
  const before = snapshotCfg(state.cfg);
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl
    ? setTimeout(() => ctrl.abort(), RECONNECT_READ_TIMEOUT_MS)
    : null;

  let r = null;
  try {
    r = await api(`/api/device/${encodeURIComponent(devId)}/refresh`,
                  ctrl ? { method: "POST", signal: ctrl.signal }
                       : { method: "POST" });
  } catch (e) {
    // 放弃这次对账：把用户原本挂着的自动保存还回去。
    if (wasDirty && state.selected === devId) armPendingSave();
    // 旧后端没有这个端点（404/405）→ 静默跳过；超时 / 断链才 warn 一次。
    const status = Number(e && e.status);
    if (status !== 404 && status !== 405) {
      addLocalLog("cfg", "ui.reconnect_sync_incomplete", {}, devId, "warn");
    }
    return;
  } finally {
    if (timer) clearTimeout(timer);
  }

  // 请求期间切到了别的设备：这次结果丢弃（多设备互不串档）。
  if (state.selected !== devId) return;
  if (!r || !r.ok || !r.cfg) {
    // 旧固件不回完整配置：表单与存档保持原样，只记一行。
    if (wasDirty) armPendingSave();
    addLocalLog("cfg", "ui.reconnect_sync_incomplete", {}, devId, "warn");
    return;
  }
  // 等回读的这两三秒里用户又开始改了：不能拿设备值覆盖，转为只提示。
  const nowPending = collectPending();
  if (nowPending.length) {
    if (wasDirty) armPendingSave();
    state.reconnectDirty[devId] = { count: nowPending.length };
    updatePendingUi();
    renderReadStatus();
    return;
  }
  applyReconcileReadback(devId, before, r);
}

/** 用设备回报覆盖本机值，但只重绘真的变了的块（值相同不碰 DOM，避免闪烁）。 */
function applyReconcileReadback(devId, before, r) {
  const after = r.cfg;
  state.readStatus[devId] = { at: r.at, fields: r.fields || {}, ok: true };

  const fields = window.ReconnectSync.changedFields(before, after);
  const layoutChanged = cfgLayout(before) !== cfgLayout(after);
  if (!fields.length && !layoutChanged) {
    // 完全一致：不重绘、不记日志，只把「上次读取」更新成这次的事实。
    renderReadStatus();
    return;
  }

  const b = bucketFor(devId);
  state.cfg = after;
  b.cfg = after;
  b.applied = snapshotCfg(after);
  b.lastResult = null;
  b.importedPending = false;
  // 重算待下发：对账后本机就是设备现状，之前的提示一并清掉。
  setDirty(false);

  if (layoutChanged || fields.includes("keys")) renderKeys();
  // WS-629：设备侧方向变了也要重绘方向胶囊（renderEncoder 内部会调
  // renderEncoderDir），否则「以设备为准」后本机值更新了、控件却停在旧高亮。
  if (layoutChanged || fields.includes("enc") || fields.includes("encdir")) renderEncoder();
  if (layoutChanged || fields.includes("pins")) renderPins();
  if (layoutChanged || fields.includes("keys") || fields.includes("sleep")) {
    renderDeviceMeta();
  } else {
    renderReadStatus();
  }

  // 日志行的字段串由生产模块拼（同一份 FIELDS 顺序 + 取值器），不再在页面里
  // 另写一遍 —— `enc` 正是从「测试拼一份、生产拼另一份」那条缝里漏掉的。
  const labels = window.ReconnectSync.syncSummary(
    before, after, (f) => t(SYNC_FIELD_KEYS[f]), t("ui.list_comma"));
  if (labels) addLocalLog("cfg", "ui.reconnect_synced", { fields: labels }, devId);
}

/** 记一行本页可见的 cfg 日志：差异是前端算出来的，服务端没有客户端日志端点。
 *  code / params 与后端事件同构，切语言后 retranslateLog 能把这一行一起换掉。 */
function addLocalLog(kind, code, params, devId, level = "info") {
  const list = $("#logList");
  if (!list) return;
  const e = {
    time: fmtClock(Date.now() / 1000),
    kind,
    text: t(code, params),
    code,
    params: params || {},
    dev: devId || "",
    level,
  };
  const row = buildLogRow(e, window.LogDevice.showsDeviceTag(logDeviceUnion()));
  applyLogRowVisibility(row);
  list.appendChild(row);
  syncLogDeviceUi();
  syncLogFilterChrome();
  if (state.logFollow) stickLogToBottom(list);
}

/** popover 内容的最后一次渲染签名：轮询每秒调用 renderCfgStatus，内容没变
 * 就不重建 DOM，避免把用户正在聚焦的按钮焦点一起换掉。 */
let cfgPopoverSig = "";

function renderCfgStatus() {
  const btn = $("#cfgStatus");
  if (!btn) return;
  const view = cfgStatusView();
  const label = window.CfgStatus.describe(view, (at) => fmtClock(at));

  btn.hidden = view.state === window.CfgStatus.STATES.NONE;
  if (btn.hidden) {
    closeCfgPopover(false);
    return;
  }
  btn.dataset.state = view.state;
  // WS-561：设备重连后本机还有未下发的修改 —— 只加一个 class（琥珀点），
  // 提示语义仍在 reconnectDirty 里，不在这里重新判断。
  const reconnect = view.reconnect && view.state === window.CfgStatus.STATES.PENDING;
  btn.classList.toggle("reconnect-dirty", reconnect);
  // 重连提示的 title 沿用 WS-561 的原文（重连对账的回归用例断言的就是这条）；
  // 其余状态统一提示「点开看详情」，不再让用户猜这个徽标能不能点。
  btn.title = reconnect
    ? t("ui.reconnect_pending_title", { count: view.pendingCount })
    : t("ui.cfg_status_open");

  const text = $("#cfgStatusText");
  if (text) {
    text.textContent = t(label.key, label.params);
    // 后续 i18n.apply()（例如切语言前的一次全量重绘）按同一个 key 取词，
    // 不会因为 data-i18n 还停在「已同步」而闪回旧文案。
    if (label.key) text.setAttribute("data-i18n", label.key);
  }
  renderCfgPopover(view);
}

/* ---------------- 顶栏配置状态 popover（WS-584） ----------------
 *
 * 状态本身由 cfg_status.js 判定（纯函数，Node 测试直接 import）；这里只负责
 * 把同一份结论摊开：上次下发结论、待下发字段、untrusted 的原因与「从设备
 * 读取」。popover 关着时不重建内容 —— 轮询每 1.2 秒会调 renderCfgStatus，
 * 打开状态下无谓的 innerHTML 重建会把用户正在聚焦的按钮焦点弄丢。
 */

function cfgStatusView() {
  const b = state.selected ? bucketFor(state.selected) : null;
  return window.CfgStatus.derive({
    selected: state.selected,
    preview: state.preview,
    trusted: (state.cfg || {}).trusted,
    // WS-596：「先忽略」只作用于当前设备、只活在本会话。
    ignored: !!(state.selected && state.pendingIgnored[state.selected]),
    pendingCount: collectPending().length,
    reconnect: !!reconnectNotice(state.selected),
    lastApply: (b && b.lastApply) || null,
  });
}

/** popover 内容的可比较快照：内容和上次一样就不动 DOM。 */
function cfgPopoverData(view) {
  const devId = state.selected;
  const cfg = state.cfg || {};
  const items = view.pendingCount > 0 ? collectPending() : [];
  const la = view.lastApply;
  const st = devId ? state.readStatus[devId] : null;
  const missing = st && st.at ? READ_FIELDS.filter((k) => !(st.fields || {})[k]) : [];
  const partiallyRead = missing.length > 0 && missing.length < READ_FIELDS.length;

  let msg = "";
  let sub = "";
  let extra = "";
  if (view.state === window.CfgStatus.STATES.UNTRUSTED) {
    // 原文案逐句保留：缺存档的后果、缺哪几组、布局是不是刚读过。
    msg = t("ui.untrusted_title");
    sub = t("ui.untrusted_sub");
    const bits = [];
    if (cfg.layout_supported === true) bits.push(t("ui.layout_read_note"));
    if (partiallyRead) {
      bits.push(t("ui.read_incomplete") +
        missing.map((k) => READ_FIELD_LABELS[k]()).join(t("ui.list_comma")));
    }
    extra = bits.join(" ");
  } else if (view.state === window.CfgStatus.STATES.PENDING) {
    msg = t("ui.cfg_pending_msg");
    sub = view.reconnect
      ? t("ui.reconnect_pending_note", { count: view.pendingCount })
      : "";
  } else {
    msg = t("ui.cfg_synced_msg");
  }

  const connected = !!state.selectedConnected;
  const locked = otaBusy();
  return {
    state: view.state,
    msg,
    sub,
    extra,
    items: items.map((i) => ({ field: i.field, label: i.label, tab: i.tab, index: i.index })),
    last: la
      ? t("ui.last_apply_line", {
          time: fmtClock(la.at),
          result: la.failed
            ? t("ui.items_failed", { count: la.failed })
            : t("ui.all_applied_short"),
        })
      : t("ui.cfg_never_applied"),
    // WS-596：未确认时这一组按钮里既有「从设备读取」也有「先忽略」，
    // 两者都只在 untrusted 成立时出现。
    showRead: view.state === window.CfgStatus.STATES.UNTRUSTED,
    readDisabled: !connected || locked,
    readTitle: !connected ? t("ui.read_offline")
      : locked ? t("ui.read_locked_ota")
        : t("ui.read_btn_title"),
  };
}

function renderCfgPopover(view) {
  const pop = $("#cfgPopover");
  if (!pop || pop.hidden) return;
  const d = cfgPopoverData(view);
  const sig = JSON.stringify(d);
  if (sig === cfgPopoverSig) return;
  cfgPopoverSig = sig;

  const msgEl = $("#cfgStatusMsg");
  if (!msgEl) return;
  msgEl.textContent = d.msg;
  const subEl = $("#cfgStatusSub");
  if (subEl) { subEl.hidden = !d.sub; subEl.textContent = d.sub; }
  const extraEl = $("#cfgStatusExtra");
  if (extraEl) { extraEl.hidden = !d.extra; extraEl.textContent = d.extra; }
  const lastEl = $("#cfgLastApplyText");
  if (lastEl) lastEl.textContent = d.last;

  const block = $("#cfgPendingBlock");
  if (block) block.hidden = !d.items.length;
  if (d.items.length) {
    const labelEl = $("#cfgPendingLabel");
    if (labelEl) labelEl.textContent = t("ui.cfg_pending_label");
    const list = $("#cfgPendingList");
    if (list) {
      list.innerHTML = "";
      d.items.forEach((item) => {
        const li = document.createElement("li");
        const jump = document.createElement("button");
        jump.type = "button";
        jump.className = "cfg-pending-item";
        jump.textContent = item.label;
        jump.title = t("ui.cfg_pending_jump");
        jump.onclick = () => {
          closeCfgPopover(false);
          focusPendingItem(item);
        };
        li.appendChild(jump);
        list.appendChild(li);
      });
    }
  }

  const actions = $("#cfgUntrustedActions");
  if (actions) actions.hidden = !d.showRead;
  const read = $("#btnUntrustedRead");
  if (read) {
    read.disabled = d.readDisabled;
    read.title = d.readTitle;
  }
}

function openCfgPopover() {
  const pop = $("#cfgPopover");
  const btn = $("#cfgStatus");
  if (!pop || !btn || btn.hidden) return;
  // 结果浮层与 popover 都挂在顶栏右下方同一块位置；popover 承载的正是同一份
  // 状态（哪些还没生效、点进去改），打开它就没有理由让旧浮层压在下面。
  clearApplyResults();
  pop.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  cfgPopoverSig = "";   // 打开时一定重新填一次，轮询期间的签名不作数
  renderCfgPopover(cfgStatusView());
  if (pop.focus) pop.focus();
}

function closeCfgPopover(restoreFocus) {
  const pop = $("#cfgPopover");
  const btn = $("#cfgStatus");
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  cfgPopoverSig = "";
  if (btn) btn.setAttribute("aria-expanded", "false");
  if (restoreFocus && btn && !btn.hidden && btn.focus) btn.focus();
}

function toggleCfgPopover() {
  const pop = $("#cfgPopover");
  if (!pop) return;
  if (pop.hidden) openCfgPopover();
  else closeCfgPopover(true);
}

/** 徽标是 popover 的触发器；点空白处、按 Esc 关闭，和原生 popover 一致。 */
function bindCfgStatus() {
  const btn = $("#cfgStatus");
  if (btn) {
    btn.onclick = (e) => {
      if (e && e.stopPropagation) e.stopPropagation();
      toggleCfgPopover();
    };
  }
  // WS-596：恢复 WS-512 的「先忽略」。只写会话状态：不写 config、不改
  // trusted、也不影响 applyConfig 里按 trusted/sessionRead 判定的覆盖确认。
  // 生命周期按设备记，重新选中或断开重连时清空（见下面两处 delete）。
  const ignore = $("#btnUntrustedIgnore");
  if (ignore) {
    ignore.onclick = () => {
      if (!state.selected) return;
      state.pendingIgnored[state.selected] = true;
      // 重算徽标：未确认提示收起。没有待下发项时徽标随之隐藏、popover 也就
      // 没有可开的入口；有未下发修改时徽标改显示 pending，popover 会留着。
      updatePendingUi();
    };
  }
  const close = $("#cfgPopoverClose");
  if (close) close.onclick = () => closeCfgPopover(true);
  // 浮层内部的点击（例如「从设备读取」）不触发"点外面关闭"。
  const pop = $("#cfgPopover");
  if (pop && pop.addEventListener) {
    pop.addEventListener("click", (e) => { if (e && e.stopPropagation) e.stopPropagation(); });
  }
  document.addEventListener("click", () => closeCfgPopover(false));
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const p = $("#cfgPopover");
    if (!p || p.hidden) return;
    // 模态弹窗自己处理 Esc；不要在同一次按键里连带关掉浮层。
    const help = $("#helpModal");
    const ota = $("#otaModal");
    const update = $("#updateModal");
    if ((help && !help.hidden) || (ota && !ota.hidden) || (update && !update.hidden)) return;
    if (e.stopPropagation) e.stopPropagation();
    closeCfgPopover(true);
  });
}

function renderActionsState() {
  const on = !!state.actionsEnabled;
  const toggle = $("#actionsToggle");
  if (toggle) toggle.checked = on;
  const keysHint = $("#keysActionsHint");
  if (keysHint) {
    keysHint.textContent = on
      ? t("ui.actions_on_long")
      : t("ui.actions_off_long");
    keysHint.classList.toggle("off", !on);
  }
  const devHint = $("#actionsStateHint");
  if (devHint) {
    devHint.textContent = on
      ? t("ui.actions_on_short")
      : t("ui.actions_off_short");
  }
}

/** 点击 popover 里的某一项：切到对应页签并聚焦这处改动；不传则取第一处。 */
function focusPendingItem(target) {
  const item = (target && target.field) ? target : collectPending()[0];
  if (!item) return;
  const tab = document.querySelector(`.tab[data-tab="${item.tab}"]`);
  if (tab && !tab.classList.contains("active")) tab.click();
  setTimeout(() => {
    if (item.field === "keys") {
      // 按键改动落到摘要卡上，真正的编辑入口是抽屉：直接打开并聚焦 HID。
      openKeyDrawer(item.index || 0);
      return;
    }
    let target = null;
    if (item.field === "pins") {
      target = $$("#pinGrid .pin input")[item.index || 0] || null;
    } else if (item.field === "enc") {
      // WS-586：模式卡已改成分段控件，跳转目标跟着换成容器本身。
      target = $("#encoderModes");
    } else if (item.field === "sleep") {
      target = $("#sleepEnabled");
    } else if (item.field === "layout") {
      target = $("#layoutEncoder");
    } else if (item.field === "gesture") {
      target = $("#layoutGesture");
    }
    if (!target) return;
    target.scrollIntoView({ block: "center" });
    const focusable = target.matches("input, select, textarea, button")
      ? target : target.querySelector("input, select, textarea, button");
    if (focusable) focusable.focus({ preventScroll: true });
  }, 0);
}

/* ---------------- notices ---------------- */
const NOTICE_AUTO_DISMISS_MS = 3000;
const NOTICE_MAX = 5;

function removeNotice(item) {
  if (!item || !item.parentNode) return;
  clearTimeout(item._timer);
  item.classList.add("leaving");
  setTimeout(() => item.remove(), 160);
}

function showNotice(msg, kind) {
  const center = $("#noticeCenter");
  if (!center) return;

  const item = document.createElement("div");
  item.className = "notice" + (kind ? " " + kind : "");

  const text = document.createElement("span");
  text.className = "notice-text";
  text.textContent = msg;
  item.appendChild(text);

  const close = document.createElement("button");
  close.type = "button";
  close.className = "notice-close";
  close.setAttribute("aria-label", t("ui.close_hint"));
  close.textContent = "×";
  close.onclick = () => removeNotice(item);
  item.appendChild(close);

  center.appendChild(item);

  // 超出上限时优先丢弃最早的非错误通知；错误留给用户手动关闭。
  while (center.children.length > NOTICE_MAX) {
    const oldest = center.querySelector(".notice:not(.bad)") || center.firstElementChild;
    clearTimeout(oldest._timer);
    oldest.remove();
  }

  // 成功/提示 3 秒消退；错误常驻，避免长文案没读完就消失。
  if (kind !== "bad") {
    item._timer = setTimeout(() => removeNotice(item), NOTICE_AUTO_DISMISS_MS);
  }
}

/** 兼容旧调用点：toast(msg) / toast(msg, "ok") / toast(msg, "bad")。 */
function toast(msg, kind = "") {
  showNotice(msg, kind === "bad" ? "bad" : kind === "ok" ? "ok" : "");
}

/* ---------------- devices ---------------- */

/**
 * WS-740：设备显示名 = 别名优先，其次 BLE 名，最后 dev_id。
 *
 * `/api/status` 的 `alias` 是 additive 字段：旧后端 / 旧存档没有它时这里
 * 退回 `name`，界面与改动前完全一致。纯空白的别名（手改过的旧存档）当作
 * 没设，和后端保存规则一致。
 */
function devDisplayName(d) {
  if (!d) return "";
  const alias = typeof d.alias === "string" ? d.alias.trim() : "";
  return alias || d.name || d.dev_id || "";
}

async function pollStatus() {
  try {
    const s = await api("/api/status");
    state.devices = s.devices || [];
    // WS-740：留一份原始响应，改名后重算顶栏副文案用。
    state.lastStatus = s;
    // WS-561：先按这一轮的真实连接状态维护「本次连接」的起止，后面的
    // 重连分支才拿得到正确的稳定时长。
    syncConnectionCycles(state.devices);
    // 设备列表（id / 名字 / 别名）变化时重算日志设备下拉与行标签；签名没变
    // 就跳过，免得每 1.2 秒把 300 行都扫一遍。
    const devSig = state.devices.map((d) => `${d.dev_id}:${d.alias || ""}:${d.name || ""}`).join("|");
    if (devSig !== logDevSig) {
      logDevSig = devSig;
      syncLogDeviceUi();
    }
    state.actionsEnabled = !!s.actions_enabled;
    // WS-630: 固件通道持久化在 config.json，经 /api/status 回传。只在首次
    // 拿到时恢复一次，避免之后用户切换的通道被轮询结果顶回去。
    if (!updateState.fwChannelLoaded && s.app_version && s.app_version.fw_channel) {
      updateState.fwChannel = s.app_version.fw_channel;
      updateState.fwChannelLoaded = true;
    }
    state.running = s.running || {};
    // 最近一次扫描的结论（为什么没找到设备）。
    state.scan = s.scan || null;
    // WS-637：侧栏行用它判「刚按下」。旧后端没有 last_press → 空对象，
    // 侧栏与改动前完全一致（只显示地址 / 失败原因）。
    state.lastPress = s.last_press || {};
    // additive field — old front-ends simply ignore it.
    state.encRunning = s.encoder_running || {};
    // WS-641：编码器自检的累计计数。字段整张缺失 = 旧后端，保持 null，
    // 自检条隐藏（不能把「后端不支持」渲染成「转过 0 次」）。
    state.encoderStats =
      s.encoder_stats && typeof s.encoder_stats === "object" ? s.encoder_stats : null;
    // WS-782：按键自检的累计次数。同样以「字段缺失」区分旧后端，隐藏整条。
    state.pressStats =
      s.press_stats && typeof s.press_stats === "object" ? s.press_stats : null;
    // the server remembers the last read-back per device, so the
    // device page keeps showing "上次读取" across a page reload.
    state.devices.forEach((d) => {
      if (d.read) state.readStatus[d.dev_id] = d.read;
    });
    // 运行状态采样只存在服务端内存里，页面刷新后靠这个字段恢复；
    // 断开时卡片显示的就是这份「上次采样」。
    state.sysinfo = Object.assign({}, state.sysinfo, s.sysinfo || {});
    renderReadStatus();
    renderActionsState();

    if (!state.selected || !state.devices.some((d) => d.dev_id === state.selected)) {
      const preferred =
        state.devices.find((d) => d.connected) || state.devices[0] || null;
      if (preferred) {
        await selectDevice(preferred.dev_id);
      } else {
        state.selected = null;
        if (!state.preview) {
          state.preview = true;
          try {
            state.cfg = await api("/api/defaults");
            renderKeys();
            renderEncoder();
            renderPins();
            renderDeviceMeta();
            // 预览模式没有「这台设备」，顶栏徽标不显示（state=preview）。
            renderCfgStatus();
          } catch (_) {
            /* ignore */
          }
        }
        renderDevices();
        updatePendingUi();
      }
    } else {
      renderDevices();
    }

    const sel = state.devices.find((d) => d.dev_id === state.selected);
    // 设备断开后，上一次的配置结果已经无法再操作，直接收起浮层。
    const nowConnected = !!(sel && sel.connected);
    const wasConnected = state.selectedConnected;
    if (wasConnected && !nowConnected) clearApplyResults();
    // 重新连上时立刻补一次运行状态（断开期间卡片保留旧值）。
    if (state.selected && !wasConnected && nowConnected) {
      loadSysinfo(state.selected);
      // WS-561：等链路稳定 2 秒再静默读一次配置，以设备值为准对账。
      queueReconcile(state.selected);
    }
    state.selectedConnected = nowConnected;
    // WS-512：连接状态变了，「从设备读取」的可用性跟着变。
    renderCfgStatus();
    // WS-707：休眠按钮的第一条门控就是「已连接」，断开后必须立刻置灰，
    // 不能沿用上一次的可用态。
    renderSleepNow();
    // WS-753：选中的设备 / 连接状态 / 配网状态变了，恢复默认按钮跟着重算。
    renderResetDefaults();
    // WS-732：配网期间设备必然显示「未连接」，但这几颗按钮的置灰理由是配网，
    // 不是「设备坏了」——统一写一条 title，避免用户去查供电。
    renderPortalNote();
    applyPortalLock();
    // 连接状态变化时重绘卡片：断开后必须出现「已断开，非实时」。
    if (state.selected && wasConnected !== nowConnected) renderSysinfo();
    const connected = state.devices.filter((d) => d.connected).length;
    renderTopbar(sel, s || {});
    highlightKeys(s.last_press || {});
    applyRunningState();
    applyEncoderRunningState();
    // WS-641：自检条跟同一条轮询走 —— 没有额外的 fetch / setInterval。
    renderEncoderSelfCheck();
    // WS-782：按键自检条与行状态走同一条轮询，不加定时器。
    renderKeySelfCheck();
    // 弹窗开着时，连接/OTA 状态变化要实时反映到固件区块（WS-577 验收 9）。
    const updateModal = $("#updateModal");
    if (updateModal && !updateModal.hidden) renderUpdateFw();
    // 选中设备 / 预览模式变化时，导出/导入按钮的可用态与 title 跟着变。
    updateBackupButtons();
    // WS-788：重连后设备可能才报出 fw.chip，芯片判据跟着变。弹窗开着时
    // 挂在这条既有轮询上重算一次，不新增定时器（renderOta 记下用过的那颗芯片）。
    const otaModal = $("#otaModal");
    if (otaModal && !otaModal.hidden && state.ota && !otaBusy()
        && otaDeviceChip() !== state.ota.chipDevice) {
      renderOta();
    }
  } catch (e) {
    $("#statusDot").className = "dot bad";
    $("#statusText").textContent = t("ui.host_not_ready");
    $("#statusSub").textContent = String(e.message || e);
    $("#statusSub").title = String(e.message || e);
  }
}

/**
 * 顶栏三件套：状态圆点、主文案、副文案（WS-732 从 pollStatus 里提出来）。
 *
 * 判定顺序即优先级：配网中 > 蓝牙不可用 > 单设备失败原因 > 扫描结论。配网中
 * 排最前，因为那台设备根本没有「连不上」这回事——是我们让它离线的；显示
 * 「未发现设备 / 请给设备上电」会把人引向错误的排查方向。
 *
 * @param {object|null} sel 当前选中的设备（`/api/status` 的 devices 之一）
 * @param {object} s        `/api/status` 的原始响应
 */
function renderTopbar(sel, s) {
  const portal = sel ? window.PortalState.topbar(sel) : null;
  if (portal) {
    $("#statusDot").className = portal.dot;
    $("#statusText").textContent = portal.text;
  } else if (sel) {
    $("#statusDot").className = "dot " + (sel.connected ? "ok" : "warn");
    $("#statusText").textContent = sel.connected ? t("ui.connected") : t("ui.disconnected");
  } else {
    $("#statusDot").className = "dot bad";
    $("#statusText").textContent = t("ui.no_devices");
  }

  let sub;
  if (portal) {
    sub = portal.sub;
  } else if (s.ble_ok === false) {
    sub = t("ui.ble_unavailable_short", { reason: s.ble_error || t("ui.unknown_reason") });
  } else if (sel && !sel.connected && sel.last_error) {
    sub = t("ui.not_connected_reason", { reason: sel.last_error.text });
  } else if (!sel) {
    sub = scanDiagSub(state.scan)
      || (state.preview ? t("ui.show_defaults_preview") : t("ui.power_on_device"));
  } else {
    const fw = sel.fw && sel.fw.version
      ? t("ui.fw_chip_line", { version: sel.fw.version, chip: sel.fw.chip || "" })
      : t("ui.waiting_device_info");
    sub = `${devDisplayName(sel)} · ${fw}`;
  }
  $("#statusSub").textContent = sub;
  $("#statusSub").title = sub;
}

/**
 * 扫描诊断文案。
 *
 * - 没有 scan 字段 = 旧后端：返回 null，界面保持原样。
 * - at 为 null = 还没扫完：显示「扫描中…」，不要显示「0 个 BLE 设备」。
 * - 有 reason = 说明这次扫描为什么没找到设备。
 */
function scanDiagSub(scan) {
  if (!scan) return null;
  if (scan.at === null || scan.at === undefined) return t("ui.scanning");
  if (scan.reason) return t("ui.no_devices_reason", { reason: scan.reason });
  return null;
}

/** 扫描时间戳 → HH:MM:SS（本地时区）。 */
function fmtClock(ts) {
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 设备列表按 dev_id 复用 <li>：轮询只更新文本与状态类，
 * 不清空重建，避免 1.2 秒一次的 hover / focus 丢失。
 */
function renderDevices() {
  const ul = $("#deviceList");

  if (!state.devices.length) {
    state.deviceRows.forEach((li) => li.remove());
    state.deviceRows.clear();
    renderDeviceEmpty(ul);
    return;
  }

  const empty = ul.querySelector(".device-empty");
  if (empty) empty.remove();

  const seen = new Set();
  state.devices.forEach((d) => {
    seen.add(d.dev_id);
    let li = state.deviceRows.get(d.dev_id);
    if (!li) {
      li = document.createElement("li");
      li.className = "device";
      // 设备列表是单选列表：键盘 Tab 进入，Enter / 空格选中。
      li.setAttribute("role", "option");
      li.tabIndex = 0;
      li.innerHTML = '<span class="dot"></span><span class="dev-main"><b></b><small></small></span>';
      li.onclick = () => selectDevice(d.dev_id);
      li.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
        e.preventDefault();
        selectDevice(d.dev_id);
      };
      li._dot = li.querySelector(".dot");
      li._name = li.querySelector("b");
      li._sub = li.querySelector("small");
      state.deviceRows.set(d.dev_id, li);
    }

    const active = d.dev_id === state.selected;
    if (li.classList.contains("active") !== active) li.classList.toggle("active", active);
    li.setAttribute("aria-selected", active ? "true" : "false");

    // 未连接且已知失败原因时，用原因摘要代替地址，圆点变琥珀色。
    // WS-732：配网中的设备另有一支——琥珀点 + 「配网中 · 热点 …」，不落进
    // 「未连接 / 连接失败」的灰文案，否则用户会去查供电。
    const portalSub = window.PortalState.rowText(d);
    const reason = !d.connected && d.last_error ? d.last_error.text : "";
    const dotClass = portalSub
      ? "dot portal"
      : "dot" + (d.connected ? " ok" : (reason ? " warn" : ""));
    if (li._dot.className !== dotClass) li._dot.className = dotClass;

    const name = devDisplayName(d) || "BindDeckLite";
    if (li._name.textContent !== name) li._name.textContent = name;
    // 名字被省略号截断时，悬停看全文。
    if (li._name.title !== name) li._name.title = name;
    const label = t("ui.device_with_state", {
      name,
      state: portalSub
        ? t("ui.portal_topbar")
        : d.connected ? t("ui.connected") : t("ui.disconnected"),
    });
    if (li.getAttribute("aria-label") !== label) li.setAttribute("aria-label", label);

    // WS-637：副标题与「刚按下」判定在同一次渲染里一起算 —— 先写地址再打补丁
    // 的话，补丁活不过下一次轮询。命中时副标题换成输入编号、颜色用强调色。
    const view = window.DeviceRow.deviceRowView({
      connected: !!d.connected,
      devId: d.dev_id,
      address: d.address,
      reason,
      lastPress: state.lastPress,
    });
    const sub = portalSub || view.text;
    if (li._sub.textContent !== sub) li._sub.textContent = sub;
    const subClass = portalSub ? "portal" : view.hit ? "dev-hit-sub" : reason ? "reason" : "";
    if (li._sub.className !== subClass) li._sub.className = subClass;
    // 地址同样可能被截断，悬停提示用全文（命中时与副标题同步成编号）。
    if (li._sub.title !== sub) li._sub.title = sub;
    // 命中态只换成强调色描边 + 卡片底：行高、padding、无动效都不变（52 px）。
    if (li.classList.contains("dev-hit") !== view.hit) li.classList.toggle("dev-hit", view.hit);
  });

  // 扫描后设备可能消失：移除对应的行。
  state.deviceRows.forEach((li, id) => {
    if (seen.has(id)) return;
    li.remove();
    state.deviceRows.delete(id);
  });

  // 设备顺序可能变化：按顺序移动节点，不重建。
  state.devices.forEach((d, i) => {
    const li = state.deviceRows.get(d.dev_id);
    if (li && ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null);
  });
}

/** 空列表引导只在首次创建，后续只更新「最后扫描」一行。 */
function renderDeviceEmpty(ul) {
  let li = ul.querySelector(".device-empty");
  if (!li) {
    li = document.createElement("li");
    li.className = "device-empty";
    li.innerHTML = [
      t("ui.empty_devices_title"),
      t("ui.empty_devices_step1"),
      t("ui.empty_devices_step2"),
      t("ui.empty_devices_step3"),
      '<span class="dev-scan" hidden></span>',
    ].join("");
    li._scan = li.querySelector(".dev-scan");
    ul.appendChild(li);
  }

  const scan = state.scan;
  if (!scan || scan.at === null || scan.at === undefined) {
    li._scan.hidden = true;
    return;
  }
  const tail = scan.reason ? ` · ${scan.reason}` : "";
  const text = t("ui.last_scan", { time: fmtClock(scan.at), tail });
  if (li._scan.textContent !== text) li._scan.textContent = text;
  li._scan.hidden = false;
}

async function selectDevice(devId) {
  // WS-596：「先忽略」只关到下一次重新选中这台设备 —— 切走再切回（或再点
  // 一次同一台）都让提示重新出现，这是 WS-512「只关本次会话」的落法。
  if (devId) delete state.pendingIgnored[devId];
  if (state.selected === devId) {
    updatePendingUi();
    updateBackupButtons();
    renderDevices();
    return;
  }

  // 切换设备：先保存上一台的草稿 / 待下发基线 / 下发结果 / OTA 状态。
  saveCurrentBucket();
  // WS-724：目录草稿只属于上一台设备，切走后清掉 —— 即便 key 里已经带了
  // 设备前缀，也顺手把内存收干净（每台设备的草稿会随切换失效重填）。
  clearActionCwdDrafts(state.selected);
  clearApplyResults();
  // 浮层里是上一台设备的状态，切设备即收起。
  closeCfgPopover(false);
  closeOtaWizard();
  // WS-740：别名编辑框只作用于上一台设备，切走时丢弃未提交的输入。
  closeAliasEditor();
  // 抽屉绑定的是上一台设备的 key 下标；切设备时直接收起，不还焦点
  // （焦点要落在新设备的 DOM 上，由后续渲染决定）。
  if (typeof closeKeyDrawer === "function") closeKeyDrawer(false);
  state.selected = devId;
  state.preview = false;
  updateBackupButtons();
  // WS-542：可唤醒输入属于上一台设备的芯片/布局/引脚，先清掉，避免切换瞬间
  // 把旧设备的结论画到新设备上；本次 validatePins 返回后会重新填。
  state.wakeInputs = null;
  localStorage.setItem("binddecklite.device", devId);
  renderDevices();

  const b = bucketFor(devId);
  state.ota = b.ota;
  state.otaFile = b.otaFile;
  state.otaStep = b.otaStep;

  // 有草稿就直接恢复，不重新请求，避免覆盖用户尚未下发的修改。
  if (b.cfg) {
    state.cfg = b.cfg;
    renderKeys();
    renderEncoder();
    renderPins();
    renderDeviceMeta();
    if (!b.applied) b.applied = snapshotCfg(state.cfg);
    updatePendingUi();
    renderOta();
    renderCfgStatus();
    // WS-584：结果浮层是一次性反馈，不再跟着设备切换复活 —— 当前状态由顶栏
    // 徽标负责，失败项仍算「未下发」，徽标里点得到。
    loadSysinfo(devId);
    probeDeviceLayout(devId);
    // WS-561: 切到一台已连接设备同样对一次账（每台设备每个连接周期一次）。
    if (deviceConnected(devId)) queueReconcile(devId);
    // WS-546: 顺带确认修饰键能力，抽屉打开时行状态已经是对的。
    ensureModsCapability();
    // WS-626: 同上，确认编码器方向反转能力（编码器页行状态已经是对的）。
    ensureEncDirCapability();
    // WS-672: 同上，确认手势开关能力（旧固件不回 GESTURE: → 置灰）。
    ensureGestureCapability();
    // WS-661: 媒体键能力（旧固件不回 MEDIA: → 下拉里没有媒体分组）。
    ensureMediaCapability();
    return;
  }

  try {
    const cfg = await api(`/api/config/${encodeURIComponent(devId)}`);
    const bucket = bucketFor(devId);
    if (state.selected !== devId) {
      // 请求期间用户又切走了：结果只写回它自己的桶，不渲染到别的设备。
      bucket.cfg = cfg;
      if (!bucket.applied) bucket.applied = snapshotCfg(cfg);
      return;
    }
    state.cfg = cfg;
    renderKeys();
    renderEncoder();
    renderPins();
    renderDeviceMeta();
    bucket.cfg = state.cfg;
    bucket.applied = snapshotCfg(state.cfg);
    bucket.lastResult = null;
    setDirty(false);
    renderOta();
    renderCfgStatus();
    // 切换设备后按设备各自采样，不与上一台的缓存混用。
    loadSysinfo(devId);
    // 问一次设备的布局。旧固件不回 LAYOUT: → 「固件不支持」，
    // 12 键选项直接禁用，而不是让用户选完再被后端拒绝。
    probeDeviceLayout(devId);
    // WS-561: 已连接设备选中即对账（等 2 秒稳定窗口）。
    if (deviceConnected(devId)) queueReconcile(devId);
    // WS-546: 同上，确认修饰键能力（旧固件不回 MODS: → 禁用整行）。
    ensureModsCapability();
    // WS-626: 同上，确认编码器方向反转能力（旧固件不回 ENCDIR: → 置灰）。
    ensureEncDirCapability();
    // WS-672: 同上，确认手势开关能力（旧固件不回 GESTURE: → 置灰）。
    ensureGestureCapability();
    // WS-661: 同上，确认媒体键能力（旧固件不回 MEDIA: → 整组隐藏）。
    ensureMediaCapability();
  } catch (e) {
    toast(t("ui.read_config_failed") + e.message, "bad");
  }
}

/* ---------------- keys ---------------- */

function renderKeys() {
  const grid = $("#keyGrid");
  grid.innerHTML = "";
  if (!state.cfg) return;
  const total = inputCount();
  const layoutText = is12Key() ? t("ui.layout_12_suffix") : "";
  $("#keyHint").textContent = state.preview
    ? t("ui.preview_no_device")
    : t("ui.inputs_summary", { total, layout: layoutText });
  // 后端 device_cfg() 已把历史配置的 keys 幂等补齐到 12 条；这里只
  // 兜住异常数据。补出来的条目必须写进 state.cfg.keys —— 以前每次渲染都新建
  // 临时对象，第 11/12 张卡上改的键码落在临时对象里，重绘即丢（改完看不见）。
  if (!Array.isArray(state.cfg.keys)) state.cfg.keys = [];
  const keys = state.cfg.keys;
  while (keys.length < total) {
    keys.push({ code: 0, label: t("ui.not_configured"),
                action: { type: "none", value: "", macro: [] } });
  }
  for (let i = 0; i < total; i++) {
    const item = keys[i];
    const card = document.createElement("div");
    // 12 键布局下第 10–12 张是「扩展」输入（原来编码器的按压 / A / B 三脚），
    // 单独标色，和第 1–9 张普通按键区分开。
    const extended = is12Key() && i >= 9;
    card.className = "keycard" + (i === 9 ? " encoder-push" : "") + (extended ? " extended" : "");
    card.dataset.idx = i;
    // WS-585：一行一个输入（编号 | 键名 | HID 胶囊 | 动作摘要 | 状态点），
    // 整行是一个按钮 —— 编辑入口不再是一颗常驻的「编辑」按钮。
    // 「测试」降为行尾 icon（CSS 默认透明，hover / 键盘 focus 显形），
    // 类名仍是 .test：setCardRunning / 停止态与既有回归用例都按它定位。
    // WS-714：title 从首次渲染就写好，refreshKeyCard 之后只在编辑时改写，
    // 不会出现「刷新前一行摘要没有悬停全文」的空窗。
    card.innerHTML = `
      <button type="button" class="kc-main edit" title="${escapeHtml(keyActionTitle(item.action))}">
        <span class="kc-num">${i === 9 && !is12Key() ? "⏻" : i + 1}</span>
        <span class="kc-title">${inputTitle(i)}</span>
        <kbd class="kc-hid"></kbd>
        <span class="kc-act"></span>
        <span class="kc-live" aria-hidden="true"></span>
      </button>
      <button type="button" class="kc-test test">${t("ui.card_test")}</button>`;
    grid.appendChild(card);

    // 摘要文本、测试按钮的可用态都由 keys.js 统一刷新。
    refreshKeyCard(i);
    $(".edit", card).onclick = () => openKeyDrawer(i);
    $(".test", card).onclick = () => testKeyAction(item, i, card);
  }
  // 布局从 12 键切回 10 键时，抽屉可能停在不存在的下标上。
  if (state.editingKey !== null && state.editingKey >= total && typeof closeKeyDrawer === "function") {
    closeKeyDrawer(false);
  }
  if (typeof syncKeySelection === "function") syncKeySelection();
  applyRunningState();
  // WS-782：网格重建后要把自检的行状态（空心 / 实心 + title）重新贴回去。
  renderKeySelfCheck();
}

/* ---------- 执行中态 + 停止入口 ----------
 * 服务端 /api/status 的 running 字段是唯一权威来源；这里只在点击测试的
 * 5 秒等待窗口内先本地标记，随后由轮询结果覆盖。
 *
 * 执行期间按钮不再是灰掉的「执行中…」，而是「停止」：点它就请求服务端在
 * 下一步边界退出。已经发出的按键收不回来，所以文案必须写明这一点。 */

// 执行中（可点）与已请求停止（不可点）两态的提示。
const stopBtnTitle = () => t("ui.stop_hint");
const stoppingBtnTitle = () => t("ui.stop_requested");

function runningFor(devId) {
  return (state.running && state.running[devId]) || {};
}

function markRunning(devId, idx, elapsed = 0) {
  state.running = state.running || {};
  const map = state.running[devId] || (state.running[devId] = {});
  if (map[String(idx)] === undefined) map[String(idx)] = elapsed;
}

function clearRunning(devId, idx) {
  const map = runningFor(devId);
  delete map[String(idx)];
}

function stoppingFor(devId) {
  return (state.stopping && state.stopping[devId]) || {};
}

function markStopping(devId, idx) {
  state.stopping = state.stopping || {};
  const map = state.stopping[devId] || (state.stopping[devId] = {});
  map[String(idx)] = true;
}

function clearStopping(devId, idx) {
  delete stoppingFor(devId)[String(idx)];
}

function isStopping(devId, idx) {
  return !!stoppingFor(devId)[String(idx)];
}

/** 停止后补两次状态快照：轮询间隔 1.2 秒，撑不到「1 秒内恢复」的验收。 */
function nudgeStatus() {
  setTimeout(pollStatus, 250);
  setTimeout(pollStatus, 750);
}

/**
 * 请求停止一条正在执行的动作。
 *
 * 服务端在下一步边界才真正退出，所以「请求已受理」不等于「已经停了」：
 * 这里保持「正在停止…」，由 /api/status 不再报 running 时自动回到
 * 「测试动作」，所以卡片不会先跳回「停止」再跳一次。
 *
 * WS-498：服务端只在**没有 claim** 时才回 already_done（宏确实结束了）；
 * claim 还在但停止标记已置位时回的是 cancelling —— 那说明宏还在收尾
 * （长的 text: / app: 步骤无法中途打断），这里必须继续显示「正在停止…」，
 * 不能把卡片切回空闲，否则 1.2 秒后的轮询又会把它变成「停止」，按钮来回跳。
 */
async function stopAction(devId, idx) {
  if (!devId || isStopping(devId, idx)) return;   // 连点兜底：按钮已 disabled
  markStopping(devId, idx);
  applyRunningState();
  let r = null;
  try {
    r = await api(`/api/action/cancel/${encodeURIComponent(devId)}/${idx}`, { method: "POST" });
  } catch (e) {
    r = null;
  }
  if (!r || r.ok === false) {
    // 网络异常：退回「停止」，让用户还能再点一次；不写「停止失败」日志。
    clearStopping(devId, idx);
    applyRunningState();
    toast(t("ui.stop_not_delivered"), "warn");
    return;
  }
  if (r.cancelling) {
    // 宏还在收尾：保持「正在停止…」，等轮询确认它真的退出。
    markStopping(devId, idx);
  } else if (r.already_done) {
    // 服务端确认没有在跑的 claim（宏刚好结束）：直接回空闲态。
    clearRunning(devId, idx);
    clearStopping(devId, idx);
  }
  applyRunningState();
  toast(t("ui.stopped"), "");        // 中性提示：停止不是失败
  nudgeStatus();
}

function setCardRunning(card, secs, stopping) {
  const live = secs !== undefined && secs !== null;
  card.classList.toggle("running", live);
  const btn = $(".test", card);
  if (!btn) return;
  if (live && stopping) {
    // 已请求停止：防连点，等状态轮询确认退出。
    btn.disabled = true;
    btn.textContent = t("ui.stopping");
    btn.classList.add("danger");
    btn.title = stoppingBtnTitle();
    return;
  }
  if (live) {
    // 执行中：按钮可点，就是止损入口。
    btn.disabled = false;
    btn.textContent = t("ui.stop");
    btn.classList.add("danger");
    btn.title = stopBtnTitle();
    return;
  }
  // 「仅 HID」的按键没有上位机动作可测；按钮置灰并给出原因，
  // 不再允许点出一句「动作执行成功：无上位机动作」的假成功。
  const noAction = card.dataset.noaction === "1";
  btn.disabled = noAction;
  btn.textContent = t("ui.test_action");
  btn.classList.remove("danger");
  btn.title = noAction ? t("ui.test_none") : testBtnIdleTitle();
  // 动作结束后顺手清掉残留的停止标记，避免下次执行还显示「正在停止…」。
  const idx = card.dataset.idx;
  if (idx !== undefined && state.selected) clearStopping(state.selected, idx);
}

function applyRunningState() {
  // 预览 / 无选中设备时没有任何运行项；status 缺少该项即按未运行渲染。
  const running = state.preview || !state.selected ? {} : runningFor(state.selected);
  const stopping = state.preview || !state.selected ? {} : stoppingFor(state.selected);
  $$(".keycard").forEach((card) => {
    const idx = String(parseInt(card.dataset.idx, 10));
    setCardRunning(card, running[idx], stopping[idx]);
  });
  // 抽屉里也有一个测试按钮，状态必须跟卡片同步。
  if (state.editingKey !== null && typeof syncKeyDrawerRunning === "function") {
    syncKeyDrawerRunning();
  }
}

/**
 * 「无上位机动作」的说明：键码 0 = 不发键，其余键只发 HID。
 *
 * WS-599：locale 里这两条自带上 `<p class="muted small">` 包裹，所以整段
 * 只能走 innerHTML，不能挂 data-i18n（那会按 textContent 写，把标签当文字
 * 显示出来）。抽屉切语言时由 keys.js 的 retranslateKeyDrawer 重调这里。
 */
function renderNoActionNote(holder, item) {
  holder.innerHTML = t(item && item.code === 0
    ? "ui.key_sends_nothing"
    : "ui.key_sends_hid_only");
}

/* ---------------- 命令动作的工作目录（WS-720） ----------------
 * 切换动作类型会把 action 换成新对象（value 也清空）。目录不该跟着丢：
 * 用户切去「打开网址」看一眼再切回「执行命令」，刚才那行 `D:\proj` 仍在。
 * 草稿按「设备 + 输入」存在本页内存里（抽屉 = 键号，编码器 = enc-CW /
 * enc-CCW），不进 config.json，也不参与备份。
 *
 * WS-724：key 必须带设备。两台设备的 3 号键是两条独立配置，只按下标存会让
 * A 填过的目录被 B 的同号键带走 —— B 的按键就会在 A 的项目里跑 git pull。 */
const actionCwdDrafts = Object.create(null);

/** 草稿键：`<devId>:<idx>`；单次渲染里 card 只会是 `{dataset:{idx}}` 这种轻量壳。 */
function actionDraftKey(card) {
  const idx = card && card.dataset ? String(card.dataset.idx || "") : "";
  if (!idx) return "";
  return (state.selected || "") + ":" + idx;
}

/** 丢掉某台设备的全部目录草稿（切设备 / 备份导入后旧值不能再复活）。 */
function clearActionCwdDrafts(devId) {
  const prefix = (devId || "") + ":";
  Object.keys(actionCwdDrafts).forEach((k) => {
    if (k.indexOf(prefix) === 0) delete actionCwdDrafts[k];
  });
}

/** 新建某类型的空动作；切回 command 时把草稿目录带回来。 */
function actionForType(type, card) {
  const next = { type, value: "", macro: [] };
  const key = actionDraftKey(card);
  const cwd = type === "command" && key ? actionCwdDrafts[key] : "";
  if (cwd) next.cwd = cwd;
  return next;
}

/** 「工作目录（可选）」一行：文本框 + 选择目录 + 清除。 */
function renderCommandCwd(action, card) {
  const key = actionDraftKey(card);
  const field = document.createElement("div");
  field.className = "cwd-field";
  const label = document.createElement("label");
  label.className = "field-label small";
  label.textContent = t("ui.command_cwd_label");
  field.appendChild(label);

  const row = document.createElement("div");
  row.className = "browse-row";
  const input = document.createElement("input");
  input.className = "in-val cwd";
  input.value = action.cwd || "";
  input.placeholder = t("ui.command_cwd_placeholder");
  input.title = t("ui.command_cwd_hint");
  // 已保存的目录先塞进草稿：否则「打开抽屉 → 切走类型 → 切回」会丢掉它。
  // WS-724：空的也要写空 —— 草稿里残留的旧值（另一台设备、上一次编辑）
  // 必须被当前动作的真实值覆盖，否则切回 command 时会把它带回来。
  if (key) actionCwdDrafts[key] = action.cwd || "";
  input.oninput = () => {
    action.cwd = input.value;
    if (key) actionCwdDrafts[key] = input.value;
    markDirty();
  };

  const pick = document.createElement("button");
  pick.type = "button";
  pick.className = "btn sm browse";
  pick.textContent = t("ui.command_cwd_pick");
  pick.title = t("ui.command_cwd_hint");
  pick.onclick = async () => {
    pick.disabled = true;
    pick.textContent = t("ui.browsing");
    try {
      const res = await fetch("/api/browse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "dir" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        toast(data.error || t("ui.browse_unavailable"), "bad");
        return;
      }
      if (data.path) {
        input.value = data.path;
        action.cwd = data.path;
        if (key) actionCwdDrafts[key] = data.path;
        markDirty();
      }
    } catch (e) {
      toast(t("ui.command_cwd_pick_failed") + (e.message || e), "bad");
    } finally {
      pick.disabled = false;
      pick.textContent = t("ui.command_cwd_pick");
    }
  };

  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "btn secondary sm cwd-clear";
  clear.textContent = t("ui.command_cwd_clear");
  clear.onclick = () => {
    input.value = "";
    action.cwd = "";
    if (key) actionCwdDrafts[key] = "";
    markDirty();
  };

  row.appendChild(input);
  row.appendChild(pick);
  row.appendChild(clear);
  field.appendChild(row);
  return field;
}

function renderActionInput(holder, item, card) {
  const action = item.action || { type: "none", value: "" };
  holder.innerHTML = "";
  if (action.type === "none") {
    // 键码 0 = 不发键。没有上位机动作时这个键按下去什么都不会发生，
    // 必须说清楚，否则用户只会看到一个「没反应」的死键。
    renderNoActionNote(holder, item);
    return;
  }
  if (action.type === "media") {
    const sel = document.createElement("select");
    sel.className = "in-val";
    MEDIA_KEYS.forEach((m) => {
      const o = document.createElement("option");
      o.value = m;
      o.textContent = m;
      if (action.value === m) o.selected = true;
      sel.appendChild(o);
    });
    sel.onchange = () => {
      action.value = sel.value;
      markDirty();
    };
    holder.appendChild(sel);
    return;
  }
  if (action.type === "macro") {
    if (holder.dataset && holder.dataset.macroEditor === "1") {
      // 按键抽屉：结构化步骤 + 纯文本双视图（keys.js）。
      // 编码器那一行太窄，仍使用下面的 DSL 文本框。
      mountMacroEditor(holder, action);
      return;
    }
    const ta = document.createElement("textarea");
    ta.className = "in-val macro";
    ta.rows = 3;
    // 键名列表放在第一行：卡片里的输入框只有 3 行高，用户一眼能看到支持
    // 哪些键名；完整示例与语法说明见右上角「帮助」。
    ta.placeholder =
      t("ui.macro_key_label") + macroKeyHint() + "\n" +
      t("ui.macro_placeholder") +
      t("ui.macro_example");
    ta.title = t("ui.macro_hint");
    ta.value = formatMacro(action.macro || []);
    ta.oninput = () => {
      action.macro = parseMacro(ta.value);
      action.value = ta.value;
      markDirty();
    };
    holder.appendChild(ta);
    return;
  }
  const input = document.createElement("input");
  input.className = "in-val";
  input.value = action.value || "";
  input.placeholder =
    action.type === "command" ? "notepad.exe" : action.type === "url" ? "https://example.com" : "C:\\path\\to\\app.exe";
  input.oninput = () => {
    action.value = input.value;
    markDirty();
  };
  if (action.type !== "launch") {
    holder.appendChild(input);
    // WS-720：命令动作多一行可选工作目录（编码器卡同一份渲染）。
    if (action.type === "command") {
      holder.appendChild(renderCommandCwd(action, card));
    }
    return;
  }

  // 启动程序 / 文件：文本框 + 原生文件选择器 + 最近使用过的路径
  const row = document.createElement("div");
  row.className = "browse-row";
  const listId = "launch-recents-" + (card ? card.dataset.idx : "x");
  const list = document.createElement("datalist");
  list.id = listId;
  fillRecentOptions(list);
  input.setAttribute("list", listId);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn sm browse";
  btn.textContent = t("ui.browse");
  btn.title = t("ui.browse_title");
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = t("ui.browsing");
    try {
      const res = await fetch("/api/browse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "file" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        toast(data.error || t("ui.browse_unavailable"), "bad");
        return;
      }
      if (data.path) {
        input.value = data.path;
        action.value = data.path;
        markDirty();
        await refreshDesktop();
        syncLaunchRecents();
      }
    } catch (e) {
      toast(t("ui.file_pick_failed") + (e.message || e), "bad");
    } finally {
      btn.disabled = false;
      btn.textContent = t("ui.browse");
    }
  };
  row.append(input, btn, list);
  holder.appendChild(row);
}

function highlightKeys(lastPress) {
  const p = lastPress[state.selected];
  const idx = p ? p.index : -1;
  const fresh = p && p.age < 0.9;
  $$(".keycard").forEach((card) => {
    card.classList.toggle("press", !!(fresh && parseInt(card.dataset.idx, 10) === idx));
  });
}

/* ---------------- encoder ---------------- */

function renderEncoder() {
  const box = $("#encoderModes");
  box.innerHTML = "";
  if (!state.cfg) return;
  const disabled = is12Key();
  box.classList.toggle("locked", disabled);
  const note = $("#encoderDisabledNote");
  if (note) note.hidden = !disabled;
  const mode = state.cfg.encoder ? state.cfg.encoder.mode : 0;
  // 一行 5 段的分段控件：选中态用 .active + aria-checked，锁定态用 .locked
  // + disabled（样式用 --surface-sunken，不再靠 opacity 降低可读性）。
  ENCODER_MODES.forEach((m) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "enc-seg" + (m.id === mode ? " active" : "") + (disabled ? " locked" : "");
    el.disabled = disabled;
    el.setAttribute("role", "radio");
    el.setAttribute("aria-checked", m.id === mode ? "true" : "false");
    el.textContent = modeName(m);
    el.onclick = () => {
      if (disabled) {
        toast(t("ui.encoder_12key_unavailable"), "warn");
        return;
      }
      state.cfg.encoder = state.cfg.encoder || {};
      state.cfg.encoder.mode = m.id;
      renderEncoder();
      markDirty();
    };
    box.appendChild(el);
  });
  // 5 段放不下一行两行描述：只显示当前选中模式的说明。
  const descEl = $("#encoderModeDesc");
  if (descEl) {
    const active = ENCODER_MODES.find((m) => m.id === mode) || ENCODER_MODES[0];
    descEl.textContent = t("ui.enc_mode_current", {
      name: modeName(active),
      desc: modeDesc(active),
    });
  }
  // the rotation-action card depends on the active mode, so redraw it
  // whenever the mode grid is (re)rendered.
  renderEncoderActions();
  // WS-626: the direction row shares the layout / capability gate, so it is
  // redrawn alongside the mode grid.
  renderEncoderDir();
  // WS-641: the self-check bar is per device, so switching devices (or
  // switching language) has to redraw it too.
  renderEncoderSelfCheck();
}

/** WS-626：旋转方向反转（设备侧 CFG:ENCDIR）。两个胶囊按钮，当前值高亮；
 *  12 键布局 / 旧固件（能力探测判定不支持）时置灰并给出原因；切回编码器布局
 *  并应用后恢复，反转值保存在 cfg.encoder.inverted，不会丢失。 */
function renderEncoderDir() {
  const box = $("#encoderDirSegments");
  if (!box || !state.cfg) return;
  const note = $("#encoderDirNote");
  box.innerHTML = "";
  const enc = state.cfg.encoder || {};
  const inverted = !!enc.inverted;
  const twelve = is12Key();
  const unsupported = state.cfg.encdir_supported === false;
  const disabled = twelve || unsupported;
  box.classList.toggle("locked", disabled);
  const opts = [
    { val: false, label: t("ui.encoder_dir_default") },
    { val: true, label: t("ui.encoder_dir_inverted") },
  ];
  opts.forEach((o) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "enc-seg" + (o.val === inverted ? " active" : "") +
      (disabled ? " locked" : "");
    el.disabled = disabled;
    el.setAttribute("role", "radio");
    el.setAttribute("aria-checked", o.val === inverted ? "true" : "false");
    el.textContent = o.label;
    el.onclick = () => {
      if (disabled) {
        toast(twelve ? t("ui.encoder_dir_12key") : t("ui.encoder_dir_unsupported"), "warn");
        return;
      }
      state.cfg.encoder = state.cfg.encoder || {};
      state.cfg.encoder.inverted = o.val;
      renderEncoderDir();
      markDirty();
    };
    box.appendChild(el);
  });
  if (note) {
    // WS-629 nit：12 键布局的禁用说明已由面板级 #encoderDisabledNote 给出，
    // 不再在这里重复同一句提示；#encoderDirNote 只承载「旧固件不支持反转」。
    const show = unsupported && !twelve;
    note.textContent = show ? t("ui.encoder_dir_unsupported") : "";
    note.hidden = !show;
  }
}

/* ---------------- encoder self-check (WS-641) ---------------- */

/** 这台设备的原始自检计数；没有记录（还没转过）返回 null。 */
function encoderStatsFor(devId) {
  const table = state.encoderStats;
  return table && devId ? table[devId] || null : null;
}

/** 当前选中设备是否连着（未选中 / 预览都算断开，计数冻结）。 */
function encoderSelfConnected() {
  const dev = state.devices.find((d) => d.dev_id === state.selected);
  return !!(dev && dev.connected);
}

/** 0.8 / 3.2 这样的秒数文字；>10 s 时不保留小数位。 */
function fmtEncAge(age) {
  const n = Number(age) || 0;
  return (n < 10 ? n.toFixed(1) : String(Math.round(n))) + " s";
}

/**
 * 画编码器自检条：左计数 / 中最近方向 / 右清零。
 *
 * 判定口径在 `EncoderStats.view()`（纯函数，Node 测试直接 import）；这里
 * 只做显隐与文案。显隐沿用面板的布局判定：12 键没有编码器、预览模式没有
 * 「这台设备」，两种都隐藏。旧后端没有 `encoder_stats` 时同样隐藏 ——
 * 显示一个永远 0 的计数比不显示更容易误导。
 */
function renderEncoderSelfCheck() {
  const box = $("#encoderSelfCheck");
  if (!box) return;
  // 页面与 app.js 版本不一致（例如浏览器缓存了旧 index.html）时模块可能不在：
  // 整条隐藏即可，不能让编码器页其余部分跟着挂掉。
  if (!window.EncoderStats) {
    box.hidden = true;
    return;
  }
  const view = window.EncoderStats.view({
    stats: state.encoderStats,
    devId: state.selected,
    baseline: state.selected ? state.encBaseline[state.selected] : null,
    connected: encoderSelfConnected(),
    now: Date.now() / 1000,
  });
  const show = view.available && !!state.selected && !state.preview && !is12Key();
  box.hidden = !show;
  if (!show) return;

  const cwEl = $("#encSelfCw");
  const ccwEl = $("#encSelfCcw");
  if (cwEl) cwEl.textContent = String(view.cw);
  if (ccwEl) ccwEl.textContent = String(view.ccw);

  const recent = $("#encoderSelfRecent");
  if (recent) {
    if (view.frozen) {
      recent.textContent = t("ui.encoder_self_paused");
    } else if (view.recent) {
      const dir = t(view.recent.dir === "CW" ? "ui.encoder_self_cw" : "ui.encoder_self_ccw");
      recent.textContent = t("ui.encoder_self_recent", {
        dir,
        age: fmtEncAge(view.recent.age),
      });
    } else {
      recent.textContent = t("ui.encoder_self_idle");
    }
    recent.classList.toggle("is-frozen", view.frozen);
  }

  const btn = $("#btnEncSelfClear");
  if (btn) btn.onclick = clearEncoderSelfCheck;
}

/**
 * 「清零」：只记一条前端基线，两个计数与「最近」就地归零。
 *
 * 不发 HTTP、不写 `CFG:`、不调 `markDirty()` —— 这是看数用的，不是配置；
 * 顶栏徽标必须保持「已同步」，设备侧也不会因为点一下而多收一行命令。
 */
function clearEncoderSelfCheck() {
  const devId = state.selected;
  if (!devId) return;
  state.encBaseline[devId] = window.EncoderStats.makeBaseline(
    encoderStatsFor(devId), Date.now() / 1000);
  renderEncoderSelfCheck();
}

/* ---------------- key self-check (WS-782) ---------------- */

/** 这台设备的原始按键计数；没有记录（还没按过）返回 null。 */
function pressStatsFor(devId) {
  const table = state.pressStats;
  return table && devId ? table[devId] || null : null;
}

/** 当前选中设备是否连着（未选中 / 预览都算断开，自检条转灰）。 */
function keySelfConnected() {
  const dev = state.devices.find((d) => d.dev_id === state.selected);
  return !!(dev && dev.connected);
}

/** 0.3 / 2 / 12 这样的秒数，去掉无意义的 .0；>10 s 只保留整数。 */
function fmtKeyAge(age) {
  const n = Number(age) || 0;
  return (n < 10 ? n.toFixed(1) : String(Math.round(n))).replace(/\.0$/, "");
}

/**
 * 画按键自检条：左「已触发 X/N」/ 中「最近」/ 右「清零」。
 *
 * 判定口径在 `PressStats.view()`（纯函数，Node 测试直接 import）；这里只做
 * 显隐、文案与把行状态贴到网格上。旧后端没有 `press_stats` 时整条隐藏 ——
 * 显示一个永远 0 的计数比不显示更容易让人以为「按键没接通」。
 */
function renderKeySelfCheck() {
  const box = $("#keySelfCheck");
  if (!box) return;
  // 页面与脚本版本不一致（浏览器缓存了旧 index.html）时模块可能不在：
  // 整条隐藏，并清掉已贴的行状态，不能影响按键页其余部分。
  if (!window.PressStats) {
    box.hidden = true;
    clearKeyRowStates();
    return;
  }
  const view = window.PressStats.view({
    stats: state.pressStats,
    devId: state.selected,
    total: inputCount(),
    baseline: state.selected ? state.keyBaseline[state.selected] : null,
    connected: keySelfConnected(),
  });
  box.hidden = !view.available;
  if (!view.available) {
    clearKeyRowStates();
    return;
  }

  box.classList.toggle("is-offline", view.frozen);
  const countEl = $("#keySelfCount");
  if (countEl) {
    countEl.textContent = t("ui.key_self_count", {
      done: view.triggered,
      total: view.total,
    });
  }

  const recent = $("#keySelfRecent");
  if (recent) {
    if (view.frozen) {
      recent.textContent = t("ui.key_self_paused");
    } else if (view.last) {
      recent.textContent = t("ui.key_self_recent", {
        key: inputTitle(view.last.index),
        age: fmtKeyAge(view.last.age),
      });
    } else {
      // 清零后 / 还没按过：保持空，不挂一句「最近 0 秒前」的假回执。
      recent.textContent = "";
    }
  }

  const btn = $("#btnKeySelfClear");
  if (btn) {
    btn.disabled = !state.selected || view.frozen;
    btn.onclick = clearKeySelfCheck;
  }

  applyKeyRowStates(view);
}

/** 把「本次按下过没有 / 按了几次」贴到每一行：空心环 / 实心点 + title 追加。 */
function applyKeyRowStates(view) {
  $$(".keycard").forEach((card) => {
    const idx = parseInt(card.dataset.idx, 10);
    const row = Number.isInteger(idx) ? view.rows[idx] : null;
    if (!row) return;
    const live = $(".kc-live", card);
    // 空心 = 基线之后没按过；实心 = 按过。具体颜色在 style.css 里。
    if (live) live.classList.toggle("unchecked", !row.seen);
    card.classList.toggle("seen", row.seen);
    card.dataset.selfCount = String(row.count);
    applyKeySelfTitle(card);
  });
}

/**
 * 行 title = 原有摘要 + 「本次已按 N 次」。
 *
 * `keys.js` 每次刷新摘要都会重写 `.kc-main` 的 title，所以基准文案不在这里
 * 猜：由写 title 的那一处同时记进 `dataset.baseTitle`，这里只做合并。
 */
function applyKeySelfTitle(card) {
  const main = $(".kc-main", card);
  if (!main) return;
  const base = main.dataset.baseTitle !== undefined ? main.dataset.baseTitle : main.title;
  const n = Number(card.dataset.selfCount || 0);
  main.title = window.PressStats
    ? window.PressStats.withCount(base, n, t("ui.key_self_times", { n }))
    : base;
}

/** 旧后端 / 自检不可用时，把行状态与 title 还原成改动前的样子。 */
function clearKeyRowStates() {
  $$(".keycard").forEach((card) => {
    const live = $(".kc-live", card);
    if (live) live.classList.remove("unchecked");
    card.classList.remove("seen");
    delete card.dataset.selfCount;
    const main = $(".kc-main", card);
    if (main && main.dataset.baseTitle !== undefined) main.title = main.dataset.baseTitle;
  });
}

/**
 * 「清零」：只记一条前端基线，计数与最近就地归零。
 *
 * 不发 HTTP、不写 `CFG:`、不调 `markDirty()` —— 这是看数用的，不是配置；
 * 顶栏徽标必须保持「已同步」，设备侧也不会因为点一下而多收一行命令。
 */
function clearKeySelfCheck() {
  const devId = state.selected;
  if (!devId) return;
  const raw = pressStatsFor(devId);
  state.keyBaseline[devId] = window.PressStats.makeBaseline(raw && raw.counts);
  renderKeySelfCheck();
}

/* ---------------- encoder rotation actions ---------------- */

function defaultEncoderAction() {
  return { type: "none", value: "", macro: [] };
}

function encRunningFor(devId) {
  return (state.encRunning && state.encRunning[devId]) || {};
}

function markEncRunning(devId, dir, elapsed = 0) {
  state.encRunning = state.encRunning || {};
  const map = state.encRunning[devId] || (state.encRunning[devId] = {});
  if (map[dir] === undefined) map[dir] = elapsed;
}

function clearEncRunning(devId, dir) {
  const map = encRunningFor(devId);
  delete map[dir];
}

function setEncRowRunning(row, secs) {
  const live = secs !== undefined && secs !== null;
  row.classList.toggle("running", live);
  const btn = $(".test", row);
  if (!btn) return;
  // 非「上位机动作」模式整卡置灰：测试按钮必须一直保持禁用。
  // 这里不能只写 btn.disabled = live —— 状态轮询每轮都会调用本函数，
  // 会把上面 renderEncoderActions 设的 disabled=true 覆盖掉，
  // 于是灰卡上的按钮又能点，出现「假成功」。
  const locked = row.dataset.locked === "1";
  const noAction = row.dataset.noaction === "1";
  btn.disabled = live || locked || noAction;
  btn.textContent = live ? t("ui.running") : t("ui.test_action");
  btn.title = live
    ? t("ui.action_running_for", { seconds: Number(secs).toFixed(1) })
    : locked ? t("ui.encoder_need_actions")
      : noAction ? t("ui.test_none")
        : testBtnIdleTitle();
}

function applyEncoderRunningState() {
  // 预览 / 无选中设备时没有任何运行项；status 缺少该项即按未运行渲染。
  const running = state.preview || !state.selected ? {} : encRunningFor(state.selected);
  $$(".enc-action-row").forEach((row) => {
    setEncRowRunning(row, running[row.dataset.dir]);
  });
}

function encoderStatusText(actions, editable) {
  // 顶部状态说明。必须跟着当前配置走：改完动作类型后要立刻反映出来，
  // 不能一直显示旧文案。
  if (!editable) return t("ui.encoder_need_actions_short");
  const cw = actions.CW || defaultEncoderAction();
  const ccw = actions.CCW || defaultEncoderAction();
  const cwType = cw.type || "none";
  const ccwType = ccw.type || "none";
  if (cwType === "none" && ccwType === "none") {
    return t("ui.encoder_none_hint");
  }
  const nameOf = (id) => {
    const hit = ACTION_TYPES.find((a) => a.id === id);
    return hit ? actionName(hit) : id;
  };
  return t("ui.encoder_summary", { cw: nameOf(cwType), ccw: nameOf(ccwType) }) +
    t("ui.encoder_f23_warning");
}

function renderEncoderActions() {
  const box = $("#encoderActions");
  box.innerHTML = "";
  if (!state.cfg) return;

  const enc = state.cfg.encoder || {};
  // 旧 config.json 没有 actions 字段：按「未配置」渲染，不报错。
  // 键名必须与 ENC: 方向值一致（"CW"|"CCW"），不能用小写。
  if (!enc.actions) {
    enc.actions = { CW: defaultEncoderAction(), CCW: defaultEncoderAction() };
  }
  const actions = enc.actions;                 // live reference into state.cfg
  if (!actions.CW) actions.CW = defaultEncoderAction();
  if (!actions.CCW) actions.CCW = defaultEncoderAction();
  const mode = enc.mode || 0;
  // 12 键布局没有旋转编码器，旋转动作同样不可用（配置保留，切回后恢复）。
  const editable = mode === 4 && !is12Key();

  const card = document.createElement("div");
  card.className = "enc-action-card" + (editable ? "" : " disabled");

  const statusEl = document.createElement("p");
  statusEl.className = "enc-action-status";
  const refreshStatus = () => {
    statusEl.textContent = is12Key()
      ? t("ui.encoder_12key_kept")
      : encoderStatusText(actions, editable);
  };
  refreshStatus();
  card.appendChild(statusEl);

  // 两行动作表的列头：方向 / 动作 / 参数（测试按钮已是行尾约定，不重复标题）。
  const head = document.createElement("div");
  head.className = "enc-action-head";
  head.setAttribute("aria-hidden", "true");
  head.innerHTML = `<span>${t("ui.direction")}</span>` +
    `<span>${t("ui.card_action_tag")}</span>` +
    `<span>${t("keys.action_params")}</span>`;
  card.appendChild(head);

  const dirs = [
    { dir: "CW", label: t("ui.clockwise") },
    { dir: "CCW", label: t("ui.counter_clockwise") },
  ];
  dirs.forEach(({ dir, label }) => {
    const action = actions[dir];
    const row = document.createElement("div");
    row.className = "enc-action-row";
    row.dataset.dir = dir;
    // 其他模式下整卡置灰：记住这个状态，状态轮询刷新执行中态时不能把
    // 测试按钮重新启用。
    row.dataset.locked = editable ? "0" : "1";
    // 「仅 HID」同样没有上位机动作；轮询刷新执行中态时不能把它重新点亮。
    row.dataset.noaction = (!action || (action.type || "none") === "none") ? "1" : "0";
    row.innerHTML = `
      <span class="enc-dir-label">${label}</span>
      <select class="sel-enc-act">
        ${ACTION_TYPES.map((a) =>
          `<option value="${a.id}" ${a.id === action.type ? "selected" : ""}>${actionName(a)}</option>`).join("")}
      </select>
      <div class="enc-act-input"></div>
      <button class="btn sm test">${t("ui.test_action")}</button>`;
    card.appendChild(row);

    const sel = row.querySelector("select");
    const holder = row.querySelector(".enc-act-input");
    const btn = row.querySelector("button");

    sel.onchange = () => {
      // WS-720：actionForType() 保留该方向上一次填的工作目录。
      actions[dir] = actionForType(sel.value,
                                   { dataset: { idx: "enc-" + dir } });
      row.dataset.noaction = (!actions[dir] || (actions[dir].type || "none") === "none") ? "1" : "0";
      renderActionInput(holder, { action: actions[dir] },
                       { dataset: { idx: "enc-" + dir } });
      applyEncoderRunningState();
      refreshStatus();
      markDirty();
    };
    renderActionInput(holder, { action: action },
                     { dataset: { idx: "enc-" + dir } });

    // 其他 4 个模式下整卡置灰且不可编辑：动作类型、输入区、测试按钮全禁用。
    if (!editable) {
      sel.disabled = true;
      btn.disabled = true;
      holder.querySelectorAll("input, select, textarea").forEach((el) => {
        el.disabled = true;
      });
    }

    btn.onclick = async () => {
      if (row.classList.contains("running")) {
        // 按钮此时本应 disabled，兜底防止键盘触发第二次动作。
        toast(t("log.action_still_running_dir"), "warn");
        return;
      }
      if (!editable) {
        // 灰卡上的按钮本应 disabled，兜底挡住键盘触发。
        toast(t("ui.encoder_need_actions"), "warn");
        return;
      }
      const devId = state.selected;
      if (!devId || !state.selectedConnected) {
        toast(t("ui.no_device_selected"), "bad");
        return;
      }
      const noAction = !actions[dir] || (actions[dir].type || "none") === "none";
      if (noAction) {
        // 按钮本应 disabled；这里兜住键盘触发，不给假成功。
        toast(t("ui.test_none"), "warn");
        return;
      }
      markEncRunning(devId, dir);
      applyEncoderRunningState();
      let r = null;
      try {
        r = await api(`/api/encoder/action/test/${encodeURIComponent(devId)}/${dir}`,
                      { method: "POST" });
        if (r.ok && r.started) {
          // WS-696：命令只承诺「已启动」，真实结果由服务端的退出码行补上。
          toast(t("ui.command_started"), "ok");
        } else if (r.ok) {
          const used = r.browser_used && r.browser_used !== "default"
            ? ` · ${r.browser_used}` : "";
          toast(t("ui.action_ok_prefix") + actions[dir].type + used, "ok");
        } else if (r.running) {
          if (devId) markEncRunning(devId, dir, r.elapsed || 0);
          applyEncoderRunningState();
          toast(r.error || t("log.action_still_running_dir"), "warn");
        } else {
          toast(t("ui.action_failed_prefix") + (r.error || t("ui.unknown_error")), "bad");
        }
      } catch (e) {
        toast(e.message, "bad");
      } finally {
        if (!(r && r.running)) {
          if (devId) clearEncRunning(devId, dir);
          applyEncoderRunningState();
        }
      }
    };
  });

  box.appendChild(card);
  applyEncoderRunningState();
}

/* ---------------- device ---------------- */

/* 运行状态：固件只回报事实，文案与着色都在这里。
   采样值保存在服务端内存（/api/status 的 sysinfo 字段），断开时继续显示
   上一次的值并标注「已断开，非实时」，绝不把旧值当实时值渲染。 */
function sysinfoFor(devId) {
  return (state.sysinfo && state.sysinfo[devId]) || null;
}

async function loadSysinfo(devId) {
  if (!devId || state.sysinfoBusy[devId]) return null;
  // OTA 期间设备忙于固件通道：不发命令，卡片显示「OTA 中，暂停查询」。
  if (otaBusy()) {
    if (state.selected === devId) renderSysinfo();
    return null;
  }
  const dev = state.devices.find((d) => d.dev_id === devId);
  if (dev && !dev.connected) {
    // 断开时不发请求，保留上次采样值。
    if (state.selected === devId) renderSysinfo();
    return null;
  }
  state.sysinfoBusy[devId] = true;
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/sysinfo`, { method: "POST" });
    // reason=disconnected：命令根本没送到，保留旧值；其余（含超时=固件不支持）
    // 都是新的一次采样结论。
    if (r && r.reason !== "disconnected" && r.reason !== "no_device") {
      state.sysinfo[devId] = r;
    }
  } catch (_) {
    // 上位机自身异常不弹红 toast、不写 error 日志：卡片标注为暂时读不到。
    const prev = sysinfoFor(devId) || {};
    state.sysinfo[devId] = Object.assign({}, prev, { stale: true });
  } finally {
    state.sysinfoBusy[devId] = false;
    if (state.selected === devId) renderSysinfo();
  }
  return sysinfoFor(devId);
}

/** WiFi 状态条文案（WS-793）：三态 + 离线标注。
 *
 *  返回 null = 「未知」（从未收到 WIFI_INFO / 旧固件 / 超时）→ 整项隐藏。
 *  超时绝不能渲染成「未连接」，所以「没有记录」与「明确未连接」必须分开。
 *  SSID 原样参与拼接（不转义、不截断），只有 0.0.0.0 这种不可用地址被丢掉。 */
function wifiStripText(info, connected) {
  const wifi = info && info.wifi;
  if (!wifi) return null;
  let text;
  if (wifi.connected) {
    const parts = [];
    if (wifi.ssid) parts.push(wifi.ssid);
    if (wifi.ip && wifi.ip !== "0.0.0.0") parts.push(wifi.ip);
    // 连上了却既没 SSID 也没 IP：同样属于「不知道」，不硬造文案。
    if (!parts.length) return null;
    text = parts.join(" · ");
  } else {
    text = t("ui.wifi_disconnected");
  }
  if (!connected) text += " · " + t("ui.wifi_offline_suffix");
  return text;
}

/** 上次复位原因（WS-845）：与 renderSysinfo() 共用 sysinfoFor(devId).display.reset，
 *  取 esp_reset_reason() 码映射成首屏简短文案；码表与 app.py 的 RESET_REASON_TEXT
 *  （ESP-IDF 5.5 esp_reset_reason_t）逐码对齐，复用同一套 log.reset_* 文案。
 *  0 / 未知码 / 未采样返回 null 整格隐藏；5/6/7 为看门狗复位，标红并提示反复重启；
 *  断连保留上次值并追加「· 离线」。 */
const RESET_STRIP_LABELS = {
  1: "log.reset_poweron",
  2: "log.reset_ext",
  3: "log.reset_sw",
  4: "log.reset_panic",
  5: "log.reset_int_wdt",
  6: "log.reset_task_wdt",
  7: "log.reset_wdt",
  8: "log.reset_deep_sleep",
  9: "log.reset_brownout",
  10: "log.reset_sdio",
  11: "log.reset_usb",
  12: "log.reset_jtag",
  13: "log.reset_efuse",
  14: "log.reset_glitch",
  15: "log.reset_cpu_lockup",
};
const RESET_STRIP_WDT_CODES = new Set([5, 6, 7]);
function resetStripText(info, connected) {
  const raw = info && info.display && info.display.reset;
  if (raw === null || raw === undefined || raw === "") return null;
  const str = String(raw).trim();
  const m = str.match(/\((\d+)\)\s*$/);
  const code = m ? Number(m[1]) : (/^\d+$/.test(str) ? Number(str) : null);
  const key = code !== null && RESET_STRIP_LABELS[code];
  if (!key) return null;
  let text = t(key);
  if (!connected) text += " · " + t("ui.wifi_offline_suffix");
  const bad = RESET_STRIP_WDT_CODES.has(code);
  return { text, bad, title: bad ? t("ui.strip_reset_wdt_title") : "" };
}

/** 首屏状态条：连接 / 运行时长 / 可用空间 / 固件版本 / 闪存 / WiFi / 上次复位
 *  （后三项有真实值才出现），固定事实源。完整字段（NVS / 地址 / 采样时间 /
 *  告警）在下方「详细信息」里。 */
function renderStatusStrip() {
  const conn = $("#stripConn");
  if (!conn) return;
  const uptime = $("#stripUptime");
  const heap = $("#stripHeap");
  const fw = $("#stripFw");
  const devId = state.selected;
  const dev = devId ? state.devices.find((d) => d.dev_id === devId) : null;
  const connected = !!(devId && dev && dev.connected);
  conn.textContent = !devId || state.preview ? t("ui.not_selected") : connected ? t("ui.connected") : t("ui.disconnected");
  conn.className = connected ? "" : "bad";
  // 固件版本是设备身份的一部分：预览/未选设备时也照配置显示，读不到就是 —。
  const fwCfg = state.cfg && state.cfg.fw;
  const version = fwCfg && fwCfg.version;
  if (fw) fw.textContent = version || "—";
  // 闪存容量同样来自固件上报的配置：0 / 非数字（旧固件）时整格隐藏，
  // 不显示「0 MB」；断连时 state.cfg 仍保留上次值。
  const flashKb = fwCfg && fwCfg.flash;
  const flashText = typeof flashKb === "number" && isFinite(flashKb) && flashKb > 0
    ? Math.round(flashKb / 1024) + " MB"
    : null;
  const flashCell = $("#stripFlash");
  const flashVal = $("#stripFlashValue");
  if (flashCell) flashCell.hidden = flashText === null;
  if (flashVal) flashVal.textContent = flashText === null ? "—" : flashText;
  // WiFi 只认真实应答：没有记录（旧固件 / 还没采到 / 超时）就整项隐藏，
  // 不能先渲染成「未连接」。断链时保留上次的值并追加「离线」。
  const info = devId && !state.preview ? sysinfoFor(devId) : null;
  const wifiText = wifiStripText(info, connected);
  const wifiCell = $("#stripWifi");
  const wifiVal = $("#stripWifiValue");
  if (wifiCell) wifiCell.hidden = wifiText === null;
  if (wifiVal) {
    wifiVal.textContent = wifiText === null ? "—" : wifiText;
    wifiVal.className = info && info.wifi && info.wifi.connected ? "" : "muted";
  }
  // 上次复位：与「详细信息」同源（display.reset），不新增请求；旧固件整格隐藏。
  const reset = info && info.supported === false ? null : resetStripText(info, connected);
  const resetCell = $("#stripResetCell");
  const resetVal = $("#stripReset");
  if (resetCell) {
    resetCell.hidden = reset === null;
    resetCell.title = reset ? reset.title : "";
  }
  if (resetVal) {
    resetVal.textContent = reset ? reset.text : "—";
    resetVal.className = reset && reset.bad ? "bad" : "";
    resetVal.title = reset ? reset.title : "";
  }
  const strip = $("#devStatusStrip");
  if (strip) {
    strip.classList.toggle("flash-hidden", flashText === null);
    strip.classList.toggle("wifi-hidden", wifiText === null);
    strip.classList.toggle("reset-hidden", reset === null);
  }
  if (otaBusy()) {
    uptime.textContent = t("ui.ota_running_badge");
    heap.textContent = "—";
    return;
  }
  if (info && info.supported === false) {
    uptime.textContent = t("ui.fw_not_supported");
    heap.textContent = "—";
    return;
  }
  const d = (info && info.display) || {};
  uptime.textContent = d.uptime || (connected ? t("ui.reading") : "—");
  heap.textContent = d.heap || "—";
}

function renderSysinfo() {
  renderStatusStrip();
  const box = $("#sysInfo");
  const atEl = $("#sysSampleAt");
  if (!box || !atEl) return;
  const devId = state.selected;
  if (!devId || state.preview) {
    box.innerHTML = `<span class="k">${t("ui.status_label")}</span><span class="v muted">${t("ui.no_device_selected")}</span>`;
    atEl.textContent = "";
    return;
  }
  if (otaBusy()) {
    box.innerHTML = `<span class="k">${t("ui.status_label")}</span><span class="v warn">${t("ui.ota_pause_query")}</span>`;
    atEl.textContent = "";
    return;
  }
  const dev = state.devices.find((d) => d.dev_id === devId);
  const connected = !!(dev && dev.connected);
  const info = sysinfoFor(devId);

  if (!info) {
    box.innerHTML = `<span class="k">${t("ui.status_label")}</span><span class="v muted">${
      connected ? t("ui.reading") : t("ui.no_sample_offline")
    }</span>`;
    atEl.textContent = "";
    return;
  }

  if (info.supported === false) {
    // 旧固件：2 秒内没有 SYS: 行。这是「不支持」，不是错误。
    box.innerHTML = `<span class="k">${t("ui.status_label")}</span><span class="v muted">${t("ui.sysinfo_unsupported")}</span>`;
    atEl.textContent = (info.at ? t("ui.sampled_at", { time: fmtClock(info.at) }) : "")
      + (connected ? "" : t("ui.disconnected_not_live"));
    return;
  }

  const d = info.display || {};
  const flags = info.flags || {};
  const notes = info.notes || {};
  const resetNote = notes.deepsleep
    ? `<span class="muted small"> · ${escapeHtml(notes.deepsleep)}</span>` : "";
  // 连接 / 运行时长 / 可用堆 / 固件版本只在状态条出现一次；这里只放
  // 状态条没有的完整字段（复位原因、NVS、设备地址、采样时间、告警）。
  const rows = [
    [t("ui.last_reset"), escapeHtml(d.reset || t("log.reset_unknown")) + resetNote, flags.deepsleep ? "warn" : ""],
    ["NVS", escapeHtml(d.nvs || t("log.reset_unknown")), flags.nvs_bad ? "bad" : ""],
    [t("ui.device_address"), escapeHtml((dev && dev.address) || "—"), ""],
  ];
  const extraNotes = [];
  if (notes.safe) extraNotes.push(`<li>${escapeHtml(notes.safe)}</li>`);
  if (notes.heap) extraNotes.push(`<li>${escapeHtml(notes.heap)}</li>`);
  box.innerHTML = rows
    .map(([k, v, cls]) => `<span class="k">${k}</span><span class="v ${cls}">${v}</span>`)
    .join("") + (extraNotes.length
      ? `<span class="k"></span><ul class="sys-notes">${extraNotes.join("")}</ul>` : "");

  const when = info.at ? t("ui.sampled_at", { time: fmtClock(info.at) }) : "";
  const stale = connected ? "" : t("ui.disconnected_not_live");
  atEl.textContent = when + stale;
}

/** WS-546：设备是否会收发 CFG:MODS（能力探测，绝不写死版本号）。
 *  未连接时返回 null 且不记结论；已有 True/False 时直接复用缓存。 */
const modsProbing = new Set();

/** WS-618：修饰键结论写回后，抽屉与摘要卡必须一起重绘。
 *  keys.js 的 keyHidText() 也按 mods_supported 决定显不显示修饰键，只重绘
 *  抽屉会让卡片继续写「Ctrl + F13」，而 apply_device() 实际一条 CFG:MODS
 *  都不发 —— 「显示 == 下发」在刷新时机上又破了。 */
function refreshModsVerdictUi() {
  if (state.editingKey !== null && typeof renderKeyDrawer === "function") {
    renderKeyDrawer();
  }
  if (typeof renderKeys === "function") renderKeys();
}

async function ensureModsCapability() {
  const devId = state.selected;
  const cfg = state.cfg;
  if (!devId || !cfg) return null;
  if (cfg.mods_supported === true || cfg.mods_supported === false) {
    return cfg.mods_supported;
  }
  if (modsProbing.has(devId)) return null;
  modsProbing.add(devId);
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/mods`, { method: "POST" });
    // 期间切了设备：结论只对那台设备有效，不能写到当前 cfg 上。
    if (state.selected !== devId || state.cfg !== cfg) return null;
    if (!r.sent) return null;              // 链路不通 = 结论未知，保持现状
    cfg.mods_supported = r.supported;
    refreshModsVerdictUi();
    return cfg.mods_supported;
  } catch (_) {
    return null;
  } finally {
    modsProbing.delete(devId);
  }
}

/** WS-550：抽屉「重新检测」。清掉后端连续超时计数（?reset=1），再探一次；
 *  新固件偶尔丢包被误判也不必等 VERSION 变化恢复。
 *  WS-618：探测期间保留原结论，且结果未定论（null）时不覆盖它 —— 否则
 *  reset 就成了向旧固件发 CFG:MODS 的窗口（见 app.api_device_mods）。 */
async function redetectModsCapability() {
  const devId = state.selected;
  const cfg = state.cfg;
  if (!devId || !cfg || modsProbing.has(devId)) return;
  modsProbing.add(devId);
  const prev = cfg.mods_supported;
  try {
    const r = await api(
      `/api/device/${encodeURIComponent(devId)}/mods?reset=1`, { method: "POST" });
    if (state.selected !== devId || state.cfg !== cfg) return;
    // 三态：只有设备明确答复才改结论；未定论保留原值（含 false）。
    if (r.supported === true || r.supported === false) {
      cfg.mods_supported = r.supported;
    } else if (r.supported === null) {
      cfg.mods_supported = prev;
    }
    refreshModsVerdictUi();
  } catch (_) {
    // 保持原结论；后端与下次开抽屉都会再探。
  } finally {
    modsProbing.delete(devId);
  }
}

/** WS-626：确认设备是否支持 CFG:ENCDIR（能力探测，绝不写死版本号）。
 *  未连接时返回 null 且不记结论；已有 True/False 时直接复用缓存（WS-550 三态）。 */
const encdirProbing = new Set();

async function ensureEncDirCapability() {
  const devId = state.selected;
  const cfg = state.cfg;
  if (!devId || !cfg) return null;
  if (cfg.encdir_supported === true || cfg.encdir_supported === false) {
    return cfg.encdir_supported;
  }
  if (encdirProbing.has(devId)) return null;
  encdirProbing.add(devId);
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/encdir`, { method: "POST" });
    if (state.selected !== devId || state.cfg !== cfg) return null;
    if (!r.sent) return null;            // 链路不通 = 结论未知，保持现状
    cfg.encdir_supported = r.supported;  // 三态 True / False / null
    // 编码器页开着就按新结论重绘（置灰 / 去提示）。
    if (typeof renderEncoderDir === "function") renderEncoderDir();
    return cfg.encdir_supported;
  } catch (_) {
    return null;
  } finally {
    encdirProbing.delete(devId);
  }
}

/** WS-672：确认设备是否支持 CFG:GESTURE（能力探测，绝不写死版本号）。
 *  未连接时返回 null 且不记结论；已有 True/False 时直接复用缓存（WS-550 三态）。 */
const gestureProbing = new Set();

async function ensureGestureCapability() {
  const devId = state.selected;
  const cfg = state.cfg;
  if (!devId || !cfg) return null;
  if (cfg.gesture_supported === true || cfg.gesture_supported === false) {
    return cfg.gesture_supported;
  }
  if (gestureProbing.has(devId)) return null;
  gestureProbing.add(devId);
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/gesture`, { method: "POST" });
    if (state.selected !== devId || state.cfg !== cfg) return null;
    if (!r.sent) return null;                    // 链路不通 = 结论未知，保持现状
    let supported = r.supported;                 // 三态 True / False / null
    // WS-679：首屏只有这一次探测，单次丢包（WS-550：不是结论）会让旧固件停在
    // null 可用态，验收「旧固件打开设备页即置灰」就不成立。这里补探一次——后端
    // 连续两次沉默才判不支持，链路断了就继续停在 null。
    if (supported === null) {
      const again = await api(`/api/device/${encodeURIComponent(devId)}/gesture`, { method: "POST" });
      if (state.selected !== devId || state.cfg !== cfg) return null;
      if (again.sent) supported = again.supported;
    }
    cfg.gesture_supported = supported;           // 结论写回（可能仍是 null）
    renderLayoutCard();                          // 置灰 / 去提示
    return cfg.gesture_supported;
  } catch (_) {
    return null;
  } finally {
    gestureProbing.delete(devId);
  }
}

/** WS-661：媒体键能力（CFG:MEDIA）。三态，和修饰键 / 方向反转同一套规则：
 *  只有设备明确回 MEDIA:1 才把下拉里的「媒体键」分组放出来；旧固件连续两次
 *  无应答才判不支持（整组隐藏 + 提示升级）；链路不通 / 单次丢包 = 未定论，
 *  保持现状、下次再探。 */
const mediaProbing = new Set();

/** 结论写回后抽屉与摘要一起重绘：分组出现/消失、媒体键摘要都要跟着变。 */
function refreshMediaVerdictUi() {
  if (state.editingKey !== null && typeof renderKeyDrawer === "function") {
    renderKeyDrawer();
  }
  if (typeof renderKeys === "function") renderKeys();
}

async function ensureMediaCapability() {
  const devId = state.selected;
  const cfg = state.cfg;
  if (!devId || !cfg) return null;
  if (cfg.media_supported === true || cfg.media_supported === false) {
    return cfg.media_supported;
  }
  if (mediaProbing.has(devId)) return null;
  mediaProbing.add(devId);
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/media`, { method: "POST" });
    if (state.selected !== devId || state.cfg !== cfg) return null;
    if (!r.sent) return null;             // 链路不通 = 结论未知，保持现状
    cfg.media_supported = r.supported;    // 三态 True / False / null
    refreshMediaVerdictUi();
    return cfg.media_supported;
  } catch (_) {
    return null;
  } finally {
    mediaProbing.delete(devId);
  }
}

/** WS-665：抽屉「重新检测」。清掉后端连续超时计数（?reset=1）再探一次，
 *  两次丢包被误判成不支持的设备不必等 VERSION 变化才能恢复媒体组。
 *  与修饰键（WS-618）同一套：探测期间保留原结论，结果未定论时不覆盖 ——
 *  否则 reset 就成了向旧固件下发媒体码的窗口。 */
async function redetectMediaCapability() {
  const devId = state.selected;
  const cfg = state.cfg;
  if (!devId || !cfg || mediaProbing.has(devId)) return;
  mediaProbing.add(devId);
  const prev = cfg.media_supported;
  try {
    const r = await api(
      `/api/device/${encodeURIComponent(devId)}/media?reset=1`, { method: "POST" });
    if (state.selected !== devId || state.cfg !== cfg) return;
    if (r.supported === true || r.supported === false) {
      cfg.media_supported = r.supported;
    } else if (r.supported === null) {
      cfg.media_supported = prev;
    }
    refreshMediaVerdictUi();
    return cfg.media_supported;
  } catch (_) {
    return null;
  } finally {
    mediaProbing.delete(devId);
  }
}

/** 向设备确认布局与「是否支持 12 键」，不阻塞页面。 */
async function probeDeviceLayout(devId) {
  if (!devId) return;
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/layout`, { method: "POST" });
    if (state.selected !== devId || !state.cfg) return;
    if (!r.sent) return;            // 设备未连接：结论未知，保持现状
    state.cfg.layout_supported = r.supported;
    if (r.layout === LAYOUT_12KEY || r.layout === LAYOUT_ENCODER) {
      state.cfg.layout = r.layout;  // 以设备为准（配网页可能刚改过）
    }
    renderKeys();
    renderEncoder();
    renderPins();
    renderDeviceMeta();
    // 布局是设备自报的，不应被算成「待下发」；只有用户已经改过其他字段时才保留差异。
    if (!state.dirty) {
      const b = bucketFor(devId);
      if (b.applied) {
        b.applied.layout = state.cfg.layout;
        b.applied.layout_supported = state.cfg.layout_supported;
      }
    }
    updatePendingUi();
    // 布局探测只更新布局（绝不置 trusted）；popover 里的「按键布局已从设备读取」
    // 依赖 layout_supported，所以重绘一次。
    renderCfgStatus();
  } catch (_) {
    /* 旧后端或链路异常：布局维持本地配置，不影响其他功能 */
  }
}

/** 设备页「按键布局」卡片的状态与说明。 */
function renderLayoutCard() {
  const enc = $("#layoutEncoder");
  const twelve = $("#layout12Key");
  const hint = $("#layoutHint");
  if (!enc || !twelve) return;
  const supported = (state.cfg || {}).layout_supported;
  const blocked = supported === false;
  // 旧固件：12 键选项直接禁用，并说明原因（而不是选了才在应用时失败）。
  twelve.disabled = blocked;
  if (blocked && is12Key()) {
    // 本地配置是 12 键但固件不支持（例如刚降级）：先按设备真实布局显示。
    state.cfg.layout = LAYOUT_ENCODER;
    enc.checked = true;
    twelve.checked = false;
    renderKeys();
    renderEncoder();
  } else {
    enc.checked = !is12Key();
    twelve.checked = is12Key();
  }
  // WS-672：双击第 10 个输入进配网。12 键布局同样有第 10 个输入，所以不按
  // 布局置灰；只有固件明确不支持（旧固件不回 GESTURE:）才禁用整行。
  // 选中态取自设备值，缺省按开（与固件 / 后端默认一致）。
  const gesture = $("#layoutGesture");
  const gestureHint = $("#gestureHint");
  if (gesture) {
    const gestureUnsupported = (state.cfg || {}).gesture_supported === false;
    gesture.disabled = gestureUnsupported;
    gesture.checked = window.ReconnectSync.gestureEnabled(state.cfg);
    if (gestureHint) {
      gestureHint.textContent = gestureUnsupported
        ? t("ui.gesture_unsupported")
        : t("ui.layout_gesture_hint");
    }
  }
  if (blocked) {
    hint.textContent = t("ui.layout_unsupported_old");
    return;
  }
  hint.textContent = is12Key()
    ? t("ui.layout_12key_hint")
    : t("ui.layout_encoder_hint");
}

function setLayout(value) {
  if (!state.cfg) return;
  state.cfg.layout = value;
  renderKeys();
  renderEncoder();
  renderPins();
  renderDeviceMeta();
  markDirty();
}

function renderDeviceMeta() {
  if (!state.cfg) return;
  const chip = state.cfg.chip || "ESP32";
  const fw = state.cfg.fw || {};
  // 概览 hero：设备名是主信息，芯片 / 固件 / 编译号合并成次行（不再重复展示）。
  // WS-740：主标题用别名（alias || name）；可用铅笔按钮改本机存档里的名字。
  const alias = typeof state.cfg.alias === "string" ? state.cfg.alias.trim() : "";
  const name = devDisplayName(state.cfg) || state.selected || "—";
  const nameEl = $("#devName");
  if (nameEl) { nameEl.textContent = name; nameEl.title = name; }
  syncAliasRenameButton();
  const subEl = $("#devSub");
  if (subEl) {
    // 别名生效时副行以 BLE 名开头，真名（排障用）始终留在设备页上。
    const parts = alias && state.cfg.name ? [state.cfg.name] : [];
    parts.push(chip);
    if (fw.version) parts.push(t("ui.fw_version_short", { version: fw.version }));
    if (fw.build) parts.push(t("ui.build_label", { build: fw.build }));
    subEl.textContent = parts.join(" · ");
    subEl.title = subEl.textContent;
  }
  const layoutEl = $("#devLayout");
  if (layoutEl) {
    layoutEl.textContent = is12Key() ? t("ui.layout_12key_name") : t("ui.layout_encoder_name");
  }
  renderLayoutCard();
  $("#sleepEnabled").checked = !!(state.cfg.sleep && state.cfg.sleep.enabled);
  $("#sleepMinutes").value = (state.cfg.sleep && state.cfg.sleep.minutes) || 5;

  // host binding status
  const bond = state.cfg.bond || { bound: false, addr: "" };
  const bondEl = $("#bondStatus");
  const clearBtn = $("#btnClearBond");
  if (bond.bound) {
    // the live NimBLE bond state now arrives on BOND_DIAG (separate
    // from BOND_STATUS), so the address stays clean. Show it next to the addr.
    const diag = bond.peer_sec === undefined ? "" :
      `<span class="muted small">${t("ui.bond_diag", {
        count: bond.peer_sec,
        state: bond.nimble_bond ? t("ui.bond_ok") : t("ui.bond_missing"),
      })}</span>`;
    bondEl.innerHTML = `<span class="dot ok"></span>${t("ui.bound_as", { addr: `<b>${escapeHtml(bond.addr || "—")}</b>` })}${diag}`;
    clearBtn.hidden = false;
    $("#bondHint").textContent = t("ui.bond_clear_hint");
  } else {
    bondEl.innerHTML = `<span class="dot warn"></span>${t("ui.unbound")}`;
    clearBtn.hidden = true;
    $("#bondHint").textContent = t("ui.bond_pair_hint");
  }

  // 引脚提示文案也来自后端规则（/api/defaults 的 pinRules），避免 JS 里再写一份
  // 与固件可能漂移的引脚限制。
  renderPinHint();
  renderSleepWake();
  // 设备页的「上次读取」状态行。
  renderReadStatus();
  // 运行状态卡片（采样请求由 selectDevice / 重连 / 刷新 / 打开设备页触发）。
  renderSysinfo();
  // WS-753：「恢复默认」的门控依赖当前草稿的 chip（未知时置灰）。
  renderResetDefaults();
}

/* ---------------- WS-740 设备别名（hero 原地重命名） ----------------
 *
 * 别名只存在本机 config.json（devices.<id>.alias），不进固件、不进动作备份；
 * BLE 名仍是 archive 里的 `name`，排障时仍能看到。改名成功后本地先回填，
 * 不等 1.2 秒轮询，侧栏 / 顶栏 / hero 立刻换名。
 */
const ALIAS_MAX_CHARS = 24;
let aliasSaving = false;

/** 输入框里的值 → 存盘用的别名（trim；纯空白 = 清空）。 */
function normalizeAlias(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}

/** 是否超过 24 个 Unicode 字符（按码点计，emoji 算 1）。 */
function aliasTooLong(alias) {
  return Array.from(alias || "").length > ALIAS_MAX_CHARS;
}

/**
 * 编辑框的按键决策：Enter 保存、Esc 取消。
 *
 * IME 组词中的 Enter（`isComposing`）属于输入法，不能当提交 —— 否则中文
 * 用户选完词就把半截拼音存成了设备名。
 */
function aliasKeyAction(e) {
  // keyCode 229 是「这次按键来自 IME」的老式信号：部分浏览器组词确认时
  // isComposing 已经翻回 false，只靠它会漏判。
  if (!e || e.isComposing || e.keyCode === 229) return "";
  if (e.key === "Enter") return "save";
  if (e.key === "Escape") return "cancel";
  return "";
}

/** 铅笔只在「有当前设备且不在编辑态」时显示；编辑态中不能让轮询重绘放回来。 */
function syncAliasRenameButton() {
  const rename = $("#btnRenameDevice");
  // WS-763：编辑器节点可能不存在（裁剪过的页面 / 测试桩），读 .hidden 会抛错
  // 并把 renderDeviceMeta() 整段带崩；缺失按「没在编辑」处理。
  const editor = $("#devAliasEditor");
  if (rename) rename.hidden = !state.selected || !!(editor && !editor.hidden);
}

/** 打开编辑态：填当前别名，聚焦并全选（可以直接输入覆盖）。 */
function openAliasEditor() {
  if (!state.cfg || !state.selected) return;
  aliasSaving = false;
  $("#devAliasEditor").hidden = false;
  $("#devAliasHint").hidden = false;
  $("#devAliasError").hidden = true;
  $("#devAliasError").textContent = "";
  $("#btnRenameDevice").hidden = true;
  const input = $("#devAliasInput");
  input.disabled = false;
  input.value = state.cfg.alias || "";
  input.focus();
  if (typeof input.select === "function") input.select();
}

/** 退出编辑态（取消 / 成功 / 切设备都走这里，输入丢弃）。 */
function closeAliasEditor() {
  aliasSaving = false;
  const editor = $("#devAliasEditor");
  if (editor) editor.hidden = true;
  const hint = $("#devAliasHint");
  if (hint) hint.hidden = true;
  const error = $("#devAliasError");
  if (error) { error.hidden = true; error.textContent = ""; }
  const input = $("#devAliasInput");
  if (input) {
    input.disabled = false;
    input.value = "";
  }
  const rename = $("#btnRenameDevice");
  if (rename) syncAliasRenameButton();
  const save = $("#btnAliasSave");
  if (save) save.disabled = false;
  const cancel = $("#btnAliasCancel");
  if (cancel) cancel.disabled = false;
}

/** 保存中禁用输入与两个按钮，避免重复提交 / 半途改值。 */
function setAliasBusy(busy) {
  aliasSaving = busy;
  ["#devAliasInput", "#btnAliasSave", "#btnAliasCancel"].forEach((sel) => {
    const el = $(sel);
    if (el) el.disabled = busy;
  });
}

/**
 * 把新别名写回**指定设备**的本地状态，并按需重绘。
 *
 * WS-744：`devId` 必须是提交时的那台设备，不能读 `state.selected` —— 请求
 * 往返的 1.2 s 里用户可能已经切到另一台。切走时只更新该设备的缓存与侧栏行，
 * 不碰当前设备的 hero / 顶栏，否则会把 B 显示成 A 的新名字。
 */
function applyAlias(devId, alias) {
  if (!devId) return;
  const bucket = bucketFor(devId);
  if (bucket.cfg) bucket.cfg.alias = alias;
  const row = state.devices.find((d) => d.dev_id === devId);
  if (row) row.alias = alias;
  if (state.selected === devId && state.cfg) state.cfg.alias = alias;
  renderDevices();
  syncLogDeviceUi();
  if (state.selected !== devId) return;
  renderTopbar(selectedDevice(), state.lastStatus || {});
  renderDeviceMeta();
  renderOta();
  renderUpdateFw();
}

async function saveAlias() {
  if (aliasSaving || !state.cfg || !state.selected) return;
  // 提交这一刻的目标设备：请求返回时 state.selected 可能已经变了。
  const devId = state.selected;
  const alias = normalizeAlias($("#devAliasInput").value);
  const errorEl = $("#devAliasError");
  if (aliasTooLong(alias)) {
    errorEl.textContent = t("ui.alias_too_long", { limit: ALIAS_MAX_CHARS });
    errorEl.hidden = false;
    return;
  }
  errorEl.hidden = true;
  errorEl.textContent = "";
  setAliasBusy(true);
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/alias`, {
      method: "POST",
      body: JSON.stringify({ alias }),
    });
    if (!r || !r.ok) throw new Error((r && r.error) || t("error.alias_save_failed"));
    const saved = typeof r.alias === "string" ? r.alias : alias;
    applyAlias(devId, saved);
    if (state.selected !== devId) {
      // 已切到另一台：A 已写盘、侧栏行已更新，但界面上的编辑态属于 B，
      // 不能关掉、不能弹「已重命名为 A 的新名字」。
      return;
    }
    closeAliasEditor();
    toast(saved ? t("ui.alias_renamed", { name: saved }) : t("ui.alias_cleared"), "ok");
  } catch (e) {
    // 写盘失败：保留编辑态与用户输入，只把原因写出来，不弹成功提示。
    if (state.selected !== devId) {
      // 目标已不是当前设备，错误行属于 B，不能把 A 的失败写进去。
      toast(String((e && e.message) || e), "bad");
      return;
    }
    errorEl.textContent = String((e && e.message) || e);
    errorEl.hidden = false;
    setAliasBusy(false);
  }
}

function renderPins() {
  const box = $("#pinGrid");
  box.innerHTML = "";
  if (!state.cfg) return;
  // 旧 config.json 可能缺项 / 是 null / 甚至不是数组：照原样渲染，由校验标红，
  // 不在这里替用户补默认值。
  const pins = Array.isArray(state.cfg.pins) ? state.cfg.pins : [];
  for (let i = 0; i < PIN_COUNT; i++) {
    const wrap = document.createElement("label");
    wrap.className = "pin";
    const name = document.createElement("span");
    name.textContent = t("ui.input_button_n_js", { n: i + 1 });
    const input = document.createElement("input");
    input.type = "number";
    input.min = "0";
    input.max = "39";
    input.value = pins[i] === null || pins[i] === undefined ? "" : pins[i];
    input.dataset.pinIndex = String(i);
    input.oninput = () => {
      const raw = input.value.trim();
      state.cfg.pins = Array.isArray(state.cfg.pins) ? state.cfg.pins : [];
      // 空串就是「空」，不能像以前那样写 parseInt("") = NaN —— JSON.stringify
      // 会把 NaN 变成 null，旧后端在 int(None) 上直接 500。
      state.cfg.pins[i] = raw === "" ? null
        : (Number.isFinite(Number(raw)) ? Number(raw) : raw);
      markDirty();
      schedulePinValidation();
    };
    // 失焦立刻校验，不必等防抖计时器。
    input.onblur = () => validatePins();
    const err = document.createElement("small");
    err.className = "pin-error";
    err.setAttribute("aria-live", "polite");
    err.hidden = true;
    wrap.append(name, input, err);
    box.appendChild(wrap);
  }
  // 12 键布局下第 10–12 键固定在原编码器三脚上，只读展示。
  renderFixedPins();
  // 每次重绘都先清掉上一轮的结论，再按当前值重算，避免旧红框挂在新值上。
  applyPinErrors([]);
  validatePins();
}

/** 12 键布局的三行只读引脚（第 10–12 键 = 原编码器 SW / CLK / DT）。 */
function renderFixedPins() {
  const box = $("#pinGrid");
  if (!box) return;
  $$(".pin-fixed", box).forEach((el) => el.remove());
  if (!is12Key()) return;
  const ext = (state.pinRules && state.pinRules.extended) || null;
  const values = ext || ["?", "?", "?"];
  values.forEach((pin, i) => {
    const idx = 9 + i;
    const wrap = document.createElement("div");
    wrap.className = "pin pin-fixed";
    const name = document.createElement("span");
    name.textContent = t("ui.fixed_key", { n: idx + 1 });
    const val = document.createElement("span");
    val.className = "mono";
    val.textContent = `GPIO ${pin}`;
    wrap.append(name, val);
    box.appendChild(wrap);
  });
}

/** 防抖：停止输入 300 ms 后校验整张引脚表。 */
function schedulePinValidation() {
  clearTimeout(state.pinValidateTimer);
  state.pinValidateTimer = setTimeout(() => {
    state.pinValidateTimer = null;
    validatePins();
  }, PIN_VALIDATE_DEBOUNCE_MS);
}

/**
 * 向只读接口要逐行错误并渲染。
 *
 * 规则来自后端：把 chip 和 9 个原始值原样传过去，服务端用 validate_pins()
 * 判定。返回 [{index, code, message}]，空数组 = 全部合法。
 */
async function validatePins() {
  clearTimeout(state.pinValidateTimer);
  state.pinValidateTimer = null;
  if (!state.cfg) {
    applyPinErrors([]);
    return [];
  }
  const pins = Array.isArray(state.cfg.pins) ? state.cfg.pins : [];
  const tokens = [];
  for (let i = 0; i < PIN_COUNT; i++) {
    const v = pins[i];
    tokens.push(v === null || v === undefined ? "" : String(v));
  }
  const seq = ++state.pinValidateSeq;
  const fwVersion = (state.cfg.fw && state.cfg.fw.version) || "";
  const query = `?chip=${encodeURIComponent(state.cfg.chip || "ESP32")}`
    + `&layout=${layoutOf()}`
    + `&pins=${encodeURIComponent(tokens.join(","))}`
    + `&fw=${encodeURIComponent(fwVersion)}`;
  let errors;
  try {
    const r = await api("/api/defaults" + query);
    errors = Array.isArray(r.pinErrors) ? r.pinErrors : [];
    if (r.pinRules) {
      state.pinRules = r.pinRules;
      renderPinHint();
      renderFixedPins();   // keep the fixed rows in sync with the rule
    }
    // WS-542: the wake-capability line comes from the same backend call; the
    // rule itself lives in app.wake_inputs(), the JS only formats it. A stale
    // response (seq moved on) must not repaint it with older pins.
    if (seq === state.pinValidateSeq) {
      state.wakeInputs = r.wakeInputs || null;
      state.wakeSupported = r.wakeSupported !== false;
      renderSleepWake();
    }
  } catch (_) {
    // 上位机后端暂时取不到：保留上一次结论，绝不假装全部合法。
    return state.pinErrors || [];
  }
  if (seq !== state.pinValidateSeq) return state.pinErrors || [];  // 有更新的请求
  applyPinErrors(errors);
  return errors;
}

/** 把错误列表画到对应行：红边 + 输入框下方红字 + 标题旁计数。 */
function applyPinErrors(errors) {
  state.pinErrors = Array.isArray(errors) ? errors : [];
  const byIndex = {};
  state.pinErrors.forEach((e) => {
    if (e && typeof e.index === "number") byIndex[e.index] = e.message || "";
  });
  $$("#pinGrid .pin").forEach((row, i) => {
    const msg = byIndex[i] || "";
    const input = row.querySelector("input");
    const slot = row.querySelector(".pin-error");
    row.classList.toggle("bad", !!msg);
    if (slot) {
      slot.textContent = msg;
      slot.hidden = !msg;
    }
    if (input) {
      if (msg) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    }
  });
  renderPinErrorCount();
}

/** 引脚卡片下方的说明文字：来自后端 pinRules，和 validate_pins 同一份规则。 */
function renderPinHint() {
  const el = $("#pinHint");
  if (el && state.pinRules) el.textContent = state.pinRules.hint || "";
}

/**
 * 休眠卡里的只读「可唤醒输入：…」行（WS-542）。
 *
 * 谁能唤醒由后端 wake_inputs() 决定（芯片 + 当前布局 + 当前引脚），JS 只负责
 * 把输入号排成「按键 1–9」这种区间文案。固件 < 1.3.9 不显示：那时的固件只有
 * 编码器按压一条 ext0 唤醒源，承诺不了这一行。
 *
 * WS-707：「现在休眠…」按钮与确认框读的是同一份 sleepWakeData()，所以按钮
 * 的可用性与 `#sleepWake` 的承诺不会各说一套。
 */
function renderSleepWake() {
  const el = $("#sleepWake");
  const data = sleepWakeData();
  if (el) {
    if (!data) {
      el.hidden = true;
      el.textContent = "";
    } else {
      let text = t("ui.sleep_wake_line", { list: formatWakeList(data.wake) });
      if (data.allLow.length) {
        text += t("ui.list_separator")
          + t("ui.sleep_wake_all_low", { list: formatWakeList(data.allLow) });
      }
      if (data.blocked.length) {
        text += t("ui.list_separator")
          + t("ui.sleep_wake_blocked", { list: formatWakeList(data.blocked) });
      }
      el.textContent = text;
      el.hidden = false;
    }
  }
  renderSleepNow();
}

/* ---------------- WS-707：「现在休眠…」 ---------------- */

/** 手动休眠从固件 1.3.15 起支持（CMD:SLEEPNOW + SLEEP: 回包）。 */
const SLEEP_MIN_VERSION = "1.3.15";

/** 固件版本 >= min；读不到版本一律 false（不拿一台没读到的设备冒险）。 */
function fwAtLeast(version, min) {
  const have = fwVersionRank(version);
  const want = fwVersionRank(min);
  if (!have || !want) return false;
  for (let i = 0; i < 4; i++) {
    if (have[i] !== want[i]) return have[i] > want[i];
  }
  return true;
}

/**
 * 版本 → [major, minor, patch, isFinal]，与 host/online_update.version_tuple
 * 同一套规则（预发布低于同号正式版，`+` 之后的构建元数据不参与比较）。
 *
 * 数字段复用生产解析器 OtaCompat.parseVersionTriplet —— 不在这里再写一份
 * 「怎么从 `v1.3.15-rc1` 里抠数字」；只补它不管的「是不是正式版」这一位，
 * 否则 `1.3.15-dev` 会在前端被当成 1.3.15（后端判不支持，按钮却亮着）。
 */
function fwVersionRank(version) {
  const nums = window.OtaCompat.parseVersionTriplet(version);
  if (!nums) return null;
  const text = String(version == null ? "" : version).trim().replace(/^[vV]/, "");
  const core = text.split("+")[0];
  return [nums[0], nums[1], nums[2], core.indexOf("-") >= 0 ? 0 : 1];
}

/**
 * 休眠卡那份「可唤醒输入」数据：唯一来源，`#sleepWake`、按钮门控与确认框
 * 共用。返回 null 表示还承诺不了（没有存档 / 没有探测结果 / 旧固件 < 1.3.9）。
 */
function sleepWakeData() {
  const info = state.wakeInputs;
  if (!state.cfg || !info || !state.wakeSupported) return null;
  const noWake = info.no_wake || [];
  return {
    wake: (info.wake || []).slice(),
    // ext1-all-low：经典 ESP32 上「一起按住」才能唤醒的那一档。
    allLow: noWake.filter((x) => x && x.reason === "ext1-all-low").map((x) => x.index),
    blocked: noWake.filter((x) => x && x.reason !== "ext1-all-low").map((x) => x.index),
  };
}

/**
 * 「现在休眠…」能不能点；不能点时返回 i18n key 作原因。
 *
 * 顺序即优先级：先说「连不上」，再说「固件不够新」，然后「不知道该唤醒哪些
 * 键」（未信任存档 / 有未下发改动），最后才是「一颗可唤醒的键都没有」。
 * 前一条不成立时后一条的提示只会误导。
 */
function sleepNowGate() {
  if (!state.selected || !state.cfg) {
    return { ok: false, reason: "ui.sleep_gate_offline" };
  }
  // WS-732：配网中设备收不到 CMD:SLEEPNOW。这一条排在「未连接」之前，原因
  // 才说得准（设备不是没上电，是在配网）。
  if (portalBlocked(state.selected)) {
    return { ok: false, reason: "ui.portal_action_title" };
  }
  if (!state.selectedConnected) return { ok: false, reason: "ui.sleep_gate_offline" };
  if (otaBusy()) return { ok: false, reason: "ui.locked_ota" };
  const version = ((state.cfg.fw || {}).version) || "";
  if (!fwAtLeast(version, SLEEP_MIN_VERSION)) {
    return { ok: false, reason: "ui.sleep_gate_version" };
  }
  // 本机没有这台设备的存档时，引脚只是默认值：算出来的「可唤醒输入」不是
  // 设备上真正跑的那一份，拿它去确认框等于骗人。
  if (cfgStatusView().state === window.CfgStatus.STATES.UNTRUSTED) {
    return { ok: false, reason: "ui.sleep_gate_untrusted" };
  }
  if (collectPending().length) {
    return { ok: false, reason: "ui.sleep_gate_pending" };
  }
  const data = sleepWakeData();
  if (!data || !data.wake.length) {
    return { ok: false, reason: "ui.sleep_gate_no_wake" };
  }
  return { ok: true, reason: "" };
}

/** 重绘按钮与置灰原因。OTA / 连接 / 存档 / 待下发任何一项变了都要调一次。 */
function renderSleepNow() {
  const btn = $("#btnSleepNow");
  if (!btn) return;
  const gate = sleepNowGate();
  btn.disabled = !gate.ok;
  btn.title = gate.ok ? "" : t(gate.reason);
  const note = $("#sleepBlocked");
  if (note) {
    note.hidden = gate.ok;
    note.textContent = gate.ok ? "" : t(gate.reason);
  }
}

/**
 * 确认框正文：与 `#sleepWake` 同一份数据、同一个 formatWakeList()，所以两处
 * 的输入名单逐字一致。不做「按一下就叫醒并发键」的承诺——唤醒那一次按键会
 * 被复位与启动吃掉。
 */
function sleepConfirmText() {
  const data = sleepWakeData() || { wake: [], allLow: [], blocked: [] };
  let text = t("ui.sleep_confirm", { list: formatWakeList(data.wake) });
  if (data.allLow.length) {
    text += t("ui.sleep_confirm_all_low", { list: formatWakeList(data.allLow) });
  }
  // 12 键布局下的第 10–12 键（以及任何非 RTC 键）按了也不会醒。确认框必须
  // 点名，不能只写「只有 1–4 能叫醒」让人去猜——猜错就只能拔插 USB。与
  // `#sleepWake` 共用同一份 data.blocked 与同一个 formatWakeList()。
  if (data.blocked.length) {
    text += t("ui.sleep_confirm_blocked", { list: formatWakeList(data.blocked) });
  }
  return text;
}

/**
 * 点「现在休眠…」：确认 → POST /api/device/<id>/sleep → 按三种结果提示。
 *
 * timeout 不是错误：设备先回 SLEEP:ok 再睡，250 ms 的回包窗口里丢一条消息
 * 很正常，真正的判据是「BLE 是否断开」与「唤醒后上次复位=8」。
 */
async function requestSleepNow() {
  if (!state.selected) return;
  const gate = sleepNowGate();
  if (!gate.ok) {
    toast(t(gate.reason), "bad");
    return;
  }
  if (!window.confirm(sleepConfirmText())) return;
  const devId = state.selected;
  const wakeText = formatWakeList((sleepWakeData() || { wake: [] }).wake);
  const btn = $("#btnSleepNow");
  if (btn) btn.disabled = true;
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/sleep`, { method: "POST" });
    if (state.selected !== devId) return;
    if (r.result === "ok") {
      toast(t("ui.sleep_ok", { list: wakeText }), "ok");
    } else if (r.result === "no_wake") {
      toast(t("ui.sleep_no_wake"));
    } else if (r.result === "timeout") {
      toast(t("ui.sleep_timeout"));
    } else {
      // 后端还会返回 disconnected（HTTP 200 + ok:false，api() 不抛错，catch
      // 也进不来）。没有这一支，用户点完确认框界面一点反应都没有。
      toast(t("ui.cmd_not_sent_offline"), "bad");
    }
  } catch (e) {
    toast(e.message || String(e), "bad");
  } finally {
    // 结果回来时连接、版本或存档可能已经变了，按当前事实重算一次。
    renderSleepNow();
  }
}

/** [0,1,2,3,5,9] -> 「按键 1–4、6；第 10 键」的区间文案（输入号为 0 基）。 */
function formatWakeList(indices) {
  const list = (indices || [])
    .filter((i) => Number.isInteger(i) && i >= 0)
    .sort((a, b) => a - b);
  if (!list.length) return t("ui.sleep_wake_none");
  const twelve = is12Key();
  const parts = [];
  let start = null;
  let prev = null;
  const flush = () => {
    if (start !== null) parts.push(wakePiece(start, prev, twelve));
    start = null;
  };
  list.forEach((i) => {
    if (start === null) {
      start = i;
      prev = i;
      return;
    }
    // 0–8 与 9+ 是两套命名空间（按键 N / 编码器按压、第 N 键）：跨过 8→9
    // 必须另起一段，否则 [6,7,8,9] 会被合并成「按键 7–10」这种不存在的叫法。
    if ((i >= 9) !== (prev >= 9)) {
      flush();
      start = i;
      prev = i;
      return;
    }
    if (i === prev + 1) {
      prev = i;
      return;
    }
    flush();
    start = i;
    prev = i;
  });
  flush();
  return parts.join(t("ui.list_comma"));
}

/** 一个输入区间/单点：0–8 叫「按键 N」，9 起按布局叫「编码器按压」或「第 N 键」。 */
function wakePiece(a, b, twelve) {
  if (a === b) {
    if (a < 9) return t("ui.input_button_n_js", { n: a + 1 });
    if (a === 9 && !twelve) return t("ui.input_encoder_press");
    return t("ui.sleep_wake_key_n", { n: a + 1 });
  }
  if (a < 9) return t("ui.sleep_wake_range", { from: a + 1, to: b + 1 });
  return t("ui.sleep_wake_key_range", { from: a + 1, to: b + 1 });
}

function renderPinErrorCount() {
  const el = $("#pinErrorCount");
  if (!el) return;
  const n = state.pinErrors.length;
  el.textContent = n ? t("ui.pin_errors", { count: n }) : "";
  el.hidden = !n;
}

/** 滚动并聚焦第一处错误行（非平滑滚动，避免长时间动画）。 */
function focusFirstPinError(errors) {
  const first = (errors || [])[0];
  if (!first) return;
  // 引脚块默认收起：先展开，否则 scrollIntoView 看不到目标。
  const block = $("#pinsBlock");
  if (block && !block.open) block.open = true;
  const row = $$("#pinGrid .pin")[first.index];
  if (!row) return;
  row.scrollIntoView({ block: "center" });
  const input = row.querySelector("input");
  if (input) input.focus();
}

/* ---------------- desktop shell ---------------- */

async function refreshDesktop() {
  try {
    state.desktop = await api("/api/desktop");
    renderDesktop();
  } catch (_) {
    /* 旧版后端或未就绪：静默忽略 */
  }
}

function renderDesktop() {
  const d = state.desktop;
  if (!d) return;
  const badge = $("#desktopMode");
  badge.textContent = d.frozen ? t("ui.mode_frozen") : d.desktop_mode ? t("ui.mode_tray") : t("ui.mode_source");

  const auto = d.autostart || {};
  const isWindows = String(d.platform || "").startsWith("win");
  const toggle = $("#autostartToggle");
  toggle.checked = !!auto.enabled;
  toggle.disabled = !auto.supported;
  // 以管理员身份运行：只有 Windows 能用（计划任务 + 最高权限）。
  const adminToggle = $("#adminAutostartToggle");
  adminToggle.checked = !!auto.admin;
  // 未开自启动时禁用它：勾上会顺手把开机自启动打开，用户未必想要。
  adminToggle.disabled = !auto.admin_supported || !auto.enabled;
  // .row 是 display:flex（作者样式），[hidden] 的 display:none 会被覆盖，
  // 必须直接改 style.display。
  $("#adminAutostartRow").style.display = auto.admin_supported ? "" : "none";
  // 提权重启靠 ShellExecuteW("runas")，同样只有 Windows 有。
  $("#btnRestartAdmin").hidden = !isWindows;
  $("#minimizedToggle").checked = !!d.start_minimized;
  // close_button_behavior: "minimize" (default) → checked, "exit" → unchecked
  $("#closeMinimizeToggle").checked = (d.close_button_behavior || "minimize") === "minimize";
  // WS-702: 掉线通知只在托盘可用时有意义（浏览器模式 / 托盘不可用整块隐藏）。
  // 这个 div 没有 .row，UA 的 [hidden]{display:none} 生效，所以必须改 hidden
  // 本身：只清掉 style.display 不会让 hidden 属性失效（WS-706）。
  $("#notifyDisconnectBlock").hidden = !d.tray_active;
  // 旧 config.json 没有这个字段 → 默认开。
  $("#notifyDisconnectToggle").checked = d.notify_on_disconnect !== false;
  $("#btnQuitHost").hidden = !d.desktop_mode;
  // Show "显示窗口" only when the native window exists but is hidden
  // (minimize-to-tray with no tray available — recovery path).
  $("#btnShowWindow").hidden = !(d.desktop_mode && d.window_hidden);

  const bits = [];
  if (d.tray_active) bits.push(t("ui.tray_hint_ok"));
  else if (d.desktop_mode) {
    if (d.window_hidden) bits.push(t("ui.tray_hint_hidden"));
    else bits.push(t("ui.tray_hint_background"));
  }
  else bits.push(t("ui.tray_hint_source"));
  if (auto.supported) {
    bits.push(t("ui.autostart_state", {
      state: auto.enabled ? t("ui.autostart_on") : t("ui.autostart_off"),
      method: auto.method,
    }));
  } else {
    bits.push(t("ui.autostart_unavailable"));
  }
  if (auto.error) bits.push(auto.error);
  // auto.admin：自启动条目是不是「计划任务（最高权限）」。
  // auto.is_admin：当前这个进程本身有没有提权。两者互相独立。
  if (auto.admin) bits.push(t("ui.autostart_admin_task"));
  if (isWindows && !auto.is_admin) {
    bits.push(t("ui.autostart_not_elevated"));
  }
  if (auto.admin_error) bits.push(auto.admin_error);
  const desktopError = (d.error || "").replace(/^(托盘不可用：|Tray unavailable: )/, "");
  if (desktopError && !bits.includes(desktopError)) bits.push(desktopError);
  $("#desktopHint").textContent = bits.join(t("ui.list_separator")) + t("ui.sentence_end");
  if (auto.detail) $("#desktopHint").title = auto.detail;
}

async function updateDesktop(patch) {
  const res = await fetch("/api/desktop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || t("error.setting_failed"));
  state.desktop = data;
  renderDesktop();
  return data;
}

/* ---------------- dirty / save ---------------- */

function markDirty() {
  setDirty(true);
  armPendingSave();
}

/** 取消挂起的自动保存（读取设备配置时必须先停掉，否则旧副本会写回服务端）。 */
function cancelPendingSave() {
  if (state.saveTimer) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }
}

/** 重新挂起自动保存。把编辑时的设备与配置快照带进闭包，切换设备不会串档。 */
function armPendingSave() {
  cancelPendingSave();
  const devId = state.selected;
  const cfg = state.cfg;
  if (!devId || !cfg) return;
  state.saveTimer = setTimeout(() => saveConfigFor(devId, cfg), 500);
}

function setDirty(dirty) {
  state.dirty = !!dirty;
  updatePendingUi();
}

async function saveConfigFor(devId, cfg) {
  if (!devId || !cfg) return false;
  try {
    await api(`/api/config/${encodeURIComponent(devId)}`, {
      method: "POST",
      body: JSON.stringify(cfg),
    });
    return true;
  } catch (e) {
    toast(t("ui.save_failed") + e.message, "bad");
    return false;
  }
}

async function applyConfig() {
  if (otaBusy()) {
    toast(t("ui.locked_ota"), "bad");
    return;
  }
  if (portalBlocked()) {
    // WS-732：配网中一条 CFG: 都发不出去，先别把「待下发」清掉。
    toast(t("ui.portal_action_title"), "bad");
    return;
  }
  if (!state.selected) {
    toast(t("ui.no_device_preview"), "bad");
    return;
  }
  // 固定本次下发的设备与配置快照：等待期间用户切换设备时不要把结果记到别的桶。
  const devId = state.selected;
  const cfg = state.cfg;
  // 先校验。有错误就一条 CFG: 都不发，直接把用户带到第一处错误行。
  // 顺序放在「未连接设备」之后：预览/离线仍只提示未连接，不叠加两套 toast。
  const pinErrors = await validatePins();
  if (state.selected !== devId) return;
  if (pinErrors.length) {
    toast(t("ui.pin_error_count", { count: pinErrors.length }), "bad");
    focusFirstPinError(pinErrors);
    return;
  }
  // WS-512：本机没有这台设备的存档，界面里就是默认值。下发会覆盖设备当前的
  // 引脚 / 键码 / 编码器模式 / 休眠，所以先确认一次；取消时一条 CFG: 都不发
  // （在 saveConfigFor / /api/apply 之前 return）。
  if (cfg.trusted === false && !state.sessionRead[devId]) {
    // 一句话模板（含换行），不要用两句拼接：英文两句之间要有空格，中文不需要。
    const go = window.confirm(t("ui.untrusted_confirm"));
    if (!go) return;
  }
  await saveConfigFor(devId, cfg);
  try {
    const r = await api(`/api/apply/${encodeURIComponent(devId)}`, { method: "POST" });
    if (state.selected !== devId) return;

    // 旧固件收到 12 键配置时后端直接拒绝 —— 明确告诉用户原因，
    // 不要落到下面的「设备未连接？」兜底文案里假装失败得莫名其妙。
    if (!r.ok && r.error && !r.items) {
      toast(r.error, "bad");
      return;
    }

    // New contract: per-item readback results.
    if (r.items && r.items.length) {
      const allOk = r.ok && r.items.every((i) => i.status === "ok");
      if (allOk) {
        // WS-512：全部字段回读生效 = 本机存档就是设备现状，提示条可以收起了。
        cfg.trusted = true;
        state.sessionRead[devId] = true;
        renderCfgStatus();
      }
      recordApply(r.items, allOk);
      if (allOk) {
        toast(t("ui.config_applied"), "ok");
      } else {
        toast(t("ui.config_partly_applied"), "bad");
      }
      return;
    }

    // Legacy fallback (old backend that only returns {ok, results}).
    if (r.ok) {
      recordApply([], true);
      toast(t("ui.config_applied_count", { count: r.results.filter((x) => x.sent).length }), "ok");
    } else {
      toast(t("ui.apply_failed_offline"), "bad");
    }
  } catch (e) {
    toast(e.message, "bad");
  }
}

/* ---------------- apply results overlay ---------------- */

/** 记录一次下发结果：全部生效写「上次下发」常驻行，失败项保留浮层。 */
function recordApply(items, allOk) {
  if (!state.selected) return;
  const b = bucketFor(state.selected);
  const failed = (items || []).filter((i) => i.status !== "ok").length;
  b.lastApply = { at: Math.floor(Date.now() / 1000), failed: allOk ? 0 : Math.max(1, failed) };
  if (allOk) {
    b.applied = snapshotCfg(state.cfg);
    b.lastResult = null;
    b.importedPending = false;
    // WS-561：全部生效后本机就是设备现状，重连提示（琥珀点 + 设备页文案）清除。
    if (state.selected) delete state.reconnectDirty[state.selected];
    renderReadStatus();
    clearApplyResults();
  } else {
    b.lastResult = items;
    renderApplyResults(items);
  }
  updatePendingUi();
}

function clearFieldHighlights() {
  $$(".field-highlight").forEach((el) => el.classList.remove("field-highlight"));
}

function clearApplyResults() {
  const existing = $("#applyResults");
  if (existing) existing.remove();
  clearFieldHighlights();
}

// 浮层固定定位，top 跟随顶部栏的实际底边：窄窗口下顶部栏会换行变高，
// 所以每次尺寸变化都重新测量，而不是写死一个数值。
function positionApplyResults() {
  const el = $("#applyResults");
  if (!el) return;
  const bar = $(".topbar");
  el.style.top = bar ? Math.round(bar.getBoundingClientRect().bottom + 8) + "px" : "16px";
}

function renderApplyResults(items) {
  // 重复应用配置时先清掉上一份，避免浮层叠加。
  clearApplyResults();

  const allOk = items.every((item) => item.status === "ok");

  const container = document.createElement("div");
  container.id = "applyResults";
  container.className = "apply-results";
  container.setAttribute("role", "status");
  container.setAttribute("aria-live", "polite");

  const head = document.createElement("div");
  head.className = "apply-results-head";
  const title = document.createElement("span");
  title.textContent = allOk ? t("ui.result_all_ok") : t("ui.result_partial");
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "apply-results-close";
  closeBtn.textContent = "×";
  closeBtn.title = t("ui.close_esc");
  closeBtn.setAttribute("aria-label", t("ui.close_result"));
  closeBtn.onclick = clearApplyResults;
  head.appendChild(title);
  head.appendChild(closeBtn);
  container.appendChild(head);

  items.forEach((item) => {
    const row = document.createElement("div");
    row.className = "apply-result-row " + item.status;

    let statusText;
    switch (item.status) {
      case "ok":
        statusText = t("ui.effective");
        break;
      case "rejected":
        statusText = t("ui.result_rejected", { reason: item.reason });
        break;
      case "unconfirmed":
        statusText = t("ui.result_unconfirmed", { reason: item.reason });
        break;
      case "unverified":
        statusText = item.reason;
        break;
      default:
        statusText = item.status;
    }

    const actionBtn = (item.status !== "ok")
      ? `<button class="btn sm secondary accept-device-value" onclick="acceptDeviceValue('${item.field}')">${t("ui.accept_device_value")}</button>`
      : "";

    row.innerHTML = `
      <span class="result-label">${escapeHtml(item.label)}</span>
      <span class="result-status">${escapeHtml(statusText)}</span>
      <span class="result-action">${actionBtn}</span>`;
    container.appendChild(row);
  });

  // 浮层挂在 body 上并脱离文档流，不占用顶部栏的布局空间。
  document.body.appendChild(container);
  positionApplyResults();
  // 动态生成的「以设备为准」按钮也要服从 OTA 锁。
  applyOtaLock();

  // Highlight the form fields whose value was rejected.
  items.forEach((item) => {
    if (item.status === "rejected") highlightFormField(item.field);
  });
}

function highlightFormField(field) {
  switch (field) {
    case "pins":
      $$(".pin").forEach((el) => el.classList.add("field-highlight"));
      break;
    case "keys":
      $$(".keycard").forEach((el) => el.classList.add("field-highlight"));
      break;
    case "enc":
      $("#encoderModes").classList.add("field-highlight");
      break;
    case "encdir":
      // WS-629：方向被设备拒绝时高亮方向胶囊，与浮层里的 encdir 行一致。
      $("#encoderDirSegments").classList.add("field-highlight");
      break;
    case "sleep":
      $("#sleepEnabled").classList.add("field-highlight");
      break;
    case "tz":
      // No direct tz control in the UI; the hint text stays as-is.
      break;
  }
}

/* ---------------- 读取设备配置 ---------------- */

// 设备回报的配置分组（与服务端 app.py 的 _CFG_READ_FIELDS 一致）。
// 这四组全部回来才算一次完整的回读；缺任何一组都按「设备未回报」处理。
const READ_FIELDS = ["pins", "keys", "enc", "sleep"];
// 存函数而不是译文：切换语言后这些标签要跟着变（模块加载时求值会冻结）。
const READ_FIELD_LABELS = {
  pins: () => t("ui.group_pins"),
  keys: () => t("ui.group_keys"),
  enc: () => t("ui.group_enc"),
  sleep: () => t("ui.group_sleep"),
};

/** 回读结果里设备回报了几组配置。 */
function readFieldCount(fields) {
  const f = fields || {};
  return READ_FIELDS.filter((k) => f[k]).length;
}

/**
 * 读取设备配置：发 CMD:GET_CFG，等设备把配置回报回来。
 *
 * 两个入口（「读取设备配置」与结果浮层里的「以设备为准」）都走这里，
 * 都会用设备回报的值整体覆盖 state.cfg，所以：
 *
 * - OTA 进行中直接拒绝（applyOtaLock 之外的第二道保险）。
 * - state.dirty 时先确认：取消则不发送任何命令，表单保持原样。
 * - 请求期间用户切到别的设备 → 丢弃这次结果（多设备）。
 * - 设备没回报完整配置 → 不改表单，也不改服务端配置，只提示失败。
 */
async function readDeviceConfig(devId) {
  if (!devId) return null;
  if (otaBusy()) {
    toast(t("ui.cmd_locked_ota"), "bad");
    return null;
  }
  if (portalBlocked(devId)) {
    // WS-732：配网中读回来的只会是超时，不要用它覆盖本机存档。
    toast(t("ui.portal_action_title"), "bad");
    return null;
  }
  if (state.dirty) {
    if (!window.confirm(t("ui.unsent_confirm"))) return null;
  }
  // 挂起的自动保存必须先停掉：它会把前端旧副本写回服务端，把刚读回来的
  // 设备真值覆盖掉。
  const wasDirty = state.dirty;
  cancelPendingSave();
  try {
    const r = await api(`/api/device/${encodeURIComponent(devId)}/refresh`, { method: "POST" });
    // 多设备：请求期间用户切到了另一台 → 这次结果作废。
    if (state.selected !== devId) return null;
    state.readStatus[devId] = { at: r.at, fields: r.fields || {}, ok: !!r.ok };
    renderReadStatus();
    // WS-512：读失败 / 只回部分字段时状态不变，但 popover 里可能要写「缺少 xx」。
    renderCfgStatus();
    if (!r.ok) {
      // 表单与本地配置都不动，但用户原本的修改仍要能存下去。
      if (wasDirty) armPendingSave();
      toast(t("ui.read_incomplete_old_fw", { reason: r.reason || t("ui.cfg_not_reported_short") }), "bad");
      return r;
    }
    applyReadback(r);
    // WS-512：本次会话确实从设备读到过配置 → 后面的下发不再重复确认。
    state.sessionRead[devId] = true;
    // WS-684：存档刚被设备真值覆盖，OTA 兼容性判定要重算（不轮询）。
    refreshOtaRisk();
    return r;
  } catch (e) {
    if (wasDirty) armPendingSave();
    toast(t("ui.read_config_failed_short") + (e.message || e), "bad");
    return null;
  }
}

/** 用设备回报的配置覆盖 state.cfg 并重绘整个表单。 */
function applyReadback(r) {
  if (!r || !r.cfg) return;
  state.cfg = r.cfg;
  if (state.selected) {
    const b = bucketFor(state.selected);
    b.cfg = state.cfg;
    b.applied = snapshotCfg(state.cfg);
    b.lastResult = null;
    b.importedPending = false;
    // WS-561：手动读取成功 = 本机已按设备真值覆盖，重连提示可以清掉。
    delete state.reconnectDirty[state.selected];
  }
  setDirty(false);
  renderKeys();
  renderEncoder();
  renderPins();
  renderDeviceMeta();
  renderReadStatus();
  renderCfgStatus();
  const got = readFieldCount(r.fields);
  toast(t("ui.read_done", { time: fmtClock(r.at), got, total: READ_FIELDS.length }), "ok");
}

/** 设备页状态行：上次读取时间 + 设备回报了几组（缺的标「设备未回报」）。 */
function renderReadStatus() {
  const el = $("#cfgReadStatus");
  if (!el) return;
  // WS-561：重连后本机有未下发修改 → 明确说「显示的不一定是设备值」，
  // 直到 apply / 手动读取成功才换回普通的「上次读取」文案。
  const notice = reconnectNotice(state.selected);
  if (notice) {
    const text = t("ui.reconnect_pending_note", { count: notice.count });
    el.textContent = text;
    el.title = text;
    return;
  }
  el.title = "";
  const st = state.readStatus[state.selected];
  if (!st || !st.at) {
    el.textContent = t("ui.cfg_not_read");
    return;
  }
  const got = readFieldCount(st.fields);
  const missing = READ_FIELDS.filter((k) => !(st.fields || {})[k]);
  let text = t("ui.last_read", { time: fmtClock(st.at), got, total: READ_FIELDS.length });
  if (!got) {
    // 设备一句都没回：不要笼统报成功。
    text += t("ui.cfg_not_reported_suffix");
  } else if (missing.length) {
    text += t("ui.list_separator") + missing.map((k) => t("ui.field_not_reported", { field: READ_FIELD_LABELS[k]() })).join(t("ui.list_comma"));
  }
  el.textContent = text;
}

/**
 * 「以设备为准」：把设备回报的值填回表单。
 *
 * 它和「读取设备配置」走同一条回读路径，所以同样受 OTA 锁与 dirty 确认
 * 约束；只有真的读到设备配置时才收起结果浮层，读失败时保留提示让用户
 * 看到原因。
 */
async function acceptDeviceValue(field) {
  if (!state.selected) return;
  const r = await readDeviceConfig(state.selected);
  if (r && r.ok) clearApplyResults();
}

/* ---------------- log ---------------- */

// 日志「跟随 / 暂停」。判据只有一条 —— 用户是否停在底部（≤ 24 px）。
// 纯逻辑在 log_follow.js（同样的代码 Node 测试直接 import）。
const LOG_FOLLOW_THRESHOLD = window.LogFollow.DEFAULT_THRESHOLD;

/**
 * 当前是否贴底。
 *
 * 返回 null 表示容器量不出高度（日志页被切到别的 tab），此时不做判定，
 * 暂停状态与计数跨 tab 保留。
 */
function logIsFollowing(list) {
  if (!list || list.clientHeight === 0) return null;
  const { scrollTop, scrollHeight, clientHeight } = list;
  if (Number.isFinite(scrollTop) && Number.isFinite(scrollHeight)) {
    return window.LogFollow.shouldFollow(scrollTop, scrollHeight, clientHeight, LOG_FOLLOW_THRESHOLD);
  }
  // pywebview 打包版偶发读到异常度量：退化为「最后一行底边 vs 容器底边」。
  const box = list.getBoundingClientRect();
  const last = list.lastElementChild;
  if (!last) return true;
  return last.getBoundingClientRect().bottom - box.bottom <= LOG_FOLLOW_THRESHOLD;
}

// 贴到底。scrollTop 写不进去时（pywebview / 异常度量）退化为 scrollTo，
// 一律用即时滚动，不用 smooth。
function stickLogToBottom(list) {
  list.scrollTop = list.scrollHeight;
  const maxTop = list.scrollHeight - list.clientHeight;
  if (!Number.isFinite(list.scrollTop) || maxTop - list.scrollTop > 1) {
    if (typeof list.scrollTo === "function") list.scrollTo({ top: list.scrollHeight, behavior: "auto" });
  }
}

// 暂停态下记住可视首行及其相对容器顶边的偏移；裁剪后据此校验补偿是否到位。
function captureLogAnchor(list) {
  const box = list.getBoundingClientRect();
  for (const row of list.children) {
    const r = row.getBoundingClientRect();
    if (r.bottom > box.top) return { row, offset: r.top - box.top };
  }
  return null;
}

// compensateTrim 之后的残余偏移（子像素、或 pywebview 写不进 scrollTop）再校一次。
function realignLogAnchor(list, anchor) {
  if (!anchor || !anchor.row.isConnected) return;
  const box = list.getBoundingClientRect();
  const delta = anchor.row.getBoundingClientRect().top - box.top - anchor.offset;
  if (Math.abs(delta) < 1) return;
  const target = list.scrollTop + delta;
  list.scrollTop = target;
  if (Math.abs(list.scrollTop - target) > 1 && typeof list.scrollTo === "function") {
    list.scrollTo({ top: target, behavior: "auto" });
  }
}

// 渲染胶囊与「已暂停」标签。stick=true 时顺带贴底（点胶囊、清空、切回日志页）。
function syncLogFollowUi(opts = {}) {
  const paused = !state.logFollow;
  const tag = $("#logPausedTag");
  const capsule = $("#logNew");
  const count = $("#logNewCount");
  if (tag) tag.hidden = !paused;
  if (capsule) capsule.hidden = !paused;
  if (count) count.textContent = window.LogFollow.pendingLabel(state.logPending);
  if (opts.stick && state.logFollow) {
    const list = $("#logList");
    if (list) stickLogToBottom(list);
  }
}

/* ---------------- 日志页过滤（纯客户端，不影响轮询与 seq） ---------------- */

function logFilterActive() {
  const f = state.logFilter;
  return !!(f.dev || f.kind || f.level || f.q);
}

function logRowMatches(row) {
  const f = state.logFilter;
  if (!window.LogDevice.rowMatchesDev(row.dataset.dev || "", f.dev || "")) return false;
  if (f.kind && (row.dataset.kind || "") !== f.kind) return false;
  if (f.level && (row.dataset.level || "info") !== f.level) return false;
  if (f.q && !(row.textContent || "").toLowerCase().includes(f.q)) return false;
  return true;
}

function applyLogRowVisibility(row) {
  // 用 hidden + CSS（.log-row[hidden]{display:none}）过滤，不动行节点，
  // 轮询追加与 log_follow 的裁剪补偿逻辑保持原样。
  row.hidden = logFilterActive() && !logRowMatches(row);
}

/* ---------------- 日志页设备标注 / 设备筛选 ---------------- */

// 上次同步时的设备签名（id:name|…），pollStatus 用它判断是否要重算下拉与标签。
let logDevSig = "";

// 设备并集 = 已发现设备 ∪ 日志缓冲里出现过的 dev。≥2 才标注设备，
// 单设备（以及旧固件 dev 为空）时界面与不标注设备时完全一致。
function logDeviceUnion() {
  const ids = state.devices.map((d) => d.dev_id).filter(Boolean);
  const list = $("#logList");
  const buffered = list ? Array.from(list.children).map((row) => row.dataset.dev || "") : [];
  return window.LogDevice.deviceUnion(ids, buffered);
}

/**
 * 增量对齐「设备」下拉的选项。
 *
 * 已有的 option 节点原地复用（只改文案 / 位置），只有设备真的消失才移除，
 * 避免每次轮询重建下拉、抢走键盘焦点。
 */
function syncLogDevOptions(select, union) {
  const ids = state.devices.map((d) => d.dev_id).filter(Boolean);
  const list = $("#logList");
  const buffered = list ? Array.from(list.children).map((row) => row.dataset.dev || "") : [];
  const want = window.LogDevice.deviceOptions(ids, buffered, state.devices);

  const existing = new Map();
  Array.from(select.options).forEach((opt) => existing.set(opt.value, opt));
  want.forEach((item, i) => {
    let opt = existing.get(item.value);
    if (opt) existing.delete(item.value);
    else {
      opt = document.createElement("option");
      opt.value = item.value;
    }
    if (opt.textContent !== item.label) opt.textContent = item.label;
    if (select.options[i] !== opt) select.insertBefore(opt, select.options[i] || null);
  });
  existing.forEach((opt) => opt.remove());
}

/**
 * 按设备并集同步整页设备标注：容器 5 列模式、下拉显隐与选项、已有行的标签。
 *
 * 行节点不重建，只在首行/正文之间补删一个 <span class="log-dev">；并集从
 * ≥2 掉回 1 时把标签、下拉和残留的设备过滤一起清掉，不留孤儿控件。
 */
function syncLogDeviceUi() {
  const list = $("#logList");
  if (!list) return;
  const union = logDeviceUnion();
  const show = window.LogDevice.showsDeviceTag(union);
  list.classList.toggle("show-dev", show);

  const select = $("#logDev");
  const label = $("#logDevLabel");
  if (label) label.hidden = !show;
  if (select) select.hidden = !show;

  let changed = false;
  if (!show) {
    // 并集掉回 1：下拉连同选项一起清掉，不留孤儿控件，也不留一个永远
    // 匹配不到任何行的设备过滤。
    if (select) {
      while (select.options.length) select.removeChild(select.options[0]);
      select.value = "";
    }
    if (state.logFilter.dev) {
      state.logFilter.dev = "";
      changed = true;
    }
  } else if (select) {
    syncLogDevOptions(select, union);
    // 选项以 state 为准回填下拉；选中的设备若已从选项里消失（关机且历史
    // 行也被裁掉），连同过滤条件一起复位。
    const want = state.logFilter.dev || "";
    if (want && !Array.from(select.options).some((o) => o.value === want)) {
      state.logFilter.dev = "";
      changed = true;
    }
    if (select.value !== (state.logFilter.dev || "")) select.value = state.logFilter.dev || "";
  }

  Array.from(list.children).forEach((row) => {
    const dev = row.dataset.dev || "";
    const more = row.querySelector(".log-more");
    // WS-587：「查看更多」只在多设备、且本行确有设备归属时出现，避免每行
    // 都挂一个点开是空的链接。设备名不再是常驻的一列。
    if (more) more.hidden = !show || !dev;
    if (!show) {
      // 没有 .log-more 的行（旧结构 / 最小 DOM 桩）沿用原来的收起方式。
      if (!more) {
        const orphan = row.querySelector(".log-dev");
        if (orphan) orphan.remove();
      }
      return;
    }
    const text = window.LogDevice.rowDeviceLabel(dev, state.devices, union);
    let span = row.querySelector(".log-dev");
    if (!span) {
      span = document.createElement("span");
      span.className = "log-dev";
      if (more) more.appendChild(span);
      else {
        const kind = row.querySelector(".log-kind");
        row.insertBefore(span, kind ? kind.nextSibling : row.children[2] || null);
      }
    }
    if (span.textContent !== text) span.textContent = text;
    if (span.title !== text) span.title = text;
  });

  // 设备项被清掉后，之前生效的设备过滤要跟着失效并重算可见性。
  if (changed) applyLogFilter();
}

/** WS-587：二级过滤（类型 / 设备）展开 / 收起；状态记在 state 里便于测试与恢复。 */
function setLogMoreFiltersOpen(open) {
  state.logMoreOpen = !!open;
  const panel = $("#logMoreFilters");
  const btn = $("#btnLogMoreFilters");
  if (panel) panel.hidden = !state.logMoreOpen;
  if (btn) btn.setAttribute("aria-expanded", state.logMoreOpen ? "true" : "false");
}

/** 清空全部过滤（主行 + 二级）：折叠区「清除过滤」与空态「清除全部过滤」共用。 */
function resetLogFilters() {
  state.logFilter = { kind: "", level: "", q: "", dev: "" };
  const dev = $("#logDev");
  const kind = $("#logKind");
  const search = $("#logSearch");
  const chips = $("#logLevelChips");
  if (dev) dev.value = "";
  if (kind) kind.value = "";
  if (search) search.value = "";
  if (chips) {
    $$(".log-chip", chips).forEach((b) => {
      const on = !b.dataset.level;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  applyLogFilter();
}

/** 只有过滤生效且有内容但全被隐藏时，才显示「没有匹配的日志」。 */
function syncLogFilterChrome() {
  const list = $("#logList");
  const empty = $("#logEmpty");
  const rows = list ? Array.from(list.children) : [];
  const anyVisible = rows.some((row) => !row.hidden);
  if (empty && list) {
    empty.hidden = !(logFilterActive() && list.children.length > 0 && !anyVisible);
  }
  const reset = $("#btnLogFilterReset");
  if (reset) reset.hidden = !logFilterActive();
  // 折叠区收起时，开关自身要标出「里面还有生效的筛选」。
  const moreBtn = $("#btnLogMoreFilters");
  if (moreBtn) {
    const f = state.logFilter;
    moreBtn.classList.toggle("active", !!(f && (f.kind || f.dev)));
  }
  // WS-646：导出按「当前筛选命中的行数」驱动，不改任何过滤 / 暂停状态。
  // 导出进行中由 logExportBusy 说话：轮询 / 加行 / 改筛选 / 切语言都会走到
  // 这里，如果照常按行数算 disabled，就会把「导出中」重新算成「可点」，
  // 于是能弹出第二个保存框。busy 只由 exportVisibleLog 的 finally 清。
  const exportBtn = $("#btnLogExport");
  if (exportBtn) {
    const st = window.LogExport.exportButtonState(
      rows.filter((row) => !row.hidden).length, logExportBusy);
    exportBtn.disabled = st.disabled;
    exportBtn.title = st.title;
    // 切语言会把 data-i18n 的按钮文案刷回「导出…」，导出中要拉回「导出中…」。
    if (logExportBusy) exportBtn.textContent = t("log.export_busy");
  }
}

function applyLogFilter() {
  const list = $("#logList");
  if (!list) return;
  Array.from(list.children).forEach(applyLogRowVisibility);
  syncLogFilterChrome();
  if (state.logFollow) stickLogToBottom(list);
}

function bindLogFilters() {
  const dev = $("#logDev");
  const kind = $("#logKind");
  const search = $("#logSearch");
  const chips = $("#logLevelChips");
  const reset = $("#btnLogFilterReset");
  const emptyReset = $("#btnLogEmptyReset");
  const moreBtn = $("#btnLogMoreFilters");

  if (dev) {
    dev.onchange = () => {
      state.logFilter.dev = dev.value || "";
      applyLogFilter();
    };
  }
  if (kind) {
    kind.onchange = () => {
      state.logFilter.kind = kind.value;
      applyLogFilter();
    };
  }
  if (search) {
    search.oninput = () => {
      state.logFilter.q = search.value.trim().toLowerCase();
      applyLogFilter();
    };
  }
  if (chips) {
    chips.onclick = (e) => {
      const btn = e.target.closest(".log-chip");
      if (!btn) return;
      state.logFilter.level = btn.dataset.level || "";
      $$(".log-chip", chips).forEach((b) => {
        const on = b === btn;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
      applyLogFilter();
    };
  }
  if (reset) reset.onclick = resetLogFilters;
  if (emptyReset) emptyReset.onclick = resetLogFilters;
  if (moreBtn) {
    moreBtn.onclick = () => setLogMoreFiltersOpen(!state.logMoreOpen);
  }
  setLogMoreFiltersOpen(state.logMoreOpen);
  syncLogFilterChrome();
  // 初始化时按当前设备并集决定「设备」下拉是否出现（日志页刚打开时通常
  // 还没有行，等 pollLog 追加完会再同步一次）。
  syncLogDeviceUi();
}

// 上滚 / 回底只改这两个状态值，然后重绘按钮与标签。
function bindLogFollow() {
  const list = $("#logList");
  if (!list) return;
  // passive：滚动是高频事件，不需要 preventDefault。
  list.addEventListener("scroll", () => {
    const following = logIsFollowing(list);
    if (following === null || following === state.logFollow) return;
    state.logFollow = following;
    if (following) state.logPending = 0;
    syncLogFollowUi();
  }, { passive: true });

  const jump = $("#btnLogJump");
  if (jump) {
    jump.onclick = () => {
      state.logFollow = true;
      state.logPending = 0;
      syncLogFollowUi({ stick: true });
    };
  }
}

/**
 * 造一行日志（服务端轮询与前端本地事件共用同一份结构）。
 *
 * showDev 决定是否给这一行插设备列；行上保留原始 event，复制按钮与设备
 * 过滤都从这里取。_text 是渲染后的正文，调用方需要 toast 时直接取。
 */
function buildLogRow(e, showDev) {
  const row = document.createElement("div");
  row.className = "log-row " + (e.level || "info");
  // 过滤用的原始字段，不占视觉空间：kind / level 直接来自后端事件。
  row.dataset.kind = e.kind || "";
  row.dataset.level = e.level || "info";
  // 设备归属：空串表示上位机自身事件或无后缀旧固件，这类行不加标签、
  // 也不参与任何设备过滤。
  row.dataset.dev = e.dev || "";
  // 事件带 code/params（WS-529）：优先本地翻译，语言切换后旧行也跟随；
  // 没有 code 的（设备原始行、旧后端）继续用服务端渲染好的 text。
  const rowText = e.code ? t(e.code, e.params) : e.text;
  row._event = e;
  row._text = rowText;
  // WS-587：3 列（时间 / 内容 / 复制）。类型改徽标放进 .log-body，设备归属
  // 放进「查看更多」<details>；行节点不重建，syncLogDeviceUi 只切换显隐。
  // WS-596：time / kind 也来自事件流（设备行、后端事件），与 rowText 一样
  // 必须转义后再进 innerHTML，否则一条 `<img onerror=…>` 就是一次 XSS。
  row.innerHTML = `<span class="log-time">${escapeHtml(e.time)}</span>` +
    `<div class="log-body">` +
      `<span class="log-kind">${escapeHtml(e.kind)}</span>` +
      `<span class="log-text">${escapeHtml(rowText)}</span>` +
      `<details class="log-more"${showDev ? "" : " hidden"}>` +
        `<summary>${escapeHtml(t("ui.log_view_more"))}</summary>` +
        `<span class="log-dev"></span>` +
      `</details>` +
    `</div>`;

  // 每行右侧的「复制」按钮：把这一行的完整文本（时间 + 类型 + 内容）
  // 放进剪贴板，方便贴到 issue / 聊天里。有设备归属时带上 [设备名]。
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "log-copy";
  copyBtn.textContent = t("ui.copy");
  copyBtn.title = t("ui.copy_row_title");
  copyBtn.onclick = () => copyLogLine(window.LogDevice.logCopyText(e, state.devices), copyBtn);
  row.appendChild(copyBtn);
  return row;
}

async function pollLog() {
  try {
    const r = await api(`/api/log?since=${state.logSeq}`);
    state.logSeq = r.seq;
    if (!r.events.length) return;
    const list = $("#logList");

    // 追加前判定：贴底就继续跟随，被上滚过就保持暂停。
    const following = logIsFollowing(list);
    if (following !== null) {
      state.logFollow = following;
      if (following) state.logPending = 0;
    }
    // 暂停态先记住可视首行，裁剪后用它校验补偿。
    const anchor = state.logFollow ? null : captureLogAnchor(list);

    let visibleNew = 0;
    // 设备标注只在并集 ≥2 时插列；空 dev 的行也插一个空 span，行与行才对齐。
    // 这一批里新出现的 dev 可能把并集推到 2，追加完由 syncLogDeviceUi 补标签。
    const showDev = window.LogDevice.showsDeviceTag(logDeviceUnion());
    r.events.forEach((e) => {
      const row = buildLogRow(e, showDev);
      applyLogRowVisibility(row);
      if (!row.hidden) visibleNew++;
      list.appendChild(row);
      // Physical-button action failures arrive through the log stream;
      // surface them as a toast so the user sees them immediately.
      if (e.kind === "action" && e.level === "error") {
        toast(row._text, "bad");
      }
    });

    // 用最新并集补齐 / 摘掉设备标签与下拉；只动标签节点，不重建行。
    // 必须放在测量 scrollHeight 之前，行高才是最终值。
    syncLogDeviceUi();

    // 裁剪前后的内容高度差 = 被移除行占掉的高度，暂停态要补回滚动位置。
    // 上限与导出头部的「屏幕最多保留 N 行」是同一个常量，不能各写一份数字。
    const heightBeforeTrim = list.scrollHeight;
    while (list.children.length > window.LogExport.VIEW_MAX) {
      list.removeChild(list.firstChild);
    }
    const removedHeight = Math.max(0, heightBeforeTrim - list.scrollHeight);

    // 计数按实际新增、且过滤后可见的行数累加（裁剪前统计），不按批次 +1。
    state.logPending = window.LogFollow.pendingAfterAppend(state.logPending, visibleNew, state.logFollow);

    if (state.logFollow) {
      stickLogToBottom(list);
    } else if (removedHeight > 0) {
      list.scrollTop = window.LogFollow.compensateTrim(list.scrollTop, removedHeight);
      realignLogAnchor(list, anchor);
    }
    syncLogFilterChrome();
    syncLogFollowUi();
  } catch (_) {
    /* 轮询失败：不追加、不滚底、不重置暂停状态与计数 */
  }
}

/* ---------------- clipboard ---------------- */

/* 复制文本：优先 Clipboard API（需要安全上下文，127.0.0.1 满足），
   失败时降级到隐藏 textarea + document.execCommand('copy')，兼容
   pywebview / 老浏览器 / 无权限场景。返回是否成功。 */
async function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      /* 权限被拒或窗口失焦：走下面的降级路径 */
    }
  }
  let ta = null;
  try {
    ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.left = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    return document.execCommand("copy");
  } catch (_) {
    return false;
  } finally {
    // copy 抛错时也要把临时节点收掉，避免残留在 DOM 里。
    if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
  }
}

async function copyLogLine(text, btn) {
  const ok = await copyText(text);
  if (!ok) {
    toast(t("ui.copy_failed"), "bad");
    return;
  }
  toast(t("ui.copied_log"));
  if (!btn) return;
  const label = btn.textContent;
  btn.textContent = t("ui.copied");
  btn.classList.add("copied");
  setTimeout(() => {
    btn.textContent = label;
    btn.classList.remove("copied");
  }, 1200);
}

/* ---------------- 日志导出（WS-645 / WS-646） ----------------
 * 只读：取当前筛选命中的可见行 → 头部 5 行 + 正文，交给后端保存。
 * 文案拼装、行文本、按钮态、文件名都在 static/log_export.js（纯函数），
 * 这里只接 DOM 与网络；不发 CFG:/CMD:，不动筛选、暂停与跟随状态。
 */

// 导出是否正在进行。这是**唯一**的防重依据：轮询会反复重算按钮态，读
// btn.disabled 反推会把它算回「可点」，第二个保存对话框就这么来的。
let logExportBusy = false;

async function exportVisibleLog() {
  const btn = $("#btnLogExport");
  const list = $("#logList");
  if (!btn || !list || logExportBusy) return;

  const rows = Array.from(list.children);
  if (!rows.some((row) => !row.hidden)) return;   // 0 行：按钮本就禁用

  // 先置忙再取版本：慢请求期间再点一次也只会有一个保存对话框。
  logExportBusy = true;
  btn.disabled = true;
  btn.textContent = t("log.export_busy");
  try {
    // 上位机版本只进头部，取不到就写 "—"（不编造版本号）。
    let version = "";
    try {
      version = (await api("/api/app/version")).version || "";
    } catch (_) {
      /* 旧后端没有该端点：头部留空即可 */
    }
    const desktop = state.desktop || {};
    const devLabel = state.logFilter.dev
      ? window.LogDevice.deviceDisplayName(state.logFilter.dev, state.devices)
      : "";
    const now = new Date();
    const payload = window.LogExport.buildExportText({
      rows,
      devices: state.devices,
      now,
      version,
      mode: desktop.frozen || desktop.desktop_mode ? "desktop" : "browser",
      filter: state.logFilter,
      devLabel,
    });
    if (!payload.count) return;

    const r = await api("/api/log/export", {
      method: "POST",
      body: JSON.stringify({
        text: payload.text,
        count: payload.count,
        suggested_name: window.LogExport.suggestFileName(devLabel, now),
      }),
    });
    // 用户取消保存对话框：不弹 toast、不记日志（后端也没写文件）。
    if (r.cancelled) return;
    if (r.fallback === "clipboard") {
      // 浏览器模式 / 无原生对话框：正文进剪贴板，并说清复制了多少行。
      const ok = await copyText(payload.text);
      toast(ok
        ? t("log.export_copied", { count: payload.count })
        : t("log.export_copy_failed"), ok ? "" : "bad");
      return;
    }
    toast(t("log.export_ok", { count: payload.count, path: r.path }), "ok");
  } catch (err) {
    toast(t("log.export_failed", { detail: err.message }), "bad");
  } finally {
    logExportBusy = false;
    btn.textContent = t("log.export_btn");
    // 重新按当前可见行数决定 disabled / title（导出期间日志可能被清空）。
    syncLogFilterChrome();
  }
}

/* ---------------- misc ---------------- */

function fillRecentOptions(list) {
  const recents = (state.desktop && state.desktop.recent_paths) || [];
  list.innerHTML = "";
  recents.forEach((p) => {
    const o = document.createElement("option");
    o.value = p;
    list.appendChild(o);
  });
}

function syncLaunchRecents() {
  $$("datalist[id^='launch-recents-']").forEach(fillRecentOptions);
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function bindTabs() {
  const tabs = $$(".tab");

  const activate = (tab) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
    });
    $$(".panel").forEach((p) => p.classList.remove("active"));
    $("#tab-" + tab.dataset.tab).classList.add("active");
    if (tab.dataset.tab === "device") {
      renderDeviceMeta();
      // 打开设备页采样一次运行状态。
      loadSysinfo(state.selected);
    }
    // 日志页隐藏期间容器量不出高度，切回来时补一次贴底 / 胶囊重绘。
    if (tab.dataset.tab === "log") syncLogFollowUi({ stick: true });
    // WS-626：打开编码器页时探测反转能力（旧固件连续两次无应答 → 置灰）。
    if (tab.dataset.tab === "encoder") ensureEncDirCapability();
    // WS-672：设备页的「按键布局」卡带手势开关，打开时探测一次。
    if (tab.dataset.tab === "device") ensureGestureCapability();
  };

  tabs.forEach((tab, i) => {
    tab.onclick = () => activate(tab);
    tab.onkeydown = (e) => {
      let next = null;
      if (e.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
      else if (e.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
      else if (e.key === "Home") next = tabs[0];
      else if (e.key === "End") next = tabs[tabs.length - 1];
      if (!next) return;
      e.preventDefault();
      activate(next);
      next.focus();
    };
  });
}

/* ---------------- help ---------------- */

/** 浮层焦点陷阱：Tab 到末尾回到第一个，Shift+Tab 到开头回到最后一个。 */
function trapFocus(container, e) {
  const focusables = $$(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    container
  ).filter((el) => el.getClientRects().length > 0);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || !container.contains(active)) {
      e.preventDefault();
      last.focus();
    }
  } else if (active === last || !container.contains(active)) {
    e.preventDefault();
    first.focus();
  }
}

/** WS-587：帮助搜索 —— 按段落标题（h3）过滤章节，目录项与被隐藏分组同步。 */
function filterHelp(query) {
  const q = String(query || "").trim().toLowerCase();
  $$(".help-section").forEach((sec) => {
    const title = $$("h3", sec).map((h) => (h.textContent || "").toLowerCase()).join(" ");
    sec.hidden = !!q && !title.includes(q);
  });
  const toc = $("#helpToc");
  if (toc) {
    $$(".help-toc-link", toc).forEach((link) => {
      const id = (link.getAttribute("href") || "").replace(/^#/, "");
      const sec = id ? document.getElementById(id) : null;
      link.hidden = !!(sec && sec.hidden);
    });
  }
}

/* 帮助浮层：说明宏语法、键名对照、登录示例与常见错误。纯前端开关，
   不请求后端，关掉后页面状态完全不变。WS-587 起带目录锚点与标题搜索。 */
function bindHelp() {
  const modal = $("#helpModal");
  const openBtn = $("#btnHelp");
  const closeBtn = $("#btnHelpClose");
  const search = $("#helpSearch");
  const toc = $("#helpToc");
  if (!modal || !openBtn || !closeBtn) return;

  const open = () => {
    modal.hidden = false;
    syncModalOpenClass();
    // 每次打开重置搜索，避免上一次的关键词把内容悄悄过滤掉。
    if (search) search.value = "";
    filterHelp("");
    closeBtn.focus();
  };
  const close = () => {
    modal.hidden = true;
    syncModalOpenClass();
    openBtn.focus();
  };

  openBtn.onclick = open;
  closeBtn.onclick = close;
  if (search) search.oninput = () => filterHelp(search.value);
  if (toc) {
    toc.onclick = (e) => {
      const link = e.target.closest(".help-toc-link");
      if (!link) return;
      e.preventDefault(); // 只滚右侧内容，不改地址栏的 hash
      $$(".help-toc-link", toc).forEach((a) => a.classList.toggle("active", a === link));
      const id = (link.getAttribute("href") || "").replace(/^#/, "");
      const target = id ? document.getElementById(id) : null;
      if (target && target.scrollIntoView) target.scrollIntoView({ block: "start" });
    };
  }
  // 点击遮罩关闭，点击卡片内部不关闭。
  modal.onclick = (e) => {
    if (e.target === modal) close();
  };
  document.addEventListener("keydown", (e) => {
    if (modal.hidden) return;
    // 焦点陷阱：Tab / Shift+Tab 在浮层内循环，不跑到背景页面。
    if (e.key === "Tab") {
      trapFocus(modal, e);
      return;
    }
    if (e.key !== "Escape") return;
    close();
    // 帮助浮层打开时 Esc 只关它自己：阻止 document 上后续的 Esc 监听
    //（配置结果浮层）在同一事件里继续触发。
    e.stopImmediatePropagation();
  });
}

/* 配置结果浮层：窗口尺寸变化时重新定位（顶部栏在窄窗口会换行变高），
   并按 Esc 关闭（帮助弹层打开时先让弹层处理）。 */
function bindApplyResults() {
  window.addEventListener("resize", positionApplyResults);
  // 页面卸载 / 跳转前显式回收浮层与自动消失定时器。
  window.addEventListener("beforeunload", clearApplyResults);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !$("#applyResults")) return;
    // 兜底：即使帮助浮层的监听没有阻止冒泡，也不连带关掉结果浮层。
    const help = $("#helpModal");
    const ota = $("#otaModal");
    const update = $("#updateModal");
    if ((help && !help.hidden) || (ota && !ota.hidden) || (update && !update.hidden)) return;
    clearApplyResults();
  });
}

/* 三个轮询集中管理，便于窗口不可见时整体暂停。 */
const pollTimers = { status: null, log: null, ota: null };

function startPolling() {
  if (pollTimers.status) return;
  pollTimers.status = setInterval(pollStatus, 1200);
  pollTimers.log = setInterval(pollLog, 800);
  pollTimers.ota = setInterval(pollOta, 500);
}

function stopPolling() {
  Object.keys(pollTimers).forEach((key) => {
    clearInterval(pollTimers[key]);
    pollTimers[key] = null;
  });
}

/** 语言：取服务端持久化的偏好并加载对应文案（WS-529）。 */
async function initLanguage() {
  try {
    const d = await api("/api/desktop");
    state.langPref = d.lang || "system";
    await window.i18n.load(d.lang_effective || d.lang);
    window.i18n.apply(document);
    const sel = $("#langSelect");
    if (sel) sel.value = state.langPref;
  } catch (_) {
    /* 旧后端没有 lang：保持 DOM 里的中文兜底 */
  }
}

/** 日志行记着原始事件，切语言后按 code/params 重新渲染（不重新拉日志）。 */
function retranslateLog() {
  $$("#logList .log-row").forEach((row) => {
    const e = row._event;
    const textEl = row.querySelector(".log-text");
    if (!e || !textEl) return;
    textEl.textContent = e.code ? t(e.code, e.params) : e.text;
  });
  // WS-587：「查看更多」的 summary 是 buildLogRow 拼出来的，没有 data-i18n，
  // 切语言要跟着换，否则中文界面切到英文后还留着中文链接。
  $$("#logList .log-more summary").forEach((s) => {
    s.textContent = t("ui.log_view_more");
  });
  // WS-646：「导出…」的文案与 title 都是 JS 写的，切语言要跟着重算。
  syncLogFilterChrome();
}

/** 切语言后重绘动态内容；表单与选中的设备都来自 state，不会丢。 */
function retranslateDynamic() {
  renderDevices();
  renderActionsState();
  renderKeys();
  renderEncoder();
  renderDeviceMeta();
  renderPins();
  renderSysinfo();
  renderDesktop();
  renderReadStatus();
  // WS-561/WS-584：顶栏三态徽标与 popover 的文案都是 JS 拼的，切语言要重算。
  updatePendingUi();
  // WS-585：检查器是常驻的，它的标题 / 空态提示 / 字段标签都由 keys.js 拼，
  // 不刷新就会停在切换前的语言上。WS-596：只换文案，绝不整块重绘表单 ——
  // 重建会把宏纯文本按步骤重新序列化（空行、缩进被吃掉），用户没保存的
  // 草稿会当场变样。详见 keys.js 的 retranslateKeyDrawer。
  if (typeof retranslateKeyDrawer === "function") retranslateKeyDrawer();
  retranslateLog();
  syncLogFollowUi();
  renderOta();
  renderUpdateApp();
  renderUpdateFw();
  updateBackupButtons();
}

/* ---------------- 动作备份：导出 / 导入（WS-619） ----------------
 *
 * 导出/导入只动本机存档，不发 CFG:、不自动「应用配置」。预览与「取消零请求」
 * 的判定在 static/actions_io_preview.js（纯函数，Node 测试直接 import），这里
 * 只负责把它接到 DOM 与网络请求上。
 */

let backupImportData = null;     // 当前预览的解析后 JSON
let backupImportFilename = "";

const BACKUP_TYPE_KEYS = {
  none: "ui.act_none", launch: "ui.act_launch", url: "ui.act_url",
  command: "ui.act_command", macro: "ui.act_macro", media: "ui.act_media",
};

/** 未选设备时禁用备份入口并给出 title；完整配置导出还要求设备已连接。 */
function updateBackupButtons() {
  const need = !state.selected;
  const tip = need ? t("ui.backup_need_device") : "";
  ["btnBackupExport", "btnBackupImport", "btnConfigImport"].forEach((id) => {
    const el = $("#" + id);
    if (!el) return;
    el.disabled = need;
    el.title = tip;
  });
  const exp = $("#btnConfigExport");
  if (exp) {
    const offline = !need && !state.selectedConnected;
    exp.disabled = need || offline;
    exp.title = need ? tip
      : (offline ? t("ui.config_export_offline") : "");
  }
}

function backupPane(name) {
  $$("#backupImportModal .backup-pane").forEach((p) => {
    p.hidden = p.dataset.pane !== name;
  });
}

function openBackupImport() {
  if (!state.selected) return;
  backupImportData = null;
  backupImportFilename = "";
  const file = $("#backupImportFile");
  if (file) file.value = "";
  backupPane("select");
  $("#backupImportModal").hidden = false;
}

function closeBackupImport() {
  $("#backupImportModal").hidden = true;
  backupImportData = null;
  backupImportFilename = "";
}

async function onBackupFileChosen(file) {
  if (!file) return;
  let text;
  try {
    text = await file.text();
  } catch (e) {
    toast(t("ui.backup_import_read_failed") + (e.message || e), "bad");
    return;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    toast(t("ui.backup_import_bad_json"), "bad");
    return;
  }
  backupImportData = data;
  backupImportFilename = file.name || "";
  renderBackupPreview(data, backupImportFilename);
  backupPane("preview");
}

function renderBackupPreview(data, filename) {
  // WS-623：方向名走 i18n，避免共享预览模块里出现硬编码中文；编码器动作
  // 与 inputs 一样会写入存档，所以预览必须把它们一并列出。
  const view = window.ActionsIOPreview.buildImportPreview(data, filename, inputCount(), {
    cw: t("ui.backup_encoder_cw"),
    ccw: t("ui.backup_encoder_ccw"),
  });
  $("#backupPreviewFile").textContent = view.filename || "—";
  $("#backupPreviewSource").textContent = view.source || "—";
  $("#backupPreviewTime").textContent = view.exportedAt || "—";
  // 「将覆盖」只数输入卡；编码器方向动作另写，明确说明是否含编码器。
  let overrideText = t("ui.backup_import_override_count", { count: view.override });
  if (view.encoderOverride > 0) {
    overrideText += " " + t("ui.backup_import_override_encoder",
                            { count: view.encoderOverride });
  }
  $("#backupPreviewOverride").textContent = overrideText;
  const parts = [];
  Object.keys(view.typeCounts).forEach((type) => {
    const n = view.typeCounts[type];
    if (n > 0) parts.push(t(BACKUP_TYPE_KEYS[type] || type) + " x" + n);
  });
  $("#backupPreviewCounts").textContent = parts.join(", ") || "—";
  $("#backupPreviewList").textContent =
    view.safeText || t("ui.backup_import_no_actions");
  const skipped = $("#backupPreviewSkipped");
  if (view.skippedExtra.length) {
    skipped.hidden = false;
    skipped.textContent = t("ui.backup_import_skipped",
                            { indices: view.skippedExtra.join(", ") });
  } else {
    skipped.hidden = true;
  }
}

/** 把一个 decision 的 requests 真正发出去（cancel 的 requests 为空 → 零请求）。 */
function sendBackupRequest(req) {
  return api(req.url, { method: req.method, body: JSON.stringify(req.body) });
}

async function confirmBackupImport() {
  if (!state.selected || !backupImportData) return;
  const devId = state.selected;
  const before = snapshotCfg(state.cfg);
  const decision = window.ActionsIOPreview.decideImportAction("confirm", {
    devId, data: backupImportData,
  });
  try {
    const results = await window.ActionsIOPreview.runDecision(decision, sendBackupRequest);
    const r = results[0] || {};
    if (!r.ok) throw new Error(r.error || t("ui.backup_import_failed"));
    // 后端已原子写好本机存档：拉回最新配置，刷新键位列表 / 抽屉 / 摘要并置脏。
    const fresh = await api(`/api/config/${encodeURIComponent(devId)}`);
    state.cfg = fresh;
    // WS-724：导入换掉的是整份动作表，导入前留在内存里的目录草稿已经和
    // 新配置对不上了，必须先清（打开抽屉时会按新动作重新填）。
    clearActionCwdDrafts(devId);
    const b = bucketFor(devId);
    b.cfg = fresh;
    // 把导入前的本机快照当作「已下发基线」，顶栏据此显示「有未下发修改」。
    if (!b.applied) b.applied = before;
    if (state.editingKey !== null && typeof closeKeyDrawer === "function") {
      closeKeyDrawer(false);
    }
    renderKeys();
    renderEncoder();
    renderDeviceMeta();
    setDirty(true);
    // WS-661: inputs whose media code the deck cannot send keep their old
    // value — say so instead of letting the import look lossless.
    let resultText = t("ui.backup_import_result", { count: r.applied });
    if (Array.isArray(r.rejected_media) && r.rejected_media.length) {
      resultText += " " + t("ui.backup_import_media_rejected",
                            { inputs: r.rejected_media.join("、") });
    }
    // WS-665：未定义的 >=256 键码（多半是手改过的备份）在主机侧就挡掉，
    // 否则固件会整条拒绝 CFG:KEYS，全部按键一起失效。
    if (Array.isArray(r.invalid_media) && r.invalid_media.length) {
      resultText += " " + t("ui.backup_import_media_invalid",
                            { inputs: r.invalid_media.join("、") });
    }
    $("#backupResultText").textContent = resultText;
    backupPane("result");
  } catch (e) {
    toast(t("ui.backup_import_failed") + (e.message || e), "bad");
  }
}

async function exportActions() {
  if (!state.selected) return;
  try {
    const r = await api(`/api/actions/export/${encodeURIComponent(state.selected)}`,
                        { method: "POST" });
    if (r.cancelled) return;   // 取消：不弹 toast、不写日志
    if (!r.ok) {
      toast(t("ui.backup_export_failed") + (r.error || ""), "bad");
      return;
    }
    toast(t("ui.backup_export_done", { count: r.count, actions: r.actions }), "ok");
  } catch (e) {
    toast(t("ui.backup_export_failed") + (e.message || e), "bad");
  }
}

/* ---------------- 完整配置导出 / 导入（WS-831） ----------------
 *
 * 导出：先向后端请求 WS-619 的动作备份 payload（dry_run，不弹框不写盘），
 * 再用 static/config_transfer.js 拼成 8 段 + actions + 元信息，交给后端
 * /api/config/export 保存。导入：前端校验 → chip 确认 → 写 state.cfg 草稿
 * 并标脏；不调用 apply、不发 CFG:。text:/paste: 正文不进出错与确认文案。
 */

function configTransferChip() {
  const cfg = state.cfg || {};
  return (cfg.fw && cfg.fw.chip) || cfg.chip || "";
}

function configKeyLabel(code) {
  const hit = (state.keycodes || []).find((k) => String(k.code) === String(code));
  return hit ? hit.label : "";
}

async function exportFullConfig() {
  if (!state.selected || !state.selectedConnected) {
    updateBackupButtons();
    return;
  }
  const devId = state.selected;
  const cfg = state.cfg;
  if (!cfg) return;
  try {
    const r = await api(`/api/actions/export/${encodeURIComponent(devId)}`, {
      method: "POST",
      body: JSON.stringify({ dry_run: true, cfg }),
    });
    if (!r.ok || !r.payload) {
      throw new Error(r.error || t("ui.config_export_failed"));
    }
    const now = new Date();
    const payload = window.ConfigTransfer.buildConfigExport(cfg, {
      actions: r.payload,
      exportedAt: window.ConfigTransfer.exportedAtIso(now),
      fw: cfg.fw,
    });
    const saved = await api(`/api/config/export/${encodeURIComponent(devId)}`, {
      method: "POST",
      body: JSON.stringify({
        payload,
        suggested_name: window.ConfigTransfer.suggestFileName(cfg.name || devId, now),
      }),
    });
    if (saved.cancelled) return;
    if (!saved.ok) throw new Error(saved.error || t("ui.config_export_failed"));
    toast(payload.source === "host_draft"
      ? t("ui.config_export_draft_source")
      : t("ui.config_export_done"), "ok");
  } catch (e) {
    toast(t("ui.config_export_failed") + (e.message || e), "bad");
  }
}

function openConfigImport() {
  if (!state.selected) return;
  const file = $("#configImportFile");
  if (!file) return;
  file.value = "";
  file.click();
}

function applyImportedConfig(valid) {
  if (!state.selected || !state.cfg) return;
  const devId = state.selected;
  const b = bucketFor(devId);
  const before = snapshotCfg(state.cfg);
  state.cfg = window.ConfigTransfer.applyConfigImport(state.cfg, valid, {
    keyLabel: configKeyLabel,
  });
  b.cfg = state.cfg;
  if (!b.applied) b.applied = before;
  b.importedPending = true;
  clearActionCwdDrafts(devId);
  if (state.editingKey !== null && typeof closeKeyDrawer === "function") {
    closeKeyDrawer(false);
  }
  renderKeys();
  renderEncoder();
  renderPins();
  renderDeviceMeta();
  if (typeof refreshOtaRisk === "function") refreshOtaRisk();
  markDirty();
  updateBackupButtons();
}

async function importConfigFromText(text, byteSize) {
  if (!state.selected || !state.cfg) return false;
  const devId = state.selected;
  const currentChip = configTransferChip();
  let valid;
  try {
    valid = window.ConfigTransfer.parseConfigImportText(text, byteSize, {
      targetChip: currentChip,
    });
  } catch (e) {
    toast(e && e.message ? e.message : t("ui.config_import_failed"), "bad");
    return false;
  }
  if (window.ConfigTransfer.chipMismatch(valid.fw.chip, currentChip)) {
    const msg = window.ConfigTransfer.chipConfirmMessage(valid.fw.chip, currentChip);
    if (!window.confirm(msg)) return false;
  }
  if (state.selected !== devId || !state.cfg) return false;
  applyImportedConfig(valid);
  const warnings = Array.isArray(valid.warnings) ? valid.warnings : [];
  if (warnings.length) {
    toast(t("ui.config_import_done") + t("ui.list_separator") +
      warnings.join(t("ui.list_separator")), "ok");
  } else {
    toast(t("ui.config_import_done"), "ok");
  }
  return true;
}

async function onConfigFileChosen(file) {
  if (!file || !state.selected) return;
  if (file.size > window.ConfigTransfer.MAX_BYTES) {
    toast(t("error.config_import_too_large"), "bad");
    return;
  }
  let text;
  try {
    text = await file.text();
  } catch (e) {
    toast(t("ui.config_import_read_failed") + (e.message || e), "bad");
    return;
  }
  await importConfigFromText(text, file.size);
}

function bindBackup() {
  const exportBtn = $("#btnBackupExport");
  if (exportBtn) exportBtn.onclick = exportActions;
  const importBtn = $("#btnBackupImport");
  if (importBtn) importBtn.onclick = openBackupImport;
  const cfgExportBtn = $("#btnConfigExport");
  if (cfgExportBtn) cfgExportBtn.onclick = exportFullConfig;
  const cfgImportBtn = $("#btnConfigImport");
  if (cfgImportBtn) cfgImportBtn.onclick = openConfigImport;
  const cfgFile = $("#configImportFile");
  if (cfgFile) {
    cfgFile.onchange = () => {
      const f = cfgFile.files && cfgFile.files[0];
      if (f) onConfigFileChosen(f);
    };
  }
  const file = $("#backupImportFile");
  const pick = $("#btnBackupImportPick");
  if (pick && file) pick.onclick = () => file.click();
  if (file) {
    file.onchange = () => {
      const f = file.files && file.files[0];
      if (f) onBackupFileChosen(f);
    };
  }
  const cancel = $("#btnBackupImportCancel");
  if (cancel) {
    cancel.onclick = () => {
      // 取消只关模态：decision 的 requests 为空 → 不发请求、不写日志、不动配置。
      window.ActionsIOPreview.runDecision(
        window.ActionsIOPreview.decideImportAction("cancel", {}), sendBackupRequest);
      closeBackupImport();
    };
  }
  const back = $("#btnBackupImportBack");
  if (back) back.onclick = () => backupPane("select");
  const confirm = $("#btnBackupImportConfirm");
  if (confirm) confirm.onclick = confirmBackupImport;
  const close = $("#btnBackupImportClose");
  if (close) close.onclick = closeBackupImport;
  const done = $("#btnBackupImportDone");
  if (done) done.onclick = closeBackupImport;
}

async function init() {
  await initLanguage();
  bindTabs();
  bindHelp();
  bindApplyResults();
  bindOtaWizard();
  bindUpdate();
  bindKeyDrawer();
  bindLogFilters();
  bindLogFollow();
  bindCfgStatus();
  bindBackup();
  updateBackupButtons();
  syncLogFollowUi();
  try {
    const k = await api("/api/keycodes");
    state.keycodes = k.keys;
    state.modDefs = k.mods || [];
    state.mediaBase = Number(k.media_base) || 256;
    // WS-775: additive field; an older backend omits it and the group is not
    // rendered at all (same dropdown as before).
    state.punct = Array.isArray(k.punct) ? k.punct : [];
  } catch (_) {
    state.keycodes = [];
    state.modDefs = [];
    state.punct = [];
  }
  const remembered = localStorage.getItem("binddecklite.device");
  if (remembered) state.selected = remembered;

  $("#btnScan").onclick = async () => {
    const btn = $("#btnScan");
    // 扫描是同步 6 秒的请求，期间禁止重复触发。
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add("loading");
    btn.setAttribute("aria-busy", "true");
    toast(t("ui.scanning_dots"));
    try {
      const r = await api("/api/scan");
      // 说清楚为什么没扫到，而不是只报一个「0 台设备」。
      toast(r.reason
        ? t("ui.scan_no_devices_reason", { reason: r.reason })
        : t("ui.scan_found", { count: r.found ? r.found.length : 0 }));
    } catch (e) {
      toast(t("ui.scan_failed") + e.message, "bad");
    } finally {
      btn.disabled = false;
      btn.classList.remove("loading");
      btn.removeAttribute("aria-busy");
    }
  };
  $("#langSelect").onchange = async (e) => {
    const pref = e.target.value;
    e.target.disabled = true;
    try {
      const d = await updateDesktop({ lang: pref });
      state.langPref = d.lang || pref;
      await window.i18n.load(d.lang_effective || d.lang);
      window.i18n.apply(document);
      retranslateDynamic();
      toast(t("ui.language_changed"), "ok");
    } catch (err) {
      e.target.value = state.langPref || "system";
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  };
  $("#btnApply").onclick = applyConfig;
  $("#btnLogExport").onclick = exportVisibleLog;
  $("#btnClearLog").onclick = () => {
    $("#logList").innerHTML = "";
    // 清空后没有可读的旧行，强制回跟随。
    state.logFollow = true;
    state.logPending = 0;
    // 缓冲清空后设备并集只剩在线设备，掉回 1 台时标签与下拉要一起收起。
    syncLogDeviceUi();
    syncLogFilterChrome();
    syncLogFollowUi({ stick: true });
  };
  $("#actionsToggle").onchange = async (e) => {
    const target = e.target;
    const want = target.checked;
    target.disabled = true;
    try {
      await api("/api/settings", { method: "POST", body: JSON.stringify({ actions_enabled: want }) });
      state.actionsEnabled = want;
      renderActionsState();
      toast(want ? t("ui.actions_enabled_toast") : t("ui.actions_disabled_toast"), want ? "ok" : "");
    } catch (err) {
      target.checked = !want;
      toast(err.message, "bad");
    } finally {
      target.disabled = false;
    }
  };
  $("#sleepEnabled").onchange = (e) => {
    state.cfg.sleep = state.cfg.sleep || {};
    state.cfg.sleep.enabled = e.target.checked;
    markDirty();
  };
  $("#sleepMinutes").onchange = (e) => {
    state.cfg.sleep = state.cfg.sleep || {};
    state.cfg.sleep.minutes = Math.max(1, parseInt(e.target.value, 10) || 5);
    markDirty();
  };
  $("#autostartToggle").onchange = async (e) => {
    const target = e.target;
    const want = target.checked;
    target.disabled = true;
    try {
      await updateDesktop({ autostart: want });
      toast(want ? t("ui.autostart_on_toast") : t("ui.autostart_off_toast"), "ok");
    } catch (err) {
      target.checked = !want;
      toast(t("ui.autostart_failed_toast") + err.message, "bad");
    } finally {
      const auto = (state.desktop && state.desktop.autostart) || {};
      target.disabled = !auto.supported;
    }
  };
  $("#adminAutostartToggle").onchange = async (e) => {
    const target = e.target;
    const want = target.checked;
    // 未提权时后端要靠 UAC 弹窗创建/删除计划任务，先说清楚会发生什么。
    // 关闭提权同样要删任务（HIGHEST 任务普通权限删不掉），也会弹 UAC。
    const auto = (state.desktop && state.desktop.autostart) || {};
    if (!auto.is_admin && (want || auto.admin)) {
      const hint = want
        ? t("ui.autostart_uac_create")
        : t("ui.autostart_uac_delete");
      if (!confirm(hint)) {
        target.checked = !want;
        return;
      }
    }
    target.disabled = true;
    try {
      await updateDesktop({ admin_autostart: want });
      toast(want ? t("ui.autostart_admin_on_toast") : t("ui.autostart_admin_off_toast"), "ok");
    } catch (err) {
      target.checked = !want;
      toast(t("ui.autostart_admin_failed") + err.message, "bad");
    } finally {
      const auto = (state.desktop && state.desktop.autostart) || {};
      target.disabled = !auto.admin_supported || !auto.enabled;
    }
  };
  $("#minimizedToggle").onchange = async (e) => {
    const target = e.target;
    const want = target.checked;
    target.disabled = true;
    try {
      await updateDesktop({ start_minimized: want });
      toast(want ? t("ui.minimized_on_toast") : t("ui.minimized_off_toast"));
    } catch (err) {
      target.checked = !want;
      toast(err.message, "bad");
    } finally {
      target.disabled = false;
    }
  };
  $("#closeMinimizeToggle").onchange = async (e) => {
    const target = e.target;
    const minimize = target.checked;
    target.disabled = true;
    try {
      await updateDesktop({ close_button_behavior: minimize ? "minimize" : "exit" });
      toast(minimize ? t("ui.close_minimize_toast") : t("ui.close_exit_toast"));
    } catch (err) {
      target.checked = !minimize;
      toast(err.message, "bad");
    } finally {
      target.disabled = false;
    }
  };
  $("#notifyDisconnectToggle").onchange = async (e) => {
    const target = e.target;
    const want = target.checked;
    target.disabled = true;
    try {
      await updateDesktop({ notify_on_disconnect: want });
      toast(want ? t("ui.notify_disconnect_on_toast") : t("ui.notify_disconnect_off_toast"));
    } catch (err) {
      target.checked = !want;
      toast(err.message, "bad");
    } finally {
      target.disabled = false;
    }
  };
  $("#btnRestartAdmin").onclick = async () => {
    const target = $("#btnRestartAdmin");
    target.disabled = true;
    try {
      const res = await fetch("/api/desktop/restart-admin", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw new Error(data.error || t("ui.elevate_failed"));
      toast(t("ui.elevate_started"), "ok");
    } catch (err) {
      toast(t("ui.elevate_failed_detail") + (err.message || err), "bad");
      target.disabled = false;
    }
  };
  $("#btnQuitHost").onclick = async () => {
    if (!window.confirm(t("ui.quit_confirm"))) return;
    const target = $("#btnQuitHost");
    target.disabled = true;
    try {
      const res = await fetch("/api/quit", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || t("ui.quit_failed"));
      toast(t("ui.quit_done"), "ok");
    } catch (err) {
      toast(t("ui.quit_failed_detail") + (err.message || err), "bad");
      target.disabled = false;
    }
  };
  $("#btnShowWindow").onclick = async () => {
    const target = $("#btnShowWindow");
    target.disabled = true;
    try {
      const res = await fetch("/api/show-window", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || t("ui.restore_failed"));
      toast(t("ui.show_window"), "ok");
      await refreshDesktop();
    } catch (err) {
      toast(t("ui.restore_failed_detail") + (err.message || err), "bad");
      target.disabled = false;
    }
  };
  const devAction = async (act, okText, confirmText) => {
    if (!state.selected) return;
    if (otaBusy()) {
      toast(t("ui.cmd_locked_ota"), "bad");
      return;
    }
    // WS-732：按钮已置灰，这里再判一次，兜底键盘触发 / 状态刚变的那一拍。
    if (portalBlocked(state.selected)) {
      toast(t("ui.portal_action_title"), "bad");
      return;
    }
    if (confirmText && !window.confirm(confirmText)) return;
    try {
      const r = await api(`/api/device/${encodeURIComponent(state.selected)}/${act}`, { method: "POST" });
      toast(r.sent === false ? t("ui.cmd_not_sent_offline") : okText, r.sent === false ? "bad" : "ok");
    } catch (e) {
      toast(e.message, "bad");
    }
  };
  // 布局切换。只改本地配置，点「应用配置」才下发；
  // 下发后重新渲染按键卡片与编码器页，切换立刻可见。
  $$("input[name='layout']").forEach((el) => {
    el.onchange = () => {
      if (!el.checked) return;
      setLayout(Number(el.value) === LAYOUT_12KEY ? LAYOUT_12KEY : LAYOUT_ENCODER);
    };
  });
  // WS-672：手势开关同样只改本地配置（CFG:GESTURE 由「应用配置」下发），
  // 关掉后双击第 10 个输入只当普通按键，不再重启进配网。
  const gestureToggle = $("#layoutGesture");
  if (gestureToggle) {
    gestureToggle.onchange = () => {
      if (!state.cfg) return;
      state.cfg.gesture_enabled = !!gestureToggle.checked;
      markDirty();
    };
  }
  // WS-740：hero 铅笔 → 原地编辑别名。Enter 保存、Esc 取消；IME 组词中
  // 的 Enter 交给输入法（isComposing），不提交；保存中两个按钮都禁用。
  $("#btnRenameDevice").onclick = () => openAliasEditor();
  $("#btnAliasSave").onclick = () => saveAlias();
  $("#btnAliasCancel").onclick = () => closeAliasEditor();
  const aliasInput = $("#devAliasInput");
  if (aliasInput) {
    aliasInput.onkeydown = (e) => {
      const action = aliasKeyAction(e);
      if (!action) return;
      e.preventDefault();
      if (action === "save") saveAlias();
      else closeAliasEditor();
    };
  }
  $("#btnPing").onclick = () => devAction("ping", t("ui.ping_sent"));
  // WS-753：恢复默认只改本机草稿；确认后由「应用配置」下发。
  const resetDefaultsBtn = $("#btnResetDefaults");
  if (resetDefaultsBtn) {
    resetDefaultsBtn.onclick = () => requestResetDefaults();
  }
  // 手动刷新运行状态（等待设备回 SYS: 行，不弹 toast）。
  $("#btnSysRefresh").onclick = async () => {
    const btn = $("#btnSysRefresh");
    if (!state.selected) {
      toast(t("ui.no_device_selected_short"), "bad");
      return;
    }
    btn.disabled = true;
    try {
      await loadSysinfo(state.selected);
    } finally {
      btn.disabled = false;
    }
  };
  // 「读取设备配置」等设备回报后再回填表单；dirty 时先确认。
  $("#btnRefresh").onclick = () => readDeviceConfig(state.selected);
  // WS-512/WS-584：popover 里的「从设备读取」复用同一条回读路径 —— OTA 锁与
  // 「有未下发修改」的确认都在 readDeviceConfig 里，不另起一套。读成功后浮层
  // 收起来：徽标已经变成「已同步」，没有继续摊开的理由。
  $("#btnUntrustedRead").onclick = async () => {
    const r = await readDeviceConfig(state.selected);
    if (r && r.ok) closeCfgPopover(true);
  };
  $("#btnPortal").onclick = () => devAction(
    "portal",
    t("ui.portal_toast"),
    t("ui.portal_confirm"),
  );
  $("#btnReboot").onclick = () => devAction(
    "reboot",
    t("ui.reboot_toast"),
    t("ui.reboot_confirm"),
  );
  // WS-707：手动休眠。确认框与按钮门控都读休眠卡那份可唤醒数据，
  // 所以「只有这些键能叫醒它」的承诺与 #sleepWake 逐字一致。
  $("#btnSleepNow").onclick = () => requestSleepNow();
  // clear the persisted host binding so a new central can take over.
  $("#btnClearBond").onclick = async () => {
    if (!state.selected) return;
    if (!window.confirm(t("ui.clear_bond_confirm"))) return;
    const btn = $("#btnClearBond");
    btn.disabled = true;
    try {
      const r = await api(`/api/device/${encodeURIComponent(state.selected)}/clearbond`, { method: "POST" });
      if (r.sent === false) {
        toast(t("ui.cmd_not_sent_offline"), "bad");
        return;
      }
      toast(t("ui.clear_bond_sent"), "ok");
      // The device ACKs on the same CFG channel; give it a moment then refresh.
      setTimeout(() => {
        if (state.selected) api(`/api/device/${encodeURIComponent(state.selected)}/refresh`, { method: "POST" });
      }, 500);
    } catch (e) {
      toast(t("ui.clear_bond_failed") + (e.message || e), "bad");
    } finally {
      btn.disabled = false;
    }
  };
  // OTA 的入口与向导按钮由 bindOtaWizard() 统一绑定。

  const initialTab = new URLSearchParams(location.search).get("tab");
  if (initialTab) {
    const tab = document.querySelector(`.tab[data-tab="${initialTab}"]`);
    if (tab) tab.click();
  }

  await refreshDesktop();
  await pollStatus();
  startPolling();
  // 窗口隐藏（最小化到托盘）时暂停轮询，恢复可见时立刻刷新一次。
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopPolling();
      return;
    }
    pollStatus();
    pollLog();
    pollOta();
    startPolling();
  });
}

/* ---------------- OTA ---------------- */

function selectedDevice() {
  return state.devices.find((d) => d.dev_id === state.selected) || null;
}

/** 滚动构建的版本号（``0.0.0+main.<sha>``）→ 7 位提交号；正式版返回 ""。
    滚动版的 semver 对用户没有意义，统一用提交号标识（WS-577 验收 3）。 */
function rollingSha(v) {
  const m = /^0\.0\.0\+main\.([0-9a-f]{7,40})$/i.exec(String(v || "").trim());
  return m ? m[1].slice(0, 7) : "";
}

function fmtVersion(v) {
  if (!v) return t("ui.unknown");
  const s = String(v);
  const sha = rollingSha(s);
  if (sha) return t("update.nightly_version", { sha });
  return /^v/i.test(s) ? s : "v" + s;
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + " MB";
  if (v >= 1024) return Math.round(v / 1024) + " KB";
  return v + " B";
}

/** 从 ota_*.bin 文件名里取版本号，作为镜像描述读取失败时的兜底。 */
function otaVersionFromName(name) {
  const base = String(name || "").split(/[\\/]/).pop();
  const m = /_v([0-9][0-9A-Za-z.\-]*)\.bin$/i.exec(base);
  return m ? m[1] : "";
}

/** 读 ESP-IDF app descriptor 里的 version 字段（0x20 + 16，32 字节）。 */
function parseOtaVersion(buffer) {
  if (!buffer || buffer.byteLength < 0x50) return "";
  const raw = new Uint8Array(buffer, 0x30, 32);
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) break;
    if (raw[i] < 0x20 || raw[i] > 0x7e) return "";
    out += String.fromCharCode(raw[i]);
  }
  return out.trim();
}

/** 前端预检：与后端 /api/ota 的 app-only 校验保持一致，后端仍是最终裁决。 */
function localOtaImageError(buffer, size) {
  if (!buffer) return t("ota.unreadable_file");
  if (size < 0x30) return t("ota.too_small");
  const b = new Uint8Array(buffer);
  if (b[0] !== 0xe9) return t("ota.not_esp_image");
  if (!(b[32] === 0x32 && b[33] === 0x54 && b[34] === 0xcd && b[35] === 0xab)) {
    return t("ota.merged_pack");
  }
  return "";
}

async function sha256Hex(buffer) {
  if (!(window.crypto && crypto.subtle)) return "";
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function otaPaneStep(ota) {
  if (!ota) return "pick";
  if (["starting", "uploading"].includes(ota.status)) return "upload";
  if (["done", "error", "cancelled"].includes(ota.status)) return "result";
  return state.otaStep === "confirm" ? "confirm" : "check";
}

function showOtaPane(step) {
  $$("#otaModal .ota-pane").forEach((p) => { p.hidden = p.dataset.pane !== step; });
  const order = ["pick", "check", "confirm", "upload"];
  const activeIdx = step === "result" ? 3 : Math.max(0, order.indexOf(step));
  $$("#otaModal .ota-step-dot").forEach((d) => {
    const i = order.indexOf(d.dataset.step);
    d.classList.toggle("active", i === activeIdx);
    d.classList.toggle("done", i < activeIdx);
  });
}

/* ---------- WS-684：OTA 降级前的媒体键兼容性 ----------
 *
 * 判定本身在 static/ota_compat.js（纯函数，Node 测试直接 import）。这里只做
 * 三件事：把页面状态喂进去、把结果记到 state.ota.risk、按结果渲染两处 UI。
 * 全程不发 CFG: / CMD:，也不改 /api/ota 契约。 */

/** 本机存档能否作为判定依据：没有存档，或存档未确认且本会话没读过设备 → 不能。 */
function otaCfgUsable() {
  const cfg = state.cfg;
  if (!cfg) return false;
  return !(cfg.trusted === false && !state.sessionRead[state.selected]);
}

/**
 * 目标版本的降级风险。
 *
 * 判定只认**设备现状**（`bucketFor(id).applied`：全量生效或读设备后写回的
 * 快照），不读按键抽屉里未下发的草稿。否则用户照提示把媒体键改成键盘键、
 * 却没点「应用配置」，重开向导拦截就消失，而设备 NVS 仍是媒体键，降级后
 * 照样打出错字符（WS-688）；反向也会误拦刚选媒体键但未下发的草稿。
 * 没有快照时才退回本机存档，存档同样不可用时按「缺存档」判，交给 UI 提示。
 */
function otaRiskFor(ota) {
  if (!ota) return null;
  const b = state.selected ? bucketFor(state.selected) : null;
  // 信任门必须先过，再把快照当设备真值（WS-689）：首次打开一台没有存档的设备
  // 时，/api/config 返回的是 host 默认配置（`trusted:false`），前端会立刻把它
  // 种进 `applied`（见 :1219 与设备切换分支）。若先看 `applied` 再判信任，
  // `snapshot` 永远存在 —— 「无法判断」这条真实页面里再也出不来，还可能拿
  // 未确认的默认值下 block/ok 的确定结论。
  const usable = otaCfgUsable();
  const snapshot = (usable && b && b.applied) || null;
  const cfgForRisk = snapshot || (usable ? state.cfg : null);
  const risk = window.OtaCompat.otaMediaDowngradeRisk(
    ota.version,
    cfgForRisk,
    state.mediaBase,
    {
      // 文案复用现有函数：inputTitle 给「按键 4」，keyHidText 给「播放/暂停」。
      // 标题也要取快照：12 键 / 编码器两种布局下第 10 个输入的名字不同。
      title: (i) => inputTitle(i, cfgForRisk),
      label: (item) => keyHidText(item),
    },
  );
  if (!usable && risk.level === "unknown") risk.reason = "untrusted";
  return risk;
}

/** 重算并写回 state.ota.risk；受影响输入变了就要求重新勾选（旧勾选不再作数）。 */
function recomputeOtaRisk(ota) {
  const target = ota || state.ota;
  if (!target) return;
  const sig = (r) => (r && r.level === "block" ? r.affected.map((a) => a.idx).join(",") : r ? r.level : "");
  const before = sig(target.risk);
  target.risk = otaRiskFor(target);
  if (before !== sig(target.risk)) target.ack = false;
}

/** block 且未勾选 —— 两处按钮与三条入口（下一步 / 开始 / 重试）共用的唯一判据。 */
function otaRiskUnacked(ota) {
  return !!(ota && ota.risk && ota.risk.level === "block" && !ota.ack);
}

/** 读到设备真值后重算风险（由 readDeviceConfig 的成功分支调用，不轮询）。 */
function refreshOtaRisk() {
  if (!state.ota || otaBusy()) return;
  recomputeOtaRisk(state.ota);
  const modal = $("#otaModal");
  if (modal && !modal.hidden) renderOta();
}

/* ---------- WS-788：OTA 镜像 chip_id vs 设备芯片 ----------
 *
 * 判定本身在 static/ota_chip.js（纯函数，Node 测试直接 import 同一份文件）。
 * 这里只做三件事：取设备芯片、算一次匹配、写第四行与按钮门控。
 * 全程不发 CFG: / CMD:，也不改 /api/ota 契约。 */

/**
 * 判芯片用的设备芯片。
 *
 * 只认设备 `VERSION:` 上报后存档的 `fw.chip`（`/api/status` 的 `fw.chip`
 * 是同一份来源）。**不取** `state.cfg.chip`，更不给 `|| "ESP32"` 兜底：
 * 未存档的 C3 会被猜成 ESP32，把合法升级挡掉。取不到就是空串 → unknown。
 */
function otaDeviceChip() {
  const sel = selectedDevice();
  return String(
    (state.cfg && state.cfg.fw && state.cfg.fw.chip)
      || (sel && sel.fw && sel.fw.chip)
      || "",
  ).trim();
}

/** 当前文件 × 当前设备的芯片结论；镜像头没读到就按未知。 */
function otaChipMatchForDevice(ota) {
  if (!ota || !window.OtaChip) {
    return {
      level: "unknown", block: false, reason: "image", imageKnown: false,
      imageName: "", imageHex: "", deviceName: "", deviceKnown: false, prefix: "",
    };
  }
  return window.OtaChip.otaChipMatch(ota.imageChip, otaDeviceChip());
}

/** 第四行「芯片」的文案；error 文案单独走 error.ota_chip_*。 */
function otaChipRowText(match) {
  if (!match || match.level === "unknown") {
    // WS-792: 表外 id 且设备已知时会阻断升级，行内也要写明，别让读者以为只是提醒。
    const blocked = match && match.reason === "image" && match.block;
    const base = blocked
      ? `${t("ota.chip_unknown")} · ${t("ota.chip_blocked")}`
      : t("ota.chip_unknown");
    if (!match) return base;
    // 表外 id 补原始十六进制；设备未知但镜像已知时补镜像名，便于对照。
    const prefix = match.imageKnown ? match.imageName : match.imageHex;
    return prefix ? `${prefix} · ${base}` : base;
  }
  if (match.level === "mismatch") {
    return t("ota.chip_mismatch", { image: match.imageName, device: match.deviceName });
  }
  return t("ota.chip_ok", { image: match.imageName });
}

/** 会阻断升级的芯片错误文案（mismatch / 表外 id）；不阻断时为空串。 */
function otaChipErrorText(match) {
  if (!match || !match.block) return "";
  if (match.level === "mismatch") {
    return t("error.ota_chip_mismatch", {
      image: match.imageName,
      device: match.deviceName,
      prefix: match.prefix,
    });
  }
  // reason === "image"：镜像头 chip_id 不在已知表，无法确认它是不是这颗芯片。
  return t("error.ota_chip_unknown", {
    hex: match.imageHex,
    device: match.deviceName,
    prefix: match.prefix,
  });
}

/** 校验步骤的兼容性区块 + 确认页的兜底红字。 */
function renderOtaCompat(ota, connected) {
  const box = $("#otaCompat");
  if (!box) return;
  const risk = ota && ota.risk ? ota.risk : null;
  const level = risk ? risk.level : "ok";
  const affected = (risk && risk.affected) || [];

  box.dataset.state = level;
  box.hidden = level === "ok";
  $("#otaCompatList").textContent = "";
  $("#otaRiskAckRow").hidden = true;
  $("#btnOtaCompatRead").hidden = true;

  const title = $("#otaCompatTitle");
  const body = $("#otaCompatBody");
  const hint = $("#otaCompatHint");
  title.textContent = "";
  body.textContent = "";
  hint.textContent = "";

  if (level === "block") {
    title.textContent = t("ota.compat_block_title", {
      version: fmtVersion(ota.version),
    });
    body.textContent = t("ota.compat_block_body");
    hint.textContent = t("ota.compat_block_hint");
    const list = $("#otaCompatList");
    affected.forEach((it) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ota-compat-item";
      btn.dataset.idx = String(it.idx);
      btn.textContent = it.title + " · " + it.keyLabel;
      btn.onclick = () => {
        // 先关向导再跳：抽屉在按键页上，向导留着会挡视线、也会让焦点打偏。
        closeOtaWizard();
        focusPendingItem({ field: "keys", tab: "keys", index: it.idx });
      };
      list.appendChild(btn);
    });
    $("#otaRiskAckRow").hidden = false;
    $("#otaRiskAck").checked = !!ota.ack;
  } else if (level === "unknown") {
    const untrusted = risk.reason === "untrusted";
    title.textContent = t(untrusted ? "ota.compat_untrusted_title" : "ota.compat_unknown_title");
    body.textContent = t(untrusted ? "ota.compat_untrusted_body" : "ota.compat_unknown_body");
    if (untrusted) {
      const read = $("#btnOtaCompatRead");
      read.hidden = false;
      // 离线时按本机存档判定没有意义，但按钮留着说明原因（title）。
      read.disabled = !connected;
      read.title = connected ? "" : t("ota.compat_read_offline");
    }
  }

  const confirmEl = $("#otaConfirmCompat");
  if (!confirmEl) return;
  const blocked = level === "block" && affected.length > 0;
  confirmEl.hidden = !blocked;
  confirmEl.textContent = blocked
    ? t("ota.compat_confirm", {
      version: fmtVersion(ota.version),
      count: affected.length,
    })
    : "";
}

function renderOta() {
  const modal = $("#otaModal");
  const ota = state.ota;
  if (!ota) {
    // The wizard's first step ("pick") has no OTA session yet.  Closing here
    // would make openOtaWizard() hide the modal it just opened, so the OTA
    // button looked dead on a fresh app.
    if (state.otaStep === "pick" && modal && !modal.hidden) {
      showOtaPane("pick");
      applyOtaLock();
      return;
    }
    state.otaStep = null;
    if (modal && !modal.hidden) closeOtaWizard();
    applyOtaLock();
    return;
  }

  // 芯片结论每轮重算一次：设备芯片取当前选中的设备，切设备 / 重连 / 重新
  // 读配置后 renderOta 会被调用，这里不需要额外的轮询或缓存失效逻辑。
  const chipMatch = otaChipMatchForDevice(ota);
  ota.chipDevice = otaDeviceChip();

  let step = otaPaneStep(ota);
  // 已停在确认页却换了芯片：不能带着上一台的「通过」继续，退回校验页。
  if (step === "confirm" && chipMatch.block) {
    state.otaStep = "check";
    step = otaPaneStep(ota);
  }
  state.otaStep = step;
  showOtaPane(step);

  const sel = selectedDevice();
  const connected = !!(sel && sel.connected);

  /* 1 / 2. 选择文件与校验 */
  $("#otaCheckName").textContent = ota.filename || "—";
  $("#otaCheckSize").textContent = formatBytes(ota.total);
  const checking = ota.status === "checking";
  $("#otaCheckSha").textContent = ota.sha256
    || (checking ? t("ota.calculating") : t("ota.no_local_hash"));
  const bad = ota.status === "invalid";
  $("#otaCheckState").textContent = bad
    ? t("ota.check_failed") : checking ? t("ota.checking") : t("ota.check_ok");
  $("#otaCheckState").className = "ota-check-state " + (bad ? "bad" : ota.status === "ready" ? "ok" : "");
  // WS-788：第四行「芯片」。只有「能比出结论且不对」才标红并写可执行错误；
  // 设备芯片未知时只提示。镜像本身没通过校验时不叠芯片噪声。
  const chipBlocked = chipMatch.block && ota.status === "ready";
  const chipEl = $("#otaCheckChip");
  if (chipEl) {
    // 还在算校验和时镜像头已经读到了；显示「—」避免闪一条「无法确认」。
    chipEl.textContent = checking ? "—" : otaChipRowText(chipMatch);
    chipEl.classList.toggle("bad", chipBlocked);
  }
  const chipError = chipBlocked ? otaChipErrorText(chipMatch) : "";
  $("#otaCheckError").hidden = !bad && !chipError;
  $("#otaCheckError").textContent = bad ? (ota.imageError || "") : chipError;
  // WS-684：目标固件不支持媒体键时，勾选前不允许进确认页。
  // WS-788：镜像芯片与当前设备不符（或镜像 id 表外）时同样不许进 ——
  // 连确认页都不该到，更不该发任何 /api/ota/ 请求。
  $("#btnOtaNext").disabled = ota.status !== "ready"
    || otaRiskUnacked(ota) || chipMatch.block;
  renderOtaCompat(ota, connected);

  /* 3. 确认页：设备名 + 当前版本 → 新版本 + 不可断电提示 */
  const devName = devDisplayName(state.cfg) || devDisplayName(sel) || state.selected || "—";
  $("#otaConfirmDevice").textContent = `${devName}${t(connected ? "ui.connected_suffix" : "ui.disconnected_suffix")}`;
  const currentVersion = (sel && sel.fw && sel.fw.version)
    || (state.cfg && state.cfg.fw && state.cfg.fw.version) || "";
  $("#otaConfirmVersions").textContent =
    `${fmtVersion(currentVersion)} → ${ota.version ? fmtVersion(ota.version) : t("ota.version_not_in_name")}`;
  $("#otaConfirmFile").textContent = `${ota.filename || "—"} · ${formatBytes(ota.total)}`;
  $("#otaConfirmSha").textContent = ota.sha256 || "—";
  $("#btnOtaStart").disabled = !connected || otaRiskUnacked(ota)
    || chipMatch.block;

  /* 4. 上传 / 结果 */
  const shaLine = ota.sha256 ? ` · SHA256 ${ota.sha256}` : "";
  if (ota.status === "done") {
    $("#otaResultTitle").textContent = t("ota.success");
    $("#otaResultTitle").className = "ota-result-title ok";
    $("#otaResultDetail").textContent = t("ota.result_done_line", {
      file: ota.filename || "",
      size: formatBytes(ota.total),
    });
    $("#otaResultHint").textContent = ota.sha256
      ? t("ota.success_hint_sha", { sha: ota.sha256 })
      : t("ota.success_hint");
    $("#btnOtaRetry").hidden = true;
    $("#btnOtaDone").textContent = t("ota.done");
  } else if (ota.status === "error") {
    $("#otaResultTitle").textContent = t("ota.failed");
    $("#otaResultTitle").className = "ota-result-title bad";
    $("#otaResultDetail").textContent = ota.error || t("ui.unknown_error");
    $("#otaResultHint").textContent = ota.sha256
      ? t("ota.failed_hint_sha", { sha: ota.sha256 })
      : t("ota.failed_hint");
    $("#btnOtaRetry").hidden = !state.otaFile;
    $("#btnOtaDone").textContent = t("ota.close");
  } else if (ota.status === "cancelled") {
    $("#otaResultTitle").textContent = t("ota.cancelled");
    $("#otaResultTitle").className = "ota-result-title";
    $("#otaResultDetail").textContent = t("ota.result_cancelled_line", { file: ota.filename || "" });
    $("#otaResultHint").textContent = t("ota.cancel_sent");
    $("#btnOtaRetry").hidden = !state.otaFile;
    $("#btnOtaDone").textContent = t("ota.close");
  }

  const acked = ota.acked != null ? ota.acked : ota.sent != null ? ota.sent : 0;
  $("#otaStatusText").textContent =
    ota.status === "starting" ? t("ota.phase_starting")
      : ota.status === "uploading" ? t("ota.phase_uploading") : t("ota.phase_preparing");
  $("#otaFileLine").textContent = `${ota.filename || ""} · ${formatBytes(ota.total)}${shaLine}`;
  $("#otaProgressBar").style.width = (ota.percent || 0) + "%";
  $("#otaHint").textContent = ota.status === "starting"
    ? t("ota.entering_mode")
    : t("ota.progress_line", {
      acked, total: ota.total || 0, percent: ota.percent || 0,
    });

  applyOtaLock();
}

/* OTA lock: while firmware is being written the deck's configuration and
   device commands are frozen — a concurrent CFG:/CMD: write would interleave
   with the binary stream and corrupt the image.
   入口按钮不锁：关闭向导后仍可用它重新打开查看进度。 */
function otaBusy() {
  return !!(state.ota && (state.ota.status === "starting" || state.ota.status === "uploading"));
}

function applyOtaLock() {
  const busy = otaBusy();
  ["btnApply", "btnPing", "btnRefresh", "btnPortal", "btnReboot", "btnClearBond",
   "btnSysRefresh", "btnSleepNow"]
    .forEach((id) => {
      const el = $("#" + id);
      if (el) el.disabled = busy;
    });
  // 「以设备为准」按钮是运行时动态生成的，OTA 期间同样要锁住。
  $$(".accept-device-value").forEach((el) => {
    el.disabled = busy;
  });
  // WS-512：提示条的「从设备读取」自己判断连接/OTA，这里只让它重算一次状态。
  renderCfgStatus();
  // 上面按 busy 一刀切地写 disabled 会盖掉休眠按钮自己的门控：OTA 一结束就会
  // 点亮一个门控不过的按钮。按当前事实重算一次，OTA 期间也一样置灰（门控里
  // 也判 otaBusy()）。
  renderSleepNow();
  // WS-732：同上——OTA 结束不能顺手点亮「配网中」那颗按钮。
  applyPortalLock();
  // WS-753：恢复默认按钮同时受 OTA / 配网 / 芯片未知门控，统一重算一次。
  renderResetDefaults();
}

/* WS-732: 配网中的按钮门控。
 *
 * 设备进了配网模式就收不到任何 CFG:/CMD:，这几颗按钮点下去只会得到一条
 * 「未发送」。与其让用户以为设备坏了，不如置灰并写清原因。设备回来后记录被
 * 清除，下一次轮询自动恢复可点。
 *
 * 置灰集合只列这台设备上的动作；「从设备读取」等入口自己还会判连接状态，
 * 这里不重复实现，只补一条统一的 title。
 */
const PORTAL_BUTTONS = ["btnApply", "btnPing", "btnRefresh", "btnPortal", "btnReboot"];

/** 这台设备现在是否在配网中（供按钮门控与点击前的兜底判断共用）。 */
function portalBlocked(devId) {
  const id = devId === undefined ? state.selected : devId;
  const dev = state.devices.find((d) => d.dev_id === id) || null;
  return window.PortalState.blocksActions(dev);
}

/** 按配网状态更新按钮的可用态与 title；OTA 锁优先，绝不替它解锁。 */
function applyPortalLock() {
  const dev = state.devices.find((d) => d.dev_id === state.selected) || null;
  const on = window.PortalState.blocksActions(dev);
  const title = window.PortalState.actionTitle(dev);
  PORTAL_BUTTONS.forEach((id) => {
    const el = $("#" + id);
    if (!el) return;
    if (on) {
      el.disabled = true;
      el.title = title || "";
    } else {
      // 没有 title 的按钮保持原样：不要在这里写空 title 属性。
      if (el.title) el.title = "";
      if (!otaBusy()) el.disabled = false;
    }
  });
  // 「现在休眠」的门控自己判 otaBusy / 未连接 / 版本，配网时补一条更准确的
  // 原因（见 sleepNowGate），并且 OTA 结束后同样要重算。
  renderSleepNow();
  // WS-753：恢复默认按钮同样在配网中不可用，理由与其它设备动作一致。
  renderResetDefaults();
}

/** 按键页标题下的一行提示：配网中看到的是上次存档。 */
function renderPortalNote() {
  const el = $("#keysPortalNote");
  if (!el) return;
  const dev = state.devices.find((d) => d.dev_id === state.selected) || null;
  const text = window.PortalState.keysNote(dev);
  el.textContent = text;
  el.hidden = !text;
}

/* ---------------- WS-753：恢复默认设备设置 ----------------
 *
 * 只改本机草稿：默认值全部来自后端 /api/device/<id>/reset-defaults，JS 里
 * 没有第二份引脚/键码表（否则两份默认值迟早漂移）。用户确认后写回
 * state.cfg 并 markDirty()，500 ms 自动保存接管；下发仍要用户点「应用配置」。
 */
const RESET_FIELD_ORDER = ["pins", "keys", "layout", "encoder_mode",
  "encoder_inverted", "gesture_enabled", "sleep"];

/** 能不能点「恢复默认设备设置…」；不能时返回 i18n key 作原因。 */
function resetDefaultsGate() {
  if (!state.selected || !state.cfg) {
    return { ok: false, reason: "ui.reset_defaults_gate_no_device" };
  }
  if (otaBusy()) return { ok: false, reason: "ui.locked_ota" };
  // WS-732：配网中连 CFG: 都发不出去，恢复后也应用不了，先置灰。
  if (portalBlocked(state.selected)) {
    return { ok: false, reason: "ui.portal_action_title" };
  }
  // 芯片未知时拒绝，绝不按 ESP32 猜：C3 的 0–8 与经典 ESP32 的
  // 13,12,… 完全不同，猜错等于把一台好设备写成不响应。
  if (!String((state.cfg || {}).chip || "").trim()) {
    return { ok: false, reason: "ui.reset_defaults_gate_chip" };
  }
  return { ok: true, reason: "" };
}

/** 重绘按钮与置灰原因；OTA / 配网 / 选设备 / 刷新设备信息后都要调一次。 */
function renderResetDefaults() {
  const btn = $("#btnResetDefaults");
  if (!btn) return;
  const gate = resetDefaultsGate();
  btn.disabled = !gate.ok;
  btn.title = gate.ok ? "" : t(gate.reason);
}

/** 引脚数组 → "0, 1, 2, …"；空值不占位。 */
function resetPinsText(pins) {
  const list = (Array.isArray(pins) ? pins : [])
    .filter((v) => v !== null && v !== undefined && v !== "");
  return list.length ? list.join(", ") : t("ui.reset_defaults_empty");
}

/** 前 count 个输入的键名 → "F13–F22"（连续 F 键才压成区间）。 */
function resetKeyLabels(keys, count) {
  const labels = (Array.isArray(keys) ? keys : []).slice(0, count)
    .map((k) => (k && typeof k.label === "string" ? k.label.trim() : ""));
  if (!labels.length) return t("ui.reset_defaults_empty");
  const nums = labels.map((label) => {
    const m = /^F(\d+)$/.exec(label);
    return m ? Number(m[1]) : null;
  });
  const consecutive = nums.every((n, i) => n !== null && (i === 0 || n === nums[i - 1] + 1));
  if (consecutive && labels.length > 1) {
    return `${labels[0]}–${labels[labels.length - 1]}`;
  }
  if (consecutive && labels.length === 1) return labels[0];
  return labels.filter(Boolean).join(", ") || t("ui.reset_defaults_empty");
}

/** 前 count 个输入里有没有修饰键（确认框要说明「修饰键清零」）。 */
function resetKeyMods(keys, count) {
  return (Array.isArray(keys) ? keys : []).slice(0, count)
    .some((k) => k && Number(k.mods || 0) !== 0);
}

/**
 * 前 count 个可见输入的 code / label / mods 是否有变化（WS-757）。
 *
 * 后端按 12 项算 ``changed``，10 键布局下第 11/12 项的键码变化用户根本看不到；
 * 拿它去列「F13–F22 → F13–F22」这种同值行只会让人以为出了别的问题。
 */
function resetKeysVisibleChanged(before, after, count) {
  const pick = (keys) => (Array.isArray(keys) ? keys : []).slice(0, count)
    .map((k) => [
      (k || {}).code === undefined ? null : Number(k.code),
      String((k || {}).label || ""),
      Number((k || {}).mods || 0),
    ]);
  return !sameJson(pick((before || {}).keys), pick((after || {}).keys));
}

/** 一个恢复项在某一侧（当前 / 默认）的可读值。 */
function resetFieldValue(field, cfg, count) {
  const c = cfg || {};
  switch (field) {
    case "pins":
      return resetPinsText(c.pins);
    case "keys":
      return resetKeyLabels(c.keys, count);
    case "layout":
      return cfgLayout(c) === LAYOUT_12KEY
        ? t("ui.layout_12key_name") : t("ui.layout_encoder_name");
    case "encoder_mode": {
      const mode = Number(((c.encoder || {}).mode));
      const item = ENCODER_MODES.find((m) => m.id === mode) || ENCODER_MODES[0];
      return modeName(item);
    }
    case "encoder_inverted":
      return c.encoder && c.encoder.inverted
        ? t("ui.encoder_dir_inverted") : t("ui.encoder_dir_default");
    case "gesture_enabled":
      return c.gesture_enabled === false
        ? t("ui.reset_defaults_off") : t("ui.reset_defaults_on");
    case "sleep": {
      const sleep = c.sleep || {};
      if (sleep.enabled === false) return t("ui.reset_defaults_off");
      const minutes = Number(sleep.minutes) || 5;
      return t("ui.reset_defaults_sleep_on", { minutes });
    }
    default:
      return "";
  }
}

/**
 * 确认框正文：只列后端说「会变」的项，逐项「当前值 → 默认值」。
 * 12 键、自定义引脚、当前离线各追加一条警告；不改任何状态。
 */
function resetDefaultsConfirmText(preview, before) {
  const after = (preview && preview.cfg) || {};
  const old = before || {};
  const twelve = cfgLayout(old) === LAYOUT_12KEY;
  const count = twelve ? INPUT_COUNT_12KEY : INPUT_COUNT_ENCODER;
  const changed = Array.isArray(preview && preview.changed) ? preview.changed : [];
  const lines = RESET_FIELD_ORDER.filter((f) => changed.indexOf(f) >= 0)
    // WS-757：10 键布局只认前 10 项，避免列出一条同值「按键映射」。
    .filter((f) => f !== "keys" || resetKeysVisibleChanged(old, after, count))
    .map((f) => {
      let to = resetFieldValue(f, after, count);
      if (f === "keys" && resetKeyMods(old.keys, count)) {
        to += t("ui.reset_defaults_mods_note");
      }
      return t("ui.reset_defaults_line", {
        label: t("ui.reset_defaults_field_" + f),
        from: resetFieldValue(f, old, count),
        to,
      });
    });
  let text = t("ui.reset_defaults_confirm", {
    chip: after.chip || old.chip || "",
    fields: lines.join("\n"),
  });
  if (twelve) text += t("ui.reset_defaults_warn_12key");
  if (!sameJson(old.pins, after.pins)) text += t("ui.reset_defaults_warn_pins");
  if (!state.selectedConnected) text += t("ui.reset_defaults_offline");
  return text;
}

/** 把后端返回的草稿写回界面，交给现有的 500 ms 自动保存。 */
function applyResetDefaultsCfg(devId, cfg) {
  state.cfg = cfg;
  const b = bucketFor(devId);
  b.cfg = cfg;
  renderKeys();
  renderEncoder();
  renderPins();
  renderDeviceMeta();
  renderCfgStatus();
  // 布局/引脚变了：可唤醒输入与引脚规则要按新值重算（后端同一份规则）。
  validatePins();
  markDirty();
}

/**
 * 点按钮：后端预览（不落盘）→ 确认框 → 真正写本机存档 → 只改草稿。
 * 全程不发 CFG:；设备与草稿在 await 之间被切换时直接放弃，不串档。
 */
async function requestResetDefaults() {
  if (!state.selected) return;
  const gate = resetDefaultsGate();
  if (!gate.ok) {
    toast(t(gate.reason), "bad");
    return;
  }
  const devId = state.selected;
  // WS-757：先把挂起的自动保存落盘，再让后端以它算默认值。否则点按钮前
  // <500 ms 内改的动作 / 宏还在草稿里，后端返回的旧 cfg 会把这次编辑抹掉。
  cancelPendingSave();
  if (!(await saveConfigFor(devId, state.cfg))) return;
  if (state.selected !== devId) return;
  const before = snapshotCfg(state.cfg);
  const url = `/api/device/${encodeURIComponent(devId)}/reset-defaults`;
  let preview;
  try {
    preview = await api(url, {
      method: "POST",
      body: JSON.stringify({ preview: true }),
    });
  } catch (e) {
    toast(e.error_code === "chip_unknown"
      ? t("ui.reset_defaults_gate_chip") : (e.message || String(e)), "bad");
    return;
  }
  if (state.selected !== devId) return;
  if (preview.already_default) {
    // 已经是默认：只关框，不改草稿、不写日志。
    window.confirm(t("ui.reset_defaults_noop"));
    return;
  }
  if (!window.confirm(resetDefaultsConfirmText(preview, before))) return;
  let result;
  try {
    result = await api(url, { method: "POST", body: JSON.stringify({}) });
  } catch (e) {
    toast(e.error_code === "chip_unknown"
      ? t("ui.reset_defaults_gate_chip") : (e.message || String(e)), "bad");
    return;
  }
  if (state.selected !== devId) return;
  if (result.already_default) {
    toast(t("ui.reset_defaults_noop"));
    return;
  }
  applyResetDefaultsCfg(devId, result.cfg);
  toast(t("ui.reset_defaults_done"), "ok");
}

async function pollOta() {
  if (!state.selected || !otaBusy()) return;
  try {
    const r = await api(`/api/ota/${encodeURIComponent(state.selected)}/progress`);
    if (!r.ok) {
      // The server no longer has the task (app restarted or device gone).
      state.ota = Object.assign({}, state.ota, {
        status: "error",
        error: t("ota.link_lost"),
      });
      state.otaStep = "result";
      toast(t("ota.link_lost"), "bad");
      renderOta();
      return;
    }
    state.ota = Object.assign({}, state.ota, {
      status: r.status,
      sent: r.sent,
      acked: r.acked != null ? r.acked : r.sent,
      total: r.total,
      percent: r.percent,
      error: r.error,
      filename: r.filename || state.ota.filename,
    });
    state.otaStep = ["done", "error", "cancelled"].includes(r.status) ? "result" : "upload";
    if (r.status === "done") {
      toast(t("ota.success_reboot"), "ok");
    } else if (r.status === "error") {
      toast(r.error || t("ota.failed"), "bad");
    }
    renderOta();
  } catch (_) {
    /* ignore network blips */
  }
}

/* ---------- OTA wizard: 选择 → 校验 → 确认 → 上传 / 结果 ---------- */

async function handleOtaFile(file) {
  if (!file) return;
  const otaObj = {
    status: "checking",
    sent: 0,
    acked: 0,
    total: file.size,
    percent: 0,
    error: "",
    imageError: "",
    filename: file.name,
    sha256: "",
    version: otaVersionFromName(file.name),
    // WS-788：镜像头的 chip_id 现在解析一次，比较随当前设备在 renderOta 里做。
    imageChip: null,
    // WS-684：换文件 = 重新开始，旧的「我了解风险」勾选一律作废。
    ack: false,
    risk: null,
  };
  state.ota = otaObj;
  state.otaFile = file;
  state.otaStep = "check";
  renderOta();

  let buffer = null;
  try {
    buffer = await file.arrayBuffer();
  } catch (_) {
    /* 读取失败按校验失败处理 */
  }
  // 用户在这期间换了文件：丢弃这次结果。
  if (state.ota !== otaObj) return;

  let error = "";
  if (!/^ota_[^/\\]+\.bin$/i.test(file.name)) {
    error = t("ota.filename_rule");
  } else {
    error = localOtaImageError(buffer, file.size);
  }
  let sha = "";
  if (buffer) {
    try {
      sha = await sha256Hex(buffer);
    } catch (_) {
      /* 环境不支持时由后端与设备校验 */
    }
  }
  if (state.ota !== otaObj) return;

  otaObj.sha256 = sha;
  otaObj.imageError = error;
  otaObj.version = parseOtaVersion(buffer) || otaObj.version;
  otaObj.imageChip = buffer && window.OtaChip
    ? window.OtaChip.otaImageChip(buffer)
    : null;
  otaObj.status = error ? "invalid" : "ready";
  // WS-684：版本号已确定（镜像描述符优先），才算得出降级风险。
  recomputeOtaRisk(otaObj);
  renderOta();
}

function syncModalOpenClass() {
  const help = $("#helpModal");
  const ota = $("#otaModal");
  const update = $("#updateModal");
  document.body.classList.toggle("modal-open",
    !!((help && !help.hidden) || (ota && !ota.hidden) || (update && !update.hidden)));
}

function closeOtaWizard() {
  const modal = $("#otaModal");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  syncModalOpenClass();
}

function openOtaWizard() {
  const sel = selectedDevice();
  if (!sel || !sel.connected) {
    toast(t("ota.offline"), "bad");
    return;
  }
  if (otaBusy()) {
    state.otaStep = "upload";
  } else if (!state.ota) {
    state.otaStep = "pick";
  } else if (["done", "error", "cancelled"].includes(state.ota.status)) {
    state.otaStep = "result";
  } else if (state.ota.status === "ready" && state.otaStep === "confirm") {
    state.otaStep = "confirm";
  } else {
    state.otaStep = "check";
  }
  // WS-684：期间可能改过按键（例如照着受影响列表把媒体键改成键盘键），
  // 重新打开向导时按当前存档重算一次，避免拿旧结论拦人。
  if (state.ota && state.ota.status === "ready" && !otaBusy()) {
    recomputeOtaRisk(state.ota);
  }
  const modal = $("#otaModal");
  modal.hidden = false;
  syncModalOpenClass();
  renderOta();
  $("#btnOtaClose").focus();
}

function resetOta() {
  state.ota = null;
  state.otaFile = null;
  state.otaStep = null;
  renderOta();
  closeOtaWizard();
}

function retryOta() {
  if (!state.otaFile) {
    state.ota = null;
    state.otaStep = "pick";
    renderOta();
    return;
  }
  state.ota = Object.assign({}, state.ota, {
    status: "ready",
    error: "",
    sent: 0,
    acked: 0,
    percent: 0,
  });
  // WS-684：重试回确认页，但仍按当前存档判定 —— 未勾选时「开始升级」保持
  // 禁用，不能靠重试绕过校验页。
  recomputeOtaRisk(state.ota);
  state.otaStep = "confirm";
  renderOta();
}

function bindOtaWizard() {
  const modal = $("#otaModal");
  const closeBtn = $("#btnOtaClose");
  if (!modal || !closeBtn) return;

  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".bin";
  input.hidden = true;
  input.onchange = () => {
    const file = input.files && input.files[0];
    input.value = "";
    if (file) handleOtaFile(file);
  };
  document.body.appendChild(input);

  const pick = () => {
    input.value = "";
    input.click();
  };

  closeBtn.onclick = () => closeOtaWizard();
  $("#btnOtaPick").onclick = pick;
  $("#btnOtaRepick").onclick = pick;
  $("#btnOtaNext").onclick = () => {
    if (!state.ota || state.ota.status !== "ready" || otaRiskUnacked(state.ota)) return;
    // WS-788：按钮置灰是第一道，这里再判一次，脚本/键盘绕过也进不了确认页。
    if (otaChipMatchForDevice(state.ota).block) {
      state.otaStep = "check";
      renderOta();
      return;
    }
    state.otaStep = "confirm";
    renderOta();
  };
  // WS-684：勾选只解除本文件的拦截；换文件在 handleOtaFile 里复位。
  $("#otaRiskAck").onchange = (e) => {
    if (!state.ota) return;
    state.ota.ack = !!(e && e.target && e.target.checked);
    renderOta();
  };
  $("#btnOtaCompatRead").onclick = () => {
    // 读成功由 readDeviceConfig 的完成分支重算风险（refreshOtaRisk）。
    readDeviceConfig(state.selected);
  };
  $("#btnOtaBack").onclick = () => {
    state.otaStep = "check";
    renderOta();
  };
  $("#btnOtaStart").onclick = startOta;
  $("#btnOtaCancel").onclick = cancelOta;
  $("#btnOtaRetry").onclick = retryOta;
  $("#btnOtaDone").onclick = resetOta;

  modal.onclick = (e) => {
    if (e.target === modal) closeOtaWizard();
  };
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || modal.hidden) return;
    closeOtaWizard();
    e.stopImmediatePropagation();
  });
}

async function startOta() {
  const sel = selectedDevice();
  if (!sel || !sel.connected) {
    toast(t("ota.offline"), "bad");
    return;
  }
  if (!state.ota || state.ota.status !== "ready" || !state.otaFile) {
    toast(t("ota.verify_first"), "bad");
    return;
  }
  // 兜底：按钮可能被脚本/键盘事件绕过，真正发请求前再判一次。
  if (otaRiskUnacked(state.ota)) {
    toast(t("ota.compat_ack_required"), "bad");
    return;
  }
  // WS-788：芯片不符（或镜像 id 表外）时一个 /api/ota/ 请求都不发
  //（服务端还有第二道闸）。
  const chipMatch = otaChipMatchForDevice(state.ota);
  if (chipMatch.block) {
    state.otaStep = "check";
    renderOta();
    toast(otaChipErrorText(chipMatch), "bad");
    return;
  }
  const btn = $("#btnOtaStart");
  btn.disabled = true;
  btn.classList.add("loading");
  btn.setAttribute("aria-busy", "true");
  const form = new FormData();
  form.append("file", state.otaFile);
  try {
    const res = await fetch(`/api/ota/${encodeURIComponent(state.selected)}`, {
      method: "POST",
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      const message = data.error || t("ota.start_failed");
      toast(message, "bad");
      // 失败留在结果页：保留已选文件，方便直接重试。
      state.ota = Object.assign({}, state.ota, { status: "error", error: message });
      state.otaStep = "result";
      renderOta();
      return;
    }
    state.ota = Object.assign({}, state.ota, {
      status: "starting",
      sent: 0,
      acked: 0,
      total: data.total,
      percent: 0,
      error: "",
      filename: data.filename || state.ota.filename,
      sha256: data.sha256 || state.ota.sha256 || "",
    });
    state.otaStep = "upload";
    renderOta();
  } catch (e) {
    const message = t("ota.start_failed_detail") + (e.message || e);
    toast(message, "bad");
    state.ota = Object.assign({}, state.ota, { status: "error", error: message });
    state.otaStep = "result";
    renderOta();
  } finally {
    btn.disabled = false;
    btn.classList.remove("loading");
    btn.removeAttribute("aria-busy");
  }
}

async function cancelOta() {
  if (!state.ota || ["done", "error", "cancelled"].includes(state.ota.status)) {
    resetOta();
    return;
  }
  // In-progress cancel: ask the server to stop the push and tell the device
  // to abort (CMD:OTA_CANCEL), so the device leaves OTA mode immediately
  // instead of waiting for its 30 s inter-chunk timeout.
  if (state.selected && otaBusy()) {
    try {
      const r = await api(`/api/ota/${encodeURIComponent(state.selected)}/cancel`, { method: "POST" });
      if (r.sent === false) {
        toast(t("ota.cancel_undelivered"), "bad");
      } else {
        toast(t("ota.cancel_kept_fw"), "ok");
      }
    } catch (e) {
      toast(t("ota.cancel_failed") + (e.message || e), "bad");
    }
    state.ota = Object.assign({}, state.ota, { status: "cancelled" });
    state.otaStep = "result";
    renderOta();
    return;
  }
  resetOta();
}

/* ================= 在线更新（WS-523） =================
 * 上位机自更新（换 exe）+ 固件 OTA 在线检测/推送。
 * 失败提示一律带中文原因；错误码与 Release 链接在弹窗里可复制。
 */

const updateState = {
  app: null,        // /api/app/update/check 的结果
  appTask: null,    // 上位机更新任务 id
  appChecking: false, // 重新检查中：保留旧结果，只换状态行
  appCheckedAt: null, // 上一次检查完成的时间
  channel: "stable",// 上位机更新通道（stable / rolling）
  // WS-630: 固件通道独立于上位机通道，默认 stable。
  fwChannel: "stable",
  fwChannelLoaded: false, // 已从 /api/status 恢复过持久化通道就不再覆盖
  fw: null,         // /api/firmware/update/check 的结果
  fwTask: null,     // 固件更新设备 id
  fwChecking: false,
  fwCheckedAt: null,
  fwRunning: false, // 固件升级进行中：只有这时显示五步条
  polling: null,    // 进度轮询定时器
};

/** 滚动构建 tag（``main-YYYYMMDD-HHMM``）→ Date（UTC）；解析不了返回 null。 */
function rollingTagDate(tag) {
  const m = /^main-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(String(tag || "").trim());
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
}

/** ISO 时间 → Date；空值/非法值返回 null。 */
function isoDate(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const d = new Date(text);
  return isNaN(d.getTime()) ? null : d;
}

/** ``YYYY-MM-DD HH:MM``（本地时区）。tag 是 UTC，按本地时区展示给用户。 */
function formatBuildTime(date) {
  if (!date || typeof date.getTime !== "function" || isNaN(date.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} `
    + `${p(date.getHours())}:${p(date.getMinutes())}`;
}

/** ``HH:MM:SS``（本地时区），用于「上次检查」与「检查于」。 */
function formatClock(date) {
  if (!date || typeof date.getTime !== "function" || isNaN(date.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/** 滚动版统一标识：``构建 <sha7> · YYYY-MM-DD HH:MM``；拿不到时间时只显示构建号。 */
function rollingBuildLabel(sha, date) {
  const time = formatBuildTime(date);
  return time
    ? t("update.build_label", { sha, time })
    : t("update.build_label_no_time", { sha });
}

/** 滚动版 Release 的时间：优先用 tag 里的 UTC 时间，其次用 published_at。 */
function rollingReleaseDate(r) {
  return rollingTagDate(r && r.tag) || isoDate(r && r.published_at);
}

/** 更新目标的显示文本：滚动版统一「构建 sha · 时间」，正式版显示 vX.Y.Z。 */
function updateTargetText(r) {
  if (!r) return "—";
  if (r.channel === "rolling") {
    const sha = rollingSha(r.latest_version) || rollingSha(r.build)
      || rollingSha(r.current);
    if (sha) return rollingBuildLabel(sha, rollingReleaseDate(r));
    return r.tag || "—";
  }
  return r.latest ? fmtVersion(r.latest) : "—";
}

/** 当前版本显示：滚动版用构建号，和「最新版本」同一种写法。 */
function updateCurrentText(r) {
  if (!r) return "—";
  if (r.channel === "rolling") {
    const sha = rollingSha(r.current);
    if (!sha) return fmtVersion(r.current);
    // 本机装过的滚动版记着 tag，可以直接给出构建时间；没记录时只有
    // 「本地就是最新构建」才能借用 Release 的时间，否则宁可不写时间。
    const latestSha = rollingSha(r.latest_version) || rollingSha(r.build);
    const date = rollingTagDate(r.local_tag)
      || (sha === latestSha ? rollingReleaseDate(r) : null);
    return rollingBuildLabel(sha, date);
  }
  return fmtVersion(r.current);
}

/** 失败提示：中文原因 + 可复制错误码 + Release 链接。 */
function updateErrorText(payload, fallback) {
  const reason = (payload && (payload.error || payload.reason)) || fallback || t("ui.unknown_error");
  const code = (payload && (payload.error_code || payload.reason_code)) || "";
  const url = (payload && payload.release_url) || "";
  const parts = [reason];
  if (code) parts.push(t("ui.update_error_code", { code }));
  if (url) parts.push(t("ui.update_release_page", { url }));
  return parts.join(t("ui.update_error_join"));
}

function setUpdateError(id, payload, fallback) {
  const box = $("#" + id);
  if (!box) return;
  if (!payload) {
    box.hidden = true;
    box.textContent = "";
    return;
  }
  box.hidden = false;
  box.textContent = updateErrorText(payload, fallback);
}

/** 显示/隐藏一组成对的表格行（.k 标签 + .v 值）。 */
function setRowsHidden(selector, hidden) {
  $$(selector).forEach((el) => { el.hidden = !!hidden; });
}

/** 更新内容折叠块：标题随场景变化（本次更新 / 当前版本更新）。 */
function setUpdateNotes(boxId, titleId, bodyId, notes, title) {
  const box = $("#" + boxId);
  const titleEl = $("#" + titleId);
  const body = $("#" + bodyId);
  if (!box || !body) return;
  const text = String(notes || "").trim();
  if (!text) {
    box.hidden = true;
    body.textContent = "";
    return;
  }
  if (titleEl && title) titleEl.textContent = title;
  body.textContent = text;
  box.hidden = false;
}

/** 「上次检查 HH:MM:SS」：只在这一轮检查完成后显示。 */
function renderCheckedAt(id, date) {
  const el = $("#" + id);
  if (!el) return;
  el.hidden = !date;
  el.textContent = date ? t("update.last_checked", { time: formatClock(date) }) : "";
}

/** SHA256 展示：截断 + hover 全文 + 复制按钮。 */
function renderSha(shaId, copyId, sha, visible) {
  const el = $("#" + shaId);
  const btn = $("#" + copyId);
  const text = String(sha || "");
  if (el) {
    el.textContent = text ? text.slice(0, 16) + "…" : "—";
    el.title = text;
  }
  if (btn) btn.hidden = !(visible && text);
}

/** 复制 SHA256：优先 Clipboard API，老浏览器/桌面壳回退到隐藏 textarea。 */
async function copySha(kind) {
  const r = kind === "app" ? updateState.app : updateState.fw;
  const sha = (r && r.asset && r.asset.sha256) || "";
  if (!sha) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(sha);
    } else {
      const area = document.createElement("textarea");
      area.value = sha;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
    }
    toast(t("update.sha_copied"), "ok");
  } catch (e) {
    toast(t("update.copy_failed") + (e && e.message ? e.message : e), "bad");
  }
}

function renderUpdateApp() {
  const r = updateState.app;
  const current = $("#updAppCurrent");
  const latest = $("#updAppLatest");
  const size = $("#updAppSize");
  const st = $("#updAppState");
  const applyBtn = $("#btnUpdateApply");
  const skipBtn = $("#btnUpdateSkip");
  const checkBtn = $("#btnAppCheck");
  const channelSel = $("#updateChannel");
  const rollingWarn = $("#updAppRollingWarn");
  if (!current || !st) return;

  // 通道以 updateState 为准：切换请求还没回来时，旧结果里的 channel
  // 还是上一个通道，不能拿它把用户刚选的值顶回去（验收 8）。
  if (r && r.channel && !updateState.appChecking) updateState.channel = r.channel;
  const channel = updateState.channel;
  if (channelSel && channel) channelSel.value = channel;
  if (rollingWarn) rollingWarn.hidden = channel !== "rolling";

  const checking = !!updateState.appChecking;
  if (checkBtn) {
    checkBtn.disabled = checking;
    checkBtn.classList.toggle("loading", checking);
  }
  renderCheckedAt("updAppCheckedAt", updateState.appCheckedAt);

  if (!r) {
    current.textContent = "—";
    latest.textContent = "—";
    size.textContent = "—";
    setRowsHidden(".upd-app-asset", true);
    renderSha("updAppSha", "btnAppShaCopy", "", false);
    setUpdateNotes("updAppNotesBox", "updAppNotesTitle", "updAppNotes", "");
    st.textContent = t("update.checking");
    st.classList.remove("ok");
    setUpdateError("updAppError", null);
    if (applyBtn) applyBtn.hidden = true;
    if (skipBtn) skipBtn.hidden = true;
    return;
  }

  current.textContent = updateCurrentText(r);
  latest.textContent = updateTargetText(r);
  // 无更新时不显示下载大小/SHA/更新内容：那些字段只对「要下载的东西」有意义。
  const showAssets = !!r.has_update;
  setRowsHidden(".upd-app-asset", !showAssets);
  size.textContent = r.asset && r.asset.size ? formatBytes(r.asset.size) : "—";
  renderSha("updAppSha", "btnAppShaCopy", r.asset && r.asset.sha256, showAssets);
  setUpdateError("updAppError", r.ok === false ? r : null);

  const notes = String(r.notes || "").trim();
  if (notes && r.ok !== false) {
    if (r.has_update) {
      setUpdateNotes("updAppNotesBox", "updAppNotesTitle", "updAppNotes",
        notes, t("update.app_notes_title"));
    } else {
      // 已是最新：release notes 说的就是当前版本，标清标题避免误读（验收 13）。
      setUpdateNotes("updAppNotesBox", "updAppNotesTitle", "updAppNotes",
        notes, t("update.current_notes_title", { version: fmtVersion(r.current) }));
    }
  } else {
    setUpdateNotes("updAppNotesBox", "updAppNotesTitle", "updAppNotes", "");
  }

  if (checking) {
    // 请求期间保留旧结果，只把状态行换成 loading（验收 8）。
    st.textContent = t("update.rechecking");
    st.classList.remove("ok");
  } else if (r.has_update) {
    st.textContent = t("update.new_version", { latest: updateTargetText(r), current: updateCurrentText(r) });
    st.classList.remove("ok");
  } else if (r.skipped) {
    st.textContent = t("update.skipped_version", { latest: updateTargetText(r) });
    st.classList.remove("ok");
  } else if (r.ok === false) {
    // 说清楚为什么不能升 —— 只写「检查失败」用户会以为是网络问题。
    st.textContent = r.error || t("update.check_failed");
    st.classList.remove("ok");
  } else {
    st.textContent = t("update.up_to_date", { time: formatClock(updateState.appCheckedAt) });
    st.classList.add("ok");
  }
  if (applyBtn) {
    applyBtn.hidden = !r.has_update;
    applyBtn.disabled = checking;
  }
  if (skipBtn) {
    skipBtn.hidden = !r.has_update;
    skipBtn.disabled = checking;
  }
}

/** 固件区块的设备连接状态。 */
function fwDeviceInfo(sel) {
  if (!sel) return { key: "update.fw_state_none", cls: "" };
  if (otaBusy()) return { key: "update.fw_state_busy", cls: "warn" };
  return sel.connected
    ? { key: "update.fw_state_online", cls: "ok" }
    : { key: "update.fw_state_offline", cls: "bad" };
}

/** 固件检查/升级按钮为什么不能用；能用时返回 ""。 */
function fwBlockedReason(sel) {
  if (!sel) return t("update.fw_need_device");
  if (otaBusy()) return t("update.fw_ota_busy");
  if (!sel.connected) return t("update.fw_need_connected");
  return "";
}

/** 五步条只在固件升级进行中显示（验收 4）。 */
function setFwStepsVisible(visible) {
  const steps = $("#updFwSteps");
  if (!steps) return;
  steps.hidden = !visible;
}

/** 新一轮升级开始时清空上一轮的进度高亮。 */
function resetFwSteps() {
  const steps = $("#updFwSteps");
  if (!steps) return;
  steps.querySelectorAll(".ota-step-dot").forEach((dot) => {
    dot.classList.remove("active");
    dot.classList.remove("done");
  });
}

function renderUpdateFw() {
  const sel = selectedDevice();
  // 换了设备（或设备没了）就别再展示上一台的固件检查结果。
  if (updateState.fw && updateState.fw.dev_id
      && (!sel || updateState.fw.dev_id !== sel.dev_id)) {
    updateState.fw = null;
    updateState.fwCheckedAt = null;
  }
  const r = updateState.fw;
  const dev = $("#updFwDevice");
  const devState = $("#updFwDeviceState");
  const variant = $("#updFwVariant");
  const current = $("#updFwCurrent");
  const latest = $("#updFwLatest");
  const size = $("#updFwSize");
  const st = $("#updFwState");
  const hint = $("#updFwHint");
  const checkBtn = $("#btnFwCheck");
  const applyBtn = $("#btnFwApply");
  if (!st) return;

  // WS-630: 通道选择器以 updateState 为准（切换请求未回来时旧结果的 channel
  // 还是上一个通道，不能拿它把用户刚选的值顶回去），并联动通道说明文案。
  const isRolling = updateState.fwChannel === "rolling";
  const channelSel = $("#fwChannel");
  const noteStable = $("#fwChannelNoteStable");
  const noteRolling = $("#fwChannelNoteRolling");
  if (channelSel) channelSel.value = updateState.fwChannel;
  if (noteStable) noteStable.hidden = isRolling;
  if (noteRolling) noteRolling.hidden = !isRolling;

  if (dev) dev.textContent = sel ? devDisplayName(sel) : t("update.no_device");

  const info = fwDeviceInfo(sel);
  // 没有选中设备时「目标设备」已经写了未选择，状态行不必再重复一遍。
  setRowsHidden(".upd-fw-devstate", !sel);
  if (devState) {
    devState.textContent = t(info.key);
    devState.className = "upd-dev-state" + (info.cls ? " " + info.cls : "");
  }

  const blocked = fwBlockedReason(sel);
  const checking = !!updateState.fwChecking;
  // 未连接/OTA 中时按钮禁用，并把原因写清楚（验收 9）。
  if (hint) {
    hint.hidden = !(sel && blocked);
    hint.textContent = sel && blocked ? blocked : "";
  }
  if (checkBtn) {
    checkBtn.hidden = false;
    checkBtn.disabled = !!blocked || checking;
    checkBtn.classList.toggle("loading", checking);
    checkBtn.title = blocked;
  }
  renderCheckedAt("updFwCheckedAt", updateState.fwCheckedAt);
  setFwStepsVisible(!!updateState.fwRunning);

  if (!r) {
    if (variant) variant.textContent = "—";
    if (current) current.textContent = "—";
    if (latest) latest.textContent = "—";
    if (size) size.textContent = "—";
    setRowsHidden(".upd-fw-asset", true);
    renderSha("updFwSha", "btnFwShaCopy", "", false);
    st.textContent = checking
      ? t("update.rechecking")
      : (sel ? t("update.check_fw_hint") : t("update.pick_device_hint"));
    st.classList.remove("ok");
    setUpdateError("updFwError", null);
    setUpdateNotes("updFwNotesBox", "updFwNotesTitle", "updFwNotes", "");
    if (applyBtn) applyBtn.hidden = true;
    return;
  }

  if (variant) variant.textContent = r.device_variant || t("ui.unknown");
  if (current) current.textContent = fmtVersion(r.current);
  if (latest) {
    // WS-630: 滚动通道在版本行显示目标 tag（main-YYYYMMDD-HHMM），
    // 与上位机滚动格式一致；stable 仍显示版本号。
    latest.textContent = (r.channel === "rolling" && r.tag)
      ? r.tag : (r.latest ? fmtVersion(r.latest) : "—");
  }
  const showAssets = !!r.has_update;
  setRowsHidden(".upd-fw-asset", !showAssets);
  if (size) size.textContent = r.asset && r.asset.size ? formatBytes(r.asset.size) : "—";
  renderSha("updFwSha", "btnFwShaCopy", r.asset && r.asset.sha256, showAssets);
  setUpdateError("updFwError", r.reason ? r : null);

  const notes = String(r.notes || "").trim();
  if (notes && !r.reason) {
    if (r.has_update) {
      setUpdateNotes("updFwNotesBox", "updFwNotesTitle", "updFwNotes",
        notes, t("update.fw_notes_title"));
    } else {
      setUpdateNotes("updFwNotesBox", "updFwNotesTitle", "updFwNotes",
        notes, t("update.current_notes_title", { version: fmtVersion(r.current) }));
    }
  } else {
    setUpdateNotes("updFwNotesBox", "updFwNotesTitle", "updFwNotes", "");
  }

  if (checking) {
    st.textContent = t("update.rechecking");
    st.classList.remove("ok");
  } else if (r.has_update) {
    st.textContent = t("update.new_firmware", { latest: fmtVersion(r.latest), current: fmtVersion(r.current) });
    st.classList.remove("ok");
  } else if (r.reason) {
    st.textContent = r.reason;
    st.classList.remove("ok");
  } else if (r.channel === "rolling") {
    // WS-630: 滚动通道固件版本与设备一致时不提示更新（避免每个 main 构建
    // 反复提示），单独说明「一致」并附上目标 tag。
    st.textContent = t("update.fw_rolling_same", { tag: r.tag || "" });
    st.classList.add("ok");
  } else {
    st.textContent = t("update.fw_up_to_date", { time: formatClock(updateState.fwCheckedAt) });
    st.classList.add("ok");
  }
  if (applyBtn) {
    applyBtn.hidden = !r.has_update;
    applyBtn.disabled = !!blocked || checking;
    applyBtn.title = blocked;
  }
}

/** 顶栏红点：有新版本时提示。 */
function refreshUpdateDot() {
  const dot = $("#updateDot");
  if (!dot) return;
  const hasApp = !!(updateState.app && updateState.app.has_update);
  const hasFw = !!(updateState.fw && updateState.fw.has_update);
  dot.hidden = !(hasApp || hasFw);
}

async function checkAppUpdate(quiet) {
  // 保留上一次结果，请求期间只显示 loading（验收 8）。
  updateState.appChecking = true;
  renderUpdateApp();
  try {
    updateState.app = await api("/api/app/update/check");
  } catch (e) {
    updateState.app = {
      ok: false, has_update: false, current: "", latest: "", latest_version: "",
      tag: "", channel: updateState.channel,
      error: t("update.check_failed_detail") + (e.message || e), error_code: "E_REQUEST",
      release_url: "https://github.com/bbllmaster/BindDeckLite/releases/latest",
    };
  }
  updateState.appChecking = false;
  updateState.appCheckedAt = new Date();
  if (updateState.app && updateState.app.channel) {
    updateState.channel = updateState.app.channel;
  }
  renderUpdateApp();
  refreshUpdateDot();
  if (!quiet && updateState.app.has_update) {
    toast(t("update.found_new_version", { latest: updateTargetText(updateState.app) }), "ok");
  }
}

/** 切换更新通道：先确认，再持久化并立即按新通道重新检查。 */
async function switchUpdateChannel(channel) {
  const sel = $("#updateChannel");
  const prev = updateState.channel;
  if (channel === prev) {
    renderUpdateApp();
    return;
  }
  // 滚动版是每次 main 提交的自动构建，切换前确认一次（验收 12）。
  if (!window.confirm(t("update.channel_switch_confirm", {
    channel: t("ui.update_channel_" + channel),
  }))) {
    if (sel) sel.value = prev;
    return;
  }
  updateState.channel = channel;
  if (sel) sel.value = channel;
  // 旧结果先留着，POST 与重新检查期间都显示 loading。
  updateState.appChecking = true;
  renderUpdateApp();
  try {
    const d = await api("/api/app/update/channel", {
      method: "POST",
      body: JSON.stringify({ channel }),
    });
    updateState.channel = d.channel || channel;
    if (sel) sel.value = updateState.channel;
    toast(t("update.channel_switched", {
      channel: t("ui.update_channel_" + updateState.channel),
    }), "ok");
  } catch (e) {
    updateState.appChecking = false;
    updateState.channel = prev;
    if (sel) sel.value = prev;
    toast(t("update.channel_switch_failed") + (e.message || e), "bad");
    renderUpdateApp();
    return;
  }
  await checkAppUpdate(true);
}

/** WS-630: 切换固件通道 —— 先持久化到 config.json，再立即按新通道重查。
 *  与上位机通道互不影响：这里只写 fw_channel、只重查固件。 */
async function switchFwChannel(channel) {
  const sel = $("#fwChannel");
  const prev = updateState.fwChannel;
  if (channel === prev) {
    renderUpdateFw();
    return;
  }
  updateState.fwChannel = channel;
  updateState.fwChannelLoaded = true; // 别让之后的 status 轮询覆盖用户选择
  if (sel) sel.value = channel;
  // POST 与重查期间保留旧结果，只把状态行换成 loading。
  updateState.fwChecking = true;
  renderUpdateFw();
  try {
    const d = await api("/api/firmware/update/channel", {
      method: "POST",
      body: JSON.stringify({ channel }),
    });
    updateState.fwChannel = d.channel || channel;
    if (sel) sel.value = updateState.fwChannel;
    toast(t("update.channel_switched", {
      channel: t("ui.update_channel_" + updateState.fwChannel),
    }), "ok");
  } catch (e) {
    updateState.fwChecking = false;
    updateState.fwChannel = prev;
    if (sel) sel.value = prev;
    toast(t("update.channel_switch_failed") + (e.message || e), "bad");
    renderUpdateFw();
    return;
  }
  await checkFwUpdate(true);
}

async function checkFwUpdate(quiet) {
  const sel = selectedDevice();
  if (!sel) {
    updateState.fw = null;
    renderUpdateFw();
    refreshUpdateDot();
    if (!quiet) toast(t("update.pick_device_first"), "bad");
    return;
  }
  // 未连接/OTA 中时不发请求，也不清掉上一次结果，只把原因说清楚（验收 9）。
  const blocked = fwBlockedReason(sel);
  if (blocked) {
    updateState.fwChecking = false;
    renderUpdateFw();
    if (!quiet) toast(blocked, "bad");
    return;
  }
  updateState.fwChecking = true;
  renderUpdateFw();
  try {
    // WS-630: 把当前固件通道一起提交；check 与 apply 用同一个值，保证一致。
    updateState.fw = await api(
      `/api/firmware/update/check?dev_id=${encodeURIComponent(sel.dev_id)}`
      + `&channel=${encodeURIComponent(updateState.fwChannel)}`);
  } catch (e) {
    updateState.fw = {
      dev_id: sel.dev_id,
      has_update: false, device_variant: "", current: "", latest: "",
      channel: updateState.fwChannel, tag: "",
      reason: t("update.check_failed_detail") + (e.message || e), reason_code: "E_REQUEST",
      release_url: "https://github.com/bbllmaster/BindDeckLite/releases/latest",
    };
  }
  // 后端回显本次实际使用的通道，保持选择器与结果一致。
  if (updateState.fw && updateState.fw.channel) {
    updateState.fwChannel = updateState.fw.channel;
  }
  updateState.fwChecking = false;
  updateState.fwCheckedAt = new Date();
  renderUpdateFw();
  refreshUpdateDot();
  if (!quiet && updateState.fw.has_update) {
    toast(t("update.found_new_firmware", { latest: fmtVersion(updateState.fw.latest) }), "ok");
  }
}


function openUpdateModal() {
  const modal = $("#updateModal");
  if (!modal) return;
  modal.hidden = false;
  // 每次打开都回到「在线更新」：本地文件走的是另一个向导，不能让上一次的
  // 选择把下次打开的默认入口换掉。
  setFwMethod("online");
  syncModalOpenClass();
  renderUpdateApp();
  renderUpdateFw();
  $("#btnUpdateClose").focus();
  checkAppUpdate(true);
  checkFwUpdate(true);
}

/** 固件更新弹窗里的「在线 / 本地文件」二选一。两种方式共用一个入口按钮，
 *  选中本地时收起在线检查结果（避免两个流程的按钮同时出现在一个面板里）。 */
function setFwMethod(method) {
  const local = method === "local";
  const onlinePane = $("#fwOnlinePane");
  const localPane = $("#fwLocalPane");
  if (onlinePane) onlinePane.hidden = local;
  if (localPane) localPane.hidden = !local;
  $$("#fwMethod .fw-method-btn").forEach((btn) => {
    const on = btn.dataset.method === method;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
  });
}

function closeUpdateModal() {
  const modal = $("#updateModal");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  syncModalOpenClass();
}

/* 上位机更新的确认文案：更新会退出上位机进程，连着的设备会被断开。

   必须是函数，不能是 `const ... = t(...)`：脚本解析时 i18n.load() 还没跑完，
   浏览器分支下 messages 还是空表，常量会把 key 名本身冻在里面（WS-541）。
   测试（test_app_update_confirm.mjs）在「无 require、后加载语言表」的上下文
   里断言它不是 key。 */
function appUpdateConfirmText() {
  return t("update.confirm_quit");
}

/** 「立即更新」前要不要先问一句。

   有设备连着时才问：更新要退出上位机进程，BLE 会被断掉（上位机动作全停）。
   正在 OTA 时不问 —— 那时本来就被服务端的 E_OTA_BUSY 硬拦（见 app.py
   _ota_busy_reason），先弹确认再报「设备正在升级」是多余的打扰。 */
function appUpdateNeedsConfirm() {
  if (otaBusy()) return false;
  return state.devices.some((d) => d.connected);
}

async function applyAppUpdate() {
  // 确认放在最前面：用户取消时不该看到「更新期间请勿关闭程序」，按钮也不该
  // 被置灰 —— 什么都没发生。
  if (appUpdateNeedsConfirm() && !window.confirm(appUpdateConfirmText())) return;
  const btn = $("#btnUpdateApply");
  if (btn) {
    btn.disabled = true;
    btn.classList.add("loading");
  }
  const box = $("#updAppProgressBox");
  const bar = $("#updAppProgressBar");
  const hint = $("#updAppHint");
  if (box) box.hidden = false;
  if (bar) bar.style.width = "0%";
  if (hint) {
    hint.hidden = false;
    hint.textContent = t("update.do_not_close");
  }
  try {
    const r = await api("/api/app/update/apply", { method: "POST" });
    updateState.appTask = r.task;
    pollAppUpdate(r.task);
  } catch (e) {
    // 失败原因 + 错误码 + Release 链接都要给用户（验收 10）。
    setUpdateError("updAppError", e.payload || null);
    if (hint) {
      hint.hidden = false;
      hint.textContent = t("update.failed_detail") + (e.message || e);
    }
    toast(t("update.failed_detail") + (e.message || e), "bad");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove("loading");
    }
  }
}

function pollAppUpdate(task) {
  if (updateState.polling) clearInterval(updateState.polling);
  const bar = $("#updAppProgressBar");
  const hint = $("#updAppHint");
  const phaseText = {
    starting: t("update.phase_preparing"),
    downloading: t("update.phase_downloading"),
    verifying: t("update.phase_verifying"),
    installing: t("update.phase_replacing"),
    restarting: t("update.phase_restarting"),
  };
  updateState.polling = setInterval(async () => {
    try {
      const p = await api(`/api/app/update/progress?task=${encodeURIComponent(task)}`);
      if (bar) bar.style.width = (p.percent || 0) + "%";
      if (hint) {
        hint.textContent = (phaseText[p.phase] || t("update.in_progress")) + t("update.in_progress_note");
      }
      if (p.phase === "error") {
        clearInterval(updateState.polling);
        updateState.polling = null;
        if (hint) hint.textContent = t("update.failed_detail") + (p.error || t("ui.unknown_error"));
        toast(t("update.failed_detail") + (p.error || t("ui.unknown_error")), "bad");
      } else if (p.phase === "restarting") {
        // 程序即将退出重启：轮询会随进程退出而中断，这里停掉。
        clearInterval(updateState.polling);
        updateState.polling = null;
      }
    } catch (_) {
      // 进程正在退出重启，请求失败是预期的。
      clearInterval(updateState.polling);
      updateState.polling = null;
    }
  }, 500);
}

async function skipAppUpdate() {
  const r = updateState.app;
  if (!r || !r.latest) return;
  // 滚动通道按 tag 跳过：所有 nightly 的 semver 一样，用版本号会把后续
  // 所有构建一起跳过。
  const key = r.skip_key || r.latest;
  try {
    await api("/api/app/update/skip", {
      method: "POST",
      body: JSON.stringify({ version: key }),
    });
    toast(t("update.skipped_done", { latest: updateTargetText(r) }), "ok");
    await checkAppUpdate(true);
  } catch (e) {
    toast(t("update.skip_failed") + (e.message || e), "bad");
  }
}

async function applyFwUpdate() {
  const sel = selectedDevice();
  if (!sel) {
    toast(t("update.pick_device_first"), "bad");
    return;
  }
  const blocked = fwBlockedReason(sel);
  if (blocked) {
    toast(blocked, "bad");
    return;
  }
  const btn = $("#btnFwApply");
  if (btn) {
    btn.disabled = true;
    btn.classList.add("loading");
  }
  try {
    const r = await api("/api/firmware/update/apply", {
      method: "POST",
      // WS-630: 带上与 check 相同的固件通道，避免 apply 悄悄回到 stable。
      body: JSON.stringify({ dev_id: sel.dev_id, channel: updateState.fwChannel }),
    });
    updateState.fwTask = sel.dev_id;
    // 升级真正开始后才显示五步条（验收 4）。
    updateState.fwRunning = true;
    setFwStepsVisible(true);
    resetFwSteps();
    pollFwUpdate(sel.dev_id);
    toast(t("update.fw_pushing") + fmtVersion(r.version), "ok");
  } catch (e) {
    // 失败原因 + 错误码 + Release 链接都要给用户（验收 10）。
    setUpdateError("updFwError", e.payload || null);
    toast(t("update.fw_failed") + (e.message || e), "bad");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove("loading");
    }
  }
}

/* 固件在线更新的五段进度：后端 phase → 展示阶段名。
   后端在下载/校验阶段发 starting/downloading/verifying/pushing，推送阶段
   借用 OTA 窗口的 push/restart/confirm —— 两套名字对不上时 order.indexOf()
   会返回 -1，五个点全灭（WS-530 评审）。 */
const FW_STAGE_BY_PHASE = {
  starting: "download",
  downloading: "download",
  download: "download",
  verifying: "verify",
  verify: "verify",
  pushing: "push",
  push: "push",
  restart: "restart",
  confirm: "confirm",
};

function updateFwStep(phase) {
  const steps = $("#updFwSteps");
  if (!steps) return;
  const order = ["download", "verify", "push", "restart", "confirm"];
  const finished = phase === "done";
  const stage = FW_STAGE_BY_PHASE[phase];
  // 未知阶段（如 error）：保持上一次的高亮，不要把进度清空。
  if (!finished && !stage) return;
  const active = finished ? order.length : order.indexOf(stage);
  steps.querySelectorAll(".ota-step-dot").forEach((dot) => {
    const idx = order.indexOf(dot.dataset.step);
    dot.classList.toggle("active", !finished && idx === active);
    dot.classList.toggle("done", finished || (active >= 0 && idx < active));
  });
}

function pollFwUpdate(devId) {
  if (updateState.polling) clearInterval(updateState.polling);
  updateState.polling = setInterval(async () => {
    try {
      const p = await api(
        `/api/firmware/update/progress?dev_id=${encodeURIComponent(devId)}`);
      updateFwStep(p.phase || "download");
      if (p.phase === "error") {
        clearInterval(updateState.polling);
        updateState.polling = null;
        updateState.fwRunning = false;
        setFwStepsVisible(false);
        setUpdateError("updFwError", {
          error: p.error || t("ui.unknown_error"), error_code: p.error_code || "",
        });
        toast(t("update.fw_failed") + (p.error || t("ui.unknown_error")), "bad");
      } else if (p.phase === "done") {
        clearInterval(updateState.polling);
        updateState.polling = null;
        updateState.fwRunning = false;
        setFwStepsVisible(false);
        toast(t("update.fw_done"), "ok");
        await checkFwUpdate(true);
      }
    } catch (e) {
      clearInterval(updateState.polling);
      updateState.polling = null;
      setUpdateError("updFwError", { error: e.message || String(e) });
    }
  }, 500);
}

function bindUpdate() {
  const modal = $("#updateModal");
  const openBtn = $("#btnUpdate");
  const closeBtn = $("#btnUpdateClose");
  if (!modal || !openBtn || !closeBtn) return;

  openBtn.onclick = openUpdateModal;
  closeBtn.onclick = closeUpdateModal;
  modal.onclick = (e) => {
    if (e.target === modal) closeUpdateModal();
  };
  document.addEventListener("keydown", (e) => {
    if (modal.hidden) return;
    if (e.key === "Tab") {
      trapFocus(modal, e);
      return;
    }
    if (e.key !== "Escape") return;
    closeUpdateModal();
    e.stopImmediatePropagation();
  });

  const applyBtn = $("#btnUpdateApply");
  if (applyBtn) applyBtn.onclick = applyAppUpdate;
  const skipBtn = $("#btnUpdateSkip");
  if (skipBtn) skipBtn.onclick = skipAppUpdate;
  const appCheck = $("#btnAppCheck");
  if (appCheck) appCheck.onclick = () => checkAppUpdate(false);
  const appCopy = $("#btnAppShaCopy");
  if (appCopy) appCopy.onclick = () => copySha("app");
  const fwCopy = $("#btnFwShaCopy");
  if (fwCopy) fwCopy.onclick = () => copySha("fw");
  const channelSel = $("#updateChannel");
  if (channelSel) channelSel.onchange = (e) => switchUpdateChannel(e.target.value);
  // WS-630: 固件通道选择独立于上位机通道，切换即持久化并立即重查。
  const fwChannelSel = $("#fwChannel");
  if (fwChannelSel) fwChannelSel.onchange = (e) => switchFwChannel(e.target.value);
  const fwCheck = $("#btnFwCheck");
  if (fwCheck) fwCheck.onclick = () => checkFwUpdate(false);
  const fwApply = $("#btnFwApply");
  if (fwApply) fwApply.onclick = applyFwUpdate;

  // 在线 / 本地文件两种升级方式（WS-586：合并成一个入口）。
  const fwOnline = $("#fwMethodOnline");
  if (fwOnline) fwOnline.onclick = () => setFwMethod("online");
  const fwLocal = $("#fwMethodLocal");
  if (fwLocal) fwLocal.onclick = () => setFwMethod("local");
  const fwLocalPick = $("#btnFwLocal");
  if (fwLocalPick) {
    fwLocalPick.onclick = () => {
      // 关掉更新弹窗再开 OTA 向导：两个 modal 叠在一起会抢 Esc / 焦点。
      closeUpdateModal();
      setFwMethod("online");
      openOtaWizard();
    };
  }

  // 设备页的「固件更新」入口：打开同一个弹窗并直接查固件。
  const fwBtn = $("#btnFwUpdate");
  if (fwBtn) {
    fwBtn.onclick = () => {
      openUpdateModal();
      checkFwUpdate(false);
    };
  }
}

init();
