#!/usr/bin/python3 -I
"""SSH forced command for starspace-deploy. Only the fixed switch runs as root."""

import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile


RELEASES = Path("/srv/starspace/releases")
NODE = "/usr/local/bin/starspace-node"
SWITCH = "/usr/local/sbin/starspace-switch"
MAX_UPLOAD = 180 * 1024 * 1024
MAX_EXPANDED = 700 * 1024 * 1024
MAX_ENTRIES = 50000
CHUNK = 1024 * 1024
TREES = ("cli", "shared", "web", "admin-web", "server/src", "server/node_modules")
FILES = {"LICENSE", "REVISION", "server/package.json", "server/package-lock.json",
         "scripts/stress-studio.cjs", "deploy/admin.cjs"}
REQUIRED = FILES | {"server/src/server.js", "cli/commands.cjs", "shared/http-client.js",
                    "web/studio.html", "admin-web/index.html", "server/node_modules/@napi-rs/canvas/package.json"}


class Rejected(Exception):
    """Only fixed, non-sensitive error codes may be returned over SSH."""


def command(raw):
    match = re.fullmatch(r"deploy ([0-9a-f]{40}) ([0-9a-f]{64})", raw)
    if match:
        return "deploy", *match.groups()
    match = re.fullmatch(r"rollback ([0-9a-f]{40})", raw)
    if match:
        return "rollback", match[1], None
    raise Rejected("invalid-command")


def receive(source, output, checksum):
    digest = hashlib.sha256()
    remaining = MAX_UPLOAD
    while True:
        data = source.read(min(remaining + 1, CHUNK))
        if not data:
            break
        remaining -= len(data)
        if remaining < 0:
            raise Rejected("upload-too-large")
        digest.update(data)
        output.write(data)
    if remaining == MAX_UPLOAD or digest.hexdigest() != checksum:
        raise Rejected("checksum")
    output.seek(0)


def check_type(member):
    if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE) or member.linkname:
        raise Rejected("invalid-type")
    if member.size < 0 or (member.isdir() and member.size):
        raise Rejected("invalid-size")


class ReleaseInfo(tarfile.TarInfo):
    @classmethod
    def fromtarfile(cls, archive):
        # tarfile normally treats a corrupt header after a valid entry as EOF.
        try:
            return super().fromtarfile(archive)
        except tarfile.EOFHeaderError:
            raise
        except tarfile.HeaderError:
            raise Rejected("invalid-header") from None

    def _proc_member(self, archive):
        # Limit metadata *before* tarfile reads it. Check the resulting member
        # independently below, including its resolved GNU long path.
        if self.type != tarfile.GNUTYPE_LONGNAME or not 0 < self.size <= 4096:
            check_type(self)
        return super()._proc_member(archive)


def check_path(name, directory):
    if directory and name == ".":
        return
    parts = name.split("/")
    if (len(parts) > 64 or not name.isprintable() or "\\" in name or ":" in name
            or any(part in ("", ".", "..", ".git", ".env") or part.startswith(".env.") for part in parts)
            or name == "server/src/config.json"):
        raise Rejected("invalid-path")
    if directory and name in (*TREES, "server", "scripts", "deploy"):
        return
    if not directory and name in FILES:
        return
    if not any(name.startswith(root + "/") for root in TREES):
        raise Rejected("unexpected-path")


def unpack(stream, destination):
    # A fresh private staging directory, no extractall, no archive permissions,
    # owners, special files or links. Read to gzip EOF to verify its CRC too.
    seen, paths = set(), set()
    with gzip.GzipFile(fileobj=stream, mode="rb") as raw, \
            tarfile.open(fileobj=raw, mode="r:", tarinfo=ReleaseInfo) as archive:
        for member in archive:
            check_type(member)
            if archive.offset > MAX_EXPANDED:
                raise Rejected("archive-too-large")
            name = member.name.removeprefix("./")
            check_path(name, member.isdir())
            if name in seen:
                raise Rejected("duplicate")
            seen.add(name)
            # Implicit parent directories consume inodes even without tar headers.
            paths.update(Path(name).parents)
            paths.add(Path(name))
            if len(paths) > MAX_ENTRIES:
                raise Rejected("archive-too-large")
            target = destination / name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as src, target.open("xb") as dst:
                    shutil.copyfileobj(src, dst, CHUNK)
        # tarfile stops after the first zero block. Require the second block
        # and reject hidden concatenated archives or oversized padding.
        if raw.read(512) != bytes(512):
            raise Rejected("invalid-trailer")
        while True:
            chunk = raw.read(CHUNK)
            if raw.tell() > MAX_EXPANDED or chunk.strip(b"\0"):
                raise Rejected("invalid-trailer")
            if not chunk:
                break


def manifest(root, revision):
    """Check the complete tree, including an existing rollback or retry target."""
    if not stat.S_ISDIR(root.lstat().st_mode):
        raise Rejected("invalid-release")
    entries = {}
    size = 0
    directories = [root]
    while directories:
        for path in directories.pop().iterdir():
            info = path.lstat()
            name = path.relative_to(root).as_posix()
            directory = stat.S_ISDIR(info.st_mode)
            check_path(name, directory)
            if len(entries) >= MAX_ENTRIES:
                raise Rejected("release-too-large")
            if directory:
                directories.append(path)
                entries[name] = None
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise Rejected("invalid-release-file")
            size += info.st_size
            if size > MAX_EXPANDED:
                raise Rejected("release-too-large")
            digest = hashlib.sha256()
            with path.open("rb") as source:
                for data in iter(lambda: source.read(CHUNK), b""):
                    digest.update(data)
            entries[name] = digest.digest()
    if any(entries.get(name) is None for name in REQUIRED):
        raise Rejected("missing-release-file")
    with (root / "REVISION").open("rb") as marker:
        if marker.read(42) not in (revision.encode(), (revision + "\n").encode()):
            raise Rejected("revision-mismatch")
    return entries


def run_node(root, args, stage):
    with tempfile.TemporaryDirectory(dir="/tmp") as home, tempfile.TemporaryFile() as out:
        env = {"PATH": "/usr/bin:/bin", "HOME": home, "TMPDIR": home, "LANG": "C.UTF-8"}
        try:
            subprocess.run([NODE, *args], cwd=root, env=env, stdin=subprocess.DEVNULL,
                           stdout=out, stderr=subprocess.DEVNULL, timeout=150, check=True)
        except (subprocess.SubprocessError, OSError):
            raise Rejected(stage) from None
        out.seek(0)
        return out.read(8192)


def stress(root, stage):
    data = run_node(root, ["scripts/stress-studio.cjs"], stage)
    try:
        report = json.loads(data)
        if (report["ok"] is True and report["mode"] == "isolated-mock"
                and report["queue"]["peak"] == 100 and type(report["elapsedMs"]) is int):
            return report["elapsedMs"]
    except (KeyError, TypeError, ValueError):
        pass
    raise Rejected(stage)


def switch(action, revision):
    try:
        subprocess.run(["/usr/bin/sudo", "-n", SWITCH, action, revision],
                       env={"PATH": "/usr/bin:/bin"}, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    except (subprocess.SubprocessError, OSError):
        raise Rejected("switch-failed") from None


def publish(raw, source, alarm=None):
    action, revision, checksum = command(raw)
    release = RELEASES / revision
    with tempfile.TemporaryDirectory(prefix=".incoming-", dir=RELEASES) as work:
        candidate = release
        if action == "deploy":
            # Never use existence of a SHA directory to bypass upload validation.
            staging = Path(work) / "app"
            staging.mkdir()
            with tempfile.TemporaryFile(dir=work) as stream:
                if alarm:
                    alarm(300)
                try:
                    receive(source, stream, checksum)
                finally:
                    if alarm:
                        alarm(0)
                unpack(stream, staging)
            contents = manifest(staging, revision)
            if os.path.lexists(release):
                if manifest(release, revision) != contents:
                    raise Rejected("release-content-mismatch")
            else:
                candidate = staging
        else:
            if not os.path.lexists(release):
                raise Rejected("unknown-release")
            manifest(release, revision)
        run_node(candidate, ["-e", "require('./server/node_modules/@napi-rs/canvas')"], "canvas-check")
        before = stress(candidate, "pre-switch-stress")
        if candidate != release:
            candidate.rename(release)
    switch(action, revision)
    after = stress(release, "post-switch-stress")
    return {"ok": True, "action": action, "revision": revision, "peak": 100,
            "preMs": before, "postMs": after}


def main():
    import fcntl
    import pwd

    if os.getuid() == 0 or os.geteuid() == 0 or pwd.getpwuid(os.geteuid()).pw_name != "starspace-deploy":
        raise Rejected("wrong-user")
    os.umask(0o022)
    # Lock the releases directory itself, avoiding a writable lock-file path.
    lock = os.open(RELEASES, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Rejected("deployment-busy") from None
        def timed_out(*_):
            raise Rejected("upload-timeout")

        signal.signal(signal.SIGALRM, timed_out)
        result = publish(os.environ.get("SSH_ORIGINAL_COMMAND", ""), sys.stdin.buffer, signal.alarm)
        print(json.dumps(result, separators=(",", ":")))
    finally:
        os.close(lock)


if __name__ == "__main__":
    try:
        main()
    except Rejected as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("invalid-archive-or-deployment-error")
