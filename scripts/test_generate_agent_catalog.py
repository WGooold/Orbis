import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parent / "generate-agent-catalog.py"
SPEC = importlib.util.spec_from_file_location("generate_agent_catalog", SCRIPT_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class GenerateAgentCatalogTest(unittest.TestCase):
    def test_validates_source_and_preserves_wire_invariants(self) -> None:
        files, data = MOD.outputs()
        self.assertEqual(len(files), 4)
        self.assertEqual(
            data["orders"]["wireAgentKinds"],
            ["pi", "codex", "codexDesktop", "dsh", "claude", "dshDesktop", "hermes", "kimiCode", "kimiCodeDesktop", "openclaw", "opencode", "agy", "agyDesktop", "geminiWeb"],
        )
        self.assertEqual(
            data["orders"]["enablementOrder"][:5],
            ["codex", "codexDesktop", "claude", "dsh", "dshDesktop"],
        )
        self.assertEqual(
            data["orders"]["draftFamilyOrder"],
            ["codex", "claude", "dsh", "pi", "kimiCode", "openclaw", "hermes", "agy", "opencode", "geminiWeb"],
        )
        # ADR-0106: dsh badge is unified to "web" across Host, Android, and iOS while keeping wire label compatible.
        self.assertEqual(data["agents"]["dsh"]["variantBadge"], "web")
        self.assertEqual(data["agents"]["dsh"]["wireEnablementLabel"], "DeepSeek CLI")
        self.assertEqual(data["agents"]["dsh"]["hostDisplayLabel"], "DeepSeek Web")
        self.assertEqual(data["agents"]["codex"]["variantBadge"], "terminal")
        self.assertEqual(data["agents"]["kimiCode"]["variantBadge"], "web")
        self.assertEqual(data["agents"]["codexDesktop"]["variantBadge"], "desktop")
        self.assertEqual(data["agents"]["dshDesktop"]["variantBadge"], "desktop")
        self.assertEqual(data["agents"]["kimiCodeDesktop"]["variantBadge"], "desktop")
        self.assertEqual(data["agents"]["agy"]["variantBadge"], "terminal")
        self.assertEqual(data["agents"]["agyDesktop"]["variantBadge"], "desktop")
        self.assertEqual(data["agents"]["geminiWeb"]["variantBadge"], "web")

    def test_longest_prefix_precedes_shorter_prefix(self) -> None:
        _, data = MOD.outputs()
        _, prefix_rules = MOD.ordered_prefix_rules(data["agents"])
        prefixes = [pfx for pfx, _ in prefix_rules]
        self.assertLess(prefixes.index("kimi-code:desktop-"), prefixes.index("kimi-code:"))
        self.assertLess(prefixes.index("dsh-desktop:"), prefixes.index("dsh:"))

    def test_rejects_invalid_badge_asymmetric_twin_or_incomplete_family_order(self) -> None:
        raw = json.loads(MOD.SOURCE.read_text(encoding="utf-8"))
        raw["agents"]["dsh"]["variantBadge"] = "cli"
        with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8") as tmp:
            json.dump(raw, tmp)
            tmp.flush()
            with self.assertRaisesRegex(ValueError, "Invalid variantBadge"):
                MOD.load_and_validate(Path(tmp.name), l10n_path=None, repo_root=None)

        raw2 = json.loads(MOD.SOURCE.read_text(encoding="utf-8"))
        raw2["agents"]["codex"]["twinKind"] = "dshDesktop"
        with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8") as tmp2:
            json.dump(raw2, tmp2)
            tmp2.flush()
            with self.assertRaisesRegex(ValueError, "Symmetric twinKind"):
                MOD.load_and_validate(Path(tmp2.name), l10n_path=None, repo_root=None)

        raw3 = json.loads(MOD.SOURCE.read_text(encoding="utf-8"))
        raw3["orders"]["draftFamilyOrder"].pop()
        with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8") as tmp3:
            json.dump(raw3, tmp3)
            tmp3.flush()
            with self.assertRaisesRegex(ValueError, "draftFamilyOrder"):
                MOD.load_and_validate(Path(tmp3.name), l10n_path=None, repo_root=None)

        raw4 = json.loads(MOD.SOURCE.read_text(encoding="utf-8"))
        raw4["liveActivity"]["agentKinds"].pop()
        with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8") as tmp4:
            json.dump(raw4, tmp4)
            tmp4.flush()
            with self.assertRaisesRegex(ValueError, "cover all wireAgentKinds"):
                MOD.load_and_validate(Path(tmp4.name), l10n_path=None, repo_root=None)

    def test_rejects_missing_dial_or_close_effect_localizations(self) -> None:
        raw = json.loads(MOD.SOURCE.read_text(encoding="utf-8"))
        raw["dial"]["pinReleaseHints"]["confirmDisable"] = "未登记的松手文案"
        with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8") as tmp:
            json.dump(raw, tmp, ensure_ascii=False)
            tmp.flush()
            with self.assertRaisesRegex(ValueError, "Catalog string missing from localization/mobile.json"):
                MOD.load_and_validate(Path(tmp.name), l10n_path=MOD.MOBILE_L10N, repo_root=None)

        raw_hint = json.loads(MOD.SOURCE.read_text(encoding="utf-8"))
        raw_hint["dial"]["infoHints"]["未登记状态"] = "在电脑上的 Orbis 里填写连接配置。"
        with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8") as tmp2:
            json.dump(raw_hint, tmp2, ensure_ascii=False)
            tmp2.flush()
            with self.assertRaisesRegex(ValueError, "Catalog string missing from localization/mobile.json"):
                MOD.load_and_validate(Path(tmp2.name), l10n_path=MOD.MOBILE_L10N, repo_root=None)

    def test_renders_qml_mobile_helpers_cleanly(self) -> None:
        files, _ = MOD.outputs()
        qml = files[MOD.QML_OUT]
        kt = files[MOD.KT_OUT]
        swift = files[MOD.SWIFT_OUT]

        self.assertIn('var primaryTwinKinds = ["codex", "dsh", "agy"]', qml)
        self.assertIn('"kimiCode": ["kimiCode", "kimiCodeDesktop"]', qml)
        self.assertIn("function isPrimaryTwin(kind)", qml)
        self.assertIn("function kindsForHostProviderGroup(group)", qml)

        self.assertIn('"dsh" -> "DeepSeek Web"', kt)
        self.assertNotIn('wireLabel == "DeepSeek CLI"', kt)
        self.assertIn('fun botDisplayName(kind: String?): String', kt)

        self.assertIn('case "dsh": return "DeepSeek Web"', swift)
        self.assertNotIn('wireLabel == "DeepSeek CLI"', swift)
        self.assertIn('static func botDisplayName(for kind: String?) -> String', swift)


if __name__ == "__main__":
    unittest.main()
