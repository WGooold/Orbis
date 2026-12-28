# ADR-0126: Multi-Account Automatic Subscription Switching

- **Status**: Accepted
- **Date**: 2026-12-22
- **Related**: ADR-0019 (`Host Provider Management`), ADR-0064 (`Protocol Compatibility`), ADR-0105 (`Provider Lifecycle, Curated Presets, and UI/UX`)

## Context

Orbis manages multiple official and upstream subscription accounts across 7 subscription-backed Agent families (`SUBSCRIPTION_QUOTA_AGENTS`: `codex` [including `codexDesktop`], `claude`, `agy` [including `agyDesktop`], `pi`, `opencode`, `hermes`, and `openclaw`). Previously, when an active subscription hit a 5-hour session window, 7-day weekly ceiling, or per-model quota pool limit (such as Antigravity `gemini` vs `3p` shared Claude/GPT pools, or Claude `ordinaryWeekly` vs `fableWeekly`), live user sessions stopped mid-task and Orbis Bot `dispatch_worker` blocked with `QUOTA_EXHAUSTED` until the user or Foreman manually switched accounts.

We need a vendor-neutral, deterministic, Host-owned automatic subscription failover engine that rotates to an eligible standby subscription account and optionally continues the interrupted session without breaking deployed mobile protocol schemas (`ADR-0064`) or overriding manual user account choices.

## Decision

### 1. Unified Host-Owned Auto-Switch Engine (`packages/host/src/subscription-auto-switch.ts`)

`SubscriptionAutoSwitchController` owns persistent state in `<stateDir>/subscription-auto-switch.json` (`0600`, atomic temp-file write + rename) with defaults `enabled: false` and `autoContinue: true`:

- **Circular Priority Roster (`accountsAfterInOrder`)**: Walks saved accounts after the currently active account according to `accountOrder[kind]` (falling back to natural saved order) and wraps around circularly.
- **Two-Tier Admission (`room > unknown`, never `spent`)**:
  - **Tier 1 (`room`)**: Standby accounts whose fresh read-only quota probe confirms remaining capacity on the demanded pool/window (`sameUpstream` preferred before cross-upstream slots).
  - **Tier 2 (`unknown`)**: Standby accounts whose quota could not be probed or have no telemetry endpoint, tried only when no Tier 1 account is available.
  - Known-spent (`0%`), `pausedAccounts`, `needsSignIn`/signed-out, and cooling-down accounts are strictly excluded.
- **Pool-Scoped Cooldowns & Early Fallback Recovery**:
  - Cooldowns are keyed as `<accountId>` (`all`) or `<accountId>#<scope>` (`5h`, `7d`, `ordinaryWeekly`, `fableWeekly`, `gemini`, `gemini-carbon`, `gemini-argon`, `3p`).
  - When an upstream error carries no explicit reset timestamp, a `5h` fallback cooldown is recorded in both `accountCooldowns` and `fallbackCooldowns`; as soon as a subsequent quota probe confirms available room on that account, the guessed fallback cooldown is cleared automatically.
- **Manual Choice Dismissal (`switchFloors`)**:
  - Any manual account switch (Desktop UI `AccountSwitcherDock`, mobile `provider.switch`, CLI `orbis providers switch`, or Bot `switch_subscription_account`) or toggling auto-switch off stamps `switchFloors[kind] = now`. Any usage-limit stop with `turnEndedAt <= switchFloors[kind]` is ignored so late error events never fight a user's explicit selection.
- **Bounded Onward Hops & Busy-Agent Deferral**:
  - If an auto-switched standby account immediately fails with authentication/sign-out or usage-limit exhaustion on continuation, the controller hops onward up to `MAX_ONWARD_SWITCH_HOPS = 3` times per root cut while marking signed-out accounts until re-authenticated (`noteAccountSignedIn`).
  - If another non-foreman session on the same Agent engine is actively `running` or `waiting_local_interaction`, the switch is deferred (`agent-busy-deferred`) after recording the proven cooldown, and drains automatically (`drainDeferredIfIdle`) once sibling sessions settle to `idle`.
- **Session History Boundary Guard**:
  - Codex shares `~/.codex/sessions`, Claude managed profiles symlink `projects -> ~/.claude/projects`, and Antigravity `oauth-personal` accounts share `orbis:agy:default` (`brain/`). Antigravity `oauth-business` accounts use isolated enterprise profile directories and are skipped with `history-cannot-move` when continuing an existing session mid-flight.

### 2. Reactive Live-Session Failover & Proactive Bot Pre-Dispatch Failover

- **Reactive (`HostService.#observeAutoSubscriptionSwitchEvent`)**: Observes `turn.finished` / `session.patch` failed turns correlated with `notification.source`, `runtime.error`, `command.result`, and assistant limit notices across multi-dialect parsers (Codex `usageLimitExceeded` / `try again at ...`, Claude zoned `You've hit your ... limit · resets ... (TZ)` / legacy `Claude AI usage limit reached|<epoch>`, Antigravity pool/credits/workspace quota & `cloudaicompanion` prediction-denied errors, and generic 429 usage-limit diagnostics for `pi`/`opencode`/`hermes`/`openclaw`). Publishes outcome notices via existing `notifications.outcome` (`code: "subscription.auto_switch"`) with zero wire-schema mutation (`ADR-0064`).
- **Proactive (`BotManager` `dispatch_worker`)**: When pre-dispatch quota inspection detects an exhausted active account or model pool and auto-switch is enabled, `autoSwitchSubscriptionBeforeDispatch` fails over to an eligible standby account *before* creating a Git worktree or spawning the worker, proceeding seamlessly instead of returning `QUOTA_EXHAUSTED`.

### 3. CLI & Desktop Qt Surface

- **CLI / Loopback RPC**: `orbis providers auto-switch [--enable|--disable] [--auto-continue|--no-auto-continue] [--kind <kind>] [--pause <id>] [--resume <id>] [--order <id1,id2,...>] [--clear-cooldowns] [--json]` syncs live with a running Host over loopback RPC or writes atomically to `<stateDir>/subscription-auto-switch.json` when offline.
- **Desktop Qt UI (`AccountSwitcherDock.qml`, `Main.qml`, `HostController`)**: Adds a compact tactile header pill toggle (`自动切号`) whenever `>= 2` accounts exist (or auto-switch is active), per-card `暂停切号` / `冷却中` status pills (while keeping manual click-to-switch always available), and overflow menu actions (`暂停自动切号` / `恢复自动切号`, `上移切号顺位`, `下移切号顺位`).

## Consequences

- Default `enabled: false` preserves 100% deterministic behavior for existing single-account setups and pre-existing quota-exhaustion tests until opted in.
- Paired iOS and Android clients receive real-time switch/exhaustion outcome banners (`subscription.auto_switch`) and updated provider catalogs (`providersChanged`) with full v18/v19 strict-schema compatibility.

## 2026-12-27 Update: Seamless Zero-Jank Account Hot-Switching (`3abf383a`)

- Extended account switching beyond automatic quota failover to cover manual/automatic **zero-jank hot-switching** across Codex (`codex-runtime.ts`, `codex-desktop-bridge.ts`), Antigravity (`agy-runtime.ts`), Claude Code (`claude-launcher.ts`, `claude-mods-bridge.ts`), `provider-manager.ts`, `host-service.ts`, and Desktop Qt Host (`HostController.{h,cpp}`).
- Added regression coverage in `packages/host/src/seamless-account-switch.test.ts` (14 files changed, +1278/-63).
