#!/usr/bin/env python3
"""Exercise backup through private TLS, PostgreSQL and two SSH endpoints."""

import argparse
import hashlib
import http.cookiejar
import json
import logging
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid

from isolated_smoke import (
    create_test_certificates, ensure_sandbox, print_isolated_log_tail, require,
    run_checked, stop_process,
)

BLOCK = 4 * 1024 * 1024
BASE = "https://127.0.0.1:58443"
API = "/api/v1/data-backup"


class SshNode:
    def __init__(self, paramiko, directory, password, log):
        self.paramiko = paramiko
        self.directory = directory
        self.password = password
        self.log = log
        self.key = paramiko.RSAKey.generate(2048)
        self.listener = socket.socket()
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(4)
        self.port = self.listener.getsockname()[1]
        self.transports = []
        self.injection = None
        self.boundary = threading.Event()
        self.release = threading.Event()
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        owner = self
        paramiko = self.paramiko

        class Server(paramiko.ServerInterface):
            def check_auth_password(self, user, password):
                allowed = user == "backup-test" and secrets.compare_digest(password, owner.password)
                return paramiko.AUTH_SUCCESSFUL if allowed else paramiko.AUTH_FAILED

            def get_allowed_auths(self, user):
                return "password"

            def check_channel_request(self, kind, _id):
                return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

            def check_channel_exec_request(self, channel, command):
                if not command.startswith(b"exec /usr/bin/nice -n 15 /usr/bin/ionice -c 3 /usr/bin/python3 "):
                    return False
                threading.Thread(target=owner.serve, args=(channel, command), daemon=True).start()
                return True

        while True:
            try:
                conn, _ = self.listener.accept()
            except OSError:
                return
            transport = paramiko.Transport(conn)
            self.transports.append(transport)
            transport.add_server_key(self.key)
            try:
                transport.start_server(server=Server())
            except (OSError, paramiko.SSHException):
                transport.close()

    def arm(self, injection):
        self.injection = injection
        self.boundary.clear()
        self.release.clear()

    def serve(self, channel, command):
        proc = subprocess.Popen(
            ["/bin/sh", "-c", command], cwd=self.directory,
            env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log,
        )

        def read_channel():
            try:
                while data := channel.recv(65536):
                    proc.stdin.write(data)
                    proc.stdin.flush()
            except (OSError, EOFError):
                pass
            finally:
                try:
                    proc.stdin.close()
                except OSError:
                    pass

        thread = threading.Thread(target=read_channel, daemon=True)
        thread.start()
        try:
            while data := proc.stdout.read1(65536):
                action = self.injection
                if action and ((action in ("drop", "pause") and b'"used":"sent"' in data)
                               or (action == "archive" and b'"stamp":null' in data)):
                    self.injection = None
                    self.boundary.set()
                    if action == "drop":
                        return
                    self.release.wait(timeout=20)
                channel.sendall(data)
            channel.send_exit_status(proc.wait(timeout=5))
            channel.shutdown_write()
        except (OSError, EOFError):
            pass
        finally:
            channel.close()
            stop_process(proc)
            proc.stdout.close()
            thread.join(timeout=1)

    def close(self):
        self.release.set()
        self.listener.close()
        for transport in self.transports:
            transport.close()


def request(opener, path, body=None, extra=None):
    headers = dict(extra or {})
    data = None
    if body is not None:
        headers.setdefault("Origin", BASE)
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode()
    try:
        with opener.open(urllib.request.Request(BASE + path, data=data, headers=headers), timeout=10) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            return error.code, json.loads(raw)
        except ValueError:
            return error.code, raw.decode(errors="replace")


def wait_for(predicate, description, timeout=35):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := predicate():
            return result
        time.sleep(0.12)
    raise AssertionError(description)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def exercise(args, root, log):
    import paramiko

    logging.getLogger("paramiko").setLevel(logging.CRITICAL)
    env = {"PATH": "/usr/bin:/bin:/usr/lib/postgresql/18/bin", "LANG": "C.UTF-8", "TMPDIR": str(root)}
    pg = Path("/usr/lib/postgresql/18/bin")
    server = postgres = None
    ssh = []
    password = secrets.token_urlsafe(20)
    try:
        data, sockets = root / "db", root / "sockets"
        sockets.mkdir(mode=0o700)
        run_checked(str(pg / "initdb"), "-D", str(data), "-U", "backup", "--auth=trust",
                    "--encoding=UTF8", "--no-locale", env=env, log=log)
        postgres = subprocess.Popen([str(pg / "postgres"), "-D", str(data), "-h", "127.0.0.1", "-p", "55432",
                                     "-k", str(sockets), "-c", "shared_buffers=8MB", "-c", "fsync=off"],
                                    env=env, stdout=log, stderr=subprocess.STDOUT)
        wait_for(lambda: subprocess.run([str(pg / "pg_isready"), "-h", "127.0.0.1", "-p", "55432", "-U", "backup", "-d", "postgres"],
                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2).returncode == 0, "private PG unavailable")
        ca, cert, key = create_test_certificates(root, env, log)
        context = ssl.create_default_context(cafile=str(ca))
        web = root / "web"
        if args.web_root is None:
            web.mkdir()
            (web / "index.html").write_text("private backup test")
        else:
            shutil.copytree(args.web_root, web)
        (web / "guide/assets").mkdir(parents=True, exist_ok=True)
        (web / "guide/index.html").write_text("private backup guide")
        config = root / "server.env"
        config.touch()
        left, right = root / "source", root / "target"
        left.mkdir()
        right.mkdir()
        ssh.extend([SshNode(paramiko, left, password, log), SshNode(paramiko, right, password, log)])
        nodes = [str(uuid.uuid4()), str(uuid.uuid4())]
        known = root / "known_hosts"
        known.write_text("".join(f"[127.0.0.1]:{node.port} {node.key.get_name()} {node.key.get_base64()}\n" for node in ssh))
        known.chmod(0o600)
        registry = root / "targets.json"
        registry.write_text(json.dumps([{
            "node_id": node_id, "hostname": name, "host": "127.0.0.1", "port": node.port,
            "default_user": "backup-test", "agent_home": "/home/backup-test/.easymanage",
            "known_hosts": str(known), "connection_mode": "ssh" if name == "target-fixture" else "direct",
        } for node_id, name, node in zip(nodes, ["source-fixture", "target-fixture"], ssh)]))
        registry.chmod(0o600)
        environment = env | {
            "EASYMANAGE_ENV_FILE": str(config), "DATABASE_URL": "postgresql://backup@127.0.0.1:55432/postgres",
            "EASYMANAGE_ENROLLMENT_TOKEN": secrets.token_hex(32), "EASYMANAGE_BIND": "127.0.0.1:58443",
            "EASYMANAGE_TLS_CERTIFICATE": str(cert), "EASYMANAGE_TLS_PRIVATE_KEY": str(key),
            "EASYMANAGE_WEB_ROOT": str(web), "EASYMANAGE_OPERATIONS_TARGETS": str(registry),
            "EASYMANAGE_LOCAL_NETWORK_ENABLED": "false", "EASYMANAGE_PROXY_LAB_STATE_DIR": str(root / "proxy"),
            "EASYMANAGE_DATABASE_MAX_CONNECTIONS": "3", "RUST_LOG": "warn",
        }

        def opener(cookies):
            return urllib.request.build_opener(urllib.request.ProxyHandler({}),
                    urllib.request.HTTPSHandler(context=context), urllib.request.HTTPCookieProcessor(cookies))

        cookies = http.cookiejar.CookieJar()
        client = opener(cookies)
        stranger = opener(http.cookiejar.CookieJar())

        def ready():
            try:
                return request(client, "/api/v1/health/ready")[0] == 200
            except (OSError, urllib.error.URLError):
                return False

        def restart():
            nonlocal server
            stop_process(server)
            server = subprocess.Popen([str(args.server_binary)], cwd=root, env=environment,
                                      stdout=log, stderr=subprocess.STDOUT)
            wait_for(ready, "private server did not start")

        restart()
        if args.browser_script:
            (left / "sized.txt").write_text("longer source value")
            (right / "sized.txt").write_text("old")
            (left / "same-size.txt").write_text("AA")
            (right / "same-size.txt").write_text("BB")
            (left / "ready-to-send.bin").write_bytes(b"B" * (BLOCK * 2))
            ssh[1].arm("pause")

            def unblock():
                if ssh[1].boundary.wait(timeout=60):
                    time.sleep(4)
                    ssh[1].release.set()

            threading.Thread(target=unblock, daemon=True).start()
            browser_args = {"base": BASE, "hostNetwork": args.host_netns, "hostMount": args.host_mntns,
                            "nodes": nodes, "left": str(left), "right": str(right), "password": password}
            subprocess.run(["/usr/bin/node", args.browser_script], input=json.dumps(browser_args),
                           text=True, check=True, timeout=100, env=env | {
                               "HOME": str(root), "PLAYWRIGHT_BROWSERS_PATH": "/tmp/browser-tools/browsers",
                           })
            assert (right / "ready-to-send.bin").read_bytes() == (left / "ready-to-send.bin").read_bytes()
            return
        require(request(client, API + "/jobs")[0] == 401, "task history requires a browser capability")
        require(request(client, API + "/session", {}, {"Origin": "https://invalid.test"})[0] == 403, "cross-origin session denied")
        require(request(client, API + "/session", {})[0] == 204, "same-origin session issued")
        require(request(stranger, API + "/session", {})[0] == 204, "second browser has a separate session")
        auth = {"username": "backup-test", "password": password}
        endpoints = [{"node_id": node_id, "path": str(path), "auth": auth}
                     for node_id, path in zip(nodes, [left, right])]
        jobs_path = API + "/jobs"
        snapshots = right / ".easymanage-backup/snapshots"
        work = right / ".easymanage-backup/work"

        def begin(mode, confirmed=True, pair=endpoints):
            status, value = request(client, jobs_path, {"left": pair[0], "right": pair[1],
                                                       "mode": mode, "confirmed": confirmed})
            assert status == 200, (mode, status, value)
            return value["id"]

        def job(id):
            status, jobs = request(client, jobs_path)
            assert status == 200, (status, jobs)
            return next(value for value in jobs if value["id"] == id)

        def wait_job(id, expected="completed"):
            # Each read is a separate connection. The submission connection is already closed.
            result = wait_for(lambda: (value := job(id))["status"] != "running" and value, "backup timed out")
            assert result["status"] == expected, result
            return result

        def run(mode):
            return wait_job(begin(mode))

        (left / "payload.bin").write_bytes(b"A" * BLOCK + b"L" * BLOCK + b"tail")
        (right / "payload.bin").write_bytes(b"A" * BLOCK + b"R" * BLOCK + b"tail")
        for path in (left / "payload.bin", right / "payload.bin"):
            os.utime(path, ns=(1_710_000_000_000_000_000,) * 2)
        (left / "空目录").mkdir()
        (left / "外链").symlink_to("/tmp/easymanage-nonexistent")
        (right / "old").mkdir()
        (right / "old" / "old.txt").write_bytes(b"old first")
        (left / "unchanged").write_bytes(b"shared across live and snapshot")
        (right / "unchanged").write_bytes(b"shared across live and snapshot")

        quick = run("quick")
        status, differences = request(client, jobs_path + f"/{quick['id']}/report/0")
        require(status == 200 and not any(row["path"] == "payload.bin" for row in differences),
                "size compare deliberately treats same-sized data as equal")
        require(request(stranger, jobs_path + f"/{quick['id']}/report/0")[0] == 404,
                "other browser cannot read a private comparison")
        compare = [run("compare") for _ in range(4)]
        status, differences = request(client, jobs_path + f"/{compare[-1]['id']}/report/0")
        changed = next(row for row in differences if row["path"] == "payload.bin")
        require(status == 200 and changed["left"]["sha256"] == digest(left / "payload.bin")
                and changed["right"]["sha256"] == digest(right / "payload.bin"),
                "node SHA-256 detects differing content with the same size and timestamp")
        require(not job(compare[0]["id"])["report_available"] and all(job(row["id"])["report_available"] for row in compare[1:]),
                "exactly three complete comparisons are retained per ordered directory pair")
        require(request(client, jobs_path + f"/{compare[0]['id']}/report/0")[0] == 404, "expired comparison pages are removed")
        require(request(client, jobs_path, {"left": endpoints[0], "right": endpoints[1], "mode": "incremental"})[0] == 400,
                "mirror requires explicit confirmation")
        first = run("incremental")
        require(first["progress"]["sent_bytes"] == BLOCK and first["progress"]["reused_bytes"] == BLOCK + 4
                and first["progress"]["unchanged_files"] == 1, "incremental transfer sends only the changed block")
        require(digest(left / "payload.bin") == digest(right / "payload.bin")
                and (right / "空目录").is_dir() and os.readlink(right / "外链") == "/tmp/easymanage-nonexistent",
                "target stores byte-identical plain files, empty directories and symlinks")
        original = snapshots / first["snapshots"][0] / "original"
        require((original / "old/old.txt").read_bytes() == b"old first" and (original / "payload.bin").read_bytes()[BLOCK] == ord("R")
                and not (right / "old").exists(), "right-only and superseded content is archived on the target")
        restart()
        require(job(compare[-1]["id"])["report_available"], "comparison snapshots survive a controller restart")

        (left / "payload.bin").write_bytes(b"B" * BLOCK + b"L" * BLOCK + b"tail")
        (right / "second-only").write_text("round two")
        ssh[1].arm("drop")
        second = run("incremental")
        require(second["progress"]["attempt"] == 2 and second["progress"]["resumed_bytes"] == BLOCK
                and digest(left / "payload.bin") == digest(right / "payload.bin"),
                "dropped SSH during transfer reconnects and verifies the checkpoint before reusing it")

        os.link(right / "unchanged", right / "archived-hardlink")
        (right / "shape").mkdir()
        (right / "shape/child").write_text("old directory")
        (left / "shape").write_text("new regular file")
        third = run("incremental")
        newest = snapshots / third["snapshots"][0] / "original"
        require(len(list(snapshots.iterdir())) == 2 and not original.exists()
                and (right / "shape").is_file() and (newest / "shape/child").read_text() == "old directory",
                "third delta removes the oldest target snapshot and safely replaces directory types")
        with (right / "unchanged").open("r+b") as file:
            file.write(b"live")
        require((newest / "archived-hardlink").read_bytes() == (left / "unchanged").read_bytes(),
                "an archived hardlink cannot be modified through the live file")

        (left / "resume.dat").write_bytes(b"resume!" * BLOCK)
        ssh[1].arm("pause")
        paused = begin("incremental")
        require(ssh[1].boundary.wait(20), "reached a durable checkpoint while the submit request is closed")
        require(request(client, jobs_path + f"/{paused}/pause", {})[0] == 202, "pause accepted by the task owner")
        ssh[1].release.set()
        wait_job(paused, "interrupted")
        require(not (right / "resume.dat").exists() and list(work.iterdir()), "pause keeps verified partial files outside the live tree")
        restart()
        client = opener(cookies)
        require(request(client, jobs_path + f"/{paused}/resume", {"left_auth": auth, "right_auth": auth, "confirmed": True})[0] == 200,
                "original browser can reauthorize after reload and controller restart")
        resumed = wait_job(paused)
        require(resumed["progress"]["resumed_bytes"] >= BLOCK and digest(left / "resume.dat") == digest(right / "resume.dat"),
                "manual resume reuses the verified checkpoint and publishes a correct file")

        mirror = run("mirror")
        require(mirror["progress"]["sent_bytes"] == mirror["progress"]["total_bytes"] > 0
                and mirror["snapshots"] == resumed["snapshots"], "full transfer sends every file and avoids duplicate unchanged snapshots")

        overlap = [endpoints[0], endpoints[0] | {"path": str(left / "空目录")}]
        unsafe = wait_job(begin("incremental", pair=overlap), "failed")
        require("不得相同或互相包含" in unsafe["message"], "overlapping source and target on the same host are rejected")

        (right / "abandoned-right-only").write_text("keep this old version")
        ssh[1].arm("archive")
        abandoned = begin("incremental")
        require(ssh[1].boundary.wait(20), "archive survives a pause after a filesystem change")
        require(request(client, jobs_path + f"/{abandoned}/pause", {})[0] == 202, "pause during application is accepted")
        ssh[1].release.set()
        wait_job(abandoned, "interrupted")
        response, _ = request(client, jobs_path + f"/{abandoned}/discard", {"right_auth": auth, "confirmed": True})
        require(response == 200, "task owner can discard a checkpoint with target SSH authority")
        ended = wait_job(abandoned, "discarded")
        kept = snapshots / ended["snapshots"][0] / "original/abandoned-right-only"
        require(kept.read_text() == "keep this old version" and not list(work.iterdir()) and len(list(snapshots.iterdir())) == 2,
                "discard frees partial data and retains already archived files")

        query = "SELECT count(*) FROM data_backup_report_pages p JOIN data_backup_jobs j ON j.id=p.job_id WHERE j.mode IN ('compare', 'incremental', 'mirror') GROUP BY j.mode"
        rows = subprocess.check_output([str(pg / "psql"), "-qAt", "-h", "127.0.0.1", "-p", "55432", "-U", "backup",
                                        "-d", "postgres", "-c", query], text=True, env=env).splitlines()
        require(rows == ["3"] and password not in json.dumps(request(client, jobs_path)[1]),
                "database contains only retained comparison pages and no transfer checksums or SSH secrets")
    except BaseException:
        print_isolated_log_tail(log, "backup fixture", [password])
        raise
    finally:
        stop_process(server)
        for node in ssh:
            node.close()
        stop_process(postgres)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server-binary", type=Path, required=True)
    parser.add_argument("--web-root", type=Path)
    parser.add_argument("--browser-script", type=Path)
    parser.add_argument("--host-netns", required=True)
    parser.add_argument("--host-mntns", required=True)
    parser.set_defaults(agent_binary=None, super_transfer_only=False)
    args = parser.parse_args()
    ensure_sandbox(args)
    for masked in ("/home", "/run", "/sys", "/var", "/etc/easymanage"):
        mounts = Path("/proc/self/mountinfo").read_text().splitlines()
        if not any(line.split()[4] == masked and line.split(" - ", 1)[1].startswith("tmpfs ") for line in mounts):
            raise RuntimeError("backup test requires a private tmpfs on " + masked)
    with tempfile.TemporaryDirectory(prefix="easymanage-backup.", dir="/tmp") as tmp:
        root = Path(tmp)
        with (root / "fixture.log").open("w+") as log:
            exercise(args, root, log)
