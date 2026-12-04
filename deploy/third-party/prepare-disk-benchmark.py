#!/usr/bin/env python3
"""Materialize pinned CrystalDiskMark presets and native DiskSpd engines."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import platform
import re
import subprocess
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
VENDOR = ROOT / "third_party"
CDM = ("https://github.com/hiyohiyo/CrystalDiskMark.git", "8eb3bc1e155ffbd4cf8633a27c6b751303517cbd")
CDM_DISKSPD = ("https://github.com/hiyohiyo/diskspd.git", "b6fbca202a4576a5e8ad8dee560c131dd9aeacdd")
LINUX = ("https://github.com/microsoft/diskspd-for-linux.git", "aa21cf9c42f9bbed415e34854ade32114fe6667e")
ARCHIVE = "https://downloads.sourceforge.net/project/crystaldiskmark/8.0.5/CrystalDiskMark8_0_5.zip"
DIGEST = "df8bdda603d4104fb082f1d5f2cd9010cc37e1db71f0c8c8a650619838bc827e"


def checkout(name, pin):
    directory = VENDOR / name
    if not directory.exists():
        subprocess.run(["git", "clone", "--no-checkout", pin[0], directory], check=True)
        subprocess.run(["git", "-C", directory, "checkout", "--quiet", "--detach", pin[1]], check=True)
    # Read immutable Git objects. Preserve local branches and working changes.
    subprocess.run(["git", "-C", directory, "cat-file", "-e", pin[1] + "^{commit}"], check=True)
    return directory


def source(directory, pin, name):
    return subprocess.check_output(["git", "-C", directory, "show", pin[1] + ":" + name])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--archive", type=Path, help="Use an already downloaded official standard ZIP")
    parser.add_argument("--libaio-prefix", type=Path, help="Private prefix containing libaio.h and libaio.a")
    args = parser.parse_args()
    arch = {"x86_64": "x64", "aarch64": "arm64"}[platform.machine()]
    out = args.output.resolve()
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    if out.stat().st_mode & 0o022:
        raise ValueError("choose a private output directory (mode 0700)")
    cdm = checkout("CrystalDiskMark", CDM)
    checkout("cdm-diskspd", CDM_DISKSPD)
    linux = checkout("diskspd-for-linux", LINUX)
    dlg = source(cdm, CDM, "DiskMarkDlg.cpp").decode("utf-8-sig").split("BOOL CDiskMarkDlg::IsDefaultMode()", 1)[1].split("return TRUE", 1)[0]
    pattern = r"m_BenchSize\[(\d)\] == (\d+)\s*&&\s*m_BenchQueues\[\1\] == (\d+)\s*&&\s*m_BenchThreads\[\1\] == (\d+)\s*&&\s*m_BenchType\[\1\] == BENCH_(SEQ|RND)"
    profiles = [{"kib": int(k), "queue": int(q), "threads": int(t), "random": kind == "RND"} for i, k, q, t, kind in re.findall(pattern, dlg) if int(i) < 4]
    if len(profiles) != 4:
        raise ValueError("unexpected CrystalDiskMark default profile")
    with tempfile.TemporaryDirectory(dir=out.parent) as stage:
        work = Path(stage)
        archive = args.archive or work / "cdm.zip"
        if not args.archive:
            urllib.request.urlretrieve(ARCHIVE, archive)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != DIGEST:
            raise ValueError("official archive SHA-256 mismatch")
        package = work / "package"
        package.mkdir()
        def engine(name, data):
            (package / (name + ".gz")).write_bytes(gzip.compress(data, compresslevel=9, mtime=0))
        with zipfile.ZipFile(archive) as z:
            for arch_name, filename in [("x64", "64"), ("arm64", "A64"), ("x86", "32")]:
                engine("windows-" + arch_name, z.read("CdmResource/DiskSpd/DiskSpd" + filename + ".exe"))
            for member in ["COPYRIGHT.txt", "DiskSpd-LICENSE.txt"]:
                (package / member).write_bytes(z.read("License/" + member))
        (package / "Linux-DiskSpd-LICENSE").write_bytes(source(linux, LINUX, "LICENSE"))
        for notice in ("libaio-NOTICE", "LGPL-2.1"):
            (package / notice).write_bytes((Path(__file__).with_name("disk-benchmark") / notice).read_bytes())
        src = work / "src"
        src.mkdir()
        names = subprocess.check_output(["git", "-C", linux, "ls-tree", "--name-only", "-r", LINUX[1], "src"], text=True).splitlines()
        for name in names:
            (work / name).write_bytes(source(linux, LINUX, name))
        patch = Path(__file__).with_name("disk-benchmark") / "linux-regular-file.patch"
        subprocess.run(["patch", "--silent", "-p1", "-i", patch], cwd=work, check=True)
        libflags = []
        if args.libaio_prefix:
            prefix = args.libaio_prefix.resolve()
            lib = next((prefix / "lib").rglob("libaio.a"))
            libflags = ["-I" + str(prefix / "include"), "-L" + str(lib.parent)]
        binary = work / "diskspd"
        subprocess.run(["g++", "-O2", "-std=c++11", "-D_FILE_OFFSET_BITS=64", "-static", "-s", *libflags,
                        *sorted(src.glob("*.cc")), "-o", binary, "-lpthread", "-lrt", "-laio"], check=True)
        engine("linux-" + arch, binary.read_bytes())
        (package / "profiles.json").write_text(json.dumps(profiles, ensure_ascii=True) + "\n")
        if json.loads((Path(__file__).with_name("disk-benchmark") / "profiles.json").read_text()) != profiles:
            raise ValueError("the checked-in presets differ from the pinned upstream source")
        for path in package.iterdir():
            path.chmod(0o600)
            path.replace(out / path.name)


if __name__ == "__main__":
    main()
