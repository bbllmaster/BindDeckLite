"""WS-788: OTA image chip_id vs the target device's ``fw.chip``.

Why this file exists
--------------------
An app-only image built for the wrong chip passes every check the host used to
run (``0xE9`` header, app descriptor at 0x20, segment table, SHA256, slot
capacity).  The device accepts the write, fails to boot it, rolls back and
reconnects; ``_ota_wait_restart()`` then sees "link dropped, version
unchanged" and reports a *successful* upgrade.  The user retries the same
wrong package, which costs 1-3 minutes of BLE per attempt.

The front-end now parses ``esp_image_header_t.chip_id`` (offset 12, uint16 LE)
and compares it with the device's ``fw.chip`` from ``VERSION:``.  This module
guards the server-side second gate: ``_ota_validate_image(..., target_chip)``.

What is pinned here
-------------------
  * matching chip -> "" (same result as before);
  * known mismatch -> ``error.ota_chip_mismatch`` with both names and the
    release prefix to download instead;
  * no ``target_chip`` (old front-end / never connected) -> gate skipped,
    unchanged behaviour;
  * C3 4 MB and C3 16 MB both pass (same chip_id; capacity stays with the
    existing slot check);
  * unknown device chip -> not blocked (nothing to compare);
  * an image chip_id outside the known table on a *known* device -> blocked
    with ``error.ota_chip_unknown`` (rare chip vs. wrong-image push);
  * ESP32-S2 (0x0002) vs ESP32 -> mismatch, not "same family".

Run:  cd host && python -m pytest test_ota_chip.py -q
"""

import app


CHIP_ESP32 = 0x0000
CHIP_ESP32_S2 = 0x0002
CHIP_ESP32_C3 = 0x0005
CHIP_UNKNOWN = 0x0013

SLOT_4MB = 0x1F0000
SLOT_16MB = 3 * 1024 * 1024


def make_image(chip_id: int, size: int = 80) -> bytes:
    """A minimal *valid* app-only image as ``_ota_validate_image`` sees it.

    Byte layout is the production one, not a copy of the validator: header +
    one segment whose data carries the app descriptor magic at 0x20.  With
    ``seg_len = 32`` the declared core length is 65 bytes, so an 80-byte file
    sits inside the accepted 16-byte alignment window.
    """
    buf = bytearray(size)
    buf[0] = 0xE9                      # esp_image_header_t.magic
    buf[1] = 1                         # one segment
    buf[12:14] = chip_id.to_bytes(2, "little")
    buf[24:28] = (0x3F400000).to_bytes(4, "little")   # load address
    buf[28:32] = (32).to_bytes(4, "little")           # segment length
    buf[0x20:0x24] = b"\x32\x54\xcd\xab"              # app descriptor magic
    return bytes(buf)


# --------------------------------------------------------------------------
# The gate itself
# --------------------------------------------------------------------------
def test_matching_chip_is_accepted():
    img = make_image(CHIP_ESP32_C3)
    assert app._ota_validate_image(img, SLOT_4MB, "C3") == ""


def test_c3_image_vs_esp32_device_is_rejected_with_actionable_code():
    err = app._ota_validate_image(make_image(CHIP_ESP32_C3), SLOT_4MB, "ESP32")
    assert err, "C3 image on an ESP32 device must be refused"
    assert getattr(err, "code", "") == "error.ota_chip_mismatch"
    assert "ESP32-C3" in str(err) and "ESP32" in str(err)
    assert "ota_binddecklite_esp32_" in str(err), "must name the package to download"


def test_esp32_image_vs_c3_device_is_rejected():
    err = app._ota_validate_image(make_image(CHIP_ESP32), SLOT_4MB, "C3")
    assert getattr(err, "code", "") == "error.ota_chip_mismatch"
    assert "ota_binddecklite_c3_" in str(err)


def test_s2_image_on_esp32_is_a_mismatch_not_same_family():
    err = app._ota_validate_image(make_image(CHIP_ESP32_S2), SLOT_4MB, "ESP32")
    assert getattr(err, "code", "") == "error.ota_chip_mismatch"
    assert "ESP32-S2" in str(err)


def test_without_target_chip_the_gate_is_skipped():
    """Old front-ends and never-connected decks keep today's behaviour."""
    img = make_image(CHIP_ESP32_C3)
    assert app._ota_validate_image(img, SLOT_4MB) == ""
    assert app._ota_validate_image(img, SLOT_4MB, "") == ""
    assert app._ota_validate_image(img, SLOT_4MB, None) == ""


def test_c3_4mb_and_16mb_packages_both_pass():
    # Same chip_id for both C3 layouts; the capacity difference is not a chip
    # matter and must stay with the existing slot-capacity check.
    img = make_image(CHIP_ESP32_C3)
    assert app._ota_validate_image(img, app._ota_slot_cap({"flash": 4096}), "C3") == ""
    assert app._ota_validate_image(img, app._ota_slot_cap({"flash": 16384}), "C3") == ""


def test_unknown_image_chip_id_is_blocked_when_device_chip_is_known():
    """A known device + an image header id outside the table -> refuse.

    Blocking a rare chip is cheaper than pushing a wrong image that boots,
    fails, rolls back and reports "version unchanged".
    """
    err = app._ota_validate_image(make_image(CHIP_UNKNOWN), SLOT_4MB, "ESP32")
    assert err, "an unknown image chip_id on a known device must be refused"
    assert getattr(err, "code", "") == "error.ota_chip_unknown"
    assert "0x0013" in str(err)
    assert "ESP32" in str(err)
    assert "ota_binddecklite_esp32_" in str(err)


def test_short_header_is_never_formatted_as_hex(monkeypatch):
    """WS-792: _ota_image_chip_id() 长度不足返回 None，拼 hex 前必须判空。"""
    assert app._ota_image_chip_id(b"\x00" * 10) is None
    assert getattr(app._ota_validate_image(b"\x00" * 10, SLOT_4MB, "ESP32"),
                   "code", "") == "error.ota_too_small"
    # 即使长度顺序调整让 None 流到调用方，也不能抛 TypeError。
    monkeypatch.setattr(app, "_ota_image_chip_id", lambda _data: None)
    err = app._ota_validate_image(make_image(CHIP_UNKNOWN), SLOT_4MB, "ESP32")
    assert getattr(err, "code", "") == "error.ota_chip_unknown"
    assert "0x????" in str(err)


def test_unknown_device_chip_is_not_blocked():
    img = make_image(CHIP_ESP32)
    assert app._ota_validate_image(img, SLOT_4MB, "ESP32-S9") == ""
    assert app._ota_validate_image(img, SLOT_4MB, "  ") == ""


def test_unknown_device_chip_skips_even_an_unknown_image_chip_id():
    """Nothing to compare against: refuse only when the device chip is known."""
    assert app._ota_validate_image(make_image(CHIP_UNKNOWN), SLOT_4MB, "") == ""
    assert app._ota_validate_image(make_image(CHIP_UNKNOWN), SLOT_4MB, None) == ""


def test_alias_spellings_compare_by_canonical_chip():
    img = make_image(CHIP_ESP32_C3)
    assert app._ota_validate_image(img, SLOT_4MB, "ESP32-C3") == ""
    assert app._ota_validate_image(img, SLOT_4MB, "ESP32C3") == ""


def test_chip_gate_does_not_replace_the_existing_checks():
    """A bad image stays a bad image: the chip gate runs after structure."""
    merged = bytearray(make_image(CHIP_ESP32_C3))
    merged[0x20:0x24] = b"\x00\x00\x00\x00"          # not an app descriptor
    err = app._ota_validate_image(bytes(merged), SLOT_4MB, "ESP32")
    assert getattr(err, "code", "") == "error.ota_merged_pack"

    err = app._ota_validate_image(make_image(CHIP_ESP32_C3), 64, "C3")
    assert getattr(err, "code", "") == "error.ota_slot_overflow"
