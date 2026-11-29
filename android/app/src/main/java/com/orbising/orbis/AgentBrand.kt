package com.orbising.orbis

import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import com.orbising.orbis.OrbisActionIcon as Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Agent identity is independent of the selected model/provider. */
internal enum class AgentBrand(val title: String, val icon: Int, val darkIcon: Int = icon) {
    Pi("Pi", R.drawable.ic_agent_pi),
    Codex("Codex", R.drawable.ic_agent_codex),
    DeepSeek("DeepSeek", R.drawable.ic_agent_dsh),
    Claude("Claude Code", R.drawable.ic_agent_claude),
    Kimi("Kimi Code", R.drawable.ic_agent_kimi),
    OpenClaw("OpenClaw", R.drawable.ic_agent_openclaw),
    Hermes("Hermes Agent", R.drawable.ic_agent_hermes),
    Agy("Antigravity CLI", R.drawable.ic_agent_agy),
    OpenCode("OpenCode", R.drawable.ic_agent_opencode, R.drawable.ic_agent_opencode_dark),
}

internal fun agentBrand(isCodex: Boolean) = if (isCodex) AgentBrand.Codex else AgentBrand.Pi
internal fun agentBrand(kind: String?) = knownAgentBrand(kind) ?: AgentBrand.Pi
internal const val CODEX_DESKTOP_LABEL = "Codex Desktop"
internal const val DEEPSEEK_DESKTOP_LABEL = "DeepSeek Desktop"
internal const val KIMI_CODE_DESKTOP_LABEL = "Kimi Code Desktop"

internal fun desktopAgentTitle(kind: String?): String? = when (kind) {
    "codexDesktop" -> CODEX_DESKTOP_LABEL
    "dshDesktop" -> DEEPSEEK_DESKTOP_LABEL
    KIMI_CODE_DESKTOP_KIND -> KIMI_CODE_DESKTOP_LABEL
    else -> null
}

internal fun agentTitle(kind: String?): String = when (kind) {
    KIMI_CODE_KIND -> L10n.tr("Kimi Code Web")
    KIMI_CODE_DESKTOP_KIND -> KIMI_CODE_DESKTOP_LABEL
    else -> agentBrand(kind).title
}
internal fun knownAgentBrand(kind: String?): AgentBrand? = when (kind) {
    "pi" -> AgentBrand.Pi
    "codex", "codexDesktop" -> AgentBrand.Codex
    "dsh", "dshDesktop" -> AgentBrand.DeepSeek
    "claude" -> AgentBrand.Claude
    KIMI_CODE_KIND, KIMI_CODE_DESKTOP_KIND -> AgentBrand.Kimi
    "openclaw" -> AgentBrand.OpenClaw
    "hermes" -> AgentBrand.Hermes
    AGY_KIND -> AgentBrand.Agy
    "opencode" -> AgentBrand.OpenCode
    else -> null
}
/** Desktop entries are the app window on the computer; "headless" describes only terminal Agents (ADR-0022, ADR-0076). */
internal fun ownsComputerWindow(kind: String?) = kind == "codexDesktop" || kind == "dshDesktop" || kind == KIMI_CODE_DESKTOP_KIND
internal val LocalAgentBrand = staticCompositionLocalOf { AgentBrand.Pi }

@Composable
internal fun AgentBrand.accent(): Color = when (this) {
    AgentBrand.Pi -> if (LocalOrbisDarkTheme.current) Color(0xFFF0A9D3) else Color(0xFF8C3870)
    AgentBrand.Codex -> if (LocalOrbisDarkTheme.current) Color(0xFF77D6C7) else Color(0xFF00655D)
    // DeepSeek brand blue; the dark theme keeps a light tint of the same hue for contrast.
    AgentBrand.DeepSeek -> if (LocalOrbisDarkTheme.current) Color(0xFFA9BBFF) else Color(0xFF3550CF)
    AgentBrand.Kimi -> if (LocalOrbisDarkTheme.current) Color(0xFFBDC6FF) else Color(0xFF343B8E)
    AgentBrand.Hermes -> if (LocalOrbisDarkTheme.current) Color(0xFFF1D58A) else Color(0xFF765519)
    AgentBrand.Claude -> if (LocalOrbisDarkTheme.current) Color(0xFFF0B48C) else Color(0xFF9A4521)
    AgentBrand.OpenClaw -> if (LocalOrbisDarkTheme.current) Color(0xFFFF8A75) else Color(0xFFA93531)
    AgentBrand.Agy -> if (LocalOrbisDarkTheme.current) Color(0xFF9BC3FF) else Color(0xFF3569BC)
    AgentBrand.OpenCode -> if (LocalOrbisDarkTheme.current) Color(0xFFA99BFF) else Color(0xFF5E4CAD)
}

/** Keep the shared soft base; focus rings, actions and selection inherit the agent accent. */
@Composable
internal fun AgentTheme(brand: AgentBrand, content: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val accent = brand.accent()
    CompositionLocalProvider(LocalAgentBrand provides brand) {
        MaterialTheme(
            colorScheme = colors.copy(
                primary = accent,
                onPrimary = if (LocalOrbisDarkTheme.current) Color(0xFF192326) else Color.White,
                primaryContainer = lerp(colors.surface, accent, 0.14f),
                onPrimaryContainer = accent,
            ),
            content = content,
        )
    }
}

@Composable
internal fun AgentIcon(brand: AgentBrand, modifier: Modifier = Modifier, description: String? = null, tintOverride: Color? = null) {
    Icon(
        painter = painterResource(if (LocalOrbisDarkTheme.current) brand.darkIcon else brand.icon),
        contentDescription = description,
        modifier = modifier.size(22.dp),
        tint = when (brand) {
            // These marks depend on their internal colors to stay recognizable.
            AgentBrand.Kimi, AgentBrand.OpenCode -> Color.Unspecified
            AgentBrand.Pi, AgentBrand.Claude, AgentBrand.OpenClaw -> tintOverride ?: Color.Unspecified
            else -> tintOverride ?: brand.accent()
        },
    )
}

/** A recessed identity medallion, never an extra click target. */
@Composable
internal fun AgentEmblem(brand: AgentBrand, size: Dp = 40.dp) {
    Box(Modifier.size(size), contentAlignment = Alignment.Center) {
        AgentIconRecess(Modifier.fillMaxSize())
        AgentIcon(brand, Modifier.size(size * 0.56f))
    }
}

@Composable
internal fun AgentLabel(brand: AgentBrand, modifier: Modifier = Modifier, suffix: String? = null) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        AgentIcon(brand, Modifier.size(16.dp).orbisIconBaseline(MaterialTheme.typography.labelMedium.fontSize))
        Text(
            if (suffix == null) brand.title else L10n.tr("{0}，{1}", brand.title, suffix),
            color = brand.accent(),
            style = MaterialTheme.typography.labelMedium,
        )
    }
}

@Composable
internal fun AgentChoice(brand: AgentBrand, selected: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, label: String = brand.title) {
    val interaction = remember { MutableInteractionSource() }
    NeumorphSurface(
        modifier = modifier.selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = onClick, interactionSource = interaction, indication = null),
        interactionSource = interaction,
        enabled = enabled,
        shape = RemoteUi.ControlShape,
        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.65f,
    ) {
        Row(
            Modifier.padding(horizontal = 16.dp, vertical = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AgentIcon(brand)
            Text(label, color = if (enabled) brand.accent() else LocalOrbisPalette.current.faint, style = MaterialTheme.typography.labelLarge)
        }
    }
}
