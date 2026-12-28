#!/usr/bin/env python3
"""Sign a local macOS OrbisHost.app with a single pinned development certificate.

Using one stable signing identity keeps the bundle Designated Requirement
anchored to the certificate instead of a per-build ad-hoc cdhash, so macOS TCC
permissions (Screen & System Audio Recording, Accessibility) persist across
rebuilds.

Identity resolution order (never falls back to ad-hoc):
  1. --identity <SHA-1 or Common Name>
  2. ORBIS_DEV_SIGN_IDENTITY environment variable
  3. ~/.orbis/dev-sign-identity (first non-empty, non-comment line)
  4. Sole valid Apple Development identity in the default login keychain
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import importlib.util
import os
from pathlib import Path
import plistlib
import re
import subprocess

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_PIN_FILE = Path.home() / ".orbis" / "dev-sign-identity"
HELPER_IDENTIFIER = "com.orbis.host.desktop-helper"


def _load_macos_sign():
    spec = importlib.util.spec_from_file_location(
        "macos_sign", Path(__file__).resolve().parent / "macos-sign.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SIGN = _load_macos_sign()


def run(command, check=True):
    result = subprocess.run([str(arg) for arg in command], capture_output=True, text=True)
    if check and result.returncode:
        detail = "\n".join(part.strip() for part in (result.stdout, result.stderr) if part.strip())
        raise RuntimeError(f"{command[0]} failed ({result.returncode}): {detail}")
    return result


def list_valid_identities():
    output = run(["security", "find-identity", "-v", "-p", "codesigning"]).stdout
    return re.findall(r'\b([A-Fa-f0-9]{40}) "([^"\n]+)"', output)


def read_pin_file(pin_file=DEFAULT_PIN_FILE):
    path = Path(pin_file)
    if not path.is_file():
        return None
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if line and not line.startswith("#"):
            return line
    return None


def resolve_identity(explicit=None, env_value=None, pin_file=DEFAULT_PIN_FILE, identities=None):
    valid = list_valid_identities() if identities is None else list(identities)
    if not valid:
        raise RuntimeError(
            "No valid code signing identities found in the default keychain. "
            "Install a single Apple Development or self-signed Code Signing certificate "
            "and pin it with: python3 scripts/macos-dev-sign.py --pin <SHA1>"
        )

    requested = (
        (explicit or "").strip()
        or (env_value or "").strip()
        or (read_pin_file(pin_file) or "").strip()
    )
    if requested:
        if requested == "-":
            raise RuntimeError(
                "Ad-hoc signing ('-') is disallowed because it resets macOS TCC permissions on every rebuild."
            )
        req_upper = requested.upper()
        matches = [
            (fp, name)
            for fp, name in valid
            if fp.upper() == req_upper or name == requested or requested in name
        ]
        if len(matches) == 1:
            return matches[0]
        if not matches:
            available = ", ".join(f"{fp} ({name})" for fp, name in valid)
            raise RuntimeError(
                f"Pinned signing identity {requested!r} is not installed or not valid in the default keychain. "
                f"Available valid identities: {available}"
            )
        available = ", ".join(f"{fp} ({name})" for fp, name in matches)
        raise RuntimeError(
            f"Identity {requested!r} matched multiple certificates ({available}); pin an exact 40-char SHA-1."
        )

    dev_matches = [(fp, name) for fp, name in valid if name.startswith("Apple Development:")]
    if len(dev_matches) == 1:
        return dev_matches[0]
    if len(valid) == 1:
        return valid[0]

    available = "\n".join(f"  {fp}  {name}" for fp, name in valid)
    raise RuntimeError(
        "Multiple valid signing identities exist; pin one so macOS TCC permissions stay stable:\n"
        f"{available}\n"
        "Run: python3 scripts/macos-dev-sign.py --pin <SHA1>"
    )


def write_pin_file(fingerprint, name, pin_file=DEFAULT_PIN_FILE):
    path = Path(pin_file)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "# Pinned local macOS dev signing certificate for OrbisHost.app\n"
        f"# {name}\n"
        f"{fingerprint}\n",
        encoding="utf-8",
    )
    return path


def verify_non_adhoc(app):
    details = run(["codesign", "--display", "--verbose=4", app]).stderr
    if "Signature=adhoc" in details:
        raise RuntimeError(f"Refusing ad-hoc signature on {app}; TCC permissions would reset on rebuild.")
    req = run(["codesign", "-d", "-r", "-", app]).stdout
    if "designated => cdhash" in req:
        raise RuntimeError(f"Designated requirement is still bound to cdhash on {app}: {req.strip()}")
    return details, req


def sign_dev_app(app_path, signer, max_workers=8):
    app = Path(app_path).resolve()
    if app.suffix != ".app" or not (app / "Contents/Info.plist").is_file():
        raise RuntimeError("--app must be a macOS .app bundle")

    info_path = app / "Contents/Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    info.setdefault("NSAppleEventsUsageDescription", "Orbis opens agents in Terminal.")
    info.setdefault(
        "NSDesktopFolderUsageDescription",
        "Orbis accesses files in your Desktop folder for workspaces and MCP tools.",
    )
    info.setdefault(
        "NSDownloadsFolderUsageDescription",
        "Orbis accesses files in your Downloads folder for workspaces and MCP tools.",
    )
    info.setdefault(
        "NSDocumentsFolderUsageDescription",
        "Orbis accesses files in your Documents folder for workspaces and MCP tools.",
    )
    info.setdefault(
        "NSRemovableVolumesUsageDescription",
        "Orbis accesses files on external drives for workspaces and MCP tools.",
    )
    info_path.write_bytes(plistlib.dumps(info))

    targets = SIGN.signing_targets(app)
    layers = SIGN.signing_layers(targets)
    node = app / "Contents/Resources/runtime/node/node"
    helper = app / "Contents/MacOS/orbis-desktop-helper"
    entitlements = ROOT / "packages/windows-host/macos"

    print(f"Dev-signing {len(targets)} code object(s) across {len(layers)} layer(s) with {signer}", flush=True)

    def sign_one(target):
        command = ["codesign", "--force", "--sign", signer, "--options", "runtime", "--timestamp=none"]
        if target == helper:
            command += ["--identifier", HELPER_IDENTIFIER]
        elif target == node:
            command += ["--entitlements", entitlements / "node.entitlements"]
        elif target == app:
            command += ["--entitlements", entitlements / "host.entitlements"]
        run([*command, target])

    signed_count = 0
    for layer in layers:
        workers = max(1, min(max_workers, len(layer)))
        if workers == 1:
            sign_one(layer[0])
        else:
            with ThreadPoolExecutor(max_workers=workers) as executor:
                futures = [executor.submit(sign_one, target) for target in layer]
                for future in as_completed(futures):
                    future.result()
        signed_count += len(layer)
        print(f"Signed {signed_count}/{len(targets)}", flush=True)

    run(["codesign", "--verify", "--deep", "--strict", app])
    _, req = verify_non_adhoc(app)
    print(f"Verified stable signature for {app}: {req.strip()}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, help="Path to OrbisHost.app to sign")
    parser.add_argument("--identity", help="Explicit certificate SHA-1 or Common Name")
    parser.add_argument("--pin-file", type=Path, default=DEFAULT_PIN_FILE, help="Path to local pinned identity file")
    parser.add_argument("--pin", action="store_true", help="Pin the resolved single identity to --pin-file")
    parser.add_argument("--print-identity", action="store_true", help="Print the resolved signing identity and exit")
    args = parser.parse_args()

    fingerprint, name = resolve_identity(
        explicit=args.identity,
        env_value=os.environ.get("ORBIS_DEV_SIGN_IDENTITY"),
        pin_file=args.pin_file,
    )

    if args.pin:
        saved = write_pin_file(fingerprint, name, args.pin_file)
        print(f"Pinned {fingerprint} ({name}) -> {saved}")

    if args.print_identity:
        print(f"{fingerprint} {name}")
        return

    if not args.app:
        if args.pin:
            return
        parser.error("--app is required unless --pin or --print-identity is specified")

    sign_dev_app(args.app, fingerprint)


if __name__ == "__main__":
    main()
