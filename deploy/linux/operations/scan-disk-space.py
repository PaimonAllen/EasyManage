#!/usr/bin/env python3
"""Bounded read-only disk analysis. Invoked as fixed code, never from remote files.

File metadata is aggregated in memory; only directory or inode-owner summaries
leave the scanner. No per-file database or temporary files. No symlink following, file
content, cleanup or shell execution. Stdout is batched NDJSON; stdin closes or
receives x to cancel, p to pause or r to resume. Results are lower bounds when incomplete.
"""
import errno
import json
import os
import pwd
import resource
import select
import signal
import stat
import sys
import time
from types import SimpleNamespace

MAX_DEPTH = 64
LOCAL_FS = {'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'jfs', 'reiserfs',
            'ntfs', 'ntfs3', 'fuseblk', 'exfat', 'vfat', 'hfsplus', 'bcachefs', 'overlay'}


class StopScan(Exception):
    pass


def mounts():
    result = []
    with open('/proc/self/mountinfo', encoding='utf-8') as stream:
        for line in stream:
            left, right = line.rstrip().split(' - ', 1)
            fields = left.split()
            def decode(value):
                for encoded, plain in [('\\040', ' '), ('\\011', '\t'), ('\\012', '\n'), ('\\134', '\\')]:
                    value = value.replace(encoded, plain)
                return value
            result.append({'id': int(fields[0]), 'device': fields[2], 'root': decode(fields[3]),
                           'path': decode(fields[4]), 'filesystem': right.split()[0]})
    return result


def contains(parent, child):
    return parent == child or child.startswith(parent.rstrip('/') + '/')


def filesystem_plan(table, allowed_fs, checkpoint):
    """Choose non-overlapping filesystem roots, preferring their original mount.

    Bind aliases refer to the same device/root and are not counted again. If a
    broader mount is unreadable, readable bind subtrees can still be collected.
    No directories are enumerated here; each root is revalidated when scanned.
    """
    selected, covered = [], {}
    for entry in sorted(table, key=lambda e: (e['root'].count('/'), len(e['root']), len(e['path']), e['path'])):
        checkpoint()
        if entry['filesystem'] not in allowed_fs:
            continue
        # Do not resolve paths through network or automount parents, even when
        # the last component was a local bind mount in the original snapshot.
        if any(p['filesystem'] not in allowed_fs | {'tmpfs', 'devtmpfs'} and
               p['path'] != entry['path'] and contains(p['path'], entry['path']) for p in table):
            continue
        key = (entry['device'], entry['filesystem'])
        if any(contains(root, entry['root']) for root in covered.get(key, [])):
            continue
        entry = dict(entry)
        fd = None
        try:
            if len(entry['path'].encode()) > 2048 or any(ord(c)<32 for c in entry['path']):
                raise ValueError('unsupported_mount_path')
            fd = open_directory(entry['path'])
            if mount_id(fd) != entry['id']:
                raise ValueError('mount_changed')
            with os.scandir(fd):
                pass
            covered.setdefault(key, []).append(entry['root'])
        except (OSError, ValueError):
            entry['unreadable'] = True
        finally:
            if fd is not None:
                os.close(fd)
        selected.append(entry)
    return selected


def mount_id(fd):
    with open('/proc/self/fdinfo/' + str(fd), encoding='ascii') as stream:
        for line in stream:
            if line.startswith('mnt_id:'):
                return int(line.split(':', 1)[1])
    raise ValueError('mount_identity_unavailable')


def open_directory(path):
    # Resolve every component with O_NOFOLLOW. realpath/lstat then open is racy.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open('/', flags)
    try:
        for part in path.split('/'):
            if not part:
                continue
            new = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = new
        return fd
    except BaseException:
        os.close(fd)
        raise


def sensitive_path(path, scope='directory'):
    parts = [part for part in path.split('/') if part]
    return scope == 'all_local' or len(parts) <= 1 or parts[0] in {
        'root', 'etc', 'boot', 'usr', 'var', 'bin', 'sbin', 'lib', 'lib32',
        'lib64', 'libx32', 'proc', 'sys', 'dev', 'run', 'opt', 'srv'}


def original_mount_path(path, table, entry):
    # Catch a public-looking bind alias of /, /etc, /root, etc. Use the
    # broadest original root on the same local filesystem, never realpath.
    bases = [base for base in table if base['device'] == entry['device']
             and base['filesystem'] == entry['filesystem']
             and contains(base['root'], entry['root'])]
    base = min(bases, key=lambda e: (e['root'].count('/'), len(e['root']), len(e['path']), e['path']))
    actual = os.path.normpath(entry['root'].rstrip('/') + '/' + os.path.relpath(path, entry['path']))
    return os.path.normpath(base['path'].rstrip('/') + '/' + os.path.relpath(actual, base['root']))


class OwnerSummary:
    """A small virtual tree: machine -> inode owner -> local filesystem.

    Ownership is taken from each inode, never inferred from its directory.
    Only aggregate metadata leaves the scanner; file names are discarded.
    """
    def __init__(self, owner_uid=None):
        self.owner_uid = owner_uid
        self.nodes = []
        self.owners = {}
        self.disks = {}
        self.target = None
        self.root = self.new('/', None)
        if owner_uid is not None:
            self.owner(owner_uid)

    def new(self, name, parent):
        node = dict(id=len(self.nodes), parent=parent, name=name, kind='directory',
                    allocated=0, apparent=0, files=0, directories=0, issue=None,
                    incomplete=False, mtime=0, scan_path=None)
        self.nodes.append(node)
        return node

    def owner(self, uid):
        if uid not in self.owners:
            try:
                name = pwd.getpwuid(uid).pw_name
            except KeyError:
                name = 'unknown'
            name = name.encode('utf-8', 'replace')[:160].decode('utf-8', 'ignore')
            self.owners[uid] = self.new(f'{name} (UID {uid})', 0)
        return self.owners[uid]

    def account(self, metadata, kind, node):
        if self.target is None or kind not in ('directory', 'file', 'symlink') or node['issue'] == 'hardlink':
            return
        uid = metadata.st_uid
        if self.owner_uid is not None and uid != self.owner_uid:
            return
        owner = self.owner(uid)
        key = (uid, self.target['id'])
        if key not in self.disks:
            self.disks[key] = self.new(self.target['path'], owner['id'])
        for aggregate in (self.root, owner, self.disks[key]):
            aggregate['allocated'] += max(0, metadata.st_blocks * 512)
            aggregate['apparent'] += max(0, metadata.st_size)
            aggregate['files'] += int(kind == 'file')
            aggregate['directories'] += int(kind == 'directory')

    def publish(self, emit, incomplete):
        # One bounded frame per batch, even on hosts with many distinct UIDs.
        for offset in range(0, len(self.nodes), 256):
            emit({'type': 'entries', 'nodes': [dict(n, incomplete=incomplete) for n in self.nodes[offset:offset+256]]})


def scan(path, seconds=0, emit=lambda value: None, cancelled=lambda: False,
         max_nodes=0, max_depth=MAX_DEPTH, allowed_fs=LOCAL_FS, stream=False, scope='directory', realtime=False, paused_duration=lambda: 0, enforce_scope=False, approved_sensitive=False, grouping='directory', owner_uid=None):
    if not path.startswith('/') or '\x00' in path or len(path.encode()) > 2048 or '..' in path.split('/'):
        raise ValueError('invalid_path')
    path = os.path.normpath(path)
    if scope not in ('directory', 'all_local') or (scope == 'all_local' and path != '/'):
        raise ValueError('invalid_scope')
    if grouping not in ('directory', 'users') or (grouping == 'users' and scope != 'all_local'):
        raise ValueError('invalid_grouping')
    if owner_uid is not None and (grouping != 'users' or type(owner_uid) is not int or not 0 <= owner_uid < 2**32-1):
        raise ValueError('invalid_owner_uid')
    owners = OwnerSummary(owner_uid) if grouping == 'users' else None
    table = mounts()
    containing = sorted((entry for entry in table if contains(entry['path'], path)),
                        key=lambda entry: len(entry['path']))
    if scope == 'directory' and (not containing or containing[-1]['filesystem'] not in allowed_fs):
        raise ValueError('unsupported_filesystem')
    if enforce_scope and not approved_sensitive:
        if sensitive_path(path, scope) or (scope == 'directory' and
                sensitive_path(original_mount_path(path, table, containing[-1]))):
            raise ValueError('administrator_review_required')
    clock = lambda: time.monotonic() - paused_duration()
    started = clock()
    if seconds < 0 or max_nodes < 0:
        raise ValueError('invalid_limit')
    deadline = started + seconds if seconds else None
    nodes, seen, pending = [], {}, {}
    # Streaming retains only the active directory stack and a small summary
    # batch. Ordinary files are discarded immediately after aggregation. Only
    # multiply-linked inode numbers need to survive for deduplication.
    directory_count = 0
    active = []
    # Leave room to unwind active directories and report a partial result if
    # an unusually large hard-link set reaches the process memory ceiling.
    memory_reserve = bytearray(1024 * 1024)
    stats = {'visited': 0, 'errors': 0, 'skipped_mounts': 0, 'symlinks': 0, 'hardlinks': 0}
    reason, last_progress = '', started
    completed_work = 0.0
    boundaries = {entry['path']: entry for entry in table}
    root_stat = root_mount = None
    plan = []
    filesystem_results = []

    def flush():
        if stream and pending:
            emit({'type': 'entries', 'nodes': list(pending.values())})
            pending.clear()

    def publish(node):
        if stream and owners is None and node['kind'] == 'directory':
            pending[node['id']] = dict(node)
            if len(pending) >= 256:
                flush()

    def checkpoint(force=False, counting=False):
        nonlocal reason, last_progress
        if cancelled():
            reason = 'cancelled'
            raise StopScan()
        now = clock()
        if deadline is not None and now >= deadline:
            reason = 'time_limit'
            raise StopScan()
        if max_nodes and stats['visited'] >= max_nodes:
            reason = 'entry_limit'
            raise StopScan()
        if force or now - last_progress >= (1 if realtime else 2):
            if realtime and owners is None:
                # Active parents do not yet contain the unfinished child. Fold
                # copies of the stack, never mutate traversal accumulators.
                child = None
                for original in reversed(active):
                    partial = dict(original)
                    if child is not None:
                        add_totals(partial, child)
                    partial['incomplete'] = True
                    publish(partial)
                    child = partial
                if child is not None and child['id'] != root['id']:
                    partial = dict(root)
                    add_totals(partial, child)
                    partial['incomplete'] = True
                    publish(partial)
            flush()
            if stream and owners is not None:
                owners.publish(emit, True)
            emit({'type': 'progress', 'elapsed_seconds': round(now-started, 1), 'estimated_percent': round(min(99.9, completed_work*100), 3), **stats})
            last_progress = now
        if not counting and stats['visited'] and stats['visited'] % 64 == 0:
            time.sleep(0.01)

    def add(name, parent, metadata, kind):
        nonlocal directory_count
        node = {'id': directory_count if kind == 'directory' else None, 'parent': parent, 'name': name, 'kind': kind,
                'allocated': max(0, metadata.st_blocks * 512), 'apparent': max(0, metadata.st_size),
                'files': int(kind == 'file'), 'directories': 0, 'issue': None, 'incomplete': False,
                'mtime': int(metadata.st_mtime), 'scan_path': None}
        if kind not in ('file', 'directory', 'symlink'):
            node['allocated'] = node['apparent'] = 0
            node['issue'] = 'special'
        if kind == 'file' and metadata.st_nlink > 1:
            inodes = seen.setdefault(metadata.st_dev, set())
            duplicate = metadata.st_ino in inodes
            inodes.add(metadata.st_ino)
            if duplicate:
                node['allocated'] = node['apparent'] = 0
                node['issue'] = 'hardlink'
                stats['hardlinks'] += 1
        if kind == 'symlink':
            node['issue'] = 'symlink'
            stats['symlinks'] += 1
        if kind == 'directory':
            directory_count += 1
            if not stream and owners is None:
                nodes.append(node)
        stats['visited'] += 1
        return node

    def add_totals(parent, child):
        for key in ('allocated', 'apparent', 'files', 'directories'):
            parent[key] += child[key]
        if child['kind'] == 'directory':
            parent['directories'] += 1
        parent['incomplete'] |= child['incomplete']

    def skip_mount(child, entry=None):
        child['allocated'] = child['apparent'] = child['files'] = 0
        duplicate = scope == 'all_local' and entry and any(
            not p.get('unreadable') and p['id'] != entry['id'] and
            (p['device'], p['filesystem']) == (entry['device'], entry['filesystem']) and
            contains(p['root'], entry['root']) for p in plan)
        separate = scope == 'all_local' and entry and any(p['id'] == entry['id'] for p in plan)
        child['issue'] = 'duplicate_mount' if duplicate else 'separate_filesystem' if separate else 'mount_boundary'
        stats['skipped_mounts'] += 1

    def unavailable(node, issue):
        node['issue'] = issue
        node['incomplete'] = True
        stats['errors'] += 1

    def walk(fd, node, current, depth, start=0.0, weight=1.0):
        nonlocal memory_reserve, completed_work
        finished = False
        active.append(node)
        if owners is not None:
            owners.account(os.fstat(fd), 'directory', node)
        publish(node)
        try:
            if depth >= max_depth:
                unavailable(node, 'depth_limit')
                return
            try:
                # Count names in this directory only, without retaining them,
                # stat calls, or traversing descendants ahead of the scan. This
                # gives each sibling a share of its parent's estimated work.
                count = 0
                with os.scandir(fd) as entries:
                    for _ in entries:
                        count += 1
                        if count % 256 == 0:
                            checkpoint(counting=True)
                os.lseek(fd, 0, os.SEEK_SET)
                step = weight / (count + 1)
                with os.scandir(fd) as entries:
                    for index, entry in enumerate(entries):
                        checkpoint()
                        interrupted = False
                        try:
                            name = entry.name
                            # JSON cannot represent surrogateescape filenames losslessly.
                            try:
                                name.encode('utf-8', 'strict')
                            except UnicodeError:
                                unavailable(node, 'unrepresentable_name')
                                continue
                            child_path = current.rstrip('/') + '/' + name
                            if child_path in boundaries:
                                # Do not stat known mount points: even metadata on
                                # a network/automount root can block or trigger I/O.
                                child = add(name, node['id'], empty, 'directory')
                                skip_mount(child, boundaries[child_path])
                                add_totals(node, child)
                                publish(child)
                                continue
                            try:
                                metadata = entry.stat(follow_symlinks=False)
                            except OSError:
                                unavailable(node, 'changed_or_denied')
                                continue
                            kind = 'directory' if stat.S_ISDIR(metadata.st_mode) else 'file' if stat.S_ISREG(metadata.st_mode) else 'symlink' if stat.S_ISLNK(metadata.st_mode) else 'special'
                            child = add(name, node['id'], metadata, kind)
                            child_fd = None
                            try:
                                if metadata.st_dev != root_stat.st_dev:
                                    skip_mount(child)
                                    continue
                                if kind != 'directory':
                                    if owners is not None:
                                        owners.account(metadata, kind, child)
                                    continue
                                if len(child_path.encode()) > 2048:
                                    if owners is not None:
                                        owners.account(metadata, kind, child)
                                    unavailable(child, 'path_limit')
                                    continue
                                child_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
                                actual = os.fstat(child_fd)
                                if (actual.st_dev, actual.st_ino) != (metadata.st_dev, metadata.st_ino):
                                    unavailable(child, 'changed_or_denied')
                                elif mount_id(child_fd) != root_mount:
                                    skip_mount(child)
                                else:
                                    walk(child_fd, child, child_path, depth+1, start+index*step, step)
                            except OSError as error:
                                if owners is not None and child_fd is None:
                                    owners.account(metadata, kind, child)
                                unavailable(child, 'permission_denied' if error.errno in (errno.EACCES, errno.EPERM) else 'changed_or_denied')
                            finally:
                                if child_fd is not None:
                                    os.close(child_fd)
                                add_totals(node, child)
                                publish(child)
                        except (StopScan, MemoryError):
                            interrupted = True
                            raise
                        finally:
                            if not interrupted:
                                completed_work = max(completed_work, min(start+weight, start+(index+1)*step))

            except OSError:
                unavailable(node, 'changed_or_denied')
            finished = True
        except (StopScan, MemoryError):
            memory_reserve = None
            node['incomplete'] = True
            raise
        finally:
            if finished:
                completed_work = max(completed_work, start+weight)
            publish(node)
            active.pop()

    empty = SimpleNamespace(st_blocks=0, st_size=0, st_mtime=0)
    root = add(path, None, empty, 'directory')
    try:
        if stream:
            emit({'type': 'metadata', 'root': path, 'scope': scope, 'grouping': grouping, **({'owner_uid': owner_uid} if owner_uid is not None else {}), 'uid': os.geteuid(), 'username': pwd.getpwuid(os.geteuid()).pw_name})
            if realtime:
                initial = dict(root, incomplete=True)
                publish(initial)
                flush()
        emit({'type': 'progress', 'elapsed_seconds': 0, 'estimated_percent': 0, **stats})
        if scope == 'all_local':
            publish(root)
            plan = filesystem_plan(table, allowed_fs, checkpoint)
            if not plan:
                unavailable(root, 'no_local_filesystems')
            targets = plan
        else:
            targets = [dict(containing[-1], path=path)]
        for target_index, entry in enumerate(targets):
            checkpoint()
            if owners is not None:
                owners.target = entry
            node = add(entry['path'], root['id'], empty, 'directory') if scope == 'all_local' else root
            if scope == 'all_local':
                node['scan_path'] = entry['path']
            fd = None
            try:
                # Keep discovery decisions stable: an unreadable broad root
                # must not become readable here and overlap a fallback alias.
                if entry.get('unreadable'):
                    unavailable(node, 'changed_or_denied')
                    continue
                fd = open_directory(entry['path'])
                root_stat = os.fstat(fd)
                root_mount = mount_id(fd)
                if root_mount != entry['id']:
                    unavailable(node, 'mount_changed')
                else:
                    node.update(allocated=max(0, root_stat.st_blocks*512), apparent=max(0, root_stat.st_size), mtime=int(root_stat.st_mtime))
                    walk(fd, node, entry['path'], 0, target_index/len(targets), 1.0/len(targets))
            except OSError as error:
                if scope == 'directory' and fd is None:
                    raise
                unavailable(node, 'permission_denied' if error.errno in (errno.EACCES, errno.EPERM) else 'changed_or_denied')
            finally:
                if fd is not None:
                    os.close(fd)
                if scope == 'all_local':
                    add_totals(root, node)
                    publish(node)
                    publish(root)
                    filesystem_results.append({'id':node['id'], 'path':entry['path'], 'filesystem':entry['filesystem'],
                                               'incomplete':node['incomplete']})
    except StopScan:
        root['incomplete'] = True
    except MemoryError:
        # The existing process memory ceiling also bounds extreme hard-link
        # sets. Return an explicitly partial snapshot instead of wrong totals.
        root['incomplete'] = True
        reason = 'memory_limit'
    seen.clear()
    publish(root)
    flush()
    if owners is not None:
        for summary in owners.nodes:
            summary['incomplete'] = root['incomplete']
        root = owners.root
        nodes = owners.nodes
        directory_count = len(nodes)
        if stream:
            owners.publish(emit, root['incomplete'])
    return {'type': 'result', 'root': path, 'uid': os.geteuid(), 'username': pwd.getpwuid(os.geteuid()).pw_name,
            'status': 'cancelled' if reason == 'cancelled' else 'partial' if reason or root['incomplete'] else 'complete',
            'reason': reason or ('unreadable_entries' if root['incomplete'] else ''),
            'elapsed_seconds': round(clock()-started, 2),
            'estimated_percent': 100 if not reason and not root['incomplete'] else round(min(99.9, completed_work*100), 3),
            'scope': scope, 'grouping': grouping, **({'owner_uid': owner_uid} if owner_uid is not None else {}), 'filesystem': 'multiple' if scope == 'all_local' else containing[-1]['filesystem'],
            'filesystems': filesystem_results,
            **stats, 'detail_level': 'users' if owners is not None else 'directories', 'saved_directories': directory_count,
            'paged': stream, 'nodes': [root] if stream else nodes}


class ScanControl:
    """Cooperative controls only at traversal checkpoints; never read file content."""
    def __init__(self, emit, stopped, fd=None):
        self.emit, self.stopped = emit, stopped
        self.fd = sys.stdin.fileno() if fd is None else fd
        self.paused = False
        self.paused_seconds = 0
        self.paused_at = None

    def read(self, timeout):
        if not select.select([self.fd], [], [], timeout)[0]:
            return
        data = os.read(self.fd, 4096)
        if not data:
            self.stopped[0] = True
        for command in data:
            if command in (112, 114):  # p / r
                pause = command == 112
                if pause != self.paused:
                    now = time.monotonic()
                    if pause:
                        self.paused_at = now
                    elif self.paused_at is not None:
                        self.paused_seconds += now - self.paused_at
                        self.paused_at = None
                    self.paused = pause
                    self.emit({'type': 'control', 'paused': pause})
            else:
                self.stopped[0] = True

    def duration(self):
        return self.paused_seconds + (time.monotonic() - self.paused_at if self.paused_at is not None else 0)

    def __call__(self):
        if self.stopped[0]:
            return True
        self.read(0)
        while self.paused and not self.stopped[0]:
            self.read(0.1)
        return self.stopped[0]


def lowest_priority():
    # These settings affect only this dedicated scanner, never the Agent or
    # its SSH parent. Failure aborts before reading any source directories.
    os.setpriority(os.PRIO_PROCESS, 0, 19)
    os.sched_setscheduler(0, os.SCHED_IDLE, os.sched_param(0))


def main():
    request = json.loads(sys.argv[1])
    mode = request['mode']
    if mode not in ('basic', 'full') or (os.geteuid() == 0) != (mode == 'full'):
        raise ValueError('privilege_mismatch')
    if mode == 'basic' and pwd.getpwuid(os.geteuid()).pw_name != request['username']:
        raise ValueError('identity_mismatch')
    resource.setrlimit(resource.RLIMIT_AS, (256*1024*1024, 256*1024*1024))
    resource.setrlimit(resource.RLIMIT_NOFILE, (192, 192))
    lowest_priority()
    stop = [False]
    signal.signal(signal.SIGTERM, lambda *_: stop.__setitem__(0, True))
    signal.signal(signal.SIGINT, lambda *_: stop.__setitem__(0, True))
    def emit(value):
        print(json.dumps(value, ensure_ascii=True, separators=(',', ':')), flush=True)
    control = ScanControl(emit, stop)
    emit(scan(request['path'], request['seconds'], emit, control,
              max_nodes=request.get('max_entries', 0), stream=True, scope=request.get('scope', 'directory'), realtime=request.get('realtime', False), paused_duration=control.duration, enforce_scope=True, approved_sensitive=request.get('approved_sensitive') is True, grouping=request.get('grouping', 'directory'), owner_uid=request.get('owner_uid')))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Paths, credentials and filesystem exceptions never reach application logs.
        print('{"type":"error","message":"目录不可读取、身份不匹配或文件系统不支持；仅支持本地磁盘且路径不得包含符号链接"}', flush=True)
        sys.exit(1)
