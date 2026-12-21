#!/usr/bin/env python3
"""Sign a deployed Host bundle, or notarize and staple its final DMG.

Credentials stay in a Keychain profile. Sign nested code from the inside out;
--deep is only a verification option. Reuse --submission-id after a wait times
out instead of uploading the same DMG again. Reports contain no credentials.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import time

ROOT = Path(__file__).resolve().parent.parent
MACHO_MAGIC = {bytes.fromhex(value) for value in (
    "feedface", "cefaedfe", "feedfacf", "cffaedfe",
    "cafebabe", "bebafeca", "cafebabf", "bfbafeca")}
BUNDLES = {".app", ".framework", ".xpc", ".appex", ".plugin", ".bundle"}


def run(command, check=True):
    result = subprocess.run([str(arg) for arg in command], capture_output=True, text=True)
    if check and result.returncode:
        # Callers pass profile names, never credential values, in command arguments.
        raise RuntimeError(f"{command[0]} failed ({result.returncode}): "
                           f"{result.stdout}\n{result.stderr}")
    return result


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def bundle_executable(bundle):
    for info, bin_dir in ((bundle / "Contents/Info.plist", bundle / "Contents/MacOS"),
                          (bundle / "Info.plist", bundle)):
        if info.is_file():
            exe = plistlib.loads(info.read_bytes()).get("CFBundleExecutable")
            if exe:
                return bin_dir / exe
    return None


def signing_targets(app):
    targets = set()
    bundle_executables = set()
    for directory, dirs, files in os.walk(app, followlinks=False):
        current = Path(directory)
        dirs[:] = [name for name in dirs if not (current / name).is_symlink()]
        for name in files:
            path = current / name
            if path.is_symlink():
                continue
            with path.open("rb") as source:
                if source.read(4) in MACHO_MAGIC:
                    targets.add(path)
        if current.suffix in BUNDLES:
            # Resource-only .bundle directories do not have executable code.
            exe = bundle_executable(current)
            if current.suffix == ".framework" or exe:
                targets.add(current)
                if current.suffix != ".framework" and exe:
                    bundle_executables.add(exe)
    targets.add(app)
    app_exe = bundle_executable(app)
    if app_exe:
        bundle_executables.add(app_exe)
    # Signing a bundle directory signs its CFBundleExecutable and requires every
    # sibling/nested subcomponent (such as Contents/MacOS/orbis-desktop-helper) to
    # already be signed first.
    targets.difference_update(bundle_executables)
    return sorted(targets, key=lambda path: (-len(path.parts), str(path)))


def identity(team, keychain=None):
    command = ["security", "find-identity", "-v", "-p", "codesigning"]
    if keychain:
        command.append(keychain)
    output = run(command).stdout
    found = re.findall(r'\b([A-Fa-f0-9]{40}) "(Developer ID Application: [^"\n]+)"', output)
    matches = [fingerprint for fingerprint, name in found if name.endswith(f"({team})")]
    if len(matches) != 1:
        raise RuntimeError(f"Expected one valid Developer ID Application identity for {team}; "
                           f"found {len(matches)}")
    return matches[0]


def verify_identity(path, team, runtime=False):
    details = run(["codesign", "--display", "--verbose=4", path]).stderr
    if f"TeamIdentifier={team}\n" not in details or "Authority=Developer ID Application:" not in details:
        raise RuntimeError(f"Unexpected signing team or certificate: {path}")
    if runtime and not re.search(r"flags=.*\bruntime\b", details):
        raise RuntimeError(f"Hardened Runtime is missing: {path}")
    if "Timestamp=" not in details:
        raise RuntimeError(f"Secure timestamp is missing: {path}")
    return details


def run_stapler(command, phase, report_path, report):
    delays = (5, 10, 20, 40)
    for attempt in range(1, len(delays) + 2):
        result = run(command, check=False)
        if result.returncode == 0:
            report.setdefault("stapler", {})[phase] = dict(status="success", attempts=attempt)
            save(report_path, report)
            return
        diagnostic = result.stderr.strip() or result.stdout.strip()
        report.setdefault("stapler", {})[phase] = dict(
            status="retrying", attempts=attempt, lastError=diagnostic)
        save(report_path, report)
        transient_network_error = bool(re.search(
            r"NSURLErrorDomain Code=-100(?:1|3|4|5|9)|"
            r"network (?:connection was lost|is unreachable)|timed out",
            diagnostic, re.IGNORECASE))
        if not transient_network_error or attempt > len(delays):
            report["stapler"][phase]["status"] = "failed"
            save(report_path, report)
            raise RuntimeError(f"xcrun stapler {phase} failed after {attempt} attempt(s): {diagnostic}")
        delay = delays[attempt - 1]
        print(f"Transient Apple network error during stapler {phase}; "
              f"retrying in {delay}s ({attempt}/{len(delays) + 1})", flush=True)
        time.sleep(delay)


def run_codesign(command):
    # Apple can omit a requested timestamp during a transient service failure.
    # Retry the same signing command; certificate, keychain and verification
    # errors remain immediate failures, and secure timestamp checks still run.
    delays = (5, 10, 20)
    for attempt in range(1, len(delays) + 2):
        result = run(command, check=False)
        if result.returncode == 0:
            return result
        diagnostic = "\n".join(value.strip() for value in (result.stdout, result.stderr) if value.strip())
        transient_timestamp_error = bool(re.search(
            r"A timestamp was expected but was not found\.|"
            r"(?:timestamp|time stamp) service is (?:not available|unavailable)|"
            r"(?:timestamp|time stamp)[^\n]*(?:timed out|network connection was lost|could not connect)",
            diagnostic, re.IGNORECASE))
        if not transient_timestamp_error or attempt > len(delays):
            raise RuntimeError(f"codesign failed ({result.returncode}) after {attempt} attempt(s): {diagnostic}")
        delay = delays[attempt - 1]
        print(f"Transient Apple timestamp error while signing {command[-1]}; "
              f"retrying in {delay}s ({attempt}/{len(delays) + 1})", flush=True)
        time.sleep(delay)


def signing_layers(targets):
    # CI-PERF-08: targets that do not contain one another can request Apple RFC 3161
    # timestamps concurrently, while outer bundles wait for every nested target inside them.
    remaining = set(targets)
    layers = []
    while remaining:
        innermost = sorted(
            (candidate for candidate in remaining
             if not any(other != candidate and candidate in other.parents for other in remaining)),
            key=str,
        )
        if not innermost:
            raise RuntimeError("Cyclic bundle hierarchy in signing targets")
        layers.append(innermost)
        remaining.difference_update(innermost)
    return layers


def sign_app(args, max_workers=8):
    app = args.app.resolve()
    if app.suffix != ".app" or not (app / "Contents/Info.plist").is_file():
        raise RuntimeError("--app must be a deployed macOS .app bundle")
    signer = args.identity or identity(args.team_id, args.keychain)
    info_path = app / "Contents/Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    info.setdefault("NSAppleEventsUsageDescription", "Orbis opens agents in Terminal.")
    info.setdefault("NSDesktopFolderUsageDescription", "Orbis accesses files in your Desktop folder for workspaces and MCP tools.")
    info.setdefault("NSDownloadsFolderUsageDescription", "Orbis accesses files in your Downloads folder for workspaces and MCP tools.")
    info.setdefault("NSDocumentsFolderUsageDescription", "Orbis accesses files in your Documents folder for workspaces and MCP tools.")
    info.setdefault("NSRemovableVolumesUsageDescription", "Orbis accesses files on external drives for workspaces and MCP tools.")
    info_path.write_bytes(plistlib.dumps(info))
    targets = signing_targets(app)
    node = app / "Contents/Resources/runtime/node/node"
    if node not in targets:
        raise RuntimeError("Bundled Node executable is missing")
    entitlements = ROOT / "packages/windows-host/macos"
    layers = signing_layers(targets)
    print(f"Signing {len(targets)} code objects across {len(layers)} layer(s) for {args.team_id}", flush=True)

    def sign_one(target):
        command = ["codesign", "--force", "--sign", signer, "--timestamp", "--options", "runtime"]
        if args.keychain:
            command += ["--keychain", args.keychain]
        if target == node:
            command += ["--entitlements", entitlements / "node.entitlements"]
        elif target == app:
            command += ["--entitlements", entitlements / "host.entitlements"]
        try:
            run_codesign([*command, target])
        except RuntimeError as error:
            raise RuntimeError(f"Failed to sign {target}: {error}") from error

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

    def verify_one(target):
        verify_identity(target, args.team_id, runtime=True)
        ent = run(["codesign", "--display", "--entitlements", "-", "--xml", target]).stdout
        if ent.strip() and plistlib.loads(ent.encode()).get("com.apple.security.get-task-allow"):
            raise RuntimeError(f"Debugging entitlement is present: {target}")

    workers = max(1, min(max_workers, len(targets)))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [executor.submit(verify_one, target) for target in targets]
        for future in as_completed(futures):
            future.result()

    save(args.report, dict(status="signed-and-verified", teamId=args.team_id,
                           identity=signer, app=str(app),
                           targets=[str(path.relative_to(app)) for path in targets]))


def notarize_dmg(args):
    dmg = args.dmg.resolve()
    if dmg.suffix != ".dmg" or not dmg.is_file():
        raise RuntimeError("--dmg must be an existing disk image")
    auth = ["--keychain-profile", args.profile]
    if args.keychain:
        auth += ["--keychain", args.keychain]
    report = dict(dmg=str(dmg), teamId=args.team_id, status="preflight")
    if args.submission_id:
        # A pending submission refers to already signed bytes; never re-sign it.
        submission_id = args.submission_id
    else:
        signer = args.identity or identity(args.team_id, args.keychain)
        command = ["codesign", "--force", "--sign", signer, "--timestamp"]
        if args.keychain:
            command += ["--keychain", args.keychain]
        run_codesign([*command, dmg])
        submission_id = None
    run(["codesign", "--verify", "--strict", dmg])
    verify_identity(dmg, args.team_id)
    # Retain the signed input digest so a resumed wait cannot staple another file.
    digest = file_hash(dmg)
    if args.submission_id:
        previous = json.loads(args.report.read_text())
        if previous.get("submission", {}).get("id") != args.submission_id or previous.get("submittedSha256") != digest:
            raise RuntimeError("Submission ID or DMG hash differs from the saved report")
        report = previous
    report["submittedSha256"] = digest

    def request(command):
        result = run(["xcrun", "notarytool", *command, *auth, "--output-format", "json"], check=False)
        try:
            # notarytool writes its JSON timeout diagnostic to stderr.
            response = json.loads(result.stdout.strip() or result.stderr)
        except ValueError:
            report.update(status="request-error", error=result.stderr, response=result.stdout)
            save(args.report, report)
            raise RuntimeError("Notary service did not return JSON; see the saved report") from None
        if command[0] == "wait":
            response.setdefault("id", command[1])
            if not response.get("status"):
                report["waitDiagnostic"] = response
                info = run(["xcrun", "notarytool", "info", command[1], *auth,
                            "--output-format", "json"], check=False)
                try:
                    state = json.loads(info.stdout)
                    if state.get("status"):
                        response = state
                except ValueError:
                    pass  # Retain the submission ID if the status query also failed.
        report.pop("error", None)
        report.pop("response", None)
        report.update(submission=response, status=response.get("status", "unknown"))
        save(args.report, report)
        return response

    if not submission_id:
        report["status"] = "submitting"
        save(args.report, report)
        submission = request(["submit", dmg])
        submission_id = submission.get("id")
        if not submission_id:
            raise RuntimeError("Notary service did not return a submission ID")
        print(f"Apple submission {submission_id}; waiting for notarization", flush=True)
    # Save the ID before polling, so interruption never requires a second upload.
    submission = request(["wait", submission_id, "--timeout", args.wait_timeout])
    if submission.get("status") != "Accepted":
        if submission.get("id") and submission.get("status") == "Invalid":
            log = run(["xcrun", "notarytool", "log", submission["id"], *auth], check=False)
            args.report.with_suffix(".apple-log.json").write_text(log.stdout or log.stderr)
        raise RuntimeError(f"Notarization is {report['status']}; see {args.report}. "
                           "Resume a pending submission with --submission-id.")
    run_stapler(["xcrun", "stapler", "staple", dmg], "staple", args.report, report)
    run_stapler(["xcrun", "stapler", "validate", dmg], "validate", args.report, report)
    run(["codesign", "--verify", "--strict", dmg])
    assessment = run(["spctl", "--assess", "--type", "open", "--context",
                      "context:primary-signature", "--verbose=2", dmg])
    report.update(status="notarized-stapled-and-assessed", sha256=file_hash(dmg),
                  gatekeeper=assessment.stderr.strip())
    save(args.report, report)


def file_hash(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("identity", "sign-app", "notarize-dmg"):
        command = commands.add_parser(name)
        command.add_argument("--team-id", required=True)
        command.add_argument("--keychain", type=Path)
        if name == "identity":
            continue
        command.add_argument("--identity")
        command.add_argument("--report", type=Path, required=True)
        if name == "sign-app":
            command.add_argument("--app", type=Path, required=True)
        else:
            command.add_argument("--dmg", type=Path, required=True)
            command.add_argument("--profile", required=True)
            command.add_argument("--wait-timeout", default="25m")
            command.add_argument("--submission-id")
    args = parser.parse_args()
    if args.command == "identity":
        print(identity(args.team_id, args.keychain))
    elif args.command == "sign-app":
        sign_app(args)
    else:
        notarize_dmg(args)


if __name__ == "__main__":
    main()
