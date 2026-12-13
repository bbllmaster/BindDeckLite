# Changelog


## 固件：C3 4 MB 合并包降到 DIO 40 MHz，构建期拦住参数不对的包 — 2026-12-13（WS-811）

C3 4 MB 的 DIO 批次烧完 v1.4.0 Release 里那个建好的 merged 包后反复重启：`partition 0 invalid magic number 0xfcdf`。bootloader 起来了、却在读 `0x8000` 时拿到错位数据——包内声明的 80 MHz 在这批 DIO 闪存上读不稳，而同一份 `platformio.ini` 的编译期频率是 40 MHz。16 MB 路径早就为同样原因取 40 MHz，4 MB 路径一直没跟上。

- `tools/build_release.py` 的 `c3` 目标改为 **DIO · 40 MHz**，与 `c3_16mb` 和编译期默认一致；`platformio.ini` 的 `[env:esp32c3]` 显式钉 `board_build.f_flash = 40000000L`，否则 app 镜像头仍是 80 MHz，bootloader 交接后又把频率升回 80 MHz。
- 新增合并包自检 `verify_merged()`：读 `0x8000` 的分区表 magic（必须是 `AA 50`，即 `0x50AA`），解析 bootloader 头（C3 在 `0x0`、经典 ESP32 在 `0x1000`）与 app 头（`0x10000`）里的 flash mode/size/freq，任一与目标表不符就以非零退出、删掉半成品，`dist/` 里不会出现这个包。
- 三个目标（`esp32` / `c3` / `c3_16mb`）都跑自检，构建日志逐包打印 `magic ok, mode=…, size=…, freq=…`，以后对账不用拆包。
- README 的发布包表补齐 `c3_16mb` 两行与各包的 flash 参数，并写明 **`ota_*.bin` 只能设备内 OTA，不能从 `0x0` 烧**。
- 应用代码、分区表布局、BLE / 串口 / UDP 协议、OTA 流程均无改动。
- **回归**：`cd host && python -m pytest test_release_pipeline.py -q`（新增 11 条用例，修复前全红）。
- **真机验证待用户**：新 c3 merged 包从 `0x0` 重烧 DIO 设备，串口不再出现 `partition 0 invalid magic` 才算根因确认。


## 上位机：按键页「按键自检」，每个输入累计次数 + 没按过的行空心环 — 2026-12-06（WS-782）

按键行唯一的回执是 0.9 秒的闪烁（`last_press` 单槽位 + 1.2 秒轮询）：连按两颗时前一颗已被覆盖，单颗也有约 1/4 的概率整轮落在窗口外。刚焊完 9 颗键或改过引脚的人分不清「这颗没接通」和「没看到它亮」，于是去拆线重焊。

- 按键页右上角新增自检条（与编码器页「旋转自检」同族）：`已触发 6/10`（分母随 10 / 12 键布局变）、`最近：按键 3 · 2 秒前`、`清零`。
- `/api/status` 追加 additive 字段 `press_stats`：`{dev_id: {counts: {"0": n, …}, total, last_index, age}}`。`BTN:` 分行按 `dev_id × 下标` 累计 0..11，1 秒内连按 3 颗就是 3 次，不再被单槽位覆盖；`age` 由服务端算，与 `last_press` / `encoder_stats` 同口径。
- **畸形 `BTN:` 不再落到 0 号键**：`BTN:`（缺下标）、`BTN:id:abc`、`BTN:id:-1`、`BTN:id:12` 只写日志，不计数、不点亮第 1 行；旧解析在缺第三段时默认 0，会闪一下并执行第 1 颗键的动作。
- 每行状态点新增两种态：本次按下过 = 实心；没按过 = 空心环。行 title 在原有 HID / 动作摘要后追加「本次已按 N 次」，是合并不是覆盖。
- **清零是纯前端**：只记一条按 `dev_id` 隔离的基线，不发请求、不 `markDirty`、不写 `CFG:`，顶栏仍是「已同步」；切设备各自生效。计数只在内存里，不写 `config.json`、不进备份、不参与对账；上位机重启归零，重连设备不清零。
- 未连接 / 预览 / 配网中：自检条转灰、文案改「未连接，收不到按键事件」、清零禁用；旧后端没有 `press_stats` 时整条隐藏，行状态与改动前完全一致。
- 12 键布局分母为 12，第 11/12 行同样计数；切回 10 输入后这两行隐藏但计数保留。窄屏自检条随标题换行，计数用等宽 + 定宽，9→10 不推动「最近」。
- 不改 0.9 秒闪烁、`last_press` 语义、侧栏回显（WS-637）与编码器自检（WS-641）；固件 / 协议 / 配网页无改动。
- **回归**：`cd host && python -m pytest test_press_stats.py -q`、`cd host && node --test test_press_stats.mjs`。


## 上位机：设备页「恢复默认设备设置…」，引脚按芯片恢复、动作与宏保留 — 2026-12-04（WS-753）

引脚校验只挡非法 / 重复 / 保留脚，挡不住「合法但不正确」：把 9 个 GPIO 填成另一组合法值保存，10 个键全不响应，而 BLE 还连着、顶栏一切正常，看起来就像设备坏了。恢复要背出该芯片的 9 个默认脚（ESP32 与 C3 两套表），抄错继续不响应；改乱的不只引脚时还要逐个回想键码、布局、编码器与休眠。

- 「危险设备操作」卡新增「恢复默认设备设置…」按钮 + 一行说明。按当前芯片恢复：9 个引脚、每个输入的键码 / 名称 / 修饰键、布局（编码器 10 输入）、双击第 10 输入进配网、自动休眠（开 / 5 分钟）、编码器模式（音量）与方向（正常）。
- **动作与宏不丢**：`keys[].action`、`encoder.actions`、`alias`、`name`、`trusted`、`chip`、`tz` 与能力探测标志原样保留；12 键布局下 `keys` 仍是 12 项（F23/F24 填位，不截断后两位的动作）。
- 新增 `POST /api/device/<id>/reset-defaults`：默认值直接取 `new_device_cfg()`，上位机不再有第二份引脚 / 键码表。`{"preview": true}` 只算不存，确认框取消后 `config.json` 一个字节都不变；`chip` 为空一律 400，绝不按 ESP32 猜。
- **只改本机草稿**：接口不发任何 `CFG:` / `CMD:`，确认后写回草稿并进入「有未下发修改」，仍要点「应用配置」才下发；点「读取设备配置」可还原。恢复日志只有一条 info，不刷具体引脚值。
- 确认框只列会变的项，逐项「当前值 → 默认值」；12 键布局追加「第 10–12 键不再存在」，引脚与默认不同时追加「按键会全部失效」，离线时注明只写本机；已经是默认值只提示「当前已经是默认设置」，不改草稿、不写日志。
- 门控：未选 / 预览、OTA 中、配网中、芯片未知均置灰并写明原因；离线但已选中可用。
- 协议 / 固件 / 配网页无改动；i18n 中英补齐。
- **回归**：`cd host && python -m pytest test_reset_defaults.py -q`、`cd host && node --test test_reset_defaults.mjs`。


## 上位机：设备别名，侧栏 / 顶栏 / 日志 / OTA 一起对上 — 2026-12-03（WS-740）

两台设备同时连接时，侧栏只差末尾 4 位十六进制；设备页改引脚、OTA 确认目标时极易认错——改错一台的引脚表，另一台会全部按键失效。设备广播名 `BindDeckLite-XXXX` 由固件生成、不可改，本机存档里的 `name` 又每次被 BLE 名覆盖，所以此前没有任何「固定叫法」。

- 设备页 hero 的名称旁多了一支铅笔：点开原地变输入框（≤24 个 Unicode 字符，中文 / emoji / 空格都算 1），Enter 或「保存」提交、Esc 或「取消」退出；IME 组词中的 Enter 交给输入法不提交，打开时自动聚焦并全选，保存中两个按钮禁用。留空 = 回到默认名，失败保留输入并写明原因。
- 新增 `POST /api/device/<id>/alias`：trim 后写 `config.json` 的 `devices.<id>.alias`，空串**删键**；超过 24 字符 400、写盘失败 500，两种失败都不改存档。`device_cfg()` 合并时 `name` 仍每次刷新为 BLE 名，**不覆盖** `alias`。
- `/api/status` 设备对象追加 `alias`（additive，旧前端忽略即可）；`/api/config` 原样带出。改名成功后前端本地先回填，侧栏、顶栏副文案、hero、日志标签 / 筛选 / 单行复制、OTA 确认页、「目标设备」与固件更新弹窗立即换名，不等 1.2 秒轮询。
- 显示名统一为 `alias || name`（`app.js` 的 `devDisplayName()` 与 `log_device.js` 的 `deviceDisplayName()` 同一规则）。别名生效时设备页副行改成以 BLE 名开头（`BindDeckLite-A1B2 · ESP32 · v1.3.15`），侧栏副标题仍是地址；排版不重排、不丢 WS-637 的按压回显。
- 服务端断连 / 重连日志与托盘通知正文用 `alias or name`。别名只存本机：离线、配网中照常显示与编辑，换电脑 / 重装 / 恢复出厂回落到 BLE 名；不写固件、不改协议、不进动作备份（`source.name` 仍是 BLE 名）。同名允许，地址仍可区分。
- 旧 `config.json` 没有 `alias` 时只在内存按空处理，文件字节不变；i18n 中英各补 11 条。
- **回归**：`cd host && python -m pytest test_device_alias.py -q`、`cd host && node --test test_device_alias.mjs`。


## 上位机：配网期间保留设备行并显示「配网中」，不再 90 秒后变成「未发现设备 / 请给设备上电」 — 2026-12-01（WS-732）

点「进入配网模式」后设备主动断 BLE 并停止广播，默认 5 分钟、最长 30 分钟；而 `ble_link.STALE_AFTER` 只有 90 秒。链路一被回收，`device_list()` 就不再返回这台设备，侧栏进入「未发现 BindDeckLite 设备」空态、顶栏写「未发现设备」、主区域切回默认配置预览——设备就在桌上、热点还开着，用户却被引导去查供电和重扫描。

- 新增内存态「期望离线」记录：`CMD:BOOT_CFG` 发送成功（`sent:true`）时按 `dev_id` 记 `{since, soft_until=+5min, hard_until=+30min}`；`CMD:REBOOT` / `CMD:CLEARBOND` / `CMD:SLEEPNOW` 都不记，`sent:false` 也不记。记录不写 `config.json`，重启上位机即丢。
- `device_list()` 在记录有效期内即便链路已被回收也补一行：`connected:false` + `expected_offline:"portal"`，名字与固件信息取本机存档（不是 host 默认值）。命令发出后 3 秒内链路可能还连着，这段时间同样按「配网中」上报，顶栏不会先闪一下「已连接」；3 秒后仍连着说明那条命令没生效，记录当场作废。
- 30 分钟硬上限由读取端统一执行：`expected_offline_entry()` 到点即结束「配网中」判定，`/api/status`、BLE 回收守卫、看门狗看到的是同一个答案，按钮与「重新扫描」当场恢复；**设备行不删**，回落成普通「未连接」（配置取本机存档），直到设备重连或用户重新扫描才回收（WS-736）。所以即使命令丢了也不会永久停在「配网中」，也不会把桌上的设备显示成「未发现设备 / 请给设备上电」。
- 配网窗口内不再写「设备不在广播范围（可能已断电或换了地址）」这类 error 日志：顶栏说的是「配网中」，日志不该让用户去查供电。`link.last_error` 仍保留，退出配网后的「已从配网模式恢复」照旧触发。
- `ble_link` 新增注入式 `offline_guard`：`_prune_stale()` 不再按 90 秒回收预期离线的链路，地址「找不到」也不再累计 `MAX_NOT_FOUND`；记录过期后下一次 prune 立刻恢复原行为（连缓存地址一起清掉）。
- 前端（`static/portal_state.js` + `app.js`）：顶栏「配网中 / 热点 BindDeckLite-XXXX · 通常 5 分钟内自动恢复」，超过 5 分钟改「（可能已在手机延长）」；侧栏行保留、琥珀圆点、副标题「配网中 · 热点 …」；按键页标题下加「配网中 · 显示的是上次存档，退出配网后可应用」；「应用配置 / Ping / 读取设备配置 / 重启 / 进入配网 / 现在休眠」统一置灰并带同一句 title。已连接优先，记录在重连的那一刻失效。
- 日志与通知：配网引起的断开沿用 WS-702 的「（本站操作触发）」且不弹托盘通知；重连只写一行「已从配网模式恢复」，不再补一条同义的「已重新连接」。
- 协议 / 固件 / 配网页无改动；`/api/status` 的设备对象只追加 `expected_offline` / `expected_offline_age` / `expected_offline_soft` 三个字段，旧前端忽略即可。
- **回归**：`cd host && python -m pytest test_portal_state.py -q`、`cd host && node --test test_portal_state.mjs`。


## 固件 1.3.15 / 上位机：设备页「现在休眠…」，30 秒内验证唤醒键 — 2026-11-28（WS-707）

自动休眠永远等不到：`isConnected()` 统计的是任意 central 的连接数，电脑蓝牙一直连着，`g_lastActivity` 每轮都被刷新。想验证「这几颗键真能叫醒它」只能关蓝牙、等 1–120 分钟再按键，期间界面一片空白；引脚接错也要等某次关机才暴露，现场看起来就是「变砖」。

- 固件新增 `CMD:SLEEPNOW`（≥ 1.3.15）：与 `CMD:REBOOT` 一样只在 NimBLE 回调里置标志，由 `loop()` 复用自动休眠那条路径（`wakePinMask()` → ext0/ext1 / C3 gpio 唤醒 → RTC 上拉）执行，**不在 BLE 回调里睡**。
- 入睡前先回 `SLEEP:ok,wake=<脚>`，`delay(250)` 让回包发出再睡；可唤醒集合为空（或唤醒源登记失败）时回 `SLEEP:no_wake` 并**保持唤醒**，设备继续正常跑、`boots` 不增长。
- 串口多一行 `[sleep] requested by host wake_gpio=…`，与自动路径的 `[sleep] enter timeout=…` 区分；手动休眠不写 NVS，`CFG:SLEEP` 前后一致。
- 上位机休眠卡新增说明「电脑蓝牙连着设备时不会自动休眠…」与「现在休眠…」按钮：仅在「已连接 / 固件 ≥ 1.3.15 / 已从设备读取配置 / 无未下发改动 / 有可唤醒输入」全部满足时可用，否则置灰并在下方写明原因；旧固件一条 `CMD:SLEEPNOW` 都不发（后端同样 400 兜底）。
- 确认框点名后果与可唤醒键，名单与「可唤醒输入：…」同一份数据；不承诺「按一下就叫醒并发键」，经典 ESP32 的 ext1 那档继续写「需同时按住」。
- 结果：`ok` → 绿色提示 + info 日志；`no_wake` → 提示 + warn 日志；`timeout` 按「已请求、未确认」处理（回包会在 250 ms 窗口里丢），不报错误——判据是 BLE 是否断开 + 唤醒后 `reset=8`。休眠引起的断开沿用 WS-702 的「已断开 / 已重新连接」两行，托盘不弹通知。
- 协议只追加：`CMD:SLEEPNOW` 与 `SLEEP:ok,wake=…` / `SLEEP:no_wake`；不改自动休眠触发条件、`CFG:SLEEP` 语义、引脚校验与唤醒源算法。
- **回归**：`cd host && python -m pytest test_sleep_now.py -q`、`cd host && node --test test_sleep_now.mjs`。


## 上位机：设备掉线不再静默，日志补两行、托盘时弹一条通知 — 2026-11-27（WS-702）

设备休眠、关机或走出范围时，日志页一行都没有：旧的 `_on_ble_diag` 只写「连不上」和「出错后恢复」，一次干净的掉线再重连在界面上完全不存在；桌面版把窗口收到托盘后连控制台那句 `disconnected` 都看不到。

- 新增 2 s 采样看门狗（按 `dev_id`，旧固件退回 BLE 地址）：断开写 `warn`「设备已断开：<设备名> · <原因>」，重连写 `info`「设备已重新连接：<设备名>」；同一状态不会每 2 秒重复写行。从未连上过的设备、以及只有扫描结果的设备不产生断开行。
- 与既有「连接已恢复」不重复：只有看门狗记录过这次断开，才写「已重新连接」；连不上后恢复仍由原逻辑写一行。
- 托盘态系统通知：窗口隐藏到托盘 + 开关开 + 本次连接稳定 ≥60 s + 同设备距上次通知 ≥5 min，四条全满足才弹；窗口前台可见、浏览器模式、托盘不可用都只写日志。正文提示「若开启了自动休眠，按任意键唤醒；否则检查供电与距离」。重连永不弹。
- 自己点「重启设备」/「进入配网模式」/「清除绑定」后 20 秒内的断开，行尾标「（本站操作触发）」且不弹通知；退出上位机时不发通知。
- 「设备 → 桌面应用」新增「掉线时发送系统通知」（`settings.notify_on_disconnect`，默认开；旧 `config.json` 缺字段按开处理且不回写）。没有托盘时整行隐藏。
- `pystray` 通知失败（平台不支持、专注助手拦截、后端异常）只 `print` 一行 warn 到 `host.log`，不弹错误框；日志行照写。
- 不改重连策略、不加手动重连按钮、不新增协议行；日志仍是内存 400 行。
- **回归**：`cd host && python -m pytest test_link_watch.py -q`。


## 上位机（桌面版）：记住窗口的大小和位置 — 2026-11-25（WS-691）

桌面版每次启动都是 1280×800 加系统默认位置，拉到顺手的大小、或拖到副屏常驻，下次开机又要重做一遍；1366×768 笔记本上 800 px 的高度还把日志页最后一行挡在任务栏下面。

- 关闭窗口时记下四个值（宽、高、x、y）写进 `config.json` 的 `settings.window`，下次启动原样恢复；负坐标（副屏在主屏左侧）同样有效。
- 记住的窗口与当前所有屏幕都不相交时（副屏拔掉、分辨率变小）自动收进主屏工作区并居中，尺寸最多占工作区 90%，不会再整窗跑到屏外。
- 首次启动或记录损坏（缺字段、字符串、0 / 负数）时用 1280×800 居中，并按工作区 90% 收小——1366×768 上窗口底边与日志最后一行都在屏幕内；启动日志写 `[desktop] window geometry ignored (<原因>)`。
- 隐藏到托盘、最小化退出不采样：保持上次可见时的几何，不会把 0 或隐藏尺寸写回去。
- 不记忆最大化：最大化状态关闭时跳过写入（pywebview 报的是最大化尺寸，写回去会让下次一启动就全屏），保留上次的普通尺寸。
- 写盘失败只 `warn`、不弹窗、不阻断退出；浏览器 / 托盘 / headless 模式完全不写这个字段，旧 `config.json` 不迁移、其它设置不动。
- **回归**：`cd host && python -m pytest test_desktop_window.py -q`。

## 固件 1.3.14：双击第 10 个输入进配网可以关掉了 — 2026-11-22（WS-672）

第 10 个输入（编码器按压 / 12 键布局的第 10 键）一直同时是「按键」和「1.2 秒内连按两次 → 重启进配网」的手势。把它配成播放/暂停或回车后，快按两下就会当场重启：BLE 断开、宏被切断、热点开 5 分钟，而且没有任何提示说明是双击惹的。

- 新增设备侧开关 `CFG:GESTURE:0|1`（NVS `gestureEnabled`，缺省 `1`，与 1.3.13 完全一致）：`0` 时快速连按两次第 10 个输入只发两次按键，不重启。
- **只拦重启，不吞按键**：消抖、`sendKeyForInput(9)`、`BTN:<id>:9` 上报、`lastPressAt` 计时、上电后 10 秒武装窗口与安全模式判断全部照旧；关闭后上位机仍收到两条 `BTN:` 并执行两次动作。
- 关闭不影响另外两条入口：上电按住第 10 个输入约 0.2 秒、`CMD:BOOT_CFG`（上位机「进入配网模式」）；不会锁死。
- 协议只追加：写 `CFG:GESTURE:0|1`、探针 `CFG:GESTURE` → `GESTURE:<0|1>`、`CMD:GET_CFG` 末尾追加 `CFG_GESTURE:<0|1>`（在 `CFG_MEDIA:` 之后）。非法值（空 / `2` / `abc` / `01`）整条拒绝、值不变，日志 `[cfg] gesture REJECTED (bad=…, keeping <0|1>)`。
- 上位机「设备 → 按键布局」卡新增「双击第 10 个输入进入配网」开关：跟随 `CFG_GESTURE` 回读，参与待下发 / 对账 / 逐项回读；旧固件（不回 `GESTURE:`）整行置灰提示固件不支持，且一条 `CFG:GESTURE` 都不下发。12 键布局同样有第 10 个输入，开关照常可用。
- **回归**：`cd host && python -m pytest test_gesture.py -q`、`python tools/check_gesture_gate.py`。

## 上位机：日志页「导出…」，把筛出来的那几行直接存成附件 — 2026-11-19（WS-645）

日志只有内存里的 400 行，清空或重启就没了；要贴给别人的时候只能一行一行点「复制」，或者截图重打。筛出来的那个视图（级别 + 类型 + 设备 + 搜索）恰恰最有诊断价值，却带不走。

- 日志页「清空」左边新增「导出…」：导出**当前筛选命中的全部行**（不是整页、也不是仅屏幕可见），顺序与屏幕一致，每行格式与单行「复制」同源（`HH:MM:SS [类型] [设备名] 正文`，旧固件没有设备段就不加）。
- 文件前 5 行写明：标题、导出时间、上位机版本与形态（桌面版 / 浏览器）、实际生效的筛选（未生效写「全部」「(无)」，搜索词原样带引号）、命中行数，并如实写出内存缓冲 400 行 / 屏幕只留 300 行两个上限。
- 保存走系统「另存为」对话框，默认名 `BindDeckLite-log-<设备或 all>-YYYYMMDD-HHMM.txt`，非 `[A-Za-z0-9._-]` 的字符替换成 `_`；**UTF-8 带 BOM**，记事本 / 聊天窗口打开中文与 emoji 不乱码。临时文件 + 原子替换，写盘失败不留半份文件。
- 取消对话框零副作用：不写文件、不弹 toast、日志无新增行。0 行时按钮禁用并提示「没有可导出的日志」；导出期间按钮显示「导出中…」并禁用，只会弹一次对话框。
- 浏览器模式（没有原生保存对话框）改为复制到剪贴板，toast 说明「已复制 N 行日志到剪贴板」，不报「导出失败」。
- 只读：不发 `CFG:` / `CMD:`、不改 `config.json`、不动暂停 / 跟随与筛选控件；`text:` / `paste:` 沿用现有脱敏摘要，文件里不含宏原文。
- **回归**：`cd host && node --test test_log_export.mjs`、`cd host && python -m pytest test_log_export.py -q`。

## 上位机：侧栏回显「刚按下的输入」，两台同名键盘一眼分清 — 2026-11-17（WS-637）

两台设备同时连接时，侧栏每行只有名字和 BLE 地址，分不清按的是桌上哪块板；在设备页改引脚时选错设备还有实际后果。设备没有屏幕，「按键到底到没到电脑」也只能靠触发动作去猜。

- 任意页面按一下键，对应设备行的副标题在 1.2 秒内变成「按键 N」（9 个按键，N=1–9）或「输入 N」（编码器按压与 12 键布局的扩展键），副标题转强调色、整行加 1 px 强调色描边，约 2.5 秒后自动还原成地址。
- 判定只看 `/api/status` 的 `last_press.age`，不挂定时器、不改轮询频率（仍是 1200 ms）；连击会刷新编号，不合并成「×N」。
- 只对已连接的行生效：设备断开或提示期内断开，立即回到失败原因 / 地址，不残留描边。编码器旋转没有 `BTN` 事件，不触发提示。
- 旧后端（没有 `last_press`）行为与改动前完全一致；不改 `/api/status` 结构、不改按键页高亮、不加 `aria-live`，行高仍是 52 px。
- **回归**：`cd host && node --test test_device_row_view.mjs`。

## 配网页：保存一个表单会静默冲掉另一个表单的编辑 — 2026-11-10（WS-572）

配网页的 WiFi 与按键接线是两个独立表单，各自保存后整页返回 `/` 重新渲染。手机上
边看边改时（先填 WiFi 再改引脚，或反过来），保存其中一个会让另一个里没提交的输入
无声消失，页面没有任何提示；退出确认又永远在说「未保存的修改会丢失」，用户学会无脑
点确定，真丢了反而拦不住。

- **未保存状态**：页面标题下新增一行「有未保存的修改：WiFi / 按键接线」，只列真正
  被改过的组；改回原值即消失。基线是设备渲染进页面的值，自动填充 / 浏览器恢复表单
  不会误报，保存后新页面也不会残留。
- **跨表单拦截**：任一个保存按钮被点、而另一个表单还有未保存修改时，先弹出点名确认
  （例如「按键接线 / 编码器模式 / 休眠设置尚未保存，继续保存 WiFi 会丢弃这些修改」），
  取消后不提交、不跳转、输入原样保留；两个保存按钮下也会各显示一行同样的提示。
- **退出确认按状态生成**：没有未保存内容时只问「退出配网并重启？」；有改动时追加
  「以下修改尚未保存，会丢失：<组名>」。
- 按键表单的判定覆盖 `pin0`–`pin8`、布局、编码器模式、休眠开关与时长；12 键布局下
  只读的第 10–12 键固定行不参与判定。
- 不改表单字段名、`method` / `action`、跳转时长与 POST 路由；禁用 JS 时与之前完全
  一致（直接提交、无确认）；不做自动保存，也不引入 `localStorage` 草稿。
- **回归**：`cd host && node --test test_portal_dirty.mjs`（从 `src/main.cpp` 原样抽出
  `<script id='dirty'>` 在假 DOM 上真跑）。

## 上位机：自更新下载完成后 CMD 一闪而过、更新失败 — 2026-11-10（WS-570）

点「立即更新」后上位机退出，替换脚本一闪而过，程序还是旧版，也没有任何可查的
信息。三个各自都能立刻退出的坑：`tasklist | find` 的退出码把 tasklist 自身失败
当成「进程已退出」（抢在宿主退出前覆盖 → 必然失败）、`copy` 失败一次就回滚、
失败路径全 `2>&1` 到 NUL。

- **脚本写日志**：每一步（`[start]` / `[waitpid]` / `[copy] step=...` /
  `[waitnew]` / `[result]`）连同 `errorlevel` 与 `copy` 的原始输出写进
  `%LOCALAPPDATA%\BindDeckLite\updates\update.log`；每次运行先截断，旧结论不会
  误导这一次。
- **回滚后能说清原因**：上位机启动时读该日志，把失败步骤与原始报错写进日志
  面板（并落到 `host.log`），不再是笼统的「更新失败」。
- **替换重试**：`copy NEW → EXE` 每秒重试一次、最多 30 秒，扛住杀软 / 索引器
  的短暂锁定；用尽才回滚。
- **PID 等待可靠**：改为解析 `tasklist /FI "PID eq %PID%" /NH /FO CSV` 的输出，
  tasklist 不可用 / 报错时**当作仍在运行**继续等，绝不抢跑覆盖。
- **清理只读与残留**：copy 前 `attrib -R`、`del /F /Q` 清掉残留 `.bak`，
  备份删不掉就按失败处理（不会拿旧备份回滚）。
- **启动参数**：`start "" /D "<exe 目录>" "<exe>"`，新进程 CWD 回到 exe 目录。
- **不再闪窗**：启动标志改为 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`，
  正常更新不再出现控制台窗口。
- **回归**：`cd host && python -m pytest test_app_update.py -k "update_script or update_log or rollback_on_start"`；
  Windows 真机用例 `host/test_update_script_windows.py`（CI `windows-exe` job，
  两条：正常替换 + `NEW` 缺失）实际执行生成的 `.bat`，断言替换、备份、拉起与日志。

## 上位机：重连后自动以设备配置为准同步 — 2026-11-09（WS-561）

手机配网页是引脚、编码器模式与休眠的正式入口。改完保存后设备重启、BLE 恢复，上位机
虽然会自动重连，但表单仍是本机存档的旧值：用户之后只为改一个宏点「应用配置」，
全量下发的 `CFG:PINS:` / `CFG:ENC:` 就把手机上的改动静默写回了旧值。

- **重连自动对账**：设备「断开 → 连接」或切到一台已连接设备时，等链路稳定 2 秒，
  若本机有该设备的存档（`trusted`）、无未下发修改、不在 OTA 中，则静默读一次
  设备配置（复用 `/api/device/<id>/refresh`），以设备值为准刷新按键 / 编码器 /
  引脚 / 设备四块表单。每台设备每个连接周期最多一次。
- **只提示不覆盖**：本机还有未点「应用配置」的修改时不发请求，顶栏「待下发 N 项」
  左侧出现琥珀点并在设备页写明「设备已重新连接 · 本机有 N 项修改未下发 · 可能与
  设备当前值不同」；应用成功或手动读取成功后清除。
- **差异日志**：只有值真的变了才记一行「已按设备同步：按键引脚、编码器模式」；
  完全一致时表单不重绘、不新增同步日志行（`/refresh` 仍是既有行为，会顺带记一行
  固件版本）。旧固件不回完整配置时只记一行 warn，本周期不再重试。
- **回归**：`cd host && node --test test_reconnect_sync.mjs test_reconnect_pending.mjs`
  （import 生产判定模块 + 在假 DOM 上跑生产 `collectPending` / 重连入口）。

## 固件 1.3.10：经典 ESP32 深睡后叫不醒（唤醒源原先绑在非 RTC 的 GPIO5）— 2026-11-09（WS-542）

经典 ESP32 的入睡分支固定 `esp_sleep_enable_ext0_wakeup(ENCODER_SW, 0)`，而
`ENCODER_SW` 是 GPIO5 —— 不是 RTC GPIO，返回值又没人检查，于是芯片在**没有任何
唤醒源**的情况下入睡：默认 5 分钟自动休眠，关掉上位机后就再也叫不醒。

- **唤醒源按芯片 + 当前布局 + 当前引脚生成**：经典 ESP32 用 `ext1`（`ALL_LOW`）
  覆盖所有 RTC 可用的活动输入，并把当前布局的**第一个可唤醒输入**（默认按键 1 =
  GPIO13）加成 `ext0` 单键唤醒；C3 维持 GPIO0–5 单键 GPIO 唤醒。掩码不再写死
  GPIO5，编码器按压与 12 键布局的第 10–12 键不会被当成唤醒源。
- **注册失败不睡**：`ext0`/`ext1` 任一返回非 `ESP_OK` 打
  `[sleep] wake source failed rc=<n>` 并继续主循环；唤醒脚集合为空打
  `[sleep] skipped: no wake pin`，同样不进入深睡——不再制造「睡过去醒不来」。
- **RTC 上拉**：睡前对每个唤醒脚 `rtc_gpio_pullup_en` + `rtc_gpio_pulldown_dis`，
  避免浮空误唤醒或按键无效。
- **日志**：入睡 `[sleep] enter timeout=<ms> wake_gpio=<list>`、经典另打
  `[sleep] single-key wake gpio=<n>`；唤醒后（BLE 启动前）打 `[sleep] wake gpio=<n>`。
- **界面如实分三段**：上位机设备页与配网页都显示「可唤醒输入 / 需同时按住才唤醒 /
  不可唤醒」，随芯片、布局与（配网页里正在编辑的）引脚实时重算；旧固件
  （< 1.3.9）不显示该行。区间文案不再把编码器按压写成「按键 10」，配网页也不再
  把 C3 的按键 2–6 误判成要一起按住。
- **回归**：`cd host && node --test test_portal_wake.mjs`（从 `src/main.cpp` 抽取
  配网页 `wakeinfo` 脚本、从 `static/app.js` 抽取 `formatWakeList` 真跑）与
  `cd host && python -m pytest test_sleep_wake.py -q`（import 生产 `wake_inputs`）。

## 配网页新增「退出配网并重启」：手机上就能结束配网 — 2026-11-08（WS-551）

以前离开配网只有两条路：走到设备旁长按第 10 个输入约 1 秒，或者干等 5 分钟自动
超时。装进外壳、固定在桌下或线材较紧时很别扭，很多人保存完就直接离开，回来发现
键盘没反应。

- **固件**：配网页按键表单下方、OTA 链接上方新增「完成配置」区块，说明退出后热点
  关闭、设备重启、蓝牙恢复，且**未保存的表单修改会丢失**，主按钮「退出配网并重启」
  带一次 `confirm()` 确认（禁用 JS 时表单直接提交同样生效）。新增 `/exit` 路由：
  只接受 `POST`（`GET` 回 405，浏览器预取/链接预览不会误重启）；POST 先返回静态
  结果页「正在退出配网…」，约 1.2 秒后由 `loop()` 置 `g_bootReq = BOOT_REBOOT`
  走既有延迟重启路径，不在 WebServer 回调里 `ESP.restart()`。
- **不变**：退出只重启 —— 不写 NVS、不清 WiFi 凭据、不清主机绑定，与长按/超时退出
  结果一致；5 分钟自动退出与长按 1 秒退出语义不变；按键扫描、HID、OTA 路径不变。
- **回归**：`node --test host/test_portal_exit.mjs`（从 `src/main.cpp` 原样抽取页面
  区块与路由注册，断言 `/exit` 只注册 POST + GET 405、页面区块位置与确认文案、
  回调不直接重启、`loop()` 到点才置 `BOOT_REBOOT`）。

## 每个输入可配修饰键：Ctrl / Shift / Alt / Win 组合键由设备自己发 — 2026-11-07（WS-546）

以前一个输入只存一个键码，组合键只能走上位机宏 `key:ctrl+c` —— 锁屏、登录界面、
BIOS、游戏全屏，以及「只配对蓝牙、没装上位机」的第二台电脑上完全用不了；设备默认
的 F13–F22 在多数应用里也没有默认行为。

- **固件**：每个输入新增 4 位修饰键掩码（bit0 Ctrl / bit1 Shift / bit2 Alt / bit3
  GUI，v1 只发左变体），NVS 键 `mod<i>`，默认 0。`sendKeyForInput()` 先按掩码逐个
  `press()` 再按主键，8 ms 后统一 `releaseAll()`；主键为「不发键」时连修饰键也不发。
  新增 `CFG:MODS:<csv>`（个数必须等于当前布局输入数，每个 0–15，非法整条拒绝并保持
  原值）、`CFG:MODS` 查询（回 `MODS:<csv>`）与 `CMD:GET_CFG` 末尾的 `CFG_MODS:`。
  旧固件 / 旧上位机两个方向都保持原行为（默认掩码 0）。
- **上位机**：按键抽屉「HID 键」下方新增 Ctrl / Shift / Alt / Win 四个复选框，与键码
  同卡、走现有标脏与「应用配置」流程；摘要卡显示 `Ctrl + Shift + Esc`（顺序固定
  Ctrl→Shift→Alt→Win，键码 0 显示「不发键」）。`/api/apply` 在 `CFG:KEYS:` 之后发
  `CFG:MODS:`，回读 `CFG_MODS:` 写回 `keys[i].mods` 并参与逐项校验。
- **能力门控**：抽屉打开时用 `CFG:MODS` 探测能力，旧固件整行禁用并提示「当前固件
  不支持修饰键，请更新固件」，且不会下发 `CFG:MODS:` —— 不写死版本号。
- **协议 / 文档**：`docs/protocol.md` 增补 `CFG:MODS:` / `CFG:MODS` / `MODS:` /
  `CFG_MODS:` 与「每输入修饰键」一节。
- **回归**：`cd host && python -m pytest test_key_mods.py -q`（import 生产函数，覆盖
  行拼装与 12 值、越界截断、回读写入、非法回读整条拒绝、旧固件不下发、能力探测、
  摘要顺序与来源唯一）。


## 上位机在线自查更新 + 固件 OTA 在线检测/推送 + 版本源与 update.json — 2026-11-05（WS-523 / WS-526）

以前用户要手动去 GitHub 找包、手动替换 exe、手动选 bin 推 OTA。本期把
「检查更新 → 下载 → 校验 → 应用 → 重启 → 确认」做成上位机内的闭环。

- **版本源**：新增 `host/_version.py` 作为**唯一**版本源（发布流水线按 tag 注入；
  开发时可用 `BINDDECKLITE_APP_VERSION` 覆盖占位版）。版本号不再散落在 app.py
  与前端。Release 新增 `update.json` 清单（app + 三个型号固件的版本、资产名、
  SHA256、大小），`size`/`sha256` 全部由脚本从**实际发布文件**算出，不手写。
- **上位机自更新**：顶栏「检查更新」查 GitHub 最新正式 Release（ETag 条件请求，
  304 沿用缓存不当错误，60 秒防抖，超时 10 秒，支持系统代理与 `HTTP(S)_PROXY`，
  `GITHUB_TOKEN` 可选且绝不进日志）。下载到 `%LOCALAPPDATA%\BindDeckLite\updates\<版本>\`，
  边下边算 SHA256 并校验大小 —— 校验不符即删除临时文件、拒绝替换，绝不留下半成品
  exe。替换用只接受固定路径的临时更新器：等本进程退出 → 旧 exe 备份 `.bak` →
  覆盖 → 启动新 exe → 等新版本写标记；超时则回滚 `.bak` 并启动旧版。连续失败
  ≥2 次后暂停自动更新。设备正在 OTA 时拒绝更新（更新要退出上位机 → 会断 BLE）。
  目标目录不可写（如 Program Files）时提示手动下载并给 Release 链接，不动原 exe。
- **固件 OTA 在线检测**：设备页「固件更新」按 `chip` + `flash_kb` 判型号
  （ESP32 / C3 16MB / C3 4MB；`flash_kb=0` 的老固件与 2 MB 板 → 「该型号暂无在线
  固件」，不猜），下载对应 `ota_*.bin` 并校验后**走现有 `/api/ota/<dev_id>` 通道**推送，
  复用 `_ota_lock` / `_ota_validate` / `_ota_slot_cap` / `_ota_validate_image` 与现成
  进度接口；五段进度：下载 → 校验 → 推送 → 设备重启 → 确认版本。远端版本 ≤ 当前
  版本只报「已是最新」，不降级、不重装。
- **发布流程**：Release 正文必须含「本次更新」+ 四个小节，缺失时 publish job 直接
  失败、不发 Release（WS-523 验收 11）。
- **回归**：`cd host && python -m pytest test_app_update.py test_fw_update.py -q`
  （import 生产函数 `host/app.py` 与 `host/online_update.py`：版本比较、清单/回退解析、
  SHA256 不符、ETag 304 与防抖计数、四类型号映射、跳过版本、OTA 锁、回滚计数、
  更新器脚本只接受固定路径、目录不可写）。

## 宏停止日志的步号统一为「实际所在的那一步」；停止后按钮不再来回跳 — 2026-11-05（WS-498）

宏被停止时，日志里的「第 k/N 步」只有一种含义：**用户按下停止时正在跑的那一步**。
以前两种口径混在一起：`wait:` 步在 50 ms 分片里被打断，报的是当前步；而 `text:` /
`paste:` / `app:` 无法中途打断，取消标记要到下一步边界才被看到，于是报成了**下一个**
步骤。复现：`paste:xxx → key:enter`，在粘贴过程中停止，日志写「第 2/2 步（key）」——
宏明明停在粘贴（step 1）上。日志是唯一的审计线索，同一件事不能有两种说法。

- **宏循环**：记住刚跑完的那一步（`ran_step` / `ran_type`），步骤边界统一报它；
  `wait:` 步的既有语义不变（分片里打断仍报当前步）。最后一步执行期间到达的停止
  也不再被吞掉——循环结束前补一次检查，不再静默记成「动作成功」。
- **停止接口**：`/api/action/cancel` 先看 claim 是否还活着。只要 claim 在，回的
  就是 `cancelling`（宏还在收尾），只有**一个 claim 都没有**时才回 `already_done`。
  以前重复点停止会拿到 `already_done`，前端据此把卡片切回「测试动作」，1.2 秒后
  轮询又把它翻回「停止」——用户点完停止只看到一个 toast，按钮却还在那里来回跳。
- **前端**：`cancelling` 保持「正在停止…」直到轮询确认宏退出；`already_done`
  才回空闲态。
- **回归**：`cd host && python -m pytest test_action_cancel.py -q`（import 生产
  `run_action` / `_cancel_action` / `_action_claim_alive` 与
  `/api/action/cancel` 路由）；前端契约另见 `node --test host/test_stop_button.mjs`
  （加载生产 `host/static/app.js` 在假 DOM 上真跑 `stopAction`）。

## 本机没有存档的设备先声明「显示的是默认值」，覆盖前必须确认 — 2026-11-03（WS-512 / WS-513）

`config.json` 在 exe 同目录，换目录 / 换电脑 / 重装系统就等于一份空存档。以前上位机
第一次看到设备时会直接造一份默认配置并当成设备真值：引脚 / 键码 / 编码器模式 / 休眠
全是本机默认值，顶栏却一句提示都没有，点「应用配置」就把设备 NVS 里的真实配置覆盖了。
现在每台设备多一个 `trusted` 标记记录「本机存档是不是从设备读来的」：

- **服务端**：`new_device_cfg()` 建出的条目 `trusted: false`；「读取设备配置」四组
  （pins / keys / enc / sleep）全部回报并解析成功才置 `true` 并落盘，部分回报不动；
  `apply_device()` 只有每项回读都与下发值一致才置 `true`，任何一项被拒 / 未回报保持
  原值；`POST /api/config/<id>` 的字段白名单不含该字段，草稿自动保存改不了它。
- **存量兼容**：老 `config.json` 没有该字段时按 `true` 处理（`device_cfg()` 里
  `setdefault`），且不会为了补字段而写盘——存量用户不新增摩擦。
- **提示条**：选中 `trusted === false` 的设备时，页签下方出现常驻琥珀色提示条
  「本机没有这台设备的配置存档 · 现在显示的是默认值」，副文案说明哪几组是本机默认值，
  布局若已从设备探测到会注明。主按钮「从设备读取」走现有回读流程（含 OTA 锁与未下发
  修改确认），成功后提示条消失、「待下发」归 0；「先忽略」只关本次会话的提示条，
  不写配置、不解除下发确认；设备未连接时按钮禁用并给出 `title`。
- **下发确认**：`trusted === false` 且本次会话没成功读取过时，「应用配置」在引脚校验
  通过后先弹一次 `confirm`；取消则一条 `CFG:` 都不发，设备值保持不变。
- **不留后门**：布局探测（`LAYOUT:`）只更新布局，绝不把 `trusted` 置 `true`。
- **回归**：`cd host && python -m pytest test_device_trust.py -q`（import 生产函数
  `new_device_cfg` / `device_cfg` / `read_device_config` / `apply_device` 与
  `/api/config`、`/api/device/<id>/layout` 路由）。

## 键码「不发键」：只跑上位机动作的输入不再向焦点窗口发 HID — 2026-11-02（WS-508 / WS-509）

以前想做一个「按下只开浏览器 / 只跑宏」的键，只能在键码表里挑一个「看起来无害」的
键，但它仍会打进当前焦点窗口；挑 Enter / Space / 字母 / Esc 就直接往正在编辑的文档里
打字。现在键码表多了哨兵值 `0`：

- **上位机**：`KEY_CODES` 末尾加 `("不发键（仅上位机动作）", 0)`，下拉里单独收进
  「特殊」`<optgroup>`，第一项仍是 `F13`（未知键码回退时不会假装成「不发键」）。
  选中不发键且动作为「无」时，卡片显示灰字「该键不会发送任何输入」。
- **固件**：`sendKeyForInput()` 在 `buttonKeys[idx] <= 0` 时直接返回——不发 HID、
  连一帧全 0 报告都不发，不影响连接判断、`BTN:` 事件与其它输入；编码器按压与
  12 键布局的 9–11 号输入走同一函数，自动生效。
- **读回**：`0` 原样下发（`CFG:KEYS:` 第 N 位为 `0`）、原样回报，不被当成缺省值
  覆盖成 `F13`；「读取设备配置」后下拉仍是「不发键」。
- **降级**：旧固件（≤1.3.7）收到 0 会多发一帧全 0 报告，OS 不会据此输入字符；
  完全静默需 v1.3.8 起。旧上位机读到 0 时显示第一项 `F13`，底层值仍是 0。
- **文档**：README 键码说明、`docs/protocol.md` HID 键码表、帮助浮层。
- **版本**：`FW_VERSION` 1.3.7 → **1.3.8**（`VERSION:` 首字段）。
- **回归**：`cd host && python -m pytest test_keycode_none.py -q`（import `KEY_CODES`、
  `apply_device`、`_apply_cfg_field` 生产函数）。

```bash
cd host && python -m pytest test_keycode_none.py -q
pio run -e esp32dev -e esp32c3 -e esp32c3_16mb
```

## 配网页按键自检：按下哪颗键就高亮哪一行（`GET /keys/state`） — 2026-11-01（WS-504 / WS-505）

配网期间 BLE 是关的，上位机那套 `BTN:` 实时高亮在这时正好用不了：填完引脚只能长按退出
配网、回电脑开上位机、看高亮、再进配网改脚，一轮一轮来回；虚焊、插错排针、A/B 相搞反
与「固件不认这个脚」也因此分不清。

- **固件记录「最近一次按下的输入」**：`{seq, index, gpio}`，在现有去抖扫描的 `pressed()`
  分支里更新（不新增采样），12 键布局下只有当前布局的活动输入才计入；编码器旋转与按压
  （编码器布局下的第 10 路）不参与。只读、不写 NVS、不发 HID。
- **`GET /keys/state`（仅配网模式注册）**：返回 `{"seq":N,"index":i,"gpio":g}`，没按过
  任何键时是 `{"seq":0,"index":-1,"gpio":-1}`；普通模式不注册该路由。响应带
  `Cache-Control: no-store` 与 `Connection: close`，避免单客户端 WebServer 被 keep-alive
  占住。**不进** `CFG:` / `CMD:` 行协议。
- **配网页自检区**（按键接线表格上方）：400 ms 轮询，`seq` 变大才更新；有对应行的输入
  （0–8）整行加绿色左边框 + 行尾「已触发 · GPIO N」，1.5 秒后褪去，自检区保留
  「最近触发：按键 N（GPIO X）」；12 键布局的 index 9–11 没有可编辑行，只在自检区显示
  「第 N 键（GPIO X）」。行上的 GPIO 取当前输入框的值，改完引脚立刻按新键就落在新行。
- **异常**：连续 3 次失败按「有没有拿到响应」区分——拿不到响应显示「配网已退出，请重新
  进入」，拿到异常响应显示「设备忙，稍后自动重试」（失败后退避到 2 秒）；旧固件
  （404，或 302 回首页）显示「当前固件不支持按键自检」。不清表格、不弹窗、不改行高。
- **文档**：README 配网章节补自检用法。
- **回归**：`python tools/check_key_selfcheck.py` + `node --test host/test_portal_selfcheck.mjs`
  在 `main` 上前者 15 条 FAIL、后者直接抽不到脚本（1 fail）；合入后全绿。前者读
  `src/main.cpp` 断言接线（扫描挂钩、路由只在 `setupProvisioning()`、不碰 NVS/HID/行协议），
  后者把 `cfgPage()` 里的内联脚本**原样抽出**在假 DOM 上跑，覆盖基线、高亮/褪去、表单新值、
  12 键 index 10、404 / 旧固件、网络失败 / 忙碌、重启 seq 归零共 11 条。
- **未做**：编码器自检、按键历史 / 次数统计、自检结果落盘；上位机与协议零改动。

```bash
python tools/check_key_selfcheck.py
node --test host/test_portal_selfcheck.mjs   # 11 passed
pio run -e esp32dev -e esp32c3 -e esp32c3_16mb
```

## 12 键布局（无编码器）：`CFG:LAYOUT` + 输入映射 + 配网页 + 上位机 — 2026-11-01（WS-499 / WS-500）

同一套固件支持两种硬件形态，默认行为与 v1.3.6 完全一致（10 输入、5 种编码器模式、
配网页 9 行、上位机 10 张卡）。

- **NVS**：新增 `encOn`（默认 `true` = 编码器布局），与 `cfgVer` 独立，**没有 bump
  `CFG_SCHEMA`**，升级不会重置用户已保存的引脚。
- **协议（纯增量）**：`CFG:LAYOUT:<0|1>` 设置（1 编码器 / 0 12 键）、`CFG:LAYOUT`
  查询回 `LAYOUT:<0|1>`；`CMD:GET_CFG` 末尾追加 `CFG_LAYOUT:`（旧固件不发）。
  `VERSION:` / `CFG:PINS` / `CFG:KEYS` 的既有字段与顺序不变。
- **12 键映射**：`0–8` = 9 个按键脚，`9` = 原编码器按压脚（同一根线，仍是 `F22`），
  `10` = 原 A 相，`11` = 原 B 相，默认键码 `F23` / `F24`。`CFG:KEYS:` 在 12 键布局下
  接受 12 个值，旧的 10 值写法仍可用（缺的后两位取默认）。
- **编码器停用**：12 键布局下不启动采样（`esp_timer` 停止，可运行中切换）、不发 `ENC:`；
  `CFG:ENC` 仍可读写，写入时日志说明「12 键布局下旋转不生效」，不静默丢配置。
- **配网手势**：仍复用输入 9 那一路（上电按住 / 1.2 秒内双击），两种布局同一段代码。
- **引脚校验**：12 键布局下原编码器三脚合法；仍按芯片排除 Flash / 仅输入脚；与固定的
  第 10–12 键一起查重，文案为「该脚在 12 键模式下是第 N 键」。
- **配网页**：新增「按键布局」下拉；12 键布局下 9 行可编辑 + 一行只读「第 10–12 键固定
  为 GPIO…」。保存按键配置时**只有表单带了 `layout` 字段才写布局**（沿用 WS-408 教训）。
- **上位机**：解析 `LAYOUT:` / `CFG_LAYOUT:`；旧固件不回该行 → 仍是 10 张卡。12 键布局下
  按键页 12 张卡（第 11/12 标「扩展」）、键码 12 项，编码器页禁用并提示，设备页显示布局并在
  「按键布局」卡片里切换。旧固件收到 12 键配置时明确提示「当前固件不支持 12 键布局」，
  不下发任何 `CFG:` 假装成功。
- **休眠唤醒**：唤醒源按当前布局覆盖输入 9–11 中芯片实际支持唤醒的引脚。
- **文档**：`docs/protocol.md` 补 `CFG:LAYOUT` / `LAYOUT:` / `CFG_LAYOUT:` 与 `BTN:0–11`，
  README 补 12 键硬件形态、输入编号与配网手势。
- **回归**：`cd host && python -m pytest test_layout.py -q`（本文件 18 条用例在 `main` 上
  18 failed：函数/字段不存在；合入后 18 passed）——直接 import `app.input_count` /
  `app._on_line` / `app.apply_device` / `app.validate_pins`，覆盖 `LAYOUT:1` / `LAYOUT:0` /
  缺该行三种情况的输入数量（10/12/10）、12 项键码表与 F23/F24、旧固件降级与拒绝下发。
- **旧配置升级（WS-503）**：v1.3.6 的 `config.json` 只有 10 条 `keys`，切到 12 键布局后
  `device_cfg()` / `load_config()` 会幂等补齐到 12 条（第 11/12 条取默认 F23/F24），
  不再每次下发都报「按键被拒」；引脚提示也不再把这固定三脚列成「可用」。

```bash
cd host && python -m pytest test_layout.py -q      # 18 passed
pio run -e esp32dev -e esp32c3 -e esp32c3_16mb     # 3 environments green
```

## 设备页引脚逐行校验 + 应用阻断 + `/api/apply` 不再 500 — 2026-10-29（WS-476）

设备页的 9 个引脚框只是 `parseInt` 后写进配置：清空一格得到 `NaN`，
`JSON.stringify` 落成 `null`，`apply_device()` 在 `int(None)` 上抛 `TypeError`，
用户只看到右上角一个 500；引脚约束（Flash / 仅输入 / 编码器脚 / 重复）只有设备侧
知道，被拒后只能整块黄框。

- 后端一份规则：`host/app.py` 新增 `validate_pins(pins, chip)`，与 `src/main.cpp`
  的 `isValidButtonPin` / `isValidPinSet` 对齐（非空、`0-39` 整数、9 值不重复；C3
  排除 11-17 与编码器 20/21/10，经典排除 6-11、34-39 与编码器 18/19/5），逐行返回
  `{index, code, message}`。
- `/api/apply` 在拼 `CFG:PINS` 之前先校验：非法时返回 `400 {"ok":false,"error":"按键 3 不能为空"}`，
  一条 `CFG:` 都不发，不再 500。
- `/api/defaults` 同时是只读的规则/校验入口：`?chip=&pins=` 回 `pinErrors` 与
  `pinRules`（规则 + 提示文案），不带参数时行为不变；前端不再抄一份判定。
- 设备页：每行预留 `small.pin-error`（`aria-live`），停止输入 300 ms 或失焦后校验；
  错误行红边 + `aria-invalid` + 行内文案，标题旁「N 处需要修正」；「应用配置」有错时
  不下发、toast「按键引脚有 N 处错误」、滚动并聚焦第一处错误行；切换设备 / 读取设备
  配置重绘后按当前值重算，不残留上一轮。
- 旧配置里的 `null` / 非数值 / 不足 9 项打开设备页即标红，不改写用户的值。
- 窄屏：顶栏右侧状态与按钮换行，390 px 无横向滚动；错误文案在输入框下方换行。
- 回归：`cd host && python -m pytest test_pin_validation.py -q`（修复前：函数不存在 /
  `POST /api/apply` 500；修复后 24 passed）。

```bash
cd host && python -m pytest test_pin_validation.py -q     # 24 passed
```

## 移除 `esp32c3_2mb` 环境与发布产物 — 2026-10-28（WS-460）

2 MB Flash 的 C3 模块不再维护：4 MB 分区表在 2 MB 芯片上会被 bootloader 判为
无效，必须单独维护一份单槽分区表，收益不足以抵消额外的构建/发布分支。

- `platformio.ini` 删除 `[env:esp32c3_2mb]` 及其说明注释；保留 `esp32dev` / `esp32c3` / `esp32c3_16mb` 三个环境。
- 删除 `partitions/binddecklite_2mb_c3.csv`。
- `tools/build_release.py` 的 `TARGETS` 去掉 `c3_2mb`，`--target` 只接受 `esp32 | c3 | c3_16mb`；顺带补上 argparse，`--help` 不再触发一次完整构建。
- CI：`build-firmware.yml` 矩阵只剩 3 个 env，`release.yml` 不再校验 `merged_binddecklite_c3_2mb_*.bin`。
- 设备运行时诊断（上报 2048 KB 无 app1 时提示不支持上位机 OTA）保持不变，已售出的 2 MB 设备仍能正确提示。
- 回归：`pio run -e esp32c3_2mb; echo exit=$?`（改动前 `exit=0`，改动后非 0，`UnknownEnvNames`）。

## 设备页「运行状态」卡片 + `CMD:SYSINFO` — 2026-10-27（WS-445）

固件早就算出了运行时长、上次复位原因、NVS 是否可用和空闲堆，但只打到 Serial：
打包版 exe 没有控制台，C3 不插 USB 线也看不到，设备自己重启时用户只能猜是深度睡眠、
掉电、看门狗还是自己点了重启。

- 固件新增只读命令 `CMD:SYSINFO`，回一行
  `SYS:uptime=<秒>,reset=<esp_reset_reason()>,nvs=<0|1>,heap=<字节>,safe=<0|1>,boots=<n>`。
  只回不播，不改 `VERSION:` / `CFG:*`，不动启动、NVS、OTA 路径。
- 上位机新增 `POST /api/device/<dev_id>/sysinfo`（2 秒超时，结果只放运行时字典，
  不写 `config.json`）与设备页「运行状态」卡片：上次复位、运行时长、NVS、空闲堆，
  右上「刷新」+ `采样 HH:MM:SS`。打开设备页 / 重连 / 点刷新各采样一次。
- 着色与提示：`nvs=0` 红；`heap < 20 KB` 琥珀 + 「内存偏低，可能影响 OTA」；
  `safe=1` 安全模式说明；`reset=deepsleep` 补「设备是睡着了，不是死机」；
  断开时保留上次值并标「已断开，非实时」。旧固件 2 秒无响应按
  「当前固件不支持运行状态（需更新固件）」渲染，不弹 toast、不写 error 日志。
- 回归：`cd host && python -m pytest test_sysinfo.py -q`。

```bash
cd host && python -m pytest test_sysinfo.py -q     # 19 passed
```

## 16MB C3 根因修复：`flash_mode` 未固定导致运行时读路径失效 — 2026-10-27（WS-377）

`[env:esp32c3_16mb]` 一直没有设置 `board_build.flash_mode`，于是 app 继承了
pioarduino 的默认值 **QIO**，而 16 MB 专用 bootloader（`bl_idf/`）跑的是
**DIO**（`CONFIG_ESPTOOLPY_FLASHMODE_DIO=y`）。模式不一致时坏的是**读**，不是写：

- `esp_flash_read()` / `esp_partition_read()` 对**所有**地址都返回 `0xFF` 或陈旧值，
  连 0x0 的 bootloader 与正在运行的 app 自己的镜像头都读不出来；
- 写入一直是好的（PC 侧 `esptool read-flash` 能在预期地址找到 app 写进去的字节）。

由此串起此前所有症状：`Update.end()` 的读回校验必然失败（`read_error(3)`）；
`[ota][wt]` 探针判 `flash_write_dead`（app1 与 storage、1/256/4080 字节全不匹配，
绕过分区层直接 `esp_flash_write` 也一样）；NVS 静默不持久（`CFG:ENC:3` 生效并回
ACK、重启回到 0），BLE 身份因此每次重启重置。

修复是一行配置：给 `[env:esp32c3_16mb]` 显式补 `board_build.flash_mode = dio`。
真机验证（16 MB C3，`/dev/ttyACM0`）：

- 驱动 `read_mode` 由 5 → 3，`[ota][wt]` 全部 `match=1`，五个偏移的
  `spi`/`mmap` 双视图 `same=1`；
- NVS 持久化恢复：`CFG:ENC:3` 重启后仍为 3；
- 端到端 OTA 通过：1,365,488 字节经 `Update` 流式写入 → `end(true)` 成功 →
  重启进入新镜像，`CMD:VERSION` 报 `1.3.6`。

```bash
python tools/check_flash_mode.py          # 改前 FAIL，改后 OK
cd host && python -m pytest test_flash_mode.py -q   # 5 passed（含 4 个变异用例）
```

`tools/check_flash_mode.py` 交叉校验 `platformio.ini` 与 `bl_idf/sdkconfig.defaults`
的 mode/freq/size 三项，任一侧漂移都会报红，避免这行配置再被悄悄删掉。

## 16MB C3 OTA：写后逐块校验 + 按页重写 + `[ota][wt]` 写探针 — 2026-10-27（WS-433）

固件侧（`src/main.cpp`）。16 MB C3 上 OTA 一路 `ESP_OK`、槽里读回全 `0xFF`，
`Update.end()` 报 `read_error(3)`。本版不再信任写返回值。

- **写后立即校验（`otaWbCheckBlock`）**：数据按 4 KB 块暂存后交给 `Update`，
  每块落地即用 `esp_partition_read`（SPI 直读，非 MMU/cache）比对；因为
  `Update` 的缓冲正好 4 KB 且滞后一块（前 16 字节留到 `end()`），块 N 交出后
  0..N-1 一定已在槽上，校验偏移因此是确定的。块 0 跳过 `0x00..0x0F`。
- **一次自愈（`otaWbRepair`）**：校验不一致时按 `chip_drv->sector_size` 擦除，
  再按 `chip_drv->page_size`（本芯片 256）逐页重写，从不跨页；重写后再校验，
  两次都不一致才 `ACK:OTA:ERROR:write_not_verified`。配网页同样显示「升级未开始：
  write_not_verified」。
- **尾部扇区先擦（第二个缺陷）**：`Updater::_writeBuffer()` 只在 64 KB 边界擦除，
  镜像最后不足 64 KB 的那一块会被直接编到旧镜像残留上（NOR 只能 1→0），镜像
  校验因此必失败。`otaWriteFinish()` 现在先擦尾部扇区再写（只影响镜像末尾之后
  的字节）。
- **`[ota][wt]` 探针**：app1+0x2000（不碰镜像头）与 `storage` 尾部各 4 KB 上，
  分别写 1 / 256 / 4080 字节并立即读回，逐组打印 `erase_err`/`write_err`/
  `read_err`/`mismatch` 与发送/读回 hex，另打一次直接 `esp_flash_write()` 的
  返回码；再打印 `chip_drv` 的 page/sector/block_erase、`esp_flash_get_size`、
  写保护位与 `chip->read_mode`。结论行 `verdict=` 四选一：`page_crossing` /
  `app1_only` / `flash_write_dead` / `partition_vs_chip`。随 `CMD:FLASHTEST`
  与 ≥8 MB 板开机自检运行。
- **回归**：`python tools/check_ota_write_verify.py`（改动前 14 条 FAIL，改动后
  OK）；`cd host && python -m pytest -q` 162 passed；四个 env 全绿。

## 重启后无法重连：诊断 + 自愈 + 清除绑定真正生效 — 2026-10-27（WS-410 / WS-407）

固件侧（`src/nimble_hid.cpp` / `src/main.cpp`）。设备重启后电脑在「已连接 /
已配对」之间反复闪、需手动删设备才能恢复的根因与修复。

- **诊断 + 自动定性**：`onDisconnect` 打印断开 `reason` 数值 + 名称、对端 OTA 与
  identity 地址、`isEncrypted()` / `isBonded()`；`begin()` 把 `IRK fp` 扩到完整
  16 字节、新增 `bonds(PEER_SEC)=N`，并**自动打 `CASE=`**：NVS 存上次 IRK 比较
  （变→B）、`hostBound && bonds==0`→A、否则绑定态→C。不再靠人工推断。
- **自愈只认密钥类失败（评审 must-fix #2）**：`isSecurityFailureReason` 只含
  0x205（认证失败）/0x206（PIN/key missing）/25（EENCRYPT）/SM 0x5xx；
  **排除 0x208（supervision timeout = 走远/断电）、0x213/0x214/0x216、0x23E**，
  正常断开绝不写 bond。并用 `static_assert` 对真实分类函数做构建期回归护栏：
  把 0x208 加回「清 bond」集合会直接编译失败。
- **删 bond 真正成功（评审 must-fix #1）**：`ble_gap_unpair()` 在对端分发过 IRK
  且广播/扫描进行中时返回 `BLE_HS_EBUSY`（本工程 `onDisconnect`/`keepAdvertising`
  几乎一直在广播），原实现必失败且失败后清了 pending 不重试。现改为：删前
  `stopAdvertising()` 并记录原状态、删后恢复；直接调 `ble_gap_unpair` 取 rc，
  `EBUSY` 保留 pending 重试（250ms 节流），`ENOENT` 视为已删/无记录并清请求。
- **订阅门只认 identity（评审 must-fix #3）**：`peerBonded || idMatch` 会把「刚配
  对成功的第二台 PC」也放行（`sec_state.bonded` 只说明有 bond，不说明是不是本机
  绑的那台）。改为**只按解析出的 identity 地址 == 存储的绑定地址**放行，陌生
  主机一律拒绝（WS-319 不回退）。
- **A 类自愈（评审 should-fix #5）**：`app 已绑定 + 无 BLE bond + 密钥类失败` 时，
  延后清应用层绑定，让对端重新配对后再绑定，避免 identity-only 门在 bond 丢失后
  永久锁死。
- **C 地址匹配**：identity 解析不出来时单独打 `reject CASE=C: ... identity NOT
  resolved`，与「未绑定的新主机」区分开。
- **清除绑定真正清干净（part 4 / 评审 WS-411 #4）**：`CMD:CLEARBOND` 同时删
  NimBLE bond。**对端仍连接时不当场拆链**：记下地址，等所有 central 断开后再
  unpair（延后到 `loop()` 的 `processPendingBleWork()`），并打
  `CLEARBOND: link active -> bond will be removed after disconnect`。
  `CMD:GET_BOND` 的 `BOND_STATUS:bound,<masked>` / `unbound` **字段数不变**
  （WS-423：诊断走独立行 `BOND_DIAG:peer_sec=N,nimble_bond=0/1`，不再追加到
  `BOND_STATUS`，否则旧上位机 `split(",", 1)` 会把 `addr` 变成整段尾巴）。
- **回归**：四个 env `pio run -e esp32dev / esp32c3 / esp32c3_2mb / esp32c3_16mb`
  全绿；`pio run -e esp32dev` 同时是分类回归命令（`static_assert` 失败即红）。

## 配网页：编码器模式回显、不再静默重置、引脚错误原地回填 — 2026-10-27（WS-408）

- **回显**（`src/main.cpp` `cfgPage()`）：编码器下拉按当前 `encMode` 输出
  `selected`，不再永远是第一项「0 音量」；第 5 项文案由「4 应用音量」改为
  「4 上位机动作」，与上位机（WS-389）一致。
- **不再静默重置**（`POST /keys`）：`encMode` 只在表单真的带 `enc` 字段时
  才写入（`cfgServer.hasArg("enc")`），缺字段保留 NVS 原值。此前只改按键
  引脚、点「保存按键配置」会把编码器模式写成 0。
- **校验失败原地回填**：不再返回一句「引脚无效或重复」的裸 400 文本页，
  改为以 400 重新渲染配置页 —— 顶部红色错误条逐条写清原因（重复的按键对、
  C3 的 GPIO 11-17、经典 ESP32 的 6-11 / 34-39、与编码器 CLK/DT/SW 冲突、
  非 0-39 整数），出错输入框红框 + `aria-invalid='true'`，回填本次提交的
  9 个引脚与 enc / sleep 选择，不写 NVS。
- 判定规则未变：`isValidButtonPin()` / `isValidPinSet()` 保持原样，
  `pinRejectReason()` 只负责把拒绝原因讲清楚；  `CFG:PINS` / `CFG:ENC`
  协议与 `/keys` 字段名不变。

## 宏新增 `app:` 步骤：启动桌面应用程序后再输入文字 — 2026-10-22（WS-387）

- **新增宏步骤 `app:<exe> [args]`**（`host/app.py` `_parse_app_cmd` /
  `_resolve_exe` / `_open_app` / `_wait_app_foreground` + `run_action` macro
  分支）：一个按键完成「打开桌面应用 → 自动输入文字」。复用
  `subprocess.Popen`，不新增动作类型，保持「一个按键 = 一个宏」模型。
- **单次解析**（`_parse_app_cmd`）：全仓只 split 一次 → `_resolve_exe(exe)`
  → `Popen([resolved] + args)`；`run_action` / `_open_app` / 测试共用同一
  函数，避免各拆各的导致带参数时 exe 预检判死、环境变量展开在启动时丢失。
- **PATH 程序名解析**（`_resolve_exe`）：支持 `%VAR%` / `~` 展开 +
  `os.path.exists` + `shutil.which`，只对 exe token（非整条命令行）做解析。
- **焦点等待两阶段策略**（`_wait_app_foreground`）：Windows 先被动等前台
  句柄变化，超时后按 **PID**（`GetWindowThreadProcessId` + `Popen.pid`）匹配
  窗口并 `_force_foreground` 兜底（替代按标题 substring 匹配，真实标题如
  "Untitled - Notepad" 不含 exe 名）；非 Windows 返回 `None`（不是
  `False`），调用方仅在 `False` 时告警，避免 macOS/Linux 误报超时。
  PID 兜底的前提：`Popen.pid` 只对**自身持有窗口**的进程有效；Chrome /
  VS Code / 微软商店应用会把窗口交给子进程，此时按 PID 匹配不到，需要
  用户用 `wait:` 手动兜底。
- **引号参数不拆碎**（`_parse_app_cmd`）：参数以 **列表** 返回，`_open_app`
  直接使用、不再二次 `shlex.split`，否则 `"hello world"` 会在
  「拼接 → 再切分」中丢掉引号边界，变成两个参数。
- **自研分词器**（`_split_app_tokens`）：不再用 `shlex.split` —— 它
  （`posix=False`）只在 token **开头**识别引号，`--title="My App"` 会被
  拆成 `--title="My` + `App"`，应用收到错误 argv 且无任何提示。现在引号
  可出现在 token 任意位置（`--title="My App"` → 一个参数
  `--title=My App`），反斜杠保持字面量（Windows 路径不被吃掉），单引号
  也可用（`'/usr/bin/foo'`），词内撇号（`Bob's`）仍按字面量处理。
- **引号不配对不中断宏**（`_parse_app_cmd` / `_app_cmd_error`）：落单的
  引号（`"` 或 `'`）会让分词器抛 `ValueError`，异常逃出宏循环会让
  **后续所有步骤都不执行**。现在整条命令行判为不可信 —— **不启动任何
  进程**（旧实现会「补齐引号后重试」，把伪造的参数 `unclosed` 传给应用
  并照常打开），该步跳过并记「app: 命令行引号不配对」，宏继续跑。
- **`app:` 值为空有日志**（`run_action`）：空值原先静默跳过，现在记
  「app: 未指定可执行文件」。
- **子进程不残留僵尸**（`_APP_PROCS` / `_reap_app_procs`）：`_open_app`
  返回的 `Popen` 此前从不 `poll()`，进程退出后会在宿主里留下僵尸并触发
  `ResourceWarning`。现在保留引用并回收已退出的子进程。
- **macOS 参数顺序**：`open <exe> --args <args>`（`--args` 必须在目标
  之后，否则 open 没有目标，应用根本不会启动）；无参数时不拼 `--args`，
  避免把悬空的 `--args` 传给应用。
- **文档**：`README.md` 宏表新增 `app:`；`index.html` 帮助新增语法行、
  完整示例与两条排查条目，并注明等待仅 Windows 有效。
- **测试**：`host/test_macro_parse.py`（47 例）直接 import 生产函数，
  覆盖 `_split_app_tokens` / `_parse_app_cmd` / `_app_cmd_error` /
  `_resolve_exe` / `_open_app` / `_wait_app_foreground` 及 `run_action` 的
  `app:` 分支（含带参数、引号参数不拆碎、`=` 形式引号参数、落单双引号 /
  单引号不中断宏且不启动进程、空值有日志、环境变量展开失败、非 Windows
  不误报、Windows 超时告警）。
  用例不依赖平台专有路径（`/bin/echo`、`sys.executable`），保证
  windows-latest 的 CI 门禁可用。
- 未触碰 `url:` / `browser:` / `key:` / `paste:` / `delay:` 与 `launch` /
  `command` / `media` 分支，无回归面。

## OTA 校验与诊断：设备错误详情 + 上位机发送前镜像预校验 — 2026-10-22（WS-363）

- **设备端 `end_failed` 详情**（`src/main.cpp`）：`Update.end(true)` 失败时回复
  `ACK:OTA:ERROR:end_failed:<detail>(<code>)`，`<detail>` 为 `otaUpdateErrorText()`
  映射的 `Update.getError()` 短原因。映射改用 `Update.h` 的 `UPDATE_ERROR_*` 宏做
  `switch`（编译期校验，不随版本漂移）：`write_error`(1) / `erase_error`(2) /
  `read_error`(3) / `no_space`(4) / `bad_size`(5) / `stream`(6) / `md5`(7) /
  `magic_byte`(8) / `activate`(9) / `no_partition`(10) / `bad_argument`(11) /
  `abort`(12) / `decrypt`(13)。本设备 `Update::end()` 只走 `_enablePartition`/
  `_partitionIsBootable`（失败=3 READ）与 `esp_ota_set_boot_partition`（内部
  `esp_image_verify`，失败=9 ACTIVATE），实际只会看到 3 或 9。旧上位机仍按
  `end_failed` 前缀匹配，向后兼容。
- **`VERSION:` 增加第 5 字段 flash(KB)**：`VERSION:<fw>,<model>,<chip>,<build>,<flash_kb>`，
  上位机据此精确推算 OTA 槽容量（16 MB 表 3 MB、4 MB 表约 1.94 MB），旧固件缺省为 0（未知，按 3 MB 兜底）。
- **上位机发送前镜像预校验**（`host/app.py` `_ota_validate_image`）：首字节 `0xE9`；
  `0x20` 处必须是 app 描述符 magic `0xABCD5432`（拒绝 merged 整片包）；按段数与长度累加
  核对声明长度；尾部 SHA256 校验：`hash_appended=1`（第 23 字节）时必须尾部 32 字节
  哈希存在且匹配（否则判损坏，不再走宽松的段表兜底，修复 `d[:-32]`/`d[:-33]`/`d[:-43]`
  被误放行）；`hash_appended=0` 时退回段表 walk（容忍 ≤16 字节对齐填充）；文件大小
  不得超过目标 OTA 槽。任一不符在发送前即拒绝并给出可执行提示。
- **OTA 槽容量按 flash 精确化**（`_ota_slot_cap` / `_ota_current_fw`）：`_ota_current_fw()`
  返回 `flash` 字段（旧版缺失导致槽容量恒为 3 MB）；16 MB→3 MB、4 MB→0x1F0000、
  2 MB（2048）→0（该表无 app1，不支持上位机 OTA，直接提示改用 USB merged 或
  配网页面），未知（0）→3 MB 兜底。
- **失败引导**：`end_failed` 时事件日志追加一行排查建议（核对发布页 SHA256 / 配网页面
  `/update` / USB 刷 merged 整片包）；OTA 对话框展示所选文件 SHA256 便于与发布页比对。
- **两条 OTA 通道诊断一致**：BLE `CMD:OTA_END` 与配网页面 `/update` 的
  `Update.end(true)` 失败时均记录 `end_failed:<detail>(<code)`（前者还通过
  `ACK:OTA:ERROR` 上报主机）。
- `docs/protocol.md`：错误原因表补充 `end_failed:<detail>(<code>)` 并同步为
  `UPDATE_ERROR_*` 宏取值表，`VERSION:` 注明第 5 字段。

### v1.3.1 16MB C3 `end_failed` 根因分析（未实测 + 复现步骤）

发布资产 `ota_binddecklite_c3_16mb_v1.3.1.bin`（SHA256 `bbd4060f15c9f2f48ebabcb0035572b4786f31297e9f8f4b8a8914e0560792c7`，
以发布页 `SHA256SUMS.txt` 为准）经独立复核**结构完全合法**：首字节 `0xE9`、`0x20` 处
app 描述符 magic `0xABCD5432`、7 段段表可完整解析、尾部 32 字节 SHA256 与其前全部字节
一致、文件 1.28 MB 远小于 3 MB OTA 槽。因此**故障不在资产侧，也不在传输侧**（主机
与设备 SHA256 一致才走到 `Update.end`），更不是预校验能拦截的问题。

**结论：未拿到硬件串口日志，根因未实测。** 本仓库的修复已让两条 OTA 通道（BLE
`CMD:OTA_END` 与配网页面 `/update`）在 `Update.end(true)` 失败时都输出
`end_failed:<detail>(<code)`，其中 `<code>` 只可能是 3（`read_error`，
`_partitionIsBootable` 失败）或 9（`activate`，`esp_ota_set_boot_partition` 内部
`esp_image_verify` 失败）。**定位方法：** 用 USB 线连接 16MB C3 板（C3 走 CDC，
`Serial.printf` 即 USB Serial/JTAG），在 OTA 失败后查看 CDC 日志最后一行
`[ota] Update.end failed (end_failed:<detail>(<code))`，按 `<code>` 定方向：

| `<code>` | 含义 | 可能的下一步 |
|---------|------|-------------|
| 3 `read_error` | `_partitionIsBootable` 失败：app1 分区不可引导 | 检查 16MB 分区表（`partitions/`）app1 偏移/大小是否与实际 flash 匹配；尝试在 `Update.begin` 前显式擦除 app1；确认不是 2MB 表误刷 |
| 9 `activate` | `esp_image_verify` 失败：镜像本身校验不过 | 与本表矛盾（资产已验证合法），此时应怀疑 OTA 槽有残留旧数据，或 flash 写入中途失败导致镜像不完整 |

**复现步骤（需要硬件）：**
1. 准备一台跑 `merged_binddecklite_c3_16mb_v1.3.0.bin` 的 16MB C3 设备（USB 线连 CDC，
   `ARDUINO_USB_CDC_ON_BOOT=1`，`Serial` 即日志口）。
2. 上位机选择 `ota_binddecklite_c3_16mb_v1.3.1.bin`，点「开始升级」。
3. 失败后在 CDC 日志找 `end_failed:<detail>(<code)` 行，按上表定位。
4. 若为 code 3：核对 16MB 分区表 app1 槽（`0x310000` 起 3MB）与实际 flash 容量；
   可尝试配网页面 `/update`（同一条 `Update.end` 路径，日志格式一致）交叉验证。
5. 若为 code 9：用 esptool 从 `0x310000` 读回 app1 槽与官方 OTA 包逐字节比对，
   确认写入完整性。

## 上位机动作执行中可见并拒绝重入 — 2026-10-21（WS-359）

- **运行表**：`host/app.py` 新增 `_action_running`（`(dev_id, idx)` → `{started, token,
  thread}`），读写都走现有 `_lock`。`_run_action_for()` 起线程前 `_begin_action()`
  抢占用并返回**本次占用的 token**，已占用则不再起第二条线程，改写一条 `kind=action` /
  `level=warn` 的日志「动作跳过: 按键 N · 上一次动作仍在执行（已运行 x.x 秒）」；
  线程 `finally` 里 `_end_action(dev, idx, token)` **仅 token 匹配才释放**（动作抛异常
  也释放），`Thread.start()` 失败同样回收。token 用于防止「旧线程释放新占用」导致的
  并发（WS-360 评审）。每次占用同时登记所属线程，供挂死判定使用。
- **挂死保护**：`ACTION_STUCK_SECONDS`（120 秒）只对**线程已结束却未释放**的残留占用
  生效（下次访问运行表时强制释放并写 warn）。真实长宏的线程仍存活时**不会**被提前
  释放，避免 >120 秒的宏（如长登录流程）被放行第二次重入。每次 `/api/status` 轮询
  顺带清理，不新增定时线程。
- **`/api/status` 新增 `running`**：`{dev_id: {"<idx>": 已运行秒数}}`，纯增量字段，
  旧前端忽略即回到现状，复用现有 1.2 秒轮询，不加推送通道。设备断开后**只是不再上报**
  （前端仍能在一个轮询周期内清掉呼吸态），占用本身保留，BLE 抖动 / 快速重连期间同一
  输入仍有互斥；切换设备时前端按 `dev_id` 取用，互不影响。
- **前端第三态**：`renderKeys()` 卡片新增 `.running`——右上角 `.kc-live` 以
  `kc-breathe` 2 秒一周期呼吸（只动 `opacity` / `box-shadow`，无布局位移，窄屏可见），
  边框改 accent 色，底部按钮变「执行中…」并 `disabled`，`title` 显示已运行秒数；
  结束后 1.2 秒内恢复。`prefers-reduced-motion: reduce` 下改为静态高亮（无动画、仍可见）。
- **测试动作共用同一把锁**：`/api/action/test` 先 `_begin_action()`，执行中再点返回
  `{ok:false, error:"该按键的动作仍在执行", running:true, elapsed:x.x}`（前端 warn
  toast，不起新宏）；宏总时长超过 5 秒返回「仍在执行」而不是误导性的「执行超时」，
  后台线程继续跑、卡片保持执行中，结束后由 worker 释放。测试按钮点击后先本地点亮
  执行中态，避免 5 秒等待窗口内没有任何反馈。
- **帮助浮层**：「常见错误排查」新增「按了没反应，但卡片在呼吸」，说明重复按下会被
  忽略、上位机不会中断已发出的按键。
- 不做取消 / 中断、不做全局动作队列、不同按键仍可并行；不改宏语法、`config.json`
  结构、`CFG:` / `CMD:` 协议与固件，不新增依赖。

## 配置结果浮层 UI 修复 — 2026-10-21（WS-349）

- **根因**：`#applyResults` 被插到 `.topbar-right` 里、紧跟「应用配置」按钮，作为
  顶部栏的 flex 子项参与布局，结果面板一出现就把顶部栏撑高、整页内容下移。
- **修复**：改成 `position: fixed` 浮层并挂到 `body` 上，`top` 由 JS 按 `.topbar`
  实际底边 `+8` 计算（窗口 resize 时重算），`right: 16px`、宽 `360px`、
  `max-width: calc(100vw - 32px)`、`max-height: 50vh` 内部滚动，不再参与文档流，
  顶部栏高度与页面内容位置保持不变。
- **自动消失**：全部 `status=ok` 时 5 秒后淡出移除，鼠标悬停 / 键盘聚焦期间暂停
  计时、移出后继续剩余时间；存在 rejected / unconfirmed / unverified 时保持显示。
- **关闭**：右上角「×」或 Esc 关闭，并同时清除 `.field-highlight`；帮助浮层打开时
  Esc 只关帮助浮层（`stopImmediatePropagation()`），不会连带关掉结果浮层；页面卸载 /
  跳转时 `beforeunload` 回收浮层与自动消失定时器。重复应用配置、
  切换设备、设备断开时自动清除，`clearApplyResults()` 一并停掉自动消失定时器，
  避免操作已移除的节点。
- **可访问性**：浮层 `role="status"` / `aria-live="polite"`，关闭按钮
  `aria-label="关闭配置结果"`。
- 不改 `/api/apply` 返回结构、后端判定逻辑、`CFG:` / `CMD:` 协议与固件；
  「全部 ok 才清除 dirty」的逻辑保持不变。
## 宏输入可靠性（逐字符延迟 / `paste:` / `url:` 前台）— 2026-10-21（WS-353）

- **`text:` 逐字符延迟**：`text:` 步骤改为 `kb.write(value, delay=0.02)`（默认每
  字符 20 ms），解决 Electron 应用、远程桌面、慢客户端丢字符的问题；新增
  `text!<延迟毫秒>:<文本>`（如 `text!80:pass`）按步骤覆盖，`text!0:` 等于关闭
  延迟；未写延迟时行为与旧版一致，`delay` 上限 5 秒防止误写。
- **新增 `paste:<文本>` 步骤**：写系统剪贴板后发送 `Ctrl+V`（macOS `Cmd+V`），
  让目标程序以一次文本粘贴接收内容，规避键盘布局 / 输入法导致的非 ASCII 与
  符号错位。后端：Windows 用 `ctypes` 调 `OpenClipboard` / `SetClipboardData`
  （不新增依赖），macOS `pbcopy` / `pbpaste`，Linux `xclip` / `xsel` / `wl-copy`，
  最后回退 tkinter（X11 下 Tk 需在粘贴期间持有 selection，因此根窗口延后销毁）。
  剪贴板不可用时写 `level=error` 事件「剪贴板不可用，paste 步骤跳过」并回退
  `keyboard.write()`，宏不中断；粘贴后约 0.4 秒恢复原剪贴板文本，且仅当剪贴板
  仍为本步内容（避免覆盖用户期间新复制的内容）。
- **`url:` 后前台保障**：Windows 下 `url:` 打开后最多等 3 秒让浏览器窗口进入
  前台（已是前台立即返回），超时后对最上层浏览器窗口调 `SetForegroundWindow`；
  macOS / Linux 不做处理，`wait:` 语义不变。
- **前端**：`parseMacro()` / `formatMacro()` 支持 `paste:` 与 `text!<ms>:` 往返
  （未写延迟的 `text:` 仍序列化为 `text:xxx`），宏输入框 placeholder 更新；
  帮助浮层新增「密码框输入无效怎么办」章节（原因表 / 推荐写法 / 管理员权限 /
  无法绕过的场景 / 剪贴板说明），README 宏语法表同步。
- 不引入 Playwright / Selenium，不改 `CFG:` / `CMD:` 协议与固件，`key:` /
  `wait:` / `browser:` / `url:` 语义不变。

## 宏指定浏览器在 Windows 生效（`browser:` 修复）— 2026-10-21（WS-345）

- **根因**：`resolve_macro_browser()` 用 `webbrowser.get(alias)` 找浏览器，Windows 上
  Chrome（尤其 `%LOCALAPPDATA%` 的 per-user 安装）常常不在 `webbrowser` 的注册表列表
  里，抛错后静默 `webbrowser.open()` 回退，于是 `browser:chrome` 打开了 Edge；失败
  信息只 `print()` 到 stdout，desktop 模式（无控制台）下完全不可见。
- **修复（Windows）**：新增 `_windows_browser_exe()`，先查注册表 `App Paths`
  （HKLM → HKCU，读默认值），再查标准安装路径（Chrome / Edge / Firefox 的
  `%PROGRAMFILES%`、`%PROGRAMFILES(X86)%`、`%LOCALAPPDATA%`），命中后用
  `subprocess.Popen([exe, url])` 直接启动，不经过 shell，也不再走 `webbrowser.get()`。
- **修复（Linux / macOS）**：先 `shutil.which()` 找可执行文件并直接 `Popen`，找不到再
  退回原有 `webbrowser.get(alias)`，`run.sh` 用法不变。
- **失败可见**：解析失败写 `level=error` 事件「未找到浏览器 chrome，已回退默认浏览器」；
  打开失败写 `level=error` 事件并带原因；成功写 `level=ok` 事件「已用 Chrome 打开 …」。
  `run_action()` 结果新增 `browser_used`，`/api/action/test` 返回并在前端 toast 里显示
  实际使用的浏览器。
- `browser:safari` 在 Windows 明确报「Windows 不支持 Safari」，不再静默落到 Edge。
- 不改宏语法、不改 `CFG:` / `CMD:` 协议、不动固件；无 `browser:` 步骤的宏行为不变。

## 宏指定浏览器（`browser:` 步骤）— 2026-10-21（WS-340）

- **新增 `browser:<name>` 宏步骤**：可选 `chrome` / `firefox` / `edge` /
  `safari` / `default`（不区分大小写），只影响其后的 `url:` 步骤；不写或写
  `default` 时沿用 `webbrowser.open()`，现有宏行为不变。
- **跨平台别名**：`browser:chrome` 依次尝试 `chrome` / `google-chrome` /
  `chromium` / `chromium-browser`，Firefox 兼容 `mozilla`，Edge 兼容
  `msedge` / `microsoft-edge`，以覆盖 Python `webbrowser` 在 Linux / Windows /
  macOS 上不同的注册名。
- **失败回退**：浏览器未安装、名字不认识或控制器打开失败时记录 `[app]` 日志
  并回退默认浏览器，后续 `text:` / `key:` / `wait:` 步骤继续执行，宏不中断。
- **前端**：`parseMacro()` / `formatMacro()` 支持 `browser:` 序列化与反序列化，
  宏输入框 placeholder、帮助浮层语法表、登录示例与 README 同步更新。无新增
  依赖，不改固件与 `CFG:` / `CMD:` 协议。

## CMD:GET_CFG 回读修复 — 2026-10-21（WS-336）

- **根因**：`BleConfigService::notify()` 用的是 `setValue()` + 无参 `notify()`，走 NimBLE
  的 `ble_gatts_chr_updated()`：每条连接对这个特性只有一个「值已变更」标志，真正发送
  时才去读特性的**当前**值。`CMD:GET_CFG` 在同一个 BLE 写入回调里连发 5 条 `CFG_*`，
  全部在主机任务处理「待发通知」事件之前压在同一个标志上，结果只发出最后一条
  （`CFG_TZ`），上位机把其余 4 个字段判为「设备未回报该字段」。与芯片/分区表无关，
  四个 env 都受影响，只是 16 MB merged 包最先被这样测到。
- **修复**：改走带 payload 的 `NimBLECharacteristic::notify(value, len, conn)`，逐连接
  直接下发 ATT 通知，一条一个包，不再合并；发送失败写一行 CDC 日志。
- **诊断**：`CMD:GET_CFG` 处理中增加一行串口日志，打印实际回读的 5 个字段。
- 版本 1.3.1；四个固件 env 编译通过；16 MB merged / OTA 包重新构建。

## 上位机体验修复（日志复制 / 宏键名 / 帮助）— 2026-10-21（WS-332）

- **日志复制**：日志页每行右侧新增「复制」按钮，点击把「时间 [类型] 内容」
  完整写入剪贴板；优先 `navigator.clipboard.writeText()`，不可用时降级为
  隐藏 textarea + `document.execCommand('copy')`。日志轮询、清空与 300 行上限不变。
- **宏键名映射**：`run_action()` 的 `key:` 步骤先经 `macro_key_name()` 归一化
  （`Tab`→`tab`、`PageUp`→`page up`、`RCtrl`→`right ctrl`、`F1`–`F12`→`f1`–`f12`
  等），组合键逐段处理（`key:LCtrl+Tab` → `ctrl+tab`）；单个字母/数字、
  F13–F24 以及未知键名保持原样，旧宏行为不变，未知键名仍由 `keyboard` 库
  报错并经动作日志 / toast 提示。宏输入框 placeholder 补充支持的键名列表。
- **修复 `key:` 前缀污染（评审必改项）**：`parseMacro()` 原先对 `key:` 行返回
  整行 `"key:Tab"` 而不是键名 `"Tab"`，导致归一化查不到、仍报
  `key:Tab is not mapped to any known key`，且每次保存都会叠加成 `key:key:Tab`。
  现在只存键名并清掉历史前缀；`macro_key_name()` 也兼容旧配置里残留的
  `key:` 前缀，已保存的宏无需手工重录。
- **宏帮助**：右上角新增「帮助」入口，浮层包含 `key:` / `text:` / `wait:` /
  `url:` 语法说明、键名对照表、完整登录示例与常见错误排查；Esc、遮罩点击或
  右上角关闭，打开时锁定页面滚动，不请求后端、不影响现有布局与轮询。
- 涉及 `host/app.py` / `host/static/app.js` / `host/static/style.css` /
  `host/templates/index.html`，无新增依赖；Linux / macOS 的 `run.sh` 用法不变。

## 上位机 OTA — 2026-10-21（WS-328）

- **复审修复**：OTA 期间 CFG RX 特性原先把所有写入都当固件数据，导致
  `CMD:OTA_END` / `CMD:OTA_CANCEL` 到不了命令解析器（`Update.end(true)`
  永不执行、设备不重启）。现在按「短 + `CMD:`/`CFG:` 前缀 + 可打印 ASCII」
  识别文本命令，固件块（`0xE9` 开头）仍走二进制通道；上位机「取消升级」
  按钮改为真正调用 `POST /api/ota/<dev_id>/cancel`，下发 `CMD:OTA_CANCEL`。

- **固件**：新增 `CMD:OTA:<size>:<sha256>` / `CMD:OTA_END` / `CMD:OTA_CANCEL`。
  进入时校验发起者是**已绑定主机且持有 HID 主连接**（`isHostBound()` +
  `primaryConn()`），否则回 `ACK:OTA:ERROR:not_bound`；`Update.begin(size)`
  后 CFG RX 特性切换为二进制接收（`ble_config` 新增 `onOtaData` /
  `onDisconnect`）。每累计 4096 字节回一次 `ACK:OTA:<已确认字节数>`（窗口 ACK，
  不做逐块停等）；`CMD:OTA_END` 先比对总长度与 SHA256，任一不符
  `Update.abort()` 且旧固件保持可启动，回 `ERROR:size` / `ERROR:hash`；
  校验通过才 `Update.end(true)` 并重启。超时改为**块间 30 秒无数据**；
  BLE 断连立即 abort。OTA 期间 `loop()` 暂停按键/编码器处理，CFG 通道保持可用。
- **上位机**：设备页新增「OTA 升级」按钮与进度卡片；`POST /api/ota/<dev_id>`
  后台流水线推送（`min(512, max(200, MTU-3))` 块大小、32 KB 在途窗口），
  `GET /api/ota/<dev_id>/progress` 按**设备已确认字节**报进度。升级后用
  `CMD:VERSION` 比对升级前后的版本号 / 构建时间戳（或文件名里的 `_vX.Y.Z`），
  确认设备真的重启并运行新固件才提示成功。`ble_link` 新增 `send_raw()` / `max_payload()`。
- **校验**：前端 + 后端双重校验 `ota_*.bin` 文件名，后端再校验镜像头与
  SHA256，拒绝 merged 整片包；设备未连接禁止 OTA；OTA 期间上位机锁定
  配置下发与设备指令。
- **兜底**：配网页面 `/update` 保留；旧固件无 `CMD:OTA:<size>:<sha256>` 时
  上位机提示「固件版本过低，请使用配网页面」。
- 四个固件 env（`esp32dev` / `esp32c3` / `esp32c3_2mb` / `esp32c3_16mb`）
  编译通过；`docs/protocol.md` 同步。

## 主机绑定 — 2026-10-21（WS-321）

- **固件**：`src/nimble_hid.cpp` 新增 NVS `hostAddr`（6B）+ `hostBound`（bool），
  首个 HID 订阅时记录 identity address（`peer_id_addr`，无效用 `peer_ota_addr`
  归一化）；已绑定且地址不同的 central 拒绝 HID 订阅，日志打印
  `[ble] reject non-bound host ...`；同一地址的 CFG 连接不受影响。
- **上位机**：设备页新增「清除主机绑定」按钮 + 绑定状态显示（地址脱敏）；
  新增 `CMD:CLEARBOND` / `CMD:GET_BOND` 命令，与现有 `CMD:*` 命名一致。
- **上电长按**：按住编码器 5 秒 clear binding（与 0.2 秒配网、1.2 秒双击配网
  区分），CDC 日志 `[ble] host binding cleared by boot gesture`。
- 四个固件 env（`esp32dev` / `esp32c3` / `esp32c3_2mb` / `esp32c3_16mb`）
  编译通过；`docs/protocol.md` 与 README 同步。

## 上位机桌面版 — 2026-10-20（pywebview 真桌面化）

- **应用模型改为 pywebview 原生窗口**：`host/desktop.py` 新增 `run_webview()`，
  Flask 在后台线程运行，pywebview 在主线程创建本机窗口（1280×800）并
  `webview.start()` 阻塞运行。双击 exe 直接出现应用窗口，**无黑色控制台、
  无浏览器弹窗**；关闭窗口退出，有托盘时改为最小化到托盘。
- `host/app.py` 的 `main()` 桌面分支由 `run_desktop()` 改为 `run_webview()`。
- **兜底**：pywebview 或其 GUI 后端不可用（无头 Linux、Windows 无 pythonnet）
  时自动退回 `_serve_headless()` 托盘/无头服务，`python app.py --desktop`
  不会因缺 GUI 而崩溃；`run.sh` / `run.bat` 浏览器方式不受影响。
- 托盘菜单「显示控制台」改为「显示窗口」（直接唤起 pywebview 窗口）；
  pywebview 的 `Window.show()/hide()/destroy()` 已在 GUI 线程 marshalling，
  托盘回调跨线程调用安全。
- 依赖：`host/requirements-desktop.txt` 新增 `pywebview>=6.0` 与
  `pythonnet>=3.0; sys_platform == "win32"`（pywebview 的 Windows 后端）。
- 打包：`host/app.spec` 增加 `webview` / `webview.platforms.{winforms,
  edgechromium,mshtml}` / `pythonnet` / `clr_loader` hidden-imports，并对
  `webview`、`pythonnet` 做 `collect_submodules`；两个包各自带的
  PyInstaller hook（JS bridge 数据文件、pythonnet .NET 互op 程序集）自动生效。

## 上位机桌面版修复 — 2026-10-20

- 修复托盘不可用时应用无法退出：启动前先探测 pystray / Pillow，探测失败不隐藏控制台；
  托盘创建或运行时失败会恢复控制台，并提供 `POST /api/quit`，UI 新增「退出上位机」按钮。
- 文件对话框子进程超时 600s → 120s；错误信息补充退出码，便于定位。
- `POST /api/desktop` 重写自启动条目失败时写入 warn 日志，不再静默。
- `minimizedToggle` 请求期间禁用，避免快速双击产生并发请求。
- 打开浏览器前改为轮询 `/api/status` 直到服务就绪（最多 5 秒），不再固定 `sleep(0.4)`。
- 打包：`disable_windowed_traceback=True`，崩溃时不再弹出含内部路径的 traceback 窗口。

## 上位机桌面版 — 2026-10-19

- 新增 `host/app.spec` + `host/build.bat`：PyInstaller 打包单文件 `BindDeckLite.exe`
  （windowed、无控制台、带 `host/assets/app.ico`），`templates/`、`static/`、图标一并内嵌。
- 新增 `host/desktop.py`：系统托盘（显示控制台 / 退出）、启动时隐藏控制台、重复双击只打开浏览器、
  `--file-dialog` 原生文件对话框子进程。打包版默认进入托盘模式，源码可用 `python app.py --desktop`。
- 新增 `host/autostart.py`：开机自启动（Windows `HKCU\...\Run`、Linux XDG autostart、macOS LaunchAgent），
  「设备 → 桌面应用」可开关，并可选择开机启动时直接收进托盘。
- 按键配置「启动程序 / 文件」增加「浏览…」按钮（系统文件选择器），最近 8 条路径作为输入候选。
- 配置 / BLE 缓存 / 日志路径适配打包：exe 同目录优先，不可写时退到 `%LOCALAPPDATA%\BindDeckLite`。
- `run.sh` / `run.bat` 与 BLE、配置下发、按键、编码器、休眠、日志逻辑保持不变。

## v1.3.0 — 2026-10-19

- **应用迁移到 Arduino core 3.x**：`platformio.ini` 改用 pioarduino 平台包
  `55.03.312`（Arduino 3.3.12 / ESP-IDF 5.5.5）。`esp32dev` / `esp32c3` / `esp32c3_2mb` /
  `esp32c3_16mb` 四个环境与分区表保持不变。
- **NimBLE-Arduino 升级到 2.x**（`^2.1.0`，本次构建为 2.5.1）：
  - `NimBLEServerCallbacks::onConnect/onDisconnect` 改为 `(NimBLEServer*, NimBLEConnInfo&)` /
    `(NimBLEServer*, NimBLEConnInfo&, int)`，原来的两个断开回调合并为一个；
  - `NimBLECharacteristicCallbacks::onSubscribe/onWrite` 改用 `NimBLEConnInfo&`，
    地址取自 `connInfo.getAddress()`；
  - HID API 改名：`setManufacturer` / `setPnp` / `setHidInfo` / `setReportMap` /
    `getInputReport` / `getDeviceInfoService` / `getHidService`；
  - 服务统一由 `NimBLEServer::start()` 启动（`startServices()` 与 `NimBLEService::start()`
    在 2.x 已弃用）；
  - `setPower(ESP_PWR_LVL_P9)` → `setPower(9)`；
  - 2.x 移除了 `getSubscribedCount()`，CFG TX 特征改为在 `onSubscribe` 里自行跟踪订阅状态。
- `main.cpp`：`esp_efuse_mac_get_default()` → `esp_read_mac(mac, ESP_MAC_WIFI_STA)`（`esp_mac.h`）。
- **bootloader 用同一套 ESP-IDF 5.5.5 重编**（`bl_idf/`：`CONFIG_SPI_FLASH_ROM_IMPL=y`、
  16 MB flash 头、DIO 40 MHz，13.2 KB）。`tools/build_release.py` 打包 16 MB 镜像时自动使用它，
  并校验镜像头确实是 16 MB。
- 协议（`CFG:*` / `CMD:*` / `BTN:*` / `ENC:*`）、引脚映射、CDC 日志、配网门户与 OTA 均未改变。

## v1.2.0 — 2026-10-19

- 新增 **16 MB 布局**镜像：bootloader 以 `CONFIG_ESPTOOLPY_FLASHSIZE_16MB` 构建（头部 flash size = 16 MB），
  分区表用满整片：`nvs 0x9000 / otadata 0xE000 / app0 0x10000(3MB) / app1 0x310000(3MB) /
  storage 0x610000(9.875MB) / coredump 0xFF0000(64KB)`，全部结束于 `0x1000000`。
- 应用版本 1.2.0（与 1.1.0 功能相同，仅便于区分 16 MB 布局）。
- 4 MB 布局的 v1.1.0 继续保留（兼容旧分区/OTA 路径）。

## v1.1.0 — 2026-10-19

- 用 **ESP-IDF 5.1 + `CONFIG_SPI_FLASH_ROM_IMPL=y`** 自建 bootloader（13.3 KB，与 Tasmota 的
  实现方式一致：直接走 ROM 的 Flash 实现建立映射），替换掉临时使用的第三方 bootloader。
- 应用、分区表（4 MB，含 coredump）不变；版本号 1.1.0 便于确认。
- 说明：Arduino core 3.x 仍基于 IDF 5.x；IDF 6 目前没有 Arduino 支持，采用 IDF 6 需要把固件
  改成纯 ESP-IDF 工程（BLE HID / WiFi 门户 / OTA / NVS 全部重写），与本次 Flash 问题无关。

## v1.0.9 — 2026-10-19

- 现场验证 v1.0.8：9 个按键（`BTN:95B4:0..8`）与 EC11（`ENC:95B4:CW/CCW`）全部正常，
  HID primary 成功建立（PC 接管）。
- 本版把 bootloader 换回**自研的 80 MHz 版本**（Arduino core 3.x / ESP-IDF 5 构建，
  与已验证的 Tasmota bootloader 同为 80 MHz DIO），去掉对第三方二进制的依赖。
- 应用侧仅版本号变化。

## v1.0.8 — 2026-10-19

- 修复首次启动的 NVS 噪音：`loadConfig()` 改用读写方式打开命名空间，空白设备首启即创建，
  不再出现 `nvs_open failed: NOT_FOUND` / `nvs_get_blob len fail`。
- 分区表新增 `coredump` 分区（4 MB: `0x3F0000`；16 MB: `0xFF0000`；2 MB: `0x1F0000`），
  消除启动时 `esp_core_dump_flash: No core dump partition found!`，崩溃时可保存 core dump。
- 现场验证：v1.0.7 已在 16 MB C3 板上启动，BLE 广播 `BindDeckLite-95B4` 并能被主机连接。

## v1.0.7 — 2026-10-19

- **C3 日志改走 USB CDC**：GPIO20/21 是本板编码器的 A/B 相（也是 UART0 的默认引脚），
  之前的 `log_e` 全部输出到 UART0，等于发给了编码器，CDC 口什么也看不到。
  现在 C3 环境编译时加 `-DARDUINO_USB_CDC_ON_BOOT=1 -DARDUINO_USB_MODE=1`，
  `Serial` 即 USB Serial/JTAG，`log_e` 重定向到 CDC（`Serial.printf`），
  `setTxTimeoutMs(0)` 保证没有主机时也不会阻塞启动。
- 诊断包也同步改为 CDC 输出。

## 2026-10-19 — 16 MB 板启动问题定位

- 现场 16 MB C3 板在 bootloader 阶段静默复位（`entry 0x403cc710` 后立刻 `rst:0x3`），
  应用从未执行；同板 Tasmota 可正常启动。
- Tasmota 的 bootloader 入口是 `0x403cbf10`（ESP-IDF 5.x），本项目 Arduino 2.0.17 的 bootloader
  入口是 `0x403cc710`（ESP-IDF 4.4.x）。用 core 3.x 的 bootloader 与现有 app/分区表重新合并出
  `test_idf5bl_binddecklite_c3_16mb.bin` 用于验证；若可启动，则整体迁移到 Arduino core 3.x。
- `platformio.ini` 显式固定 `espressif32@7.1.3`，避免机器上同时安装 pioarduino(55.x) 时误用。

## v1.0.6 — 2026-10-19

- 新增 **ESP32-C3 16 MB Flash** 变体（`esp32c3_16mb`）：16 MB 分区表（3 MB OTA 槽 + storage），
  并改用 **40 MHz DIO**。部分 16 MB 模组在 80 MHz 下 bootloader 读完分区表即静默复位
  （`entry 0x403cc710` 后无任何输出），40 MHz 是保守可用的设置。
- 16 MB 表的每个分区都结束在 `0x1000000` 以内，`--flash_size 16MB` 写入镜像头。
- 4 MB / 2 MB 变体保持不变。

## v1.0.5 — 2026-10-19

- 新增 **ESP32-C3 2 MB Flash** 变体（`esp32c3_2mb`）：单 app 槽、无 OTA。
  IDF 的 `esp_partition_table_verify()` 会逐项检查 `offset + size <= chip_size`，任何一项越界都会**整表判为无效**；
  Arduino 2.0.17 的 bootloader 又是 `BOOTLOADER_LOG_LEVEL_NONE`，所以只在 2 MB 模块上表现为
  `rst:0x3 RTC_SW_SYS_RST` 静默循环，且 app 一行日志都不会出现。
  4 MB 的 `app1@0x200000` 正好越界——与现场日志完全吻合。
- 4 MB 版本保持不变（仍带 OTA）。

## v1.0.4 — 2026-10-19

- 修复 C3 引脚校验：v1.0.0–v1.0.3 把经典 ESP32 的「GPIO6–11 不可用」规则也套在了 C3 上，
  导致 C3 上任何包含 GPIO6/7/8 的引脚集合都被判为非法——而本板按键 7/8/9 正好在 GPIO6/7/8，
  于是 `CFG:PINS:` 和配网页的引脚保存总被拒绝（开机默认值仍能生效，所以按键本身是好的）。
  现在经典 ESP32 的限制只在 `esp32dev` 环境生效，C3 只排除 GPIO11–17（Flash）与编码器占用脚。

## v1.0.3 — 2026-10-19

按实际硬件修正 C3 默认引脚（之前的默认值与板子不符）：

| 功能 | 引脚 |
|------|------|
| 按键 1–9 | GPIO0–GPIO8 |
| 编码器按压（第 10 个按键） | GPIO10 |
| 编码器 A / B | GPIO20 / GPIO21 |

- `CFG_SCHEMA` 升到 2：OTA 升级保留 NVS 时也会强制采用新的默认引脚，不需要手动擦除。
- 上位机默认引脚同步更新；README 增加 GPIO8 启动 strapping 提示（上电不要按住 9 号键）。
- 功能与 v1.0.2 相同（双击配网、开机 10 秒内不重启、RTC 启动计数保护）。

## v1.0.2 — 2026-10-19

- 按反馈重新编译发布（分区表 CSV 已带标准表头，构建产物 `partitions.bin` 与 v1.0.1 完全一致）。
- 所有重启路径再加一道保护：**开机 10 秒内绝不重启**，彻底排除因编码器引脚电平导致的复位循环。
- 固件版本号 `1.0.2`，功能与 v1.0.1 相同。

## v1.0.1 — 2026-10-19

修复刷机后无限重启（`rst:0x3 RTC_SW_SYS_RST`）。

- **根因**：v1.0.0 把「长按编码器 5 秒进入配网」做成了固件里唯一的自动 `ESP.restart()`。
  只要编码器按压脚在启动时读到低电平（编码器接成高有效、按键卡住、或该引脚被板上其他电路拉低），
  每次启动都会在 5 秒后重启，形成约 6 秒一次的循环；`RTC_SW_SYS_RST` 正是 `ESP.restart()` 的复位原因。
- 配网手势改为 **1.2 秒内双击**：双击必须有一次「松开（高电平）」才能完成，常低引脚无法触发。
- 手势与按键上报只在编码器按压脚**至少出现过一次空闲高电平**后才启用。
- 新增 RTC 内存启动计数：连续 4 次在 30 秒内重启则进入安全模式，跳过配网检测与手势，保证设备先能正常跑起来。
- 启动日志打印复位原因与启动计数（`[boot] reset=... bootCount=... safe=... sw=...`）。

## v1.0.0 — 2026-10-19

首个 BindDeckLite 版本，基于 BindDeck `feature/sh1106-support`（提交 `2dca405`）。

### 固件
- 去掉 OLED 与全部显示相关代码（Adafruit GFX/SSD1306/SH110X、RoboEyes、I2C）。
- 去掉独立菜单键；配网入口改为「上电按住编码器」或「运行中长按编码器 5 秒 / 上位机指令」。
- 9 个按键 + EC11（旋转 + 按压）：`BTN:<devId>:0..8`，编码器按压为 `9`。
- 编码器 5 种模式（音量 / 缩放 / 标签页 / 撤销重做 / 应用音量）。
- 目标缩减为 `esp32dev` 与 `esp32c3` 两个 PlatformIO 环境。
- 保留 NimBLE HID、唯一设备名 / Serial / Model / PID / IRK（复用 BindDeck 实现）。
- 保留 BLE CFG/CMD 服务、WiFi 配网门户、OTA、NVS 配置、深度睡眠。
- 新增 `CMD:GET_CFG`、`CMD:PING`、`CMD:BOOT_CFG`，去掉所有 OLED 相关命令（动画、亮度、预览、消息）。
- C3 引脚：去掉 OLED 后 9 键 + 编码器正好占用 12 个可用 GPIO。

### 上位机
- 全新控制台（Flask + 原生 JS），替代原 BindDeck 的 OLED 中心界面。
- 设备列表 / 自动连接 / 多设备切换。
- 10 个输入独立配置 HID 键码与上位机动作（启动程序、网址、命令、媒体键、宏）。
- 编码器模式、9 个按键引脚、休眠配置，一键下发并读取设备当前配置。
- 实时按键高亮、事件日志、Ping、重启、进入配网模式。

### 工具
- `tools/build_release.py`：一键构建 merged（整片）+ OTA（app-only）发布包，正确处理经典 ESP32 的 `otadata@0xd000`。
