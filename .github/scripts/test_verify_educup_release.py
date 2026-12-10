import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from verify_educup_release import RUST, TAURI_PATH, verify_artifacts, verify_privacy


ROOT = Path(__file__).resolve().parents[2]
DESKTOP = (
    "EducUp-Chat-linux-amd64-0.9.10.AppImage",
    "EducUp-Chat-linux-amd64-0.9.10.deb",
    "EducUp-Chat-macos-universal-0.9.10.dmg",
    "EducUp-Chat-macos-universal-0.9.10.zip",
    "EducUp-Chat-windows-x64-0.9.10-setup.exe",
)
APK = "EducUp-Chat-android-17.apk"


class ReleasePrivacyTests(unittest.TestCase):
    @staticmethod
    def read(path):
        return (ROOT / path).read_text()

    def test_current_desktop_sources_have_the_protections(self):
        verify_privacy(self.read)

    def test_reverts_fail_even_if_commit_ancestry_is_valid(self):
        changes = (
            ("lib.rs", "FORK_PRIVACY: bool = true", "FORK_PRIVACY: bool = false"),
            ("lib.rs", '("BUN_ENABLE_CRASH_REPORTING", "0")', '("BUN_ENABLE_CRASH_REPORTING", "1")'),
            ("lib.rs", '("BUN_CRASH_REPORT_URL", "")', '("BUN_CRASH_REPORT_URL", "https://example.com")'),
            ("problem_report.rs", "if crate::FORK_PRIVACY", "if false"),
            ("runners.rs", ".envs(crate::BUN_CRASH_ENV)", ""),
            ("local_server.rs", ".envs(crate::BUN_CRASH_ENV)", ""),
            ("host_sync.rs", ".envs(crate::BUN_CRASH_ENV)", ""),
        )
        for filename, guarded, replacement in changes:
            with self.subTest(filename=filename, guarded=guarded):
                source = self.read(RUST + filename)
                self.assertIn(guarded, source)
                with self.assertRaisesRegex(ValueError, filename):
                    verify_privacy(
                        lambda path: source.replace(guarded, replacement, 1)
                        if path == RUST + filename else self.read(path)
                    )

    def test_build_cannot_restore_the_upstream_updater_or_override_the_brand(self):
        def read_with_override(path, key, value):
            if path != TAURI_PATH + "tauri.educup.conf.json":
                return self.read(path)
            config = json.loads(self.read(path))
            config[key] = value
            return json.dumps(config)

        with self.assertRaisesRegex(ValueError, "updater must be disabled"):
            verify_privacy(lambda path: read_with_override(path, "plugins", {"updater": {}}))
        with self.assertRaisesRegex(ValueError, "shared desktop brand"):
            verify_privacy(lambda path: read_with_override(path, "productName", "Old name"))


class ArtifactChecksTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        for name in DESKTOP:
            self.add_asset(name)

    def add_asset(self, name):
        data = f"test payload for {name}".encode()
        (self.directory / name).write_bytes(data)
        digest = hashlib.sha256(data).hexdigest()
        (self.directory / f"{name}.sha256").write_text(f"{digest}  {name}\n")

    def test_desktop_only_and_desktop_plus_stable_android(self):
        verify_artifacts(self.directory, False)
        self.add_asset(APK)
        verify_artifacts(self.directory, True)

    def test_modified_installer_and_missing_checksum_fail(self):
        asset = self.directory / DESKTOP[0]
        asset.write_bytes(b"modified")
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            verify_artifacts(self.directory, False)
        (self.directory / f"{asset.name}.sha256").unlink()
        with self.assertRaisesRegex(ValueError, "missing or malformed"):
            verify_artifacts(self.directory, False)

    def test_extra_assets_and_debug_apk_fail(self):
        self.add_asset(APK)
        with self.assertRaisesRegex(ValueError, "unexpected release files"):
            verify_artifacts(self.directory, False)
        for file in self.directory.glob("*.apk*"):
            file.unlink()
        self.add_asset("EducUp-Chat-android-17-debug-signed.apk")
        with self.assertRaisesRegex(ValueError, "expected exactly one"):
            verify_artifacts(self.directory, True)


if __name__ == "__main__":
    unittest.main()
