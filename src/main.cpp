/*
 * BindDeckLite firmware — 9 buttons + EC11 rotary encoder, no display.
 *
 * Targets: classic ESP32 (esp32dev) and ESP32-C3.
 *
 * Design notes
 * ------------
 * - The original BindDeck carried an OLED, a separate menu button and eight
 *   buttons. The Lite board drops the display and the menu key, adds a ninth
 *   button and keeps the EC11 (rotate + push). With no display there is no
 *   on-device UI: all configuration happens from the host app (BLE CFG service
 *   or the WiFi config portal), and the encoder push doubles as the config-mode
 *   entry/exit gesture.
 * - Button presses are reported as `BTN:<devId>:<index>` (0..8 = buttons,
 *   9 = encoder push) and are ALSO sent as HID keystrokes, so the deck works
 *   without the host app running.
 * - No display libraries, no RoboEyes, no I2C: the firmware is small and the
 *   C3 pin budget (13 usable GPIOs) finally fits 9 buttons + 3 encoder pins.
 */
#include <Arduino.h>
#include "nimble_hid.h"   // NimBLE HID keyboard + CFG/CMD service (shared code)
#include "ble_config.h"   // CFG/CMD over the BLE link (secondary GATT service)
#include <Bounce2.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <WebServer.h>
#include <Update.h>
#include <mbedtls/sha256.h>   // OTA payload integrity (CMD:OTA:<size>:<sha256>)
#include <esp_sleep.h>
#include <driver/rtc_io.h>   // rtc_gpio_pullup_en() — wake pins (WS-542)
#include <esp_timer.h>
#include <esp_log.h>
#include <esp_ota_ops.h>   // esp_ota_get_next_update_partition() (WS-378 diag)
#include <esp_flash.h>    // driver/physical size + write-protect gate (WS-420)
#include <spi_flash_chip_driver.h>  // chip_drv page/sector geometry (WS-433)
#include <nvs_flash.h>
#include <esp_mac.h>       // esp_read_mac() — Arduino core 3.x / ESP-IDF 5.x
#include <time.h>
#include <vector>         // KeysForm::errors (config portal re-render, WS-408)

// === ESP32-C3 console =====================================================
// On this board GPIO20/21 are the EC11 A/B lines (UART0's default pins), so the
// firmware must NOT use UART0 for logging. The C3 is built with
// -DARDUINO_USB_CDC_ON_BOOT=1, which makes `Serial` the USB Serial/JTAG (CDC)
// port; the app's logs and the diag output therefore appear on the same CDC
// port as the ROM banner, and the encoder pins stay untouched.
#ifdef TARGET_ESP32C3
  #undef log_e
  #define log_e(fmt, ...) \
      do { Serial.printf("[%8lu] " fmt "\r\n", (unsigned long)millis(), ##__VA_ARGS__); } while (0)
#endif

// === Identity =============================================================

#define FW_VERSION "1.4.1"  // WS-815: v1.4.0 发布物仍是 v1.3.8，从 main 重新构建发布（含 c3_dio）；1.3.15 为 WS-707

#define FW_MODEL   "Lite"

#ifdef TARGET_ESP32C3
  #define FW_CHIP "C3"
#else
  #define FW_CHIP "ESP32"
#endif
#define FW_BUILD __DATE__ " " __TIME__

#define FW_NAME_PREFIX "BindDeckLite"

// === Hardware =============================================================
#define NUM_BUTTONS 9
#define NUM_INPUTS  10          // 9 buttons + encoder push (index 9)
// WS-499: two physical layouts share one firmware.
//   encoder layout (default): 9 buttons + EC11 (rotate + push) = 10 inputs
//   12-key layout           : the EC11 lines carry three plain buttons, so the
//                             9 buttons + SW + A + B = 12 inputs
// The editable pin table always has NUM_BUTTONS rows; the extra inputs of the
// 12-key layout sit on the (otherwise encoder) SW/CLK/DT pins, so index -> pin
// goes through inputPin() instead of buttonPins[].
#define NUM_INPUTS_MAX 12       // 12-key layout input count (0..11)
// Bumped when the default pin map changes, so a board that keeps its NVS across
// an OTA adopts the corrected wiring instead of the old stored pins.
// WS-499: the layout switch is stored separately ("encOn") precisely so adding
// it does NOT have to bump this - a bump would reset every user's pin map.
#define CFG_SCHEMA  2

#ifdef TARGET_ESP32C3
  // ESP32-C3 usable GPIOs: 0-10, 20, 21. Flash uses 11-17, USB-CDC 18/19.
  //
  // BindDeckLite C3 board wiring (WS-278, confirmed by the hardware owner):
  //   9 buttons  -> GPIO0..GPIO8   (button 1..9)
  //   EC11 push  -> GPIO10         (10th independent button, BTN index 9)
  //   EC11 A/B   -> GPIO20/GPIO21
  // Note: GPIO8/GPIO9 are C3 strapping pins; button 9 sits on GPIO8, so do not
  // hold it while powering on (the ROM would enter download mode instead).
  #define ENCODER_CLK 20
  #define ENCODER_DT  21
  #define ENCODER_SW  10
  static const int DEFAULT_BUTTON_PINS[NUM_BUTTONS] = {0, 1, 2, 3, 4, 5, 6, 7, 8};
#else
  // Classic ESP32: encoder on 18/19/5 as before; GPIO4 was the menu key and
  // GPIO21 the OLED SDA - both are now free and become the ninth button and
  // a spare respectively (the menu pin is used here to keep wiring simple).
  #define ENCODER_CLK 18
  #define ENCODER_DT  19
  #define ENCODER_SW   5
  static const int DEFAULT_BUTTON_PINS[NUM_BUTTONS] = {13, 12, 14, 27, 32, 33, 25, 26, 4};
#endif

// Default HID keys for the nine buttons, the (former) encoder push and the two
// EC11 rotation lines used as plain buttons in the 12-key layout (F13..F24).
static const uint8_t DEFAULT_KEYS[NUM_INPUTS_MAX] = {
  KEY_F13, KEY_F14, KEY_F15, KEY_F16, KEY_F17,
  KEY_F18, KEY_F19, KEY_F20, KEY_F21, KEY_F22,
  KEY_F23, KEY_F24
};

// WS-546: per-input modifier mask. One bit per modifier, left-hand variants
// only in v1; the host sets the mask with CFG:MODS and sendKeyForInput()
// presses those keys before the main key. 0 (the default) means "no
// modifier", which is byte-for-byte the pre-WS-546 behaviour.
#define MOD_CTRL   0x01
#define MOD_SHIFT  0x02
#define MOD_ALT    0x04
#define MOD_GUI    0x08
#define MOD_MASK   0x0F

// v1.0.1: the old "hold 5 s to open the portal" gesture was the firmware's only
// automatic ESP.restart() path. A pin that reads LOW (active-high encoder
// wiring, a stuck switch, or a pin used by something else on the board) turned
// it into a reboot loop every ~6 s. The portal now needs a deliberate
// DOUBLE-CLICK, which a permanently-LOW pin can never produce.
#define DOUBLE_CLICK_MS     1200   // second press within this window -> portal
#define CONFIG_MODE_MS      300000 // portal auto-closes after 5 min
#define CONFIG_EXIT_MS      1000   // hold the encoder push this long to leave
#define PORTAL_EXIT_MS      1200   // WS-551: drain the /exit response before reset
#define DEBOUNCE_MS         25

// === Globals ==============================================================
BleKeyboard bleKeyboard(FW_NAME_PREFIX, "BindDeckLite", 100);
Preferences preferences;

int buttonPins[NUM_BUTTONS];
int buttonKeys[NUM_INPUTS_MAX];
// WS-546: modifier mask per input, same index space as buttonKeys (0..11).
// Also kept for inputs outside the current layout so a layout switch never
// truncates or shifts the table.
uint8_t buttonMods[NUM_INPUTS_MAX];
int encMode = 0;
// WS-626: invert the rotation direction at the single flip point in
// handleEncoderAction(). Stored in NVS; default false = unchanged behaviour.
bool encInverted = false;
// WS-672: allow the "double-click input 10 -> reboot into the portal" gesture.
// Default true keeps the 1.3.13 behaviour (and the upgrade path) unchanged;
// stored in NVS. When false the second press is just a normal key press.
bool gestureEnabled = true;
// WS-499: true = encoder layout (10 inputs), false = 12-key layout.
// Stored as NVS key "encOn", independent of CFG_SCHEMA (see the note above).
bool encOn = true;
bool sleepEnabled = true;
unsigned long sleepTimeoutMs = 300000;
char tzString[64] = "CET-1CEST,M3.5.0,M10.5.0/3";

// Active input count for the current layout (10 or 12).
static inline int inputCount() { return encOn ? NUM_INPUTS : NUM_INPUTS_MAX; }

// GPIO behind one input index. Indices 0..8 are the editable rows, 9 is the
// encoder push line (a plain button in both layouts, which is why the portal
// gesture works the same way), 10/11 are the EC11 A/B lines (12-key only).
static inline int inputPin(int idx) {
  if (idx < 0 || idx >= NUM_INPUTS_MAX) return -1;
  if (idx < NUM_BUTTONS) return buttonPins[idx];
  if (idx == 9) return ENCODER_SW;
  return (idx == 10) ? ENCODER_CLK : ENCODER_DT;
}

// === Portal key self-check (WS-504) =======================================
// The portal is the only place where wiring gets typed in, and BLE is off
// while it runs - so the host app cannot show which key was just pressed.
// The existing debounced scan below records the most recent press here and
// GET /keys/state exposes it; the portal page polls that and highlights the
// matching row. Read-only: nothing is persisted, nothing is sent as HID, and
// nothing is added to the CFG:/CMD: line protocol.
struct RecentInput {
  uint32_t seq;   // monotonic press counter - the page polls for "seq grew"
  int      index; // input index that was pressed (0..11), -1 = never
  int      gpio;  // GPIO that input sat on at press time, -1 = never
};
static RecentInput g_recentInput = {0, -1, -1};

// Called from the button scan only, so presses are already debounced: one
// call per physical press, no repeats while the key stays down.
static void recordInputPress(int idx) {
  if (idx < 0 || idx >= inputCount()) return;  // inputs outside the layout
  g_recentInput.seq++;
  g_recentInput.index = idx;
  g_recentInput.gpio = inputPin(idx);
}

static String g_devId;    // "A1B2"
static String g_bleName;  // "BindDeckLite-A1B2"

static bool g_configMode = false;
static bool g_bleStarted = false;
// WS-602: g_configModeStart is when this portal session began (used only for
// the "how long did it last" log). g_configDeadline is the absolute millis()
// deadline the timeout check reads: entering sets it to start + CONFIG_MODE_MS,
// POST /extend pushes it forward (capped at start + 30 min). The page countdown
// is derived from this value via /keys/state, never from a separate clock.
static unsigned long g_configModeStart = 0;
static unsigned long g_configDeadline = 0;
static String g_cfgApName;
static int g_otaProgress = -1;

// WS-610/614: one WiFi connect attempt, started by /save or POST /wifi/retry.
// setupProvisioning() only OBSERVES the saved link (no fail clock), see
// g_wifiAttemptActive. /keys/state reads these on the SAME poll the key
// self-check already uses, so the status line needs no second request and
// never blocks the WebServer.
#define WIFI_ATTEMPT_TIMEOUT_MS  25000UL  // 25 s without an IP => fail
#define WIFI_RETRY_THROTTLE_MS   30000UL  // ignore a repeat retry within 30 s
static unsigned long g_wifiAttemptStart  = 0;  // millis() of this attempt's begin
static unsigned long g_wifiLastOkAt      = 0;  // millis() of last WL_CONNECTED w/ IP
static bool          g_wifiWasConnected  = false;  // CONNECTED edge latch (WS-614)
static bool          g_wifiAttemptActive = false;  // only /save + /wifi/retry arm the clock
static unsigned long g_lastWifiRetry     = 0;  // millis() of last accepted retry
static int           g_wifiFailReason    = 0;  // last explicit WL_* failure seen
static String        g_wifiTargetSsid;        // SSID this attempt is trying

// === OTA (host-driven firmware upgrade, CMD:OTA:<size>:<sha256>) ==========
// While g_otaMode is set the CFG characteristic carries raw firmware bytes and
// the button / encoder / serial paths are skipped. The host sends a continuous
// stream (no per-chunk stop-and-wait): the device acknowledges every
// OTA_ACK_WINDOW bytes so the host can keep a window in flight.
#define OTA_TIMEOUT_MS   30000   // INTER-CHUNK silence → cancel, ERROR:timeout
#define OTA_CHUNK_MAX    512     // hard ceiling = CFG RX characteristic size
#define OTA_ACK_WINDOW   4096    // cumulative bytes between ACKs
#define OTA_SHA_LEN      32

static bool g_otaMode = false;
static unsigned long g_otaStart = 0;      // accepted-at, logging only
static unsigned long g_otaLastData = 0;   // last chunk arrival (inter-chunk timeout)
static uint32_t g_otaTotal = 0;           // expected image size
static uint32_t g_otaReceived = 0;
static uint32_t g_otaAcked = 0;           // last value reported to the host
static uint8_t  g_otaShaExp[OTA_SHA_LEN];
static mbedtls_sha256_context g_otaSha;
static bool g_otaShaActive = false;

// First bytes of the image, collected across one or more BLE writes so the
// app-image header can be validated regardless of the negotiated MTU.
static uint8_t g_otaHdr[0x24];
static size_t g_otaHdrLen = 0;
static bool g_otaHdrOk = false;

// === OTA header capture (WS-378) ===========================================
// The Arduino Update library stashes the first 16 bytes of the image in its
// private _skipBuffer and writes them back to offset 0 of the target slot
// when it verifies the image (Updater.cpp:88). The readback probe below
// repeats that write, so it needs the same 16 bytes.
//
// The library frees _skipBuffer as soon as the verification fails
// (_abort() -> _reset(), Updater.cpp:116-121), so by the time we run the
// probe the bytes are gone. We therefore keep our own copy of the leading
// image bytes while the OTA stream is still arriving.
//
// Note: the bytes are identical to the library's _skipBuffer as long as the
// slot is not flash-encrypted (the library stashes the *decrypted* buffer).
// These boards run without flash encryption, so raw == what was written.
//
// WS-420: the window is 64 bytes, not 16. The first 16 are what the library
// withholds until end() (so the WS-378 diag can replay that write), and
// 16..63 are written with the first 4 KB block — the earliest bytes the
// streaming write path actually puts on the slot, which is what the
// fail-fast read-back in otaVerifyFirstBlock() compares.
static uint8_t g_otaSkip[64];
static size_t g_otaSkipLen = 0;
static bool g_otaSkipOk = false;

static void otaResetSkip() {
  g_otaSkipLen = 0;
  g_otaSkipOk = false;
}

// Collect the leading image bytes. Both OTA paths deliver the image as one
// contiguous stream starting at image offset 0, so the bytes may arrive split
// over several chunks (small BLE MTU) and are accumulated here.
static void otaCaptureSkip(const uint8_t* data, size_t len) {
  if (g_otaSkipOk || !data || !len) return;
  size_t take = sizeof(g_otaSkip) - g_otaSkipLen;
  if (take > len) take = len;
  memcpy(g_otaSkip + g_otaSkipLen, data, take);
  g_otaSkipLen += take;
  if (g_otaSkipLen == sizeof(g_otaSkip)) g_otaSkipOk = true;
}

// === OTA write target (WS-420) =============================================
// Target of the OTA session in flight, kept so the fail-fast read-back
// (otaVerifyFirstBlock) and the end-of-stream diagnostic read back the exact
// partition that was written, on both channels (BLE and config portal).
static const esp_partition_t* g_otaPart = nullptr;
static bool g_otaFirstBlockChecked = false;
// WS-420: why the config-portal upload never got off the ground (gate refusal
// or a lost first block). The POST completion handler reports it instead of
// claiming success.
static const char* g_portalOtaError = nullptr;
// WS-631: true from UPLOAD_FILE_START until the upload finishes or aborts.
// A WiFi scan during an OTA upload would fight the flash write for the radio
// task (and salt the upload with retries), so /wifi/scan answers 409 instead.
static bool g_portalOtaActive = false;
// WS-519: machine-readable short code for a failure that only surfaces in
// Update.end() (whose error code never reached the page before). Sent to the
// browser as X-Ota-Code so the result card can explain the cause.
static const char* g_portalOtaCode = nullptr;

// Defined below the OTA helpers, used by the config portal (which is set up
// earlier in the file) and by processCommand().
static bool otaFlashPrepare(const esp_partition_t* part, uint32_t total,
                            const char** reason);
static bool otaVerifyFirstBlock();
static void otaTestRun(const char* trigger, bool withRestart);
static void otaTestOnBoot();
// WS-433: verified write path (read-back per 4 KB block + page-wise repair),
// used by both OTA channels, and the [ota][wt] write probe.
static const char* otaWrite(const uint8_t* data, size_t len);
static const char* otaWriteFinish();
static void otaWriteReset();
static void otaWriteProbe(const esp_partition_t* appPart);

static bool g_nvsOk = false;
static unsigned long g_lastActivity = 0;

// v1.0.1 boot-loop guard (see setup()).
#define BOOT_MAGIC 0xB17D0001u
RTC_NOINIT_ATTR static uint32_t g_bootMagic;
RTC_NOINIT_ATTR static uint32_t g_bootCount;
static bool g_safeMode = false;
// WS-419c: key 1 held at power-on -> open the BLE bind window once BLE starts.
static bool g_bindWindowAtBoot = false;
// WS-445: boot number of *this* startup, captured before the guard clears
// g_bootCount. g_bootCount itself is reset once the deck has been up for 30 s,
// so reading it live would report "0 boots" for a perfectly healthy device.
static uint32_t g_bootSeq = 0;
// True once the encoder push has been seen idle (HIGH at least once). Gestures
// stay disarmed until then so a pin that is permanently LOW cannot fire them.
static bool g_encSeenIdle = false;

// WS-366: deferred-boot request. processCommand() (NimBLE host task) and the
// encoder double-click handler (esp_timer task) must not write NVS or call
// ESP.restart() directly — they only arm this flag. loop() (the only Arduino
// task) performs the NVS write + ACK + restart, serializing with every other
// preferences access and keeping BLE/notify out of unsafe contexts.
enum BootReq : uint8_t { BOOT_NONE = 0, BOOT_CFG = 1, BOOT_REBOOT = 2 };
static BootReq g_bootReq = BOOT_NONE;

// WS-707: deferred manual sleep. CMD:SLEEPNOW (NimBLE host task) only arms this
// flag; loop() arms the wake sources, answers SLEEP:ok / SLEEP:no_wake and then
// calls esp_deep_sleep_start(). Sleeping from the BLE callback would tear the
// stack down mid-notify, so the reply the host is waiting for would never leave.
// Separate from g_bootReq on purpose: a sleep is not a reboot, and a lone
// "BOOT_NONE"-style enum member would make the two paths easy to confuse.
static volatile bool g_sleepReq = false;

// WS-551: portal "退出配网并重启". POST /exit answers immediately and only arms
// this deadline — the WebServer callback must not reset the chip before the
// response is on the wire (the user would just see a dead connection). loop()
// leaves the portal at the deadline and hands the restart to g_bootReq, so the
// reset still happens on the Arduino task, exactly like CMD:REBOOT. 0 = idle.
static unsigned long g_portalExitAt = 0;

// === Encoder sampling =====================================================
static const int8_t ENC_STATES[] = {0, -1, 1, 0, 1, 0, 0, -1, -1, 0, 0, 1, 0, 1, -1, 0};
static volatile int encoderSteps = 0;
static volatile uint8_t oldAB = 0;

static void readEncoder() {
  oldAB <<= 2;
  uint8_t cur = 0;
  if (digitalRead(ENCODER_CLK)) cur |= 0x02;
  if (digitalRead(ENCODER_DT))  cur |= 0x01;
  oldAB |= (cur & 0x03);
  encoderSteps += ENC_STATES[(oldAB & 0x0f)];
}

static esp_timer_handle_t s_encoderTimer = NULL;
static void encoderTimerCb(void*) { readEncoder(); }

// WS-499: in the 12-key layout the A/B lines are buttons, so the sampler is
// stopped and no ENC: event is produced. esp_timer_start_periodic()/stop() are
// documented as thread-safe, so a layout switch can be applied at runtime from
// the command path without a reboot (no ISR is freed, nothing can race).
static void encoderTimerSetEnabled(bool on) {
  if (!on) {
    if (s_encoderTimer) esp_timer_stop(s_encoderTimer);
    return;
  }
  if (s_encoderTimer == NULL) {
    esp_timer_create_args_t cfg = {
      .callback = &encoderTimerCb,
      .arg = NULL,
      .dispatch_method = ESP_TIMER_TASK,
      .name = "enc"
    };
    if (esp_timer_create(&cfg, &s_encoderTimer) != ESP_OK) {
      log_e("[enc] timer create failed - encoder disabled");
      s_encoderTimer = NULL;
      return;
    }
  }
  esp_timer_stop(s_encoderTimer);          // no-op when it is not running
  esp_timer_start_periodic(s_encoderTimer, 1000);
}

// === Pin validation =======================================================
// Input index (9..11) that owns `pin` in the 12-key layout, or -1. In the
// encoder layout those three pins belong to the encoder and are off limits.
static int extendedInputForPin(int pin, bool encoderLayout) {
  if (encoderLayout) return -1;
  if (pin == ENCODER_SW)  return 9;
  if (pin == ENCODER_CLK) return 10;
  if (pin == ENCODER_DT)  return 11;
  return -1;
}

static bool isValidButtonPin(int pin, bool encoderLayout) {
#ifdef TARGET_ESP32C3
  if (pin < 0 || pin > 21) return false;
  if (pin >= 11 && pin <= 17) return false;   // embedded flash
  // Do NOT apply the classic-ESP32 exclusions here: GPIO6..GPIO8 are ordinary
  // pins on the C3 and buttons 7..9 of this board sit on them. Applying the
  // classic rule made every pin set invalid on the C3, so CFG:PINS: and the
  // portal form were always rejected (v1.0.0..v1.0.3).
#else
  if (pin < 0 || pin > 39) return false;
  if (pin >= 6 && pin <= 11) return false;    // classic ESP32 SPI flash
  if (pin >= 34) return false;                // input-only, no pull-up
#endif
  // WS-499: the three EC11 lines are never free for an editable row -- in the
  // encoder layout they belong to the encoder, in the 12-key layout they ARE
  // inputs 9..11. Rejecting them here is also why isValidPinSet() needs no
  // second duplicate check against 9..11: a row cannot name those pins at all.
  if (pin == ENCODER_SW || pin == ENCODER_CLK || pin == ENCODER_DT) return false;
  return true;
}

// The nine editable rows must be valid and distinct. In the 12-key layout the
// pins of inputs 9..11 are rejected outright by isValidButtonPin(), so the
// duplicate check below stays a plain 9x9 comparison.
static bool isValidPinSet(const int pins[NUM_BUTTONS], bool encoderLayout) {
  for (int i = 0; i < NUM_BUTTONS; i++) {
    if (!isValidButtonPin(pins[i], encoderLayout)) return false;
    for (int j = i + 1; j < NUM_BUTTONS; j++) {
      if (pins[i] == pins[j]) return false;
    }
  }
  return true;
}

// Explains why button `idx` cannot use `pin`; an empty string means accepted.
// The accept/reject rule is exactly isValidButtonPin() - this only adds a
// human-readable reason so the portal can name the offending row instead of
// one generic "invalid or duplicate pin" page (WS-408).
static String pinRejectReason(int idx, int pin, bool encoderLayout) {
  String btn = "按键 " + String(idx + 1);
  if (pin < 0 || pin > 39) return btn + " 必须填 0-39 的整数";
  String who = btn + " 的 GPIO " + String(pin);
#ifdef TARGET_ESP32C3
  if (pin > 21) return who + " 在 C3 上不存在（C3 只有 GPIO0-10、20、21）";
  if (pin >= 11 && pin <= 17) return who + " 在 C3 上是内部 Flash 引脚，不能用作按键";
#else
  if (pin >= 6 && pin <= 11) return who + " 是 SPI Flash 引脚（GPIO 6-11），不能用作按键";
  if (pin >= 34) return who + " 是仅输入引脚（GPIO 34-39），没有内部上拉，不能用作按键";
#endif
  // WS-499: in the 12-key layout the three encoder lines ARE buttons, so the
  // message names the input that already owns the pin instead of claiming a
  // conflict with a (nonexistent) encoder.
  int ext = extendedInputForPin(pin, encoderLayout);
  if (ext >= 0) {
    return who + " 该脚在 12 键模式下是第 " + String(ext + 1) + " 键，不能重复分配";
  }
  if (pin == ENCODER_CLK) return who + " 该脚在编码器模式下是编码器 A 相脚（CLK），12 键模式下才是第 11 键";
  if (pin == ENCODER_DT)  return who + " 该脚在编码器模式下是编码器 B 相脚（DT），12 键模式下才是第 12 键";
  if (pin == ENCODER_SW)  return who + " 该脚在编码器模式下是编码器按压脚（第 10 输入），12 键模式下才是第 10 键";
  return "";
}

// Strict decimal parse: String::toInt() turns "" / "abc" into 0, which used to
// land silently on GPIO0 and save it.
static bool parsePinText(const String& s, int& out) {
  if (!s.length()) return false;
  unsigned int i = (s[0] == '-' || s[0] == '+') ? 1 : 0;
  if (i >= s.length()) return false;
  long v = 0;
  for (; i < s.length(); i++) {
    char c = s[i];
    if (c < '0' || c > '9') return false;
    v = v * 10 + (c - '0');
    if (v > 9999) return false;
  }
  out = (s[0] == '-') ? (int)-v : (int)v;
  return true;
}

// === Buttons ==============================================================
// One debouncer per input of the widest layout; only the active ones are
// attached, so a 12-key deck gets 12 objects without ever indexing past the
// array (WS-499). Index 9 keeps its own gesture/portal handling below and is
// deliberately NOT driven by a debouncer.
Bounce2::Button switches[NUM_INPUTS_MAX];

// True when input `idx` is handled by the switches[] loop (0..8 always, 10/11
// only in the 12-key layout).
static inline bool inputUsesSwitch(int idx) {
  if (idx < 0 || idx >= inputCount()) return false;
  return idx != 9;
}

static void applyButtonPins() {
  for (int i = 0; i < NUM_INPUTS_MAX; i++) {
    // Inputs outside the active layout keep their (old) attachment but are
    // never updated, so they cannot report presses; Bounce2 has no detach().
    if (!inputUsesSwitch(i)) continue;
    switches[i].attach(inputPin(i), INPUT_PULLUP);
    switches[i].interval(DEBOUNCE_MS);
    switches[i].setPressedState(LOW);
  }
}

// === Config persistence ===================================================
// WS-429: what the NVS looked like BEFORE this boot touched it. The BLE layer
// needs it to tell "brand-new deck" from "the deck lost its identity": the
// config schema alone is not enough, because loadConfig() writes the current
// schema on the very first boot as well. These flags are captured before the
// first write of this boot and handed to bleKeyboard.begin() via bootFacts().
static bool g_cfgSchemaMigrated = false;
static bool g_cfgHadPriorConfig = false;
// Set when nvs_flash_init() failed and the partition had to be erased: the
// deck definitely carried state before, so an empty namespace afterwards is a
// lost identity, not a brand-new device.
static bool g_nvsErased = false;
// Set when the deck already booted since the last power cycle. A first boot
// writes the IRK to the NVS, so a later boot without an IRK means the identity
// was lost in between (WS-429).
static bool g_deckRebooted = false;

// WS-429: the facts the BLE layer needs to tell "brand-new deck" from "the
// deck lost its identity" (see blepol::classifyIdentity).
static BleBootFacts bootFacts() {
  BleBootFacts f;
  f.priorConfig = g_cfgHadPriorConfig;
  f.schemaMigrated = g_cfgSchemaMigrated;
  f.rebooted = g_deckRebooted;
  return f;
}

static void saveConfig() {
  preferences.begin("binddecklite", false);
  preferences.putInt("encMode", encMode);
  // WS-626: direction flag lives next to encMode (same NVS namespace).
  preferences.putBool("encInverted", encInverted);
  // WS-672: portal-gesture switch. Default 1 at load time, so an upgraded deck
  // and a deck that never heard of CFG:GESTURE behave exactly the same.
  preferences.putBool("gestureEnabled", gestureEnabled);
  preferences.putInt("cfgVer", CFG_SCHEMA);
  // WS-499: layout flag, stored on its own so adding it never bumps the schema.
  preferences.putBool("encOn", encOn);
  preferences.putBool("sleepEnabled", sleepEnabled);
  preferences.putULong("sleepTimeoutMs", sleepTimeoutMs);
  preferences.putString("tz", tzString);
  for (int i = 0; i < NUM_BUTTONS; i++) {
    char k[10];
    snprintf(k, sizeof(k), "pin%d", i);
    preferences.putInt(k, buttonPins[i]);
  }
  for (int i = 0; i < NUM_INPUTS_MAX; i++) {
    char k[10];
    snprintf(k, sizeof(k), "key%d", i);
    preferences.putInt(k, buttonKeys[i]);
    // WS-546: masks live next to the key codes, one NVS key each ("mod0"..).
    snprintf(k, sizeof(k), "mod%d", i);
    preferences.putInt(k, buttonMods[i]);
  }
  preferences.end();
}

static void loadConfig() {
  for (int i = 0; i < NUM_INPUTS_MAX; i++) buttonKeys[i] = DEFAULT_KEYS[i];
  // WS-546: absent "mod<i>" means 0, so an upgraded deck and a deck that never
  // heard of CFG:MODS behave exactly the same.
  for (int i = 0; i < NUM_INPUTS_MAX; i++) buttonMods[i] = 0;
  for (int i = 0; i < NUM_BUTTONS; i++) buttonPins[i] = DEFAULT_BUTTON_PINS[i];

  // Open read-write so the namespace is created on a blank device; a read-only
  // open returns NOT_FOUND on first boot and produced the nvs_open errors.
  if (!preferences.begin("binddecklite", false)) {
    log_e("[cfg] NVS unavailable - defaults only");
    return;
  }

  // WS-429: capture the pre-load NVS state BEFORE anything is written. The
  // old code used getInt("cfgVer", 1), which cannot tell "never written" from
  // "written as schema 1" - and that difference is exactly what separates a
  // brand-new deck from a deck that was upgraded and lost its identity.
  // getInt("cfgVer", -1) returns -1 only when the key is absent.
  const int schemaRaw = preferences.getInt("cfgVer", -1);
  const bool cfgVerPresent = schemaRaw >= 0;
  g_cfgSchemaMigrated = cfgVerPresent && schemaRaw < CFG_SCHEMA;
  g_cfgHadPriorConfig = g_nvsErased ||
                        cfgVerPresent ||
                        preferences.getInt("encMode", -1) >= 0 ||
                        preferences.getULong("sleepTimeoutMs", 0) > 0 ||
                        preferences.getBytesLength("tz") > 0 ||
                        preferences.getBytesLength("prevIrk") > 0 ||
                        preferences.getBytesLength("hostAddr") > 0;

  encMode = preferences.getInt("encMode", 0);
  if (encMode < 0 || encMode > 4) encMode = 0;
  // WS-626: getBool maps only a stored 1 to true, so a missing key, an
  // out-of-range / dirty byte (2, 255, ...) all fall back to false (default,
  // no inversion) - the same "bad value -> default" rule as encMode above.
  encInverted = preferences.getBool("encInverted", false);
  // WS-672: a missing key (upgrade from <=1.3.13) or a dirty byte both mean
  // "gesture on" - the default must never change behaviour on an old deck.
  gestureEnabled = preferences.getBool("gestureEnabled", true);
  // WS-499: must be known before the pin set is validated - the three encoder
  // pins are legal button pins in the 12-key layout only.
  encOn = preferences.getBool("encOn", true);
  sleepEnabled = preferences.getBool("sleepEnabled", true);
  sleepTimeoutMs = preferences.getULong("sleepTimeoutMs", 300000);
  if (sleepTimeoutMs < 60000) sleepTimeoutMs = 300000;

  String tz = preferences.getString("tz", tzString);
  tz.trim();
  if (tz.length() > 0 && tz.length() < (int)sizeof(tzString)) {
    strncpy(tzString, tz.c_str(), sizeof(tzString) - 1);
    tzString[sizeof(tzString) - 1] = '\0';
  }

  int schema = cfgVerPresent ? schemaRaw : 1;
  bool staleSchema = (schema < CFG_SCHEMA);

  int loaded[NUM_BUTTONS];
  bool bad = false;
  for (int i = 0; i < NUM_BUTTONS; i++) {
    char k[10];
    snprintf(k, sizeof(k), "pin%d", i);
    loaded[i] = staleSchema ? DEFAULT_BUTTON_PINS[i]
                            : preferences.getInt(k, DEFAULT_BUTTON_PINS[i]);
    if (!isValidButtonPin(loaded[i], encOn)) bad = true;
  }
  if (staleSchema) {
    log_e("[cfg] pin schema v%d -> v%d: using the board defaults%s", schema, CFG_SCHEMA,
          cfgVerPresent ? "" : " (no stored schema)");
  }
  if (isValidPinSet(loaded, encOn)) {
    for (int i = 0; i < NUM_BUTTONS; i++) buttonPins[i] = loaded[i];
  } else {
    log_e("[cfg] stored pin set invalid - keeping defaults");
    (void)bad;
  }

  for (int i = 0; i < NUM_INPUTS_MAX; i++) {
    char k[10];
    snprintf(k, sizeof(k), "key%d", i);
    buttonKeys[i] = preferences.getInt(k, DEFAULT_KEYS[i]);
    // WS-546: masks are independent of CFG_SCHEMA and of the layout flag, so
    // an OTA / layout switch keeps them; anything outside 0..15 is clamped
    // instead of leaking into the HID report.
    snprintf(k, sizeof(k), "mod%d", i);
    int m = preferences.getInt(k, 0);
    if (m < 0) m = 0;
    if (m > MOD_MASK) m = MOD_MASK;
    buttonMods[i] = (uint8_t)m;
  }
  preferences.end();
  if (staleSchema) {
    saveConfig();   // persist the corrected pin map + new schema version
  }
  log_e("[cfg] layout=%s enc=%d sleep=%d/%lums", encOn ? "encoder" : "12key",
        encMode, (int)sleepEnabled, sleepTimeoutMs);
}

// === Transport to the host ================================================
static WiFiUDP udp;
static IPAddress pcIP;
static bool pcIpSet = false;

static void sendToHost(const String& data) {
  Serial.println(data);
  bleConfig.notify(data);                 // BLE CFG TX (works with no WiFi)
  if (WiFi.status() == WL_CONNECTED) {    // config mode only
    if (pcIpSet) udp.beginPacket(pcIP, 4211);
    else         udp.beginPacket(IPAddress(255, 255, 255, 255), 4211);
    udp.print(data);
    udp.endPacket();
  }
}

static void applyTimezone() { configTzTime(tzString, "pool.ntp.org"); }

// === HID actions ==========================================================
static void sendKeyForInput(int idx) {
  if (idx < 0 || idx >= inputCount()) return;
  const int code = buttonKeys[idx];
  // WS-508: 键码 0 = 「不发键」—— 这个键只跑上位机动作。直接返回，连一帧
  // 全 0 报告都不发；BLE 连接判断、BTN: 事件与其它输入都不受影响（BTN: 由
  // 调用方单独发送，不经过这里）。WS-546 沿用这一语义：主键不发时连修饰键
  // 也不发，绝不单独留下一个按下的修饰位。
  if (code <= 0) return;
  if (!bleKeyboard.isConnected()) return;
  // WS-661: key codes are segmented. 1..255 = keyboard usage (modifiers +
  // press/release); >= 256 = media key (consumer usage = code - 256). A media
  // key NEVER carries a modifier: the consumer report has no modifier byte,
  // and pressing one here would leave it down for the next keyboard frame.
  if (code >= (int)MEDIA_CODE_BASE) {
    uint16_t usage = 0;
    if (!mediaUsageForCode(code, &usage)) {
      // Runtime defence: CFG:KEYS already rejects unknown media codes, so this
      // only fires for a value that reached NVS some other way (downgrade,
      // hand-edited config). Send nothing rather than truncating to 8 bits -
      // an old keyboard report would type a random character.
      log_e("[cfg] media code ignored %d", code);
      return;
    }
    bleKeyboard.write(MediaKeyReport{ usage });
    return;
  }
  // WS-546: modifiers first (fixed order Ctrl, Shift, Alt, GUI), then the
  // main key, then one releaseAll() that clears every bit — a modifier can
  // never stay stuck when the main key is itself a modifier or a media key.
  const uint8_t mods = buttonMods[idx] & MOD_MASK;
  if (mods & MOD_CTRL)  bleKeyboard.press(KEY_LEFT_CTRL);
  if (mods & MOD_SHIFT) bleKeyboard.press(KEY_LEFT_SHIFT);
  if (mods & MOD_ALT)   bleKeyboard.press(KEY_LEFT_ALT);
  if (mods & MOD_GUI)   bleKeyboard.press(KEY_LEFT_GUI);
  bleKeyboard.press((uint8_t)code);
  delay(8);
  bleKeyboard.releaseAll();
}

static void handleEncoderAction(bool forward) {
  // WS-626: the ONE flip point. Inverting here turns BOTH the HID key sent
  // below and the ENC: direction word at the end, so device-direct and
  // host-side actions always agree. Sampling, /4 scaling, throttling and the
  // ENC: line format are deliberately left untouched.
  if (encInverted) forward = !forward;
  if (bleKeyboard.isConnected()) {
    switch (encMode) {
      case 0:  // volume
        bleKeyboard.write(forward ? KEY_MEDIA_VOLUME_UP : KEY_MEDIA_VOLUME_DOWN);
        break;
      case 1:  // zoom (Ctrl +/-)
        bleKeyboard.press(KEY_LEFT_CTRL);
        bleKeyboard.write(forward ? '+' : '-');
        bleKeyboard.releaseAll();
        break;
      case 2:  // browser tabs
        bleKeyboard.press(KEY_LEFT_CTRL);
        if (!forward) bleKeyboard.press(KEY_LEFT_SHIFT);
        bleKeyboard.write(KEY_TAB);
        bleKeyboard.releaseAll();
        break;
      case 3:  // undo / redo
        bleKeyboard.press(KEY_LEFT_CTRL);
        bleKeyboard.write(forward ? 'y' : 'z');
        bleKeyboard.releaseAll();
        break;
      case 4:  // per-app volume (host macro on F23/F24)
        bleKeyboard.write(forward ? KEY_F24 : KEY_F23);
        break;
    }
  }
  sendToHost("ENC:" + g_devId + ":" + (forward ? "CW" : "CCW"));
}

// === WiFi provisioning + OTA (config mode) ===============================
static void loadWifiCreds(String& ssid, String& pwd) {
  preferences.begin("binddecklite", true);
  ssid = preferences.getString("wifiSSID", "");
  pwd  = preferences.getString("wifiPwd", "");
  preferences.end();
}

static void saveWifiCreds(const String& ssid, const String& pwd) {
  preferences.begin("binddecklite", false);
  preferences.putString("wifiSSID", ssid);
  preferences.putString("wifiPwd", pwd);
  preferences.end();
}

static String htmlEsc(const String& s) {
  String o;
  for (unsigned int i = 0; i < s.length(); i++) {
    char c = s.charAt(i);
    if      (c == '<') o += "&lt;";
    else if (c == '>') o += "&gt;";
    else if (c == '&') o += "&amp;";
    else if (c == '"') o += "&quot;";
    else if (c == '\'') o += "&#39;";
    else o += c;
  }
  return o;
}

// WS-610: JSON-escape for the /keys/state WiFi feed. The SSID may contain
// quotes / backslashes / control bytes (Chinese, emoji, quotes); the page
// writes wifiText with textContent, so the only risk is breaking the JSON
// string itself. UTF-8 bytes (>= 0x80) pass through unchanged (valid JSON).
static String jsonEsc(const String& s) {
  String o;
  for (unsigned int i = 0; i < s.length(); i++) {
    char c = s.charAt(i);
    switch (c) {
      case '"':  o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\b': o += "\\b";  break;
      case '\f': o += "\\f";  break;
      case '\n': o += "\\n";  break;
      case '\r': o += "\\r";  break;
      case '\t': o += "\\t";  break;
      default:
        if ((unsigned char)c < 0x20) {
          static const char hex[] = "0123456789abcdef";
          o += "\\u00";
          o += hex[((unsigned char)c >> 4) & 0x0F];
          o += hex[(unsigned char)c & 0x0F];
        } else {
          o += c;
        }
    }
  }
  return o;
}

// WS-614: userInitiated=true for /save and /wifi/retry, which arm the 25 s
// "no IP" fail clock. setupProvisioning() passes false to merely observe the
// already-saved link without judging a failure.
static void wifiAttemptReset(const String& ssid, bool userInitiated) {
  g_wifiAttemptStart = millis();
  g_wifiLastOkAt = 0;
  g_wifiWasConnected = false;
  g_wifiFailReason = 0;
  g_lastWifiRetry = 0;
  g_wifiTargetSsid = ssid;
  g_wifiAttemptActive = userInitiated;
}

// Snapshot of the current attempt, computed fresh on every /keys/state so a
// phone returning from the background uses device time, never accumulated
// client time. Never calls delay() - this runs inside the WebServer handler.
struct WifiAttempt {
  const char* wifi = "connecting";  // "connecting" | "ok" | "fail"
  String ssid;
  String ip;                        // "" unless ok
  unsigned long elapsed = 0;        // seconds since this attempt's begin
  String wifiText;                  // display text; JSON-escaped by the caller
};

static WifiAttempt wifiAttemptSnapshot() {
  WifiAttempt a;
  a.ssid = g_wifiTargetSsid;
  unsigned long now = millis();
  wl_status_t st = WiFi.status();

  if (g_wifiTargetSsid.length() == 0) {
    a.elapsed = 0;
    a.wifiText = "未配置";
    return a;
  }

  // WS-614: opening the portal is NOT a connect attempt. Only /save and
  // /wifi/retry arm the 25 s clock, so a device that is merely out of range
  // keeps showing the truthful current link instead of turning red 25 s after
  // the page was opened (while the user has not pressed save/retry yet).
  if (!g_wifiAttemptActive) {
    a.elapsed = 0;
    if (st == WL_CONNECTED) {
      String ip = WiFi.localIP().toString();
      if (ip.length() && ip != "0.0.0.0") {
        g_wifiLastOkAt = now;
        g_wifiWasConnected = true;
        a.wifi = "ok";
        a.ip = ip;
        a.wifiText = "已连接 " + g_wifiTargetSsid + " · IP " + ip;
        return a;
      }
    }
    a.wifi = "connecting";   // neutral grey, never the red fail state
    switch (st) {
      case WL_NO_SSID_AVAIL:
        a.wifiText = "未连接，找不到该 WiFi（确认是 2.4 GHz 且名称无误）";
        break;
      case WL_CONNECT_FAILED:
        a.wifiText = "未连接，无法连接，密码可能不对";
        break;
      default:
        a.wifiText = "未连接";
        break;
    }
    return a;
  }

  // WS-614: the 25 s "no IP" window is measured from the LAST time we had a
  // working IP (max of attempt begin and last successful link), not from the
  // one-off begin at /save. Without this a device connected for an hour would
  // fail on the very first WL_DISCONNECTED poll, with a stale wrong reason.
  unsigned long windowStart = g_wifiAttemptStart;
  if (g_wifiLastOkAt > windowStart) windowStart = g_wifiLastOkAt;
  a.elapsed = (now - windowStart) / 1000UL;  // unsigned: wrap-safe

  if (st == WL_CONNECTED) {
    String ip = WiFi.localIP().toString();
    if (ip.length() && ip != "0.0.0.0") {
      g_wifiLastOkAt = now;
      g_wifiWasConnected = true;
      a.wifi = "ok";
      a.ip = ip;
      a.wifiText = "已连接 " + g_wifiTargetSsid + " · IP " + ip;
      return a;
    }
  }

  // WS-614: on the CONNECTED -> not-CONNECTED edge start a clean window and
  // drop any failure code recorded before the link came up, so the eventual
  // fail text reflects THIS outage, not a stale code from the earlier attempt.
  if (g_wifiWasConnected) {
    g_wifiWasConnected = false;
    g_wifiFailReason = 0;
  }

  // Remember the last explicit failure code across the WL_DISCONNECTED /
  // WL_IDLE_STATUS bouncing that background auto-reconnect produces.
  if (st == WL_NO_SSID_AVAIL || st == WL_CONNECT_FAILED) {
    g_wifiFailReason = (int)st;
  }
  if ((now - windowStart) >= WIFI_ATTEMPT_TIMEOUT_MS) {
    a.wifi = "fail";
    if (g_wifiFailReason == (int)WL_NO_SSID_AVAIL) {
      a.wifiText = "连接失败：找不到该 WiFi（确认是 2.4 GHz 且名称无误）；"
                   "若为隐藏网络，确认名称大小写与是否开启广播";
    } else if (g_wifiFailReason == (int)WL_CONNECT_FAILED) {
      a.wifiText = "连接失败：无法连接，密码可能不对";
    } else {
      a.wifiText = "连接失败：请检查 WiFi 名称与密码";
    }
  } else {
    a.wifi = "connecting";
    a.wifiText = "正在连接 " + g_wifiTargetSsid + "…（已 " +
                 String(a.elapsed) + " 秒）";
  }
  return a;
}

// === WS-631: portal "scan nearby WiFi" ====================================
// The page needs a list of SSIDs it can tap instead of typing the name on a
// phone. The scan itself is asynchronous: POST /wifi/scan only arms the state
// machine and returns, the WiFi task does the radio work, and loop() collects
// the result with scanComplete(). The single-client WebServer is therefore
// never blocked (no delay(), no synchronous scan in the handler).
//
// Results live in RAM only: they are replaced by the next scan and lost on
// reset, so a scan can never touch the saved SSID / password in NVS.
#define WIFI_SCAN_MAX         8      // rows the page shows
#define WIFI_SCAN_COLLECT     24     // raw entries kept before dedupe + sort
#define WIFI_SCAN_TIMEOUT_MS  10000UL

struct ScanNet {
  String ssid;
  int    rssi;
  bool   enc;
};

// IDLE -> SCANNING -> DONE | FAILED. The page mirrors these four names.
enum ScanState : uint8_t { SCAN_IDLE, SCAN_SCANNING, SCAN_DONE, SCAN_FAILED };

static ScanState     g_scanState = SCAN_IDLE;
static unsigned long g_scanStart = 0;   // millis() when the scan was accepted
static unsigned long g_scanSeq   = 0;   // +1 per finished scan (page redraw)
static ScanNet       g_scanNets[WIFI_SCAN_MAX];
static int           g_scanCount = 0;

static const char* scanStateName() {
  switch (g_scanState) {
    case SCAN_SCANNING: return "scanning";
    case SCAN_DONE:     return "done";
    case SCAN_FAILED:   return "failed";
    default:            return "idle";
  }
}

// Drop the previous result and make sure no radio work is still queued.
// Called when the portal opens, so a page never shows a list from the last
// session (the state itself is RAM-only and would otherwise survive /exit).
static void portalScanReset() {
  if (g_scanState == SCAN_SCANNING) WiFi.scanDelete();
  g_scanCount = 0;
  g_scanState = SCAN_IDLE;
}

// Collect the async result. Only loop() calls this, once per config-mode pass,
// so a DONE/FAILED transition is visible to the very next 400 ms poll.
static void loopPortalScan() {
  if (g_scanState != SCAN_SCANNING) return;
  int16_t n = WiFi.scanComplete();
  if (n == WIFI_SCAN_RUNNING) {
    // A scan of a crowded band can outlast the page's patience. Ten seconds
    // is far above the 2-4 s a normal scan takes; treat it as a failure the
    // user can retry rather than leaving the button spinning forever.
    if (millis() - g_scanStart >= WIFI_SCAN_TIMEOUT_MS) {
      WiFi.scanDelete();
      g_scanState = SCAN_FAILED;
      log_e("[cfg] wifi scan timeout");
    }
    return;
  }
  if (n == WIFI_SCAN_FAILED) {
    WiFi.scanDelete();
    g_scanState = SCAN_FAILED;
    log_e("[cfg] wifi scan failed");
    return;
  }
  if (n < 0) return;

  // Dedupe by SSID first (mesh setups expose one name on several APs), keep
  // the strongest, then sort by RSSI. Scanning is a snapshot: rssi is the value
  // measured during the scan, never refreshed afterwards.
  static ScanNet raw[WIFI_SCAN_COLLECT];
  int cnt = 0;
  for (int i = 0; i < n; i++) {
    String s = WiFi.SSID(i);
    if (!s.length()) continue;   // hidden network: no name to fill into #ssid
    int  r = WiFi.RSSI(i);
    bool e = WiFi.encryptionType(i) != WIFI_AUTH_OPEN;
    int dup = -1;
    for (int k = 0; k < cnt; k++) {
      if (raw[k].ssid == s) { dup = k; break; }
    }
    if (dup >= 0) {
      if (r > raw[dup].rssi) { raw[dup].rssi = r; raw[dup].enc = e; }
      continue;
    }
    if (cnt >= WIFI_SCAN_COLLECT) continue;   // pathological density
    raw[cnt].ssid = s;
    raw[cnt].rssi = r;
    raw[cnt].enc  = e;
    cnt++;
  }
  // Insertion sort, strongest first; at most 24 entries, so O(n^2) is free.
  for (int i = 1; i < cnt; i++) {
    ScanNet key = raw[i];
    int k = i - 1;
    while (k >= 0 && raw[k].rssi < key.rssi) { raw[k + 1] = raw[k]; k--; }
    raw[k + 1] = key;
  }
  g_scanCount = (cnt > WIFI_SCAN_MAX) ? WIFI_SCAN_MAX : cnt;
  for (int i = 0; i < g_scanCount; i++) g_scanNets[i] = raw[i];
  WiFi.scanDelete();
  g_scanState = SCAN_DONE;
  g_scanSeq++;
  log_e("[cfg] wifi scan done: %d shown / %d raw", g_scanCount, cnt);
}

static WebServer cfgServer(80);

// Names of the five encoder modes, in encMode order. Index 4 matches the host
// app ("上位机动作", WS-389) so both surfaces show the same wording.
static const char* const ENC_MODE_LABELS[5] = {
  "0 音量", "1 缩放 (Ctrl +/-)", "2 浏览器标签页", "3 撤销/重做", "4 上位机动作"
};

// State of the button-wiring form. Passed to cfgPage() when a /keys POST is
// rejected so the page is re-rendered in place with the submitted values, the
// reasons and the bad rows marked, instead of dropping everything the user
// typed (WS-408).
struct KeysForm {
  String pins[NUM_BUTTONS];            // raw submitted text, echoed verbatim
  bool   bad[NUM_BUTTONS];             // mark the row red / aria-invalid
  std::vector<String> errors;          // reasons for the banner, one per line
  int    enc;                          // encoder mode to keep selected
  bool   encInverted;                  // rotation direction to echo (WS-837)
  bool   encOn;                        // layout to keep selected (WS-499)
  bool   sleepEnabled;
  unsigned long sleepMs;

  KeysForm() : enc(0), encInverted(false), encOn(true), sleepEnabled(true), sleepMs(300000) {
    for (int i = 0; i < NUM_BUTTONS; i++) bad[i] = false;
  }
};

// WS-804: dark theme shared by the config page and the OTA page. The two
// pages are separate string literals in different handlers and there is no
// shared CSS file to fetch, so each page inlines these blocks; keeping the
// text in one constant means flash holds a single copy instead of two.
// With JS off nothing here runs: no attribute is written, no button is shown,
// and both pages stay byte-for-byte the light pages they were.
static const char THEME_BOOT[] =
  "<script>var t='light';try{t=localStorage.theme}catch(e){}"
  "if(t!='dark'&&t!='light')t=matchMedia&&matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light';"
  "document.documentElement.setAttribute('data-theme',t)</script>";
// Token names follow host/static/style.css so both surfaces read the same.
static const char THEME_VARS[] =
  "[data-theme=dark]{color-scheme:dark;--bg:#0b0e14;--text:#e6ecf7;--muted:#95a1b6;"
  "--card:#151a26;--line:#242c3d;--accent:#35e0c2;--danger:#ff6b6b;--ok:#3ddc84;"
  "--warn:#f5b544}";
static const char THEME_COMMON[] =
  "[data-theme=dark] body{background:var(--bg);color:var(--text)}"
  "[data-theme=dark] a{color:#8ab4f8}";
// position:fixed keeps the switch out of flow: it can never push the title,
// the forms or a 320 px layout. Hidden in the markup; the script unhides it.
static const char THEME_BTN_CSS[] =
  "#themeBtn{position:fixed;top:8px;right:8px;z-index:9;padding:4px 8px;"
  "font:inherit;font-size:12px;border:1px solid #dadce0;border-radius:6px;"
  "background:#fff;color:#3c4043;cursor:pointer}"
  "[data-theme=dark] #themeBtn{background:var(--card);color:var(--text);"
  "border-color:var(--line)}";
static const char THEME_BTN_HTML[] =
  "<button id='themeBtn' type='button' aria-label='切换主题' hidden></button>";
// Three-state switch: auto -> dark -> light -> auto. It only writes the
// localStorage key and the html attribute, never navigates, so unsaved form
// values (and a chosen OTA file) survive the switch. A failed localStorage
// (private mode) still applies the theme for this page view.
static const char THEME_JS[] =
  "<script id='theme'>(function(){"
  "var b=document.getElementById('themeBtn');if(!b)return;"
  "var m=matchMedia?matchMedia('(prefers-color-scheme:dark)'):null;"
  "var N={auto:'dark',dark:'light',light:'auto'};"
  "function mode(){try{var v=localStorage.theme;"
  "if(v==='dark'||v==='light')return v}catch(e){}return 'auto'}"
  "function apply(){var v=mode(),d=v==='dark'||(v==='auto'&&m&&m.matches);"
  "document.documentElement.setAttribute('data-theme',d?'dark':'light');"
  "b.textContent=v==='dark'?'深色':v==='light'?'浅色':'自动'}"
  "b.hidden=false;"
  "b.onclick=function(){try{localStorage.theme=N[mode()]}catch(e){}apply()};"
  "if(m&&m.addEventListener)m.addEventListener('change',function(){"
  "if(mode()==='auto')apply()});"
  "apply()})()</script>";

static String cfgPage(const KeysForm* form = nullptr) {
  String ssid, pwd;
  loadWifiCreds(ssid, pwd);

  String h = F("<!DOCTYPE html><html><head><meta charset='utf-8'>"
    "<meta name='viewport' content='width=device-width,initial-scale=1'>"
    "<title>BindDeckLite</title>");
  // Before <style> and <body>: the theme is resolved on the first paint.
  h += THEME_BOOT;
  h += F("<style>body{font-family:sans-serif;max-width:480px;margin:24px auto;padding:0 16px}"
    "input,select{width:100%;padding:6px;box-sizing:border-box}"
    "table{width:100%;border-collapse:collapse}td{padding:3px}"
    // WS-809: keep the first line of an error banner clear of #themeBtn
    // (position:fixed;top:8px;right:8px) even on a 320 px screen.
    ".err{background:#fdecea;border:1px solid #d93025;color:#8c1d18;"
    "padding:8px 10px;padding-right:3.2em;"
    "border-radius:6px;margin:0 0 12px;font-size:14px;word-break:break-word}"
    ".err ul{margin:6px 0 0;padding-left:18px}"
    ".bad input{border:2px solid #d93025;background:#fff5f5}"
    // WS-504: self-check box + row highlight. The highlight is an inset shadow
    // and a background tint only - no border/padding change, so the table does
    // not shift while a key is held down.
    "#chk{border:1px solid #dadce0;border-radius:6px;padding:8px 10px;margin:0 0 10px}"
    "#chk .last{font-size:15px;word-break:break-word}"
    "#chk .hint,#chk .note{font-size:12px;color:#5f6368;margin-top:2px}"
    "#chk .note{color:#8a6d3b}"
    "tr.hit{background:#e8f5e9}"
    "tr.hit td:first-child{box-shadow:inset 3px 0 0 0 #188038}"
    "td.tag{width:1%;white-space:nowrap;font-size:12px;color:#188038}"
    // WS-572: the "unsaved" lines. Amber, wraps on a 320 px screen, and stays
    // in normal flow so it can never cover the save / exit buttons.
    ".dbar{background:#fef7e0;border:1px solid #f0c36d;color:#7a4f01;"
    "padding:8px 10px;border-radius:6px;margin:0 0 12px;font-size:14px;"
    "line-height:1.4;word-break:break-word}"
    // WS-602: countdown row + extend button. The row starts hidden (shown by
    // <script id='portal-clock'> once /keys/state reports a remaining time),
    // so a browser without JS renders exactly the old page. flex-wrap keeps the
    // button from forcing a horizontal scrollbar at 320 px; .urgent is the
    // amber "about to close" state at <=60 s. The timeout banner reuses .err.
    "#portalClock{display:flex;align-items:center;justify-content:space-between;"
    "gap:8px;flex-wrap:wrap;box-sizing:border-box;border:1px solid #dadce0;"
    "border-radius:6px;padding:8px 10px;margin:0 0 12px;font-size:14px;line-height:1.4}"
    // WS-606: an author ID rule (display:flex) outranks the UA [hidden]
    // {display:none}, so the hidden attribute alone never hid this row - it
    // rendered as an empty bordered box + button with no JS / no `left`.
    // Re-assert display:none for the hidden state (specificity 110 > 100).
    "#portalClock[hidden]{display:none}"
    "#portalClock.urgent{background:#fef7e0;border-color:#f0c36d;color:#7a4f01}"
    "#clockText{word-break:break-word}"
    "#extendBtn{flex:0 1 auto;padding:6px 10px;border:1px solid #1a73e8;"
    "border-radius:6px;background:#fff;color:#1a73e8;font:inherit;font-size:13px;"
    "cursor:pointer;white-space:normal;word-break:break-word;text-align:center}"
    // One shared disabled style: the three buttons below all grey out the
    // same way, and an ID selector keeps it above their base rules.
    "#extendBtn:disabled,#wifiRetryBtn:disabled,#btnWifiScan:disabled{"
    "border-color:#dadce0;color:#80868b;cursor:default}"
    // WS-610: WiFi status line three states (grey connecting / green ok / red
    // fail) + retry button. The [hidden] re-assert keeps UA [hidden] working
    // against the ID rule (same specificity trap as WS-604).
    "#wifiState.wifi-connecting{color:#5f6368}"
    "#wifiState.wifi-ok{color:#188038;font-weight:600}"
    "#wifiState.wifi-fail{color:#d93025;font-weight:600}"
    "#wifiRetryBtn{margin-left:8px;padding:4px 10px;border:1px solid #1a73e8;"
    "border-radius:6px;background:#fff;color:#1a73e8;font:inherit;font-size:13px;"
    "cursor:pointer;white-space:nowrap}"
    "#wifiRetryBtn[hidden]{display:none}"
    // WS-631: scan button / hint / result list. The list is a plain <ul> that
    // the script fills with textContent - SSIDs come out of the air and must
    // never reach innerHTML. Rows are 44 px tall (tappable), the name cell
    // ellipsizes so a 32-char SSID cannot widen a 320 px screen, and the
    // [hidden] re-asserts keep the UA rule working against the ID rules.
    "#wifiScanBox{margin:0 0 12px}"
    "#wifiScanBox[hidden]{display:none}"
    "#btnWifiScan{display:block;width:100%;box-sizing:border-box;min-height:44px;"
    "padding:8px 12px;border:1px solid #1a73e8;border-radius:6px;background:#fff;"
    "color:#1a73e8;font:inherit;font-size:14px;cursor:pointer}"
    ".scanhint{font-size:12px;color:#5f6368;margin:6px 0 0;line-height:1.4;"
    "word-break:break-word}"
    "#wifiScanList{list-style:none;margin:8px 0 0;padding:0;border:1px solid #dadce0;"
    "border-radius:6px;overflow:hidden}"
    "#wifiScanList[hidden]{display:none}"
    "#wifiScanList li{display:flex;align-items:center;gap:8px;box-sizing:border-box;"
    "min-height:44px;padding:6px 10px;border-top:1px solid #f1f3f4;font-size:14px;"
    "cursor:pointer}"
    "#wifiScanList li:first-child{border-top:0}"
    "#wifiScanList li.sel{background:#e8f0fe}"
    ".scanBars{flex:0 0 auto;color:#188038;font-size:12px;letter-spacing:1px}"
    ".scanSsid{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;"
    "white-space:nowrap}"
    ".scanRssi,.scanLock{flex:0 0 auto;color:#5f6368;font-size:12px;white-space:nowrap}"
    // WS-804: config-page dark overrides only (shared variables, body, links
    // and the switch button come from the THEME_* constants). Colours only -
    // no rule here touches size, spacing, display or font size.
    "[data-theme=dark] input,[data-theme=dark] select,[data-theme=dark] button{"
    "background:var(--card);color:var(--text);border-color:var(--line)}"
    "[data-theme=dark] .err{background:#3a1a18;border-color:var(--danger);color:#ffb4ab}"
    "[data-theme=dark] .bad input{border:2px solid var(--danger);background:#2a1a1a}"
    "[data-theme=dark] .dbar,[data-theme=dark] #portalClock.urgent{"
    "background:#33290f;border-color:#7a5b1a;color:#f5d08a}"
    "[data-theme=dark] #chk,[data-theme=dark] #portalClock,"
    "[data-theme=dark] #wifiScanList,[data-theme=dark] #wifiScanList li,"
    "[data-theme=dark] hr{border-color:var(--line)}"
    "[data-theme=dark] #chk .hint,[data-theme=dark] #chk .note,"
    "[data-theme=dark] .scanhint,[data-theme=dark] .scanRssi,"
    "[data-theme=dark] .scanLock,[data-theme=dark] #wifiState.wifi-connecting{"
    "color:var(--muted)}"
    "[data-theme=dark] tr.hit{background:#12301f}"
    "[data-theme=dark] tr.hit td:first-child{box-shadow:inset 3px 0 0 0 var(--ok)}"
    "[data-theme=dark] td.tag,[data-theme=dark] .scanBars,"
    "[data-theme=dark] #wifiState.wifi-ok{color:var(--ok)}"
    "[data-theme=dark] #extendBtn,[data-theme=dark] #wifiRetryBtn,"
    "[data-theme=dark] #btnWifiScan{background:transparent;border-color:var(--accent);"
    "color:var(--accent)}"
    // WS-808: the enabled rule above has the same specificity as the shared
    // ":disabled" rule and would repaint a greyed-out button in accent, so the
    // dark disabled state is restated after it.
    "[data-theme=dark] #extendBtn:disabled,[data-theme=dark] #wifiRetryBtn:disabled,"
    "[data-theme=dark] #btnWifiScan:disabled{color:var(--muted);"
    "border-color:var(--line)}"
    "[data-theme=dark] #wifiState.wifi-fail{color:var(--danger)}"
    "[data-theme=dark] #wifiScanList li.sel{background:#1b2b45}"
    // Grey hints are inline styles on the body markup (color:#5f6368 / #888);
    // an attribute selector reaches them without changing the light output.
    "[data-theme=dark] [style*='#5f6368'],[data-theme=dark] [style*='#888']{"
    "color:var(--muted)!important}");
  h += THEME_VARS;
  h += THEME_COMMON;
  h += THEME_BTN_CSS;
  h += F("</style></head><body>");
  h += THEME_BTN_HTML;
  if (form && !form->errors.empty()) {
    h += F("<div class='err' role='alert'><b>保存失败，未写入设备：</b><ul>");
    for (const String& e : form->errors) {
      h += "<li>";
      h += e;
      h += "</li>";
    }
    h += F("</ul></div>");
  }
  // WS-572: one summary line for both forms, right under the title. Default
  // hidden and filled by <script id='dirty'> at the end of the page, so the
  // page without JS is byte-for-byte the old behaviour.
  // WS-602: the timeout banner sits at the very top of the page (before the
  // title's other bars). It is hidden until the clock script has seen a real
  // `left` value and then loses the poll 3 times in a row, so the self-check
  // box keeps its own original "配网已退出，请重新进入" note untouched.
  h += F("<h2>BindDeckLite 配置</h2>"
         "<div id='portalExpired' class='err' hidden></div>"
         "<div id='dirtyBar' class='dbar' hidden></div>"
         "<p>设备: <b>");
  h += g_bleName;
  h += F("</b><br>固件: ");
  h += FW_VERSION;
  h += F(" (");
  h += FW_CHIP;
  h += F(")</p>");
  // WS-602: the always-present countdown row lives in the page header, after
  // the "device / firmware" block and before the WiFi form. Starts hidden;
  // <script id='portal-clock'> reveals it and fills #clockText from the device.
  // The "延长 5 分钟" button is type=button (no form around it), so an extend
  // never submits/overwrites the unsaved WiFi / pin inputs.
  h += F("<div id='portalClock' hidden>"
         "<span id='clockText'></span>"
         "<button id='extendBtn' type='button'>延长 5 分钟</button>"
         "</div>");
  h += F("<p>WiFi 状态: ");
  // WS-610: wrap the status in a stable #wifiState span so the wifi-state
  // script can refresh it in place from /keys/state. The initial class tracks
  // WiFi.status() (green connected / red explicit failure / grey connecting);
  // with JS disabled the status text stays the WS-590 wording and the retry
  // button stays hidden - the same visible result as today.
  String wifiBody;
  const char* wifiCls = "wifi-connecting";
  if (WiFi.status() == WL_CONNECTED) {
    wifiCls = "wifi-ok";
    wifiBody = "已连接 <b>" + htmlEsc(WiFi.SSID()) + "</b> · IP " + WiFi.localIP().toString();
  } else if (ssid.length()) {
    // WS-590: the stored password is no longer echoed into the page, so
    // "not connected" alone would leave the user guessing. Map the WiFi state
    // to a readable reason instead.
    switch (WiFi.status()) {
      case WL_NO_SSID_AVAIL:
        wifiCls = "wifi-fail";
        wifiBody = "未连接，找不到该 WiFi（确认是 2.4 GHz 且名称无误）";
        break;
      case WL_CONNECT_FAILED:
        wifiCls = "wifi-fail";
        wifiBody = "未连接，无法连接，密码可能不对";
        break;
      case WL_DISCONNECTED:
        wifiBody = "未连接，正在连接…";
        break;
      case WL_IDLE_STATUS:
        wifiBody = "未连接，尚未开始连接";
        break;
      default:
        wifiBody = "未连接";
        break;
    }
    wifiBody += "，已保存 <b>" + htmlEsc(ssid) + "</b>";
  } else {
    wifiBody = "未配置";
  }
  h += "<span id='wifiState' class='" + String(wifiCls) + "'>" + wifiBody + "</span>";
  // WS-610: retry button (hidden until wifi=fail) sits outside the WiFi form,
  // so a tap never submits /save. The wifi-state script unhides it and POSTs.
  h += F("<button id='wifiRetryBtn' type='button' hidden>重试连接</button></p>");
  // WS-631: scan entry point, right under the status line and before the WiFi
  // form. type='button' and outside #fWifi, so a tap can never submit /save.
  // The box starts hidden: without JS (or against an old firmware whose
  // /keys/state has no `scan`) the page is exactly today's page.
  h += F("<div id='wifiScanBox' hidden>"
         "<button id='btnWifiScan' type='button'>扫描附近 WiFi</button>"
         "<div id='wifiScanHint' class='scanhint' aria-live='polite'></div>"
         "<ul id='wifiScanList' hidden></ul></div>");
  // WS-572: the onsubmit guard is an enhancement only. With JS disabled the
  // attribute never runs and the form POSTs exactly as before.
  h += F("<form method='POST' action='/save' id='fWifi' "
         "onsubmit='return portalDirty.wifi()'>"
         "<p><b>WiFi 名称</b></p><input name='ssid' autocomplete='off' value='");
  h += htmlEsc(ssid);
  // WS-590: never render the stored password. The portal is served on an open
  // hotspot with no authentication, so any client could read the plaintext out
  // of the HTML source. An empty box means "keep the stored password" (see
  // /save); typing a new one replaces it.
  h += F("'><p><b>WiFi 密码</b></p>");
  if (pwd.length()) {
    h += F("<input name='pwd' type='password' autocomplete='new-password' "
           "placeholder='已保存，留空则不修改'>"
           "<p style='color:#5f6368;font-size:12px;margin:4px 0 0'>"
           "已保存（不显示）</p>");
  } else {
    h += F("<input name='pwd' type='password' autocomplete='new-password'>");
  }
  h += F("<p style='color:#5f6368;font-size:12px;margin:4px 0 0'>"
         "密码保存后不再显示；忘记就重新输入一次</p>");
  h += F("<p><button style='padding:10px 20px'>保存并连接</button></p>"
         "<p id='otherDirtyWifi' class='dbar' hidden></p></form>");

  // WS-499: the layout switch lives in the same form as the pin rows, but its
  // own value is only written when the POST actually carries it (see /keys).
  bool selLayoutEnc = form ? form->encOn : encOn;
  // WS-504: self-check panel above the wiring table. The firmware records the
  // last debounced press and the script at the end of the page polls it, so a
  // key can be identified here without leaving the portal.
  h += F("<hr><h3>按键自检</h3>"
         "<div id='chk'><div class='last' id='chkLast' aria-live='polite'>"
         "按下任意按键开始自检</div>"
         "<div class='hint'>用于确认按键接在哪个 GPIO，不需要连电脑</div>"
         "<div class='note' id='chkNote' hidden></div></div>");
  h += F("<hr><h3>按键接线</h3><form method='POST' action='/keys' id='fKeys' "
         "onsubmit='return portalDirty.keys()'>"
         "<p><b>按键布局</b><br><select name='layout'>");
  h += "<option value='1'";
  if (selLayoutEnc) h += " selected";
  h += F(">编码器（9 键 + EC11 旋转）</option>");
  h += "<option value='0'";
  if (!selLayoutEnc) h += " selected";
  h += F(">12 键（无编码器，A/B/按压 三脚各接一键）</option></select></p><table>");
  for (int i = 0; i < NUM_BUTTONS; i++) {
    bool bad = form && form->bad[i];
    // WS-504: the row carries an id and a trailing tag cell so the script can
    // mark "this one fired" without moving anything around.
    h += "<tr id='row" + String(i) + "'";
    if (bad) h += " class='bad'";
    h += ">";
    h += "<td>按键" + String(i + 1) + " GPIO</td><td><input name='pin" + String(i) +
         "' type='number' min='0' max='39'";
    if (bad) h += " aria-invalid='true'";
    h += " value='";
    h += htmlEsc(form ? form->pins[i] : String(buttonPins[i]));
    h += "'></td><td class='tag'><span id='tag" + String(i) + "'></span></td></tr>";
  }
  // The three extra inputs of the 12-key layout sit on fixed pins (same wires
  // as the encoder), so they are shown read-only instead of being editable.
  if (!selLayoutEnc) {
    h += F("<tr><td>第 10–12 键<br><span style='color:#888;font-size:12px'>固定，不可改</span></td><td>"
           "GPIO ");
    h += String(ENCODER_SW) + " / " + String(ENCODER_CLK) + " / " + String(ENCODER_DT);
    h += F("</td></tr>");
  }
  int selEnc = form ? form->enc : encMode;
  if (selEnc < 0 || selEnc > 4) selEnc = 0;
  h += F("</table>");
  if (!selLayoutEnc) {
    h += F("<p style='color:#888;font-size:12px'>12 键布局下编码器旋转不可用，"
           "「编码器模式」仍会保存但不生效；第 10 键（原编码器按压那一路）"
           "同时承担配网手势。</p>");
  }
  h += F("<p><b>编码器模式</b><br><select name='enc'>");
  for (int m = 0; m < 5; m++) {
    h += "<option value='" + String(m) + "'";
    if (m == selEnc) h += " selected";
    h += ">";
    h += ENC_MODE_LABELS[m];
    h += "</option>";
  }
  h += F("</select></p>");
  // WS-837: rotation-direction switch. Checkbox before hidden on purpose:
  // WebServer::arg() returns the FIRST matching argument, so checked submits
  // "1" then "0" (-> 1) while unchecked submits only the hidden "0" (-> 0).
  // Both inputs are disabled in the 12-key layout (no encoder), and /keys
  // ignores encdir there as well.
  bool selEncInv = form ? form->encInverted : encInverted;
  h += F("<p><label><input type='checkbox' name='encdir' value='1'");
  if (selEncInv) h += " checked";
  if (!selLayoutEnc) h += " disabled";
  h += F("> 旋转方向反转");
  if (!selLayoutEnc) h += F(" <span style='color:#888;font-size:12px'>12 键布局无编码器</span>");
  h += F("</label><input type='hidden' name='encdir' value='0'");
  if (!selLayoutEnc) h += " disabled";
  h += F("></p>");
  bool sleepOn = form ? form->sleepEnabled : sleepEnabled;
  unsigned long sleepMs = form ? form->sleepMs : sleepTimeoutMs;
  h += F("<p><b>自动休眠</b> <label><input type='checkbox' name='sleep' value='1'");
  if (sleepOn) h += " checked";
  h += F("> 启用</label> 延时(分钟) <input name='sleeptime' type='number' min='1' value='");
  h += String(sleepMs / 60000);
  h += F("' style='width:80px'></p>");
  // WS-542: the line above the save button states which inputs can wake the
  // deck. It is rendered by the script below from the current chip + layout +
  // the pin boxes as they are being edited.
  h += F("<p id='wakeInfo' style='color:#888;font-size:12px'></p>");
  h += F("<button style='padding:10px 20px'>保存按键配置</button>"
         "<p id='otherDirtyKeys' class='dbar' hidden></p></form>");

  // WS-551: finish from the phone. The confirm() is an enhancement only - with
  // JS disabled the form still POSTs /exit and the deck still leaves the portal
  // and reboots. Nothing is written to NVS here: this is the same outcome as
  // the long-press / 5-minute exit, just triggered from the browser.
  // WS-572: the wording is now generated from the unsaved state instead of
  // warning "未保存的修改会丢失" unconditionally - a fixed sentence trains users
  // to tap through it, so it stopped protecting anyone.
  h += F("<hr><h3>完成配置</h3>"
         "<p style='font-size:14px;margin:0 0 10px'>退出后热点关闭，设备重启并恢复蓝牙。"
         "未保存的表单修改会丢失。</p>"
         "<form method='POST' action='/exit' id='fExit' "
         "onsubmit='return portalDirty.leave()'>"
         "<button style='width:100%;box-sizing:border-box;padding:10px 16px;font:inherit;"
         "border:0;border-radius:6px;background:#1a73e8;color:#fff;font-size:16px'>"
         "退出配网并重启</button></form>");

  h += F("<hr><p><a href='/update'>→ 固件 OTA 升级（无线刷机）</a></p>"
         "<p style='color:#888;font-size:12px'>设备只在配网模式开热点（按住第 10 个输入上电"
         "——编码器布局下是编码器按压，12 键布局下是第 10 键；或上位机点“进入配网模式”）。"
         "离开配网：长按该键约 1 秒，或等 5 分钟自动退出。"
         "页面顶部显示剩余时间，可延长 5 分钟，单次最迟 30 分钟。</p>");
  // WS-542: deep-sleep wake capability of the inputs, recomputed on every pin
  // keystroke (no save needed). Same chip rule as isWakeCapablePin() above:
  // only RTC GPIOs can wake the chip, so the EC11 lines and the 12-key fixed
  // pins 10-12 never do. This is a description, not a validation - saving is
  // still governed by /keys.
  h += F("<script id='wakeinfo'>(function(){"
         "var el=document.getElementById('wakeInfo');"
         "if(!el)return;"
         "var cap=[");
  // cap = pins that are both a legal button pin and a deep-sleep wake source on
  // this chip. Classic ESP32: RTC GPIOs 0/2/4/12-15/25-27/32-33 - notch out
  // GPIO34-39, which are input-only and rejected as buttons by pinRejectReason()
  // (the portal must not promise a wake the host reports as range).
  // multiWake: whether several wake pins can only fire together (ext1 ALL_LOW).
  // The C3 wakes on any single GPIO0-5, so it has no such second tier.
#ifdef TARGET_ESP32C3
  h += F("0,1,2,3,4,5],multiWake=0");
#else
  h += F("0,2,4,12,13,14,15,25,26,27,32,33],multiWake=1");
#endif
  h += F(",fixed=[");
  h += String(ENCODER_SW) + "," + String(ENCODER_CLK) + "," + String(ENCODER_DT);
  h += F("];"
         "function twelve(){var s=document.querySelector(\"select[name=layout]\");"
         "return !!(s&&s.value==='0');}"
         "function label(i){return i<9?'按键 '+(i+1):(i===9&&!twelve()?'编码器按压':'第 '+(i+1)+' 键');}"
         "function piece(a,b,t){"
         "if(a===b)return label(a);"
         "if(a<9)return '按键 '+(a+1)+'–'+(b+1);"
         "return t?'第 '+(a+1)+'–'+(b+1)+' 键':'编码器按压';}"
         "function join(list){"
         "var out=[],start=-1,prev=-1,t=twelve();"
         "function flush(){if(start>=0){out.push(piece(start,prev,t));start=-1;}}"
         "list.forEach(function(i){"
         "if(start<0){start=i;prev=i;return;}"
         "if((i>=9)!==(prev>=9)){flush();start=i;prev=i;return;}"
         "if(i===prev+1){prev=i;return;}"
         "flush();start=i;prev=i;});"
         "flush();return out.join('、');}"
         "function current(){"
         "var p=[],t=twelve();"
         "for(var i=0;i<9;i++){"
         "var n=document.querySelector('input[name=pin'+i+']');"
         "p.push(n?parseInt(n.value,10):NaN);}"
         "p.push(fixed[0]);"
         "if(t){p.push(fixed[1],fixed[2]);}"
         "return p;}"
         "function render(){"
         "var p=current(),wake=[],allLow=[],block=[];"
         "for(var i=0;i<p.length;i++){"
         "var v=p[i];"
         "if(typeof v!=='number'||isNaN(v)||v<0||v>39||cap.indexOf(v)<0){block.push(i);}"
         // Only the classic ESP32 has the "all of them at once" tier (ext1
         // ALL_LOW). The C3 wakes on every single GPIO0-5, so its wake pins all
         // belong in the first list - never in "hold them together".
         "else if(multiWake&&wake.length){allLow.push(i);}"
         "else{wake.push(i);}}"
         "var text='可唤醒输入：'+(wake.length?join(wake):'无');"
         "if(allLow.length)text+='；需同时按住才唤醒：'+join(allLow);"
         "if(block.length)text+='；不可唤醒：'+join(block);"
         "el.textContent=text;}"
         "var s=document.querySelector(\"select[name=layout]\");"
         "if(s)s.onchange=render;"
         "for(var i=0;i<9;i++){"
         "var n=document.querySelector('input[name=pin'+i+']');"
         "if(n)n.addEventListener('input',render);}"
         "render();"
         "})();</script>");

  // WS-504: self-check poller. Inline on purpose - the portal stays a single
  // response with no external resource. Kept inside the marked <script> block
  // so host/test_portal_selfcheck.mjs can extract and exercise this exact code.
  // WS-606: this is the ONLY /keys/state poller. Its success/fail callbacks hand
  // `left` (and the fail count) to <script id='portal-clock'> via
  // window.__portalClockSync / __portalClockFail, so the countdown no longer
  // opens a second 400 ms poll against the single-client WebServer.
  h += F("<script id='selfcheck'>"
         "(function(){"
         "var seq=0,primed=false,fails=0,sawHttp=false,stop=false,hitTimer=null;"
         "var elLast=document.getElementById('chkLast'),elNote=document.getElementById('chkNote');"
         "function note(t){if(!elNote)return;elNote.textContent=t||'';elNote.hidden=!t;}"
         "function pinOf(i){var n=document.querySelector('input[name=pin'+i+']');"
         "return n?String(n.value).trim():'';}"
         "function nameOf(i){return i<9?'按键 '+(i+1):'第 '+(i+1)+' 键';}"
         "function gpioOf(i,g){var v=pinOf(i);return v===''?String(g):v;}"
         "function clearHit(){for(var i=0;i<9;i++){var r=document.getElementById('row'+i),"
         "t=document.getElementById('tag'+i);if(r)r.classList.remove('hit');if(t)t.textContent='';}}"
         "function onHit(i,g){var gv=gpioOf(i,g);"
         "if(elLast)elLast.textContent='最近触发：'+nameOf(i)+'（GPIO '+gv+'）';"
         "clearHit();"
         "if(i>=0&&i<9){var r=document.getElementById('row'+i),t=document.getElementById('tag'+i);"
         "if(r)r.classList.add('hit');if(t)t.textContent='已触发 · GPIO '+gv;}"
         "if(hitTimer)clearTimeout(hitTimer);hitTimer=setTimeout(clearHit,1500);}"
         "function later(ms){if(!stop)setTimeout(poll,ms);}"
         "function poll(){"
         "var opt={cache:'no-store'},ctrl=null,timer=null;"
         "if(typeof AbortController!=='undefined'){ctrl=new AbortController();opt.signal=ctrl.signal;"
         "timer=setTimeout(function(){ctrl.abort();},2000);}"
         "fetch('/keys/state',opt).then(function(r){"
         "if(timer)clearTimeout(timer);"
         "if(r.status===404){var e=new Error('unsupported');e.unsupported=1;throw e;}"
         "if(!r.ok){var e2=new Error('http');e2.http=1;throw e2;}"
         "var ct=(r.headers&&r.headers.get)?String(r.headers.get('content-type')||''):'';"
         "if(ct.indexOf('json')<0){var e3=new Error('unsupported');e3.unsupported=1;throw e3;}"
         "return r.json();"
         "}).then(function(s){"
         "fails=0;sawHttp=false;note('');"
         "if(typeof window!=='undefined'&&window.__portalClockSync)window.__portalClockSync(s?s.left:undefined);"
         "if(typeof window!=='undefined'&&window.__portalWifiSync)window.__portalWifiSync(s);"
         // WS-631: same single poll, one more consumer. The scan block only
         // redraws when the device's state/seq changes.
         "if(typeof window!=='undefined'&&window.__portalScanSync)window.__portalScanSync(s);"
         "if(!s||typeof s.seq!=='number')return;"
         "if(!primed||s.seq<seq){primed=true;seq=s.seq;return;}"
         "if(s.seq>seq){seq=s.seq;onHit(s.index,s.gpio);}"
         "}).catch(function(e){"
         "if(timer)clearTimeout(timer);"
         "if(e&&e.unsupported){stop=true;note('当前固件不支持按键自检');return;}"
         "if(e&&e.http)sawHttp=true;"
         "fails++;"
         "if(typeof window!=='undefined'&&window.__portalClockFail)window.__portalClockFail(fails,e);"
         "if(fails>=3)note(sawHttp?'设备忙，稍后自动重试':'配网已退出，请重新进入');"
         "}).then(function(){later(fails>=3?2000:400);});"
         "}"
         "poll();"
         "})();"
         "</script>");

  // WS-572: unsaved-state tracking across the two save forms. The page is one
  // response with no external resources, so this lives inline in a single
  // marked block that host/test_portal_dirty.mjs extracts and runs verbatim.
  //
  // Baseline = the values the device rendered into the page. Autofill and a
  // mobile browser restoring form values therefore stay clean: only a real
  // difference from what the firmware sent counts. No localStorage - the
  // portal is served from a per-device hotspot at the same 192.168.4.1, so a
  // draft key there would be shared by every deck configured from that phone.
  h += F("<script id='dirty'>(function(){"
         "var FIELDS={wifi:['ssid','pwd'],"
         "keys:['pin0','pin1','pin2','pin3','pin4','pin5','pin6','pin7','pin8',"
         "'layout','enc','encdir','sleep','sleeptime']};"
         "var LABEL={wifi:'WiFi',keys:'按键接线'};"
         "var LOST={wifi:'WiFi 名称 / 密码',keys:'按键接线 / 编码器模式 / 休眠设置'};"
         "var base={},busy={};"
         "function field(n){return document.querySelector('[name='+n+']');}"
         "function value(n){var e=field(n);if(!e)return '';"
         "if(e.type==='checkbox')return e.checked?'1':'';"
         "return String(e.value);}"
         // Only the named fields take part: the read-only 10-12 row of the
         // 12-key layout has no input at all, so it can never mark the form.
         "function snapshot(){var g,n,f;"
         "for(g in FIELDS){f=FIELDS[g];for(n=0;n<f.length;n++)base[f[n]]=value(f[n]);}}"
         "function changed(g){var f=FIELDS[g],i;"
         "for(i=0;i<f.length;i++){if(value(f[i])!==base[f[i]])return true;}"
         "return false;}"
         "function state(){return {wifi:changed('wifi'),keys:changed('keys')};}"
         "function joined(d){var out=[];"
         "if(d.wifi)out.push(LABEL.wifi);"
         "if(d.keys)out.push(LABEL.keys);"
         "return out.join(' / ');}"
         "function show(id,text){var e=document.getElementById(id);if(!e)return;"
         "e.textContent=text;e.hidden=!text;}"
         "function refresh(){var d=state(),n=joined(d);"
         "show('dirtyBar',n?'有未保存的修改：'+n:'');"
         "show('otherDirtyWifi',d.keys?LOST.keys+'尚未保存，保存 WiFi 会丢弃这些修改':'');"
         "show('otherDirtyKeys',d.wifi?LOST.wifi+'尚未保存，保存按键接线会丢弃这些修改':'');"
         "return d;}"
         // One-shot flag per form: a double tap must not stack two dialogs,
         // and a cancel clears it so the next tap asks again.
         "function ask(which){"
         "var d=refresh();"
         "if(which==='exit'){"
         "var g=joined(d);"
         "if(busy.exit)return true;"
         "if(!window.confirm('退出配网并重启？'+"
         "(g?'以下修改尚未保存，会丢失：'+g:'')))return false;"
         "busy.exit=true;return true;}"
         "var other=which==='wifi'?'keys':'wifi';"
         "if(!d[other])return true;"
         "if(busy[which])return true;"
         "if(!window.confirm(LOST[other]+'尚未保存，继续保存'+LABEL[which]+"
         "'会丢弃这些修改。仍要继续？')){busy[which]=false;return false;}"
         "busy[which]=true;return true;}"
         "function watch(f){if(!f||!f.addEventListener)return;"
         "f.addEventListener('input',refresh);f.addEventListener('change',refresh);}"
         "snapshot();"
         "watch(document.getElementById('fWifi'));"
         "watch(document.getElementById('fKeys'));"
         "refresh();"
         "window.portalDirty={wifi:function(){return ask('wifi');},"
         "keys:function(){return ask('keys');},"
         "leave:function(){return ask('exit');},"
         "refresh:refresh,state:state};"
         "})();</script>");

  // WS-602 / WS-606: 配网倒计时 + 「延长 5 分钟」。
  // 修复前这段脚本自己又开了一条 400 ms 的 /keys/state 轮询，和上面的
  // <script id='selfcheck'> 一起打同一台单客户端 WebServer：请求翻倍，两套失败
  // 计数还会互相矛盾（顶部说「已退出」、自检框可能说「设备忙」）。现只保留自检
  // 那一条轮询，由它在成功/失败回调里调用 window.__portalClockSync(s.left) /
  // window.__portalClockFail(fails,e)，本脚本只挂这两个钩子，不再自己 fetch。
  // 倒计时数字一律以设备返回的 left 为准：只在两次轮询之间用
  // lastLeft - 经过时间 递减，绝不累加；切后台回来会被下一次 left 覆盖。
  // 缺 left（旧页面/旧固件）时 #portalClock 保持隐藏，不显示 undefined。
  // host/test_portal_clock.mjs 同时抽取并运行 selfcheck + 本段真实脚本，确保单轮询
  // 集成与「改实现会变红」。
  h += F("<script id='portal-clock'>"
         "(function(){"
         "var CLOCK_MS=1000,FAIL_LIMIT=3,URGENT_S=60;"
         "var elClock=document.getElementById('portalClock'),"
         "elText=document.getElementById('clockText'),"
         "elBtn=document.getElementById('extendBtn'),"
         "elExpired=document.getElementById('portalExpired');"
         "if(!elClock||!elText)return;"
         "var lastLeft=null,lastSync=0,everLeft=false,capped=false;"
         "elClock.hidden=true;if(elExpired)elExpired.hidden=true;"
         "function now(){return (typeof performance!=='undefined'&&performance.now)"
         "?performance.now():Date.now();}"
         "function fmt(sec){sec=Math.max(0,Math.floor(sec));"
         "var m=Math.floor(sec/60),s=sec%60;return m+':'+(s<10?'0':'')+s;}"
         "function show(){"
         "if(lastLeft===null){elClock.hidden=true;return;}"
         "elClock.hidden=false;"
         "var left=Math.max(0,lastLeft-(now()-lastSync)/1000);"
         "var urgent=left<=URGENT_S;"
         "if(urgent)elClock.classList.add('urgent');else elClock.classList.remove('urgent');"
         "elText.textContent=(urgent?'即将关闭 · ':'')+'配网模式剩余 '+fmt(left)"
         "+' · 到时自动关闭热点';}"
         "function sync(left){"
         "if(elExpired)elExpired.hidden=true;"
         "if(typeof left!=='number'||!isFinite(left))return;"
         "lastLeft=left;lastSync=now();everLeft=true;show();}"
         // 设备 alive 的任何一次成功响应都喂进来：重连后顺手收起顶部超时红块。
         "window.__portalClockSync=function(left){sync(left);};"
         // 只有真正的网络失联才计入「疑似退网」；HTTP 5xx（设备忙）与旧固件 404
         // 不能让顶部红块和自检框各说一套。count 直接来自自检轮询的 fails（单一计数）。
         "window.__portalClockFail=function(count,e){"
         "if(e&&(e.http||e.unsupported))return;"
         "if(count>=FAIL_LIMIT&&everLeft&&elExpired){"
         "elExpired.textContent='配网已退出（5 分钟超时），热点已关闭。重新按住第 10 个输入上电可再次进入。';"
         "elExpired.hidden=false;}};"
         "function extend(){"
         "if(capped||!elBtn||elBtn.disabled)return;"
         "fetch('/extend',{method:'POST'}).then(function(r){"
         "if(!r.ok)throw new Error('http');return r.json();"
         "}).then(function(d){"
         "if(d&&typeof d.left==='number')sync(d.left);"
         "if(d&&d.capped){capped=true;elBtn.disabled=true;"
         "elBtn.textContent='已达单次配网上限，请退出后重新进入';}"
         "}).catch(function(){});}"
         "if(elBtn)elBtn.addEventListener('click',extend);"
         "setInterval(show,CLOCK_MS);"
         "})();</script>");

  // WS-610: WiFi status line auto-update + one-click retry. This script opens
  // NO new poll: <script id='selfcheck'> (the only /keys/state poller) hands
  // each parsed response to window.__portalWifiSync(s), and this code only
  // throttles the DOM write to 1 s (key highlight stays at 400 ms). A response
  // without wifiText is ignored so an old page keeps its server-rendered text.
  // Everything is written with textContent (the SSID inside wifiText is
  // already JSON-escaped by the firmware), never with innerHTML.
  // WS-614: the server judges fail at 25 s but throttles a repeat retry for
  // 30 s, so the retry button stays hidden until the server would accept the
  // click - no "visible but disabled" button in the 25-30 s gap.
  // host/test_portal_wifi_state.mjs extracts and runs this exact block against
  // a fake DOM / fetch sequence, so changing the production script turns the
  // assertions red.
  h += F("<script id='wifi-state'>"
         "(function(){"
         "var MIN_MS=1000,RETRY_DISABLE_MS=30000;"
         "var elState=document.getElementById('wifiState'),"
         "elBtn=document.getElementById('wifiRetryBtn');"
         "if(!elState)return;"
         "var ever=false,last=0,lastRetry=null;"
         "function now(){return (typeof performance!=='undefined'&&performance.now)"
         "?performance.now():Date.now();}"
         "function apply(s){"
         "if(!s||typeof s.wifiText!=='string')return;"
         "elState.textContent=s.wifiText;"
         "elState.classList.remove('wifi-connecting','wifi-ok','wifi-fail');"
         "if(s.wifi==='ok')elState.classList.add('wifi-ok');"
         "else if(s.wifi==='fail')elState.classList.add('wifi-fail');"
         "else elState.classList.add('wifi-connecting');"
         "if(elBtn){"
         "var cooled=(lastRetry===null)||(now()-lastRetry>=RETRY_DISABLE_MS);"
         "elBtn.hidden=!(s.wifi==='fail'&&cooled);"
         "}}"
         "window.__portalWifiSync=function(s){"
         "if(!s||typeof s.wifiText!=='string')return;"
         "var t=now();"
         "if(ever&&t-last<MIN_MS)return;"
         "ever=true;last=t;apply(s);};"
         "if(elBtn)elBtn.addEventListener('click',function(){"
         "if(elBtn.disabled)return;"
         "elBtn.disabled=true;lastRetry=now();"
         "elState.textContent='正在连接…';"
         "elState.classList.remove('wifi-ok','wifi-fail');"
         "elState.classList.add('wifi-connecting');"
         "fetch('/wifi/retry',{method:'POST'}).catch(function(){});"
         "setTimeout(function(){elBtn.disabled=false;},RETRY_DISABLE_MS);"
         "});"
         "})();</script>");
  // WS-631: scan block. It opens NO request of its own except the one POST the
  // user taps: results ride the existing 400 ms /keys/state poll (the
  // selfcheck script hands each parsed response to window.__portalScanSync),
  // so the single-client WebServer still has exactly one poller (WS-606).
  // Rows are built with createElement + textContent because an SSID is
  // attacker controlled (anyone can name an AP with HTML in it) - the list
  // never touches innerHTML. host/test_portal_scan.mjs extracts and runs this
  // exact block against a fake DOM, so changing it turns the assertions red.
  h += F("<script id='portal-scan'>"
         "(function(){"
         "var MAXNETS=8;"
         "var elBox=document.getElementById('wifiScanBox'),"
         "elBtn=document.getElementById('btnWifiScan'),"
         "elHint=document.getElementById('wifiScanHint'),"
         "elList=document.getElementById('wifiScanList'),"
         "elSsid=document.querySelector('input[name=ssid]');"
         "if(!elBox||!elBtn||!elList)return;"
         "var lastState='',lastSeq=-1,sel=-1,nets=[],connected=false,busy=false;"
         "function hint(t){if(elHint)elHint.textContent=t||'';}"
         "function setBtn(t,off){elBtn.textContent=t;elBtn.disabled=!!off;}"
         "function clearList(){elList.textContent='';elList.hidden=true;}"
         // Four bars for a strong signal down to one for a weak one: -67 dBm
         // is the usual "usable" line, -78 the edge where a save will fail.
         "function bars(r){var lv=r>=-55?4:(r>=-67?3:(r>=-78?2:1));"
         "return '▮▮▮▮'.slice(0,lv)+'▯▯▯▯'.slice(0,4-lv);}"
         "function cell(cls,txt){var s=document.createElement('span');"
         "s.className=cls;s.textContent=txt;return s;}"
         "function row(n,i){"
         "var li=document.createElement('li');"
         "li.className=(i===sel)?'sel':'';"
         "var name=cell('scanSsid',n.s);name.title=n.s;"
         "li.appendChild(cell('scanBars',bars(n.r)));"
         "li.appendChild(name);"
         "li.appendChild(cell('scanRssi',String(n.r)+' dBm'));"
         "li.appendChild(cell('scanLock',n.e?'加密':'开放'));"
         "li.addEventListener('click',function(){pick(n);});"
         "return li;}"
         // A tap only fills the SSID box: no submit, no password change, no
         // navigation. Assigning .value never fires input, so the unsaved bar
         // (WS-572) is refreshed explicitly.
         "function pick(n){"
         "if(elSsid)elSsid.value=n.s;"
         "sel=nets.indexOf(n);"
         "var kids=elList.children||[];"
         "for(var i=0;i<kids.length;i++){kids[i].className=(i===sel)?'sel':'';}"
         "hint('已填入「'+n.s+'」；密码填好后点「保存并连接」');"
         "if(window.portalDirty&&window.portalDirty.refresh)window.portalDirty.refresh();}"
         // The device already dedupes/sorts, but the page normalises too: it
         // drops nameless beacons, keeps the strongest row per name and shows
         // at most eight, so the list is right even if a device sends raw.
         "function normalise(list){"
         "var out=[],i,j;"
         "for(i=0;list&&i<list.length;i++){"
         "var it=list[i]||{},s=(typeof it.s==='string')?it.s:'',"
         "r=(typeof it.r==='number')?it.r:-999,e=it.e?1:0;"
         "if(!s)continue;"
         "var dup=-1;"
         "for(j=0;j<out.length;j++){if(out[j].s===s){dup=j;break;}}"
         "if(dup>=0){if(r>out[dup].r){out[dup].r=r;out[dup].e=e;}continue;}"
         "out.push({s:s,r:r,e:e});}"
         "out.sort(function(a,b){return b.r-a.r;});"
         "return out.slice(0,MAXNETS);}"
         "function render(){clearList();"
         "for(var i=0;i<nets.length;i++)elList.appendChild(row(nets[i],i));"
         "if(nets.length)elList.hidden=false;}"
         "function apply(st){"
         "busy=(st==='scanning');"
         "elBox.hidden=false;"
         "if(st==='scanning'){setBtn('扫描中…',true);"
         "hint('约 2–4 秒；扫描期间请勿离开页面');return;}"
         // Connected STA blocks a scan: AP+STA share one radio, so a scan can
         // stall the very link this page is being read over.
         "setBtn('扫描附近 WiFi',connected);"
         "if(st==='failed'){clearList();nets=[];sel=-1;"
         "hint('扫描失败，请再试一次');return;}"
         "if(st==='done'){"
         "if(!nets.length){clearList();"
         "hint('没有扫描到 2.4 GHz 网络。设备只支持 2.4 GHz；5 GHz-only 或隐藏网络请手动输入名称');"
         "return;}"
         "hint(connected?'已连接 WiFi，暂不可扫描；换网可点下方列表或直接手填名称':"
         "'共 '+nets.length+' 个网络，点一行填入名称');render();return;}"
         "clearList();nets=[];sel=-1;"
         "hint(connected?'已连接 WiFi，暂不可扫描；换网请直接手填名称':'');}"
         // Fed by the selfcheck poller. No scan object (old firmware) -> the
         // block stays hidden and the page is exactly today's page.
         "window.__portalScanSync=function(s){"
         "if(!s||!s.scan||typeof s.scan.state!=='string'){elBox.hidden=true;return;}"
         "var st=s.scan.state,seq=(typeof s.scan.seq==='number')?s.scan.seq:-1,"
         "conn=(s.wifi==='ok');"
         // Redraw only when something the block shows changed. A connect /
         // disconnect flips the button even though scan state and seq stand
         // still, so the link state is part of the comparison.
         "if(st===lastState&&seq===lastSeq&&conn===connected)return;"
         "connected=conn;"
         "if(st==='done'){if(seq!==lastSeq){nets=normalise(s.scan.nets);sel=-1;}}"
         "else{nets=[];}"
         "lastState=st;lastSeq=seq;"
         "apply(st);};"
         "elBtn.addEventListener('click',function(){"
         "if(busy||elBtn.disabled)return;"
         "busy=true;nets=[];sel=-1;clearList();"
         "setBtn('扫描中…',true);hint('正在扫描…');"
         "var done=false;"
         "function fail(msg){if(done)return;done=true;busy=false;"
         "setBtn('扫描附近 WiFi',connected);hint(msg);}"
         "fetch('/wifi/scan',{method:'POST'}).then(function(r){"
         "return r.json().then(function(d){return {ok:r.ok,d:d};},"
         "function(){return {ok:r.ok,d:null};});"
         "}).then(function(res){"
         "var d=(res&&res.d)||{};"
         "if(!res.ok||d.ok===false){"
         "if(d.error==='ota_busy')fail('升级中不可扫描');"
         "else if(d.error==='wifi_connected')fail('已连接 WiFi，暂不可扫描；换网请直接手填名称');"
         "else fail('扫描启动失败，请再试一次');"
         "return;}"
         "if(done)return;done=true;"
         "hint('约 2–4 秒；扫描期间请勿离开页面');"
         "}).catch(function(){fail('扫描启动失败，请再试一次');});"
         "});"
         "})();</script>");
  h += THEME_JS;
  h += F("</body></html>");
  return h;
}

static const char* otaUpdateErrorText(int code);  // defined below, used by the
                                                    // config-portal /update handler
static void otaDiagReadback(int code);           // defined below, used by both
                                                    // OTA paths (BLE + config portal)

static void setupProvisioning() {
  WiFi.mode(WIFI_AP_STA);
  // WS-631: a fresh portal session starts with no scan result; the page hides
  // its scan block until /keys/state carries one anyway, but dropping the last
  // session's list keeps the state honest.
  portalScanReset();
  WiFi.softAPConfig(IPAddress(192, 168, 4, 1), IPAddress(192, 168, 4, 1),
                    IPAddress(255, 255, 255, 0));
  WiFi.softAP(g_cfgApName.c_str(), NULL, 6, 4);
  String apIp = WiFi.softAPIP().toString();
  log_e("[cfg] AP '%s' up at http://%s", g_cfgApName.c_str(), apIp.c_str());

  String ssid, pwd;
  loadWifiCreds(ssid, pwd);
  // WS-614: portal open only OBSERVES the saved link. No 25 s fail clock runs
  // until the user actually presses save or retry, so a device that is merely
  // out of range stays "未连接" instead of turning red while the user reads.
  wifiAttemptReset(ssid, false);
  if (ssid.length()) {
    WiFi.begin(ssid.c_str(), pwd.c_str());
    applyTimezone();
    log_e("[cfg] joining saved WiFi '%s'", ssid.c_str());
  }

  cfgServer.on("/", HTTP_GET, []() {
    cfgServer.send(200, "text/html; charset=utf-8", cfgPage());
  });

  // --- WS-610: retry the saved WiFi without retyping the password ---------
  // POST-only (GET answers 405 and changes nothing), same shape as /extend.
  // A repeat call within 30 s is throttled and does NOT call WiFi.begin again.
  // No delay() here: /keys/state must stay responsive on the single-client
  // WebServer while the attempt runs in the background.
  cfgServer.on("/wifi/retry", HTTP_POST, []() {
    unsigned long now = millis();
    bool throttled = (g_lastWifiRetry != 0) &&
                     ((now - g_lastWifiRetry) < WIFI_RETRY_THROTTLE_MS);
    String j = "{\"ok\":true";
    if (throttled) {
      j += ",\"throttled\":true";
    } else {
      String ssid, pwd;
      loadWifiCreds(ssid, pwd);
      if (ssid.length()) WiFi.begin(ssid.c_str(), pwd.c_str());
      wifiAttemptReset(ssid, true);
      g_lastWifiRetry = now;   // re-arm the 30 s throttle after the reset
      log_e("[cfg] wifi retry -> '%s'", ssid.c_str());
    }
    j += "}";
    cfgServer.sendHeader("Cache-Control", "no-store");
    cfgServer.sendHeader("Connection", "close");
    cfgServer.send(200, "application/json", j);
  });
  cfgServer.on("/wifi/retry", HTTP_GET, []() {
    cfgServer.send(405, "text/plain", "Method Not Allowed");
  });

  // --- WS-631: scan the neighbourhood, no second poll on the page -------
  // POST-only (GET answers 405, same shape as /exit /extend /wifi/retry).
  // Nothing here waits for the radio: the async scan is armed and the page
  // learns the result from the /keys/state it already polls every 400 ms.
  // Two refusals:
  //   * OTA upload in flight -> 409 ota_busy (the flash write must not share
  //     the radio with a scan);
  //   * STA already connected -> 409 wifi_connected. AP+STA shares one radio,
  //     so a scan can stall (or drop) the very link the phone is browsing
  //     this page over. The button is disabled in that state too.
  // A repeat POST while scanning returns already=true and starts nothing.
  cfgServer.on("/wifi/scan", HTTP_POST, []() {
    String j;
    int code = 200;
    if (g_portalOtaActive) {
      code = 409;
      j = "{\"ok\":false,\"error\":\"ota_busy\"}";
    } else if (g_scanState == SCAN_SCANNING) {
      j = "{\"ok\":true,\"already\":true}";
    } else if (WiFi.status() == WL_CONNECTED) {
      code = 409;
      j = "{\"ok\":false,\"error\":\"wifi_connected\"}";
    } else {
      g_scanCount = 0;
      g_scanStart = millis();
      g_scanState = SCAN_SCANNING;
      // async=true (return immediately), show_hidden=false (a hidden network
      // has no name to put in #ssid anyway).
      WiFi.scanNetworks(true, false);
      j = "{\"ok\":true}";
      log_e("[cfg] wifi scan start");
    }
    cfgServer.sendHeader("Cache-Control", "no-store");
    cfgServer.sendHeader("Connection", "close");
    cfgServer.send(code, "application/json", j);
  });
  cfgServer.on("/wifi/scan", HTTP_GET, []() {
    cfgServer.send(405, "text/plain", "Method Not Allowed");
  });

  cfgServer.on("/save", HTTP_POST, []() {
    String ssid = cfgServer.arg("ssid");
    String pwd  = cfgServer.arg("pwd");
    ssid.trim();
    if (!ssid.length()) {
      cfgServer.send(400, "text/html; charset=utf-8",
                     "<meta charset='utf-8'><p>WiFi 名称不能为空。<a href='/'>返回</a></p>");
      return;
    }
    // WS-590: the page never carries the stored password, so an empty box
    // means "keep the one in NVS" for the same SSID. A different SSID with an
    // empty box is an open network and is stored as such. Resolve that here
    // explicitly: saveWifiCreds() writes whatever it is given, empty included.
    String oldSsid, oldPwd;
    loadWifiCreds(oldSsid, oldPwd);
    bool sameSsid = (ssid == oldSsid);
    if (!pwd.length() && sameSsid) {
      pwd = oldPwd;
    }
    saveWifiCreds(ssid, pwd);
    WiFi.disconnect(true, true);
    delay(100);
    WiFi.mode(WIFI_AP_STA);
    WiFi.begin(ssid.c_str(), pwd.c_str());
    wifiAttemptReset(ssid, true);   // WS-614: 25 s attempt clock starts at /save
    applyTimezone();
    cfgServer.send(200, "text/html; charset=utf-8",
                   "<meta charset='utf-8'><meta http-equiv='refresh' content='3;url=/'>"
                   "<p>已保存，正在连接 <b>" + htmlEsc(ssid) + "</b>…</p>");
  });
  cfgServer.on("/keys", HTTP_POST, []() {
    int pins[NUM_BUTTONS];
    KeysForm form;
    bool ok = true;

    // WS-499 / WS-408: the layout is only written when the form actually
    // carried a "layout" field. A page (or an old client) that omits it must
    // not silently fall back to the encoder layout.
    form.encOn = cfgServer.hasArg("layout")
                     ? (cfgServer.arg("layout").toInt() != 0)
                     : encOn;

    // WS-837: echo the direction flag; accept only exact "0"/"1". A bad value
    // keeps the stored value and only logs, matching CFG:ENCDIR. The 12-key
    // layout has no encoder, so encdir is ignored there entirely.
    form.encInverted = encInverted;
    bool encDirValid = false;
    if (form.encOn && cfgServer.hasArg("encdir")) {
      String v = cfgServer.arg("encdir");
      v.trim();
      if (v == "0" || v == "1") {
        form.encInverted = (v == "1");
        encDirValid = true;
      } else {
        log_e("[cfg] portal encdir REJECTED (bad=%s, keeping %d)",
              v.length() ? v.c_str() : "(empty)", encInverted ? 1 : 0);
      }
    }

    // Echo back what was submitted (including the encoder/sleep choices) so a
    // rejected save never loses the user's work.
    form.enc = cfgServer.hasArg("enc") ? cfgServer.arg("enc").toInt() : encMode;
    if (form.enc < 0 || form.enc > 4) form.enc = encMode;
    form.sleepEnabled = (cfgServer.arg("sleep") == "1");
    int mins = cfgServer.arg("sleeptime").toInt();
    if (mins < 1) mins = 5;
    form.sleepMs = (unsigned long)mins * 60000UL;

    // Validate against the layout being *submitted*, not the one running now:
    // choosing "12 键" and typing GPIO20 no longer trips the encoder rule.
    for (int i = 0; i < NUM_BUTTONS; i++) {
      form.pins[i] = cfgServer.arg("pin" + String(i));
      form.pins[i].trim();
      pins[i] = -1;
      if (!parsePinText(form.pins[i], pins[i])) {
        pins[i] = -1;
        form.bad[i] = true;
        form.errors.push_back("按键 " + String(i + 1) + " 必须填 0-39 的整数");
        ok = false;
        continue;
      }
      String why = pinRejectReason(i, pins[i], form.encOn);
      if (why.length()) {
        form.bad[i] = true;
        form.errors.push_back(why);
        ok = false;
      }
    }
    // Duplicate pins: one message per clashing pair, both rows marked.
    for (int i = 0; i < NUM_BUTTONS; i++) {
      if (form.bad[i]) continue;
      for (int j = i + 1; j < NUM_BUTTONS; j++) {
        if (form.bad[j] || pins[i] != pins[j]) continue;
        form.bad[i] = form.bad[j] = true;
        form.errors.push_back("按键 " + String(i + 1) + " 与按键 " + String(j + 1) +
                              " 都使用了 GPIO " + String(pins[i]));
        ok = false;
      }
    }

    if (ok && isValidPinSet(pins, form.encOn)) {
      for (int i = 0; i < NUM_BUTTONS; i++) buttonPins[i] = pins[i];
      if (form.encOn != encOn) {
        encOn = form.encOn;
        encoderTimerSetEnabled(encOn);
        log_e("[cfg] portal layout -> %s", encOn ? "encoder" : "12key");
      }
      applyButtonPins();
      // Only touch encMode when the form actually carried it: a field the page
      // did not submit must not silently reset the mode to "0 音量" (WS-408).
      if (cfgServer.hasArg("enc")) {
        encMode = cfgServer.arg("enc").toInt();
        if (encMode < 0 || encMode > 4) encMode = 0;
      }
      sleepEnabled = form.sleepEnabled;
      sleepTimeoutMs = form.sleepMs;
      if (encDirValid) encInverted = form.encInverted;
      saveConfig();
      cfgServer.send(200, "text/html; charset=utf-8",
                     "<meta charset='utf-8'><meta http-equiv='refresh' content='1;url=/'>"
                     "<p>已保存。</p>");
    } else {
      cfgServer.send(400, "text/html; charset=utf-8", cfgPage(&form));
    }
  });

  // --- WS-551: leave the portal from the phone ---------------------------
  // POST only. A browser prefetch or a pasted link must never reset the deck,
  // so GET answers 405 and arms nothing. The 200 goes out first;
  // the restart is deferred to loop() (g_portalExitAt) so the phone sees the
  // result page instead of a dropped connection.
  cfgServer.on("/exit", HTTP_POST, []() {
    cfgServer.send(200, "text/html; charset=utf-8",
                   "<meta charset='utf-8'>"
                   "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                   "<p>正在退出配网，热点将在几秒内关闭；设备重启后自动恢复蓝牙。</p>");
    g_portalExitAt = millis() + PORTAL_EXIT_MS;
    log_e("[cfg] exit requested via portal");
  });
  cfgServer.on("/exit", HTTP_GET, []() {
    cfgServer.send(405, "text/plain", "Method Not Allowed");
  });

  // --- WS-504: read-only self-check feed for the portal page ---
  // Registered only while the portal runs, so in normal (BLE) mode the path is
  // not routed at all. The page polls it every 400 ms; Connection: close keeps
  // the single-client WebServer from parking the next poll behind a keep-alive
  // socket. JSON only - no CFG:/CMD: traffic, no NVS write, no HID.
  cfgServer.on("/keys/state", HTTP_GET, []() {
    // WS-602: remaining whole seconds of this portal session. Derived from the
    // absolute deadline, clamped at 0; the page only decrements between polls
    // and is overwritten by the next value (no client-side accumulation).
    unsigned long now = millis();
    unsigned long left = (now >= g_configDeadline) ? 0UL
                                                   : (g_configDeadline - now) / 1000UL;
    String j = "{\"seq\":" + String((unsigned long)g_recentInput.seq) +
               ",\"index\":" + String(g_recentInput.index) +
               ",\"gpio\":" + String(g_recentInput.gpio) +
               ",\"left\":" + String(left);
    // WS-610: APPEND the WiFi attempt fields after left (WS-602 fields keep
    // their names/order). Computed fresh from device state, never blocks.
    WifiAttempt w = wifiAttemptSnapshot();
    j += ",\"wifi\":\"" + String(w.wifi) + "\"" +
         ",\"ssid\":\"" + jsonEsc(w.ssid) + "\"" +
         ",\"ip\":\"" + jsonEsc(w.ip) + "\"" +
         ",\"elapsed\":" + String(w.elapsed) +
         ",\"wifiText\":\"" + jsonEsc(w.wifiText) + "\"";
    // WS-631: APPEND the scan snapshot (WS-602 / WS-610 fields keep their
    // names and order). Filled by loop(), so this handler only copies RAM.
    j += ",\"scan\":{\"state\":\"" + String(scanStateName()) +
         "\",\"seq\":" + String(g_scanSeq) + ",\"nets\":[";
    for (int i = 0; i < g_scanCount; i++) {
      if (i) j += ",";
      j += "{\"s\":\"" + jsonEsc(g_scanNets[i].ssid) +
           "\",\"r\":" + String(g_scanNets[i].rssi) +
           ",\"e\":" + String(g_scanNets[i].enc ? 1 : 0) + "}";
    }
    j += "]}";
    j += "}";
    cfgServer.sendHeader("Cache-Control", "no-store");
    cfgServer.sendHeader("Connection", "close");
    cfgServer.send(200, "application/json", j);
  });

  // --- WS-602: extend this portal session by 5 minutes -------------------
  // POST only (GET answers 405 and changes nothing), same shape as /exit.
  // The deadline can never pass "entered + 30 min"; once there, capped=true
  // and left stops growing. The returned left re-syncs the page countdown
  // without a reload, so unsaved SSID / pin / OTA inputs are preserved.
  cfgServer.on("/extend", HTTP_POST, []() {
    unsigned long cap = g_configModeStart + 30UL * 60UL * 1000UL;
    unsigned long newDeadline = g_configDeadline + CONFIG_MODE_MS;
    bool capped = false;
    if (newDeadline > cap) { newDeadline = cap; capped = true; }
    g_configDeadline = newDeadline;
    unsigned long now = millis();
    unsigned long left = (now >= g_configDeadline) ? 0UL
                                                   : (g_configDeadline - now) / 1000UL;
    String j = "{\"left\":" + String(left) +
               ",\"capped\":" + String(capped ? "true" : "false") + "}";
    cfgServer.sendHeader("Cache-Control", "no-store");
    cfgServer.sendHeader("Connection", "close");
    cfgServer.send(200, "application/json", j);
    log_e("[cfg] extend left=%lu capped=%d", left, capped ? 1 : 0);
  });
  cfgServer.on("/extend", HTTP_GET, []() {
    cfgServer.send(405, "text/plain", "Method Not Allowed");
  });

  // --- OTA (config mode only) ---
  // WS-519: the page now shows upload progress and the device-side result.
  // Everything stays inline (one response, no external resource) and the form
  // plus POST body contract is unchanged, so a browser without JS sees exactly
  // the old page. host/test_portal_ota_progress.mjs extracts and runs the
  // script below verbatim, so keep it inside the marked <script> block.
  cfgServer.on("/update", HTTP_GET, []() {
    // WS-804: the OTA page gets the same inline theme blocks as cfgPage().
    // Built as a String so the shared constants can be appended; the rendered
    // bytes are otherwise unchanged.
    String page = F("<!DOCTYPE html><html><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>BindDeckLite OTA</title>");
    page += THEME_BOOT;
    page += F("<style>*{box-sizing:border-box}"
        "body{font-family:sans-serif;max-width:440px;margin:24px auto;padding:0 16px}"
        "h2{font-size:20px;margin:0 0 12px}"
        "input[type=file]{width:100%;padding:6px;border:1px solid #dadce0;border-radius:6px}"
        "button{font:inherit}"
        "#otaGo{width:100%;margin:10px 0 0;padding:10px 16px;border:0;border-radius:6px;"
        "background:#1a73e8;color:#fff;font-size:16px}"
        "#otaGo:disabled{background:#dadce0;color:#80868b}"
        ".meta{font-size:13px;color:#5f6368;margin:6px 0 0;word-break:break-all}"
        ".steps{display:flex;gap:4px;margin:0 0 14px;padding:0;list-style:none}"
        ".steps li{flex:1 1 0;min-width:0;font-size:11px;line-height:1.35;color:#5f6368;"
        "background:#f1f3f4;border-radius:6px;padding:6px 3px;text-align:center}"
        ".steps li.on{background:#e8f0fe;color:#174ea6;font-weight:700}"
        ".track{height:10px;background:#e8eaed;border-radius:5px;overflow:hidden;margin:14px 0 6px}"
        ".fill{height:100%;width:0;background:#1a73e8;border-radius:5px;transition:width .2s}"
        ".fill.indet{width:100%;background:repeating-linear-gradient(90deg,"
        "#1a73e8 0 12px,#8ab4f8 12px 24px)}"
        ".stat{font-size:13px;color:#3c4043;word-break:break-word}"
        ".note{font-size:12px;color:#8a6d3b;margin:6px 0 0}"
        ".card{border-radius:8px;padding:12px;margin:14px 0 0;border:1px solid}"
        ".card.ok{background:#e6f4ea;border-color:#188038;color:#0d652d}"
        ".card.bad{background:#fce8e6;border-color:#c5221f;color:#8c1d18}"
        ".card.warn{background:#fef7e0;border-color:#b06000;color:#7a4f01}"
        ".card .title{font-weight:700;font-size:16px;margin:0 0 6px}"
        ".card .line{font-size:13px;margin:2px 0;word-break:break-word}"
        ".card .code{font-family:monospace;font-size:12px;margin:6px 0 0;word-break:break-all}"
        ".card button,.card .back{display:block;width:100%;margin:10px 0 0;padding:10px;"
        "border-radius:6px;text-align:center;font-size:15px;text-decoration:none}"
        ".card button{background:#1a73e8;color:#fff;border:0}"
        ".card .back{background:#fff;color:#1a73e8;border:1px solid #1a73e8}"
        ".foot{font-size:13px;margin:18px 0 0}"
        // WS-804: OTA-page dark overrides only; shared variables / body /
        // links / switch button live in the THEME_* constants. Colours only.
        "[data-theme=dark] input[type=file]{background:var(--card);"
        "border-color:var(--line);color:var(--text)}"
        "[data-theme=dark] .meta{color:var(--muted)}"
        "[data-theme=dark] .stat{color:var(--text)}"
        "[data-theme=dark] .note{color:#f5d08a}"
        "[data-theme=dark] .steps li{background:#1a2030;color:var(--muted)}"
        "[data-theme=dark] .steps li.on{background:#1b2b45;color:#8ab4f8}"
        "[data-theme=dark] .track{background:#242c3d}"
        "[data-theme=dark] #otaGo:disabled{background:#2a3140;color:#6b7485}"
        "[data-theme=dark] .card.ok{background:#10291b;border-color:var(--ok);"
        "color:#9be7b4}"
        "[data-theme=dark] .card.bad{background:#3a1a18;border-color:var(--danger);"
        "color:#ffb4ab}"
        "[data-theme=dark] .card.warn{background:#33290f;border-color:#b06000;"
        "color:#f5d08a}"
        "[data-theme=dark] .card .back{background:transparent;color:var(--accent);"
        "border-color:var(--accent)}");
    page += THEME_VARS;
    page += THEME_COMMON;
    page += THEME_BTN_CSS;
    page += F("</style></head><body>");
    page += THEME_BTN_HTML;
    page += F("<h2>固件 OTA 升级</h2>"
        "<ol class='steps' id='otaSteps'>"
        "<li id='st1' class='on'>1 选择固件</li><li id='st2'>2 上传</li>"
        "<li id='st3'>3 写入与校验</li><li id='st4'>4 结果</li></ol>"
        "<p>请选择 <b>app-only</b> 固件（<code>update_apponly_*.bin</code>），"
        "不要上传 merged 整片包（OTA 校验会失败）。</p>"
        "<form method='POST' action='/update' enctype='multipart/form-data' id='otaForm'>"
        "<input type='file' name='firmware' id='fw' accept='.bin' required>"
        "<div class='meta' id='fwMeta' hidden></div>"
        "<button id='otaGo' type='submit'>开始升级</button></form>"
        // WS-522 N2: this line is plain HTML on purpose — it must stay visible
        // when JS never runs, i.e. outside the hidden #otaProg block.
        "<p class='note'>升级中请勿断电，完成后自动重启并回到蓝牙模式。</p>"
        "<div id='otaProg' hidden>"
        "<div class='track'><div class='fill' id='otaBar'></div></div>"
        "<div class='stat' id='otaStat' aria-live='polite'></div>"
        "<p class='note'>升级期间不要关闭页面、不要断热点、不要拔电。</p></div>"
        "<div class='card' id='otaResult' hidden>"
        "<div class='title' id='otaTitle' aria-live='polite'></div>"
        "<div class='line' id='otaLine1'></div><div class='line' id='otaLine2'></div>"
        "<div class='code' id='otaCode'></div>"
        "<button id='otaRetry' type='button'>重新选择固件</button>"
        "<a class='back' href='/'>返回配置页</a></div>"
        "<p class='foot'><a href='/'>返回</a></p>"
        // WS-519 page script. Inline on purpose: the portal stays a single
        // response with no external resource. The browser sends FormData
        // itself (no FileReader), so a 3.8 MB image never lands in JS memory.
        "<script id='ota-progress'>"
        "(function(){"
        "var form=document.getElementById('otaForm'),fw=document.getElementById('fw'),"
        "go=document.getElementById('otaGo'),meta=document.getElementById('fwMeta'),"
        "prog=document.getElementById('otaProg'),bar=document.getElementById('otaBar'),"
        "stat=document.getElementById('otaStat'),res=document.getElementById('otaResult'),"
        "rt=document.getElementById('otaTitle'),rl=document.getElementById('otaLine1'),"
        "rl2=document.getElementById('otaLine2'),rc=document.getElementById('otaCode'),"
        "retry=document.getElementById('otaRetry'),"
        "stageIds=['st1','st2','st3','st4'];"
        "var waitTimer=null,waited=0,busy=false;"
        // code -> 中文原因。Covers every short code otaUpdateErrorText() returns
        // plus the ones the portal gate / verified-write path can produce.
        "var REASONS={write_error:'固件写入失败',"
        "read_error:'固件写入后回读不一致',no_space:'目标分区空间不足',"
        "magic_byte:'文件不是有效的固件镜像',no_partition:'目标分区不存在',"
        "flash_too_small:'目标分区放不下，可能是把 merged 整片包当成 app-only 传了',"
        "erase_error:'分区擦除失败',erase_failed:'分区擦除失败（写入后重擦重写未成功）',"
        "write_failed:'写入失败',"
        "write_not_verified:'写入后回读校验不通过',"
        "flash_not_written:'写入的字节没有落到分区',bad_size:'固件体积不合法',"
        "stream:'上传数据流中断',md5:'MD5 校验失败',"
        "activate:'新固件无法激活（镜像校验失败）',bad_argument:'参数不合法',"
        "abort:'升级被中止',decrypt:'固件解密失败'};"
        "function mb(n){n=n||0;return (n/1048576).toFixed(1);}"
        "function stage(n){for(var i=0;i<stageIds.length;i++){"
        "var e=document.getElementById(stageIds[i]);if(!e)continue;"
        "if(i+1<=n)e.classList.add('on');else e.classList.remove('on');}}"
        "function stopWait(){if(waitTimer){clearInterval(waitTimer);waitTimer=null;}}"
        "function reason(c){return (c&&REASONS[c])?REASONS[c]:'未知原因（'+(c||'unknown')+'）';}"
        "function show(kind,title,l1,l2,code){stopWait();busy=false;prog.hidden=true;"
        "res.hidden=false;res.classList.remove('ok');res.classList.remove('bad');"
        "res.classList.remove('warn');res.classList.add(kind);"
        "rt.textContent=title;rl.textContent=l1||'';rl2.textContent=l2||'';"
        "rc.textContent=code||'';stage(4);}"
        "function reset(){stopWait();busy=false;fw.value='';fw.disabled=false;"
        "go.disabled=true;go.textContent='开始升级';meta.hidden=true;meta.textContent='';"
        "prog.hidden=true;bar.style.width='0%';bar.classList.remove('indet');"
        "stat.textContent='';res.hidden=true;res.classList.remove('ok');"
        "res.classList.remove('bad');res.classList.remove('warn');"
        "rt.textContent='';rl.textContent='';rl2.textContent='';rc.textContent='';"
        "stage(1);}"
        "function syncFile(){var f=(fw.files&&fw.files.length)?fw.files[0]:null;"
        "if(!f){meta.hidden=true;meta.textContent='';go.disabled=true;return;}"
        "meta.hidden=false;meta.textContent=f.name+' · '+mb(f.size)+' MB';"
        "go.disabled=false;}"
        "function fromBody(txt){var m=/([a-z]+_[a-z_]+)/.exec(txt||'');"
        "var c=m?m[1]:'';"
        "if((txt||'').indexOf('升级完成')>=0){"
        "show('ok','升级完成，设备正在重启',"
        "'约 10 秒；热点会消失，设备随后回到蓝牙模式。','判定来源：响应正文','');return;}"
        "show('bad','升级失败，设备重启中',reason(c),'判定来源：响应正文',"
        "c?('错误码：'+c):'');}"
        "function lost(){show('warn','结果未知',"
        "'上传已完成，但没收到设备的结果——设备可能正在重启。',"
        "'1) 等约 10 秒，重新连接热点后打开 http://192.168.4.1，看设备是否已是新固件；"
        "2) 若仍是旧固件，重新选择固件再试一次。','');}"
        "fw.addEventListener('change',syncFile);"
        "retry.addEventListener('click',reset);"
        "form.addEventListener('submit',function(ev){"
        "ev.preventDefault();"
        // WS-522 N3: the controls below get disabled, but a second submit can
        // still arrive (Enter in a text field, programmatic submit). Drop it.
        "if(busy)return;"
        "var f=(fw.files&&fw.files.length)?fw.files[0]:null;if(!f)return;"
        // WS-522 M1: build the body BEFORE disabling the controls. A disabled
        // control is not a successful control, so new FormData(form) after
        // fw.disabled=true yields an empty body: the device sees no file, never
        // runs UPLOAD_FILE_START, still reports success and restarts having
        // written 0 bytes.
        "var fd=new FormData(form);"
        "var xhr=new XMLHttpRequest(),wrote=false;"
        "busy=true;fw.disabled=true;go.disabled=true;go.textContent='升级中…';"
        "prog.hidden=false;res.hidden=true;waited=0;"
        "bar.style.width='0%';bar.classList.remove('indet');stage(2);"
        "stat.textContent='已传 0.0 / '+mb(f.size)+' MB · 0%';"
        "xhr.timeout=180000;"
        "xhr.upload.onprogress=function(e){"
        "if(!e||!e.lengthComputable||!e.total)return;"
        "var pct=Math.floor(e.loaded*100/e.total);if(pct>100)pct=100;"
        "bar.style.width=pct+'%';"
        "stat.textContent='已传 '+mb(e.loaded)+' / '+mb(e.total)+' MB · '+pct+'%';};"
        // Upload reaching 100% only means the socket swallowed the bytes;
        // Update.end() and the read-back still run on the device.
        "xhr.upload.onload=function(){"
        "if(wrote)return;wrote=true;stage(3);bar.classList.add('indet');"
        // WS-522 N1: without lengthComputable the inline width is still 0%,
        // and an inline width beats .fill.indet{width:100%}. Lift it explicitly
        // or the bar looks frozen at zero all through the write phase.
        "bar.style.width='100%';"
        "function tick(){stat.textContent='设备正在写入与校验，约 10–60 秒，"
        "请勿断电 · 已等待 '+waited+' 秒';}"
        "tick();stopWait();"
        "waitTimer=setInterval(function(){waited++;tick();},1000);};"
        "function finish(){var r=null,c=null,nr=null;"
        "try{r=xhr.getResponseHeader('X-Ota-Result');"
        "c=xhr.getResponseHeader('X-Ota-Code');"
        "nr=xhr.getResponseHeader('X-Ota-Restart');}catch(e){r=null;c=null;nr=null;}"
        "if(r==='ok'){show('ok','升级完成，设备正在重启',"
        "'约 10 秒；热点会消失，设备随后回到蓝牙模式。','','');return;}"
        // WS-522 S1: the gate branch (flash_too_small / no_partition) returns
        // without restarting, so X-Ota-Restart: no means the device is still
        // in the portal.
        "if(r==='failed'){"
        "if(nr==='no'){show('bad','升级失败',reason(c),"
        "'设备仍在配网模式，可直接重新选择固件。',c?('错误码：'+c):'');return;}"
        "show('bad','升级失败，设备重启中',reason(c),'',c?('错误码：'+c):'');return;}"
        "fromBody(xhr.responseText);}"
        "xhr.onload=function(){finish();};"
        "xhr.onerror=lost;xhr.ontimeout=lost;xhr.onabort=lost;"
        "xhr.open('POST','/update');"
        "xhr.send(fd);"
        "});"
        "if(typeof window!=='undefined'&&window.addEventListener){"
        "window.addEventListener('beforeunload',function(e){"
        "if(!busy)return;e.preventDefault();e.returnValue='';});}"
        "syncFile();stage(1);"
        "})();"
        // Same switch script as the config page (shared constant).
        "</script>");
    page += THEME_JS;
    page += F("</body></html>");
    cfgServer.send(200, "text/html; charset=utf-8", page);

  });
  cfgServer.on("/update", HTTP_POST,
    []() {
      // WS-631: the upload is over (finished, refused or aborted) - scanning
      // is allowed again. Set before the branches below, because the gate
      // refusal returns from here without ever seeing UPLOAD_FILE_END.
      g_portalOtaActive = false;
      String msg = F("<meta charset='utf-8'><p>升级");
      if (g_portalOtaError) {
        // WS-420: the gate refused the slot before anything was written. Say
        // so and stay in the portal — reporting "完成" would be a lie.
        msg += F("未开始：");
        msg += g_portalOtaError;
        msg += F("</p><p><a href='/update'>返回</a></p>");
        // WS-519: result headers must be queued before send(). The body above
        // is untouched so a non-JS client sees the page it always did.
        cfgServer.sendHeader("X-Ota-Result", "failed");
        cfgServer.sendHeader("X-Ota-Code", g_portalOtaError);
        // WS-522 S1: this branch returns without ESP.restart(), so the device
        // stays reachable in the portal. Tell the page not to claim a restart.
        cfgServer.sendHeader("X-Ota-Restart", "no");
        g_portalOtaError = nullptr;
        g_portalOtaCode = nullptr;
        cfgServer.send(200, "text/html; charset=utf-8", msg);
        return;
      }
      const bool ok = !Update.hasError();
      msg += ok ? F("完成") : F("失败");
      msg += F("，设备重启中…</p>");
      cfgServer.sendHeader("X-Ota-Result", ok ? "ok" : "failed");
      if (!ok && g_portalOtaCode) cfgServer.sendHeader("X-Ota-Code", g_portalOtaCode);
      g_portalOtaCode = nullptr;
      cfgServer.send(200, "text/html; charset=utf-8", msg);
      delay(500);
      ESP.restart();
    },
    []() {
      HTTPUpload& up = cfgServer.upload();
      if (up.status == UPLOAD_FILE_START) {
        g_otaProgress = 0;
        g_portalOtaActive = true;   // WS-631: /wifi/scan now answers 409
        g_portalOtaError = nullptr;
        g_portalOtaCode = nullptr;
        // WS-425: the read-back gate below needs a per-session byte count.
        // Without this reset a second portal OTA in the same power cycle
        // inherits the previous run's bytes and trips the gate early.
        g_otaReceived = 0;
        otaResetSkip();
        otaWriteReset();   // WS-433: per-session block/verify bookkeeping
        log_e("[ota] start: %s", up.filename.c_str());
        // WS-420: same capacity/write-protect gate as the BLE channel. The
        // upload length is not known yet (Update uses UPDATE_SIZE_UNKNOWN), so
        // the gate checks that the whole target slot is addressable.
        const char* gate = "ok";
        if (!otaFlashPrepare(esp_ota_get_next_update_partition(NULL), 0, &gate)) {
          log_e("[ota] portal gate refused: %s", gate);
          g_portalOtaError = gate;
          return;
        }
        if (!Update.begin(UPDATE_SIZE_UNKNOWN)) {
          g_portalOtaCode = otaUpdateErrorText(Update.getError());
          log_e("[ota] Update.begin failed");
        }
      } else if (up.status == UPLOAD_FILE_WRITE) {
        if (g_portalOtaError) return;   // never write an ungated slot
        if (up.totalSize > 0) g_otaProgress = (int)(up.currentSize * 100 / up.totalSize);
        // up.buf holds the chunk just received; the first one starts the image.
        otaCaptureSkip(up.buf, up.currentSize);
        // WS-433: verified write. Every 4 KB block is read back and, when the
        // slot did not keep it, erased and reprogrammed page by page first.
        const char* wErr = otaWrite(up.buf, up.currentSize);
        if (wErr) log_e("[ota] portal write: %s", wErr);
        // Same fail-fast read-back as the BLE path (WS-420).
        // up.currentSize is this chunk only, so accumulate (WS-425).
        g_otaReceived += up.currentSize;
        if (wErr) {
          log_e("[ota] portal: written bytes are not on the slot, aborting");
          g_portalOtaError = wErr;
          Update.abort();
        } else if (!otaVerifyFirstBlock()) {
          log_e("[ota] portal: written bytes are not on the slot, aborting");
          g_portalOtaError = "flash_not_written";
          Update.abort();
        }
      } else if (up.status == UPLOAD_FILE_END) {
        g_otaProgress = 100;
        // WS-433: flush the trailing partial block and read back whatever it
        // put on the slot. Bytes still buffered inside Update are covered by
        // end(true), whose esp_image_verify walks the whole image.
        const char* fErr = g_portalOtaError ? g_portalOtaError : otaWriteFinish();
        if (fErr) {
          // No end(): the slot keeps whatever it has, the upload is reported
          // as not started and the deck stays on the running firmware.
          g_portalOtaError = fErr;
          log_e("[ota] portal: not committing (%s)", fErr);
        } else if (Update.end(true)) {
          log_e("[ota] done, %u bytes", up.totalSize);
        } else {
          // Same end_failed:<detail>(code) detail as the BLE path so the
          // config-portal channel is diagnosable from CDC logs too.
          int code = Update.getError();
          const char* detail = otaUpdateErrorText(code);
          // WS-519: this is the one failure the page could never explain -
          // capture the code so the POST can send it as X-Ota-Code.
          g_portalOtaCode = detail;
          otaDiagReadback(code);
          log_e("[ota] Update.end failed (end_failed:%s(%d))", detail, code);
        }
      } else if (up.status == UPLOAD_FILE_ABORTED) {
        // WS-635: a multipart body cut short (page closed, cancel pressed,
        // phone lost the AP) never reaches the request handler above -
        // WebServer's _parseFormUploadAborted() answers false, so
        // _handleRequest() and this route's final handler are skipped. That
        // left g_portalOtaActive stuck at true and /wifi/scan answering 409
        // ota_busy for the rest of the portal session. Release it here.
        g_portalOtaActive = false;
        // The aborted session still owns Update's slot bookkeeping: without
        // this abort a retry in the same portal session is refused by
        // Update.begin() ("already running") and reported as a failed upgrade.
        if (Update.isRunning()) Update.abort();
        log_e("[ota] portal upload aborted after %u bytes", g_otaReceived);
      }
    });
  cfgServer.onNotFound([]() {
    cfgServer.sendHeader("Location", "/", true);
    cfgServer.send(302, "text/plain", "");
  });
  cfgServer.begin();
}

static void processCommand(String data);

static void loopWiFi() {
  if (WiFi.status() != WL_CONNECTED) return;
  static bool udpStarted = false;
  if (!udpStarted) { udp.begin(4210); udpStarted = true; }

  int size = udp.parsePacket();
  if (!size) return;
  pcIP = udp.remoteIP();
  pcIpSet = true;
  char buf[255];
  int len = udp.read(buf, 255);
  if (len > 0) {
    buf[len] = 0;
    String data(buf);
    data.trim();
    if (data.length()) processCommand(data);
  }
}

// === OTA helpers ==========================================================
// Clear every OTA flag without touching the Update partition. Safe to call
// when no session is active.
static void otaResetState() {
  g_otaMode = false;
  g_otaTotal = 0;
  g_otaReceived = 0;
  g_otaAcked = 0;
  g_otaHdrLen = 0;
  g_otaHdrOk = false;
  g_otaPart = nullptr;
  g_otaFirstBlockChecked = false;
  otaResetSkip();
  otaWriteReset();   // WS-433
  if (g_otaShaActive) {
    mbedtls_sha256_free(&g_otaSha);
    g_otaShaActive = false;
  }
  bleConfig.setOtaMode(false);
}

// Abort the running session: drop the partial image so the boot partition is
// untouched and the old firmware still boots. Replies ACK:OTA:ERROR:<reason>
// when a reason is given ("" = silent, e.g. the link just disappeared).
static void otaAbort(const char* reason) {
  if (!g_otaMode) return;
  Update.abort();
  log_e("[ota] aborted: %s (%lu/%lu bytes)", reason ? reason : "link lost",
        (unsigned long)g_otaReceived, (unsigned long)g_otaTotal);
  if (reason && *reason) sendToHost(String("ACK:OTA:ERROR:") + reason);
  otaResetState();
}

// Map Update.getError() codes to a short, stable reason token. The host shows
// this verbatim after the `end_failed:` prefix so the user can tell a
// truncated/corrupt image from a flash write failure.
//
// The numeric codes are the UPDATE_ERROR_* macros from <Update.h> (Arduino
// core 3.3.x / ESP-IDF 5.5.5). Switching on the macros instead of bare literals
// keeps the mapping from drifting when the library renumbers its errors:
//   6=STREAM 7=MD5 8=MAGIC_BYTE 9=ACTIVATE 10=NO_PARTITION 11=BAD_ARGUMENT
//   12=ABORT 13=DECRYPT (+14 SIGN / 15 SHA256 / 16 SHA512 on newer cores).
// On this device Update::end() only exercises _enablePartition /
// _partitionIsBootable (READ=3) and esp_ota_set_boot_partition, whose internal
// esp_image_verify fails with ACTIVATE=9, so the only codes a user can actually
// see here are 3 (read-back mismatch) and 9 (image verification / activation).
static const char* otaUpdateErrorText(int code) {
  switch (code) {
    case UPDATE_ERROR_WRITE:        return "write_error";
    case UPDATE_ERROR_ERASE:        return "erase_error";
    case UPDATE_ERROR_READ:         return "read_error";
    case UPDATE_ERROR_SPACE:        return "no_space";
    case UPDATE_ERROR_SIZE:         return "bad_size";
    case UPDATE_ERROR_STREAM:       return "stream";
    case UPDATE_ERROR_MD5:          return "md5";
    case UPDATE_ERROR_MAGIC_BYTE:   return "magic_byte";
    case UPDATE_ERROR_ACTIVATE:     return "activate";
    case UPDATE_ERROR_NO_PARTITION: return "no_partition";
    case UPDATE_ERROR_BAD_ARGUMENT: return "bad_argument";
    case UPDATE_ERROR_ABORT:        return "abort";
    case UPDATE_ERROR_DECRYPT:      return "decrypt";
    default: return "unknown";
  }
}

// === OTA read-back diagnosis (WS-378) =====================================
// Update::end() ends in _verifyEnd() (Updater.cpp:784-789):
//     if (!_enablePartition(_partition) || !_partitionIsBootable(_partition))
//         _abort(UPDATE_ERROR_READ);
// with
//     _enablePartition()    = ESP.partitionWrite(slot, 0, header16, 16)
//     _partitionIsBootable()= ESP.partitionRead(slot, 0, buf, 16) && buf[0]==0xE9
// Both failures collapse into UPDATE_ERROR_READ (3), so the host only ever
// sees "read_error" and cannot tell a dead write channel from a dead read
// channel. This probe repeats the same two calls on the *target* slot only
// and reports which one broke:
//
//   write_failed  - the 16-byte write to offset 0 was rejected
//   read_failed   - the 16-byte read from offset 0 was rejected
//   read_mismatch - the read worked but byte 0 is not the 0xE9 magic
//   readback_ok   - write and read-back agree, the channel itself is fine
//
// The target is esp_ota_get_next_update_partition(NULL) - the same call
// Update::begin() makes (Updater.cpp:264) - so the probe hits the very slot
// the updater was writing to. The running image is never touched: the target
// is compared against the running partition and the probe is skipped when
// they are the same (single-slot boards).
static void otaDiagReadback(int code) {
  if (code != UPDATE_ERROR_READ) return;

  const esp_partition_t* target = esp_ota_get_next_update_partition(NULL);
  if (!target) {
    log_e("[ota][diag] verdict=no_target");
    return;
  }
  const esp_partition_t* running = esp_ota_get_running_partition();
  if (target == running) {
    log_e("[ota][diag] verdict=target_is_running (%s) - skipped", target->label);
    return;
  }
  log_e("[ota][diag] target=%s addr=0x%06X size=0x%05X flash_kb=%u",
        target->label, (unsigned)target->address, (unsigned)target->size,
        (unsigned)(ESP.getFlashChipSize() / 1024));

  // What the updater itself left at offset 0: 0xFF means its header write
  // never landed, 0xE9 means it landed and only the read-back disagreed.
  uint32_t pre[4] = {0, 0, 0, 0};
  bool preOk = ESP.partitionRead(target, 0, pre, sizeof(pre));
  log_e("[ota][diag] updater-left read=%d byte0=0x%02X",
        (int)preOk, preOk ? (unsigned)(pre[0] & 0xFF) : 0u);

  if (!g_otaSkipOk) {
    log_e("[ota][diag] verdict=no_header_bytes");
    return;
  }

  // Repeat the updater's own write, but keep the return value it drops.
  // The bytes are the ones the updater wrote, so this is a bit-identical
  // rewrite and cannot damage the slot beyond what the failed OTA already did.
  uint32_t hdr[4];
  // Only the leading 16 bytes: the library's _skipBuffer and the read-back
  // check are both ENCRYPTED_BLOCK_SIZE wide (WS-420 widened g_otaSkip to 64
  // for the streaming read-back, so bound the copy by the destination).
  memcpy(hdr, g_otaSkip, sizeof(hdr));
  if (!ESP.partitionWrite(target, 0, hdr, sizeof(hdr))) {
    log_e("[ota][diag] verdict=write_failed (16-byte write to offset 0 rejected)");
    return;
  }
  log_e("[ota][diag] write ok=1");

  uint32_t back[4] = {0, 0, 0, 0};
  if (!ESP.partitionRead(target, 0, back, sizeof(back))) {
    log_e("[ota][diag] verdict=read_failed (16-byte read from offset 0 rejected)");
    return;
  }
  unsigned b0 = (unsigned)(back[0] & 0xFF);
  if (b0 != 0xE9) {
    log_e("[ota][diag] verdict=read_mismatch (byte0=0x%02X, expected 0xE9)", b0);
    return;
  }
  log_e("[ota][diag] verdict=readback_ok (byte0=0xE9)");
}

// === OTA flash probes + write gate (WS-420) ===============================
// WS-378 proved the two halves of the failure apart from each other but could
// not tell *why* they disagree, so WS-420 asks the decisive question: does a
// 16-byte pattern written to the OTA slot survive, and does a reboot change
// the answer?
//
// Why the read-back values below are authoritative
// ------------------------------------------------
// ESP.partitionRead() -> esp_partition_read() -> esp_flash_read() ->
// chip_drv->read(), i.e. a direct SPI read issued with the cache disabled
// (esp_flash_api.c: esp_flash_read() -> rom_spiflash_api_funcs->start/end),
// NOT an MMU/cache read. So a 0xFF read back after a write that returned
// ESP_OK means the bytes are not in the array. The one way that argument
// could be wrong is a stale cache line in the *mapped* view, so every
// round-trip here prints the mmap (cache) view next to the SPI view.
//
// The write path, for the same reason, cannot fail silently on a healthy
// part: esp_flash_write() range-checks against chip->size (esp_flash_api.c:
// 1118) and returns the chip driver's error. A write that reports ESP_OK but
// leaves 0xFF therefore points at the chip ignoring the program op (status
// register block protect, WP# pin) or at a part that does not really have the
// capacity the driver believes in.
//
// Every line is one data point with the [ota][test] prefix so the log can be
// pasted back verbatim. Two triggers:
//   * CMD:FLASHTEST            full suite + pattern/restart persistence
//   * CMD:FLASHTEST:NORESTART  same, without the reboot at the end
// and once at boot on large-flash boards (>= 8 MB, i.e. the module class
// this bug is about) so a power cycle alone produces the evidence.
#define OTA_TEST_PATTERN_LEN 16
static const uint8_t OTA_TEST_PATTERN[OTA_TEST_PATTERN_LEN] = {
  0xDE, 0xAD, 0xBE, 0xEF, 0x5A, 0xA5, 0x00, 0xFF,
  0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
};
// app1 offsets. 0x0F0000 is the point where the absolute address crosses the
// 4 MB line (0x310000 + 0x0F0000 = 0x400000); 0x200000 is 5.1 MB absolute.
static const uint32_t OTA_TEST_OFFSETS[] = {
  0x000000u, 0x040000u, 0x0E0000u, 0x0F0000u, 0x200000u,
};
#define OTA_TEST_OFFSET_COUNT (sizeof(OTA_TEST_OFFSETS) / sizeof(OTA_TEST_OFFSETS[0]))
#define OTA_TEST_ERASE_LEN   4096u
// Survives ESP.restart() (not a power cycle). Set right before the probe
// reboots; read first thing on the next boot.
#define OTA_TEST_RESTART_MAGIC 0x4207E57u
RTC_NOINIT_ATTR static uint32_t g_otaTestRestart;
// Auto-run only on boards big enough to be the 16 MB C3 case: the round-trip
// below erases 4 KB of app1 five times, which is pointless (and needless wear)
// on the 2 MB / 4 MB builds where OTA already works.
#define OTA_TEST_AUTORUN_MIN_SIZE 0x800000u

// The OTA slot, unless the slot to write would be the running app (single-slot
// boards) — the probes must never touch the firmware that is executing.
static const esp_partition_t* otaTestTarget(const char** why) {
  const esp_partition_t* target = esp_ota_get_next_update_partition(NULL);
  if (!target) { *why = "no_ota_partition"; return nullptr; }
  const esp_partition_t* running = esp_ota_get_running_partition();
  if (target == running) { *why = "target_is_running"; return nullptr; }
  if (target->address + target->size > 0x1000000u) { *why = "target_past_16mb"; return nullptr; }
  *why = "ok";
  return target;
}

// Item 1: capacity / identity. The driver size (chip->size, used for every
// range check) and the physical size (JEDEC/SFDP detect) disagreeing is the
// headline clue: the driver only lets the app address what the configure-time
// flash size said, while the chip may well be larger (or smaller).
static void otaTestDumpIdentity() {
  uint32_t drvSize = 0, physSize = 0, chipId = 0;
  esp_err_t eDrv = esp_flash_get_size(esp_flash_default_chip, &drvSize);
  esp_err_t ePhys = esp_flash_get_physical_size(esp_flash_default_chip, &physSize);
  esp_err_t eId = esp_flash_read_id(esp_flash_default_chip, &chipId);
  bool wp = false;
  esp_err_t eWp = esp_flash_get_chip_write_protect(esp_flash_default_chip, &wp);
  log_e("[ota][test] id drv_size=0x%06X err=%d phys_size=0x%06X err=%d jedec_kb=%u",
        (unsigned)drvSize, (int)eDrv, (unsigned)physSize, (int)ePhys,
        (unsigned)(ESP.getFlashChipSize() / 1024));
  log_e("[ota][test] id chip_id=0x%06X err=%d wp=%d err=%d", (unsigned)chipId,
        (int)eId, (int)wp, (int)eWp);
  if (wp) {
    // esp_flash_get_chip_write_protect() reports SR.WEL, which is 0 (=> "1")
    // whenever no program/erase is in flight, so 1 at rest is normal and is
    // NOT evidence of block protection. The round-trip lines are the evidence.
    log_e("[ota][test] id wp_note=SR.WEL_based_1_at_rest_is_normal");
  }
  if (eDrv == ESP_OK && ePhys == ESP_OK && drvSize != physSize) {
    log_e("[ota][test] id verdict=driver_phys_mismatch drv=0x%06X phys=0x%06X",
          (unsigned)drvSize, (unsigned)physSize);
  }
}

// Item 2 (and item 4): read -> erase 4 KB -> write pattern -> read back at
// each offset, printing both the SPI view (esp_partition_read) and the mapped
// cache view (esp_partition_mmap). "pre" is the first byte before the erase,
// "erased" the first byte right after it: an erase that returns OK without
// changing anything is the write-protect signature.
static void otaTestRoundTrip(const esp_partition_t* part) {
  for (size_t i = 0; i < OTA_TEST_OFFSET_COUNT; i++) {
    uint32_t off = OTA_TEST_OFFSETS[i];
    if (off + OTA_TEST_ERASE_LEN > part->size) {
      log_e("[ota][test] rt off=0x%06X skipped=past_partition_size", (unsigned)off);
      continue;
    }
    uint8_t pre[OTA_TEST_PATTERN_LEN] = {0};
    uint8_t post[OTA_TEST_PATTERN_LEN] = {0};
    uint8_t erased = 0xFF;
    esp_err_t ePre = esp_partition_read(part, off, pre, sizeof(pre));
    esp_err_t eErase = esp_partition_erase_range(part, off, OTA_TEST_ERASE_LEN);
    esp_err_t eErased = esp_partition_read(part, off, &erased, 1);
    esp_err_t eWrite = esp_partition_write(part, off, OTA_TEST_PATTERN, sizeof(OTA_TEST_PATTERN));
    esp_err_t ePost = esp_partition_read(part, off, post, sizeof(post));
    bool match = (ePost == ESP_OK) && memcmp(post, OTA_TEST_PATTERN, sizeof(post)) == 0;
    log_e("[ota][test] rt off=0x%06X abs=0x%06X pre=0x%02X erase_err=%d erased_err=%d "
          "erased=0x%02X write_err=%d read_err=%d post=0x%02X match=%d",
          (unsigned)off, (unsigned)(part->address + off),
          (unsigned)(ePre == ESP_OK ? pre[0] : 0xFF), (int)eErase, (int)eErased,
          (unsigned)erased, (int)eWrite, (int)ePost,
          (unsigned)(ePost == ESP_OK ? post[0] : 0xFF), (int)(match ? 1 : 0));

    // Item 4: same 16 bytes through the MMU/cache. "same=0" with post=0xFF
    // would mean the write landed and only the cache view is stale (W2);
    // "same=1" with post=0xFF means both views agree the bytes are gone (W1).
    const void* mapped = nullptr;
    esp_partition_mmap_handle_t handle = 0;
    esp_err_t eMap = esp_partition_mmap(part, off, sizeof(post), ESP_PARTITION_MMAP_DATA,
                                        &mapped, &handle);
    if (eMap == ESP_OK && mapped) {
      unsigned m0 = (unsigned)((const uint8_t*)mapped)[0];
      log_e("[ota][test] rt off=0x%06X spi=0x%02X mmap=0x%02X same=%d",
            (unsigned)off, (unsigned)(ePost == ESP_OK ? post[0] : 0xFF), m0,
            (int)(m0 == (unsigned)(ePost == ESP_OK ? post[0] : 0xFF)));
      esp_partition_munmap(handle);
    } else {
      log_e("[ota][test] rt off=0x%06X mmap_err=%d", (unsigned)off, (int)eMap);
    }
  }
}

// Item 3: the pattern is on the slot, reboot, and let the next boot say
// whether it is still there. The reboot itself is deferred to loop() (WS-366:
// processCommand runs on the NimBLE host task).
static void otaTestArmPersistence(const esp_partition_t* part) {
  esp_err_t eErase = esp_partition_erase_range(part, 0, OTA_TEST_ERASE_LEN);
  esp_err_t eWrite = esp_partition_write(part, 0, OTA_TEST_PATTERN, sizeof(OTA_TEST_PATTERN));
  uint8_t back[OTA_TEST_PATTERN_LEN] = {0};
  esp_err_t eRead = esp_partition_read(part, 0, back, sizeof(back));
  log_e("[ota][test] persist write off=0x000000 erase_err=%d write_err=%d read_err=%d post=0x%02X",
        (int)eErase, (int)eWrite, (int)eRead, (unsigned)(eRead == ESP_OK ? back[0] : 0xFF));
  g_otaTestRestart = OTA_TEST_RESTART_MAGIC;
}

static void otaTestRun(const char* trigger, bool withRestart) {
  log_e("[ota][test] begin trigger=%s flash_kb=%u", trigger,
        (unsigned)(ESP.getFlashChipSize() / 1024));
  otaTestDumpIdentity();

  const char* why = "ok";
  const esp_partition_t* target = otaTestTarget(&why);
  if (!target) {
    log_e("[ota][test] target=none reason=%s verdict=skipped", why);
    return;
  }
  log_e("[ota][test] target=%s addr=0x%06X size=0x%05X", target->label,
        (unsigned)target->address, (unsigned)target->size);
  otaTestRoundTrip(target);
  otaWriteProbe(target);   // WS-433: 1 / 256 / 4080-byte write probe
  if (withRestart) otaTestArmPersistence(target);
  log_e("[ota][test] end");
}

// Boot entry point: report what the previous run left at app1+0 *before*
// anything (including the rest of this probe) touches the slot, then run the
// suite once on large-flash boards.
static void otaTestOnBoot() {
  if (g_otaTestRestart == OTA_TEST_RESTART_MAGIC) {
    g_otaTestRestart = 0;   // consume first: a crash here must not loop
    const char* why = "ok";
    const esp_partition_t* target = otaTestTarget(&why);
    if (!target) {
      log_e("[ota][test] persist_read skipped reason=%s", why);
    } else {
      uint8_t back[OTA_TEST_PATTERN_LEN] = {0};
      esp_err_t err = esp_partition_read(target, 0, back, sizeof(back));
      bool kept = (err == ESP_OK) && memcmp(back, OTA_TEST_PATTERN, sizeof(back)) == 0;
      log_e("[ota][test] persist_read off=0x000000 err=%d byte0=0x%02X match=%d verdict=%s",
            (int)err, (unsigned)(err == ESP_OK ? back[0] : 0xFF), (int)(kept ? 1 : 0),
            kept ? "survived_reboot(W2_data_is_there)" : "lost_across_reboot(W1_data_absent)");
    }
  }
  // Decided on the JEDEC size, not on esp_flash_get_size(): a driver that
  // only believes in 4 MB is exactly one of the failures this probe is for,
  // and it must not be able to switch its own diagnostic off.
  uint32_t jedecSize = (uint32_t)ESP.getFlashChipSize();
  if (jedecSize < OTA_TEST_AUTORUN_MIN_SIZE) {
    log_e("[ota][test] autorun=skipped jedec_kb=%u (below %u KB, use CMD:FLASHTEST)",
          (unsigned)(jedecSize / 1024), (unsigned)(OTA_TEST_AUTORUN_MIN_SIZE / 1024));
    return;
  }
  otaTestRun("boot", false);
}

// Write gate, run before the first OTA byte on both channels (BLE + portal).
// Two things it settles early, while the slot is still untouched:
//   1. capacity: refuse when the target slot is not fully addressable by the
//      flash driver (chip->size), instead of streaming 1.3 MB and failing at
//      the end — this is the `esp_flash_get_size() != 16 MB` case;
//   2. write protection: clear it and log the before/after state.
// It never widens a check and never pretends a write worked. `total` may be 0
// when the channel does not know the length yet (config portal upload).
static bool otaFlashPrepare(const esp_partition_t* part, uint32_t total, const char** reason) {
  *reason = "ok";
  if (!part) { *reason = "no_partition"; return false; }

  const uint32_t partEnd = part->address + part->size;
  const uint32_t imgEnd = total ? (part->address + total) : partEnd;
  uint32_t drvSize = 0, physSize = 0;
  esp_err_t eDrv = esp_flash_get_size(esp_flash_default_chip, &drvSize);
  esp_err_t ePhys = esp_flash_get_physical_size(esp_flash_default_chip, &physSize);
  log_e("[ota][wp] part=%s addr=0x%06X total=%u img_end=0x%06X part_end=0x%06X "
        "drv=0x%06X err=%d phys=0x%06X err=%d",
        part->label, (unsigned)part->address, (unsigned)total, (unsigned)imgEnd,
        (unsigned)partEnd, (unsigned)drvSize, (int)eDrv, (unsigned)physSize, (int)ePhys);
  if (eDrv == ESP_OK && partEnd > drvSize) {
    log_e("[ota][wp] verdict=flash_too_small need=0x%06X drv=0x%06X", (unsigned)partEnd,
          (unsigned)drvSize);
    *reason = "flash_too_small";
    return false;
  }

  bool wp = false;
  esp_err_t eGet = esp_flash_get_chip_write_protect(esp_flash_default_chip, &wp);
  log_e("[ota][wp] protected=%d err=%d", (int)wp, (int)eGet);
  if (eGet == ESP_OK && wp) {
    esp_err_t eSet = esp_flash_set_chip_write_protect(esp_flash_default_chip, false);
    bool after = wp;
    esp_err_t eAfter = esp_flash_get_chip_write_protect(esp_flash_default_chip, &after);
    log_e("[ota][wp] cleared err=%d now=%d err=%d", (int)eSet, (int)after, (int)eAfter);
  }
  g_otaPart = part;
  g_otaFirstBlockChecked = false;
  return true;
}

// Fail-fast check of the *streaming* write path, run once per session after
// the first 4 KB block has been flushed. Returns false when the slot does not
// hold the bytes that were just written; the caller aborts its own channel.
//
// Offset 0 cannot be used here: the Update library deliberately withholds the
// first 16 bytes (_skipBuffer) and only writes them in end(), so the header is
// still 0xFF mid-stream by design. Bytes 16.. are written with the first
// block, so they are the earliest honest sample.
static bool otaVerifyFirstBlock() {
  if (g_otaFirstBlockChecked || !g_otaSkipOk || !g_otaPart) return true;
  // Update buffering: SPI_FLASH_SEC_SIZE (4 KB) per flush, so wait for two
  // blocks to be sure the first one is out.
  if (g_otaReceived < 2 * 4096) return true;
  g_otaFirstBlockChecked = true;

  const size_t off = 16;
  const size_t len = sizeof(g_otaSkip) - off;
  uint8_t back[sizeof(g_otaSkip)] = {0};
  esp_err_t err = esp_partition_read(g_otaPart, off, back, len);
  bool match = (err == ESP_OK) && memcmp(back, g_otaSkip + off, len) == 0;
  log_e("[ota][verify] off=0x%04X addr=0x%06X err=%d sent=0x%02X got=0x%02X match=%d",
        (unsigned)off, (unsigned)(g_otaPart->address + off), (int)err,
        (unsigned)g_otaSkip[off], (unsigned)(err == ESP_OK ? back[0] : 0xFF),
        (int)(match ? 1 : 0));
  if (match) return true;

  // Capacity/identity as seen by the same boot, so the log alone decides
  // whether this is a driver-size problem, a protected part or a dead slot.
  otaTestDumpIdentity();
  log_e("[ota][verify] verdict=first_block_lost - flash accepted the write but the bytes are not there");
  return false;
}

static int otaHexNibble(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

// Parse a 64-char SHA256 hex string into 32 bytes.
static bool otaParseSha256Hex(const String& hex, uint8_t out[OTA_SHA_LEN]) {
  if (hex.length() != OTA_SHA_LEN * 2) return false;
  for (int i = 0; i < OTA_SHA_LEN; i++) {
    int hi = otaHexNibble(hex[i * 2]);
    int lo = otaHexNibble(hex[i * 2 + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = (uint8_t)((hi << 4) | lo);
  }
  return true;
}

// === OTA verified write path + write probe (WS-433) =======================
// WS-420 separated "the write was rejected" from "the read was rejected" and
// both came back clean: on the 16 MB C3 the slot takes every byte with
// ESP_OK, the read-back is 0xFF, and only the erase is visible afterwards. So
// this build stops trusting return codes and asks the silicon twice:
//
//   1. the [ota][wt] probe writes 1 / 256 / 4080 bytes to app1+0x2000 (never
//      the image header) and to the tail of `storage`, each group erased and
//      read back with its own esp_err, plus the raw esp_flash_write() return
//      code Update keeps and never prints. One flash of this build says
//      whether the loss is page crossing, app1-only or flash-wide.
//   2. the write path reads every 4 KB block back through esp_partition_read
//      (SPI, not the MMU/cache) and, when a block does not match, erases it
//      and reprograms it page by page (chip_drv->page_size). Only a second
//      mismatch aborts the session, as `write_not_verified`.
//
// Block staging is what makes the read-back deterministic: Update's internal
// buffer is exactly SPI_FLASH_SEC_SIZE (4 KB) and it flushes one block behind,
// because it withholds the first 16 bytes until end(). So once block N has
// been handed over, blocks 0..N-1 are on the slot - and two buffers, picked by
// block-index parity, keep block N-1 alive while block N is being filled.
#define OTA_WB_BLOCK  4096u   // Update's buffer == one SPI flash sector
#define OTA_WB_PAGE   256u    // fallback program granularity
#define OTA_WB_HEADER 16u     // bytes Update withholds until end()

static uint8_t  g_otaWbBuf[2][OTA_WB_BLOCK];
static uint32_t g_otaWbBlock = 0;     // index of the block being filled
static size_t   g_otaWbLen = 0;       // bytes in it so far
static uint32_t g_otaWbChecked = 0;   // next block to read back
static uint32_t g_otaWbRepairs = 0;   // blocks that needed a reprogram

// Physical geometry as the running chip driver sees it. Reading it (instead
// of assuming 256/4096) is the point: a driver that believes in 4 KB sectors
// is one of the candidate root causes, and the repair loop must program at
// the granularity the chip really has.
static const spi_flash_chip_t* otaWbDriver() {
  return esp_flash_default_chip ? esp_flash_default_chip->chip_drv : nullptr;
}

static uint32_t otaWbPageSize() {
  const spi_flash_chip_t* drv = otaWbDriver();
  uint32_t page = (drv && drv->page_size) ? drv->page_size : OTA_WB_PAGE;
  return (page && page <= OTA_WB_BLOCK) ? page : OTA_WB_PAGE;
}

static uint32_t otaWbSectorSize() {
  const spi_flash_chip_t* drv = otaWbDriver();
  uint32_t sector = (drv && drv->sector_size) ? drv->sector_size : OTA_WB_BLOCK;
  return (sector && sector <= OTA_WB_BLOCK) ? sector : OTA_WB_BLOCK;
}

static void otaWriteReset() {
  g_otaWbBlock = 0;
  g_otaWbLen = 0;
  g_otaWbChecked = 0;
  g_otaWbRepairs = 0;
}

// Outcome of one read-back comparison.
struct OtaWbVerdict {
  esp_err_t err;      // error of the read itself (ESP_OK when it ran)
  size_t mismatch;    // differing bytes
  uint32_t firstOff;  // partition offset of the first difference
  uint8_t want;       // byte that was streamed
  uint8_t got;        // byte that came back
};

// Read [off, off+len) back and compare it with what the host sent. Small
// chunks keep the stack use trivial; a partial tail is bounded the same way.
static OtaWbVerdict otaWbCompare(const esp_partition_t* part, uint32_t off,
                                 const uint8_t* want, size_t len) {
  OtaWbVerdict v = { ESP_OK, 0, 0, 0, 0 };
  uint8_t back[64];
  for (size_t done = 0; done < len; done += sizeof(back)) {
    size_t n = (len - done < sizeof(back)) ? (len - done) : sizeof(back);
    memset(back, 0, sizeof(back));
    esp_err_t err = esp_partition_read(part, off + done, back, n);
    if (err != ESP_OK) { v.err = err; return v; }
    for (size_t i = 0; i < n; i++) {
      if (back[i] == want[done + i]) continue;
      if (!v.mismatch) {
        v.firstOff = off + (uint32_t)done + (uint32_t)i;
        v.want = want[done + i];
        v.got = back[i];
      }
      v.mismatch++;
    }
  }
  return v;
}

// One repair attempt: erase the sector(s) the range covers, then program it
// back a page at a time. A single call never crosses a page boundary - that
// "one write spanning 16 pages" shape is exactly what the probe tests.
static const char* otaWbRepair(const esp_partition_t* part, uint32_t off,
                               const uint8_t* want, size_t len) {
  const uint32_t page = otaWbPageSize();
  const uint32_t sector = otaWbSectorSize();
  const uint32_t first = off - (off % sector);
  const uint32_t last = off + (uint32_t)len;
  for (uint32_t a = first; a < last; a += sector) {
    esp_err_t e = esp_partition_erase_range(part, a, sector);
    log_e("[ota][wv] repair erase abs=0x%06X len=%u err=%d",
          (unsigned)(part->address + a), (unsigned)sector, (int)e);
    if (e != ESP_OK) return "erase_failed";
  }
  for (size_t done = 0; done < len; ) {
    const uint32_t abs = off + (uint32_t)done;
    size_t n = page - (abs % page);
    if (n > len - done) n = len - done;
    esp_err_t e = esp_partition_write(part, abs, want + done, n);
    if (e != ESP_OK) {
      log_e("[ota][wv] repair write off=0x%06X len=%u err=%d",
            (unsigned)abs, (unsigned)n, (int)e);
      return "write_failed";
    }
    done += n;
  }
  return nullptr;
}

// Read one flushed block back; on a mismatch repair it once and read it back
// again. nullptr = the block is on the slot.
static const char* otaWbCheckBlock(const esp_partition_t* part, uint32_t index) {
  if (!part) return "no_partition";
  const uint32_t base = index * OTA_WB_BLOCK;
  // Block 0 still misses its first 16 bytes mid-stream: Update stashes them
  // privately and only writes them in end(), so they are 0xFF on purpose.
  const size_t skip = (index == 0) ? OTA_WB_HEADER : 0;
  const uint8_t* want = g_otaWbBuf[index & 1u];
  OtaWbVerdict v = otaWbCompare(part, base + (uint32_t)skip, want + skip,
                                OTA_WB_BLOCK - skip);
  log_e("[ota][wv] blk=%lu base=0x%06X abs=0x%06X err=%d mismatch=%u "
        "first=0x%06X want=0x%02X got=0x%02X",
        (unsigned long)index, (unsigned)base,
        (unsigned)(part->address + base + skip), (int)v.err, (unsigned)v.mismatch,
        (unsigned)(v.mismatch ? part->address + v.firstOff : 0),
        (unsigned)v.want, (unsigned)v.got);
  if (v.err == ESP_OK && v.mismatch == 0) return nullptr;

  const char* r = otaWbRepair(part, base + (uint32_t)skip, want + skip,
                              OTA_WB_BLOCK - skip);
  if (r) return r;
  g_otaWbRepairs++;

  v = otaWbCompare(part, base + (uint32_t)skip, want + skip, OTA_WB_BLOCK - skip);
  log_e("[ota][wv] blk=%lu repaired=1 err=%d mismatch=%u first=0x%06X "
        "want=0x%02X got=0x%02X",
        (unsigned long)index, (int)v.err, (unsigned)v.mismatch,
        (unsigned)(v.mismatch ? part->address + v.firstOff : 0),
        (unsigned)v.want, (unsigned)v.got);
  if (v.err == ESP_OK && v.mismatch == 0) return nullptr;
  return "write_not_verified";
}

// Read back every block Update has already flushed, oldest first.
static const char* otaWbCheckReady() {
  const uint32_t flushed = (uint32_t)(Update.progress() / OTA_WB_BLOCK);
  while (g_otaWbChecked < flushed) {
    const char* err = otaWbCheckBlock(g_otaPart, g_otaWbChecked);
    if (err) return err;
    g_otaWbChecked++;
  }
  return nullptr;
}

// Streaming entry point for both OTA channels. Returns nullptr while every
// byte so far is confirmed on the slot, or a stable reason token for
// otaAbort() (same vocabulary the host already parses).
static const char* otaWrite(const uint8_t* data, size_t len) {
  if (!g_otaPart) return "no_partition";
  while (len) {
    const size_t room = OTA_WB_BLOCK - g_otaWbLen;
    const size_t take = (len < room) ? len : room;
    memcpy(g_otaWbBuf[g_otaWbBlock & 1u] + g_otaWbLen, data, take);
    g_otaWbLen += take;
    data += take;
    len -= take;
    if (g_otaWbLen < OTA_WB_BLOCK) break;

    // Always hand over exactly one block: with a 4 KB feed Update's flush
    // boundary stays 4 KB aligned (and one block behind), which is what makes
    // the read-back offsets predictable.
    const size_t w = Update.write(g_otaWbBuf[g_otaWbBlock & 1u], OTA_WB_BLOCK);
    if (w != OTA_WB_BLOCK) {
      log_e("[ota][wv] blk=%lu Update.write short: %u/%u",
            (unsigned long)g_otaWbBlock, (unsigned)w, (unsigned)OTA_WB_BLOCK);
      return "write_failed";
    }
    g_otaWbBlock++;
    g_otaWbLen = 0;
    const char* err = otaWbCheckReady();
    if (err) return err;
  }
  return nullptr;
}

// Push the trailing partial block and read back whatever that flushed. Bytes
// still sitting in Update's buffer are written and image-verified by
// Update.end(true), whose esp_image_verify walks the whole image.
static const char* otaWriteFinish() {
  if (!g_otaPart) return "no_partition";
  if (g_otaWbLen) {
    // The trailing block is shorter than a sector, and Update only tests for
    // an erase at 64 KB boundaries (Updater.cpp: block_erase), so it would
    // program this one straight over whatever the previous image left there -
    // NOR cannot turn a 0 back into a 1 and the checksum in end() would fail.
    // Only bytes past the image end share the sector, so erasing it first is
    // free of collateral.
    const uint32_t base = g_otaWbBlock * OTA_WB_BLOCK;
    esp_err_t eTail = esp_partition_erase_range(g_otaPart, base, otaWbSectorSize());
    log_e("[ota][wv] tail erase base=0x%06X abs=0x%06X len=%u err=%d",
          (unsigned)base, (unsigned)(g_otaPart->address + base),
          (unsigned)g_otaWbLen, (int)eTail);
    if (eTail != ESP_OK) return "erase_failed";
    const size_t w = Update.write(g_otaWbBuf[g_otaWbBlock & 1u], g_otaWbLen);
    if (w != g_otaWbLen) {
      log_e("[ota][wv] tail Update.write short: %u/%u", (unsigned)w,
            (unsigned)g_otaWbLen);
      return "write_failed";
    }
    g_otaWbBlock++;
    g_otaWbLen = 0;
  }
  const char* err = otaWbCheckReady();
  if (err) return err;
  log_e("[ota][wv] done verified=%lu repaired=%lu blocks=%lu",
        (unsigned long)(g_otaWbChecked * OTA_WB_BLOCK),
        (unsigned long)g_otaWbRepairs, (unsigned long)g_otaWbChecked);
  return nullptr;
}

// --- [ota][wt] write probe ------------------------------------------------
// Every line is one data point; prefix is uniform so the log can be pasted
// back verbatim. Runs from otaTestRun(), i.e. at boot on >= 8 MB boards and
// on CMD:FLASHTEST, and never during an OTA (CMD:FLASHTEST refuses a busy
// session, and setup() runs it before BLE exists).
#define OTA_WT_OFF  0x2000u   // +8 KB into the slot: far from the image header
#define OTA_WT_RAW  4080u     // the shape of the first OTA block (16 pages)
#define OTA_WT_HEX  8u        // bytes of hex per line

static const size_t OTA_WT_LEN[3] = { 1u, OTA_WB_PAGE, OTA_WT_RAW };

// Not 0x00/0xFF and not periodic over 256 bytes, so a partial write or a write
// that landed at the wrong address shows up instead of coinciding.
static uint8_t otaWtPattern(size_t i) {
  return (uint8_t)(0x5Au ^ (uint8_t)(i & 0xFFu) ^ (uint8_t)((i >> 8) & 0xFFu));
}

static void otaWtHex(char* out, size_t outLen, const uint8_t* buf, size_t len) {
  const size_t n = (len < OTA_WT_HEX) ? len : OTA_WT_HEX;
  size_t pos = 0;
  out[0] = '\0';
  for (size_t i = 0; i < n && pos + 3 <= outLen; i++) {
    snprintf(out + pos, outLen - pos, "%02X", (unsigned)buf[i]);
    pos += 2;
    if (i + 1 < n) {
      out[pos++] = ' ';
      out[pos] = '\0';
    }
  }
}

static void otaWtDumpDriver() {
  esp_flash_t* chip = esp_flash_default_chip;
  const spi_flash_chip_t* drv = otaWbDriver();
  uint32_t drvSize = 0;
  esp_err_t eSize = esp_flash_get_size(chip, &drvSize);
  bool wp = false;
  esp_err_t eWp = esp_flash_get_chip_write_protect(chip, &wp);
  // IDF 5.x has no spi_flash_get_chip_mode() any more; chip->read_mode is the
  // field that carries the configured DIO/QIO/DOUT mode.
  log_e("[ota][wt] drv name=%s page=%u sector=%u block_erase=%u "
        "drv_size=0x%06X size_err=%d wp=%d wp_err=%d read_mode=%d",
        drv ? drv->name : "none", (unsigned)otaWbPageSize(),
        (unsigned)otaWbSectorSize(),
        (unsigned)(drv ? drv->block_erase_size : 0), (unsigned)drvSize,
        (int)eSize, (int)wp, (int)eWp, chip ? (int)chip->read_mode : -1);
}

// One length through esp_partition_write (what Update uses).
static bool otaWtGroup(const char* tag, const esp_partition_t* part,
                       uint32_t off, size_t len) {
  uint8_t* tx = g_otaWbBuf[0];
  uint8_t* rx = g_otaWbBuf[1];
  for (size_t i = 0; i < len; i++) tx[i] = otaWtPattern(i);

  const uint32_t sector = otaWbSectorSize();
  esp_err_t eErase = esp_partition_erase_range(part, off, sector);
  uint8_t erased = 0xFF;
  esp_err_t eErased = esp_partition_read(part, off, &erased, 1);
  esp_err_t eWrite = esp_partition_write(part, off, tx, len);
  memset(rx, 0, len);
  esp_err_t eRead = esp_partition_read(part, off, rx, len);

  size_t mismatch = 0;
  size_t first = 0;
  if (eRead == ESP_OK) {
    for (size_t i = 0; i < len; i++) {
      if (rx[i] == tx[i]) continue;
      if (!mismatch) first = i;
      mismatch++;
    }
  }
  char txHex[3 * OTA_WT_HEX + 1];
  char rxHex[3 * OTA_WT_HEX + 1];
  otaWtHex(txHex, sizeof(txHex), tx, len);
  otaWtHex(rxHex, sizeof(rxHex), rx, len);
  log_e("[ota][wt] %s len=%u off=0x%06X abs=0x%06X erase_err=%d erased=0x%02X "
        "erased_err=%d write_err=%d read_err=%d mismatch=%u sent=%s got=%s",
        tag, (unsigned)len, (unsigned)off, (unsigned)(part->address + off),
        (int)eErase, (unsigned)erased, (int)eErased, (int)eWrite, (int)eRead,
        (unsigned)mismatch, txHex, rxHex);
  if (mismatch) {
    log_e("[ota][wt] %s first_mismatch off=0x%06X want=0x%02X got=0x%02X",
          tag, (unsigned)first, (unsigned)tx[first], (unsigned)rx[first]);
  }
  return eErase == ESP_OK && eWrite == ESP_OK && eRead == ESP_OK && mismatch == 0;
}

// Same 4080 bytes, but straight at the chip driver: this is the call whose
// return code Update keeps and never prints.
static bool otaWtRaw(const char* tag, const esp_partition_t* part,
                     uint32_t off, size_t len) {
  uint8_t* tx = g_otaWbBuf[0];
  uint8_t* rx = g_otaWbBuf[1];
  for (size_t i = 0; i < len; i++) tx[i] = otaWtPattern(i);

  esp_err_t eErase = esp_partition_erase_range(part, off, otaWbSectorSize());
  esp_err_t eRaw = esp_flash_write(esp_flash_default_chip, tx,
                                   part->address + off, len);
  memset(rx, 0, len);
  esp_err_t eRead = esp_partition_read(part, off, rx, len);
  size_t mismatch = 0;
  if (eRead == ESP_OK) {
    for (size_t i = 0; i < len; i++) {
      if (rx[i] != tx[i]) mismatch++;
    }
  }
  bool ok = (eRaw == ESP_OK) && (eRead == ESP_OK) && (mismatch == 0);
  log_e("[ota][wt] %s raw len=%u abs=0x%06X erase_err=%d "
        "esp_flash_write_err=%d read_err=%d mismatch=%u match=%d",
        tag, (unsigned)len, (unsigned)(part->address + off), (int)eErase,
        (int)eRaw, (int)eRead, (unsigned)mismatch, (int)(ok ? 1 : 0));
  return ok;
}

static void otaWriteProbe(const esp_partition_t* appPart) {
  log_e("[ota][wt] begin");
  otaWtDumpDriver();

  bool app1[3] = { false, false, false };
  bool app1Raw = false;
  if (!appPart) {
    log_e("[ota][wt] app1 skipped reason=no_target");
  } else if ((uint32_t)OTA_WT_OFF + OTA_WB_BLOCK > appPart->size) {
    log_e("[ota][wt] app1 skipped reason=past_slot size=0x%05X",
          (unsigned)appPart->size);
  } else {
    for (int i = 0; i < 3; i++) {
      app1[i] = otaWtGroup("app1", appPart, OTA_WT_OFF, OTA_WT_LEN[i]);
    }
    app1Raw = otaWtRaw("app1", appPart, OTA_WT_OFF, OTA_WT_RAW);
  }

  // Same three groups against the tail 4 KB of `storage`: that tells "app1
  // address range is special" apart from "this chip takes no writes at all".
  // Only the 16 MB table has the partition, so this is a no-op elsewhere.
  bool store[3] = { false, false, false };
  bool storeRaw = false;
  bool storePresent = false;
  const esp_partition_t* sp = esp_partition_find_first(
      ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, "storage");
  if (!sp) {
    log_e("[ota][wt] storage skipped reason=no_partition");
  } else if (sp->size < OTA_WB_BLOCK) {
    log_e("[ota][wt] storage skipped reason=too_small size=0x%05X",
          (unsigned)sp->size);
  } else {
    storePresent = true;
    const uint32_t off = (uint32_t)(sp->size - OTA_WB_BLOCK);
    for (int i = 0; i < 3; i++) {
      store[i] = otaWtGroup("storage", sp, off, OTA_WT_LEN[i]);
    }
    storeRaw = otaWtRaw("storage", sp, off, OTA_WT_RAW);
  }

  const bool anyApp = app1[0] || app1[1] || app1[2];
  const bool anyStore = store[0] || store[1] || store[2];
  const char* verdict = "inconclusive";
  if (app1[0] && app1[1] && app1[2]) {
    verdict = "app1_write_ok";
  } else if (app1Raw) {
    // esp_flash_write() reached the chip, esp_partition_write() did not.
    verdict = "partition_vs_chip";
  } else if (app1[0] && app1[1] && !app1[2]) {
    verdict = "page_crossing";     // one page fine, 16 pages lost
  } else if (storePresent && anyStore) {
    verdict = "app1_only";         // storage takes writes, app1 does not
  } else if (storePresent) {
    verdict = "flash_write_dead";  // nothing on the chip takes a write
  }
  log_e("[ota][wt] result app1=%d%d%d app1_raw=%d storage=%d%d%d storage_raw=%d",
        (int)app1[0], (int)app1[1], (int)app1[2], (int)app1Raw,
        (int)store[0], (int)store[1], (int)store[2], (int)storeRaw);
  log_e("[ota][wt] verdict=%s", verdict);
}

// === Command parser =======================================================
static void processCommand(String data) {
  if (data.startsWith("CFG:PINS:")) {
    // CFG:PINS:13,12,14,27,32,33,25,26,4
    String payload = data.substring(9);
    int pins[NUM_BUTTONS];
    int n = 0;
    while (n < NUM_BUTTONS && payload.length() > 0) {
      int comma = payload.indexOf(',');
      String tok = (comma == -1) ? payload : payload.substring(0, comma);
      tok.trim();
      pins[n++] = tok.toInt();
      if (comma == -1) break;
      payload = payload.substring(comma + 1);
    }
    if (n == NUM_BUTTONS && isValidPinSet(pins, encOn)) {
      for (int i = 0; i < NUM_BUTTONS; i++) buttonPins[i] = pins[i];
      applyButtonPins();
      saveConfig();
      log_e("[cfg] pins applied");
    } else {
      log_e("[cfg] pins REJECTED");
    }
  } else if (data.startsWith("CFG:KEYS:")) {
    // CFG:KEYS:<codes...>: 10 values (buttons + encoder push) in the encoder
    // layout, 12 values in the 12-key layout (WS-499). The old 10-value form
    // stays valid in the 12-key layout too - the two missing tail codes then
    // take their defaults (F23/F24), so an old host cannot truncate the map.
    //
    // WS-661: every value must be a plain decimal 0..255 (keyboard) or a code
    // in the media table (256 + consumer usage). One bad value rejects the
    // WHOLE line and keeps the stored map, exactly like CFG:MODS. That is the
    // guard that stops an old host - or a hand-edited config - from turning a
    // media code into a truncated keyboard usage.
    String payload = data.substring(9);
    int keys[NUM_INPUTS_MAX];
    int n = 0;
    bool ok = true;
    String badTok = "-";
    // Consume the payload completely, including a trailing token without a
    // comma, so a 13th value cannot slip through the NUM_INPUTS_MAX guard.
    while (payload.length() > 0) {
      int comma = payload.indexOf(',');
      String tok = (comma == -1) ? payload : payload.substring(0, comma);
      payload = (comma == -1) ? String("") : payload.substring(comma + 1);
      tok.trim();
      if (n >= NUM_INPUTS_MAX) {
        ok = false;
        if (badTok == "-") badTok = tok.length() ? tok : String("(empty)");
        break;
      }
      // String::toInt() maps "x" to 0, which would look like a valid
      // 「不发键」- hence the explicit digit check (no sign, no spaces).
      bool digits = tok.length() > 0;
      for (unsigned int c = 0; c < tok.length(); c++) {
        if (tok[c] < '0' || tok[c] > '9') digits = false;
      }
      int v = digits ? tok.toInt() : -1;
      if (!digits || v < 0 || (v > 255 && !mediaUsageForCode(v, nullptr))) {
        ok = false;
        if (badTok == "-") badTok = tok.length() ? tok : String("(empty)");
      }
      keys[n++] = v;
    }
    const int need = inputCount();
    if (ok && (n == need || (n == NUM_INPUTS && need > NUM_INPUTS))) {
      for (int i = 0; i < n; i++) buttonKeys[i] = keys[i];
      for (int i = n; i < need; i++) buttonKeys[i] = DEFAULT_KEYS[i];
      saveConfig();
      log_e("[cfg] keys applied (%d values)", n);
    } else if (!ok) {
      log_e("[cfg] keys REJECTED (bad code %s)", badTok.c_str());
    } else {
      log_e("[cfg] keys REJECTED (need %d values, layout=%s)", need,
            encOn ? "encoder" : "12key");
    }
  } else if (data == "CFG:MEDIA") {
    // WS-661: read-only capability probe (no parameters). Any deck that
    // answers `MEDIA:1` accepts the >=256 key-code segment; old firmware only
    // emits the generic ACK and stays silent, which is how the host decides
    // to hide the media group and never send such a code.
    sendToHost("MEDIA:1");
  } else if (data.startsWith("CFG:MODS:")) {
    // CFG:MODS:<mask,...> (WS-546): one mask per input, exactly inputCount()
    // values, each 0..15 (bit0 Ctrl / bit1 Shift / bit2 Alt / bit3 GUI).
    // A wrong count or a malformed / out-of-range value rejects the WHOLE
    // line and keeps the current masks, so a typo can never leave half the
    // table rewritten. Masks are kept per input index and survive a layout
    // switch untouched.
    String payload = data.substring(9);
    int mods[NUM_INPUTS_MAX];
    int n = 0;
    bool ok = true;
    String badTok = "-";
    // Consume the payload completely, including a trailing token without a
    // comma, so a 13th value cannot slip through the NUM_INPUTS_MAX guard.
    while (payload.length() > 0) {
      int comma = payload.indexOf(',');
      String tok = (comma == -1) ? payload : payload.substring(0, comma);
      payload = (comma == -1) ? String("") : payload.substring(comma + 1);
      tok.trim();
      if (n >= NUM_INPUTS_MAX) {
        ok = false;
        if (badTok == "-") badTok = tok.length() ? tok : String("(empty)");
        break;
      }
      // String::toInt() maps "x" to 0, which would look like a valid "no
      // modifier" - hence the explicit digit check.
      bool digits = tok.length() > 0;
      for (unsigned int c = 0; c < tok.length(); c++) {
        if (tok[c] < '0' || tok[c] > '9') digits = false;
      }
      int v = digits ? tok.toInt() : -1;
      if (!digits || v < 0 || v > MOD_MASK) {
        ok = false;
        if (badTok == "-") badTok = tok.length() ? tok : String("(empty)");
      }
      mods[n++] = v;
    }
    const int need = inputCount();
    if (ok && n == need) {
      for (int i = 0; i < n; i++) buttonMods[i] = (uint8_t)mods[i];
      saveConfig();
      log_e("[cfg] mods applied (%d values)", n);
    } else {
      log_e("[cfg] mods REJECTED (got %d, want %d, bad=%s)", n, need, badTok.c_str());
    }
  } else if (data == "CFG:MODS") {
    // Read-back probe (WS-546): MODS:<mask,...>. Old firmware never answers,
    // which is how the host tells "does not support modifiers" from "no
    // modifier set" without hard-coding a version number.
    String mods;
    for (int i = 0; i < inputCount(); i++) {
      if (i) mods += ",";
      mods += String(buttonMods[i]);
    }
    sendToHost("MODS:" + mods);
  } else if (data.startsWith("CFG:LAYOUT:")) {
    // WS-499: 1 = encoder layout (10 inputs), 0 = 12-key layout (12 inputs).
    // Applied live; the A/B sampler is stopped/started through esp_timer,
    // which is safe from the BLE/UDP callback (no reboot needed).
    String v = data.substring(11);
    v.trim();
    bool want = (v.toInt() != 0);
    if (want != encOn) {
      encOn = want;
      encoderTimerSetEnabled(encOn);
      applyButtonPins();
      saveConfig();
      log_e("[cfg] layout -> %s (%d inputs)", encOn ? "encoder" : "12key", inputCount());
    }
  } else if (data == "CFG:LAYOUT") {
    // Read-back: LAYOUT:<0|1>. Old hosts ignore the unknown line, new hosts
    // use it to decide between 10 and 12 input cards.
    sendToHost("LAYOUT:" + String(encOn ? 1 : 0));
  } else if (data.startsWith("CFG:ENCDIR:")) {
    // WS-626: CFG:ENCDIR:0|1 - set the rotation-direction flag. Only the
    // exact single digit 0 or 1 is accepted: a malformed / empty / non-digit
    // or out-of-range value keeps the stored value and logs one rejection
    // line, so a bad write can never corrupt NVS. The generic ACK: at the
    // end of this function confirms the write (same path as every CFG:*).
    String v = data.substring(11);   // "CFG:ENCDIR:" is 11 chars
    v.trim();
    if (v == "0" || v == "1") {
      encInverted = (v == "1");
      saveConfig();
      log_e("[cfg] encdir applied (%d)", encInverted ? 1 : 0);
    } else {
      log_e("[cfg] encdir REJECTED (bad=%s, keeping %d)",
            v.length() ? v.c_str() : "(empty)", encInverted ? 1 : 0);
    }
  } else if (data == "CFG:ENCDIR") {
    // WS-626: read-only capability probe. New firmware answers ENCDIR:0|1;
    // old firmware stays silent (it only emits the generic ACK:), which is
    // how the host tells supported from unsupported without a version number.
    sendToHost("ENCDIR:" + String(encInverted ? 1 : 0));
  } else if (data == "CFG:GESTURE") {
    // WS-672: read-only capability probe. New firmware answers GESTURE:0|1;
    // old firmware stays silent (it only emits the generic ACK:), which is how
    // the host tells supported from unsupported without a version number.
    sendToHost("GESTURE:" + String(gestureEnabled ? 1 : 0));
  } else if (data.startsWith("CFG:GESTURE:")) {
    // WS-672: CFG:GESTURE:0|1 - allow / forbid the "double-click input 10 ->
    // reboot into the portal" gesture. Same strict rule as CFG:ENCDIR: only
    // the exact single digit is accepted; a malformed / empty / out-of-range
    // value keeps the stored one, so a bad write can never corrupt NVS.
    String v = data.substring(12);   // "CFG:GESTURE:" is 12 chars
    v.trim();
    if (v == "0" || v == "1") {
      gestureEnabled = (v == "1");
      saveConfig();
      log_e("[cfg] gesture applied (%d)", gestureEnabled ? 1 : 0);
    } else {
      log_e("[cfg] gesture REJECTED (bad=%s, keeping %d)",
            v.length() ? v.c_str() : "(empty)", gestureEnabled ? 1 : 0);
    }
  } else if (data.startsWith("CFG:ENC:")) {
    encMode = data.substring(8).toInt();
    if (encMode < 0 || encMode > 4) encMode = 0;
    saveConfig();
    // WS-499: stored either way, but rotations do not exist in the 12-key
    // layout. Say so in the log instead of dropping the value silently.
    if (!encOn) log_e("[cfg] enc=%d stored (12-key layout: rotations inactive)", encMode);
  } else if (data.startsWith("CFG:SLEEP:")) {
    String p = data.substring(10);
    int comma = p.indexOf(',');
    sleepEnabled = (comma != -1) ? p.substring(0, comma).toInt() : 1;
    unsigned long mins = (comma != -1) ? p.substring(comma + 1).toInt() : 5;
    if (mins < 1) mins = 5;
    sleepTimeoutMs = mins * 60000UL;
    saveConfig();
  } else if (data.startsWith("CFG:TZ:")) {
    String tz = data.substring(7);
    tz.trim();
    if (tz.length() > 0 && tz.length() < (int)sizeof(tzString)) {
      strncpy(tzString, tz.c_str(), sizeof(tzString) - 1);
      tzString[sizeof(tzString) - 1] = '\0';
      saveConfig();
      applyTimezone();
    }
  } else if (data.startsWith("CFG:WIFI:")) {
    String p = data.substring(9);
    int bar = p.indexOf('|');
    if (bar != -1) {
      String ssid = p.substring(0, bar);
      String pwd  = p.substring(bar + 1);
      ssid.trim(); pwd.trim();
      saveWifiCreds(ssid, pwd);
      WiFi.disconnect(true, true);
      delay(100);
      WiFi.mode(WIFI_AP_STA);
      WiFi.begin(ssid.c_str(), pwd.c_str());
      applyTimezone();
    }
  } else if (data.startsWith("CMD:VERSION")) {
    // VERSION:<fw>,<model>,<chip>,<build>,<flash_kb>
    // The 5th field (flash size in KB) lets the host size the OTA slot cap
    // precisely (16 MB table → 3 MB slot, 4 MB table → ~1.94 MB slot) without
    // guessing from the chip name. Old hosts ignore the extra field.
    sendToHost(String("VERSION:") + FW_VERSION + "," + FW_MODEL + "," + FW_CHIP
               + "," + FW_BUILD + "," + String(ESP.getFlashChipSize() / 1024));
  } else if (data.startsWith("CMD:GET_CFG")) {
    String keys;
    // WS-499: report only the inputs the current layout actually has, so an
    // old host still sees exactly 10 codes on an encoder deck.
    for (int i = 0; i < inputCount(); i++) { if (i) keys += ","; keys += String(buttonKeys[i]); }
    String pins;
    for (int i = 0; i < NUM_BUTTONS; i++) { if (i) pins += ","; pins += String(buttonPins[i]); }
    // WS-336: one compact console line with the five values that go out, so a
    // "设备未回报该字段" report can be checked against what the deck actually
    // held without a BLE sniffer. Logging happens before the notifications so
    // the line is on the CDC console even if a notify fails.
    log_e("[cfg] GET_CFG -> keys=%s pins=%s enc=%d encdir=%d sleep=%d,%lu tz=%s",
          keys.c_str(), pins.c_str(), encMode, (int)encInverted, (int)sleepEnabled,
          (unsigned long)(sleepTimeoutMs / 60000UL), tzString);
    sendToHost("CFG_KEYS:" + keys);
    sendToHost("CFG_PINS:" + pins);
    sendToHost("CFG_ENC:" + String(encMode));
    sendToHost("CFG_SLEEP:" + String(sleepEnabled ? 1 : 0) + "," + String(sleepTimeoutMs / 60000));
    sendToHost("CFG_TZ:" + String(tzString));
    // WS-499: appended last so the five existing lines keep their order and an
    // old host that stops reading after CFG_TZ is unaffected.
    sendToHost("CFG_LAYOUT:" + String(encOn ? 1 : 0));
    // WS-546: the very last line, for the same reason. Only the current
    // layout's inputs are reported (10 or 12), matching CFG_KEYS.
    String mods;
    for (int i = 0; i < inputCount(); i++) {
      if (i) mods += ",";
      mods += String(buttonMods[i]);
    }
    sendToHost("CFG_MODS:" + mods);
    // WS-626: the very last line, following WS-546's "new line only added
    // at the end" convention. Its presence marks a deck that speaks
    // CFG:ENCDIR; old firmware never sends it, so old hosts that stop
    // reading at CFG_MODS are unaffected.
    sendToHost("CFG_ENCDIR:" + String(encInverted ? 1 : 0));
    // WS-661: appended after CFG_ENCDIR (again "new line at the end"). Its
    // presence proves the deck accepts the >=256 media key-code segment, so a
    // read-back is enough to unlock the host's media group without an extra
    // CFG:MEDIA round trip. Old firmware never sends it.
    sendToHost("CFG_MEDIA:1");
    // WS-672: appended after CFG_MEDIA - new lines only ever go at the end, so
    // the order of every existing line (and old hosts reading them) stays the
    // same. Its presence marks a deck that speaks CFG:GESTURE.
    sendToHost("CFG_GESTURE:" + String(gestureEnabled ? 1 : 0));
  } else if (data.startsWith("CMD:GET_TZ")) {
    sendToHost("TZ_INFO:" + String(tzString));
  } else if (data.startsWith("CMD:GET_WIFI")) {
    if (WiFi.status() == WL_CONNECTED) {
      String ssid, pwd;
      loadWifiCreds(ssid, pwd);
      sendToHost("WIFI_INFO:" + ssid + "," + WiFi.localIP().toString());
    } else {
      sendToHost("WIFI_INFO:DISCONNECTED,0.0.0.0");
    }
  } else if (data.startsWith("CMD:PING")) {
    sendToHost("PONG:" + String(millis()));
  } else if (data.startsWith("CMD:SYSINFO")) {
    // WS-445: read-only health snapshot for the host device page. It is only
    // ever sent in answer to this command — never broadcast — so an old host
    // sees no extra traffic and an old deck simply stays silent (the host
    // renders "firmware does not support it" after its 2 s timeout).
    // `reset` is the raw esp_reset_reason() code: the wording lives in the
    // host, so a code this firmware knows nothing about still reaches the UI
    // as "未知(N)" instead of being swallowed here.
    // `boots` is this startup's boot number (see g_bootSeq); `safe` marks a
    // boot-loop-guard start that skipped the config/portal gesture.
    char sys[160];
    snprintf(sys, sizeof(sys),
             "SYS:uptime=%lu,reset=%d,nvs=%d,heap=%lu,safe=%d,boots=%lu",
             (unsigned long)(millis() / 1000UL), (int)esp_reset_reason(),
             (int)g_nvsOk, (unsigned long)ESP.getFreeHeap(),
             (int)g_safeMode, (unsigned long)g_bootSeq);
    sendToHost(sys);
  } else if (data.startsWith("CMD:BOOT_CFG")) {
    // WS-366: defer the NVS write + restart to loop(). This callback runs on the
    // NimBLE host task, where sendToHost()/preferences/ESP.restart() are unsafe
    // and a stale forceCfg write would be lost, leaving the device in normal
    // mode after reboot (no portal). loop() consumes g_bootReq and does the work.
    g_bootReq = BOOT_CFG;
  } else if (data.startsWith("CMD:REBOOT")) {
    // WS-366: same deferral as BOOT_CFG — never restart from the NimBLE task.
    g_bootReq = BOOT_REBOOT;
  } else if (data.startsWith("CMD:SLEEPNOW")) {
    // WS-707: "sleep now" from the device page. Deferred like CMD:REBOOT: only
    // loop() may enter deep sleep (see g_sleepReq). No NVS write, so the
    // configured CFG:SLEEP values stay untouched - this is a one-shot.
    g_sleepReq = true;
  } else if (data.startsWith("CMD:CLEARBOND")) {
    // WS-321: drop the persisted host binding so a new central can become the
    // HID primary. WS-419d: the link of the host that owned it is dropped too -
    // "clear binding" should stop the old host receiving keys, not wait for it
    // to disconnect by itself. The CFG channel on the caller's own connection
    // is unaffected unless the caller *was* that host.
    bleKeyboard.clearHostBinding();
    sendToHost("ACK:CMD:CLEARBOND");
    log_e("[ble] host binding cleared by CMD:CLEARBOND");
  } else if (data.startsWith("CMD:GET_BOND")) {
    // WS-321: report the current host binding. The address is masked after the
    // first two octets so the full BLE address never leaves the device.
    // WS-423: BOND_STATUS stays exactly `bound,<masked>` / `unbound` (the
    // WS-321 wire format). WS-410 used to comma-append the NimBLE bond state
    // to this line, which broke the old host's `split(",", 1)` — `addr` became
    // `AB12:**:**:**:**,peer_sec=1,nimble_bond=1`. The diagnostics now travel
    // on their own BOND_DIAG line, which old hosts ignore as an unknown line.
    if (bleKeyboard.isHostBound()) {
      uint8_t addr[6];
      if (bleKeyboard.getHostAddr(addr)) {
        char masked[32];
        snprintf(masked, sizeof(masked), "%02X%02X:**:**:**:**",
                 addr[0], addr[1]);
        sendToHost(String("BOND_STATUS:bound,") + masked);
      } else {
        sendToHost("BOND_STATUS:bound,<unavailable>");
      }
      sendToHost(String("BOND_DIAG:peer_sec=") + String(bleKeyboard.bondCount()) +
                 ",nimble_bond=" + (bleKeyboard.isHostBonded() ? "1" : "0"));
    } else {
      sendToHost("BOND_STATUS:unbound");
    }
  } else if (data.startsWith("CMD:OTA_END")) {
    // The host has pushed every byte. Verify the declared size and SHA256
    // before letting Update commit the image: a truncated or tampered stream
    // must never replace the running firmware.
    // NOTE: matched before CMD:OTA — "CMD:OTA_END".startsWith("CMD:OTA").
    if (!g_otaMode) {
      sendToHost("ACK:OTA:ERROR:not_active");
      return;
    }
    if (g_otaReceived != g_otaTotal) {
      log_e("[ota] size mismatch: %lu/%lu", (unsigned long)g_otaReceived,
            (unsigned long)g_otaTotal);
      otaAbort("size");
      return;
    }
    uint8_t digest[OTA_SHA_LEN];
    mbedtls_sha256_finish(&g_otaSha, digest);
    mbedtls_sha256_free(&g_otaSha);
    g_otaShaActive = false;
    if (memcmp(digest, g_otaShaExp, OTA_SHA_LEN) != 0) {
      log_e("[ota] SHA256 mismatch");
      otaAbort("hash");
      return;
    }
    // WS-433: flush the trailing partial block and read back every block it
    // put on the slot; the bytes still inside Update's buffer are written and
    // image-verified by end(true) right below.
    const char* wErr = otaWriteFinish();
    if (wErr) {
      log_e("[ota] write not verified: %s", wErr);
      otaAbort(wErr);
      return;
    }
    // Report the final confirmed offset before the DONE marker.
    sendToHost("ACK:OTA:" + String(g_otaReceived));
    if (Update.end(true)) {
      log_e("[ota] image verified, rebooting (%lu bytes in %lums)",
            (unsigned long)g_otaReceived, millis() - g_otaStart);
      sendToHost("ACK:OTA:DONE");
      delay(200);
      otaResetState();
      ESP.restart();
    } else {
      // Update.end(true) failed: the image failed ESP-IDF verification
      // (esp_image_verify) or the flash write did. Surface the concrete reason
      // as end_failed:<detail>(code) so the host can tell a corrupt/truncated
      // image apart from a flash error, and old hosts still match the
      // end_failed prefix.
      int code = Update.getError();
      const char* detail = otaUpdateErrorText(code);
      otaDiagReadback(code);
      log_e("[ota] Update.end failed (code %d: %s)", code, detail);
      String reason = String("end_failed:") + detail + "(" + String(code) + ")";
      otaAbort(reason.c_str());
    }
  } else if (data.startsWith("CMD:OTA_CANCEL")) {
    if (!g_otaMode) {
      sendToHost("ACK:OTA:ERROR:not_active");
      return;
    }
    otaAbort(nullptr);
    sendToHost("ACK:OTA:CANCEL");
  } else if (data == "CMD:OTA") {
    // Old (argument-less) form: the host must send size + SHA256 so the image
    // can be verified before it replaces the running firmware.
    sendToHost("ACK:OTA:ERROR:args");
  } else if (data.startsWith("CMD:OTA:")) {
    // Host-driven OTA entry point: CMD:OTA:<total_size>:<sha256_hex>.
    // Only accepted in normal (non-config) mode — the WiFi portal already has
    // its own /update page and OTA here would fight the softAP radio.
    if (g_configMode) {
      sendToHost("ACK:OTA:ERROR:config_mode");
      return;
    }
    if (g_otaMode) {
      sendToHost("ACK:OTA:ERROR:busy");
      return;
    }
    // Authorization: only the bound host that currently owns the HID link may
    // replace the firmware. An unbound deck (no WS-319 binding yet) still
    // requires a live HID primary connection.
    if (!bleKeyboard.isHostBound() || bleKeyboard.primaryConn() < 0) {
      log_e("[ota] rejected: not the bound/primary host (bound=%d primary=%d)",
            (int)bleKeyboard.isHostBound(), bleKeyboard.primaryConn());
      sendToHost("ACK:OTA:ERROR:not_bound");
      return;
    }

    String args = data.substring(8);        // after "CMD:OTA:"
    int colon = args.indexOf(':');
    if (colon <= 0) {
      sendToHost("ACK:OTA:ERROR:args");
      return;
    }
    long total = args.substring(0, colon).toInt();
    String shaHex = args.substring(colon + 1);
    shaHex.trim();
    uint8_t sha[OTA_SHA_LEN];
    if (total <= 0 || total > 4L * 1024 * 1024 || !otaParseSha256Hex(shaHex, sha)) {
      log_e("[ota] bad args (size=%ld sha_len=%u)", total, (unsigned)shaHex.length());
      sendToHost("ACK:OTA:ERROR:args");
      return;
    }

    g_otaMode = true;
    g_otaStart = millis();
    g_otaLastData = g_otaStart;
    g_otaTotal = (uint32_t)total;
    g_otaReceived = 0;
    g_otaAcked = 0;
    g_otaHdrLen = 0;
    g_otaHdrOk = false;
    otaResetSkip();
    otaWriteReset();   // WS-433: fresh block/verify bookkeeping per session
    memcpy(g_otaShaExp, sha, OTA_SHA_LEN);
    mbedtls_sha256_init(&g_otaSha);
    mbedtls_sha256_starts(&g_otaSha, 0);
    g_otaShaActive = true;
    bleConfig.setOtaMode(true);

    // WS-420: capacity + write-protect gate before a single byte is streamed.
    const char* gate = "ok";
    if (!otaFlashPrepare(esp_ota_get_next_update_partition(NULL), g_otaTotal, &gate)) {
      log_e("[ota] gate refused: %s", gate);
      otaAbort(gate);
      return;
    }

    // Exact size: Update checks it against the target partition up front.
    if (!Update.begin(g_otaTotal)) {
      log_e("[ota] Update.begin(%lu) failed", (unsigned long)g_otaTotal);
      otaAbort("begin_failed");
      return;
    }
    log_e("[ota] armed: %lu bytes, sha256=%s", (unsigned long)g_otaTotal, shaHex.c_str());
    sendToHost("ACK:CMD:OTA");
  } else if (data.startsWith("CMD:FLASHTEST")) {
    // WS-420 flash probes. "CMD:FLASHTEST" runs the full suite and ends with
    // the pattern/reboot persistence experiment; ":NORESTART" keeps the device
    // running. The reboot itself is deferred to loop() (WS-366).
    if (g_otaMode) {
      sendToHost("ACK:OTA:ERROR:busy");
      return;
    }
    bool restart = (data.indexOf("NORESTART") < 0);
    sendToHost("ACK:CMD:FLASHTEST");
    otaTestRun(restart ? "cmd" : "cmd_norestart", restart);
    if (restart) g_bootReq = BOOT_REBOOT;
  }

  if (data.startsWith("CFG:")) sendToHost("ACK:" + data.substring(0, 96));
}

static void parseSerialData() {
  if (!Serial.available()) return;
  String data = Serial.readStringUntil('\n');
  data.trim();
  if (data.length()) processCommand(data);
}

// === NVS bring-up (self-healing, same rationale as BindDeck) =============
static void ensureNvs() {
  esp_err_t err = nvs_flash_init();
  if (err == ESP_OK) { g_nvsOk = true; return; }
  log_e("[nvs] init failed (%d) - erasing NVS", (int)err);
  // WS-429: an erased NVS means the deck DID carry state before. The BLE layer
  // must read that as a lost identity, not as a brand-new device.
  g_nvsErased = true;
  if (nvs_flash_erase() == ESP_OK) {
    g_nvsOk = (nvs_flash_init() == ESP_OK);
  }
  log_e("[nvs] usable=%d", (int)g_nvsOk);
}

static void applyDeviceIdentity() {
  uint8_t mac[6];
  // ESP-IDF 5.x: esp_efuse_mac_get_default() is no longer the portable entry
  // point for the station MAC; esp_read_mac() covers every target.
  if (esp_read_mac(mac, ESP_MAC_WIFI_STA) != ESP_OK) memset(mac, 0, sizeof(mac));
  char suffix[5];
  snprintf(suffix, sizeof(suffix), "%02X%02X", mac[4], mac[5]);
  g_devId = suffix;
  g_bleName = String(FW_NAME_PREFIX) + "-" + g_devId;
  g_cfgApName = g_bleName;
  bleKeyboard.setName(g_bleName.c_str());
  log_e("[id] %s", g_bleName.c_str());
}

// === Deep-sleep wake sources (WS-542) =====================================
// Only pins in the RTC domain can wake the chip from deep sleep: the classic
// ESP32 has 0/2/4/12-15/25-27/32-39, the C3 has 0-5. Everything else on the
// deck - the encoder push (GPIO5 on the classic board, GPIO10 on the C3), the
// EC11 A/B lines (18/19, 20/21) and therefore the 12-key layout's fixed
// inputs 10-12 - simply cannot wake it. The mask is therefore derived from the
// *active* inputs of the current layout instead of one hard-coded pin (the old
// `esp_sleep_enable_ext0_wakeup(ENCODER_SW, 0)` pointed at GPIO5 on the
// classic board, which is not an RTC GPIO: the deck slept with no wake source
// at all and never came back).
//
// Classic ESP32 caveat (why ext1 alone is not enough): this chip's ext1 only
// offers ANY_HIGH (a pin must go HIGH) and ALL_LOW (EVERY selected pin must be
// LOW at the same time). There is no ANY_LOW - that arrived with the S2/S3/C6.
// Our keys are independent switches to GND, so one press only pulls ONE pin
// low and ext1 stays silent. The deck therefore also arms ext0 - the
// single-pin source, level-triggered LOW - on the first wake-capable input
// (key 1 in both default maps); that key is the one that wakes the deck on its
// own. The ext1 mask stays armed as well, so pressing every wake key at once
// also wakes it.
// GPIO the classic board armed with ext0, kept in RTC memory across deep sleep
// so the wake log can name it (-1 = cold boot / never armed).
RTC_DATA_ATTR static int g_ext0WakePin = -1;

static bool isWakeCapablePin(int pin) {
#ifdef TARGET_ESP32C3
  return pin >= 0 && pin <= 5;
#else
  if (pin < 0) return false;
  if (pin == 0 || pin == 2 || pin == 4) return true;
  if (pin >= 12 && pin <= 15) return true;
  if (pin >= 25 && pin <= 27) return true;
  return pin >= 32 && pin <= 39;
#endif
}

// Bit mask of the wake-capable pins among the inputs the current layout has.
// 0 means "nothing can wake this deck" - the caller must not sleep.
static uint64_t wakePinMask() {
  uint64_t mask = 0;
  for (int i = 0; i < inputCount(); i++) {
    int pin = inputPin(i);
    if (isWakeCapablePin(pin)) mask |= (1ULL << pin);
  }
  return mask;
}

// GPIO of the first active input that can wake the deck (input order, not pin
// order: key 1 must stay the designated key even though its GPIO is not the
// lowest one). -1 when the mask holds no input.
static int firstWakeInputPin(uint64_t mask) {
  for (int i = 0; i < inputCount(); i++) {
    int pin = inputPin(i);
    if (pin >= 0 && (mask & (1ULL << pin))) return pin;
  }
  return -1;
}

static String wakePinList(uint64_t mask) {
  String out;
  for (int pin = 0; pin < 64; pin++) {
    if (!(mask & (1ULL << pin))) continue;
    if (out.length()) out += ",";
    out += String(pin);
  }
  return out;
}

// Which pin woke us. Called at the very top of setup(), before BLE and before
// any other subsystem can bury the line, so the wake is the first evidence in
// the serial log after a sleep.
static void logWakeSource() {
  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  if (cause == ESP_SLEEP_WAKEUP_UNDEFINED) return;  // cold boot or reset
#ifdef TARGET_ESP32C3
  if (cause == ESP_SLEEP_WAKEUP_GPIO) {
    uint64_t status = esp_sleep_get_gpio_wakeup_status();
    for (int pin = 0; pin < 64; pin++) {
      if (status & (1ULL << pin)) {
        log_e("[sleep] wake gpio=%d", pin);
        return;
      }
    }
  }
#else
  if (cause == ESP_SLEEP_WAKEUP_EXT0) {
    // The ext0 pin is the designated key; it survives sleep in RTC memory.
    if (g_ext0WakePin >= 0) {
      log_e("[sleep] wake gpio=%d", g_ext0WakePin);
      return;
    }
  }
  if (cause == ESP_SLEEP_WAKEUP_EXT1) {
    uint64_t status = esp_sleep_get_ext1_wakeup_status();
    for (int pin = 0; pin < 64; pin++) {
      if (status & (1ULL << pin)) {   // lowest set bit first
        log_e("[sleep] wake gpio=%d", pin);
        return;
      }
    }
  }
#endif
  // Chip without a per-pin status (or an unexpected cause): the numeric cause
  // is still enough to tell "ext0/ext1/GPIO wake" from "power-on reset".
  log_e("[sleep] wake cause=%d", (int)cause);
}

// === Deep-sleep entry (WS-542 / WS-707) ===================================
// The one place that arms the wake sources and puts the chip to sleep. Two
// callers only: the idle timeout in loop() ("timeout") and CMD:SLEEPNOW via
// loop() ("host"). Sharing the code is the point - a manual sleep must never
// arm a different pin set than the automatic one, and every failure path below
// keeps the deck awake instead of sleeping without a wake source.
//
// WS-707: `reason` also decides what the host hears. The automatic path stays
// silent; a host request is answered with SLEEP:ok,wake=<pins> *before* the
// chip dies, or SLEEP:no_wake when the deck refuses and keeps running.
static void enterDeepSleep(const char* reason) {
  const bool manual = (strcmp(reason, "host") == 0);
  uint64_t wakeMask = wakePinMask();
  if (!wakeMask) {
    log_e("[sleep] skipped: no wake pin");
    if (manual) sendToHost("SLEEP:no_wake");   // still awake, say so
    g_lastActivity = millis();   // retry after another full timeout, no log spam
    return;
  }
#ifdef TARGET_ESP32C3
  esp_err_t rc = esp_deep_sleep_enable_gpio_wakeup(wakeMask, ESP_GPIO_WAKEUP_GPIO_LOW);
#else
  // ext1 covers every RTC GPIO at once; ALL_LOW keeps the "press = GND"
  // wiring of the keys (internal pull-ups are held through deep sleep).
  // ALL_LOW means *all* of them must be low, so it is armed for the
  // "press everything" case only - ext0 below is what makes a single key
  // press wake the deck.
  esp_err_t rc = esp_sleep_enable_ext1_wakeup(wakeMask, ESP_EXT1_WAKEUP_ALL_LOW);
  int keyPin = firstWakeInputPin(wakeMask);
  if (rc == ESP_OK && keyPin >= 0) {
    g_ext0WakePin = keyPin;
    rc = esp_sleep_enable_ext0_wakeup((gpio_num_t)keyPin, 0);
    if (rc != ESP_OK) g_ext0WakePin = -1;
  }
#endif
  if (rc != ESP_OK) {
    log_e("[sleep] wake source failed rc=%d", (int)rc);
    // Same answer as "no wake pin": this deck did NOT sleep. Only the two
    // documented replies exist, and staying awake is the part the UI acts on.
    if (manual) sendToHost("SLEEP:no_wake");
    g_lastActivity = millis();
    return;
  }
  // Keep the RTC pull-up enabled on every wake pin: a pressed key pulls
  // the line to GND and wakes the chip, while a floating line would wake
  // it immediately (the deck would reboot in a loop, never sleeping).
  // The classic ESP32 needs this explicitly - its RTC IO owns the pad
  // while the digital domain is off. The C3's RTC IO has no pull
  // resistors at all (SOC_RTCIO_INPUT_OUTPUT_SUPPORTED = 0); its keys
  // keep working through the GPIO configuration the board boots with.
#if SOC_RTCIO_INPUT_OUTPUT_SUPPORTED
  for (int pin = 0; pin < 64; pin++) {
    if (!(wakeMask & (1ULL << pin))) continue;
    rtc_gpio_pullup_en((gpio_num_t)pin);
    rtc_gpio_pulldown_dis((gpio_num_t)pin);
  }
#endif
  if (manual) {
    // Reply first, then let the notify leave the radio: the link dies the
    // instant the chip sleeps, so this order is not optional (WS-707).
    sendToHost(String("SLEEP:ok,wake=") + wakePinList(wakeMask));
    delay(250);
    log_e("[sleep] requested by host wake_gpio=%s", wakePinList(wakeMask).c_str());
  } else {
    log_e("[sleep] enter timeout=%lums wake_gpio=%s",
          sleepTimeoutMs, wakePinList(wakeMask).c_str());
  }
#ifndef TARGET_ESP32C3
  // Name the ext0 key explicitly: on this chip it is the only input that
  // wakes the deck when pressed alone.
  log_e("[sleep] single-key wake gpio=%d", g_ext0WakePin);
#endif
  delay(100);
  esp_deep_sleep_start();
}

// === setup / loop =========================================================
void setup() {
  Serial.begin(115200);
  Serial.setTimeout(10);
#ifdef TARGET_ESP32C3
  // USB CDC: never block the boot if the host is not reading the port.
  Serial.setTxTimeoutMs(0);
#endif

  // WS-420: the flash probe runs before anything else so the first lines of a
  // cold boot are its data points (and so the persistence marker is read
  // before any other code can touch the OTA slot). The short wait is USB-CDC
  // enumeration: without it the first lines fall into the void on the C3.
  delay(250);
  otaTestOnBoot();
  // WS-542: report the wake pin right after the probe, well before BLE starts.
  logWakeSource();

  // Config mode: hold the encoder push while powering on (~200 ms stable).
  // WS-499: this is input 9 in both layouts (encoder push / "button 10").
  // WS-321: a 5 s hold is a *separate* gesture that clears the host binding
  // without entering the portal. It takes priority over the 200 ms hold so a
  // user who really wants the portal can release before 5 s.
  pinMode(ENCODER_SW, INPUT_PULLUP);
  delay(5);
  bool swLowAtBoot = (digitalRead(ENCODER_SW) == LOW);

  // Boot-loop guard. RTC memory survives a software reset (but not a power
  // cycle); the magic invalidates it after a real power-on. Four boots without
  // ever reaching 30 s of uptime means something restarts the device, so the
  // next boot skips config mode and the portal gesture and just runs normally.
  if (g_bootMagic != BOOT_MAGIC) {
    g_bootMagic = BOOT_MAGIC;
    g_bootCount = 0;
  }
  g_bootCount++;
  // WS-429: remember that this deck already booted in this power cycle - a
  // first boot stores the IRK, so a later boot without an IRK means the
  // identity was lost (the field log: "bootCount=2" + "irk NOT_FOUND").
  g_deckRebooted = (g_bootCount > 1);
  // WS-445: keep this boot's number for CMD:SYSINFO before the guard zeroes it.
  g_bootSeq = g_bootCount;
  if (g_bootCount >= 4) {
    g_safeMode = true;
    g_bootCount = 0;
  }
  esp_reset_reason_t rr = esp_reset_reason();
  log_e("[boot] reset=%d bootCount=%u safe=%d sw=%d", (int)rr, g_bootCount,
        (int)g_safeMode, (int)swLowAtBoot);

  bool heldAtBoot = false;
  bool clearBindingAtBoot = false;
  if (!g_safeMode) {
    // WS-419c: the bind-window gesture is encoder + key 1 held together. Key 1
    // on its own proved unreliable to hit at power-on; pairing it with the
    // encoder reuses the hold that already opened the portal and makes the
    // gesture deliberate. Key 1's pin is probed from NVS read-only here because
    // loadConfig() runs later and writes.
    int bootKey1Pin = DEFAULT_BUTTON_PINS[0];
    {
      Preferences probe;
      if (probe.begin("binddecklite", true)) {
        bootKey1Pin = probe.getInt("pin0", bootKey1Pin);
        probe.end();
      }
    }
    pinMode(bootKey1Pin, INPUT_PULLUP);

    int low = 0, high = 0;
    int stableLowMs = 0;
    int bothLowMs = 0;
    // Up to 6 s: 200 ms debounce + up to 5 s of stable hold.
    for (int i = 0; i < 300; i++) {
      const bool encLow  = (digitalRead(ENCODER_SW) == LOW);
      const bool key1Low = (digitalRead(bootKey1Pin) == LOW);

      // WS-419c: encoder + key 1 -> bluetooth config mode. Checked first so it
      // wins over both the portal and the clear-binding gestures.
      if (encLow && key1Low) {
        bothLowMs += 20;
        if (bothLowMs >= 200) {
          g_bindWindowAtBoot = true;
          break;
        }
      } else {
        bothLowMs = 0;
      }

      if (encLow) {
        low++;
        high = 0;
        if (low >= 10) {              // stable low for ~200 ms
          stableLowMs += 20;
          if (stableLowMs >= 5000) {  // 5 s hold -> clear binding only
            clearBindingAtBoot = true;
            break;
          }
        }
      } else {
        if (low >= 10) {              // was stable low, released before 5 s
          heldAtBoot = true;          // -> portal
          break;
        }
        low = 0;
        stableLowMs = 0;
        if (++high >= 30) break;
        if (high >= 3) low = 0;
      }
      delay(20);
    }
    if (g_bindWindowAtBoot) {
      log_e("[ble] encoder + key 1 held at boot -> bluetooth config mode (2 min bind window)");
    }
  }

  ensureNvs();

  // WS-321: 5 s boot hold clears the host binding. Done after NVS is up (the
  // clear helper only touches NVS) and before BLE begins, so the next HID
  // subscription sees no binding and any central may become the host.
  if (clearBindingAtBoot) {
    log_e("[ble] host binding cleared by boot gesture");
    bleKeyboard.clearHostBinding();
  }

  applyDeviceIdentity();
  loadConfig();

  if (g_nvsOk) {
    preferences.begin("binddecklite", true);
    bool force = preferences.getBool("forceCfg", false);
    preferences.end();
    if (force) {
      preferences.begin("binddecklite", false);
      preferences.putBool("forceCfg", false);
      preferences.end();
      heldAtBoot = true;
      log_e("[cfg] portal requested by host");
    }
  }

  g_configMode = heldAtBoot;
  if (g_configMode) {
    g_configModeStart = millis();
    g_configDeadline = g_configModeStart + CONFIG_MODE_MS;  // WS-602
    log_e("[cfg] CONFIG MODE - AP + portal, BLE deferred");
    setupProvisioning();
  } else {
    log_e("[cfg] normal mode - BLE only, WiFi off");
  }

  // Encoder + buttons. WS-499: in the 12-key layout the A/B lines are plain
  // buttons, so they are pulled up by applyButtonPins() like any other input;
  // only the push line keeps an unconditional pull-up (it is input 9 in both
  // layouts and the boot/portal gesture reads it directly).
  pinMode(ENCODER_SW, INPUT_PULLUP);
  if (encOn) {
    pinMode(ENCODER_CLK, INPUT_PULLUP);
    pinMode(ENCODER_DT, INPUT_PULLUP);
  }
  encoderTimerSetEnabled(encOn);
  applyButtonPins();
  g_lastActivity = millis();

  // BLE is deferred in config mode: the softAP and BLE share one radio.
  bleConfig.onCommand = [](const String& cmd) {
    log_e("[cfg ble] rx: %s", cmd.c_str());
    processCommand(cmd);
  };
  // OTA binary data: the PC writes raw firmware bytes during CMD:OTA.
  bleConfig.onOtaData = [](const uint8_t* data, size_t len) {
    if (!g_otaMode || len == 0) return;

    // Inter-chunk timeout: 30 s without a byte cancels the session.
    if (millis() - g_otaLastData > OTA_TIMEOUT_MS) {
      otaAbort("timeout");
      return;
    }
    g_otaLastData = millis();

    if (len > OTA_CHUNK_MAX) {
      log_e("[ota] chunk too big: %u bytes", (unsigned)len);
      sendToHost("ACK:OTA:ERROR:chunk_too_big");
      return;
    }
    if (g_otaReceived + len > g_otaTotal) {
      log_e("[ota] stream exceeds declared size");
      otaAbort("size");
      return;
    }

    // Keep the first 16 bytes for the WS-378 readback probe: they are the same
    // bytes the Update library stashes in its private _skipBuffer.
    otaCaptureSkip(data, len);

    // App-image header check. A BLE write can be smaller than the 0x24 bytes
    // we need (small MTU), so collect the first bytes across writes and
    // validate as soon as they are complete. A rejection aborts the update,
    // leaving the running firmware in place.
    //   offset 0x00: 0xE9 ESP image magic
    //   offset 0x20: 0xABCD5432 esp_app_desc_t magic (app images only; a
    //                bootloader / merged image has no app descriptor there)
    if (!g_otaHdrOk) {
      size_t need = sizeof(g_otaHdr) - g_otaHdrLen;
      size_t take = (len < need) ? len : need;
      memcpy(g_otaHdr + g_otaHdrLen, data, take);
      g_otaHdrLen += take;
      if (g_otaHdrLen == sizeof(g_otaHdr)) {
        if (g_otaHdr[0] != 0xE9 ||
            g_otaHdr[0x20] != 0x32 || g_otaHdr[0x21] != 0x54 ||
            g_otaHdr[0x22] != 0xCD || g_otaHdr[0x23] != 0xAB) {
          log_e("[ota] not an app image (bad header)");
          otaAbort("not_app_image");
          return;
        }
        g_otaHdrOk = true;
      }
    }

    // WS-433: verified write. Every 4 KB block is read back through
    // esp_partition_read and, when the slot did not keep it, erased and
    // reprogrammed page by page before the next block is accepted. Only a
    // second mismatch aborts, so a slot that takes the bytes late still
    // commits instead of failing the whole 1.35 MB stream.
    const char* wErr = otaWrite(data, len);
    if (wErr) {
      log_e("[ota] write not verified: %s (%lu/%lu bytes)", wErr,
            (unsigned long)g_otaReceived, (unsigned long)g_otaTotal);
      otaAbort(wErr);
      return;
    }
    mbedtls_sha256_update(&g_otaSha, data, len);
    g_otaReceived += len;

    // WS-420: read the first flushed block back instead of trusting the
    // ESP_OK from esp_ota_write(). Fail fast (and say why) rather than
    // streaming the remaining ~1.3 MB into a slot that is not taking writes.
    if (!otaVerifyFirstBlock()) {
      log_e("[ota] aborting: streamed bytes are not on the slot");
      otaAbort("flash_not_written");
      return;
    }

    // Windowed ACK: one notification per OTA_ACK_WINDOW bytes (plus the final
    // byte) instead of one per chunk — the host pipelines and only stalls
    // when this counter stops advancing.
    if (g_otaReceived - g_otaAcked >= OTA_ACK_WINDOW || g_otaReceived == g_otaTotal) {
      g_otaAcked = g_otaReceived;
      sendToHost("ACK:OTA:" + String(g_otaReceived));
    }
  };

  // A drop mid-OTA must abort immediately instead of waiting for the 30 s
  // timeout: the host is gone, so nothing will flush the remaining bytes.
  bleConfig.onDisconnect = []() {
    if (g_otaMode) {
      log_e("[ota] link lost mid-update");
      otaAbort(nullptr);
    }
  };
  if (g_nvsOk && !g_configMode) {
    bleKeyboard.begin(bootFacts());
    g_bleStarted = true;
  }
}

void loop() {
  // Reaching 30 s of uptime means the boot was healthy; forget the loop count.
  static bool bootCountCleared = false;
  if (!bootCountCleared && millis() > 30000) {
    bootCountCleared = true;
    g_bootCount = 0;
  }

  // ---- deferred boot (WS-366) -------------------------------------------
  // Armed by CMD:BOOT_CFG / CMD:REBOOT (NimBLE task) or the encoder
  // double-click (esp_timer task). Only loop() touches NVS + BLE notify +
  // ESP.restart, so the forceCfg write is serialized with every other
  // preferences access and cannot be lost before reset.
  if (g_bootReq != BOOT_NONE) {
    BootReq r = g_bootReq;
    g_bootReq = BOOT_NONE;
    if (r == BOOT_CFG) {
      preferences.begin("binddecklite", false);
      preferences.putBool("forceCfg", true);
      preferences.end();
      sendToHost("ACK:CMD:BOOT_CFG");
    } else {
      sendToHost("ACK:CMD:REBOOT");
    }
    delay(250);   // let the loop-task ACK/notify flush before reset
    ESP.restart();
  }

  // ---- WS-707: deferred manual sleep -------------------------------------
  // Armed by CMD:SLEEPNOW on the NimBLE task. Consumed here, before the OTA /
  // config-mode early returns, so a request that cannot be honoured is dropped
  // instead of firing later behind the user's back.
  if (g_sleepReq) {
    g_sleepReq = false;
    if (g_configMode || g_otaMode) {
      // Sleeping would end the portal / abort the flash write mid-image.
      log_e("[sleep] request dropped (config=%d ota=%d)",
            (int)g_configMode, (int)g_otaMode);
    } else {
      enterDeepSleep("host");
    }
  }

  // ---- WS-410: deferred bond/BLE work ----------------------------------
  // Armed by onDisconnect self-heal or CMD:CLEARBOND (both run on the NimBLE
  // task, where an HCI unpair + NVS write is unsafe). Drain it here on the
  // Arduino loop task.
  if (g_bleStarted) {
    processPendingBleWork();
  }

  // ---- OTA mode ----------------------------------------------------------
  // While the host is flashing firmware the CFG characteristic carries binary
  // data (handled by onOtaData on the NimBLE task), so this loop has nothing
  // to do except watch the 30 s timeout and stay out of the way of the
  // buttons / encoder / serial paths.
  if (g_otaMode) {
    // Inter-chunk timeout: the clock restarts on every received write, so a
    // long transfer is fine and only a stalled one is cancelled.
    if (millis() - g_otaLastData > OTA_TIMEOUT_MS) {
      otaAbort("timeout");
    }
    delay(10);
    return;
  }

  // ---- config mode -------------------------------------------------------
  if (g_configMode) {
    cfgServer.handleClient();
    // WS-631: collect a scan started by POST /wifi/scan. Runs here, on the
    // Arduino loop task, so the HTTP callback never waits for the radio.
    loopPortalScan();
    loopWiFi();
    // WS-551: POST /exit deadline. The 200 is already queued on the socket;
    // hand the restart to the deferred-boot block above (never restart from
    // the WebServer callback). Both exits go through g_bootReq, so the deck
    // reboots with the same "back to BLE" result as the long press, and no NVS
    // value (WiFi credentials, pins, host binding) is touched.
    if (g_portalExitAt && (long)(millis() - g_portalExitAt) >= 0) {
      g_portalExitAt = 0;
      log_e("[cfg] leave reason=exit duration=%lu", millis() - g_configModeStart);
      g_bootReq = BOOT_REBOOT;
    }
    static unsigned long exitHold = 0;
    if (digitalRead(ENCODER_SW) == LOW) {
      if (exitHold == 0) {
        exitHold = millis();
        // WS-504: on a 12-key deck this line is a plain button ("第 10 键"), so
        // report it to the self-check. In the encoder layout it is the encoder
        // push, which belongs to the exit gesture and is out of scope.
        if (!encOn) recordInputPress(9);
      }
      else if (millis() - exitHold >= CONFIG_EXIT_MS) {
        log_e("[cfg] leave reason=long-press duration=%lu", millis() - g_configModeStart);
        WiFi.mode(WIFI_OFF);
        g_configMode = false;
        g_lastActivity = millis();
        exitHold = 0;
      }
    } else {
      exitHold = 0;
    }
    // WS-602: the deadline (not the start) decides the timeout, so /extend and
    // the 30-min cap work even when nobody ever opens the page.
    if (g_configMode && (long)(millis() - g_configDeadline) >= 0) {
      log_e("[cfg] leave reason=timeout duration=%lu", millis() - g_configModeStart);
      WiFi.mode(WIFI_OFF);
      g_configMode = false;
      g_lastActivity = millis();
    }
  }

  if (!g_configMode && g_nvsOk && !g_bleStarted) {
    applyDeviceIdentity();   // re-assert the name before the deferred begin()
    bleKeyboard.begin(bootFacts());
    g_bleStarted = true;
    if (g_bindWindowAtBoot) bleKeyboard.openBindWindow(120000);
    log_e("[cfg] BLE started after config mode");
  }

  // ---- buttons -----------------------------------------------------------
  // WS-499: 0..8 always, plus 10/11 in the 12-key layout. Index 9 has its own
  // debouncer below because it also carries the portal gesture.
  for (int i = 0; i < inputCount(); i++) {
    if (!inputUsesSwitch(i)) continue;
    switches[i].update();
    if (switches[i].pressed()) {
      g_lastActivity = millis();
      // WS-504: feed the portal self-check. Same debounced edge as the HID
      // send below, so the portal sees exactly the presses the host app would.
      recordInputPress(i);
      // WS-429: the user is at the deck -> do not make them wait out a
      // stale-peer advertising backoff.
      bleKeyboard.notifyUserActivity();
      log_e("[btn] %d (ble=%d)", i, (int)bleKeyboard.isConnected());
      sendKeyForInput(i);
      sendToHost("BTN:" + g_devId + ":" + String(i));
    }
  }

  // ---- encoder push (input 9): key + portal gesture ----------------------
  // WS-499: index 9 is the same physical line in both layouts (encoder push,
  // or "button 10" on a 12-key deck), so this block - and therefore the whole
  // portal gesture - is shared unchanged.
  // The portal gesture is a DOUBLE-CLICK. It is armed only after the pin has
  // been seen idle (HIGH) at least once, so a permanently-LOW pin can never
  // reboot the device in a loop.
  if (!g_configMode) {
    static bool lastRaw = false;
    static bool stable = false;
    static unsigned long rawChangeAt = 0;
    static unsigned long lastPressAt = 0;
    bool raw = (digitalRead(ENCODER_SW) == LOW);
    if (!raw) g_encSeenIdle = true;
    if (raw != lastRaw) { lastRaw = raw; rawChangeAt = millis(); }
    if (millis() - rawChangeAt >= DEBOUNCE_MS && stable != raw) {
      stable = raw;
      if (stable) {
        unsigned long now = millis();
        // Never restart during the first 10 s of a boot: even a wiring fault
        // must not be able to turn the device into a reset loop.
        bool armed = g_encSeenIdle && !g_safeMode && millis() > 10000;
        if (armed && gestureEnabled && lastPressAt != 0 && (now - lastPressAt) <= DOUBLE_CLICK_MS) {
          log_e("[cfg] encoder double-click -> reboot into portal");
          // WS-366: this runs on the esp_timer task. Only arm the deferred boot;
          // loop() writes forceCfg and restarts from the safe Arduino task.
          g_bootReq = BOOT_CFG;
        }
        lastPressAt = now;
        g_lastActivity = now;
        bleKeyboard.notifyUserActivity();   // WS-429: user present -> resume advertising
        log_e("[btn] input 9%s%s", encOn ? " (encoder push)" : " (button 10)",
              gestureEnabled ? "" : " (portal gesture disabled)");
        sendKeyForInput(9);
        sendToHost("BTN:" + g_devId + ":9");
      }
    }
  }

  // ---- encoder rotation (encoder layout only) ----------------------------
  if (encOn) {
    static int lastSteps = 0;
    int cur = encoderSteps;
    if (cur / 4 != lastSteps / 4) {
      int diff = cur / 4 - lastSteps / 4;
      if (diff > 3) diff = 3;
      if (diff < -3) diff = -3;
      for (int i = 0; i < abs(diff); i++) {
        handleEncoderAction(diff > 0);
        delay(15);
      }
      lastSteps = cur;
      g_lastActivity = millis();
    }
  }

  // ---- keep discoverable for the host app --------------------------------
  {
    static unsigned long lastAdv = 0;
    if (!g_configMode && millis() - lastAdv > 1500) {
      lastAdv = millis();
      bleKeyboard.keepAdvertising();
    }
  }

  // ---- serial CFG (classic ESP32 console / USB) --------------------------
  if (!g_configMode) parseSerialData();

  // ---- deep sleep --------------------------------------------------------
  if (bleKeyboard.isConnected()) g_lastActivity = millis();
  if (!g_configMode && sleepEnabled && (millis() - g_lastActivity >= sleepTimeoutMs)) {
    // WS-542 / WS-707: arming + the "never without a wake source" rule live in
    // enterDeepSleep(), shared with the manual CMD:SLEEPNOW path.
    enterDeepSleep("timeout");
  }
}
