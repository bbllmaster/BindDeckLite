#!/usr/bin/env python3
"""Build BindDeckLite firmware images for release.

Produces, for each target (classic ESP32 + ESP32-C3):
  * merged_<target>_v<ver>.bin  — bootloader + partition table + otadata +
    app, flashed from 0x0 in one shot (esptool write_flash 0x0 file.bin)
  * ota_<target>_v<ver>.bin     — app-only image for the config-mode OTA page

Usage:
  python tools/build_release.py [--skip-build] [--target <name> ...]

  --target may be given several times to build only the chosen targets
  (esp32 | c3 | c3_dio | c3_16mb); default = all. The flag lets CI build a
  single target without re-running the whole matrix, e.g. after a targeted
  change to one partition table.

Every merged image is validated before it is moved into dist/ (WS-811): the
partition table at 0x8000 must carry the 0xAA50 magic and the image headers
must declare the flash mode/size/frequency the target table promises. A bad
image aborts the build instead of producing a package that cannot boot.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
PIO_HOME = os.path.expanduser("~/.platformio")

# Built by bl_idf (ESP-IDF 5.x): the stock Arduino bootloader is compiled for
# 4 MB flash, which the 16 MB C3 module rejects (WS-278/WS-279). The 4 MB entry
# is the same project with a 4 MB flash header - it backs the c3_dio fallback
# package for DIO batches whose stock bootloader cannot boot (WS-811).
IDF_BOOTLOADERS = {
    "16MB": {
        "env": "idf",
        "path": os.path.join(ROOT, "bl_idf", ".pio", "build", "idf", "bootloader.bin"),
    },
    "4MB": {
        "env": "idf_4mb",
        "path": os.path.join(ROOT, "bl_idf", ".pio", "build", "idf_4mb", "bootloader.bin"),
    },
}

TARGETS = {
    "esp32": {
        "env": "esp32dev",
        "chip": "esp32",
        "name": "esp32",
        "flash_freq": "40m",
        # Measured on the real artifact: the esp32dev app image header is
        # already DIO / 4 MB / 40 MHz; only the merged bootloader header is
        # rewritten by merge_bin.
        "app_flash_mode": "dio",
        "app_flash_size": "4MB",
        "bootloader_offset": "0x1000",
        "boot_app0_offset": "0xd000",   # otadata starts at 0xd000 on this table
    },
    # C3 4 MB modules: also 40 MHz DIO (WS-811). The 80 MHz package boot-looped
    # on a batch of DIO parts with "partition 0 invalid magic number" — the
    # bootloader ran but could not read 0x8000 reliably. The 16 MB path had
    # already been pinned to 40 MHz for the same reason; this makes the 4 MB
    # package conservative too, and matches [env:esp32c3] in platformio.ini,
    # which pins both board_build.f_flash = 40000000L and
    # board_build.flash_mode = dio (the latter added by WS-811 so the app no
    # longer inherits the board default), so the app image header carries the
    # same values the merged bootloader header declares.
    "c3": {
        "env": "esp32c3",
        "chip": "esp32c3",
        "name": "c3",
        "flash_freq": "40m",
        "flash_mode": "dio",
        "app_flash_mode": "dio",
        "app_flash_size": "4MB",
        "bootloader_offset": "0x0",
        "boot_app0_offset": "0xe000",
    },
    # 16 MB C3 modules: 3 MB OTA slots, 40 MHz DIO (conservative). Uses the
    # custom IDF 5 bootloader (16 MB flash header + CONFIG_SPI_FLASH_ROM_IMPL).
    "c3_16mb": {
        "env": "esp32c3_16mb",
        "chip": "esp32c3",
        "name": "c3_16mb",
        "flash_freq": "40m",
        "flash_size": "16MB",
        "app_flash_mode": "dio",
        "app_flash_size": "16MB",
        "bootloader_offset": "0x0",
        "boot_app0_offset": "0xe000",
        "bootloader": IDF_BOOTLOADERS["16MB"]["path"],
        "bootloader_size": "16MB",
    },
    # Fallback package for 4 MB C3 boards with a DIO flash batch that cannot
    # boot the stock Arduino bootloader (WS-811): the same app as "c3", but
    # merged with the 4 MB ESP-IDF bootloader (bl_idf -e idf_4mb) instead of
    # the Arduino one. It is additive: "c3" stays the default package, and the
    # OTA image is not duplicated because the app bytes are identical.
    "c3_dio": {
        "env": "esp32c3",
        "chip": "esp32c3",
        "name": "c3_dio",
        "flash_freq": "40m",
        "flash_mode": "dio",
        "flash_size": "4MB",
        "app_flash_mode": "dio",
        "app_flash_size": "4MB",
        "bootloader_offset": "0x0",
        "boot_app0_offset": "0xe000",
        "bootloader": IDF_BOOTLOADERS["4MB"]["path"],
        "bootloader_size": "4MB",
        "ota": False,   # same app as c3 -> the c3 OTA package covers both
    },
}

# ESP image header: byte 3 high nibble = flash size code.
FLASH_SIZE_CODES = {0: "1MB", 1: "2MB", 2: "4MB", 3: "8MB", 4: "16MB",
                    5: "32MB", 6: "64MB", 7: "128MB"}

# --- merged image self-check (WS-811) ----------------------------------------
#
# A C3 4 MB board boot-looped with ``partition 0 invalid magic number 0xfcdf``:
# the bootloader started but read garbage at 0x8000. The image shipped DIO at
# 80 MHz, so the *artifact* - not just the code - is part of the contract.
# These checks run on the merged file before it is allowed into dist/, so a
# wrong flash parameter can never reach a release again.
PARTITION_TABLE_OFFSET = 0x8000
# ESP_PARTITION_MAGIC is the uint16 0x50AA, so the bytes on flash are AA 50
# (verified against the real partitions.bin: "aa 50 01 02 ..."). The bootloader
# log quotes the same number the other way round ("invalid magic number 0xfcdf"
# means the bytes there were df fc).
PARTITION_TABLE_MAGIC = b"\xAA\x50"
IMAGE_MAGIC = 0xE9
APP_OFFSET = 0x10000

# esp_image_header_t (esp_image_format.h) is: byte 0 magic, byte 1 segment
# count, byte 2 spi_mode, byte 3 spi_speed | spi_size << 4. esptool packs and
# unpacks exactly that (cmds.py: ``img_flash_freq = byte3 & 0x0F``,
# ``img_flash_size = byte3 & 0xF0``), i.e. the frequency and the size code are
# the two nibbles of byte 3 - not byte 2's high nibble.
FLASH_MODE_CODES = {0: "qio", 1: "qout", 2: "dio", 3: "dout"}
FLASH_MODE_NAMES = {v: k for k, v in FLASH_MODE_CODES.items()}
FLASH_FREQ_CODES = {0x0: "40m", 0x1: "26m", 0x2: "20m", 0xF: "80m"}
FLASH_FREQ_NAMES = {v: k for k, v in FLASH_FREQ_CODES.items()}
FLASH_SIZE_NAMES = {v: k for k, v in FLASH_SIZE_CODES.items()}


def _read_at(path, offset, size):
    with open(path, "rb") as f:
        f.seek(offset)
        return f.read(size)


def _image_params(path, offset):
    """Return ``(mode, size, freq)`` from the image header at *offset*.

    ``None`` means "no ESP image header there" (bad magic or short read).
    """
    hdr = _read_at(path, offset, 4)
    if len(hdr) < 4 or hdr[0] != IMAGE_MAGIC:
        return None
    return (
        FLASH_MODE_CODES.get(hdr[2], "unknown(0x%02x)" % hdr[2]),
        FLASH_SIZE_CODES.get(hdr[3] >> 4, "unknown(0x%x)" % (hdr[3] >> 4)),
        FLASH_FREQ_CODES.get(hdr[3] & 0x0F, "unknown(0x%x)" % (hdr[3] & 0x0F)),
    )


def _check_image(problems, label, path, offset, want_mode, want_size, want_freq):
    """Append a problem for every flash parameter that differs from *want*."""
    got = _image_params(path, offset)
    if got is None:
        hdr = _read_at(path, offset, 1)
        problems.append(
            "%s @0x%x: no ESP image header (first byte 0x%02X, expected 0xE9)"
            % (label, offset, hdr[0] if hdr else 0xFF)
        )
        return None
    mode, size, freq = got
    for what, have, want in (("mode", mode, want_mode),
                             ("size", size, want_size),
                             ("freq", freq, want_freq)):
        if have != want:
            problems.append(
                "%s @0x%x: flash %s is %s, expected %s"
                % (label, offset, what, have, want)
            )
    return got


def verify_merged(path, expect_freq, *, expect_mode="dio", expect_size="4MB",
                  header_offset="0x0", app_flash=None,
                  app_offset=APP_OFFSET):
    """Validate a merged image; ``SystemExit`` if it cannot boot.

    Two independent things are asserted:

    * the partition table at 0x8000 starts with the ``0x50AA`` magic
      (bytes ``AA 50`` on flash) - without it the bootloader logs
      ``partition 0 invalid magic number`` and restarts forever;
    * the bootloader image header (0x0 on C3, 0x1000 on classic ESP32) declares
      the flash mode/size/frequency this target is built for.

    *app_flash* - when given as ``(mode, size, freq)`` - also checks the app
    image header at *app_offset*, because the second-stage bootloader takes the
    runtime flash configuration from there: a 40 MHz bootloader followed by an
    80 MHz app image is exactly the WS-377/WS-811 mismatch.

    On success prints one line per image so the build log records what the
    package actually is (mode/size/freq), which is what makes later
    "did we ship the right thing?" questions answerable.
    """
    name = os.path.basename(path)
    if name.endswith(".partial"):   # merged into a scratch name before verify
        name = name[:-len(".partial")]
    problems = []

    magic = _read_at(path, PARTITION_TABLE_OFFSET, 2)
    if magic != PARTITION_TABLE_MAGIC:
        problems.append(
            "partition table @0x8000: magic is %s, expected AA 50 (0x50AA)"
            % (magic.hex().upper() if magic else "<missing>")
        )

    offset = int(header_offset, 16)
    boot = _check_image(problems, "bootloader header", path, offset,
                        expect_mode, expect_size, expect_freq)
    app = None
    if app_flash:
        app = _check_image(problems, "app header", path, app_offset,
                           *app_flash)

    if problems:
        raise SystemExit(
            "merged image check FAILED: %s\n  - %s"
            % (name, "\n  - ".join(problems))
        )

    mode, size, freq = boot
    print("    merged %s: magic ok, mode=%s, size=%s, freq=%s"
          % (name, mode, size, freq))
    print("      0x%x header: mode=%s size=%s freq=%s"
          % (offset, mode, size, freq))
    if app:
        print("      0x%x app:    mode=%s size=%s freq=%s"
              % (app_offset, app[0], app[1], app[2]))
    return boot


def fw_version() -> str:
    with open(os.path.join(ROOT, "src", "main.cpp"), encoding="utf-8") as f:
        m = re.search(r'#define FW_VERSION "([^"]+)"', f.read())
    return m.group(1) if m else "0.0.0"


def _has_pip_esptool() -> bool:
    """Check whether esptool is importable (i.e. pip-installed with deps)."""
    try:
        subprocess.run(
            [sys.executable, "-c", "import esptool"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=15,
        )
        return True
    except (subprocess.CalledProcessError, FileNotFoundError, OSError):
        return False


def find_esptool() -> list[str]:
    """Return the esptool command prefix for ``merge_bin``.

    Prefers the pip-installed ``python -m esptool`` (self-contained
    dependencies — no ``rich_click`` needed in the caller's environment),
    falls back to the PlatformIO bundle's ``esptool.py``, and auto-installs
    the PlatformIO package when neither is available instead of exiting.
    """
    bundle = os.path.join(PIO_HOME, "packages", "tool-esptoolpy", "esptool.py")

    # 1. Prefer pip-installed esptool: `python -m esptool` ships its own
    #    dependencies (rich_click, etc.) and does not depend on the caller's
    #    Python environment having them.
    if _has_pip_esptool():
        return [sys.executable, "-m", "esptool"]

    # 2. Fall back to the PlatformIO bundle's esptool.py.
    if os.path.isfile(bundle):
        return [sys.executable, bundle]

    # 3. Neither is available — auto-install the PlatformIO package instead
    #    of exiting immediately (cache-miss cold start).
    print("==> esptool not found, installing PlatformIO tool-esptoolpy package")
    try:
        subprocess.run(
            ["pio", "pkg", "install", "-g", "-f", "tool-esptoolpy"],
            cwd=ROOT, check=True, timeout=120,
        )
    except (subprocess.CalledProcessError, FileNotFoundError, OSError) as e:
        print(f"    pio pkg install failed ({e}); trying pio run to populate cache")

    if os.path.isfile(bundle):
        return [sys.executable, bundle]

    # 4. Last resort: run one pio run to populate the full package cache.
    print("==> running pio run to populate PlatformIO package cache")
    try:
        subprocess.run(
            ["pio", "run", "-e", "esp32dev"],
            cwd=ROOT, check=True, timeout=600,
        )
    except (subprocess.CalledProcessError, FileNotFoundError, OSError) as e:
        print(f"    pio run failed ({e})")

    if os.path.isfile(bundle):
        return [sys.executable, bundle]

    raise SystemExit(
        "esptool not found — install with `pip install esptool` or "
        "`pio pkg install -g -f tool-esptoolpy`, then run `pio run` "
        "once to populate the PlatformIO package cache"
    )


def ensure_framework() -> None:
    """Ensure the framework-arduinoespressif32 package is installed.

    On a cold cache the package directory may not exist yet; install it
    explicitly instead of letting find_boot_app0() fail downstream.
    """
    fw_dir = os.path.join(PIO_HOME, "packages", "framework-arduinoespressif32")
    if os.path.isdir(fw_dir):
        return
    print("==> framework-arduinoespressif32 not found, installing PlatformIO package")
    try:
        subprocess.run(
            ["pio", "pkg", "install", "-g", "-f", "framework-arduinoespressif32"],
            cwd=ROOT, check=True, timeout=120,
        )
    except (subprocess.CalledProcessError, FileNotFoundError, OSError) as e:
        print(f"    pio pkg install failed ({e}); will retry during pio run")


def find_boot_app0() -> str:
    base = os.path.join(PIO_HOME, "packages", "framework-arduinoespressif32", "tools", "partitions")
    path = os.path.join(base, "boot_app0.bin")
    if not os.path.isfile(path):
        raise SystemExit("boot_app0.bin not found: " + path)
    return path


def build_idf_bootloader(skip_build: bool, flash_size: str = "16MB") -> str:
    """Return the bl_idf bootloader built for *flash_size* (``16MB``/``4MB``).

    Both sizes come from the same ESP-IDF project, only the environment (and
    with it the flash header) differs. The header is asserted here so a stale
    or wrong sdkconfig can never be merged into a package: the 16 MB boards
    need a 16 MB header, the 4 MB DIO fallback needs 4 MB.

    The mode and frequency are asserted too (WS-844): ``merge_bin`` overwrites
    the merged image header with ``--flash_mode``/``--flash_freq``, so
    ``verify_merged()`` downstream can never see what the underlying bootloader
    was actually built for. A 4 MB / 80 MHz or QIO bootloader would otherwise
    be silently merged into a package whose self-check prints freq=40m.
    """
    info = IDF_BOOTLOADERS[flash_size]
    path = info["path"]
    env = info["env"]
    if not skip_build:
        print(f"==> building {flash_size} C3 bootloader (bl_idf, ESP-IDF 5.x, env {env})")
        subprocess.run(["pio", "run", "-d", "bl_idf", "-e", env], cwd=ROOT, check=True)
    if not os.path.isfile(path):
        raise SystemExit(
            "custom bootloader missing: %s\n"
            "run `pio run -d bl_idf -e %s` first (or drop --skip-build)"
            % (path, env)
        )
    with open(path, "rb") as f:
        hdr = f.read(4)
    if len(hdr) < 4 or hdr[0] != IMAGE_MAGIC:
        raise SystemExit(
            "%s is not an ESP image header (first bytes %s, expected magic 0x%02X); "
            "rebuild bl_idf with `pio run -d bl_idf -e %s`"
            % (path, hdr.hex().upper() or "<empty>", IMAGE_MAGIC, env)
        )
    size = FLASH_SIZE_CODES.get(hdr[3] >> 4, "unknown")
    if size != flash_size:
        raise SystemExit(
            "%s has a %s flash header - expected %s; rebuild bl_idf with "
            "CONFIG_ESPTOOLPY_FLASHSIZE_%s=y (pio run -d bl_idf -e %s)"
            % (path, size, flash_size, flash_size.upper(), env)
        )
    if hdr[2] != FLASH_MODE_NAMES["dio"]:
        mode = FLASH_MODE_CODES.get(hdr[2], "unknown(0x%02x)" % hdr[2])
        raise SystemExit(
            "%s has a %s flash mode (header byte2=0x%02X) - expected DIO; "
            "rebuild bl_idf with CONFIG_ESPTOOLPY_FLASHMODE_DIO=y "
            "(pio run -d bl_idf -e %s)"
            % (path, mode, hdr[2], env)
        )
    if hdr[3] & 0x0F != FLASH_FREQ_NAMES["40m"]:
        freq = FLASH_FREQ_CODES.get(hdr[3] & 0x0F,
                                    "unknown(0x%x)" % (hdr[3] & 0x0F))
        raise SystemExit(
            "%s has a %s flash frequency (header byte3=0x%02X) - expected 40m; "
            "rebuild bl_idf with CONFIG_ESPTOOLPY_FLASHFREQ_40M=y "
            "(pio run -d bl_idf -e %s)"
            % (path, freq, hdr[3], env)
        )
    return path


def _parse_args(argv):
    parser = argparse.ArgumentParser(
        description="Build BindDeckLite firmware images for release."
    )
    parser.add_argument(
        "--skip-build",
        action="store_true",
        help="reuse existing build output instead of running pio",
    )
    parser.add_argument(
        "--target",
        action="append",
        choices=list(TARGETS),
        metavar="NAME",
        help="build only the given target (repeatable); default = all",
    )
    return parser.parse_args(argv)


def _select_targets(wanted):
    """Return the subset of TARGETS requested on the command line."""
    if not wanted:
        return dict(TARGETS)
    return {w: TARGETS[w] for w in wanted}


def validate_targets(targets: dict) -> None:
    """Reject a target whose table contradicts itself.

    ``merge_bin`` rewrites the bootloader header to the ``--flash_size`` we
    pass, so the merged self-check alone cannot tell a 4 MB bootloader from a
    16 MB one. The size the bootloader is built for (``bootloader_size``) must
    therefore be the same size the merged image declares - otherwise a typo in
    the table would ship a package whose header lies about its bootloader.
    """
    for name, t in targets.items():
        if "bootloader_size" not in t:
            continue
        want = t.get("flash_size", "4MB")
        if t["bootloader_size"] != want:
            raise SystemExit(
                "target %s: bootloader was built for %s but the merged image is "
                "declared as %s" % (name, t["bootloader_size"], want)
            )


def merge_and_verify(cmd, partial: str, merged: str, target: dict) -> None:
    """Run esptool ``merge_bin``, self-check the artifact, move it into dist/.

    The scratch ``.partial`` file is removed in ``finally``: our own
    ``SystemExit`` was already handled, but esptool can fail on its own (bad
    offset, unreadable input, ...) and that used to leave a half-written image
    in ``dist/`` looking like a release package.
    """
    try:
        subprocess.run(cmd, cwd=ROOT, check=True)
        verify_merged(
            partial, target["flash_freq"],
            expect_mode=target.get("flash_mode", "dio"),
            expect_size=target.get("flash_size", "4MB"),
            header_offset=target["bootloader_offset"],
            app_flash=((target["app_flash_mode"], target["app_flash_size"],
                        target["flash_freq"])
                       if target.get("app_flash_mode") else None),
        )
        os.replace(partial, merged)
    finally:
        if os.path.exists(partial):
            os.remove(partial)


def main():
    args = _parse_args(sys.argv[1:])
    skip_build = args.skip_build
    version = fw_version()
    os.makedirs(DIST, exist_ok=True)
    esptool_cmd = find_esptool()
    ensure_framework()
    boot_app0 = find_boot_app0()
    targets = _select_targets(args.target)
    validate_targets(targets)
    # Build each IDF bootloader the selected targets need, once (16 MB for
    # c3_16mb, 4 MB for the c3_dio fallback).
    for size in IDF_BOOTLOADERS:
        if any(t.get("bootloader_size") == size for t in targets.values()):
            build_idf_bootloader(skip_build, size)

    for target, t in targets.items():
        build_dir = os.path.join(ROOT, ".pio", "build", t["env"])
        if not skip_build:
            print(f"==> building {t['env']}")
            subprocess.run(["pio", "run", "-e", t["env"]], cwd=ROOT, check=True)

        bootloader = t.get("bootloader") or os.path.join(build_dir, "bootloader.bin")
        partitions = os.path.join(build_dir, "partitions.bin")
        app = os.path.join(build_dir, "firmware.bin")
        for p in (bootloader, partitions, app):
            if not os.path.isfile(p):
                raise SystemExit(f"missing build output: {p}")
        print("    bootloader:", os.path.relpath(bootloader, ROOT))

        merged = os.path.join(DIST, f"merged_binddecklite_{t['name']}_v{version}.bin")
        # Merge into a scratch file and only move it into dist/ once the
        # self-check passed (WS-811): a failed build must not leave a package
        # that looks shippable.
        partial = merged + ".partial"
        cmd = esptool_cmd + [
            "--chip", t["chip"],
            "merge_bin", "-o", partial,
            "--flash_mode", t.get("flash_mode", "dio"),
            "--flash_freq", t["flash_freq"],
            "--flash_size", t.get("flash_size", "4MB"),
            t["bootloader_offset"], bootloader,
            "0x8000", partitions,
            "0x10000", app,
        ]
        if t["boot_app0_offset"]:
            cmd[-2:-2] = [t["boot_app0_offset"], boot_app0]
        print("==> merging", os.path.basename(merged))
        merge_and_verify(cmd, partial, merged, t)

        if t.get("ota", True):
            ota = os.path.join(DIST, f"ota_binddecklite_{t['name']}_v{version}.bin")
            shutil.copyfile(app, ota)
            print(f"    {merged}\n    {ota}")
        else:
            print("    %s\n    (no OTA image: same app as the c3 package, "
                  "ota_binddecklite_c3_*.bin covers this board too)" % merged)

    print(f"\nDone. version={version}, output: {DIST}")


if __name__ == "__main__":
    main()
