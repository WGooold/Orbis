#!/usr/bin/env python3
import importlib.util
from pathlib import Path
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parent / "macos-dev-sign.py"
SPEC = importlib.util.spec_from_file_location("macos_dev_sign", SCRIPT)
DEV_SIGN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DEV_SIGN)

CERT_A = ("A" * 40, "Apple Development: dev@example.com (TEAM1)")
CERT_B = ("B" * 40, "Apple Development: other@example.com (TEAM2)")
CERT_REL = ("C" * 40, "Developer ID Application: Example Corp (TEAM1)")


class ResolveIdentityTests(unittest.TestCase):
    def test_prefers_pinned_file_over_auto_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            pin = Path(tmp) / "dev-sign-identity"
            DEV_SIGN.write_pin_file(CERT_B[0], CERT_B[1], pin)
            resolved = DEV_SIGN.resolve_identity(pin_file=pin, identities=[CERT_A, CERT_B])
            self.assertEqual(resolved, CERT_B)

    def test_env_overrides_pin_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            pin = Path(tmp) / "dev-sign-identity"
            DEV_SIGN.write_pin_file(CERT_B[0], CERT_B[1], pin)
            resolved = DEV_SIGN.resolve_identity(
                env_value=CERT_A[0], pin_file=pin, identities=[CERT_A, CERT_B]
            )
            self.assertEqual(resolved, CERT_A)

    def test_rejects_adhoc_identity(self):
        with self.assertRaisesRegex(RuntimeError, "Ad-hoc signing"):
            DEV_SIGN.resolve_identity(explicit="-", identities=[CERT_A])

    def test_auto_selects_sole_apple_development_cert(self):
        with tempfile.TemporaryDirectory() as tmp:
            pin = Path(tmp) / "missing"
            resolved = DEV_SIGN.resolve_identity(pin_file=pin, identities=[CERT_A, CERT_REL])
            self.assertEqual(resolved, CERT_A)

    def test_errors_when_multiple_dev_certs_and_none_pinned(self):
        with tempfile.TemporaryDirectory() as tmp:
            pin = Path(tmp) / "missing"
            with self.assertRaisesRegex(RuntimeError, "Multiple valid signing identities"):
                DEV_SIGN.resolve_identity(pin_file=pin, identities=[CERT_A, CERT_B])

    def test_errors_when_pinned_cert_missing_from_keychain(self):
        with tempfile.TemporaryDirectory() as tmp:
            pin = Path(tmp) / "dev-sign-identity"
            DEV_SIGN.write_pin_file(CERT_B[0], CERT_B[1], pin)
            with self.assertRaisesRegex(RuntimeError, "not installed or not valid"):
                DEV_SIGN.resolve_identity(pin_file=pin, identities=[CERT_A])


if __name__ == "__main__":
    unittest.main()
