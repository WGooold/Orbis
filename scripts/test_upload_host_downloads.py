"""CI-PERF-04: incremental Host archive creation, parallel SCP retries, and remote cleanup."""
import hashlib
import importlib.util
import os
import shutil
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    "upload_host_downloads",
    Path(__file__).resolve().parent.parent / "deploy/upload-host-downloads.py",
)
UPLOAD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(UPLOAD)


class UploadHostDownloadsTests(unittest.TestCase):
    def test_incremental_archive_skips_remote_verified_binary_and_keeps_changed_binary(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            win = root / "OrbisHost-0.1.25-windows-x64-setup.exe"
            mac = root / "OrbisHost-0.1.25-macos-arm64.dmg"
            win.write_bytes(b"windows-bytes")
            mac.write_bytes(b"macos-bytes")
            win_hash = hashlib.sha256(b"windows-bytes").hexdigest()
            mac_hash = hashlib.sha256(b"macos-bytes").hexdigest()
            (root / f"{win.name}.sha256").write_text(f"{win_hash}  {win.name}\n")
            (root / f"{mac.name}.sha256").write_text(f"{mac_hash}  {mac.name}\n")

            archive_path = root / "out.tar"
            summary = UPLOAD.build_incremental_archive(
                [win.name, mac.name],
                [root],
                {win.name: win_hash, mac.name: "0" * 64},
                archive_path,
            )
            self.assertEqual(summary["reused"], [win.name])
            self.assertEqual(summary["included"], [mac.name])
            with tarfile.open(archive_path, "r:") as archive:
                self.assertEqual(
                    sorted(archive.getnames()),
                    sorted([f"{win.name}.sha256", mac.name, f"{mac.name}.sha256"]),
                )

    def test_parallel_chunk_upload_retries_transient_scp_failure_and_verifies_hash(self):
        with tempfile.TemporaryDirectory() as temp:
            archive = Path(temp) / "orbis-downloads-abc123.tar"
            payload = b"A" * 50 + b"B" * 50 + b"C" * 25
            archive.write_bytes(payload)
            digest = hashlib.sha256(payload).hexdigest()
            scp_attempts = {}
            commands = []

            def fake_run(command, **_kwargs):
                commands.append(command)
                if command[0] == "scp":
                    part_name = Path(command[-2]).name
                    scp_attempts[part_name] = scp_attempts.get(part_name, 0) + 1
                    if part_name == "part-0001" and scp_attempts[part_name] == 1:
                        return subprocess.CompletedProcess(command, 1, "", "Connection reset by peer")
                return subprocess.CompletedProcess(command, 0, "", "")

            sleeps = []
            parts = UPLOAD.upload_archive(
                archive,
                digest,
                "root@example.test",
                "22",
                Path(temp) / "key",
                "/tmp/orbis-downloads-abc123.tar",
                workers=3,
                chunk_bytes=50,
                run=fake_run,
                sleep=sleeps.append,
            )
            self.assertEqual(parts, 3)
            self.assertEqual(scp_attempts["part-0001"], 2)
            self.assertEqual(sleeps, [2])
            self.assertTrue(all("ControlMaster=no" in cmd for cmd in commands))

    def test_failed_verification_cleans_remote_staging_and_archive(self):
        with tempfile.TemporaryDirectory() as temp:
            archive = Path(temp) / "orbis-downloads-abc123.tar"
            archive.write_bytes(b"payload")
            digest = hashlib.sha256(b"payload").hexdigest()
            ssh_calls = []

            def fake_run(command, **kwargs):
                if command[0] == "ssh":
                    ssh_calls.append((command, kwargs.get("input", "")))
                    if "sha256sum assembled" in kwargs.get("input", ""):
                        return subprocess.CompletedProcess(command, 42, "", "checksum mismatch")
                return subprocess.CompletedProcess(command, 0, "", "")

            with self.assertRaisesRegex(RuntimeError, "verification failed"):
                UPLOAD.upload_archive(
                    archive,
                    digest,
                    "root@example.test",
                    "22",
                    Path(temp) / "key",
                    "/tmp/orbis-downloads-abc123.tar",
                    workers=2,
                    chunk_bytes=4,
                    run=fake_run,
                    sleep=lambda _: None,
                )
            self.assertIn("rm -rf", ssh_calls[-1][0][-1])

    # CI-PERF-15: reconnect from a clean runner with different extraction metadata.
    def test_archive_is_stable_across_fresh_downloads(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            name = "OrbisHost-0.1.30-windows-x64.zip"
            binary = root / name
            checksum = root / (name + ".sha256")
            binary.write_bytes(b"fixture")
            checksum.write_text(f"{UPLOAD.file_sha256(binary)}  {name}\n")
            first = UPLOAD.build_incremental_archive([name], [root], {}, root / "first.tar")
            for f in (binary, checksum):
                os.utime(f, (900000000, 900000000))
                f.chmod(0o600)
            second = UPLOAD.build_incremental_archive([name], [root], {}, root / "second.tar")
            self.assertEqual(first["sha256"], second["sha256"])

    def test_interrupted_upload_resumes_verified_parts_and_ignores_stale_tail(self):
        # Execute the real assembly scripts against an isolated directory, never SSH.
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            payload = b"AAAA" + b"BBBB" + b"CCCC" + b"D"
            archive = root / "input.tar"
            archive.write_bytes(payload)
            remote = "/tmp/orbis-downloads-abc123.tar"
            target = root / "host.tar"
            parts = root / "host.tar.parts"
            interrupt = True
            sent = []

            def local(command, **kwargs):
                if command[0] == "scp":
                    part = Path(command[-2])
                    if interrupt and part.name == "part-0001":
                        (parts / part.name).write_bytes(b"B")
                        return subprocess.CompletedProcess(command, 1, "", "transfer interrupted")
                    sent.append(part.name)
                    shutil.copyfile(part, parts / part.name)
                    return subprocess.CompletedProcess(command, 0, "", "")
                script = kwargs.get("input", command[-1]).replace(remote, str(target))
                # macOS does not implement GNU mv -T. All destinations are files here.
                script = script.replace("mv -fT ", "mv -f ")
                return subprocess.run(["bash", "-s"], input=script, capture_output=True, text=True)

            def upload():
                return UPLOAD.upload_archive(archive, UPLOAD.file_sha256(archive), "example.test", "22",
                                             root / "key", remote, workers=2, chunk_bytes=4, run=local,
                                             sleep=lambda _: None)

            with self.assertRaisesRegex(RuntimeError, "transfer interrupted"):
                upload()
            self.assertFalse(target.exists())
            self.assertTrue(parts.is_dir())
            (parts / "part-0003").write_bytes(b"altered")
            (parts / "part-0004").write_bytes(b"stale")
            interrupt = False
            sent.clear()
            self.assertEqual(upload(), 2)
            self.assertEqual(sorted(sent), ["part-0001", "part-0003"])
            self.assertEqual(target.read_bytes(), payload)
            self.assertFalse(parts.exists())
            self.assertEqual(upload(), 0)
            self.assertFalse(parts.exists())
            target.write_bytes(b"stale")
            self.assertEqual(upload(), 4)
            self.assertEqual(target.read_bytes(), payload)


if __name__ == "__main__":
    unittest.main()
