from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


def load_module():
    script_path = Path(__file__).resolve().parent / "generate-bot-avatar-catalog.py"
    spec = importlib.util.spec_from_file_location("generate_bot_avatar_catalog", script_path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class GenerateBotAvatarCatalogTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = load_module()
        self.png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32

    def _write_fixture(self, root: Path, catalog: dict, l10n: dict | None = None) -> dict[str, Path]:
        source = root / "shared/bot-avatar-catalog.json"
        assets_dir = root / "shared/bot-avatars"
        l10n_path = root / "localization/mobile.json"
        source.parent.mkdir(parents=True, exist_ok=True)
        assets_dir.mkdir(parents=True, exist_ok=True)
        l10n_path.parent.mkdir(parents=True, exist_ok=True)
        source.write_text(json.dumps(catalog, ensure_ascii=False, indent=2), encoding="utf-8")
        if isinstance(catalog.get("entryIcon"), dict) and isinstance(catalog["entryIcon"].get("file"), str):
            (assets_dir / catalog["entryIcon"]["file"]).write_bytes(self.png_bytes)
        for item in catalog.get("avatars", []):
            if isinstance(item, dict) and isinstance(item.get("file"), str):
                (assets_dir / item["file"]).write_bytes(self.png_bytes)
        l10n_data = l10n if l10n is not None else {
            item["label"]: item["enLabel"]
            for item in catalog.get("avatars", [])
            if isinstance(item, dict) and "label" in item and "enLabel" in item
        }
        l10n_path.write_text(json.dumps(l10n_data, ensure_ascii=False, indent=2), encoding="utf-8")
        return {
            "source": source,
            "assets_dir": assets_dir,
            "mobile_l10n_path": l10n_path,
            "ts_out": root / "packages/protocol/src/bot-avatar-catalog.ts",
            "qml_out": root / "packages/windows-host/src/qml/BotAvatarCatalog.js",
            "kt_out": root / "android/BotAvatarCatalog.kt",
            "swift_out": root / "ios/BotAvatarCatalog.swift",
            "desktop_assets_dir": root / "desktop/bot-avatars",
            "android_drawable_dir": root / "android/drawable",
            "ios_xcassets_dir": root / "ios/Assets.xcassets",
        }

    def test_generate_and_check_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            paths = self._write_fixture(
                Path(tmp),
                {
                    "defaultAvatarId": "mochi",
                    "entryIcon": {"id": "bot-icon", "file": "bot-icon.png"},
                    "avatars": [
                        {"id": "mochi", "label": "米洛", "enLabel": "Milo", "file": "mochi.png"},
                        {"id": "pixel", "label": "诺克", "enLabel": "Nox", "file": "pixel.png"},
                    ],
                },
            )
            self.mod.sync_or_check(**paths, check=False)
            self.mod.sync_or_check(**paths, check=True)
            self.assertIn("ORBIS_BOT_ENTRY_ICON_ID", paths["ts_out"].read_text(encoding="utf-8"))
            self.assertIn("qrc:/bot-avatars/bot-icon.png", paths["qml_out"].read_text(encoding="utf-8"))
            self.assertIn("R.drawable.bot_entry_icon", paths["kt_out"].read_text(encoding="utf-8"))
            self.assertIn("orbisBotEntryIconAssetName", paths["swift_out"].read_text(encoding="utf-8"))
            self.assertEqual((paths["desktop_assets_dir"] / "bot-icon.png").read_bytes(), self.png_bytes)
            self.assertEqual((paths["android_drawable_dir"] / "bot_entry_icon.png").read_bytes(), self.png_bytes)
            self.assertEqual(
                (paths["ios_xcassets_dir"] / "bot_entry_icon.imageset/bot_entry_icon.png").read_bytes(),
                self.png_bytes,
            )

    def test_check_detects_drifted_asset(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            paths = self._write_fixture(
                Path(tmp),
                {
                    "defaultAvatarId": "mochi",
                    "entryIcon": {"id": "bot-icon", "file": "bot-icon.png"},
                    "avatars": [
                        {"id": "mochi", "label": "米洛", "enLabel": "Milo", "file": "mochi.png"},
                    ],
                },
            )
            self.mod.sync_or_check(**paths, check=False)
            (paths["android_drawable_dir"] / "bot_avatar_mochi.png").write_bytes(b"corrupted")
            with self.assertRaises(SystemExit):
                self.mod.sync_or_check(**paths, check=True)

    def test_rejects_missing_localization(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            paths = self._write_fixture(
                Path(tmp),
                {
                    "defaultAvatarId": "mochi",
                    "entryIcon": {"id": "bot-icon", "file": "bot-icon.png"},
                    "avatars": [
                        {"id": "mochi", "label": "米洛", "enLabel": "Milo", "file": "mochi.png"},
                    ],
                },
                l10n={},
            )
            with self.assertRaises(ValueError):
                self.mod.sync_or_check(**paths, check=False)

    def test_rejects_unknown_default_id(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            paths = self._write_fixture(
                Path(tmp),
                {
                    "defaultAvatarId": "ghost",
                    "entryIcon": {"id": "bot-icon", "file": "bot-icon.png"},
                    "avatars": [
                        {"id": "mochi", "label": "米洛", "enLabel": "Milo", "file": "mochi.png"},
                    ],
                },
            )
            with self.assertRaises(ValueError):
                self.mod.sync_or_check(**paths, check=False)


if __name__ == "__main__":
    unittest.main()
