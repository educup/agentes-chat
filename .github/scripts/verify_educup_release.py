"""Checks run by the trusted release workflow on the candidate source and its staged files."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


RUST = "apps/desktop/src-tauri/src/"
DESKTOP_VERSION = r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?"
DESKTOP_ASSETS = (
    rf"linux-amd64-{DESKTOP_VERSION}\.AppImage",
    rf"linux-amd64-{DESKTOP_VERSION}\.deb",
    rf"macos-universal-{DESKTOP_VERSION}\.dmg",
    rf"macos-universal-{DESKTOP_VERSION}\.zip",
    rf"windows-x64-{DESKTOP_VERSION}-setup\.exe",
)
ANDROID_ASSET = r"android-[0-9]+\.apk"
BRAND_FILE = "packages/i18n/src/brand.json"
TAURI_PATH = "apps/desktop/src-tauri/"



def verify_privacy(read):
    """Fail closed on a missing guard, even after a commit containing #41 is reverted."""
    def require(file, snippet):
        source = read(RUST + file)
        code = "\n".join(line for line in source.splitlines() if not line.lstrip().startswith("//"))
        if re.sub(r"\s+", "", snippet) not in re.sub(r"\s+", "", code):
            raise ValueError(f"missing desktop privacy protection in {file}: {snippet}")

    require("lib.rs", "const FORK_PRIVACY: bool = true;")
    require(
        "lib.rs",
        '''const BUN_CRASH_ENV: [(&str, &str); 3] =
        [("DO_NOT_TRACK", "1"), ("BUN_ENABLE_CRASH_REPORTING", "0"), ("BUN_CRASH_REPORT_URL", "")];''',
    )
    require("problem_report.rs", "fn target() -> Option<String> { if crate::FORK_PRIVACY { return None; }")
    require("problem_report.rs", 'let Some(url) = target() else { return Ok(failed("off")) };')
    require("local_server.rs", '.env_clear().envs(crate::BUN_CRASH_ENV).env("BUN_BE_BUN", "1")')
    require("runners.rs", '.envs(crate::BUN_CRASH_ENV).args(["app", "--home", dir.as_str()])')
    require("host_sync.rs", ".arg(state).envs(crate::BUN_CRASH_ENV)")
    config = json.loads(read(TAURI_PATH + "tauri.conf.json"))
    overlay = json.loads(read(TAURI_PATH + "tauri.educup.conf.json"))
    if (
        config["bundle"]["createUpdaterArtifacts"] is not False
        or config["plugins"]["updater"]["endpoints"] != []
        or "updater" in overlay.get("plugins", {})
        or "createUpdaterArtifacts" in overlay.get("bundle", {})
    ):
        raise ValueError("EducUp desktop updater must be disabled")
    brand = json.loads(read(BRAND_FILE))
    if config["productName"] != brand["name"] or "productName" in overlay:
        raise ValueError("EducUp installers must use the shared desktop brand")


def verify_artifacts(directory, android):
    """Require one inventory match and one valid builder checksum for each release asset."""
    entries = {file.name: file for file in directory.iterdir()}
    if any(file.is_symlink() or not file.is_file() for file in entries.values()):
        raise ValueError("release staging must contain regular files only")

    payloads = {name for name in entries if not name.endswith(".sha256")}
    brand_path = Path(__file__).resolve().parents[2] / BRAND_FILE
    brand = json.loads(brand_path.read_text(encoding="utf-8"))
    desktop = re.escape(brand["name"].replace(" ", "-"))
    mobile = re.escape(brand["shortName"].replace(" ", "-"))
    patterns = [f"{desktop}-{asset}" for asset in DESKTOP_ASSETS]
    if android:
        patterns.append(f"{mobile}-{ANDROID_ASSET}")
    for pattern in patterns:
        matches = {name for name in payloads if re.fullmatch(pattern, name)}
        if len(matches) != 1:
            raise ValueError(f"expected exactly one installer matching {pattern}: {sorted(matches)}")
        payloads -= matches
        name = matches.pop()
        file = entries.pop(name)
        checksum = entries.pop(f"{name}.sha256", None)
        if checksum is None or checksum.stat().st_size != 67 + len(name):
            raise ValueError(f"missing or malformed builder checksum for {name}")
        with file.open("rb") as payload:
            digest = hashlib.file_digest(payload, "sha256").hexdigest()
        if checksum.read_text(encoding="ascii") != f"{digest}  {name}\n":
            raise ValueError(f"SHA-256 mismatch for {name}")
    if entries:
        raise ValueError(f"unexpected release files: {sorted(entries)}")


def main():
    command = argparse.ArgumentParser()
    checks = command.add_subparsers(dest="check", required=True)
    checks.add_parser("privacy").add_argument("commit")
    artifacts = checks.add_parser("artifacts")
    artifacts.add_argument("directory", type=Path)
    artifacts.add_argument("android", choices=["true", "false"])
    args = command.parse_args()
    try:
        if args.check == "privacy":
            verify_privacy(
                lambda path: subprocess.check_output(
                    ["git", "show", f"{args.commit}:{path}"], text=True
                )
            )
        else:
            verify_artifacts(args.directory, args.android == "true")
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
        command.exit(1, f"Release verification failed: {error}\n")


if __name__ == "__main__":
    main()
