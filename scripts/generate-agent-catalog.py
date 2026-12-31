#!/usr/bin/env python3
"""Generate TypeScript, Qt/QML, Kotlin, and Swift Agent catalogs from shared/agent-catalog.json. Use --check in CI."""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "shared/agent-catalog.json"
MOBILE_L10N = ROOT / "localization/mobile.json"
TS_OUT = ROOT / "packages/protocol/src/agent-catalog.ts"
QML_OUT = ROOT / "packages/windows-host/src/qml/AgentCatalog.js"
KT_OUT = ROOT / "android/app/src/main/java/com/orbising/orbis/AgentCatalog.kt"
SWIFT_OUT = ROOT / "ios/Orbis/Orbis/AgentCatalog.swift"

HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
VALID_BADGES = {None, "terminal", "web", "desktop"}
VALID_TINT_MODES = {"accent", "original", "preserve"}


def unique_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON key: {key!r}")
        result[key] = value
    return result


def js_str(value: str | None) -> str:
    return "null" if value is None else json.dumps(value, ensure_ascii=False)


def kt_str(value: str | None) -> str:
    if value is None:
        return "null"
    return json.dumps(value, ensure_ascii=False).replace("$", r"\$")


def swift_str(value: str | None) -> str:
    return "nil" if value is None else json.dumps(value, ensure_ascii=False)


def hex_to_uint24(hex_color: str) -> str:
    return "0x" + hex_color[1:].upper()


def hex_to_kt_argb(hex_color: str) -> str:
    return "0xFF" + hex_color[1:].upper()


def load_and_validate(
    source_path: Path = SOURCE,
    l10n_path: Path | None = MOBILE_L10N,
    repo_root: Path | None = ROOT,
) -> dict[str, Any]:
    data = json.loads(source_path.read_text(encoding="utf-8"), object_pairs_hook=unique_pairs)
    if data.get("version") != 1:
        raise ValueError(f"Unsupported catalog version: {data.get('version')!r}")

    brands: dict[str, dict[str, Any]] = data["brands"]
    agents: dict[str, dict[str, Any]] = data["agents"]
    orders: dict[str, list[str]] = data["orders"]
    families: dict[str, list[str]] = data["families"]
    dial: dict[str, Any] = data["dial"]
    runtime_close: dict[str, Any] = data["runtimeClose"]
    live_activity: dict[str, list[str]] = data["liveActivity"]
    ext: dict[str, Any] = data["extensionTargets"]
    pflow: dict[str, Any] = data["providerFlow"]

    if not brands or not agents:
        raise ValueError("brands and agents must be non-empty")

    enum_names: set[str] = set()
    for brand_id, brand in brands.items():
        if brand["enumName"] in enum_names:
            raise ValueError(f"Duplicate brand enumName: {brand['enumName']!r}")
        enum_names.add(brand["enumName"])
        for color_key in ("lightHex", "darkHex"):
            if not HEX_RE.match(brand[color_key]):
                raise ValueError(f"Invalid {color_key} for brand {brand_id!r}: {brand[color_key]!r}")
        if brand["androidTintMode"] not in VALID_TINT_MODES:
            raise ValueError(f"Invalid androidTintMode for {brand_id!r}: {brand['androidTintMode']!r}")
        if repo_root is not None:
            drawable_dir = repo_root / "android/app/src/main/res/drawable"
            if drawable_dir.is_dir():
                for d_key in ("androidDrawable", "androidDarkDrawable"):
                    d_name = brand.get(d_key)
                    if d_name and not (drawable_dir / f"{d_name}.xml").is_file():
                        raise ValueError(f"Missing Android drawable for {brand_id!r}: {d_name}.xml")
            ios_assets_dir = repo_root / "ios/Orbis/Orbis/Assets.xcassets"
            if ios_assets_dir.is_dir():
                for a_key in ("iosAsset", "iosDarkAsset"):
                    a_name = brand.get(a_key)
                    if a_name and not (ios_assets_dir / f"{a_name}.imageset").is_dir():
                        raise ValueError(f"Missing iOS imageset for {brand_id!r}: {a_name}.imageset")

    agent_keys = list(agents.keys())
    wire_kinds = orders["wireAgentKinds"]
    if len(set(wire_kinds)) != len(wire_kinds) or set(wire_kinds) != set(agent_keys):
        raise ValueError("orders.wireAgentKinds must contain each agent exactly once")

    for order_name in ("enablementOrder", "draftFallbackOrder", "drawerFilterOrder"):
        seq = orders[order_name]
        if len(set(seq)) != len(seq) or set(seq) != set(wire_kinds):
            raise ValueError(f"orders.{order_name} must be an exact permutation of wireAgentKinds")

    dial_groups = orders["dialProviderGroups"]
    if len(set(dial_groups)) != len(dial_groups) or not set(dial_groups).issubset(set(wire_kinds)):
        raise ValueError("orders.dialProviderGroups must be unique valid agent kinds")

    seen_prefixes: set[str] = set()
    seen_exact: set[str] = set()
    for kind, spec in agents.items():
        if spec["brand"] not in brands:
            raise ValueError(f"Unknown brand {spec['brand']!r} on agent {kind!r}")
        if spec["family"] not in agents:
            raise ValueError(f"Unknown family {spec['family']!r} on agent {kind!r}")
        if spec["twinKind"] is not None:
            twin = spec["twinKind"]
            if twin not in agents or agents[twin]["twinKind"] != kind:
                raise ValueError(f"Symmetric twinKind required for {kind!r} <-> {twin!r}")
        if spec["variantBadge"] not in VALID_BADGES:
            raise ValueError(f"Invalid variantBadge on {kind!r}: {spec['variantBadge']!r}")
        if spec["dialProviderGroup"] is not None and spec["dialProviderGroup"] not in dial_groups:
            raise ValueError(f"dialProviderGroup {spec['dialProviderGroup']!r} on {kind!r} not in dialProviderGroups")
        if spec["usesSharedRemoteView"] and not spec["viewOnlyClose"]:
            raise ValueError(f"Shared-view agent {kind!r} must have viewOnlyClose=true")
        for ex in spec["runtimeIdExactOrColon"]:
            if ex in seen_exact:
                raise ValueError(f"Duplicate runtimeIdExactOrColon {ex!r}")
            seen_exact.add(ex)
        for pfx in spec["runtimeIdPrefixes"]:
            if not pfx.endswith((":", "-")):
                raise ValueError(f"runtimeIdPrefix {pfx!r} on {kind!r} must end with ':' or '-'")
            if pfx in seen_prefixes:
                raise ValueError(f"Duplicate runtimeIdPrefix {pfx!r}")
            seen_prefixes.add(pfx)

    unique_families = {spec["family"] for spec in agents.values()}
    draft_family_order = orders["draftFamilyOrder"]
    if len(set(draft_family_order)) != len(draft_family_order) or set(draft_family_order) != unique_families:
        raise ValueError("orders.draftFamilyOrder must contain each unique agent family exactly once")

    for fam, members in families.items():
        if fam not in agents or members[0] != fam:
            raise ValueError(f"Invalid family definition for {fam!r}: {members!r}")
        for m in members:
            if m not in agents or agents[m]["family"] != fam:
                raise ValueError(f"Family member {m!r} does not declare family={fam!r}")
    for kind, spec in agents.items():
        fam = spec["family"]
        if fam != kind and kind not in families.get(fam, []):
            raise ValueError(f"Agent {kind!r} has family {fam!r} but is missing from families[{fam!r}]")

    v1_la = live_activity["v1WireAgentKinds"]
    all_la = live_activity["agentKinds"]
    if len(set(v1_la)) != len(v1_la) or not set(v1_la).issubset(set(wire_kinds)):
        raise ValueError("Invalid liveActivity.v1WireAgentKinds")
    if all_la[: len(v1_la)] != v1_la or len(set(all_la)) != len(all_la) or set(all_la) != set(wire_kinds):
        raise ValueError("liveActivity.agentKinds must extend v1WireAgentKinds to cover all wireAgentKinds")

    ext_targets: dict[str, dict[str, Any]] = ext["targets"]
    wire_ext = ext["wireOrder"]
    managed_wire_ext = ext["managedWireOrder"]
    ui_ext = ext["uiOrder"]
    if len(set(wire_ext)) != len(wire_ext) or set(wire_ext) != set(ext_targets.keys()):
        raise ValueError("extensionTargets.wireOrder must match extensionTargets.targets keys")
    expected_managed = [k for k in wire_ext if ext_targets[k]["managed"]]
    if managed_wire_ext != expected_managed:
        raise ValueError("extensionTargets.managedWireOrder must match managed targets in wireOrder")
    if len(set(ui_ext)) != len(ui_ext) or set(ui_ext) != set(managed_wire_ext):
        raise ValueError("extensionTargets.uiOrder must be a permutation of managedWireOrder")
    for tid, tmeta in ext_targets.items():
        if not tmeta["agentKinds"] or not set(tmeta["agentKinds"]).issubset(set(wire_kinds)):
            raise ValueError(f"Invalid agentKinds on extension target {tid!r}")

    if not set(pflow["nativeAdditiveKinds"]).issubset(set(wire_kinds)):
        raise ValueError("Invalid providerFlow.nativeAdditiveKinds")

    if l10n_path is not None and l10n_path.is_file():
        l10n = json.loads(l10n_path.read_text(encoding="utf-8"))
        host_l10n_path = l10n_path.parent / "mobile-host.json"
        if host_l10n_path.is_file():
            host_l10n = json.loads(host_l10n_path.read_text(encoding="utf-8"))
            l10n = {**l10n, **host_l10n.get("exact", {}), **host_l10n.get("templates", {})}
        required_l10n = [
            runtime_close["defaultEffect"],
            *(spec["closeEffect"] for spec in agents.values() if spec["closeEffect"]),
            *dial["infoHints"].keys(),
            *dial["infoHints"].values(),
            *dial["pinReleaseHints"].values(),
        ]
        for text in required_l10n:
            if text not in l10n:
                raise ValueError(f"Catalog string missing from localization/mobile.json: {text!r}")

    return data


def ordered_prefix_rules(agents: dict[str, dict[str, Any]]) -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    exact_rules: list[tuple[str, str]] = []
    prefix_rules: list[tuple[str, str]] = []
    for kind, spec in agents.items():
        for ex in spec["runtimeIdExactOrColon"]:
            exact_rules.append((ex, kind))
        for pfx in spec["runtimeIdPrefixes"]:
            prefix_rules.append((pfx, kind))
    exact_rules.sort(key=lambda item: (-len(item[0]), item[0]))
    prefix_rules.sort(key=lambda item: (-len(item[0]), item[0]))
    return exact_rules, prefix_rules


def render_ts(data: dict[str, Any]) -> str:
    brands = data["brands"]
    agents = data["agents"]
    orders = data["orders"]
    families = data["families"]
    dial = data["dial"]
    runtime_close = data["runtimeClose"]
    la = data["liveActivity"]
    ext = data["extensionTargets"]
    exact_rules, prefix_rules = ordered_prefix_rules(agents)

    lines = [
        "// Generated by scripts/generate-agent-catalog.py. Edit shared/agent-catalog.json.",
        "",
        f"export const WIRE_AGENT_KINDS = {json.dumps(orders['wireAgentKinds'], ensure_ascii=False)} as const;",
        "export type CatalogAgentKind = (typeof WIRE_AGENT_KINDS)[number];",
        "export type AgentVariantBadge = \"terminal\" | \"web\" | \"desktop\";",
        "",
        "export const AGENT_BRANDS = {",
    ]
    for bid, b in brands.items():
        lines.append(
            f"  {bid}: {{ title: {js_str(b['title'])}, shortTitle: {js_str(b['shortTitle'])}, "
            f"lightHex: {js_str(b['lightHex'].upper())}, darkHex: {js_str(b['darkHex'].upper())} }},"
        )
    lines += [
        "} as const;",
        "export type AgentBrandKey = keyof typeof AGENT_BRANDS;",
        "",
        f"export const AGENT_ENABLEMENT_ORDER = {json.dumps(orders['enablementOrder'], ensure_ascii=False)} as const satisfies readonly CatalogAgentKind[];",
        "",
        "export const AGENT_ENABLEMENT_CATALOG = {",
    ]
    for kind in orders["enablementOrder"]:
        lines.append(f"  {kind}: {{ label: {js_str(agents[kind]['wireEnablementLabel'])} }},")
    lines += [
        "} as const satisfies Record<CatalogAgentKind, { readonly label: string }>;",
        "",
        "export const AGENT_CATALOG_ENTRIES = {",
    ]
    for kind in orders["wireAgentKinds"]:
        s = agents[kind]
        lines.append(
            f"  {kind}: {{ brand: {js_str(s['brand'])}, family: {js_str(s['family'])}, twinKind: {js_str(s['twinKind'])}, "
            f"variantBadge: {js_str(s['variantBadge'])}, ownsComputerWindow: {json.dumps(s['ownsComputerWindow'])}, "
            f"wireEnablementLabel: {js_str(s['wireEnablementLabel'])}, hostDisplayLabel: {js_str(s['hostDisplayLabel'])}, "
            f"dialProviderGroup: {js_str(s['dialProviderGroup'])}, hostProviderGroup: {js_str(s['hostProviderGroup'])}, "
            f"deviceFeature: {js_str(s['deviceFeature'])}, usesSharedRemoteView: {json.dumps(s['usesSharedRemoteView'])}, "
            f"viewOnlyClose: {json.dumps(s['viewOnlyClose'])}, closeEffect: {js_str(s['closeEffect'])} }},"
        )
    lines += [
        "} as const;",
        "",
        f"export const DIAL_PROVIDER_GROUPS = {json.dumps(orders['dialProviderGroups'], ensure_ascii=False)} as const satisfies readonly CatalogAgentKind[];",
        f"export const AGENT_FAMILY_VARIANTS: Readonly<Record<string, readonly CatalogAgentKind[]>> = {json.dumps(families, ensure_ascii=False)} as const;",
        f"export const DIAL_INFO_HINTS: Readonly<Record<string, string>> = {json.dumps(dial['infoHints'], ensure_ascii=False)} as const;",
        f"export const DIAL_PIN_RELEASE_HINTS = {json.dumps(dial['pinReleaseHints'], ensure_ascii=False)} as const;",
        f"export const DEFAULT_RUNTIME_CLOSE_EFFECT = {js_str(runtime_close['defaultEffect'])};",
        "",
        f"export const LIVE_ACTIVITY_V1_WIRE_KINDS = {json.dumps(la['v1WireAgentKinds'], ensure_ascii=False)} as const satisfies readonly CatalogAgentKind[];",
        f"export const LIVE_ACTIVITY_EXTENDED_KINDS = {json.dumps(la['agentKinds'], ensure_ascii=False)} as const satisfies readonly CatalogAgentKind[];",
        "",
        f"export const ALL_AGENT_EXTENSION_TARGETS = {json.dumps(ext['wireOrder'], ensure_ascii=False)} as const;",
        f"export const MANAGED_AGENT_EXTENSION_TARGETS = {json.dumps(ext['managedWireOrder'], ensure_ascii=False)} as const;",
        f"export const UI_MANAGED_EXTENSION_TARGETS = {json.dumps(ext['uiOrder'], ensure_ascii=False)} as const;",
        "export const AGENT_EXTENSION_TARGET_META = {",
    ]
    for tid in ext["wireOrder"]:
        t = ext["targets"][tid]
        lines.append(
            f"  {tid}: {{ label: {js_str(t['label'])}, shortLabel: {js_str(t['shortLabel'])}, mark: {js_str(t['mark'])}, "
            f"managed: {json.dumps(t['managed'])}, agentKinds: {json.dumps(t['agentKinds'], ensure_ascii=False)} }},"
        )
    lines += [
        "} as const;",
        "",
        "const RUNTIME_ID_EXACT_OR_COLON: readonly (readonly [string, CatalogAgentKind])[] = [",
    ]
    for ex, kind in exact_rules:
        lines.append(f"  [{js_str(ex)}, {js_str(kind)}],")
    lines += [
        "] as const;",
        "const RUNTIME_ID_PREFIXES: readonly (readonly [string, CatalogAgentKind])[] = [",
    ]
    for pfx, kind in prefix_rules:
        lines.append(f"  [{js_str(pfx)}, {js_str(kind)}],")
    lines += [
        "] as const;",
        "",
        "export function agentVariantBadge(kind: string): AgentVariantBadge | null {",
        "  const entry = (AGENT_CATALOG_ENTRIES as Record<string, { readonly variantBadge: AgentVariantBadge | null } | undefined>)[kind];",
        "  return entry?.variantBadge ?? null;",
        "}",
        "",
        "export function resolveRuntimeAgentKind(runtimeId: string): CatalogAgentKind | null {",
        "  for (const [prefix, kind] of RUNTIME_ID_EXACT_OR_COLON) {",
        "    if (runtimeId === prefix || runtimeId.startsWith(`${prefix}:`)) return kind;",
        "  }",
        "  for (const [prefix, kind] of RUNTIME_ID_PREFIXES) {",
        "    if (runtimeId.startsWith(prefix)) return kind;",
        "  }",
        "  return null;",
        "}",
        "",
    ]
    return "\n".join(lines)


def render_qml(data: dict[str, Any]) -> str:
    brands = data["brands"]
    agents = data["agents"]
    orders = data["orders"]
    ext = data["extensionTargets"]
    pflow = data["providerFlow"]

    light_colors = {bid: b["lightHex"].lower() for bid, b in brands.items()}
    dark_colors = {bid: b["darkHex"].lower() for bid, b in brands.items()}
    agent_brands = {k: s["brand"] for k, s in agents.items()}
    qml_marks = {bid: b["qmlMark"] for bid, b in brands.items()}
    host_labels = {k: s["hostDisplayLabel"] for k, s in agents.items() if s["hostDisplayLabel"] != s["wireEnablementLabel"]}
    agent_names = {k: s["hostAgentName"] for k, s in agents.items()}
    bot_names = {k: s["botDisplayName"] for k, s in agents.items()}
    bot_names["kimi"] = brands["kimi"]["title"]
    enablement_order = orders["enablementOrder"]
    twins = {k: s["twinKind"] for k, s in agents.items() if s["twinKind"]}
    twin_kinds = [k for k in enablement_order if agents[k]["twinKind"]]
    primary_twins = [
        k for k in enablement_order
        if agents[k]["twinKind"] and enablement_order.index(k) < enablement_order.index(agents[k]["twinKind"])
    ]
    badges = {k: s["variantBadge"] for k, s in agents.items() if s["variantBadge"]}
    provider_groups = {k: s["hostProviderGroup"] for k, s in agents.items() if s["hostProviderGroup"]}
    provider_group_members: dict[str, list[str]] = {}
    for k in enablement_order:
        grp = agents[k]["hostProviderGroup"]
        if grp:
            provider_group_members.setdefault(grp, []).append(k)
    managed_targets = [
        {
            "id": tid,
            "label": ext["targets"][tid]["label"],
            "shortLabel": ext["targets"][tid]["shortLabel"],
            "mark": ext["targets"][tid]["mark"],
        }
        for tid in ext["uiOrder"]
    ]
    all_target_labels = {tid: t["label"] for tid, t in ext["targets"].items()}

    lines = [
        ".pragma library",
        "// Generated by scripts/generate-agent-catalog.py. Edit shared/agent-catalog.json.",
        "",
        f"var brandLightColors = {json.dumps(light_colors, ensure_ascii=False)}",
        f"var brandDarkColors = {json.dumps(dark_colors, ensure_ascii=False)}",
        f"var agentBrands = {json.dumps(agent_brands, ensure_ascii=False)}",
        f"var brandQmlMarks = {json.dumps(qml_marks, ensure_ascii=False)}",
        f"var hostDisplayLabelOverrides = {json.dumps(host_labels, ensure_ascii=False)}",
        f"var hostAgentNames = {json.dumps(agent_names, ensure_ascii=False)}",
        f"var botAgentNames = {json.dumps(bot_names, ensure_ascii=False)}",
        f"var twinMap = {json.dumps(twins, ensure_ascii=False)}",
        f"var twinKinds = {json.dumps(twin_kinds, ensure_ascii=False)}",
        f"var primaryTwinKinds = {json.dumps(primary_twins, ensure_ascii=False)}",
        f"var variantBadges = {json.dumps(badges, ensure_ascii=False)}",
        f"var hostProviderGroups = {json.dumps(provider_groups, ensure_ascii=False)}",
        f"var hostProviderGroupMembers = {json.dumps(provider_group_members, ensure_ascii=False)}",
        f"var managedExtensionTargets = {json.dumps(managed_targets, ensure_ascii=False)}",
        f"var extensionTargetLabels = {json.dumps(all_target_labels, ensure_ascii=False)}",
        f"var nativeAdditiveKinds = {json.dumps(pflow['nativeAdditiveKinds'], ensure_ascii=False)}",
        f"var nativeConfigFiles = {json.dumps(pflow['nativeConfigFiles'], ensure_ascii=False)}",
        f"var providerModelDefaults = {json.dumps(pflow['modelDefaults'], ensure_ascii=False)}",
        "var extPalettes = [",
        "    { light: \"#2b5b84\", dark: \"#8cc4f7\" },",
        "    { light: \"#2e6b5e\", dark: \"#84d9c5\" },",
        "    { light: \"#6b4c8c\", dark: \"#c5a8f0\" },",
        "    { light: \"#8a4f2a\", dark: \"#f0b68c\" },",
        "    { light: \"#7a3b5e\", dark: \"#eca3ca\" },",
        "    { light: \"#3f5e78\", dark: \"#9ec2e0\" }",
        "]",
        "var customAgentsByKind = {}",
        "var customAgentOrder = []",
        "",
        "function isExtKind(kind) {",
        "    return typeof kind === \"string\" && /^ext\\.[a-z0-9][a-z0-9-]{0,30}$/.test(kind)",
        "}",
        "",
        "function extSlugHash(slug) {",
        "    var h = 0",
        "    for (var i = 0; i < slug.length; i++) h = ((h * 31) + slug.charCodeAt(i)) >>> 0",
        "    return h",
        "}",
        "",
        "function extFallbackTitle(kind) {",
        "    var slug = kind.slice(4)",
        "    return slug.split(\"-\").filter(Boolean).map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1) }).join(\" \") || kind",
        "}",
        "",
        "function extFallbackMonogram(slug) {",
        "    var parts = slug.split(\"-\").filter(Boolean)",
        "    if (parts.length >= 2) return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase()",
        "    var clean = slug.replace(/[^a-z0-9]/g, \"\").toUpperCase()",
        "    return clean.length >= 2 ? clean.slice(0, 2) : (clean + \"X\").slice(0, 2)",
        "}",
        "",
        "function updateCustomAgents(list) {",
        "    var nextMap = {}",
        "    var nextOrder = []",
        "    if (Array.isArray(list)) {",
        "        for (var i = 0; i < list.length; i++) {",
        "            var item = list[i]",
        "            if (!item || !isExtKind(item.kind)) continue",
        "            nextMap[item.kind] = item",
        "            nextOrder.push(item.kind)",
        "        }",
        "    }",
        "    customAgentsByKind = nextMap",
        "    customAgentOrder = nextOrder",
        "}",
        "",
        "function customAgent(kind) {",
        "    return kind && Object.prototype.hasOwnProperty.call(customAgentsByKind, kind) ? customAgentsByKind[kind] : null",
        "}",
        "",
        "function monogram(kind) {",
        "    if (!isExtKind(kind)) return \"\"",
        "    var c = customAgent(kind)",
        "    return (c && c.monogram) ? String(c.monogram).toUpperCase().slice(0, 3) : extFallbackMonogram(kind.slice(4))",
        "}",
        "",
        "function brandColor(kind, dark, fallback) {",
        "    if (isExtKind(kind)) {",
        "        var c = customAgent(kind)",
        "        if (c && c.lightHex && c.darkHex) return dark ? String(c.darkHex).toLowerCase() : String(c.lightHex).toLowerCase()",
        "        var pal = extPalettes[extSlugHash(kind.slice(4)) % extPalettes.length]",
        "        return dark ? pal.dark : pal.light",
        "    }",
        "    var brand = Object.prototype.hasOwnProperty.call(agentBrands, kind) ? agentBrands[kind] : \"\"",
        "    if (!brand) return fallback",
        "    return dark ? brandDarkColors[brand] : brandLightColors[brand]",
        "}",
        "",
        "function qmlMarkSpec(kind) {",
        "    if (isExtKind(kind)) return { type: \"monogram\", text: monogram(kind) }",
        "    var brand = Object.prototype.hasOwnProperty.call(agentBrands, kind) ? agentBrands[kind] : \"\"",
        "    return brand ? brandQmlMarks[brand] : null",
        "}",
        "",
        "function hostDisplayLabel(kind, wireLabel) {",
        "    if (isExtKind(kind)) {",
        "        var c = customAgent(kind)",
        "        return (c && c.title) ? c.title : (wireLabel || extFallbackTitle(kind))",
        "    }",
        "    return Object.prototype.hasOwnProperty.call(hostDisplayLabelOverrides, kind) ? hostDisplayLabelOverrides[kind] : wireLabel",
        "}",
        "",
        "function hostAgentName(kind) {",
        "    if (isExtKind(kind)) {",
        "        var c = customAgent(kind)",
        "        return (c && c.title) ? c.title : extFallbackTitle(kind)",
        "    }",
        "    return Object.prototype.hasOwnProperty.call(hostAgentNames, kind) ? hostAgentNames[kind] : kind",
        "}",
        "",
        "function botDisplayName(kind) {",
        "    if (!kind) return \"Agent\"",
        "    if (isExtKind(kind)) {",
        "        var c = customAgent(kind)",
        "        return (c && (c.shortTitle || c.title)) ? (c.shortTitle || c.title) : extFallbackTitle(kind)",
        "    }",
        "    return Object.prototype.hasOwnProperty.call(botAgentNames, kind) ? botAgentNames[kind] : kind",
        "}",
        "",
        "function twinKind(kind) {",
        "    return Object.prototype.hasOwnProperty.call(twinMap, kind) ? twinMap[kind] : \"\"",
        "}",
        "",
        "function hasTwin(kind) {",
        "    return twinKinds.indexOf(kind) >= 0",
        "}",
        "",
        "function isPrimaryTwin(kind) {",
        "    return primaryTwinKinds.indexOf(kind) >= 0",
        "}",
        "",
        "function variantBadge(kind) {",
        "    if (isExtKind(kind)) {",
        "        var c = customAgent(kind)",
        "        return (c && c.variantBadge) ? c.variantBadge : \"\"",
        "    }",
        "    return Object.prototype.hasOwnProperty.call(variantBadges, kind) ? variantBadges[kind] : \"\"",
        "}",
        "",
        "function hostProviderGroup(kind) {",
        "    return Object.prototype.hasOwnProperty.call(hostProviderGroups, kind) ? hostProviderGroups[kind] : \"\"",
        "}",
        "",
        "function kindsForHostProviderGroup(group) {",
        "    if (!group) return []",
        "    return Object.prototype.hasOwnProperty.call(hostProviderGroupMembers, group) ? hostProviderGroupMembers[group] : [group]",
        "}",
        "",
        "function extensionTargetLabel(target) {",
        "    return Object.prototype.hasOwnProperty.call(extensionTargetLabels, target) ? extensionTargetLabels[target] : target",
        "}",
        "",
        "function nativeConfigFile(kind) {",
        "    return Object.prototype.hasOwnProperty.call(nativeConfigFiles, kind) ? nativeConfigFiles[kind] : \"models.json\"",
        "}",
        "",
        "function modelDefaultContextWindow(kind) {",
        "    var entry = Object.prototype.hasOwnProperty.call(providerModelDefaults, kind) ? providerModelDefaults[kind] : null",
        "    return entry && entry.contextWindow ? entry.contextWindow : \"\"",
        "}",
        "",
        "function modelDefaultMaxTokens(kind) {",
        "    var entry = Object.prototype.hasOwnProperty.call(providerModelDefaults, kind) ? providerModelDefaults[kind] : null",
        "    return entry && entry.maxTokens ? entry.maxTokens : \"\"",
        "}",
        "",
    ]
    return "\n".join(lines)


def render_kotlin(data: dict[str, Any]) -> str:
    brands = data["brands"]
    agents = data["agents"]
    orders = data["orders"]
    families = data["families"]
    dial = data["dial"]
    runtime_close = data["runtimeClose"]
    la = data["liveActivity"]
    ext = data["extensionTargets"]
    exact_rules, prefix_rules = ordered_prefix_rules(agents)

    shared_view = [k for k in orders["wireAgentKinds"] if agents[k]["usesSharedRemoteView"]]
    view_only = [k for k in orders["wireAgentKinds"] if agents[k]["viewOnlyClose"]]
    owns_win = [k for k in orders["wireAgentKinds"] if agents[k]["ownsComputerWindow"]]
    unadvertised_fallback = [k for k in orders["draftFallbackOrder"] if k not in ("opencode", "agy", "agyDesktop", "geminiWeb")]

    def kt_list(items: list[str]) -> str:
        return "listOf(" + ", ".join(kt_str(x) for x in items) + ")"

    def kt_set(items: list[str]) -> str:
        return "setOf(" + ", ".join(kt_str(x) for x in items) + ")"

    lines = [
        "// Generated by scripts/generate-agent-catalog.py. Edit shared/agent-catalog.json.",
        "package com.orbising.orbis",
        "",
        "data class CustomAgentSpec(",
        "    val kind: String,",
        "    val slug: String,",
        "    val title: String,",
        "    val shortTitle: String,",
        "    val lightArgb: Long,",
        "    val darkArgb: Long,",
        "    val monogram: String,",
        "    val variantBadge: String?,",
        "    val transport: String,",
        "    val viewOnlyClose: Boolean,",
        ")",
        "",
        "internal object AgentCatalog {",
        "    internal data class ExtensionTargetSpec(",
        "        val id: String,",
        "        val label: String,",
        "        val shortLabel: String,",
        "        val mark: String,",
        "    )",
        "",
        "    private val extKindRegex = Regex(\"^ext\\\\.[a-z0-9][a-z0-9-]{0,30}$\")",
        "    private val extFallbackLightPalette = longArrayOf(0xFF2B5B84, 0xFF2E6B5E, 0xFF6B4C8C, 0xFF8A4F2A, 0xFF7A3B5E, 0xFF3F5E78)",
        "    private val extFallbackDarkPalette = longArrayOf(0xFF8CC4F7, 0xFF84D9C5, 0xFFC5A8F0, 0xFFF0B68C, 0xFFECA3CA, 0xFF9EC2E0)",
        "    @Volatile private var customMap: Map<String, CustomAgentSpec> = emptyMap()",
        "    @Volatile private var customOrder: List<String> = emptyList()",
        "",
        "    fun isExtKind(kind: String?): Boolean = kind != null && extKindRegex.matches(kind)",
        "    fun isKnownWireKind(kind: String?): Boolean = kind != null && (kind in wireAgentKinds || isExtKind(kind))",
        "    fun customAgent(kind: String?): CustomAgentSpec? = if (kind == null) null else customMap[kind]",
        "    fun customAgentKinds(): List<String> = customOrder",
        "",
        "    fun parseHexArgb(hex: String?, fallback: Long): Long {",
        "        if (hex == null || hex.length != 7 || hex[0] != '#') return fallback",
        "        return hex.substring(1).toLongOrNull(16)?.or(0xFF000000L) ?: fallback",
        "    }",
        "",
        "    fun updateCustomAgents(specs: List<CustomAgentSpec>) {",
        "        val filtered = specs.filter { isExtKind(it.kind) }",
        "        customMap = filtered.associateBy { it.kind }",
        "        customOrder = filtered.map { it.kind }",
        "    }",
        "",
        "    private fun extSlugHash(slug: String): Int {",
        "        var h = 0",
        "        for (ch in slug) h = h * 31 + ch.code",
        "        return h and 0x7FFFFFFF",
        "    }",
        "",
        "    private fun extFallbackTitle(kind: String): String =",
        "        kind.removePrefix(\"ext.\").split('-').filter { it.isNotEmpty() }",
        "            .joinToString(\" \") { it.replaceFirstChar { c -> c.uppercaseChar() } }.ifEmpty { kind }",
        "",
        "    fun monogram(kind: String?): String? {",
        "        if (!isExtKind(kind)) return null",
        "        customAgent(kind)?.monogram?.takeIf { it.isNotBlank() }?.let { return it.uppercase().take(3) }",
        "        val slug = kind!!.removePrefix(\"ext.\")",
        "        val parts = slug.split('-').filter { it.isNotEmpty() }",
        "        if (parts.size >= 2) return \"${parts[0][0]}${parts[1][0]}\".uppercase()",
        "        val clean = slug.filter { it.isLetterOrDigit() }.uppercase()",
        "        return if (clean.length >= 2) clean.take(2) else (clean + \"X\").take(2)",
        "    }",
        "",
        "    fun kindLightArgb(kind: String?): Long {",
        "        if (isExtKind(kind)) {",
        "            customAgent(kind)?.let { return it.lightArgb }",
        "            val idx = extSlugHash(kind!!.removePrefix(\"ext.\")) % extFallbackLightPalette.size",
        "            return extFallbackLightPalette[idx]",
        "        }",
        "        return brandKey(kind)?.let(::brandLightArgb) ?: brandLightArgb(\"pi\")",
        "    }",
        "",
        "    fun kindDarkArgb(kind: String?): Long {",
        "        if (isExtKind(kind)) {",
        "            customAgent(kind)?.let { return it.darkArgb }",
        "            val idx = extSlugHash(kind!!.removePrefix(\"ext.\")) % extFallbackDarkPalette.size",
        "            return extFallbackDarkPalette[idx]",
        "        }",
        "        return brandKey(kind)?.let(::brandDarkArgb) ?: brandDarkArgb(\"pi\")",
        "    }",
        "",
        "    fun isViewOnlyClose(kind: String?): Boolean =",
        "        if (isExtKind(kind)) customAgent(kind)?.viewOnlyClose == true else (kind != null && kind in viewOnlyCloseKinds)",
        "",
        "    fun usesSharedRemoteView(kind: String?): Boolean =",
        "        if (isExtKind(kind)) customAgent(kind)?.viewOnlyClose == true else (kind != null && kind in sharedRemoteViewKinds)",
        "",
        f"    val wireAgentKinds: List<String> = {kt_list(orders['wireAgentKinds'])}",
        f"    val enablementOrder: List<String> = {kt_list(orders['enablementOrder'])}",
        f"    val dialProviderGroups: List<String> = {kt_list(orders['dialProviderGroups'])}",
        f"    val draftFamilyOrder: List<String> = {kt_list(orders['draftFamilyOrder'])}",
        f"    val draftFallbackOrder: List<String> = {kt_list(orders['draftFallbackOrder'])}",
        f"    val draftUnadvertisedFallbackOrder: List<String> = {kt_list(unadvertised_fallback)}",
        f"    val drawerFilterOrder: List<String> = {kt_list(orders['drawerFilterOrder'])}",
        f"    val sharedRemoteViewKinds: Set<String> = {kt_set(shared_view)}",
        f"    val viewOnlyCloseKinds: Set<String> = {kt_set(view_only)}",
        f"    val ownsComputerWindowKinds: Set<String> = {kt_set(owns_win)}",
        f"    val liveActivityV1WireAgentKinds: Set<String> = {kt_set(la['v1WireAgentKinds'])}",
        f"    val liveActivityAgentKinds: Set<String> = {kt_set(la['agentKinds'])}",
        "",
        "    val managedExtensionTargets: List<ExtensionTargetSpec> = listOf(",
    ]
    for tid in ext["uiOrder"]:
        t = ext["targets"][tid]
        lines.append(
            f"        ExtensionTargetSpec({kt_str(tid)}, {kt_str(t['label'])}, {kt_str(t['shortLabel'])}, {kt_str(t['mark'])}),"
        )
    lines += [
        "    )",
        "",
        "    fun extensionTargetLabel(target: String): String = when (target) {",
    ]
    for tid in ext["wireOrder"]:
        lines.append(f"        {kt_str(tid)} -> {kt_str(ext['targets'][tid]['label'])}")
    lines += [
        "        else -> target",
        "    }",
        "",
        "    fun brandKey(kind: String?): String? = when (kind) {",
    ]
    for bid in brands:
        matching = [kt_str(k) for k in orders["wireAgentKinds"] if agents[k]["brand"] == bid]
        lines.append(f"        {', '.join(matching)} -> {kt_str(bid)}")
    lines += [
        "        else -> null",
        "    }",
        "",
        "    fun brandLightArgb(brandKey: String): Long = when (brandKey) {",
    ]
    for bid, b in brands.items():
        if bid != "pi":
            lines.append(f"        {kt_str(bid)} -> {hex_to_kt_argb(b['lightHex'])}")
    lines += [
        f"        else -> {hex_to_kt_argb(brands['pi']['lightHex'])}",
        "    }",
        "",
        "    fun brandDarkArgb(brandKey: String): Long = when (brandKey) {",
    ]
    for bid, b in brands.items():
        if bid != "pi":
            lines.append(f"        {kt_str(bid)} -> {hex_to_kt_argb(b['darkHex'])}")
    lines += [
        f"        else -> {hex_to_kt_argb(brands['pi']['darkHex'])}",
        "    }",
        "",
        "    fun desktopTitle(kind: String?): String? = when (kind) {",
    ]
    for k in orders["wireAgentKinds"]:
        if agents[k]["ownsComputerWindow"] and agents[k]["mobileDialLabelOverride"]:
            lines.append(f"        {kt_str(k)} -> {kt_str(agents[k]['mobileDialLabelOverride'])}")
    lines += [
        "        else -> null",
        "    }",
        "",
        "    fun dialDisplayLabel(kind: String, wireLabel: String): String = when (kind) {",
    ]
    for k in orders["wireAgentKinds"]:
        override = agents[k]["mobileDialLabelOverride"]
        if override:
            lines.append(f"        {kt_str(k)} -> {kt_str(override)}")
    lines += [
        "        else -> wireLabel",
        "    }",
        "",
        "    fun botDisplayName(kind: String?): String = when (kind) {",
        "        null, \"\" -> \"Agent\"",
    ]
    for k in orders["wireAgentKinds"]:
        lines.append(f"        {kt_str(k)} -> {kt_str(agents[k]['botDisplayName'])}")
    lines += [
        f"        \"kimi\" -> {kt_str(brands['kimi']['title'])}",
        "        else -> if (isExtKind(kind)) (customAgent(kind)?.shortTitle ?: extFallbackTitle(kind)) else kind",
        "    }",
        "",
        "    fun mobileTitle(kind: String?): String? = when (kind) {",
    ]
    for k in orders["wireAgentKinds"]:
        lines.append(f"        {kt_str(k)} -> {kt_str(agents[k]['mobileTitle'])}")
    lines += [
        "        else -> if (isExtKind(kind)) (customAgent(kind)?.title ?: extFallbackTitle(kind!!)) else null",
        "    }",
        "",
        "    fun variantTitle(kind: String): String? = when (kind) {",
    ]
    for k in orders["wireAgentKinds"]:
        lines.append(f"        {kt_str(k)} -> {kt_str(agents[k]['variantTitle'])}")
    lines += [
        "        else -> if (isExtKind(kind)) (customAgent(kind)?.title ?: extFallbackTitle(kind)) else null",
        "    }",
        "",
        "    fun drawerFilterTitle(kind: String): String? = when (kind) {",
    ]
    for k in orders["wireAgentKinds"]:
        lines.append(f"        {kt_str(k)} -> {kt_str(agents[k]['drawerFilterTitle'])}")
    lines += [
        "        else -> if (isExtKind(kind)) (customAgent(kind)?.title ?: extFallbackTitle(kind)) else null",
        "    }",
        "",
        "    fun dialProviderGroup(kind: String): String? = when (kind) {",
    ]
    for grp in orders["dialProviderGroups"]:
        matching = [kt_str(k) for k in orders["wireAgentKinds"] if agents[k]["dialProviderGroup"] == grp]
        lines.append(f"        {', '.join(matching)} -> {kt_str(grp)}")
    lines += [
        "        else -> null",
        "    }",
        "",
        "    fun variantBadge(kind: String?): String? = when (kind) {",
    ]
    for badge in ("terminal", "web", "desktop"):
        matching = [kt_str(k) for k in orders["wireAgentKinds"] if agents[k]["variantBadge"] == badge]
        if matching:
            lines.append(f"        {', '.join(matching)} -> {kt_str(badge)}")
    lines += [
        "        else -> if (isExtKind(kind)) customAgent(kind)?.variantBadge else null",
        "    }",
        "",
        "    fun family(kind: String): String = when (kind) {",
    ]
    for k in orders["wireAgentKinds"]:
        if agents[k]["family"] != k:
            lines.append(f"        {kt_str(k)} -> {kt_str(agents[k]['family'])}")
    lines += [
        "        else -> kind",
        "    }",
        "",
        "    fun variants(family: String): List<String> = when (family) {",
    ]
    for fam, members in families.items():
        lines.append(f"        {kt_str(fam)} -> {kt_list(members)}")
    lines += [
        "        else -> listOf(family)",
        "    }",
        "",
        "    fun ownsComputerWindow(kind: String?): Boolean = kind != null && kind in ownsComputerWindowKinds",
        "",
        "    fun dialInfoHint(statusLabel: String): String? = when (statusLabel) {",
    ]
    for status, hint in dial["infoHints"].items():
        lines.append(f"        {kt_str(status)} -> {kt_str(hint)}")
    lines += [
        "        else -> null",
        "    }",
        "",
        "    fun dialPinReleaseHint(effectiveEnabled: Boolean, activeSessions: Int): String = when {",
        f"        !effectiveEnabled -> {kt_str(dial['pinReleaseHints']['enable'])}",
        f"        activeSessions > 0 -> {kt_str(dial['pinReleaseHints']['confirmDisable'])}",
        f"        else -> {kt_str(dial['pinReleaseHints']['disable'])}",
        "    }",
        "",
        "    fun closeEffectKey(kind: String?): String = when (kind) {",
    ]
    by_effect: dict[str, list[str]] = {}
    for k in orders["wireAgentKinds"]:
        eff = agents[k]["closeEffect"]
        if eff:
            by_effect.setdefault(eff, []).append(kt_str(k))
    for eff, kinds_list in by_effect.items():
        lines.append(f"        {', '.join(kinds_list)} -> {kt_str(eff)}")
    view_only_eff = next(agents[k]["closeEffect"] for k in orders["wireAgentKinds"] if agents[k]["viewOnlyClose"] and agents[k]["closeEffect"])
    lines += [
        f"        else -> if (isViewOnlyClose(kind)) {kt_str(view_only_eff)} else {kt_str(runtime_close['defaultEffect'])}",
        "    }",
        "",
        "    fun runtimeAgentKind(runtimeId: String?): String? {",
        "        if (runtimeId.isNullOrEmpty()) return null",
    ]
    for ex, kind in exact_rules:
        lines.append(
            f"        if (runtimeId == {kt_str(ex)} || runtimeId.startsWith({kt_str(ex + ':')})) return {kt_str(kind)}"
        )
    lines.append("        if (runtimeId.startsWith(\"ext.\")) {")
    lines.append("            val colon = runtimeId.indexOf(':')")
    lines.append("            if (colon > 4 && colon < runtimeId.length - 1) {")
    lines.append("                val candidate = runtimeId.substring(0, colon)")
    lines.append("                if (isExtKind(candidate)) return candidate")
    lines.append("            }")
    lines.append("        }")
    lines.append("        return when {")
    for pfx, kind in prefix_rules:
        lines.append(f"            runtimeId.startsWith({kt_str(pfx)}) -> {kt_str(kind)}")
    lines += [
        "            else -> null",
        "        }",
        "    }",
        "}",
        "",
    ]
    return "\n".join(lines)


def render_swift(data: dict[str, Any]) -> str:
    brands = data["brands"]
    agents = data["agents"]
    orders = data["orders"]
    families = data["families"]
    dial = data["dial"]
    runtime_close = data["runtimeClose"]
    la = data["liveActivity"]
    ext = data["extensionTargets"]
    exact_rules, prefix_rules = ordered_prefix_rules(agents)

    shared_view = [k for k in orders["wireAgentKinds"] if agents[k]["usesSharedRemoteView"]]
    view_only = [k for k in orders["wireAgentKinds"] if agents[k]["viewOnlyClose"]]
    owns_win = [k for k in orders["wireAgentKinds"] if agents[k]["ownsComputerWindow"]]

    def sw_array(items: list[str]) -> str:
        return "[" + ", ".join(swift_str(x) for x in items) + "]"

    lines = [
        "// Generated by scripts/generate-agent-catalog.py. Edit shared/agent-catalog.json.",
        "import Foundation",
        "",
        "enum AgentCatalog {",
        "    struct BrandSpec: Equatable, Sendable {",
        "        let id: String",
        "        let title: String",
        "        let shortTitle: String",
        "        let lightHex: UInt32",
        "        let darkHex: UInt32",
        "        let iosAsset: String",
        "        let iosDarkAsset: String?",
        "        let iosOriginal: Bool",
        "    }",
        "",
        "    struct ExtensionTargetSpec: Identifiable, Equatable, Sendable {",
        "        let id: String",
        "        let label: String",
        "        let shortLabel: String",
        "        let mark: String",
        "    }",
        "",
        "    struct CustomAgentSpec: Equatable, Sendable, Identifiable {",
        "        var id: String { kind }",
        "        let kind: String",
        "        let slug: String",
        "        let title: String",
        "        let shortTitle: String",
        "        let lightHex: UInt32",
        "        let darkHex: UInt32",
        "        let monogram: String",
        "        let variantBadge: String?",
        "        let transport: String",
        "        let viewOnlyClose: Bool",
        "    }",
        "",
        "    private final class CustomRegistryBox: @unchecked Sendable {",
        "        let lock = NSLock()",
        "        var map: [String: CustomAgentSpec] = [:]",
        "        var order: [String] = []",
        "    }",
        "    private static let customBox = CustomRegistryBox()",
        "    private static let extFallbackLightPalette: [UInt32] = [0x2B5B84, 0x2E6B5E, 0x6B4C8C, 0x8A4F2A, 0x7A3B5E, 0x3F5E78]",
        "    private static let extFallbackDarkPalette: [UInt32] = [0x8CC4F7, 0x84D9C5, 0xC5A8F0, 0xF0B68C, 0xECA3CA, 0x9EC2E0]",
        "",
        "    static func isExtKind(_ kind: String?) -> Bool {",
        "        guard let kind, kind.hasPrefix(\"ext.\") else { return false }",
        "        let slug = kind.dropFirst(4)",
        "        guard let first = slug.first, slug.count <= 31,",
        "              (first >= \"a\" && first <= \"z\") || (first >= \"0\" && first <= \"9\") else { return false }",
        "        return slug.allSatisfy { ($0 >= \"a\" && $0 <= \"z\") || ($0 >= \"0\" && $0 <= \"9\") || $0 == \"-\" }",
        "    }",
        "",
        "    static func isKnownWireKind(_ kind: String?) -> Bool {",
        "        guard let kind else { return false }",
        "        return wireAgentKindSet.contains(kind) || isExtKind(kind)",
        "    }",
        "",
        "    static func parseHexUInt24(_ hex: String?, fallback: UInt32) -> UInt32 {",
        "        guard let hex, hex.count == 7, hex.first == \"#\",",
        "              let value = UInt32(hex.dropFirst(), radix: 16) else { return fallback }",
        "        return value",
        "    }",
        "",
        "    static func updateCustomAgents(_ specs: [CustomAgentSpec]) {",
        "        let filtered = specs.filter { isExtKind($0.kind) }",
        "        customBox.lock.lock()",
        "        defer { customBox.lock.unlock() }",
        "        customBox.map = Dictionary(uniqueKeysWithValues: filtered.map { ($0.kind, $0) })",
        "        customBox.order = filtered.map(\\.kind)",
        "    }",
        "",
        "    static func customAgent(for kind: String?) -> CustomAgentSpec? {",
        "        guard let kind else { return nil }",
        "        customBox.lock.lock()",
        "        defer { customBox.lock.unlock() }",
        "        return customBox.map[kind]",
        "    }",
        "",
        "    static func customAgentKinds() -> [String] {",
        "        customBox.lock.lock()",
        "        defer { customBox.lock.unlock() }",
        "        return customBox.order",
        "    }",
        "",
        "    private static func extSlugHash(_ slug: Substring) -> Int {",
        "        var h: UInt32 = 0",
        "        for scalar in slug.unicodeScalars { h = h &* 31 &+ scalar.value }",
        "        return Int(h & 0x7FFF_FFFF)",
        "    }",
        "",
        "    private static func extFallbackTitle(_ kind: String) -> String {",
        "        let words = kind.dropFirst(4).split(separator: \"-\").map { $0.prefix(1).uppercased() + $0.dropFirst() }",
        "        return words.isEmpty ? kind : words.joined(separator: \" \")",
        "    }",
        "",
        "    static func monogram(for kind: String?) -> String? {",
        "        guard isExtKind(kind), let kind else { return nil }",
        "        if let custom = customAgent(for: kind), !custom.monogram.isEmpty {",
        "            return String(custom.monogram.uppercased().prefix(3))",
        "        }",
        "        let slug = kind.dropFirst(4)",
        "        let parts = slug.split(separator: \"-\")",
        "        if parts.count >= 2, let a = parts[0].first, let b = parts[1].first {",
        "            return \"\\(a)\\(b)\".uppercased()",
        "        }",
        "        let clean = String(slug.filter { $0.isLetter || $0.isNumber }).uppercased()",
        "        return clean.count >= 2 ? String(clean.prefix(2)) : String((clean + \"X\").prefix(2))",
        "    }",
        "",
        "    static func isViewOnlyClose(_ kind: String?) -> Bool {",
        "        guard let kind else { return false }",
        "        return isExtKind(kind) ? (customAgent(for: kind)?.viewOnlyClose == true) : viewOnlyCloseKinds.contains(kind)",
        "    }",
        "",
        "    static func usesSharedRemoteView(_ kind: String?) -> Bool {",
        "        guard let kind else { return false }",
        "        return isExtKind(kind) ? (customAgent(for: kind)?.viewOnlyClose == true) : sharedRemoteViewKinds.contains(kind)",
        "    }",
        "",
        f"    static let wireAgentKinds: [String] = {sw_array(orders['wireAgentKinds'])}",
        "    static let wireAgentKindSet: Set<String> = Set(wireAgentKinds)",
        f"    static let enablementOrder: [String] = {sw_array(orders['enablementOrder'])}",
        f"    static let dialProviderGroups: [String] = {sw_array(orders['dialProviderGroups'])}",
        f"    static let draftFamilyOrder: [String] = {sw_array(orders['draftFamilyOrder'])}",
        f"    static let draftFallbackOrder: [String] = {sw_array(orders['draftFallbackOrder'])}",
        f"    static let drawerFilterOrder: [String] = {sw_array(orders['drawerFilterOrder'])}",
        f"    static let sharedRemoteViewKinds: Set<String> = {sw_array(shared_view)}",
        f"    static let viewOnlyCloseKinds: Set<String> = {sw_array(view_only)}",
        f"    static let ownsComputerWindowKinds: Set<String> = {sw_array(owns_win)}",
        f"    static let liveActivityV1WireAgentKinds: Set<String> = {sw_array(la['v1WireAgentKinds'])}",
        f"    static let liveActivityAgentKinds: Set<String> = {sw_array(la['agentKinds'])}",
        "",
    ]
    for bid, b in brands.items():
        lines.append(
            f"    static let {bid}Brand = BrandSpec(id: {swift_str(bid)}, title: {swift_str(b['title'])}, "
            f"shortTitle: {swift_str(b['shortTitle'])}, lightHex: {hex_to_uint24(b['lightHex'])}, "
            f"darkHex: {hex_to_uint24(b['darkHex'])}, iosAsset: {swift_str(b['iosAsset'])}, "
            f"iosDarkAsset: {swift_str(b['iosDarkAsset'])}, iosOriginal: {'true' if b['iosOriginal'] else 'false'})"
        )
    lines += [
        "",
        "    static let managedExtensionTargets: [ExtensionTargetSpec] = [",
    ]
    for tid in ext["uiOrder"]:
        t = ext["targets"][tid]
        lines.append(
            f"        ExtensionTargetSpec(id: {swift_str(tid)}, label: {swift_str(t['label'])}, shortLabel: {swift_str(t['shortLabel'])}, mark: {swift_str(t['mark'])}),"
        )
    lines += [
        "    ]",
        "",
        "    static func extensionTargetLabel(_ target: String) -> String {",
        "        switch target {",
    ]
    for tid in ext["wireOrder"]:
        lines.append(f"        case {swift_str(tid)}: return {swift_str(ext['targets'][tid]['label'])}")
    lines += [
        "        default: return target",
        "        }",
        "    }",
        "",
        "    static func brand(for kind: String?) -> BrandSpec? {",
        "        switch kind {",
    ]
    for bid in brands:
        matching = [swift_str(k) for k in orders["wireAgentKinds"] if agents[k]["brand"] == bid]
        lines.append(f"        case {', '.join(matching)}: return {bid}Brand")
    lines += [
        "        default: return nil",
        "        }",
        "    }",
        "",
        "    static func accentHex(for kind: String?, dark: Bool) -> UInt32 {",
        "        if isExtKind(kind), let kind {",
        "            if let custom = customAgent(for: kind) { return dark ? custom.darkHex : custom.lightHex }",
        "            let idx = extSlugHash(kind.dropFirst(4)) % extFallbackLightPalette.count",
        "            return dark ? extFallbackDarkPalette[idx] : extFallbackLightPalette[idx]",
        "        }",
        "        let resolved = brand(for: kind) ?? piBrand",
        "        return dark ? resolved.darkHex : resolved.lightHex",
        "    }",
        "",
        "    static func desktopTitle(for kind: String?) -> String? {",
        "        switch kind {",
    ]
    for k in orders["wireAgentKinds"]:
        if agents[k]["ownsComputerWindow"] and agents[k]["mobileDialLabelOverride"]:
            lines.append(f"        case {swift_str(k)}: return {swift_str(agents[k]['mobileDialLabelOverride'])}")
    lines += [
        "        default: return nil",
        "        }",
        "    }",
        "",
        "    static func dialDisplayLabel(kind: String, wireLabel: String) -> String {",
        "        switch kind {",
    ]
    for k in orders["wireAgentKinds"]:
        override = agents[k]["mobileDialLabelOverride"]
        if override:
            lines.append(f"        case {swift_str(k)}: return {swift_str(override)}")
    lines += [
        "        default: return wireLabel",
        "        }",
        "    }",
        "",
        "    static func botDisplayName(for kind: String?) -> String {",
        "        guard let kind, !kind.isEmpty else { return \"Agent\" }",
        "        switch kind {",
    ]
    for k in orders["wireAgentKinds"]:
        lines.append(f"        case {swift_str(k)}: return {swift_str(agents[k]['botDisplayName'])}")
    lines += [
        f"        case \"kimi\": return {swift_str(brands['kimi']['title'])}",
        "        default: return isExtKind(kind) ? (customAgent(for: kind)?.shortTitle ?? extFallbackTitle(kind)) : kind",
        "        }",
        "    }",
        "",
        "    static func mobileTitle(for kind: String?) -> String? {",
        "        switch kind {",
    ]
    for k in orders["wireAgentKinds"]:
        lines.append(f"        case {swift_str(k)}: return {swift_str(agents[k]['mobileTitle'])}")
    lines += [
        "        default:",
        "            guard let kind, isExtKind(kind) else { return nil }",
        "            return customAgent(for: kind)?.title ?? extFallbackTitle(kind)",
        "        }",
        "    }",
        "",
        "    static func variantTitle(for kind: String) -> String? {",
        "        switch kind {",
    ]
    for k in orders["wireAgentKinds"]:
        lines.append(f"        case {swift_str(k)}: return {swift_str(agents[k]['variantTitle'])}")
    lines += [
        "        default: return isExtKind(kind) ? (customAgent(for: kind)?.title ?? extFallbackTitle(kind)) : nil",
        "        }",
        "    }",
        "",
        "    static func drawerFilterTitle(for kind: String) -> String? {",
        "        switch kind {",
    ]
    for k in orders["wireAgentKinds"]:
        lines.append(f"        case {swift_str(k)}: return {swift_str(agents[k]['drawerFilterTitle'])}")
    lines += [
        "        default: return isExtKind(kind) ? (customAgent(for: kind)?.title ?? extFallbackTitle(kind)) : nil",
        "        }",
        "    }",
        "",
        "    static func dialProviderGroup(for kind: String) -> String? {",
        "        switch kind {",
    ]
    for grp in orders["dialProviderGroups"]:
        matching = [swift_str(k) for k in orders["wireAgentKinds"] if agents[k]["dialProviderGroup"] == grp]
        lines.append(f"        case {', '.join(matching)}: return {swift_str(grp)}")
    lines += [
        "        default: return nil",
        "        }",
        "    }",
        "",
        "    static func variantBadge(for kind: String?) -> String? {",
        "        switch kind {",
    ]
    for badge in ("terminal", "web", "desktop"):
        matching = [swift_str(k) for k in orders["wireAgentKinds"] if agents[k]["variantBadge"] == badge]
        if matching:
            lines.append(f"        case {', '.join(matching)}: return {swift_str(badge)}")
    lines += [
        "        default: return isExtKind(kind) ? customAgent(for: kind)?.variantBadge : nil",
        "        }",
        "    }",
        "",
        "    static func family(for kind: String) -> String {",
        "        switch kind {",
    ]
    for k in orders["wireAgentKinds"]:
        if agents[k]["family"] != k:
            lines.append(f"        case {swift_str(k)}: return {swift_str(agents[k]['family'])}")
    lines += [
        "        default: return kind",
        "        }",
        "    }",
        "",
        "    static func variants(for family: String) -> [String] {",
        "        switch family {",
    ]
    for fam, members in families.items():
        lines.append(f"        case {swift_str(fam)}: return {sw_array(members)}")
    lines += [
        "        default: return [family]",
        "        }",
        "    }",
        "",
        "    static func ownsComputerWindow(_ kind: String?) -> Bool {",
        "        guard let kind else { return false }",
        "        return ownsComputerWindowKinds.contains(kind)",
        "    }",
        "",
        "    static func dialInfoHint(for statusLabel: String) -> String? {",
        "        switch statusLabel {",
    ]
    for status, hint in dial["infoHints"].items():
        lines.append(f"        case {swift_str(status)}: return {swift_str(hint)}")
    lines += [
        "        default: return nil",
        "        }",
        "    }",
        "",
        "    static func dialPinReleaseHint(effectiveEnabled: Bool, activeSessions: Int) -> String {",
        f"        if !effectiveEnabled {{ return {swift_str(dial['pinReleaseHints']['enable'])} }}",
        f"        return activeSessions > 0 ? {swift_str(dial['pinReleaseHints']['confirmDisable'])} : {swift_str(dial['pinReleaseHints']['disable'])}",
        "    }",
        "",
        "    static func closeEffectKey(for kind: String?) -> String {",
        "        switch kind {",
    ]
    by_effect: dict[str, list[str]] = {}
    for k in orders["wireAgentKinds"]:
        eff = agents[k]["closeEffect"]
        if eff:
            by_effect.setdefault(eff, []).append(swift_str(k))
    for eff, kinds_list in by_effect.items():
        lines.append(f"        case {', '.join(kinds_list)}: return {swift_str(eff)}")
    sw_view_only_eff = next(agents[k]["closeEffect"] for k in orders["wireAgentKinds"] if agents[k]["viewOnlyClose"] and agents[k]["closeEffect"])
    lines += [
        f"        default: return isViewOnlyClose(kind) ? {swift_str(sw_view_only_eff)} : {swift_str(runtime_close['defaultEffect'])}",
        "        }",
        "    }",
        "",
        "    static func runtimeAgentKind(_ runtimeId: String) -> String? {",
        "        if runtimeId.isEmpty { return nil }",
    ]
    for ex, kind in exact_rules:
        lines.append(
            f"        if runtimeId == {swift_str(ex)} || runtimeId.hasPrefix({swift_str(ex + ':')}) {{ return {swift_str(kind)} }}"
        )
    for pfx, kind in prefix_rules:
        lines.append(f"        if runtimeId.hasPrefix({swift_str(pfx)}) {{ return {swift_str(kind)} }}")
    lines += [
        "        if runtimeId.hasPrefix(\"ext.\"), let colon = runtimeId.firstIndex(of: \":\"),",
        "           runtimeId.index(after: colon) < runtimeId.endIndex {",
        "            let candidate = String(runtimeId[..<colon])",
        "            if isExtKind(candidate) { return candidate }",
        "        }",
        "        return nil",
        "    }",
        "}",
        "",
    ]
    return "\n".join(lines)


def outputs(source_path: Path = SOURCE) -> tuple[dict[Path, str], dict[str, Any]]:
    data = load_and_validate(source_path=source_path)
    return (
        {
            TS_OUT: render_ts(data),
            QML_OUT: render_qml(data),
            KT_OUT: render_kotlin(data),
            SWIFT_OUT: render_swift(data),
        },
        data,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify generated catalog files are up to date")
    args = parser.parse_args()
    files, data = outputs()
    for path, content in files.items():
        if args.check:
            if not path.exists() or path.read_text(encoding="utf-8") != content:
                raise SystemExit(f"Outdated generated catalog: {path.relative_to(ROOT)} (run python3 scripts/generate-agent-catalog.py)")
        else:
            path.write_text(content, encoding="utf-8")
    print(
        f"{len(data['agents'])} agent kinds across {len(data['brands'])} brands; "
        f"4 platform catalogs {'verified' if args.check else 'generated'}"
    )


if __name__ == "__main__":
    main()
