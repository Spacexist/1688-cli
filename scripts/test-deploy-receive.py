"""Offline regression tests. Run with python3 -B scripts/test-deploy-receive.py."""

import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import receive as receiver


SHA = "ac" * 20
LONG = "server/node_modules/@scope/a library/." + "a" * 110
REPORT = {"ok": True, "mode": "isolated-mock", "queue": {"peak": 100}, "elapsedMs": 72}


def package(*extra, revision=SHA, omit=None):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz", format=tarfile.GNU_FORMAT) as out:
        entries = [(path, b"x") for path in sorted(receiver.REQUIRED - {"REVISION", omit})]
        entries.extend([("REVISION", (revision + "\n").encode()), ("./", tarfile.DIRTYPE),
                        ("web/empty/", tarfile.DIRTYPE), (LONG, b"test"), *extra])
        for name, value in entries:
            member = tarfile.TarInfo(name)
            member.mode = 0o4777
            if value in (tarfile.DIRTYPE, tarfile.LNKTYPE, tarfile.SYMTYPE, tarfile.FIFOTYPE,
                         tarfile.CHRTYPE, tarfile.BLKTYPE):
                member.type = value
                if value in (tarfile.LNKTYPE, tarfile.SYMTYPE):
                    member.linkname = "../../private"
                out.addfile(member)
            else:
                member.size = len(value)
                out.addfile(member, io.BytesIO(value))
    return stream.getvalue()


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.releases = Path(temp.name) / "releases"
        self.releases.mkdir()
        self.target = self.releases / SHA
        self.history = []
        self.fail = None
        self.report = REPORT
        for obj, key, value in ((receiver, "RELEASES", self.releases),
                                (subprocess, "run", self.simulate)):
            override = patch.object(obj, key, value)
            override.start()
            self.addCleanup(override.stop)

    def simulate(self, args, **options):
        self.assertEqual(options["stdin"], subprocess.DEVNULL)
        self.assertEqual(options["stderr"], subprocess.DEVNULL)
        self.assertNotIn("SSH_ORIGINAL_COMMAND", options["env"])
        self.assertNotIn("NODE_OPTIONS", options["env"])
        if args[0] == "/usr/bin/sudo":
            self.assertEqual(args, ["/usr/bin/sudo", "-n", receiver.SWITCH, args[3], SHA])
            self.assertIn(args[3], ("deploy", "rollback"))
            self.assertTrue((self.target / LONG).is_file())
            step = args[3]
        else:
            self.assertEqual(args[0], receiver.NODE)
            self.assertTrue((options["cwd"] / "server/src/server.js").is_file())
            if args[1] == "-e":
                step = "canvas"
            else:
                self.assertEqual(args[1:], ["scripts/stress-studio.cjs"])
                step = "pre" if self.history[-1] == "canvas" else "post"
                if step == "post":
                    self.assertEqual(options["cwd"], self.target)
                options["stdout"].write(json.dumps(self.report).encode())
        self.history.append(step)
        if self.fail == step:
            raise subprocess.CalledProcessError(1, args)

    def deploy(self, payload, digest=None):
        digest = digest or hashlib.sha256(payload).hexdigest()
        return receiver.publish(f"deploy {SHA} {digest}", io.BytesIO(payload))

    def test_only_exact_commands(self):
        valid = f"deploy {SHA} {'a' * 64}"
        for raw in ("", "bash", valid + "\n", valid + " ", valid + ";echo", valid.upper(),
                    valid[:-1], " " + valid, "rollback " + SHA + " extra", "rollback " + SHA.upper(),
                    "rollback " + SHA[:-1], "deploy  " + SHA + " " + "1" * 64):
            with self.subTest(raw=raw), self.assertRaisesRegex(receiver.Rejected, "invalid-command"):
                receiver.publish(raw, io.BytesIO())
        self.assertFalse(self.history)

    def test_deploy_retry_and_rollback(self):
        payload = package()
        self.assertTrue(self.deploy(payload)["ok"])
        self.assertTrue((self.target / "web/empty").is_dir())
        self.assertEqual((self.target / LONG).read_bytes(), b"test")
        self.assertFalse((self.target / LONG).stat().st_mode & 0o4000)
        self.assertTrue(self.deploy(payload)["ok"])
        self.assertEqual(receiver.publish("rollback " + SHA, io.BytesIO())["action"], "rollback")
        self.assertEqual(self.history, ["canvas", "pre", "deploy", "post"] * 2
                         + ["canvas", "pre", "rollback", "post"])

    def test_existing_sha_is_immutable_and_still_requires_valid_input(self):
        payload = package()
        self.deploy(payload)
        self.history.clear()
        with self.assertRaisesRegex(receiver.Rejected, "checksum"):
            self.deploy(payload, "0" * 64)
        with self.assertRaisesRegex(receiver.Rejected, "release-content-mismatch"):
            self.deploy(package(("shared/surprise", b"unexpected")))
        with self.assertRaisesRegex(receiver.Rejected, "duplicate"):
            self.deploy(package(("./LICENSE", b"again")))
        self.assertEqual(list(self.releases.iterdir()), [self.target])
        self.assertFalse((self.target / "shared/surprise").exists())
        self.assertFalse(self.history)

    def test_bad_entries_cannot_escape_or_reach_preflight(self):
        for name in ("../private", "/private", "web/../../private", "web/./file",
                     "web//file", "web/a\\..\\private", "web/.env", "server/src/config.json",
                     "cli/.git/config", "data/db", "scripts/no", "web/\n", "./web/empty",
                     "server/node_modules/" + "a" * 101 + "/../../../../private"):
            with self.subTest(name=name), self.assertRaises(receiver.Rejected):
                self.deploy(package((name, b"extra")))
        for kind in (tarfile.LNKTYPE, tarfile.SYMTYPE, tarfile.FIFOTYPE, tarfile.CHRTYPE, tarfile.BLKTYPE):
            with self.subTest(kind=kind), self.assertRaisesRegex(receiver.Rejected, "invalid-type"):
                self.deploy(package(("web/link", kind)))
        self.assertFalse((self.releases.parent / "private").exists())
        self.assertEqual(list(self.releases.iterdir()), [])
        self.assertFalse(self.history)

    def test_missing_files_revision_and_archive_limits(self):
        with self.assertRaisesRegex(receiver.Rejected, "revision-mismatch"):
            self.deploy(package(revision="f" * 40))
        with self.assertRaisesRegex(receiver.Rejected, "missing-release-file"):
            self.deploy(package(omit="server/package-lock.json"))
        payload = package()
        for key, limit in (("MAX_UPLOAD", len(payload) - 1), ("MAX_EXPANDED", 1024), ("MAX_ENTRIES", 2)):
            with self.subTest(key=key), patch.object(receiver, key, limit), self.assertRaises(receiver.Rejected):
                self.deploy(payload)
        for invalid in (payload[:-4], payload + payload, gzip.compress(gzip.decompress(payload)[:-8192])):
            with self.assertRaises((receiver.Rejected, EOFError, OSError, tarfile.TarError)):
                self.deploy(invalid)
        self.assertFalse(self.history)

    def test_unknown_rollback_and_modified_target(self):
        with self.assertRaisesRegex(receiver.Rejected, "unknown-release"):
            receiver.publish("rollback " + SHA, io.BytesIO())
        self.deploy(package())
        self.history.clear()
        os.link(self.target / "LICENSE", self.target / "web/link")
        with self.assertRaisesRegex(receiver.Rejected, "invalid-release-file"):
            receiver.publish("rollback " + SHA, io.BytesIO())
        self.assertFalse(self.history)

    def test_failures_preserve_old_releases_and_stop_at_the_failed_step(self):
        previous = self.releases / ("f" * 40)
        previous.mkdir()
        marker = previous / "keep"
        marker.write_bytes(b"old")
        for step in ("canvas", "pre", "deploy", "post"):
            self.history.clear()
            self.fail = step
            with self.subTest(step=step), self.assertRaises(receiver.Rejected):
                self.deploy(package())
            self.assertEqual(self.history[-1], step)
            self.assertEqual(self.target.exists(), step in ("deploy", "post"))
            self.assertEqual(marker.read_bytes(), b"old")

    def test_bad_stress_receipt_does_not_switch(self):
        self.report = {**REPORT, "mode": "live"}
        with self.assertRaisesRegex(receiver.Rejected, "pre-switch-stress"):
            self.deploy(package())
        self.assertEqual(self.history, ["canvas", "pre"])

    def test_root_and_other_users_are_rejected_before_receiving(self):
        pwd = Mock()
        for uid, user in ((0, "starspace-deploy"), (999, "other")):
            pwd.getpwuid.return_value.pw_name = user
            with patch.dict(sys.modules, {"pwd": pwd, "fcntl": Mock()}), \
                    patch.object(os, "getuid", return_value=uid, create=True), \
                    patch.object(os, "geteuid", return_value=uid, create=True), \
                    self.assertRaisesRegex(receiver.Rejected, "wrong-user"):
                receiver.main()
        self.assertFalse(self.history)


if __name__ == "__main__":
    unittest.main()
