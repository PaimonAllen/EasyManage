#!/usr/bin/env python3
"""Exercise native DiskSpd and cleanup on an isolated RAM mount, never a user volume."""
import argparse
import base64
import gzip
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
WORKER = ROOT / "deploy/linux/operations/disk-benchmark.py"
PRESETS = ROOT / "deploy/third-party/disk-benchmark/profiles.json"
MOUNT = Path("/mnt")
TEST_LOADER = """
import importlib.util, os, sys
s=importlib.util.spec_from_file_location('worker',sys.argv[1]); w=importlib.util.module_from_spec(s); s.loader.exec_module(w)
assert os.path.ismount('/mnt') and os.readlink('/proc/self/ns/mnt') != sys.argv[2]
assert any(' /mnt ' in line and ' - tmpfs ' in line for line in open('/proc/self/mountinfo'))
w.LOCAL_FS.add('tmpfs')  # The production adapter rejects memory filesystems.
w.main()
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", required=True, type=Path)
    parser.add_argument("--host-mount-namespace", required=True)
    args = parser.parse_args()
    assert os.readlink("/proc/self/ns/mnt") != args.host_mount_namespace
    assert any(" /mnt " in s and " - tmpfs " in s for s in Path("/proc/self/mountinfo").read_text().splitlines())
    profiles = json.loads(PRESETS.read_text())
    dev = os.stat(MOUNT).st_dev
    baseline = os.statvfs(MOUNT).f_bfree

    def start(*, row=2, engine=None, size=8, device=None, mount="/mnt"):
        cfg = {"mount": mount, "device": device or f"{os.major(dev)}:{os.minor(dev)}",
               "size_mib": size, "rounds": 1, "row": row, "profiles": profiles,
               "engine": base64.b64encode(engine if engine is not None else args.engine.read_bytes()).decode()}
        p = subprocess.Popen([sys.executable,"-B","-c",TEST_LOADER,str(WORKER),args.host_mount_namespace],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        p.stdin.write(b"EMB1 " + json.dumps(cfg).encode() + b"\n")
        return p

    def event(p):
        assert select.select([p.stdout], [], [], 25)[0], "timeout waiting for benchmark worker"
        data = p.stdout.readline()
        assert data, ("worker exited without a terminal event",p.poll())
        return json.loads(data)

    def clean(p):
        p.wait(timeout=10)
        if not p.stdin.closed:
            p.stdin.close()
        p.stdout.close()
        for _ in range(100):
            if os.statvfs(MOUNT).f_bfree == baseline:
                break
            time.sleep(.05)
        assert not list(MOUNT.iterdir())
        assert os.statvfs(MOUNT).f_bfree == baseline, "allocated blocks remain"

    p = start(row=None)
    samples = []
    while True:
        frame = event(p)
        if frame["event"] == "done":
            assert frame == {"event":"done","reason":"complete","released":True}, frame
            break
        if frame["event"] == "sample":
            assert frame["mb_s"] > 0
            samples.append((frame["row"],frame["direction"]))
    assert samples == [(i,d) for i in range(4) for d in ("read","write")]
    clean(p)
    print("four native DiskSpd profiles, eight measurements, zero retained blocks",flush=True)

    for hard in [False, True]:
        p = start()
        assert event(p)["event"] == "phase"
        assert not list(MOUNT.iterdir()) and os.statvfs(MOUNT).f_bfree < baseline
        time.sleep(.25)
        if hard:
            p.kill()
        else:
            p.stdin.close()
            assert event(p) == {"event":"done","reason":"cancelled","released":True}
        clean(p)
    print("cancellation and SIGKILL during native I/O both released all blocks",flush=True)

    for params, expected in [
        ({"engine":gzip.compress(b"#!/bin/sh\nexit 1\n")}, "engine"),
        ({"device":"999:999"}, "target"),
        ({"mount":"/mnt/../mnt"}, "target"),
        ({"size":os.statvfs(MOUNT).f_bavail*os.statvfs(MOUNT).f_frsize//(1024**2)+1}, "space"),
    ]:
        p = start(**params)
        frame = event(p)
        while frame["event"] != "done":
            frame = event(p)
        assert frame["reason"] == expected and frame["released"], frame
        clean(p)
    print("engine failure, changed mount, invalid path and insufficient space left zero retained blocks")


if __name__ == "__main__":
    main()
