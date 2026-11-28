# BindDeckLite 通信协议

设备与上位机之间是**一行一条命令**的纯文本协议，行尾 `\n`。三条通道完全等价：

| 通道 | 方向 | 说明 |
|------|------|------|
| BLE CFG 服务 | 双向 | 与 HID 同一个连接上的第二个 GATT 服务，默认使用 |
| WiFi UDP | 双向 | 仅配网模式；上位机 → 设备 `4210`，设备 → 上位机 `4211` |
| USB 串口 | 双向 | 经典 ESP32，115200 |

## BLE 服务

```
service  b1d3c0de-0001-4a5b-9c6d-1a2b3c4d5e6f
RX       b1d3c0de-0002-4a5b-9c6d-1a2b3c4d5e6f   write      上位机 -> 设备
TX       b1d3c0de-0003-4a5b-9c6d-1a2b3c4d5e6f   notify     设备 -> 上位机
```

RX / TX 需要已配对（加密）连接；上位机首次写入会自动配对。设备广播名 `BindDeckLite-XXXX`，`XXXX` 为 MAC 末两字节，同时也是 `devId`。

## 上位机 → 设备

| 命令 | 示例 | 说明 |
|------|------|------|
| `CFG:PINS:` | `CFG:PINS:13,12,14,27,32,33,25,26,4` | 9 个按键 GPIO；必须互不重复且合法，否则整条丢弃。12 键布局下这三脚是第 10–12 键的固定脚，9 行可编辑引脚同样不能占用它们 |
| `CFG:KEYS:` | `CFG:KEYS:240,241,242,243,244,245,246,247,248,249` | HID 键码：编码器布局 10 个（按键 1–9 + 编码器按压）；12 键布局 12 个（F13–F24）。12 键布局下也接受旧的 10 值写法，缺的后两位取默认 F23/F24（WS-499）。每个值必须是 `0..255`（键盘键）或已定义的媒体码（`256 + usage`，WS-661）；任一值非法或个数不对时**整条拒绝并保持原值** |
| `CFG:LAYOUT:` | `CFG:LAYOUT:0` | 按键布局：`1` = 编码器（9 键 + EC11，10 输入），`0` = 12 键（无编码器，12 输入）；缺省为 `1`（WS-499） |
| `CFG:LAYOUT` | | 查询按键布局，回一行 `LAYOUT:<0\|1>`；旧固件不回该行（WS-499） |
| `CFG:MODS:` | `CFG:MODS:1,0,0,0,0,0,0,0,0,6` | 每个输入的修饰键掩码（WS-546）：bit0 Ctrl / bit1 Shift / bit2 Alt / bit3 GUI（v1 只发左变体）。值的个数必须等于当前布局的输入数（10 或 12），每个 0–15；个数或取值不合法时**整条拒绝并保持原值**，日志为 `[cfg] mods REJECTED (got N, want M, bad=<v>)`。掩码按输入编号保存，切换布局不截断、不串位 |
| `CFG:MODS` | | 查询修饰键掩码，回一行 `MODS:<0-15,...>`（个数同当前布局）；旧固件不回该行（WS-546） |
| `CFG:MEDIA` | | 查询媒体键能力，回一行 `MEDIA:1`（无参数，WS-661）；旧固件不回该行，供三态能力探测 |
| `CFG:ENC:` | `CFG:ENC:0` | 编码器模式 0–4 |
| `CFG:ENCDIR:` | `CFG:ENCDIR:1` | 编码器旋转方向反转（WS-626）：`0` = 默认，`1` = 反转（顺/逆时针互换，5 个模式一起翻面）。**设备侧设置**，存 NVS；只接受 `0`/`1`，其它值（非法 / 空 / 非数字）整条拒绝并保持原值，日志为 `[cfg] encdir REJECTED`。缺省 `0`，与引入前完全一致 |
| `CFG:ENCDIR` | | 查询旋转方向，回一行 `ENCDIR:<0\|1>`；旧固件不回该行（WS-626，供三态能力探测） |
| `CFG:GESTURE:` | `CFG:GESTURE:0` | 双击第 10 个输入进配网开关（WS-672）：`1` = 允许（缺省），`0` = 关闭（快速连按两次只当普通按键，不重启）。**设备侧设置**，存 NVS；只接受 `0`/`1`，其它值（空 / `2` / `abc` / `01`）整条拒绝并保持原值，日志为 `[cfg] gesture REJECTED (bad=<原文或(empty)>, keeping <0\|1>)`。关闭不影响上电按住 0.2 秒与 `CMD:BOOT_CFG` 两条入口 |
| `CFG:GESTURE` | | 查询该开关，回一行 `GESTURE:<0\|1>`；旧固件不回该行（WS-672，供三态能力探测） |
| `CFG:SLEEP:` | `CFG:SLEEP:1,5` | 启用休眠, 分钟（最小 1） |
| `CFG:TZ:` | `CFG:TZ:CST-8` | POSIX 时区串（NTP） |
| `CFG:WIFI:` | `CFG:WIFI:ssid\|password` | 保存并连接 WiFi（配网模式） |
| `CMD:VERSION` | | 请求固件信息 |
| `CMD:GET_CFG` | | 请求当前配置 |
| `CMD:GET_TZ` | | 请求时区 |
| `CMD:GET_WIFI` | | 请求 WiFi 状态 |
| `CMD:PING` | | 链路探测 |
| `CMD:REBOOT` | | 重启 |
| `CMD:SLEEPNOW` | | 立即进入深度睡眠（WS-707，固件 ≥ 1.3.15）：只置请求标志，由 Arduino 任务执行；**不写 NVS**，`CFG:SLEEP` 前后不变。入睡前先回一行 `SLEEP:ok,wake=<脚>`（逗号分隔的唤醒 GPIO），无可唤醒引脚时回 `SLEEP:no_wake` 并**保持唤醒**（见设备 → 上位机）。配网模式或 OTA 进行中收到的请求直接丢弃（只写串口日志 `[sleep] request dropped`） |
| `CMD:BOOT_CFG` | | 重启并进入配网 / OTA 模式 |
| `CMD:CLEARBOND` | | 清除已绑定的 HID 主机（WS-321） |
| `CMD:GET_BOND` | | 查询当前主机绑定状态（WS-321） |
| `CMD:SYSINFO` | | 查询运行状态：运行时长 / 上次复位 / NVS / 空闲堆 / 安全模式（WS-445），回一行 `SYS:` |
| `CMD:OTA:<size>:<sha256>` | `CMD:OTA:1234567:9f86d0…` | 进入上位机推送 OTA 模式（仅绑定主机 / HID 主连接） |
| `CMD:OTA_END` | | 固件接收完毕，校验长度与 SHA256 后重启 |
| `CMD:OTA_CANCEL` | | 取消进行中的 OTA，丢弃已写入数据 |
| `CMD:FLASHTEST` | | 运行 OTA 槽 flash 探针（见下），末尾写入持久性图案并重启 |
| `CMD:FLASHTEST:NORESTART` | | 同上，但不在末尾重启 |

任何 `CFG:` 命令都会收到 `ACK:<原命令前 96 字节>`。

### OTA 槽 flash 探针（CMD:FLASHTEST，WS-420）

只诊断、不改协议：探针只擦写 OTA 槽（`esp_ota_get_next_update_partition()`），
运行中的应用分区、`storage` 与 NVS 一律不碰；目标分区就是当前运行分区时直接跳过。
每行一个数据点，前缀统一为 `[ota][test]`，整段日志可原样贴回任务：

| 行 | 含义 |
|----|------|
| `id drv_size=… phys_size=… jedec_kb=…` | flash 驱动可寻址大小 / 物理探测大小 / JEDEC 解码大小（三者不一致是首要线索） |
| `id chip_id=… wp=…` | 芯片 ID 与写保护位（`wp` 取自 SR.WEL，空闲时为 1 属正常，不是保护生效的证据） |
| `rt off=… pre=… erase_err=… erased=… write_err=… read_err=… post=… match=…` | 逐地址：读首字节 → 擦 4 KB → 写图案 → 读回 |
| `rt off=… spi=… mmap=… same=…` | 同一 16 字节的直接 SPI 读与 MMU/缓存映射读对照（`same=0` 才是缓存陈旧） |
| `persist write …` / `persist_read … verdict=…` | 图案写入 `app1+0` → 重启 → 下次上电第一件事读回；`survived_reboot` = 数据在（读回不可信），`lost_across_reboot` = 数据真不在 |

大容量板（≥ 8 MB）上电时自动跑一次（不重启），小容量板与 2 MB 单槽板跳过。

### 上位机推送 OTA（CMD:OTA）

与配网页面 `/update` 的 OTA 互补：用户无需手动连接设备热点，直接在上位机
里完成固件刷新。只接受 **app-only** 固件（`ota_*.bin`），**拒绝 merged 整片包**。

> 上位机在发送前会本地预校验镜像：首字节必须为 `0xE9`；`0x20` 处必须是 app
> 描述符 magic `0xABCD5432`（否则判定为 merged 整片包）；按 `esp_image_header_t`
> 的段数与长度累加得到声明长度，与实际文件大小比对（容忍末尾 ≤16 字节对齐填充）；
> 若镜像内嵌 SHA256，则校验其等于前面全部字节的 SHA256；文件大小不得超过目标
> OTA 槽（由 `VERSION:` 第 5 字段 flash KB 推算：16 MB 表 3 MB、4 MB 表约 1.94 MB）。
> 任一不符即拒绝并给出可执行提示，避免白传一遍。设备侧 `Update.end()` 仍做最终校验。

1. 上位机发送 `CMD:OTA:<size>:<sha256_hex>`（十进制字节数 + 64 位十六进制
   SHA256）。设备依次校验：非配网模式、无进行中的会话、**发起者必须是已绑定
   主机且持有 HID 主连接**（`isHostBound()` + `primaryConn()`），然后
   `Update.begin(size)` 并切换 CFG 特性为二进制接收，回复 `ACK:CMD:OTA`。
2. 上位机通过 RX 特性连续写入固件原始字节（非文本行，可含 NUL / 换行）。
   块大小按协商 MTU 取 `MTU-3`，不小于 200 B、不大于 512 B；上位机保持
   约 32 KB 的流水线窗口，不等单块 ACK。
   设备端以「短、以 `CMD:` / `CFG:` 开头、内容为可打印 ASCII」区分文本命令与
   固件块（固件块以 `0xE9` 开头），因此 `CMD:OTA_END` / `CMD:OTA_CANCEL`
   在 OTA 期间仍能到达命令解析器。
3. 设备每累计接收 **4096 字节**（以及最后一个字节）回复一次
   `ACK:OTA:<已确认字节数>`，上位机以该值计算进度。
4. 全部写入后上位机发送 `CMD:OTA_END`：设备先比对已收字节数与 `size`，
   再比对 SHA256，**任一不符立即 `Update.abort()`，旧固件保持可启动**，
   分别回复 `ACK:OTA:ERROR:size` / `ACK:OTA:ERROR:hash`。校验通过才
   `Update.end(true)` 并重启，回复 `ACK:OTA:DONE`（重启时该 ACK 可能丢失）。
5. 上位机在重启后通过 `CMD:VERSION` 确认设备确实运行新版本，才提示升级成功。
6. 超时定义为**块间 30 秒无数据**（不是全程 30 秒）；超时或 BLE 断连都会
   立即 `Update.abort()`，设备不重启、不切换分区。
7. 旧固件（不支持 `CMD:OTA:<size>:<sha256>`）→ 上位机 5 秒无回应，提示
   「固件版本过低，请使用配网页面 OTA」。

错误回复格式：`ACK:OTA:ERROR:<原因>`，原因包括：

| 原因 | 说明 |
|------|------|
| `not_bound` | 发起者不是已绑定主机，或没有 HID 主连接 |
| `args` | 参数缺失 / 长度或 SHA256 格式非法 / 超出分区容量 |
| `config_mode` | 设备处于配网模式，请退出后重试 |
| `busy` | 已有 OTA 会话在进行 |
| `not_active` | `CMD:OTA_END` / `CMD:OTA_CANCEL` 时没有会话 |
| `not_app_image` | 镜像头不是 ESP app 镜像（merged 整片包会命中） |
| `chunk_too_big` | 单次写入超过 512 字节 |
| `size` | 已收字节数不等于声明长度（或流超出声明长度） |
| `hash` | SHA256 不匹配 |
| `begin_failed` / `write_failed` | `Update.begin` / `Update.write` 失败（如超出 app 分区） |
| `flash_too_small` | OTA 槽末尾超出 flash 驱动可寻址大小（`esp_flash_get_size()`），在收第一个字节前就拒绝（WS-420） |
| `flash_not_written` | 首块写入后读回不一致：flash 接受了写但字节没落地，会话立刻终止并打印 `[ota][verify]` / `[ota][test]` 证据（WS-420） |
| `write_not_verified` | 某个 4 KB 块写后读回不一致，且按页（`chip_drv->page_size`）擦写重试一次后仍不一致，会话终止（WS-433）。日志里对应 `[ota][wv] blk=… repaired=1` 与 `[ota][wt] verdict=…` |
| `erase_failed` | 写后校验失败后的修复擦除报错（WS-433） |
| `end_failed` | `Update.end(true)` 失败：镜像校验（`esp_image_verify`）或 flash 写入失败 |
| `end_failed:<detail>(<code>)` | 同 `end_failed`，附 `Update.getError()` 的短原因与数值码；旧上位机仍按 `end_failed` 前缀匹配。`<detail>` 取值（与 `Update.h` 的 `UPDATE_ERROR_*` 宏一一对应，编译期校验）：`write_error`(1) / `erase_error`(2) / `read_error`(3) / `no_space`(4) / `bad_size`(5) / `stream`(6) / `md5`(7) / `magic_byte`(8) / `activate`(9) / `no_partition`(10) / `bad_argument`(11) / `abort`(12) / `decrypt`(13)。本设备 `Update::end()` 只走 `_enablePartition`/`_partitionIsBootable`（失败=3 READ）与 `esp_ota_set_boot_partition`（内部 `esp_image_verify`，失败=9 ACTIVATE），实际只会看到 3 或 9 |
| `timeout` | 块间 30 秒无数据 |

### 按键布局（WS-499）

同一套固件支持两种物理形态，靠 NVS 里的 `encOn` 切换，默认仍为编码器布局：

| 布局 | `CFG:LAYOUT:` | 输入 | 说明 |
|------|---------------|------|------|
| 编码器（默认） | `1` | 10（`BTN:0`–`BTN:9`） | 9 键 + EC11 旋转/按压，行为与 v1.3.6 完全一致 |
| 12 键 | `0` | 12（`BTN:0`–`BTN:11`） | 原 EC11 的按压 / A / B 三脚各接一个按键 |

- 12 键布局下输入映射：`0–8` = 9 个可编辑按键脚，`9` = 原编码器按压脚（同一根线，仍为 F22），`10` = 原 A 相，`11` = 原 B 相；默认键码顺延 F23 / F24。
- 12 键布局下不启动编码器采样、不发 `ENC:`；`CFG:ENC` 仍可读写，但旋转不生效（写入时日志会说明原因，不静默丢弃）。
- 配网手势（上电按住约 0.2 秒、或 1.2 秒内双击）固定落在输入 9 上，两种布局共用同一段代码：编码器布局是「编码器按压」，12 键布局是「第 10 键」。
- 引脚校验：12 键布局下原编码器三脚就是第 10–12 键（固定脚，不能再写进 9 个可编辑脚），仍按芯片排除 Flash / 仅输入脚；9 个可编辑脚与固定的第 10–12 键一起查重，错误文案为「该脚在 12 键模式下是第 N 键」。
- 布局存 NVS（键 `encOn`），与 `cfgVer` 无关，OTA 升级后保持不变。

### 每输入修饰键（WS-546）

一个输入 = **修饰键组合 + 主键**，组合键由设备自己发出，不需要上位机在线
（锁屏、登录界面、BIOS、只配对 BLE 的第二台电脑同样生效）。

- 掩码：bit0 = 左 Ctrl、bit1 = 左 Shift、bit2 = 左 Alt、bit3 = 左 GUI；v1 只发左变体，可全选。
- 发送顺序固定：先按掩码逐个 `press(修饰键)`，再按主键，8 ms 后一次 `releaseAll()`；任何路径都不会留下按住的修饰位。
- 主键为 `0`（不发键）时整条跳过：**修饰键也不发**，只跑上位机动作。
- 主键本身是修饰键时，掩码与该键合并发送，不报错。
- 默认掩码 0 = 与引入该特性前完全一致；旧上位机不发 `CFG:MODS:` 时设备保持 0。
- 配网页不提供键码 / 修饰键编辑（仍只有上位机可改）。

### 按键媒体键（WS-661）

一个输入可以直接发消费者控制（Consumer Page）键，**不需要上位机在线**：

- 键码段：`256 + usage`（`usage` 为 16 位 HID Consumer usage），例如播放/暂停
  `0x00CD` → `461`。`0..255` 仍是键盘键码，段间不可能冲突。
- 首批 7 个（固件 `src/nimble_hid.h` 的 `MEDIA_USAGES`，上位机是同名表）：

  | 功能 | usage | 键码 |
  |------|-------|------|
  | 播放 / 暂停 | `0x00CD` | `461` |
  | 上一曲 | `0x00B6` | `438` |
  | 下一曲 | `0x00B5` | `437` |
  | 停止 | `0x00B7` | `439` |
  | 静音 | `0x00E2` | `482` |
  | 音量 + | `0x00E9` | `489` |
  | 音量 − | `0x00EA` | `490` |

- 发送：走 consumer 报告（report ID 2），按下后约 10 ms 松开发一帧全 0；**不带
  修饰键**——`CFG:MODS` 的掩码对媒体键不生效，也不会留下按住的修饰位。
- 校验：`CFG:KEYS:` 的每个值必须是十进制 `0..255` 或上表里的媒体码；出现未定义
  的 `>=256` 值、非数字或个数不对时**整条拒绝并保持原值**，日志为
  `[cfg] keys REJECTED (bad code <v>)`。运行时还兜一层：NVS 里有未定义媒体码时
  不发该键，记 `[cfg] media code ignored <n>`（绝不截成 8 位键盘键）。
- 能力探测：旧固件不认这段值，`press(uint8_t)` 会把 `461` 截成 `0xCD` 当键盘
  usage 发出（可能打出字符）。因此上位机先用 `CFG:MEDIA` 探测，只有收到
  `MEDIA:1` 才在下拉里显示「媒体键」分组并允许下发；旧固件整组隐藏并提示升级。
- **降级提示**：把设备刷回 v1.3.12 或更早前，先用上位机把媒体键改回键盘键
  （或 `0` 不发键）并应用。旧固件会从 NVS 读到 `461` 这类值并截成 `0xCD`
  当键盘 usage 发出，可能在焦点窗口打出字符。
- NVS 仍按输入编号存 `int`，布局切换不截断、不串位；`0`（不发键）语义不变。

### 编码器模式

| 值 | 模式 | 设备发送的 HID |
|----|------|----------------|
| 0 | 音量 | Consumer Volume Up / Down |
| 1 | 缩放 | Ctrl + `+` / `-` |
| 2 | 标签页 | Ctrl + Tab / Ctrl + Shift + Tab |
| 3 | 撤销 / 重做 | Ctrl + Z / Ctrl + Y |
| 4 | 上位机动作 | F23 / F24（在上位机编码器页配置） |

旋转方向反转（`CFG:ENCDIR`，WS-626）是**设备侧设置**：翻转点在 `handleEncoderAction()` 入口，设备直发的 HID 键与 `ENC:` 方向字一起翻面，断开上位机（只留 BLE）仍生效。新固件缺省 `0`，与旧行为完全一致；旧上位机不发该命令，设备沿用 NVS 里的值（可能为 `1`），此时 `ENC:` 已翻但旧界面不显示该开关、也不会覆盖它。12 键布局没有旋转编码器，该开关在上位机置灰且不生效。

双击第 10 个输入进配网（`CFG:GESTURE`，WS-672）同样是**设备侧设置**，但只门控「第二次按下 → 重启进配网」这一步：开关为 `0` 时消抖、`sendKeyForInput(9)`、`BTN:<id>:9` 上报与计时全部照旧，两次按下都作为普通按键发出（绝不吞键）。关闭不影响另外两条入口——上电按住第 10 个输入 0.2 秒、`CMD:BOOT_CFG`（上位机「进入配网模式」）；上电后前 10 秒的武装窗口与安全模式判断也不变。缺省 `1`，与 1.3.13 行为一致；旧固件不认识该命令，旧上位机也不会发。

## 设备 → 上位机

| 消息 | 示例 | 说明 |
|------|------|------|
| `VERSION:` | `VERSION:1.0.0,Lite,ESP32,Oct 19 2026 03:20:00,16384` | 版本, 型号, 芯片, 编译时间, 闪存容量(KB) |
| `BTN:` | `BTN:A1B2:3` | 按键事件；`devId` + 输入编号。编码器布局 0–8 按键、9 编码器按压；12 键布局 0–11（9 = 原按压脚，10/11 = 原 A/B 相）（WS-499） |
| `ENC:` | `ENC:A1B2:CW` | 编码器旋转，`CW` / `CCW`；12 键布局下不发送 |
| `LAYOUT:` | `LAYOUT:0` | `CFG:LAYOUT` 的应答；`1` = 编码器布局，`0` = 12 键布局（WS-499） |
| `MODS:` | `MODS:1,0,0,0,0,0,0,0,0,6` | `CFG:MODS` 的应答，每输入一个 0–15 掩码（个数同当前布局，WS-546）；旧固件不回这一行 |
| `ACK:` | `ACK:CFG:ENC:0` | 配置确认 |
| `PONG` | `PONG` | 对 `CMD:PING` 的应答（上位机计算 RTT） |
| `CFG_KEYS:` | `CFG_KEYS:240,...,249` | `CMD:GET_CFG` 应答 |
| `CFG_PINS:` | `CFG_PINS:13,...,4` | `CMD:GET_CFG` 应答 |
| `CFG_ENC:` | `CFG_ENC:0` | `CMD:GET_CFG` 应答 |
| `CFG_SLEEP:` | `CFG_SLEEP:1,5` | `CMD:GET_CFG` 应答 |
| `CFG_TZ:` | `CFG_TZ:CST-8` | `CMD:GET_CFG` 应答 |
| `CFG_LAYOUT:` | `CFG_LAYOUT:0` | `CMD:GET_CFG` 应答（追加在最后，WS-499）；旧固件不发这一行 |
| `CFG_MODS:` | `CFG_MODS:1,0,0,0,0,0,0,0,0,6` | `CMD:GET_CFG` 应答（追加在 `CFG_LAYOUT:` 之后，WS-546）；个数同当前布局；旧固件不发这一行 |
| `ENCDIR:` | `ENCDIR:1` | `CFG:ENCDIR` 的应答；`0` = 默认，`1` = 反转（WS-626）；旧固件不回这一行 |
| `CFG_ENCDIR:` | `CFG_ENCDIR:1` | `CMD:GET_CFG` 应答（追加在 `CFG_MODS:` **之后**，WS-626；后来 `CFG_MEDIA:` / `CFG_GESTURE:` 又追加在它后面，当前末行是 `CFG_GESTURE:`）；`0` = 默认，`1` = 反转；旧固件不发这一行 |
| `MEDIA:` | `MEDIA:1` | `CFG:MEDIA` 的应答；表示固件接受 `>=256` 的媒体键码段（WS-661）；旧固件不回这一行 |
| `CFG_MEDIA:` | `CFG_MEDIA:1` | `CMD:GET_CFG` 应答（追加在 `CFG_ENCDIR:` 之后，WS-661）；旧固件不发这一行 |
| `GESTURE:` | `GESTURE:1` | `CFG:GESTURE` 的应答；`1` = 双击第 10 个输入可进配网，`0` = 已关闭（WS-672）；旧固件不回这一行 |
| `CFG_GESTURE:` | `CFG_GESTURE:1` | `CMD:GET_CFG` 应答（追加在 `CFG_MEDIA:` **之后**，即最末行，WS-672）；旧固件不发这一行 |
| `TZ_INFO:` | `TZ_INFO:CST-8` | `CMD:GET_TZ` 应答 |
| `WIFI_INFO:` | `WIFI_INFO:home,192.168.1.42` | `CMD:GET_WIFI` 应答；未连接为 `DISCONNECTED,0.0.0.0` |
| `BOND_STATUS:` | `BOND_STATUS:bound,A1B2:**:**:**:**` | `CMD:GET_BOND` 应答；地址脱敏，只保留前两字节 |
| `BOND_STATUS:` | `BOND_STATUS:unbound` | `CMD:GET_BOND` 应答；未绑定任何主机 |
| `BOND_DIAG:` | `BOND_DIAG:peer_sec=1,nimble_bond=1` | `CMD:GET_BOND` 应答的独立诊断行（已绑定时才发）；`peer_sec` = NimBLE 中的配对记录数，`nimble_bond` = 绑定主机是否仍有 BLE bond。旧上位机忽略未知行 |
| `SYS:` | `SYS:uptime=11520,reset=1,nvs=1,heap=98304,safe=0,boots=1` | `CMD:SYSINFO` 应答（只在被请求时发，不广播）；`uptime` 秒、`reset` = `esp_reset_reason()` 原始码、`nvs` 0/1、`heap` 空闲字节、`safe` 0/1 安全模式、`boots` 本次上电周期内第几次启动。旧上位机忽略未知行 |
| `SLEEP:` | `SLEEP:ok,wake=13` | `CMD:SLEEPNOW` 的应答（WS-707，1.3.15 起）：`wake` 是本次武装的唤醒 GPIO 列表（逗号分隔，与串口 `[sleep] requested by host wake_gpio=…` 同一份）；该行发出后约 250 ms 设备进入深睡，链路随之断开。**回包可能丢**：上位机等不到时按「已请求、未确认」处理，判据是 BLE 是否断开 + 唤醒后 `reset=8` |
| `SLEEP:` | `SLEEP:no_wake` | 设备拒绝入睡（无可唤醒输入，或唤醒源登记失败）：设备**继续正常运行**、连接不断、`boots` 不增长 |

## HID 键码

固件沿用 BindDeck / t-vk 的键码编码：

- `0`：不发键（该输入只跑上位机动作）；v1.3.8 起完全静默，更早的固件会发一帧全 0 报告
- `0x80`–`0x87`：修饰键（LCtrl, LShift, LAlt, LWin, RCtrl, RShift, RAlt, RWin）
- `0xC2`–`0xCD`：F1–F12（HID usage + 0x88）
- `0xD1`–`0xDA`：Insert/Home/PgUp/Delete/End/PgDn/Right/Left/Up/Down
- `0xF0`–`0xFB`：F13–F24
- `0x20`–`0x7E`：可打印 ASCII（字母、数字、符号，大小写按 ASCII 处理）
- `256` 起：媒体键，`256 + Consumer usage`（WS-661，见「按键媒体键」；未定义的值
  在 `CFG:KEYS:` 里被整条拒绝）

## 示例：配置一个按键

```
-> CMD:VERSION
<- VERSION:1.0.0,Lite,C3,Oct 19 2026 03:20:00
-> CFG:KEYS:240,241,242,243,244,245,246,247,248,249
<- ACK:CFG:KEYS:240,241,242,243,244,245,246,247,248,249
-> CFG:PINS:0,2,3,4,6,7,8,9,10
<- ACK:CFG:PINS:0,2,3,4,6,7,8,9,10
```
