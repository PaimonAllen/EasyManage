"""EasyManage's single-run adapter for Microsoft's DiskSpd for Linux."""
import base64
import ctypes
import errno
import gzip
import json
import os
import re
import select
import signal
import socket
import subprocess
import sys
import time

MIB = 1024 * 1024
LOCAL_FS = {"ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs"}
DURATION = 2


class Stop(Exception):
    pass


def emit(event, **fields):
    print(json.dumps(dict(event=event, **fields)), flush=True)


def checkpoint(deadline):
    if time.monotonic() >= deadline:
        raise Stop("timeout")
    if select.select([0], [], [], 0)[0] and not os.read(0, 4096):
        raise Stop("cancelled")


def mount_fd(path, device):
    if not path.startswith("/") or os.path.normpath(path) != path or path.startswith("//"):
        raise Stop("target")
    if path in ("/boot", "/efi") or path.startswith(("/boot/", "/efi/")):
        raise Stop("target")
    # Match before opening so a removed filesystem cannot fall back to its parent.
    ids = set()
    with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as mounts:
        for line in mounts:
            before, after = line.rstrip().split(" - ", 1)
            cols = before.split()
            point = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), cols[4])
            if point == path and cols[2] == device and after.split()[0] in LOCAL_FS and "rw" in cols[5].split(","):
                ids.add(cols[0])
    if not ids:
        raise Stop("target")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open("/", flags)
    try:
        for part in path.split("/")[1:]:
            if part:
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
        with open("/proc/self/fdinfo/%d" % fd) as info:
            if not any(s.startswith("mnt_id:") and s.split()[1] in ids for s in info):
                raise Stop("target")
        return fd
    except BaseException:
        os.close(fd)
        raise


def write_all(fd, data):
    buf = memoryview(data)
    while buf:
        count = os.write(fd, buf)
        if count <= 0:
            raise OSError("short write")
        buf = buf[count:]


def sample(engine, data, profile, direction, deadline):
    args = ["/proc/self/fd/%d" % engine, "-W0", "-d%d" % DURATION, "-n", "-Sd",
            "-b%dK" % profile["kib"], "-o%d" % profile["queue"], "-t%d" % profile["threads"],
            "-w100" if direction == "write" else "-w0"]
    if profile["random"]:
        args.append("-r")
    if direction == "write":
        args.append("-Zr")
    args.append("/proc/self/fd/%d" % data)
    parent = os.getpid()
    def die_with_worker():
        if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != parent:
            os._exit(1)
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env={"LC_ALL": "C"}, pass_fds=(engine, data), preexec_fn=die_with_worker) as child:
        try:
            while True:
                checkpoint(deadline)
                try:
                    out, _ = child.communicate(timeout=0.15)
                    break
                except subprocess.TimeoutExpired:
                    pass
        finally:
            child.kill()
            child.wait()
    totals = re.findall(rb"^total:\s+(\d+)\s*\|", out, re.M)
    if child.returncode or len(totals) != 3 or int(totals[0]) <= 0:
        raise Stop("engine")
    return int(totals[0]) / DURATION / 1_000_000


def run(cfg, engine):
    root = mount_fd(cfg["mount"], cfg["device"])
    try:
        requested = cfg["size_mib"] * MIB
        vfs = os.fstatvfs(root)
        if vfs.f_bavail * vfs.f_frsize < requested + 2048 * MIB:
            raise Stop("space")
        try:
            data = os.open(".", os.O_TMPFILE | os.O_EXCL | os.O_RDWR | os.O_CLOEXEC, 0o600, dir_fd=root)
        except OSError as exc:
            if exc.errno in (errno.EINVAL, errno.EOPNOTSUPP, errno.EISDIR):
                raise Stop("unsupported")
            raise
    finally:
        os.close(root)
    deadline = time.monotonic() + 180
    try:
        os.posix_fallocate(data, 0, requested)
        for _ in range(cfg["size_mib"]):
            checkpoint(deadline)
            write_all(data, os.urandom(MIB))
        os.fdatasync(data)
        os.posix_fadvise(data, 0, 0, os.POSIX_FADV_DONTNEED)
        for row, profile in enumerate(cfg["profiles"]):
            if cfg["row"] is not None and cfg["row"] != row:
                continue
            for direction in ("read", "write"):
                for rnd in range(1, cfg["rounds"] + 1):
                    checkpoint(deadline)
                    fields = dict(row=row, direction=direction, round=rnd)
                    emit("phase", **fields)
                    speed = sample(engine, data, profile, direction, deadline)
                    emit("sample", mb_s=speed, **fields)
    finally:
        os.close(data)


def main():
    status = "failed"
    try:
        os.nice(19)
        # A passwordless sudo may leave its supplied password line unread.
        for _ in range(2):
            line = sys.stdin.buffer.readline(5 * MIB)
            if line.startswith(b"EMB1 "):
                break
        else:
            raise Stop("engine")
        cfg = json.loads(line[5:])
        engine = os.memfd_create("easymanage-diskspd", os.MFD_CLOEXEC)
        try:
            write_all(engine, gzip.decompress(base64.b64decode(cfg.pop("engine"))))
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as lock:
                try:
                    lock.bind("\0easymanage-disk-benchmark-v1")
                except OSError as exc:
                    if exc.errno == errno.EADDRINUSE:
                        raise Stop("busy")
                    raise
                run(cfg, engine)
        finally:
            os.close(engine)
        status = "complete"
    except Stop as exc:
        status = str(exc)
    except OSError as exc:
        status = "space" if exc.errno in (errno.ENOSPC, errno.EDQUOT) else "io"
    except Exception:
        status = "engine"
    emit("done", reason=status, released=True)


if __name__ == "__main__":
    main()
