"""Framed backup operations over one authenticated SSH channel per endpoint."""

import base64
import contextlib
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import time
import uuid

STATE = b".easymanage-backup"
MARKER = b"EasyManage data backup 1\n"
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
REGULAR = os.O_NOFOLLOW | os.O_NONBLOCK
BLOCK = 4 * 1024 * 1024
FICLONE = 0x40049409
SNAPSHOT_NAME = re.compile(rb"[0-9]{20}-[0-9a-f]{32}")
WORK_NAME = re.compile(rb"[0-9a-f]{32}")
stdin, stdout = sys.stdin.buffer, sys.stdout.buffer
last_pulse = time.monotonic()
scan_bytes = None


class BackupError(Exception):
    pass


def reply(**fields):
    stdout.write(json.dumps(fields, ensure_ascii=True, separators=(",", ":")).encode() + b"\n")
    stdout.flush()


def pulse():
    global last_pulse
    now = time.monotonic()
    if now - last_pulse >= 2:
        reply(pulse=True, scanned_bytes=scan_bytes)
        last_pulse = now


def encode(value):
    return base64.b64encode(value).decode("ascii")


def decode(value):
    return base64.b64decode(value, validate=True)


def parts(path):
    components = path.split(b"/")
    if any(name in (b"", b".", b"..") or b"\0" in name for name in components):
        raise BackupError("目录路径包含无效的路径成分")
    return components


def mount_id(fd):
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info:
        for line in info:
            if line.startswith("mnt_id:"):
                return line.split()[1]
    raise BackupError("无法确认目录挂载边界")


def identity(info):
    return f"{info.st_dev}:{info.st_ino}"


def version(info):
    return f"{identity(info)}:{info.st_mode}:{info.st_size}:{info.st_mtime_ns}:{info.st_ctime_ns}"


def read_entry(parent, name):
    return os.stat(name, dir_fd=parent, follow_symlinks=False)


def maybe_entry(parent, name):
    try:
        return read_entry(parent, name)
    except FileNotFoundError:
        return None


def expect(info, stamp):
    if info is None or version(info) != stamp:
        raise BackupError("目录或文件在任务期间发生变化，请检查并续传")


def open_absolute(path):
    fd = os.open(b"/", DIRECTORY)
    ancestors = [identity(os.fstat(fd))]
    try:
        for name in parts(path[1:]):
            child = os.open(name, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
            ancestors.append(identity(os.fstat(fd)))
        return fd, ancestors
    except BaseException:
        os.close(fd)
        raise


def open_file(parent, name, flags, stamp=None):
    fd = os.open(name, flags | REGULAR, 0o600, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise BackupError("路径已被替换或不是普通文件")
        if stamp is not None:
            expect(info, stamp)
        return fd
    except BaseException:
        os.close(fd)
        raise


def file_hash(fd):
    global scan_bytes
    digest = hashlib.sha256()
    offset = 0
    while data := os.pread(fd, BLOCK, offset):
        digest.update(data)
        offset += len(data)
        if scan_bytes is not None:
            scan_bytes += len(data)
        pulse()
    return digest.hexdigest()


class Tree:
    def __init__(self, path):
        self.path = os.fsencode(path)
        if not self.path.startswith(b"/"):
            raise BackupError("请提供 Linux 绝对目录路径")
        self.fd, self.ancestors = open_absolute(self.path)
        self.mount = mount_id(self.fd)
        self.device = os.fstat(self.fd).st_dev
        try:
            with open("/etc/machine-id", "rb") as file:
                self.machine = file.read(128).strip().decode("ascii")
        except (OSError, UnicodeError):
            self.machine = ""
        self.check_state()

    def check_root(self):
        current, ancestors = open_absolute(self.path)
        try:
            if ancestors[-1] != self.ancestors[-1] or mount_id(current) != self.mount:
                raise BackupError("根目录在任务期间被移动或重新挂载")
        finally:
            os.close(current)

    def open_dir(self, parent, name, create=False):
        if create:
            try:
                os.mkdir(name, 0o700, dir_fd=parent)
                os.fsync(parent)
            except FileExistsError:
                pass
        fd = os.open(name, DIRECTORY, dir_fd=parent)
        try:
            if mount_id(fd) != self.mount:
                raise BackupError("目录中含有子挂载，请将它作为独立根目录处理")
            return fd
        except BaseException:
            os.close(fd)
            raise

    @contextlib.contextmanager
    def parent(self, path, base=None, create=False):
        components = parts(path)
        if base is None and components[0] == STATE:
            raise BackupError("备份状态目录由系统保留")
        fd = os.dup(self.fd if base is None else base)
        try:
            for name in components[:-1]:
                child = self.open_dir(fd, name, create)
                os.close(fd)
                fd = child
            yield fd, components[-1]
        finally:
            os.close(fd)

    def check_state(self):
        if maybe_entry(self.fd, STATE) is None:
            return False
        fd = self.open_dir(self.fd, STATE)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise BackupError("备份状态目录归属或权限不匹配")
            marker = open_file(fd, b"version", os.O_RDONLY)
            try:
                if os.read(marker, len(MARKER) + 1) != MARKER:
                    raise BackupError("目录已存在同名的备份状态路径")
            finally:
                os.close(marker)
        finally:
            os.close(fd)
        return True

    def walk(self, directory, prefix, checksums, depth=0):
        if depth > 256:
            raise BackupError("目录层级超过 256 层")
        start = version(os.fstat(directory))
        with os.scandir(directory) as entries:
            for entry in entries:
                name = os.fsencode(entry.name)
                if not prefix and name == STATE:
                    self.check_state()
                    continue
                rel = prefix + name
                info = entry.stat(follow_symlinks=False)
                if info.st_dev != self.device:
                    raise BackupError("目录中含有子挂载，请将它作为独立根目录处理")
                mode = info.st_mode
                record = {"path": encode(rel), "stamp": version(info), "mode": mode & 0o777,
                          "mtime": str(info.st_mtime_ns), "size": 0}
                if stat.S_ISDIR(mode):
                    child = self.open_dir(directory, name)
                    try:
                        expect(os.fstat(child), record["stamp"])
                        yield dict(record, kind="directory")
                        yield from self.walk(child, rel + b"/", checksums, depth + 1)
                    finally:
                        os.close(child)
                elif stat.S_ISREG(mode):
                    record.update(kind="file", size=info.st_size)
                    if checksums:
                        fd = open_file(directory, name, os.O_RDONLY, record["stamp"])
                        try:
                            record["digest"] = file_hash(fd)
                            expect(os.fstat(fd), record["stamp"])
                        finally:
                            os.close(fd)
                    yield record
                elif stat.S_ISLNK(mode):
                    target = os.readlink(name, dir_fd=directory)
                    expect(read_entry(directory, name), record["stamp"])
                    yield dict(record, kind="symlink", size=len(target), link=encode(target))
                else:
                    yield dict(record, kind="special")
                pulse()
        expect(os.fstat(directory), start)

    def manifest(self, checksums):
        global scan_bytes
        scan_bytes = 0 if checksums else None
        self.check_root()
        with open("/proc/self/mountinfo", "rb") as mounts:
            for row in mounts:
                location = row.split(b" ", 5)[4]
                location = re.sub(rb"\\([0-7]{3})", lambda m: bytes([int(m[1], 8)]), location)
                if location.startswith(self.path + b"/"):
                    raise BackupError("目录中含有子挂载，请将它作为独立根目录处理")
        batch = []
        for entry in self.walk(self.fd, b"", checksums):
            batch.append(entry)
            if len(batch) == 64:
                reply(rows=batch)
                batch = []
        if batch:
            reply(rows=batch)
        reply(ok=True, scanned_bytes=scan_bytes)
        scan_bytes = None

    def purge(self, parent, name):
        child = self.open_dir(parent, name)
        try:
            with os.scandir(child) as items:
                for item in items:
                    if item.is_dir(follow_symlinks=False):
                        self.purge(child, os.fsencode(item.name))
                    else:
                        os.unlink(item.name, dir_fd=child)
                    pulse()
        finally:
            os.close(child)
        os.rmdir(name, dir_fd=parent)
        os.fsync(parent)


def fd_write(fd, data, offset):
    remaining = memoryview(data)
    while remaining:
        count = os.pwrite(fd, remaining, offset)
        if not count:
            raise BackupError("暂存文件写入不完整")
        offset += count
        remaining = remaining[count:]


class Receiver:
    def __init__(self, tree, job):
        self.tree = tree
        self.job = job.encode("ascii")
        if not WORK_NAME.fullmatch(self.job):
            raise BackupError("无效的备份任务编号")
        tree.check_root()
        try:
            os.mkdir(STATE, 0o700, dir_fd=tree.fd)
        except FileExistsError:
            tree.check_state()
        else:
            new = tree.open_dir(tree.fd, STATE)
            try:
                marker = open_file(new, b"version", os.O_WRONLY | os.O_CREAT | os.O_EXCL)
                try:
                    os.write(marker, MARKER)
                    os.fsync(marker)
                finally:
                    os.close(marker)
                os.fsync(new)
                os.fsync(tree.fd)
            finally:
                os.close(new)
        state = tree.open_dir(tree.fd, STATE)
        lock = open_file(state, b"lock", os.O_RDWR | os.O_CREAT)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise BackupError("目标目录已有同步任务运行") from error
        self.lock = lock
        self.work = tree.open_dir(state, b"work", True)
        self.snapshots = tree.open_dir(state, b"snapshots", True)
        os.close(state)
        pending = os.listdir(self.work)
        if any(os.fsencode(name) != self.job for name in pending):
            raise BackupError("目标目录有未完成的同步任务，请先续传或结束原任务")
        self.job_dir = tree.open_dir(self.work, self.job) if pending else None
        self.old = None
        self.stage = None
        self.sealed = {}
        self.archive_dir = None

    def workspace(self):
        if self.job_dir is None:
            self.job_dir = self.tree.open_dir(self.work, self.job, True)
        return self.job_dir

    @staticmethod
    def stage_name(path):
        return hashlib.sha256(path).hexdigest().encode("ascii") + b".part"

    def prepare(self, path, old_stamp):
        key = self.stage_name(path)
        work = self.workspace()
        info = maybe_entry(work, key)
        if info is not None and info.st_nlink > 1:
            # A crash after the install link may leave a second name for the live file.
            os.unlink(key, dir_fd=work)
        self.stage = open_file(work, key, os.O_RDWR | os.O_CREAT)
        self.stage_key = key
        self.cloned = False
        if old_stamp is not None:
            with self.tree.parent(path) as (parent, name):
                self.old = open_file(parent, name, os.O_RDONLY, old_stamp)
            if os.fstat(self.stage).st_size == 0:
                try:
                    fcntl.ioctl(self.stage, FICLONE, self.old)
                    self.cloned = True
                except OSError:
                    pass
        reply(ok=True)

    def block(self, offset, length, digest):
        if not 0 < length <= BLOCK or offset < 0:
            raise BackupError("无效的数据块范围")
        existing = os.pread(self.stage, length, offset)
        if len(existing) == length and hashlib.sha256(existing).hexdigest() == digest:
            reply(ok=True, used="reused" if self.cloned else "resumed")
            return
        if self.old is not None:
            old = os.pread(self.old, length, offset)
            if len(old) == length and hashlib.sha256(old).hexdigest() == digest:
                fd_write(self.stage, old, offset)
                os.fdatasync(self.stage)
                reply(ok=True, used="reused")
                return
        reply(need=True)
        data = stdin.read(length)
        if len(data) != length or hashlib.sha256(data).hexdigest() != digest:
            raise BackupError("收到的数据块校验失败，暂存文件保留已验证部分")
        fd_write(self.stage, data, offset)
        os.fdatasync(self.stage)
        reply(ok=True, used="sent")

    def seal(self, size, digest):
        os.ftruncate(self.stage, size)
        if file_hash(self.stage) != digest:
            raise BackupError("目标暂存文件的完整校验失败，请续传")
        os.fsync(self.stage)
        self.sealed[self.stage_key] = version(os.fstat(self.stage))
        os.close(self.stage)
        self.stage = None
        if self.old is not None:
            os.close(self.old)
            self.old = None
        reply(ok=True)

    def detach_archive(self, parent, name, old_parent, old_name, stamp, symlink):
        fd = (os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent) if symlink
              else open_file(parent, name, os.O_RDONLY, stamp))
        try:
            info = os.fstat(fd)
            expect(info, stamp)
            if symlink:
                os.symlink(os.readlink(name, dir_fd=parent), old_name, dir_fd=old_parent)
            else:
                work = self.workspace()
                temp = uuid.uuid4().hex.encode() + b".copy"
                out = open_file(work, temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
                try:
                    try:
                        fcntl.ioctl(out, FICLONE, fd)
                    except OSError:
                        offset = 0
                        while data := os.pread(fd, BLOCK, offset):
                            fd_write(out, data, offset)
                            offset += len(data)
                            pulse()
                    expect(os.fstat(fd), stamp)
                    os.fchmod(out, info.st_mode & 0o777)
                    os.utime(out, ns=(info.st_atime_ns, info.st_mtime_ns))
                    os.fsync(out)
                    os.link(temp, old_name, src_dir_fd=work, dst_dir_fd=old_parent,
                            follow_symlinks=False)
                finally:
                    os.close(out)
                    os.unlink(temp, dir_fd=work)
            os.fsync(old_parent)
            expect(read_entry(parent, name), stamp)
            os.unlink(name, dir_fd=parent)
            return version(os.fstat(fd))
        finally:
            os.close(fd)

    def archive(self, path, kind, stamp):
        self.tree.check_root()
        if self.archive_dir is None:
            work = self.workspace()
            previous = maybe_entry(work, b"before") is not None
            snapshot = self.tree.open_dir(work, b"before", True)
            try:
                if previous:
                    revisions = self.tree.open_dir(snapshot, b"revisions", True)
                    try:
                        self.archive_dir = self.tree.open_dir(revisions, uuid.uuid4().hex.encode(), True)
                    finally:
                        os.close(revisions)
                else:
                    self.archive_dir = self.tree.open_dir(snapshot, b"original", True)
            finally:
                os.close(snapshot)
        with self.tree.parent(path) as (parent, name), \
                self.tree.parent(path, self.archive_dir, True) as (old_parent, old_name):
            info = read_entry(parent, name)
            updated = None
            if kind == "directory":
                # Earlier operations removed this directory's children. rmdir refuses
                # the operation if a concurrent writer has added a new entry.
                if not stat.S_ISDIR(info.st_mode) or version(info).split(":")[:3] != stamp.split(":")[:3]:
                    raise BackupError("目标目录在归档前发生变化")
                os.close(self.tree.open_dir(old_parent, old_name, True))
                os.rmdir(name, dir_fd=parent)
            else:
                expect(info, stamp)
                if maybe_entry(old_parent, old_name) is not None:
                    raise BackupError("目标历史快照已有同名文件")
                if info.st_nlink > 1:
                    updated = self.detach_archive(parent, name, old_parent, old_name, stamp,
                                                  kind == "symlink")
                else:
                    os.rename(name, old_name, src_dir_fd=parent, dst_dir_fd=old_parent)
            os.fsync(parent)
            os.fsync(old_parent)
        reply(ok=True, stamp=updated)

    def install(self, path, kind, mode, mtime, link):
        self.tree.check_root()
        with self.tree.parent(path) as (parent, name):
            if kind == "directory":
                os.mkdir(name, 0o700, dir_fd=parent)
            elif kind == "symlink":
                os.symlink(decode(link), name, dir_fd=parent)
            elif kind == "file":
                work = self.workspace()
                key = self.stage_name(path)
                if key not in self.sealed:
                    raise BackupError("文件尚未完成传输校验")
                fd = open_file(work, key, os.O_RDONLY, self.sealed[key])
                try:
                    os.link(key, name, src_dir_fd=work, dst_dir_fd=parent, follow_symlinks=False)
                    os.fchmod(fd, mode & 0o777)
                    os.utime(fd, ns=(os.fstat(fd).st_atime_ns, int(mtime)))
                    os.fsync(fd)
                    os.unlink(key, dir_fd=work)
                    os.fsync(work)
                finally:
                    os.close(fd)
            else:
                raise BackupError("同步仅支持普通文件、目录和符号链接")
            os.fsync(parent)
            reply(ok=True, stamp=version(read_entry(parent, name)))

    def finish(self):
        self.tree.check_root()
        snapshots = sorted((os.fsencode(name) for name in os.listdir(self.snapshots)), reverse=True)
        if any(not SNAPSHOT_NAME.fullmatch(name) for name in snapshots):
            raise BackupError("备份快照目录内有未知条目，未清理历史快照")
        if self.job_dir is not None:
            if self.archive_dir is not None:
                os.close(self.archive_dir)
                self.archive_dir = None
            if maybe_entry(self.job_dir, b"before") is not None:
                after_latest = int(snapshots[0].split(b"-", 1)[0]) + 1 if snapshots else 0
                marker = max(after_latest, time.time_ns())
                snapshot = f"{marker:020d}-".encode() + self.job
                os.rename(b"before", snapshot, src_dir_fd=self.job_dir, dst_dir_fd=self.snapshots)
                os.fsync(self.snapshots)
                os.fsync(self.job_dir)
                snapshots.insert(0, snapshot)
            os.close(self.job_dir)
            self.job_dir = None
            self.tree.purge(self.work, self.job)
        for name in snapshots[2:]:
            self.tree.purge(self.snapshots, name)
        reply(ok=True, snapshots=[name.decode("ascii") for name in snapshots[:2]])


def serve():
    tree = receiver = source = cached = None
    for line in iter(lambda: stdin.readline(32 * 1024), b""):
        try:
            cmd = json.loads(line)
            op = cmd["op"]
            if op == "hello":
                tree = Tree(cmd["root"])
                reply(ok=True, ancestors=tree.ancestors, machine=tree.machine)
            elif op == "manifest":
                tree.manifest(cmd["checksums"])
            elif op == "begin":
                receiver = Receiver(tree, cmd["job"])
                reply(ok=True)
            elif op == "source":
                path = decode(cmd["path"])
                with tree.parent(path) as (parent, name):
                    source = open_file(parent, name, os.O_RDONLY, cmd["stamp"])
                reply(ok=True)
            elif op == "chunk":
                cached = os.pread(source, cmd["length"], cmd["offset"])
                if len(cached) != cmd["length"]:
                    raise BackupError("读取时源文件长度变化")
                reply(ok=True, digest=hashlib.sha256(cached).hexdigest())
            elif op == "payload":
                stdout.write(cached)
                stdout.flush()
            elif op == "source_done":
                expect(os.fstat(source), cmd["stamp"])
                os.close(source)
                source = cached = None
                reply(ok=True)
            elif op == "verify":
                with tree.parent(decode(cmd["path"])) as (parent, name):
                    fd = open_file(parent, name, os.O_RDONLY, cmd["stamp"])
                    try:
                        verified = file_hash(fd) == cmd["digest"]
                        expect(os.fstat(fd), cmd["stamp"])
                    finally:
                        os.close(fd)
                if not verified:
                    raise BackupError("目标文件内容在同步期间发生变化")
                reply(ok=True)
            elif op == "prepare":
                receiver.prepare(decode(cmd["path"]), cmd.get("old_stamp"))
            elif op == "block":
                receiver.block(cmd["offset"], cmd["length"], cmd["digest"])
            elif op == "seal":
                receiver.seal(cmd["size"], cmd["digest"])
            elif op == "archive":
                receiver.archive(decode(cmd["path"]), cmd["kind"], cmd["stamp"])
            elif op == "install":
                receiver.install(decode(cmd["path"]), cmd["kind"], cmd["mode"], cmd["mtime"], cmd.get("link"))
            elif op == "finish":
                receiver.finish()
            elif op == "quit":
                reply(ok=True)
                return
            else:
                raise BackupError("未知的备份操作")
        except BackupError as error:
            reply(error=str(error))
            return
        except OSError as error:
            reply(error=f"节点文件系统操作失败（{error.strerror or error.__class__.__name__}）")
            return
        except (ValueError, KeyError, OverflowError) as error:
            reply(error=f"节点收到无效的备份请求（{error.__class__.__name__}）")
            return


if __name__ == "__main__":
    serve()
