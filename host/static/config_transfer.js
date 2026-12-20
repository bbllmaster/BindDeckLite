/**
 * 完整配置导出 / 导入（WS-831）的纯逻辑。
 *
 * 导出把当前草稿的 8 组设备侧配置（pins / keys / enc / sleep / layout /
 * mods / encdir / gesture）与 WS-619 动作备份（actions，由后端
 * build_actions_export() 生成后传入）拼成一份 JSON；旧固件缺的 4 段按
 * 默认值填并标记 source=host_draft，不把草稿值冒充设备真值。
 *
 * 导入校验是纯函数：任何错误都以 ConfigTransferError 抛出，绝不写 state、
 * 不改 dirty、不标徽标；通过后由 app.js 调 applyConfigImport() 生成新的
 * 草稿对象并重绘。text:/paste: 正文只随文件往返，不进错误文案或日志。
 *
 * 浏览器挂 window.ConfigTransfer，Node 测试直接 import 同一个文件。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.ConfigTransfer = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  const i18n =
    typeof module === "object" && module && module.exports
      ? require("./i18n.js")
      : root && root.i18n;
  const Preview =
    typeof module === "object" && module && module.exports
      ? require("./actions_io_preview.js")
      : root && root.ActionsIOPreview;
  const t = (code, params) => (i18n && i18n.t ? i18n.t(code, params) : code);

  const SCHEMA = 1;
  const MAX_BYTES = 2 * 1024 * 1024;
  const LAYOUT_ENCODER = 1;
  const LAYOUT_12KEY = 0;
  const INPUT_COUNTS = { 0: 12, 1: 10 };
  const KEY_COUNT_MAX = 12;
  const PIN_COUNT = 9;
  const MOD_MASK = 15;
  const KNOWN_ACTION_TYPES = (Preview && Preview.KNOWN_ACTION_TYPES) ||
    ["none", "launch", "url", "command", "macro", "media"];
  const KNOWN_MACRO_STEP_TYPES = (Preview && Preview.KNOWN_MACRO_STEP_TYPES) ||
    ["key", "text", "paste", "delay", "wait", "url", "browser", "app"];

  const SECTIONS = ["pins", "keys", "enc", "sleep", "layout", "mods", "encdir", "gesture"];
  const HOST_DRAFT_FIELDS = ["layout", "mods", "encdir", "gesture"];

  class ConfigTransferError extends Error {
    constructor(message, code) {
      super(message);
      this.name = "ConfigTransferError";
      this.code = code || "";
    }
  }

  const isPlainObject = (v) =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  const isInt = (v) =>
    typeof v === "number" && Number.isFinite(v) && Math.floor(v) === v;
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const cloneJson = (v) => JSON.parse(JSON.stringify(v));

  const pad2 = (n) => String(n).padStart(2, "0");

  /** 本地时间 `YYYYMMDDTHHMMSS`（完整配置备份文件名的时间戳）。 */
  function formatFileStamp(date) {
    const d = date || new Date();
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
      `T${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  }

  /** 设备名进文件名前的净化；全空时退回 device，避免 `---` 这种名字。 */
  function sanitizeNamePart(value) {
    const raw = String(value == null ? "" : value).trim()
      .replace(/[^0-9A-Za-z\u00C0-\uFFFF_-]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^[_-]+|[_-]+$/g, "");
    return raw.slice(0, 40) || "device";
  }

  /** `BindDeckLite-<name>-YYYYMMDDTHHMMSS.json`（父任务要求的文件名）。 */
  function suggestFileName(name, date) {
    return `BindDeckLite-${sanitizeNamePart(name)}-${formatFileStamp(date)}.json`;
  }

  function exportedAtIso(date) {
    return (date || new Date()).toISOString();
  }

  /**
   * 打包完整配置导出 JSON（纯函数，不读 DOM / 时钟由 opts 传入）。
   *
   * opts.actions 必须是后端 build_actions_export() 的结果 —— 动作序列化
   * 沿用 WS-619 那一份，这里不另写一套。
   * opts.fw 可选；缺省取 cfg.fw（version / chip / flash）。
   */
  function buildConfigExport(cfg, opts) {
    const o = opts || {};
    const c = isPlainObject(cfg) ? cfg : {};

    const sources = {};

    // 旧固件没有 CFG_LAYOUT / CFG_MODS / CFG_ENCDIR / CFG_GESTURE 回读，
    // 对应能力标记不是 true：填上位机默认值并标 host_draft。
    let layout = Number(c.layout) === LAYOUT_12KEY ? LAYOUT_12KEY : LAYOUT_ENCODER;
    if (c.layout_supported !== true) {
      layout = LAYOUT_ENCODER;
      sources.layout = "host_draft";
    } else {
      sources.layout = "device";
    }
    const count = INPUT_COUNTS[layout];

    const rawKeys = Array.isArray(c.keys) ? c.keys : [];
    const keys = [];
    const modsFromDraft = [];
    for (let i = 0; i < count; i++) {
      const item = isPlainObject(rawKeys[i]) ? rawKeys[i] : {};
      keys.push(isInt(Number(item.code)) ? Number(item.code) : 0);
      modsFromDraft.push(isInt(Number(item.mods)) ? Number(item.mods) : 0);
    }
    let mods = modsFromDraft;
    if (c.mods_supported !== true) {
      mods = new Array(count).fill(0);
      sources.mods = "host_draft";
    } else {
      sources.mods = "device";
    }

    let enc = Number(c.encoder && c.encoder.mode);
    if (!isInt(enc) || enc < 0 || enc > 4) enc = 0;

    const inverted = !!(c.encoder && c.encoder.inverted);
    let encdir = inverted ? 1 : 0;
    if (c.encdir_supported !== true) {
      encdir = 0;
      sources.encdir = "host_draft";
    } else {
      sources.encdir = "device";
    }

    let gesture = c.gesture_enabled === false ? 0 : 1;
    if (c.gesture_supported !== true) {
      gesture = 1;
      sources.gesture = "host_draft";
    } else {
      sources.gesture = "device";
    }

    const rawPins = Array.isArray(c.pins) ? c.pins : [];
    const pins = [];
    for (let i = 0; i < PIN_COUNT; i++) {
      const v = rawPins[i];
      if (v === null || v === undefined || v === "") {
        pins.push(null);
      } else {
        const n = Number(v);
        pins.push(isInt(n) ? n : null);
      }
    }

    const sleepIn = isPlainObject(c.sleep) ? c.sleep : {};
    const mins = Number(sleepIn.minutes);
    const sleep = {
      enabled: !!sleepIn.enabled,
      minutes: isInt(mins) && mins >= 1 && mins <= 120 ? mins : 5,
    };

    const fwIn = isPlainObject(o.fw) ? o.fw
      : (isPlainObject(c.fw) ? c.fw : {});
    const flash = Number(fwIn.flash);
    const fw = {
      version: String(fwIn.version == null ? "" : fwIn.version),
      chip: String(fwIn.chip == null ? (c.chip || "") : fwIn.chip),
      flash: isInt(flash) ? flash : 0,
    };

    sources.pins = "device";
    sources.keys = "device";
    sources.enc = "device";
    sources.sleep = "device";

    const hostDraft = HOST_DRAFT_FIELDS.some((f) => sources[f] === "host_draft");
    const actions = isPlainObject(o.actions) ? cloneJson(o.actions) : null;

    return {
      schema: SCHEMA,
      exportedAt: o.exportedAt || exportedAtIso(),
      fw,
      pins,
      keys,
      enc,
      sleep,
      layout,
      mods,
      encdir,
      gesture,
      source: hostDraft ? "host_draft" : "device",
      sources,
      actions,
    };
  }

  /* ---------------- 导入校验 ---------------- */

  function fail(key, params, code) {
    throw new ConfigTransferError(t(key, params), code || key);
  }

  function actionsFail(detailKey, params, code) {
    const detail = t(detailKey, params);
    throw new ConfigTransferError(
      t("error.config_import_bad_actions", { detail }), code || "bad_actions");
  }

  function validateActionShape(raw, where, code) {
    if (!isPlainObject(raw)) {
      actionsFail("error.actions_import_bad_action", { where }, code);
    }
    const kind = raw.type === undefined ? "none" : raw.type;
    if (KNOWN_ACTION_TYPES.indexOf(kind) < 0) {
      actionsFail("error.config_import_action_type",
        { where, type: String(kind) }, code);
    }
    const macro = raw.macro === undefined || raw.macro === null ? [] : raw.macro;
    if (!Array.isArray(macro)) {
      actionsFail("error.actions_import_bad_macro", { where }, code);
    }
    macro.forEach((step, idx) => {
      const stype = isPlainObject(step) && step.type !== undefined
        ? String(step.type) : "";
      if (!isPlainObject(step) || KNOWN_MACRO_STEP_TYPES.indexOf(stype) < 0) {
        actionsFail("error.config_import_action_step",
          { where, step: idx + 1, type: stype }, code);
      }
    });
    const cleaned = {
      type: kind,
      value: raw.value === undefined ? "" : raw.value,
      macro: macro.map((step) => cloneJson(step)),
    };
    if (kind === "command" && typeof raw.cwd === "string" && raw.cwd.trim()) {
      cleaned.cwd = raw.cwd;
    }
    return cleaned;
  }

  function validateActions(actions) {
    if (!isPlainObject(actions)) {
      fail("error.config_import_bad_actions",
        { detail: t("error.actions_import_not_object") }, "bad_actions");
    }
    if (!Array.isArray(actions.inputs)) {
      fail("error.config_import_bad_actions",
        { detail: t("error.actions_import_no_inputs") }, "bad_actions");
    }
    const inputs = [];
    const seen = new Set();
    actions.inputs.forEach((entry, pos) => {
      if (!isPlainObject(entry)) {
        fail("error.config_import_bad_actions",
          { detail: t("error.actions_import_bad_input", { pos: pos + 1 }) },
          "bad_actions");
      }
      const idx = entry.index;
      if (!isInt(idx) || idx < 0 || idx >= KEY_COUNT_MAX) {
        fail("error.config_import_bad_actions",
          { detail: t("error.config_import_action_index", { pos: pos + 1 }) },
          "bad_action_index");
      }
      if (seen.has(idx)) {
        fail("error.config_import_bad_actions",
          { detail: t("error.actions_import_dup_index", { pos: pos + 1 }) },
          "bad_action_index");
      }
      seen.add(idx);
      if (!isInt(entry.code)) {
        fail("error.config_import_bad_actions",
          { detail: t("error.config_import_action_code", { pos: pos + 1 }) },
          "bad_action_code");
      }
      if (!isInt(entry.mods) || entry.mods < 0 || entry.mods > MOD_MASK) {
        fail("error.config_import_bad_actions",
          { detail: t("error.config_import_bad_mods_item",
            { index: idx }) }, "bad_action_mods");
      }
      const where = t("error.actions_input_n", { n: idx + 1 });
      inputs.push({
        index: idx,
        code: entry.code,
        mods: entry.mods,
        action: validateActionShape(entry.action, where, "bad_action"),
      });
    });
    const encoder = {};
    if (actions.encoder !== undefined && actions.encoder !== null) {
      if (!isPlainObject(actions.encoder)) {
        fail("error.config_import_bad_actions",
          { detail: t("error.actions_import_bad_encoder") }, "bad_actions");
      }
      ["CW", "CCW"].forEach((dir) => {
        if (!has(actions.encoder, dir)) return;
        const raw = actions.encoder[dir];
        if (raw === undefined || raw === null) return;
        const where = t("error.actions_encoder_dir", { dir });
        encoder[dir] = validateActionShape(raw, where, "bad_action");
      });
    }
    return { inputs, encoder };
  }

  function chipFamily(value) {
    const s = String(value == null ? "" : value).toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (!s) return "";
    if (s.indexOf("C3") >= 0) return "C3";
    if (s.indexOf("ESP32") >= 0) return "ESP32";
    return s;
  }

  /** 文件 fw.chip 与当前设备芯片是否跨家族（ESP32 vs C3）。 */
  function chipMismatch(fileChip, currentChip) {
    const a = chipFamily(fileChip);
    const b = chipFamily(currentChip);
    return !!(a && b && a !== b);
  }

  /** chip 不一致确认框文案：只点芯片名与「引脚与布局可能不兼容」，不带动作内容。 */
  function chipConfirmMessage(fileChip, currentChip) {
    return t("ui.config_import_chip_mismatch", {
      fileChip: String(fileChip == null ? "" : fileChip) || "—",
      devChip: String(currentChip == null ? "" : currentChip) || "—",
    });
  }

  function pinWarnings(pins, currentChip, fileChip) {
    const warnings = [];
    const fam = chipFamily(currentChip) || chipFamily(fileChip);
    const chipLabel = currentChip || fileChip || fam;
    pins.forEach((pin, i) => {
      if (pin === null) {
        warnings.push(t("ui.config_import_pin_warn_empty",
          { index: i + 1 }));
        return;
      }
      if (pin < 0 || pin > 39) {
        warnings.push(t("ui.config_import_pin_warn_range",
          { index: i + 1, pin }));
        return;
      }
      if (fam === "C3" && pin > 21) {
        warnings.push(t("ui.config_import_pin_warn",
          { index: i + 1, pin, chip: chipLabel }));
      } else if (fam === "ESP32" && (pin >= 34 || (pin >= 6 && pin <= 11))) {
        warnings.push(t("ui.config_import_pin_warn",
          { index: i + 1, pin, chip: chipLabel }));
      }
    });
    return warnings;
  }

  function utf8ByteLength(text) {
    const s = String(text == null ? "" : text);
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(s).length;
    }
    return s.length;
  }

  /**
   * 校验一份解析后的完整配置 JSON。返回规范化对象 + warnings；任何结构 /
   * 类型 / 范围错误都抛 ConfigTransferError，且不修改输入对象。
   *
   * opts.targetChip 是当前设备芯片（用于引脚越界警告）；opts.fileChip 可选。
   * 引脚值越界只警告、不静默改值，由「应用配置」的既有校验兜底。
   */
  function validateConfigImport(data, opts) {
    const o = opts || {};
    if (!isPlainObject(data)) {
      fail("error.config_import_not_object", {}, "not_object");
    }
    const required = ["schema", "fw"].concat(SECTIONS).concat(["actions"]);
    required.forEach((field) => {
      if (!has(data, field) || data[field] === undefined) {
        fail("error.config_import_missing", { field }, "missing_" + field);
      }
    });
    if (data.schema !== SCHEMA) {
      fail("error.config_import_bad_schema",
        { schema: String(data.schema) }, "bad_schema");
    }
    if (!isPlainObject(data.fw) || typeof data.fw.chip !== "string") {
      fail("error.config_import_bad_fw", {}, "bad_fw");
    }

    if (!isInt(data.layout) || (data.layout !== LAYOUT_ENCODER &&
        data.layout !== LAYOUT_12KEY)) {
      fail("error.config_import_bad_layout", {}, "bad_layout");
    }
    const layout = data.layout;
    const count = INPUT_COUNTS[layout];

    if (!Array.isArray(data.pins)) {
      fail("error.config_import_bad_pins_len", {}, "bad_pins");
    }
    if (data.pins.length !== PIN_COUNT) {
      fail("error.config_import_bad_pins_len", {}, "bad_pins");
    }
    const pins = data.pins.map((v, i) => {
      if (v === null) return null;
      if (!isInt(v)) {
        fail("error.config_import_bad_pins_item",
          { index: i }, "bad_pins_item");
      }
      return v;
    });

    if (!Array.isArray(data.keys)) {
      fail("error.config_import_bad_keys_len",
        { count }, "bad_keys");
    }
    if (data.keys.length !== count) {
      fail("error.config_import_bad_keys_len",
        { count }, "bad_keys_len");
    }
    const keys = data.keys.map((v, i) => {
      if (!isInt(v) || v < 0 || v > 0xFFFF) {
        fail("error.config_import_bad_keys_item",
          { index: i }, "bad_keys_item");
      }
      return v;
    });

    if (!Array.isArray(data.mods)) {
      fail("error.config_import_bad_mods_len",
        { count }, "bad_mods");
    }
    if (data.mods.length !== count) {
      fail("error.config_import_bad_mods_len",
        { count }, "bad_mods_len");
    }
    const mods = data.mods.map((v, i) => {
      if (!isInt(v) || v < 0 || v > MOD_MASK) {
        fail("error.config_import_bad_mods_item",
          { index: i }, "bad_mods_item");
      }
      return v;
    });

    if (!isInt(data.enc) || data.enc < 0 || data.enc > 4) {
      fail("error.config_import_bad_enc", {}, "bad_enc");
    }
    if (!isPlainObject(data.sleep) ||
        typeof data.sleep.enabled !== "boolean" ||
        !isInt(data.sleep.minutes) ||
        data.sleep.minutes < 1 || data.sleep.minutes > 120) {
      fail("error.config_import_bad_sleep", {}, "bad_sleep");
    }
    if (!isInt(data.encdir) || (data.encdir !== 0 && data.encdir !== 1)) {
      fail("error.config_import_bad_encdir", {}, "bad_encdir");
    }
    if (!isInt(data.gesture) || (data.gesture !== 0 && data.gesture !== 1)) {
      fail("error.config_import_bad_gesture", {}, "bad_gesture");
    }

    const actions = validateActions(data.actions);

    const fwIn = data.fw;
    const fw = {
      version: typeof fwIn.version === "string" ? fwIn.version : "",
      chip: fwIn.chip,
      flash: isInt(fwIn.flash) ? fwIn.flash : 0,
    };
    const fileChip = String(fwIn.chip || "");
    const currentChip = String(o.targetChip || o.currentChip || "");
    const warnings = pinWarnings(pins, currentChip, fileChip);

    return {
      schema: SCHEMA,
      exportedAt: typeof data.exportedAt === "string" ? data.exportedAt : "",
      fw,
      pins,
      keys,
      enc: data.enc,
      sleep: { enabled: data.sleep.enabled, minutes: data.sleep.minutes },
      layout,
      mods,
      encdir: data.encdir,
      gesture: data.gesture,
      actions,
      source: data.source === "host_draft" ? "host_draft" : "device",
      warnings,
    };
  }

  /**
   * 解析文件文本并校验：先按字节数做 2 MB 上限（防误选超大文件），再
   * JSON.parse，再逐字段校验。失败抛 ConfigTransferError，零副作用。
   */
  function parseConfigImportText(text, byteSize, opts) {
    const bytes = Number.isFinite(Number(byteSize)) && byteSize !== undefined
      && byteSize !== null ? Number(byteSize) : utf8ByteLength(text);
    if (bytes > MAX_BYTES) {
      fail("error.config_import_too_large", {}, "too_large");
    }
    if (typeof text !== "string") {
      fail("error.config_import_bad_json", {}, "bad_json");
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      fail("error.config_import_bad_json", {}, "bad_json");
    }
    return validateConfigImport(data, opts);
  }

  /**
   * 把校验通过的配置写进一份新的草稿对象（不修改 currentCfg，不调用 apply）。
   *
   * 保留本机的 alias / name / chip / trusted / tz / 能力探测等字段；覆盖
   * 8 组设备侧配置并把 actions 写回答应输入与编码器 CW/CCW。keys 表保持
   * 12 项（与 ensure_key_items 一致），布局决定可见的 10 / 12 项。
   */
  function applyConfigImport(currentCfg, validated, opts) {
    const o = opts || {};
    const cur = isPlainObject(currentCfg) ? currentCfg : {};
    const next = cloneJson(cur);
    const v = validated;
    const layout = v.layout;
    const count = INPUT_COUNTS[layout];
    const keyLabel = typeof o.keyLabel === "function" ? o.keyLabel : null;

    const prevKeys = Array.isArray(next.keys) ? next.keys.slice() : [];
    while (prevKeys.length < KEY_COUNT_MAX) {
      prevKeys.push({
        code: 0, label: "", mods: 0,
        action: { type: "none", value: "", macro: [] },
      });
    }
    const actionByIndex = new Map();
    v.actions.inputs.forEach((e) => actionByIndex.set(e.index, e));

    for (let i = 0; i < count; i++) {
      const old = isPlainObject(prevKeys[i]) ? prevKeys[i] : {};
      const code = v.keys[i];
      const item = Object.assign({}, old);
      item.code = code;
      item.mods = v.mods[i];
      if (actionByIndex.has(i)) item.action = cloneJson(actionByIndex.get(i).action);
      if (!isPlainObject(item.action)) {
        item.action = { type: "none", value: "", macro: [] };
      }
      let label = keyLabel ? keyLabel(code) : "";
      if (!label) label = old.code === code && old.label ? old.label : String(code);
      item.label = label;
      prevKeys[i] = item;
    }
    // 超出当前布局的 index 仍保留动作（WS-619 的 12 项存档兼容）。
    actionByIndex.forEach((entry, idx) => {
      if (idx >= count && idx < KEY_COUNT_MAX) {
        const old = isPlainObject(prevKeys[idx]) ? prevKeys[idx] : {};
        prevKeys[idx] = Object.assign({}, old, {
          action: cloneJson(entry.action),
        });
      }
    });
    next.keys = prevKeys.slice(0, KEY_COUNT_MAX);
    next.pins = v.pins.slice();
    next.layout = layout;

    const enc = isPlainObject(next.encoder) ? Object.assign({}, next.encoder) : {};
    enc.mode = v.enc;
    enc.inverted = v.encdir === 1;
    const encActions = isPlainObject(enc.actions)
      ? Object.assign({}, enc.actions) : {};
    if (v.actions.encoder && v.actions.encoder.CW) {
      encActions.CW = cloneJson(v.actions.encoder.CW);
    }
    if (v.actions.encoder && v.actions.encoder.CCW) {
      encActions.CCW = cloneJson(v.actions.encoder.CCW);
    }
    if (!isPlainObject(encActions.CW)) {
      encActions.CW = { type: "none", value: "", macro: [] };
    }
    if (!isPlainObject(encActions.CCW)) {
      encActions.CCW = { type: "none", value: "", macro: [] };
    }
    enc.actions = encActions;
    next.encoder = enc;

    next.sleep = { enabled: v.sleep.enabled, minutes: v.sleep.minutes };
    next.gesture_enabled = v.gesture === 1;
    return next;
  }

  return {
    SCHEMA,
    MAX_BYTES,
    SECTIONS,
    HOST_DRAFT_FIELDS,
    ConfigTransferError,
    formatFileStamp,
    suggestFileName,
    exportedAtIso,
    buildConfigExport,
    validateConfigImport,
    parseConfigImportText,
    validateActions,
    chipFamily,
    chipMismatch,
    chipConfirmMessage,
    applyConfigImport,
  };
});
