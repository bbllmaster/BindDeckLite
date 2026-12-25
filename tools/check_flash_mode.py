#!/usr/bin/env python3
"""Guard WS-377: the C3 app must use the same flash config as its bootloader.

Root cause of the long-standing ``Update.end()`` -> ``read_error(3)`` on 16 MB
C3 boards (WS-377):

    [env:esp32c3_16mb] never pinned ``board_build.flash_mode``, so the app
    inherited the pioarduino default (QIO) while the dedicated 16 MB
    bootloader in ``bl_idf/`` runs DIO (``CONFIG_ESPTOOLPY_FLASHMODE_DIO=y``).

With that mismatch the runtime flash *read* path is wrong: ``esp_flash_read()``
/ ``esp_partition_read()`` return 0xFF (or stale-looking bytes) for **every**
address -- including the bootloader at 0x0 and the running app's own header.
Writes land perfectly; the read-back verification is what lies.  Symptoms
that all traced back to this one line:

  * ``Update.end()`` -> ``read_error(3)`` (the slot header reads back as 0xFF);
  * the ``[ota][wt]`` probe -> ``verdict=flash_write_dead`` for app1 *and*
    storage at 1/256/4080 bytes, raw ``esp_flash_write`` included;
  * NVS silently never persisted (``CFG:ENC:3`` applied, ACKed, gone after
    reboot), which also reset the BLE identity on every boot.

Confirmed on hardware: with ``board_build.flash_mode = dio`` the driver reports
``read_mode=3`` instead of 5, every read-back matches, NVS persists, and a full
1.35 MB ``Update`` run completes with ``end(true) == true``.

This checker fails on the pre-fix tree and on any later change that drops the
pin or lets the app and bootloader drift apart again.  It reads the production
configuration files, not a copy of them.

WS-811 extended it to the 4 MB path: ``c3`` and the ``c3_dio`` fallback are
merged at the frequency declared in ``tools/build_release.py``, so the Arduino
env that compiles their app (``[env:esp32c3]``) must pin ``board_build.f_flash``
to the same value.  That makes a bare ``pio run -e esp32c3`` fail the check when
the pin drifts, instead of finding out only when the package is assembled.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Read the release target table instead of restating its values here: a plain
# `pio run -e esp32c3` must fail this check when the app's flash frequency
# drifts away from what tools/build_release.py merges around it (WS-811).
sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_release  # noqa: E402

ENV = "esp32c3_16mb"
#: Every 16 MB board runs the bl_idf bootloader, so these are the values the
#: app must match.  Keep in sync with bl_idf/sdkconfig.defaults.
BOOTLOADER = {
    "mode": "dio",
    "freq": "40m",
    "size": "16mb",
}

#: Targets built from an Arduino env: their merged package declares a flash
#: frequency, and the app image inside it must agree (the second-stage
#: bootloader takes the runtime flash config from the app header).
TARGET_ENVS = {"c3": "esp32c3", "c3_dio": "esp32c3"}


def env_block(ini: str, name: str) -> str | None:
    m = re.search(rf"^\[env:{re.escape(name)}\]\s*$(.*?)(?=^\[|\Z)", ini, re.S | re.M)
    return m.group(1) if m else None


def kv(block: str, key: str) -> str | None:
    m = re.search(rf"^{re.escape(key)}\s*=\s*(\S+)", block, re.M)
    return m.group(1) if m else None


def freq_to_token(value: str) -> str:
    """``40000000L`` -> ``40m`` so platformio.ini and sdkconfig can be compared."""
    m = re.match(r"^(\d+)", value.strip())
    if not m:
        return value.strip().lower()
    hz = int(m.group(1))
    if hz % 1_000_000 == 0:
        return f"{hz // 1_000_000}m"
    return f"{hz}hz"


def check(root: Path = ROOT) -> list[str]:
    problems: list[str] = []

    ini_path = root / "platformio.ini"
    boot_path = root / "bl_idf" / "sdkconfig.defaults"
    boot16_path = root / "bl_idf" / "sdkconfig.defaults.16mb"
    boot4_path = root / "bl_idf" / "sdkconfig.defaults.4mb"
    if not ini_path.is_file():
        return [f"missing {ini_path}"]
    if not boot_path.is_file():
        return [f"missing {boot_path}"]
    for overlay in (boot16_path, boot4_path):
        if not overlay.is_file():
            return [f"missing {overlay}"]

    ini = ini_path.read_text(encoding="utf-8")
    boot = boot_path.read_text(encoding="utf-8")
    boot16 = boot16_path.read_text(encoding="utf-8")
    boot4 = boot4_path.read_text(encoding="utf-8")

    # 1) the bootloader is the reference, and it must stay DIO/40M, with the
    #    flash size pinned per environment (the overlays are what differ).
    if "CONFIG_ESPTOOLPY_FLASHMODE_DIO=y" not in boot:
        problems.append("bl_idf: bootloader is no longer DIO (CONFIG_ESPTOOLPY_FLASHMODE_DIO)")
    if "CONFIG_ESPTOOLPY_FLASHFREQ_40M=y" not in boot:
        problems.append("bl_idf: bootloader is no longer 40 MHz (CONFIG_ESPTOOLPY_FLASHFREQ_40M)")
    if "CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y" not in boot16:
        problems.append("bl_idf: 16 MB environment no longer pins 16 MB "
                        "(sdkconfig.defaults.16mb)")
    if "CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y" not in boot4:
        problems.append("bl_idf: 4 MB environment no longer pins 4 MB "
                        "(sdkconfig.defaults.4mb)")

    # 2) every 4 MB C3 target must be merged at the frequency/mode its Arduino
    #    env compiles the app at (WS-811 / WS-844). Both checks read the
    #    production target table, so a drift in either place is caught by a
    #    plain `pio run`.
    checked_mode_envs: set[str] = set()
    for target_name, env_name in TARGET_ENVS.items():
        target = build_release.TARGETS[target_name]
        app_block = env_block(ini, env_name)
        if app_block is None:
            problems.append(f"platformio.ini: no [env:{env_name}] for target {target_name}")
            continue
        app_freq = kv(app_block, "board_build.f_flash")
        if app_freq is None:
            problems.append(
                f"[env:{env_name}] sets no board_build.f_flash, but "
                f"tools/build_release.py merges {target_name} at "
                f"{target['flash_freq']}"
            )
        else:
            got = freq_to_token(app_freq)
            if got != target["flash_freq"]:
                problems.append(
                    f"[env:{env_name}] board_build.f_flash = {app_freq!r} ({got}), "
                    f"but tools/build_release.py merges {target_name} at "
                    f"{target['flash_freq']}"
                )
        # WS-844: flash_mode must be pinned explicitly too — inheriting the
        # board default (QIO) breaks the runtime flash read path (WS-377).
        if env_name in checked_mode_envs:
            continue
        checked_mode_envs.add(env_name)
        want_mode = target.get("flash_mode", "dio").lower()
        app_mode = kv(app_block, "board_build.flash_mode")
        if app_mode is None:
            problems.append(
                f"[env:{env_name}] sets no board_build.flash_mode, but "
                f"tools/build_release.py merges {target_name} with flash_mode "
                f"{want_mode}"
            )
        elif app_mode.strip().lower() != want_mode:
            problems.append(
                f"[env:{env_name}] board_build.flash_mode = {app_mode!r}, but "
                f"tools/build_release.py merges {target_name} with flash_mode "
                f"{want_mode}"
            )

    # 3) the app env must match it explicitly
    block = env_block(ini, ENV)
    if block is None:
        problems.append(f"platformio.ini: no [env:{ENV}] section")
        return problems

    mode = kv(block, "board_build.flash_mode")
    if mode is None:
        problems.append(
            f"[env:{ENV}] sets no board_build.flash_mode: the app falls back to "
            "the platform default (QIO), which does not match the DIO bootloader "
            "and breaks the runtime flash read path (WS-377)"
        )
    elif mode.strip().lower() != BOOTLOADER["mode"]:
        problems.append(
            f"[env:{ENV}] board_build.flash_mode = {mode!r}, bootloader is "
            f"{BOOTLOADER['mode']!r}"
        )

    raw_freq = kv(block, "board_build.f_flash")
    if raw_freq is None:
        problems.append(f"[env:{ENV}] sets no board_build.f_flash")
    else:
        got = freq_to_token(raw_freq)
        if got != BOOTLOADER["freq"]:
            problems.append(
                f"[env:{ENV}] board_build.f_flash = {raw_freq!r} ({got}), "
                f"bootloader is {BOOTLOADER['freq']}"
            )

    raw_size = kv(block, "board_upload.flash_size")
    if raw_size is None:
        problems.append(f"[env:{ENV}] sets no board_upload.flash_size")
    elif raw_size.strip().lower() != BOOTLOADER["size"]:
        problems.append(
            f"[env:{ENV}] board_upload.flash_size = {raw_size!r}, bootloader is "
            f"{BOOTLOADER['size']}"
        )

    return problems


def main(argv: list[str]) -> int:
    root = Path(argv[1]).resolve() if len(argv) > 1 else ROOT
    problems = check(root)
    if problems:
        print("FAIL: C3 app / bootloader flash configuration mismatch")
        for p in problems:
            print(f"  - {p}")
        return 1
    print(f"OK: [env:{ENV}] matches the bl_idf bootloader (dio/40m/16MB);")
    print("    c3 / c3_dio merged frequency matches [env:esp32c3] f_flash")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
