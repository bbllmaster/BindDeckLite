/**
 * OTA 镜像头 chip_id 与当前设备芯片的比对（WS-788）。
 *
 * 背景：发布包同前缀并排三个（`ota_binddecklite_esp32_*`、
 * `ota_binddecklite_c3_*`、`ota_binddecklite_c3_16mb_*`），文件名只差中段。
 * 推错芯片时镜像会被设备拒收、回退旧槽再重连，「版本未变」的结论读起来
 * 却像升级成功。校验这一步既然已经打开文件，就顺手读 ESP 镜像头 offset
 * 12–13 的 `chip_id`（uint16 小端）与设备上报的 `fw.chip` 比一次。
 *
 * 判定收敛成两个纯函数（不读 DOM、不发请求、不改状态）：
 *   - `otaImageChip(buffer)` 解析镜像头，得到 `{id, known, name, hex}`；
 *   - `otaChipMatch(imageChip, deviceChip)` 得到
 *     `{level: "ok"|"mismatch"|"unknown", …}`。
 *
 * 浏览器挂 `window.OtaChip`，Node 测试直接 import 同一份文件，测的就是
 * 生产代码本身。
 *
 * 边界：
 *   - `chip_id` 只认已知表；表外 id 拼成 `0x0013` 这样的原始十六进制。设备
 *     芯片已知时它判 `block`（写错芯片的代价高于挡住一个少见芯片），设备
 *     芯片本身未知时只提示、不阻断（没有可比对象，不能误伤合法升级）。
 *   - 设备芯片只取 `fw.chip`（`VERSION:` 上报），不拿随便哪个 `chip`
 *     字段兜底；缺失一律 unknown，绝不按 "ESP32" 猜（否则未存档的 C3
 *     会被当成 ESP32，把合法升级挡掉）。
 *   - C3 的 4 MB 与 16 MB 包 `chip_id` 相同，两者都放行；容量归槽容量
 *     校验，不归这一层。
 *   - 长度不足 24 字节（ESP 镜像头 + 扩展头）按 unknown 处理，不抛错。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.OtaChip = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const HEADER_MIN_BYTES = 24;   // esp_image_header_t（8）+ 扩展头（16）
  const CHIP_ID_OFFSET = 12;     // esp_image_header_t.chip_id

  /** ESP 镜像头的 chip_id → 芯片名（esp_image_header_t 的 esp_chip_id_t）。 */
  const CHIP_NAMES = {
    0x0000: "ESP32",
    0x0002: "ESP32-S2",
    0x0005: "ESP32-C3",
    0x0009: "ESP32-S3",
    0x000C: "ESP32-C2",
  };

  /** 芯片名 → 该芯片发布包的文件名前缀（错误文案里点名「去下哪个包」）。 */
  const PACKAGE_PREFIX = {
    "ESP32": "ota_binddecklite_esp32_",
    "ESP32-C3": "ota_binddecklite_c3_",
    "ESP32-S2": "ota_binddecklite_s2_",
    "ESP32-S3": "ota_binddecklite_s3_",
    "ESP32-C2": "ota_binddecklite_c2_",
  };

  /**
   * 设备上报的芯片串 → 统一名。
   *
   * 固件 `FW_CHIP` 写的是 `ESP32` / `C3`；历史存档与手写配置里可能写成
   * `ESP32-C3` / `ESP32C3`。只做别名归一，不认识的串返回 ""（unknown），
   * 不猜。
   */
  const CHIP_ALIASES = {
    "ESP32": "ESP32",
    "C3": "ESP32-C3",
    "ESP32-C3": "ESP32-C3",
    "ESP32C3": "ESP32-C3",
    "C2": "ESP32-C2",
    "ESP32-C2": "ESP32-C2",
    "ESP32C2": "ESP32-C2",
    "S2": "ESP32-S2",
    "ESP32-S2": "ESP32-S2",
    "ESP32S2": "ESP32-S2",
    "S3": "ESP32-S3",
    "ESP32-S3": "ESP32-S3",
    "ESP32S3": "ESP32-S3",
  };

  function normalizeChipName(raw) {
    const key = String(raw == null ? "" : raw)
      .trim()
      .toUpperCase()
      .replace(/[_\s]+/g, "-");
    return CHIP_ALIASES[key] || "";
  }

  /**
   * 解析 app-only 镜像头的 chip_id。
   *
   * @param {ArrayBuffer|Uint8Array|null} buffer 文件内容
   * @returns {{id: number|null, known: boolean, name: string, hex: string}}
   *          `id` 为原始 id（读不到时 null），`name` 只知道芯片时为名，
   *          `hex` 是显示用的原始十六进制（读不到时 ""）。
   */
  function otaImageChip(buffer) {
    const empty = { id: null, known: false, name: "", hex: "" };
    if (!buffer) return empty;
    let bytes;
    try {
      bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    } catch (_) {
      return empty;
    }
    if (bytes.length < HEADER_MIN_BYTES) return empty;
    const id = bytes[CHIP_ID_OFFSET] | (bytes[CHIP_ID_OFFSET + 1] << 8);
    const name = CHIP_NAMES[id] || "";
    return {
      id,
      known: !!name,
      name,
      hex: "0x" + id.toString(16).toUpperCase().padStart(4, "0"),
    };
  }

  /**
   * 镜像芯片与设备芯片的匹配结论。
   *
   * @param {{id:number|null, known:boolean, name:string, hex:string}|null} imageChip
   * @param {string} deviceChip 设备 `fw.chip` 原值（空串 = 未知）
   * @returns {{level:"ok"|"mismatch"|"unknown", block:boolean, reason:string,
   *            imageId:number|null, imageKnown:boolean, imageName:string,
   *            imageHex:string, deviceName:string, deviceKnown:boolean,
   *            prefix:string}}
   *
   * `block` 是界面唯一门控：只有「能比出结论、且结论不对」才挡。
   *   设备芯片未知        → false（无法比对，不能误伤合法升级）；
   *   镜像 id 表外 + 设备已知 → true（宁可挡住少见芯片，也不白推错包）；
   *   已知且不同（含 S2 与 ESP32）→ true。
   */
  function otaChipMatch(imageChip, deviceChip) {
    const img = imageChip || {};
    const deviceName = normalizeChipName(deviceChip);
    const out = {
      level: "unknown",
      block: false,
      reason: "",
      imageId: typeof img.id === "number" ? img.id : null,
      imageKnown: !!img.known,
      imageName: img.known ? img.name : "",
      imageHex: img.hex || "",
      deviceName,
      deviceKnown: !!deviceName,
      prefix: PACKAGE_PREFIX[deviceName] || "",
    };
    if (!out.imageKnown) {
      out.reason = "image";
      out.block = out.deviceKnown;
      return out;
    }
    if (!out.deviceKnown) {
      out.reason = "device";
      return out;
    }
    if (out.imageName === out.deviceName) {
      out.level = "ok";
      return out;
    }
    out.level = "mismatch";
    out.reason = "chip";
    out.block = true;
    return out;
  }

  return {
    HEADER_MIN_BYTES,
    CHIP_ID_OFFSET,
    CHIP_NAMES,
    PACKAGE_PREFIX,
    normalizeChipName,
    otaImageChip,
    otaChipMatch,
  };
});
