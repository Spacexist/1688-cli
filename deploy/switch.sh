#!/bin/bash -p
# Install this file as root:root 0755 outside the release tree.
set -euo pipefail
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
if (( EUID != 0 || $# != 2 )) || [[ $1 != deploy && $1 != rollback ]] || [[ ${#2} != 40 || ! $2 =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Expected root, deploy|rollback and a lowercase 40-character commit SHA.' >&2
    exit 64
fi
cd /
# Isolated system Python only. Never source server.env or load code from an uploaded release.
exec /usr/bin/python3 -I -S - "$@" <<'PY'
import fcntl
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import syslog
import time

APP = Path("/srv/starspace")
RELEASES = APP / "releases"
CURRENT = APP / "current"
STATE = Path("/var/lib/starspace-studio")
DATA = STATE / "data"
DB = DATA / "db"
SNAPSHOTS = STATE / "snapshots"
CONFIG = Path("/etc/starspace-studio/server.env")
UNIT = "starspace-studio.service"
USER = "starspace-studio"
DB_FILE = re.compile(r"(?:fashionclip|weights|permanent_products)\.db(?:-(?:wal|shm|journal))?")
COMMIT = re.compile("[0-9a-f]{40}")
ACTION, SHA = sys.argv[1:]
os.environ.clear()
os.environ.update(PATH="/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL="C")


class Failure(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Failure(reason)


def log(message):
    # The receiver suppresses SSH command output. Keep diagnostics in the local journal.
    syslog.syslog(syslog.LOG_NOTICE, f"starspace-switch {ACTION} {SHA}: {message}")
    print(message, file=sys.stderr)


def directory(path, owner):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner
            and not info.st_mode & 0o022, "unsafe directory ownership or mode")
    return info


def validate_release(path, owner):
    require(path.parent == RELEASES and COMMIT.fullmatch(path.name), "invalid release path")
    directory(path, owner)
    directory(path / "server", owner)
    directory(path / "server/src", owner)
    for file in (path / "REVISION", path / "server/src/server.js"):
        info = file.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == owner and info.st_nlink == 1,
                "invalid release file")


def systemctl(*args):
    return subprocess.run(["/usr/bin/systemctl", "--no-pager", *args, UNIT], check=True,
                          text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          stdin=subprocess.DEVNULL, timeout=75).stdout.strip()


def property_of_unit(key):
    return systemctl("show", "--property=" + key, "--value")


def stop():
    systemctl("stop")
    require(property_of_unit("ActiveState") in ("inactive", "failed")
            and property_of_unit("MainPID") == "0", "unit still running")


def get_json(path):
    conn = http.client.HTTPConnection("127.0.0.1", 3018, timeout=2)
    try:
        conn.request("GET", path, headers={"Connection": "close"})
        response = conn.getresponse()
        if response.status != 200:
            return {}
        data = json.loads(response.read(65537))
        return data if isinstance(data, dict) else {}
    finally:
        conn.close()


def healthy():
    try:
        ready = get_json("/api/v1/health/ready")
        data = ready.get("data")
        if not (ready.get("ok") is True and isinstance(data, dict)
                and data.get("service") == "starspace-workbench-api" and data.get("db_ok") is True):
            return False
        cli = get_json("/cli/manifest.json")
        return (cli.get("name") == "starspace-studio-cli" and cli.get("download") == "/cli/starspace.tgz"
                and type(cli.get("size")) is int and cli["size"] > 0
                and re.fullmatch("[a-f0-9]{64}", str(cli.get("sha256", ""))))
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        return False


def start():
    if property_of_unit("ActiveState") == "failed":
        systemctl("reset-failed")
    systemctl("start")
    until = time.monotonic() + 45
    while time.monotonic() < until:
        if property_of_unit("ActiveState") == "active" and healthy():
            return
        time.sleep(1)
    raise Failure("readiness or CLI manifest check failed")


def point_to(release):
    if release is None:
        CURRENT.unlink(missing_ok=True)
        return
    temporary = APP / (".current-" + secrets.token_hex(12))
    temporary.symlink_to(release, target_is_directory=True)
    try:
        os.replace(temporary, CURRENT)
    finally:
        temporary.unlink(missing_ok=True)


def db_files(folder, owner):
    directory(folder, owner)
    files = []
    for file in folder.iterdir():
        info = file.lstat()
        require(DB_FILE.fullmatch(file.name) and stat.S_ISREG(info.st_mode)
                and info.st_nlink == 1 and info.st_uid == owner, "unexpected database entry")
        files.append(file)
    return files


def check_space():
    require(DB.stat().st_dev == SNAPSHOTS.stat().st_dev, "database and snapshots must share a filesystem")
    total = 0
    for file in DB.iterdir():
        try:
            total += file.lstat().st_size
        except FileNotFoundError:
            continue  # A WAL sidecar may disappear during the live preflight.
    require(shutil.disk_usage(SNAPSHOTS).free >= total + max(256 * 1024**2, total // 10),
            "insufficient snapshot or migration space")


def snapshot(previous, user):
    # The unit is stopped. Copy every existing database and its sidecars as one cold set.
    # The enclosing 0700 root directory keeps even service-owned copies private.
    files = db_files(DB, user.pw_uid)
    require(not previous or DB / "fashionclip.db" in files, "missing existing business database")
    check_space()
    stamp = f"{time.time_ns():020d}-{secrets.token_hex(6)}"
    folder = SNAPSHOTS / stamp
    folder.mkdir(mode=0o700)
    copy = folder / "db"
    copy.mkdir(mode=0o700)
    for file in files:
        fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as source, (copy / file.name).open("xb") as target:
            before = os.fstat(source.fileno())
            require(stat.S_ISREG(before.st_mode) and before.st_uid == user.pw_uid and before.st_nlink == 1,
                    "unsafe database file")
            shutil.copyfileobj(source, target, 1024 * 1024)
            target.flush()
            require(target.tell() == before.st_size, "incomplete snapshot")
            os.fchown(target.fileno(), user.pw_uid, user.pw_gid)
            os.fsync(target.fileno())
    os.chown(copy, user.pw_uid, user.pw_gid)
    (folder / "previous").write_text(previous.name if previous else "none", encoding="ascii")
    log("database snapshot " + stamp)
    return folder


def rotate(owner):
    # Never recurse into unknown paths. Failed migrations are quarantined for the operator.
    completed = sorted(path for path in SNAPSHOTS.iterdir()
                       if re.fullmatch(r"[0-9]{20}-[0-9a-f]{12}", path.name)
                       and stat.S_ISDIR(path.lstat().st_mode) and (path / "complete").is_file())
    for folder in completed[:-3]:
        directory(folder, 0)
        require({p.name for p in folder.iterdir()} == {"db", "previous", "complete"},
                "unexpected snapshot contents")
        for file in db_files(folder / "db", owner):
            file.unlink()
        (folder / "db").rmdir()
        (folder / "previous").unlink()
        (folder / "complete").unlink()
        folder.rmdir()


def main():
    require(os.geteuid() == 0 and ACTION in ("deploy", "rollback") and COMMIT.fullmatch(SHA), "invalid command")
    user = pwd.getpwnam(USER)
    deploy = pwd.getpwnam("starspace-deploy").pw_uid
    require(user.pw_uid > 0 and deploy > 0 and user.pw_uid != deploy, "invalid service accounts")
    for path in (APP, STATE, DATA, CONFIG.parent):
        directory(path, 0)
    conf = CONFIG.lstat()
    require(stat.S_ISREG(conf.st_mode) and conf.st_uid == 0 and not conf.st_mode & 0o077, "unsafe server.env")
    directory(DB, user.pw_uid)
    directory(STATE / "private-images", user.pw_uid)
    directory(RELEASES, deploy)
    SNAPSHOTS.mkdir(mode=0o700, exist_ok=True)
    require(not directory(SNAPSHOTS, 0).st_mode & 0o077, "unsafe snapshots directory")
    lock = os.open(SNAPSHOTS, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    target = RELEASES / SHA
    validate_release(target, deploy)
    previous = None
    if os.path.lexists(CURRENT):
        previous = Path(os.readlink(CURRENT))
        validate_release(previous, deploy)
    require(previous or ACTION == "deploy", "no installed release to roll back")
    require(property_of_unit("User") == USER, "wrong systemd service account")
    if previous == target and property_of_unit("ActiveState") == "active" and healthy():
        log("already active and healthy")
        return

    check_space()
    # Finish the bounded switch even if the SSH caller disconnects.
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, signal.SIG_IGN)
    saved = None
    switched = False
    try:
        stop()
        # Never accept a response from another process already listening on Studio's port.
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind(("127.0.0.1", 3018))
        saved = snapshot(previous, user)
        point_to(target)
        switched = True
        start()
        (saved / "complete").write_text(SHA, encoding="ascii")
    except Exception:
        log("switch failed, recovering previous state")
        if switched:
            stop()
            # Automatic recovery only. A requested rollback always starts with today's live DB.
            DB.rename(saved / "failed-db")
            (saved / "db").rename(DB)
            point_to(previous)
        if previous:
            start()
        log("previous state restored")
        raise
    log("release healthy")
    try:
        rotate(user.pw_uid)
    except (Failure, OSError):
        log("snapshot rotation needs attention")


try:
    main()
except Failure as error:
    log(str(error))
    sys.exit(1)
except Exception as error:
    log("switch error: " + type(error).__name__)
    sys.exit(1)
PY
