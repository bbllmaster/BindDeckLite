"""WS-523: 发布流水线的契约测试。

这些断言读的是**真实的** ``.github/workflows/release.yml`` 与 ``tools/`` 脚本，
改坏流水线时这里会红 —— 流水线出问题时，最贵的不是构建失败，而是发出去的
Release 少了「本次更新」小节、或清单里的 SHA256 与实际文件对不上。

跑法：``pytest host/test_release_pipeline.py -q``
"""

import hashlib
import json
import locale
import os
import subprocess
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))

import build_manifest  # noqa: E402
import release_notes  # noqa: E402
import release_version  # noqa: E402

RELEASE_YML = os.path.join(ROOT, ".github", "workflows", "release.yml")
BUILD_HOST_YML = os.path.join(ROOT, ".github", "workflows", "build-host.yml")
BUILD_FIRMWARE_YML = os.path.join(ROOT, ".github", "workflows", "build-firmware.yml")


def _read(path: str) -> str:
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def _run_pipeline_script(args):
    """跑一个发布脚本（``tools/`` 下），并按 UTF-8 收发它的输出。

    Windows runner 的区域编码是 ANSI 代码页（en-US → cp1252），不是 UTF-8：
    子进程写 stderr 时用的是代码页，中文编不进去，而 stderr 的默认错误处理
    是 ``backslashreplace``，于是中文被写成 ``\\u5347\\u7ea7\\u63d0\\u793a``
    字面量 —— 对 stderr 的中文断言就假失败了。WS-532 就是这么红的
    （门禁本身没坏：退出码仍是 1，坏的是那条子串断言）。

    这里把**两端**都钉成 UTF-8：子进程用 ``PYTHONIOENCODING=utf-8`` 写，
    父进程用 ``encoding="utf-8"`` 解。只改一端不够：写的若是代码页、读的
    是 utf-8（或反过来）一样是乱码。

    用 ``PYTHONIOENCODING`` 而不是 ``PYTHONUTF8=1``：后者会把子进程的**文件
    系统编码**也换成 utf-8，那是对「标准流编码」这个问题的过度改动；这里要
    修的只是 stdout/stderr。
    """
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    return subprocess.run([sys.executable] + list(args), capture_output=True,
                          text=True, encoding="utf-8", env=env)


# --- release.yml 的结构 ------------------------------------------------------

def test_the_host_job_injects_the_version_before_pyinstaller():
    """版本必须进到 host/_version.py，且在打包之前 —— 否则 exe 里没有版本号。"""
    text = _read(RELEASE_YML)
    assert "tools/release_version.py" in text
    assert "--write-version-file host/_version.py" in text
    assert text.index("Resolve release version") < text.index("pyinstaller --noconfirm")
    # host/_version.py 必须是 hiddenimport（它在函数里 import，静态分析不可靠）。
    spec = _read(os.path.join(ROOT, "host", "app.spec"))
    assert '"_version"' in spec


def test_the_publish_job_reuses_the_exe_version():
    """update.json 里的版本必须与 exe 里的同源 —— 不能各算各的。

    WS-571 把版本改成两步传递：发布 job 先由 ``needs.host.outputs.version``
    （host 没重建时退回上一版 ``update.json`` 的 ``app.version``）解析出
    ``steps.appver.outputs.APP_VERSION``，manifest 与 Release 都用它。链路的
    起点仍然是 exe 那一份版本号，所以两段都要断言。
    """
    text = _read(RELEASE_YML)
    assert "version: ${{ steps.version.outputs.VERSION }}" in text
    assert "HOST_VERSION: ${{ needs.host.outputs.version }}" in text
    assert "APP_VERSION: ${{ steps.appver.outputs.APP_VERSION }}" in text


def test_the_manifest_is_built_from_the_published_files():
    """清单必须由脚本从**实际发布文件**算出 size/sha256，不许手写。"""
    text = _read(RELEASE_YML)
    assert "tools/build_manifest.py" in text
    assert "--assets artifacts" in text
    # update.json 必须随 Release 一起上传（上位机从 Release 读它）。
    assert "artifacts/update.json" in text


def test_the_release_body_gate_is_present():
    """正文缺「本次更新」→ publish job 必须失败，不发 Release（WS-523 验收 11）。"""
    text = _read(RELEASE_YML)
    assert "tools/release_notes.py" in text
    assert 'grep -q "^## 本次更新"' in text
    # 门禁必须在 gh release create 之前。
    assert text.index("grep -q") < text.index("gh release create")


def test_the_new_tests_run_in_ci():
    """CI 跑的是显式文件列表 —— 新测试文件必须列进去，否则永远不跑。"""
    text = _read(BUILD_HOST_YML)
    assert "test_app_update.py" in text
    assert "test_fw_update.py" in text


def test_the_c3_dio_ci_job_still_builds_the_4mb_bootloader():
    """WS-844: firmware-c3-dio 作业必须还在，且真的覆盖 idf_4mb + c3_dio 打包。"""
    text = _read(BUILD_FIRMWARE_YML)
    assert "firmware-c3-dio:" in text
    assert "pio run -d bl_idf -e idf_4mb" in text
    assert "pio run -e esp32c3" in text
    assert "tools/build_release.py --target c3_dio" in text


def test_every_front_end_test_runs_in_ci():
    """每个 ``host/test_*.mjs`` 都必须被某个 CI 作业跑到。

    没被列进去的测试文件等于不存在：本地跑绿了，CI 照样放过回归
    （WS-480 就是这么漏的）。这里直接扫目录，不靠人肉维护清单。
    """
    workflows_dir = os.path.join(ROOT, ".github", "workflows")
    ci_text = "".join(
        _read(os.path.join(workflows_dir, name))
        for name in sorted(os.listdir(workflows_dir))
        if name.endswith((".yml", ".yaml"))
    )
    host_dir = os.path.join(ROOT, "host")
    scripts = sorted(
        name for name in os.listdir(host_dir)
        if name.startswith("test_") and name.endswith(".mjs")
    )
    assert scripts, "host/ 下应该还有 .mjs 前端测试"
    for name in scripts:
        assert name in ci_text, "%s 没有被任何 CI 作业跑到" % name


# --- 版本语义 ----------------------------------------------------------------

def test_tag_versions():
    info = release_version.parse_ref("refs/tags/v1.4.0", "abcdef1234")
    assert info["version"] == "1.4.0"
    assert info["formal"] is True
    assert info["prerelease"] is False


def test_prerelease_tags_are_prereleases():
    info = release_version.parse_ref("refs/tags/v1.5.0-rc1", "abcdef1234")
    assert info["version"] == "1.5.0-rc1"
    assert info["prerelease"] is True


def test_main_builds_are_rolling_prereleases():
    info = release_version.parse_ref("refs/heads/main", "abcdef1234")
    assert info["version"] == "0.0.0+main.abcdef1"
    assert info["formal"] is False
    assert info["prerelease"] is True


def test_the_version_file_is_written_with_the_derived_version(tmp_path):
    path = tmp_path / "_version.py"
    release_version.write_version_file(str(path), "1.4.0", "abc1234")
    text = path.read_text(encoding="utf-8")
    assert 'APP_VERSION = "1.4.0"' in text
    assert 'APP_BUILD = "abc1234"' in text


# --- 「本次更新」小节的校验 ---------------------------------------------------

def test_valid_notes_pass_the_gate():
    text = ("## 本次更新\n\n### 新增\n- x\n\n### 修复\n- 无\n\n"
            "### 变更 / 不兼容\n- 无\n\n### 升级提示\n- 无\n")
    assert release_notes.validate_notes(text) == []


def test_notes_without_the_heading_fail_the_gate():
    text = "### 新增\n- x\n### 修复\n- 无\n### 变更\n- 无\n### 升级提示\n- 无\n"
    missing = release_notes.validate_notes(text)
    assert "## 本次更新" in missing


def test_notes_missing_a_subsection_fail_the_gate():
    text = "## 本次更新\n\n### 新增\n- x\n\n### 修复\n- 无\n"
    missing = release_notes.validate_notes(text)
    assert "### 变更" in missing
    assert "### 升级提示" in missing


def test_the_changelog_summary_has_the_full_structure(tmp_path):
    """滚动包从 CHANGELOG 汇总出来的内容也必须结构完整。"""
    changelog = tmp_path / "CHANGELOG.md"
    changelog.write_text(
        "# Changelog\n\n## 某个新功能 — 2026-11-05（WS-526）\n\n正文\n\n"
        "## v1.3.0 — 2026-10-19\n\n### 固件\n\n- 旧内容\n", encoding="utf-8")
    summary = release_notes.changelog_summary(str(changelog))
    assert release_notes.validate_notes(summary) == []
    assert "某个新功能" in summary
    assert "旧内容" not in summary, "已发布版本的内容不该混进下一次发布"


def test_a_formal_tag_without_notes_resolves_to_nothing(tmp_path):
    """正式 tag 找不到任何来源 → 解析为空 → 门禁失败（不发版）。"""
    changelog = tmp_path / "CHANGELOG.md"
    changelog.write_text("# Changelog\n\n## v1.3.0 — 2026-10-19\n\nx\n",
                         encoding="utf-8")
    text = release_notes.resolve_notes("v9.9.9", str(tmp_path / "notes"),
                                      str(changelog))
    assert text == ""
    assert release_notes.validate_notes(text)


def test_the_release_notes_script_fails_on_incomplete_notes(tmp_path):
    """脚本本身必须以非零退出码失败 —— 流水线靠它拦下残缺发布。"""
    notes_dir = tmp_path / "release-notes"
    notes_dir.mkdir()
    (notes_dir / "v9.9.9.md").write_text("## 本次更新\n\n### 新增\n- x\n",
                                           encoding="utf-8")
    out = tmp_path / "out.md"
    result = _run_pipeline_script(
        [os.path.join(ROOT, "tools", "release_notes.py"),
         "--tag", "v9.9.9", "--out", str(out),
         "--notes-dir", str(notes_dir),
         "--changelog", str(tmp_path / "nope.md")])
    assert result.returncode != 0, "残缺的小节必须让脚本失败"
    assert "升级提示" in result.stderr


def test_the_release_notes_stderr_survives_a_non_utf8_environment(monkeypatch,
                                                                   tmp_path):
    """WS-532：子进程的中文 stderr 不能被区域编码转义掉。

    Windows runner 的区域编码会退化成 ANSI 代码页，Python 于是把中文写成
    ``\\u5347\\u7ea7\\u63d0\\u793a`` 字面量，「升级提示」再也匹配不上 ——
    门禁本身（退出码 1）没坏，坏的是这条断言。

    这里把环境强制成 ASCII 来复现该条件：跑**真实的**
    ``tools/release_notes.py``，要求 stderr 里仍是可读的中文。
    """
    monkeypatch.setenv("PYTHONIOENCODING", "ascii")
    notes_dir = tmp_path / "release-notes"
    notes_dir.mkdir()
    (notes_dir / "v9.9.9.md").write_text("## 本次更新\n\n### 新增\n- x\n",
                                           encoding="utf-8")
    result = _run_pipeline_script(
        [os.path.join(ROOT, "tools", "release_notes.py"),
         "--tag", "v9.9.9", "--out", str(tmp_path / "out.md"),
         "--notes-dir", str(notes_dir),
         "--changelog", str(tmp_path / "nope.md")])
    assert result.returncode != 0
    assert "升级提示" in result.stderr, (
        "中文被区域编码转义了：%r" % result.stderr)


def test_the_release_notes_stderr_is_decoded_as_utf8(monkeypatch, tmp_path):
    """父进程必须按 UTF-8 解码子进程的输出，不能依赖 runner 的区域编码。

    子进程写 UTF-8、父进程按 ANSI 代码页解，是同一个坑的另一半：这台
    Linux 的区域编码本来就是 UTF-8，不模拟就测不出来。这里把 locale 的
    首选编码改成 ASCII（Windows 上就是 cp1252/cp936 这类），复现 runner
    的条件。``subprocess`` 在不同 Python 版本上分别问
    ``locale.getencoding()`` 与 ``locale.getpreferredencoding()``，两个都改。
    """
    monkeypatch.setattr(locale, "getencoding", lambda: "ascii", raising=False)
    monkeypatch.setattr(locale, "getpreferredencoding",
                        lambda do_setlocale=True: "ascii", raising=False)
    notes_dir = tmp_path / "release-notes"
    notes_dir.mkdir()
    (notes_dir / "v9.9.9.md").write_text("## 本次更新\n\n### 新增\n- x\n",
                                           encoding="utf-8")
    result = _run_pipeline_script(
        [os.path.join(ROOT, "tools", "release_notes.py"),
         "--tag", "v9.9.9", "--out", str(tmp_path / "out.md"),
         "--notes-dir", str(notes_dir),
         "--changelog", str(tmp_path / "nope.md")])
    assert result.returncode != 0
    assert "升级提示" in result.stderr, (
        "父进程按区域编码解码，中文成了乱码：%r" % result.stderr)


# --- update.json 清单 --------------------------------------------------------

def _fake_assets(tmp_path):
    """Write a fake release asset set and return the directory."""
    (tmp_path / "BindDeckLite.exe").write_bytes(b"fake exe")
    (tmp_path / "ota_binddecklite_esp32_v1.4.2.bin").write_bytes(b"fw esp32")
    (tmp_path / "ota_binddecklite_c3_v1.4.2.bin").write_bytes(b"fw c3")
    (tmp_path / "ota_binddecklite_c3_16mb_v1.4.2.bin").write_bytes(b"fw c3 16mb")
    return tmp_path


def test_the_manifest_hashes_the_real_files(tmp_path):
    """清单里的 sha256/size 必须等于实际文件的。"""
    assets = _fake_assets(tmp_path)
    manifest = build_manifest.build_manifest(str(assets), "1.5.0", "notes", "ts")

    exe = assets / "BindDeckLite.exe"
    assert manifest["app"]["sha256"] == hashlib.sha256(exe.read_bytes()).hexdigest()
    assert manifest["app"]["size"] == exe.stat().st_size

    fw = assets / "ota_binddecklite_c3_v1.4.2.bin"
    assert manifest["firmware"]["esp32c3"]["sha256"] == \
        hashlib.sha256(fw.read_bytes()).hexdigest()
    assert manifest["firmware"]["esp32c3"]["size"] == fw.stat().st_size


def test_the_manifest_keys_match_the_host_variant_mapping(tmp_path):
    """清单的 firmware key 必须与上位机的型号映射对得上。"""
    assets = _fake_assets(tmp_path)
    manifest = build_manifest.build_manifest(str(assets), "1.5.0")
    assert set(manifest["firmware"]) == {"esp32dev", "esp32c3", "esp32c3_16mb"}
    # 上位机按 chip+flash 选出的 key 必须在清单里。
    sys.path.insert(0, os.path.join(ROOT, "host"))
    import online_update
    for chip, flash in [("ESP32", 4096), ("C3", 4096), ("C3", 16384)]:
        variant = online_update.variant_for_device(chip, flash)
        assert variant in manifest["firmware"]


def test_the_manifest_asset_names_are_the_real_file_names(tmp_path):
    """asset 必须与实际文件名逐字一致 —— 否则下载 404。"""
    assets = _fake_assets(tmp_path)
    manifest = build_manifest.build_manifest(str(assets), "1.5.0")
    for item in list(manifest["firmware"].values()) + [manifest["app"]]:
        assert (assets / item["asset"]).is_file()


def test_the_manifest_fails_when_an_asset_is_missing(tmp_path):
    assets = tmp_path / "partial"
    assets.mkdir()
    (assets / "BindDeckLite.exe").write_bytes(b"exe")
    with pytest.raises(SystemExit):
        build_manifest.build_manifest(str(assets), "1.5.0")


def test_the_manifest_script_writes_valid_json(tmp_path):
    assets = _fake_assets(tmp_path)
    out = tmp_path / "update.json"
    result = _run_pipeline_script(
        [os.path.join(ROOT, "tools", "build_manifest.py"),
         "--assets", str(assets), "--app-version", "1.5.0",
         "--published-at", "2026-11-04T00:00:00Z", "--out", str(out)])
    assert result.returncode == 0, result.stderr
    data = json.loads(out.read_text(encoding="utf-8"))
    assert data["app"]["version"] == "1.5.0"
    assert data["published_at"] == "2026-11-04T00:00:00Z"
    assert set(data["firmware"]) == {"esp32dev", "esp32c3", "esp32c3_16mb"}


# --- merged 包自检（WS-811） -------------------------------------------------
#
# 这一节的动机是一次真机故障：C3 4 MB 的 DIO 批次烧了 80 MHz 的 merged 包之后
# 反复重启，bootloader 读 0x8000 拿到 0xfcdf 而不是分区表 magic。自检如果不
# 真读字节、只打印一句话，这类包还会照样发出去 —— 所以下面的用例全部构造真的
# bin 文件，再从**生产函数** ``build_release.verify_merged`` 走一遍。

import build_release  # noqa: E402

C3 = dict(header_offset="0x0", expect_mode="dio", expect_size="4MB")
APP_DIO_40M = ("dio", "4MB", "40m")


def _merged_bin(tmp_path, *, ptable=b"\xAA\x50", mode="dio", size="4MB",
                freq="40m", header=0x0, app=None,
                name="merged_binddecklite_c3_v9.9.9.bin"):
    """构造一个假的 merged 包：0xFF 填充，指定位置写镜像头与分区表 magic。

    分区表 magic 落盘是 ``AA 50``（uint16 常量 0x50AA 的小端），不是 ``50 AA`` ——
    真机的 partitions.bin 前 4 字节是 ``aa 50 01 02``。
    """
    data = bytearray(b"\xff" * (0x18000))
    data[header:header + 4] = bytes([
        build_release.IMAGE_MAGIC, 0x04,
        build_release.FLASH_MODE_NAMES[mode],
        (build_release.FLASH_SIZE_NAMES[size] << 4)
        | build_release.FLASH_FREQ_NAMES[freq],
    ])
    data[0x8000:0x8000 + len(ptable)] = ptable
    if app:
        app_mode, app_size, app_freq = app
        data[0x10000:0x10004] = bytes([
            build_release.IMAGE_MAGIC, 0x04,
            build_release.FLASH_MODE_NAMES[app_mode],
            (build_release.FLASH_SIZE_NAMES[app_size] << 4)
            | build_release.FLASH_FREQ_NAMES[app_freq],
        ])
    path = tmp_path / name
    path.write_bytes(bytes(data))
    return path


def test_the_c3_target_is_40mhz_dio():
    """回归点：c3 目标必须是 40m（80m 就是本次故障包的频率）。"""
    target = build_release.TARGETS["c3"]
    assert target["flash_freq"] == "40m"
    assert target.get("flash_mode", "dio") == "dio"
    # 16 MB 路径早就因为同样的原因取 40m，两条路径现在一致。
    assert build_release.TARGETS["c3_16mb"]["flash_freq"] == "40m"


def test_every_target_declares_what_its_app_header_must_say():
    """每个目标都要能被自检：app 头的 mode/size 必须写进目标表。"""
    for name, target in build_release.TARGETS.items():
        assert target.get("app_flash_mode"), name
        assert target.get("app_flash_size"), name
        assert target["flash_freq"] in build_release.FLASH_FREQ_NAMES, name


def test_a_correct_merged_image_passes(tmp_path, capsys):
    """magic + 头都对 → 通过，并且把 mode/size/freq 打进构建日志。"""
    path = _merged_bin(tmp_path, app=APP_DIO_40M)
    build_release.verify_merged(path, "40m", app_flash=APP_DIO_40M, **C3)
    out = capsys.readouterr().out
    assert "magic ok, mode=dio, size=4MB, freq=40m" in out
    assert "app:    mode=dio size=4MB freq=40m" in out


def test_a_partition_table_with_the_wrong_magic_fails(tmp_path):
    """0x8000 不是 50 AA → 就是「partition 0 invalid magic」那个故障。"""
    # 真机日志的 0xfcdf 是 uint32，落盘字节是 df fc（小端）。
    path = _merged_bin(tmp_path, ptable=b"\xdf\xfc")
    with pytest.raises(SystemExit) as exc:
        build_release.verify_merged(path, "40m", **C3)
    message = str(exc.value)
    assert "partition table" in message
    assert "0x50AA" in message
    assert "AA 50" in message
    assert "DFFC" in message


def test_an_80mhz_header_fails_the_check(tmp_path):
    """包内头写着 80 MHz 而目标是 40 MHz → 构建必须失败。"""
    path = _merged_bin(tmp_path, freq="80m")
    with pytest.raises(SystemExit) as exc:
        build_release.verify_merged(path, "40m", **C3)
    assert "freq is 80m, expected 40m" in str(exc.value)


def test_a_wrong_mode_fails_the_check(tmp_path):
    path = _merged_bin(tmp_path, mode="qio")
    with pytest.raises(SystemExit) as exc:
        build_release.verify_merged(path, "40m", **C3)
    assert "mode is qio, expected dio" in str(exc.value)


def test_the_classic_esp32_header_is_read_at_0x1000(tmp_path):
    """esp32 的 bootloader 在 0x1000，不能照搬 C3 的 0x0 偏移。"""
    path = _merged_bin(tmp_path, header=0x1000)
    build_release.verify_merged(path, "40m", header_offset="0x1000", **
                                {"expect_mode": "dio", "expect_size": "4MB"})
    # 用 C3 的偏移去读同一个包 → 大写开头是 0xFF 填充，没有镜像头。
    with pytest.raises(SystemExit) as exc:
        build_release.verify_merged(path, "40m", **C3)
    assert "no ESP image header" in str(exc.value)


def test_a_missing_app_header_is_reported_against_the_app(tmp_path):
    """app 头缺失时，报错必须点名 app，而不是让人去查 bootloader。"""
    path = _merged_bin(tmp_path)  # 0x10000 处只有 0xFF
    with pytest.raises(SystemExit) as exc:
        build_release.verify_merged(path, "40m", app_flash=APP_DIO_40M, **C3)
    assert "app header @0x10000" in str(exc.value)


def test_an_app_header_left_at_80mhz_fails(tmp_path):
    """40 MHz 的 bootloader 交接给 80 MHz 的 app = 同样的读不稳问题。"""
    path = _merged_bin(tmp_path, app=("dio", "4MB", "80m"))
    with pytest.raises(SystemExit) as exc:
        build_release.verify_merged(path, "40m", app_flash=APP_DIO_40M, **C3)
    assert "app header" in str(exc.value)


def test_a_truncated_file_fails_instead_of_raising_indexerror(tmp_path):
    path = tmp_path / "merged_binddecklite_c3_v9.9.9.bin"
    path.write_bytes(b"\xe9\x04")
    with pytest.raises(SystemExit) as exc:
        build_release.verify_merged(path, "40m", **C3)
    assert "merged image check FAILED" in str(exc.value)


def test_the_build_checks_the_artifact_before_publishing_it():
    """自检必须跑在落盘前，且失败时删掉半成品（不能留下像样的包）。"""
    source = _read(os.path.join(ROOT, "tools", "build_release.py"))
    assert "verify_merged(" in source
    assert ".partial" in source
    assert source.index("verify_merged(") < source.index("os.replace(partial")
    assert "os.remove(partial)" in source


# --- c3_dio 4 MB DIO 兜底包（WS-811 第 5 项） --------------------------------
#
# c3_dio 与 c3 的 app 是同一个 esp32c3 构建，差别只在 bootloader：c3_dio 用
# bl_idf 的 4 MB 版（ESP-IDF + CONFIG_SPI_FLASH_ROM_IMPL），c3 用 Arduino 自带
# 的那个。所以这里既断言目标表与自检，也断言 build_idf_bootloader() 真的按目标
# 校验 bootloader 头的 size —— 否则 4 MB 环境吃到 16 MB 配置时会被静默放行。

C3_DIO = dict(header_offset="0x0", expect_mode="dio", expect_size="4MB")


def test_the_c3_dio_target_is_a_4mb_dio_40m_fallback():
    target = build_release.TARGETS["c3_dio"]
    assert target["flash_size"] == "4MB"
    assert target.get("flash_mode") == "dio"
    assert target["flash_freq"] == "40m"
    assert target["bootloader_offset"] == "0x0"
    assert target["boot_app0_offset"] == "0xe000"
    # Same Arduino app as c3, so the OTA image must not be duplicated.
    assert target["env"] == build_release.TARGETS["c3"]["env"]
    assert target.get("ota", True) is False


def test_the_c3_dio_image_passes_with_4mb_headers(tmp_path, capsys):
    path = _merged_bin(tmp_path, app=APP_DIO_40M,
                       name="merged_binddecklite_c3_dio_v9.9.9.bin")
    build_release.verify_merged(path, "40m", app_flash=APP_DIO_40M, **C3_DIO)
    out = capsys.readouterr().out
    assert "magic ok, mode=dio, size=4MB, freq=40m" in out


def test_a_c3_dio_image_with_a_16mb_bootloader_header_fails(tmp_path):
    """把 c3_dio 的 bootloader 写成 16 MB 头 → 必须失败（烧了会起不来）。"""
    path = _merged_bin(tmp_path, size="16MB", app=APP_DIO_40M)
    with pytest.raises(SystemExit) as exc:
        build_release.verify_merged(path, "40m", app_flash=APP_DIO_40M, **C3_DIO)
    assert "size is 16MB, expected 4MB" in str(exc.value)


def _idf_header(test_flash_size):
    return bytes([
        build_release.IMAGE_MAGIC, 0x04, 0x02,
        (build_release.FLASH_SIZE_NAMES[test_flash_size] << 4)
        | build_release.FLASH_FREQ_NAMES["40m"],
    ])


def test_build_idf_bootloader_accepts_each_size_the_target_asks_for(tmp_path,
                                                                   monkeypatch):
    four = tmp_path / "idf_4mb.bin"
    four.write_bytes(_idf_header("4MB"))
    sixteen = tmp_path / "idf.bin"
    sixteen.write_bytes(_idf_header("16MB"))

    monkeypatch.setitem(build_release.IDF_BOOTLOADERS, "4MB",
                        {"env": "idf_4mb", "path": str(four)})
    monkeypatch.setitem(build_release.IDF_BOOTLOADERS, "16MB",
                        {"env": "idf", "path": str(sixteen)})

    assert build_release.build_idf_bootloader(True, "4MB") == str(four)
    assert build_release.build_idf_bootloader(True, "16MB") == str(sixteen)


def test_build_idf_bootloader_rejects_a_16mb_header_for_the_4mb_target(
        tmp_path, monkeypatch):
    """4 MB 环境实际吃 16 MB 配置的经典后果：包能打出来但设备起不来。"""
    path = tmp_path / "wrong.bin"
    path.write_bytes(_idf_header("16MB"))
    monkeypatch.setitem(build_release.IDF_BOOTLOADERS, "4MB",
                        {"env": "idf_4mb", "path": str(path)})

    with pytest.raises(SystemExit) as exc:
        build_release.build_idf_bootloader(True, "4MB")
    message = str(exc.value)
    assert "16MB" in message and "4MB" in message
    assert "idf_4mb" in message


def test_build_idf_bootloader_still_rejects_a_4mb_header_for_16mb(
        tmp_path, monkeypatch):
    """16 MB 那条断言不能因为参数化而变松。"""
    path = tmp_path / "wrong.bin"
    path.write_bytes(_idf_header("4MB"))
    monkeypatch.setitem(build_release.IDF_BOOTLOADERS, "16MB",
                        {"env": "idf", "path": str(path)})

    with pytest.raises(SystemExit) as exc:
        build_release.build_idf_bootloader(True, "16MB")
    assert "4MB" in str(exc.value) and "16MB" in str(exc.value)


def test_build_idf_bootloader_rejects_an_80mhz_header(tmp_path, monkeypatch):
    """WS-844: 4MB+80MHz 头（E9 03 02 2F）必须在合并前被拒。

    merge_bin 会把合并包头重写成 --flash_freq，下游 verify_merged() 看不到
    底层 bootloader 原本的频率，所以只能在读 bootloader 时拦住。
    """
    path = tmp_path / "wrong.bin"
    path.write_bytes(bytes([0xE9, 0x03, 0x02, 0x2F]))
    monkeypatch.setitem(build_release.IDF_BOOTLOADERS, "4MB",
                        {"env": "idf_4mb", "path": str(path)})

    with pytest.raises(SystemExit) as exc:
        build_release.build_idf_bootloader(True, "4MB")
    message = str(exc.value)
    assert "80m" in message
    assert "40m" in message


def test_build_idf_bootloader_rejects_a_qio_header(tmp_path, monkeypatch):
    """WS-844: QIO 头（byte2=0）同样必须被拒，DIO 是唯一允许的模式。"""
    path = tmp_path / "wrong.bin"
    # E9 07 00 20: 7 segments, QIO (0), 4MB (2), 40MHz (0).
    path.write_bytes(bytes([0xE9, 0x07, 0x00, 0x20]))
    monkeypatch.setitem(build_release.IDF_BOOTLOADERS, "4MB",
                        {"env": "idf_4mb", "path": str(path)})

    with pytest.raises(SystemExit) as exc:
        build_release.build_idf_bootloader(True, "4MB")
    message = str(exc.value)
    assert "qio" in message.lower()
    assert "dio" in message.lower()


def test_a_failed_merge_removes_the_partial_file(tmp_path, monkeypatch):
    """esptool 自己抛异常（不是我们的 SystemExit）时也不能留下 .partial。"""
    partial = tmp_path / "merged.partial"
    merged = tmp_path / "merged.bin"

    def failing_run(cmd, cwd=None, check=False):
        partial.write_bytes(b"\xe9")
        raise subprocess.CalledProcessError(1, cmd)

    monkeypatch.setattr(build_release.subprocess, "run", failing_run)
    target = dict(build_release.TARGETS["c3"])
    with pytest.raises(subprocess.CalledProcessError):
        build_release.merge_and_verify(["esptool"], str(partial), str(merged), target)
    assert not partial.exists(), "merge 失败后 .partial 仍留在 dist/"
    assert not merged.exists()


def test_a_failed_self_check_removes_the_partial_file(tmp_path, monkeypatch):
    partial = tmp_path / "merged.partial"
    merged = tmp_path / "merged.bin"
    partial.write_bytes(b"\xff" * 0x18000)   # no partition magic, no headers
    monkeypatch.setattr(build_release.subprocess, "run", lambda *a, **k: None)
    target = dict(build_release.TARGETS["c3_dio"])
    with pytest.raises(SystemExit):
        build_release.merge_and_verify(["esptool"], str(partial), str(merged), target)
    assert not partial.exists()
    assert not merged.exists()


def test_the_production_target_table_is_self_consistent():
    build_release.validate_targets(build_release.TARGETS)


def test_a_c3_dio_target_declared_as_16mb_is_rejected():
    """merge_bin 会把合并包的头改写成 --flash_size，所以只能查目标表本身。

    把 c3_dio 的 flash_size 写成 16MB（验收里说的「自检故意改坏」）时，
    4 MB 的 bootloader 会被贴上 16 MB 的头 —— 必须在合并前就失败。
    """
    targets = {name: dict(t) for name, t in build_release.TARGETS.items()}
    targets["c3_dio"]["flash_size"] = "16MB"
    with pytest.raises(SystemExit) as exc:
        build_release.validate_targets(targets)
    message = str(exc.value)
    assert "c3_dio" in message
    assert "4MB" in message and "16MB" in message
