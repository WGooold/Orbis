#!/usr/bin/env python3
"""Generate TypeScript, Qt/QML, Kotlin, and Swift Bot avatar catalogs and sync PNG assets from shared/bot-avatar-catalog.json. Use --check in CI."""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "shared/bot-avatar-catalog.json"
ASSETS_DIR = ROOT / "shared/bot-avatars"
ANIMATED_ASSETS_DIR = ROOT / "shared/bot-avatars-animated"
MOBILE_L10N = ROOT / "localization/mobile.json"

TS_OUT = ROOT / "packages/protocol/src/bot-avatar-catalog.ts"
QML_OUT = ROOT / "packages/windows-host/src/qml/BotAvatarCatalog.js"
KT_OUT = ROOT / "android/app/src/main/java/com/orbising/orbis/BotAvatarCatalog.kt"
SWIFT_OUT = ROOT / "ios/Orbis/Orbis/BotAvatarCatalog.swift"

DESKTOP_ASSETS_DIR = ROOT / "packages/windows-host/src/assets/bot-avatars"
ANDROID_DRAWABLE_DIR = ROOT / "android/app/src/main/res/drawable"
ANDROID_RAW_DIR = ROOT / "android/app/src/main/res/raw"
IOS_XCASSETS_DIR = ROOT / "ios/Orbis/Orbis/Assets.xcassets"

ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
ENTRY_ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
GIF_MAGICS = (b"GIF87a", b"GIF89a")


def unique_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON key: {key!r}")
        result[key] = value
    return result


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_pairs)


def validate_png(path: Path) -> None:
    if not path.is_file():
        raise ValueError(f"Missing canonical avatar PNG: {path}")
    if path.read_bytes()[:8] != PNG_MAGIC:
        raise ValueError(f"Invalid PNG header in {path}")


def validate_gif(path: Path) -> None:
    if not path.is_file():
        raise ValueError(f"Missing canonical animated avatar GIF: {path}")
    if path.read_bytes()[:6] not in GIF_MAGICS:
        raise ValueError(f"Invalid GIF header in {path}")


def validate_catalog(
    raw: Any,
    *,
    assets_dir: Path = ASSETS_DIR,
    mobile_l10n: dict[str, str] | None = None,
) -> tuple[str, dict[str, str], list[dict[str, str]]]:
    if not isinstance(raw, dict):
        raise ValueError("bot-avatar-catalog.json must be a JSON object")
    default_id = raw.get("defaultAvatarId")
    entry_icon = raw.get("entryIcon")
    avatars = raw.get("avatars")
    if not isinstance(default_id, str) or not default_id.strip():
        raise ValueError("defaultAvatarId must be a non-empty string")
    if not isinstance(entry_icon, dict):
        raise ValueError("entryIcon must be an object with id and file")
    entry_id = entry_icon.get("id")
    entry_file = entry_icon.get("file")
    if not isinstance(entry_id, str) or not ENTRY_ID_RE.match(entry_id):
        raise ValueError(f"Invalid entryIcon.id: {entry_id!r}")
    if not isinstance(entry_file, str) or not entry_file.endswith(".png") or "/" in entry_file or "\\" in entry_file:
        raise ValueError(f"entryIcon.file must be a flat .png file name, got {entry_file!r}")
    validate_png(assets_dir / entry_file)

    if not isinstance(avatars, list) or not avatars:
        raise ValueError("avatars must be a non-empty array")

    seen_ids: set[str] = set()
    seen_labels: set[str] = set()
    entries: list[dict[str, str]] = []
    for idx, item in enumerate(avatars):
        if not isinstance(item, dict):
            raise ValueError(f"avatars[{idx}] must be an object")
        avatar_id = item.get("id")
        label = item.get("label")
        en_label = item.get("enLabel")
        file_name = item.get("file")

        if not isinstance(avatar_id, str) or not ID_RE.match(avatar_id):
            raise ValueError(f"Invalid avatar id at index {idx}: {avatar_id!r}")
        if avatar_id in seen_ids:
            raise ValueError(f"Duplicate avatar id: {avatar_id!r}")
        seen_ids.add(avatar_id)

        if not isinstance(label, str) or not label.strip():
            raise ValueError(f"Avatar {avatar_id!r} must have a non-empty label")
        if label in seen_labels:
            raise ValueError(f"Duplicate avatar label: {label!r}")
        seen_labels.add(label)

        if not isinstance(en_label, str) or not en_label.strip():
            raise ValueError(f"Avatar {avatar_id!r} must have a non-empty enLabel")

        if not isinstance(file_name, str) or not file_name.endswith(".png") or "/" in file_name or "\\" in file_name:
            raise ValueError(f"Avatar {avatar_id!r} must specify a flat .png file name, got {file_name!r}")

        validate_png(assets_dir / file_name)

        if mobile_l10n is not None:
            if label not in mobile_l10n:
                raise ValueError(
                    f"Missing localization/mobile.json entry for avatar label {label!r} (expected {en_label!r})"
                )
            if mobile_l10n[label] != en_label:
                raise ValueError(
                    f"Mismatched localization/mobile.json entry for {label!r}: "
                    f"got {mobile_l10n[label]!r}, expected {en_label!r}"
                )

        entries.append(
            {
                "id": avatar_id,
                "label": label,
                "enLabel": en_label,
                "file": file_name,
            }
        )

    if default_id not in seen_ids:
        raise ValueError(f"defaultAvatarId {default_id!r} is not in avatars")

    return default_id, {"id": entry_id, "file": entry_file}, entries


def js_str(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def render_ts(default_id: str, entry_icon: dict[str, str], entries: list[dict[str, str]]) -> str:
    ids = ", ".join(js_str(e["id"]) for e in entries)
    lines = [
        "// Generated by scripts/generate-bot-avatar-catalog.py. Edit shared/bot-avatar-catalog.json.",
        "",
        f"export const ORBIS_DEFAULT_BOT_AVATAR_ID = {js_str(default_id)} as const;",
        f"export const ORBIS_BOT_ENTRY_ICON_ID = {js_str(entry_icon['id'])} as const;",
        f"export const ORBIS_BOT_AVATAR_IDS = [{ids}] as const;",
        "export type OrbisBotAvatarId = (typeof ORBIS_BOT_AVATAR_IDS)[number];",
        "",
        "export interface OrbisBotAvatarSpec {",
        "  readonly id: OrbisBotAvatarId;",
        "  readonly label: string;",
        "  readonly enLabel: string;",
        "}",
        "",
        "export const ORBIS_BOT_AVATAR_CATALOG: readonly OrbisBotAvatarSpec[] = [",
    ]
    for e in entries:
        lines.append(
            f"  {{ id: {js_str(e['id'])}, label: {js_str(e['label'])}, enLabel: {js_str(e['enLabel'])} }},"
        )
    lines.extend(
        [
            "] as const;",
            "",
            "const VALID_BOT_AVATAR_ID_SET: ReadonlySet<string> = new Set(ORBIS_BOT_AVATAR_IDS);",
            "",
            "export function resolveOrbisBotAvatarId(raw?: string | null): OrbisBotAvatarId {",
            "  const trimmed = typeof raw === \"string\" ? raw.trim() : \"\";",
            "  return VALID_BOT_AVATAR_ID_SET.has(trimmed)",
            "    ? (trimmed as OrbisBotAvatarId)",
            "    : ORBIS_DEFAULT_BOT_AVATAR_ID;",
            "}",
            "",
        ]
    )
    return "\n".join(lines)


def render_qml(default_id: str, entry_icon: dict[str, str], entries: list[dict[str, str]]) -> str:
    ids = ", ".join(js_str(e["id"]) for e in entries)
    lines = [
        ".pragma library",
        "// Generated by scripts/generate-bot-avatar-catalog.py. Edit shared/bot-avatar-catalog.json.",
        "",
        f"var defaultAvatarId = {js_str(default_id)};",
        f'var entryIconUrl = "qrc:/bot-avatars/{entry_icon["file"]}";',
        f'var entryAnimatedUrl = "qrc:/bot-avatars/{Path(entry_icon["file"]).stem}.gif";',
        f"var validIds = [{ids}];",
        "var catalog = [",
    ]
    for i, e in enumerate(entries):
        comma = "," if i < len(entries) - 1 else ""
        lines.append(f"    {{ id: {js_str(e['id'])}, label: {js_str(e['label'])} }}{comma}")
    lines.extend(
        [
            "];",
            "",
            "function resolveId(raw) {",
            "    return validIds.indexOf(raw) >= 0 ? raw : defaultAvatarId;",
            "}",
            "",
            "function resourceUrl(raw) {",
            '    return "qrc:/bot-avatars/" + resolveId(raw) + ".png";',
            "}",
            "",
            "function animatedResourceUrl(raw) {",
            '    return "qrc:/bot-avatars/" + resolveId(raw) + ".gif";',
            "}",
            "",
        ]
    )
    return "\n".join(lines)


def render_kotlin(default_id: str, entries: list[dict[str, str]]) -> str:
    lines = [
        "// Generated by scripts/generate-bot-avatar-catalog.py. Edit shared/bot-avatar-catalog.json.",
        "package com.orbising.orbis",
        "",
        f"internal const val ORBIS_DEFAULT_BOT_AVATAR_ID: String = {js_str(default_id)}",
        "internal val ORBIS_BOT_ENTRY_ICON_RES: Int = R.drawable.bot_entry_icon",
        "internal val ORBIS_BOT_ENTRY_ANIMATED_RES: Int = R.raw.bot_entry_icon",
        "",
        "internal val ORBIS_BOT_AVATAR_CATALOG: List<Pair<String, String>> = listOf(",
    ]
    for e in entries:
        lines.append(f"    {js_str(e['id'])} to {js_str(e['label'])},")
    lines.extend(
        [
            ")",
            "",
            "internal fun resolvedBotAvatarId(raw: String?): String =",
            "    if (raw != null && ORBIS_BOT_AVATAR_CATALOG.any { it.first == raw }) raw else ORBIS_DEFAULT_BOT_AVATAR_ID",
            "",
            "internal fun botAvatarDrawableRes(avatarId: String?): Int = when (resolvedBotAvatarId(avatarId)) {",
        ]
    )
    for e in entries:
        if e["id"] == default_id:
            continue
        lines.append(f"    {js_str(e['id'])} -> R.drawable.bot_avatar_{e['id']}")
    lines.extend(
        [
            f"    else -> R.drawable.bot_avatar_{default_id}",
            "}",
            "",
            "internal fun botAvatarAnimatedRawRes(avatarId: String?): Int = when (resolvedBotAvatarId(avatarId)) {",
        ]
    )
    for e in entries:
        if e["id"] == default_id:
            continue
        lines.append(f"    {js_str(e['id'])} -> R.raw.bot_avatar_{e['id']}")
    lines.extend(
        [
            f"    else -> R.raw.bot_avatar_{default_id}",
            "}",
            "",
        ]
    )
    return "\n".join(lines)


def render_swift(default_id: str, entries: list[dict[str, str]]) -> str:
    lines = [
        "// Generated by scripts/generate-bot-avatar-catalog.py. Edit shared/bot-avatar-catalog.json.",
        "import Foundation",
        "",
        f"let orbisDefaultBotAvatarId: String = {js_str(default_id)}",
        'let orbisBotEntryIconAssetName: String = "bot_entry_icon"',
        'let orbisBotEntryIconAnimatedAssetName: String = "bot_entry_icon_animated"',
        "",
        "let orbisBotAvatarCatalog: [(id: String, label: String)] = [",
    ]
    for e in entries:
        lines.append(f"    ({js_str(e['id'])}, {js_str(e['label'])}),")
    lines.extend(
        [
            "]",
            "",
            "func resolvedBotAvatarId(_ raw: String?) -> String {",
            "    guard let raw, orbisBotAvatarCatalog.contains(where: { $0.id == raw }) else { return orbisDefaultBotAvatarId }",
            "    return raw",
            "}",
            "",
            "func botAvatarAssetName(_ raw: String?) -> String {",
            '    "bot_avatar_\\(resolvedBotAvatarId(raw))"',
            "}",
            "",
            "func botAvatarAnimatedAssetName(_ raw: String?) -> String {",
            '    "bot_avatar_\\(resolvedBotAvatarId(raw))_animated"',
            "}",
            "",
        ]
    )
    return "\n".join(lines)


def render_ios_contents_json(filename: str) -> str:
    payload = {
        "images": [
            {
                "filename": filename,
                "idiom": "universal",
            }
        ],
        "info": {
            "author": "xcode",
            "version": 1,
        },
    }
    return json.dumps(payload, indent=2) + "\n"


def render_ios_dataset_contents_json(filename: str) -> str:
    payload = {
        "data": [
            {
                "filename": filename,
                "idiom": "universal",
                "universal-type-identifier": "com.compuserve.gif",
            }
        ],
        "info": {
            "author": "xcode",
            "version": 1,
        },
    }
    return json.dumps(payload, indent=2) + "\n"


def sync_or_check(
    *,
    source: Path = SOURCE,
    assets_dir: Path = ASSETS_DIR,
    animated_assets_dir: Path | None = ANIMATED_ASSETS_DIR,
    mobile_l10n_path: Path | None = MOBILE_L10N,
    ts_out: Path = TS_OUT,
    qml_out: Path = QML_OUT,
    kt_out: Path = KT_OUT,
    swift_out: Path = SWIFT_OUT,
    desktop_assets_dir: Path = DESKTOP_ASSETS_DIR,
    android_drawable_dir: Path = ANDROID_DRAWABLE_DIR,
    android_raw_dir: Path | None = ANDROID_RAW_DIR,
    ios_xcassets_dir: Path = IOS_XCASSETS_DIR,
    check: bool = False,
) -> None:
    mobile_l10n = load_json(mobile_l10n_path) if mobile_l10n_path is not None else None
    default_id, entry_icon, entries = validate_catalog(
        load_json(source),
        assets_dir=assets_dir,
        mobile_l10n=mobile_l10n,
    )

    text_outputs: dict[Path, str] = {
        ts_out: render_ts(default_id, entry_icon, entries),
        qml_out: render_qml(default_id, entry_icon, entries),
        kt_out: render_kotlin(default_id, entries),
        swift_out: render_swift(default_id, entries),
    }

    binary_outputs: dict[Path, bytes] = {}
    entry_png_bytes = (assets_dir / entry_icon["file"]).read_bytes()
    binary_outputs[desktop_assets_dir / entry_icon["file"]] = entry_png_bytes
    binary_outputs[android_drawable_dir / "bot_entry_icon.png"] = entry_png_bytes
    entry_imageset_dir = ios_xcassets_dir / "bot_entry_icon.imageset"
    binary_outputs[entry_imageset_dir / "bot_entry_icon.png"] = entry_png_bytes
    text_outputs[entry_imageset_dir / "Contents.json"] = render_ios_contents_json("bot_entry_icon.png")

    for e in entries:
        avatar_id = e["id"]
        png_bytes = (assets_dir / e["file"]).read_bytes()
        binary_outputs[desktop_assets_dir / f"{avatar_id}.png"] = png_bytes
        binary_outputs[android_drawable_dir / f"bot_avatar_{avatar_id}.png"] = png_bytes
        imageset_dir = ios_xcassets_dir / f"bot_avatar_{avatar_id}.imageset"
        binary_outputs[imageset_dir / f"bot_avatar_{avatar_id}.png"] = png_bytes
        text_outputs[imageset_dir / "Contents.json"] = render_ios_contents_json(f"bot_avatar_{avatar_id}.png")

    if animated_assets_dir is not None and animated_assets_dir.is_dir():
        entry_gif_name = f"{Path(entry_icon['file']).stem}.gif"
        entry_gif_path = animated_assets_dir / entry_gif_name
        validate_gif(entry_gif_path)
        entry_gif_bytes = entry_gif_path.read_bytes()
        binary_outputs[desktop_assets_dir / entry_gif_name] = entry_gif_bytes
        if android_raw_dir is not None:
            binary_outputs[android_raw_dir / "bot_entry_icon.gif"] = entry_gif_bytes
        entry_dataset_dir = ios_xcassets_dir / "bot_entry_icon_animated.dataset"
        binary_outputs[entry_dataset_dir / "bot_entry_icon.gif"] = entry_gif_bytes
        text_outputs[entry_dataset_dir / "Contents.json"] = render_ios_dataset_contents_json("bot_entry_icon.gif")

        for e in entries:
            avatar_id = e["id"]
            gif_path = animated_assets_dir / f"{avatar_id}.gif"
            validate_gif(gif_path)
            gif_bytes = gif_path.read_bytes()
            binary_outputs[desktop_assets_dir / f"{avatar_id}.gif"] = gif_bytes
            if android_raw_dir is not None:
                binary_outputs[android_raw_dir / f"bot_avatar_{avatar_id}.gif"] = gif_bytes
            dataset_dir = ios_xcassets_dir / f"bot_avatar_{avatar_id}_animated.dataset"
            binary_outputs[dataset_dir / f"bot_avatar_{avatar_id}.gif"] = gif_bytes
            text_outputs[dataset_dir / "Contents.json"] = render_ios_dataset_contents_json(f"bot_avatar_{avatar_id}.gif")

    for path, content in text_outputs.items():
        if check:
            if not path.is_file() or path.read_text(encoding="utf-8") != content:
                raise SystemExit(
                    f"Outdated generated bot avatar file: {path} (run python3 scripts/generate-bot-avatar-catalog.py)"
                )
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")

    for path, raw_bytes in binary_outputs.items():
        if check:
            if not path.is_file() or path.read_bytes() != raw_bytes:
                raise SystemExit(
                    f"Outdated synced bot avatar asset: {path} (run python3 scripts/generate-bot-avatar-catalog.py)"
                )
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw_bytes)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate cross-platform Bot avatar catalogs and sync PNG assets.")
    parser.add_argument("--check", action="store_true", help="Fail if any generated file or synced asset is outdated.")
    args = parser.parse_args()
    sync_or_check(check=args.check)


if __name__ == "__main__":
    main()
