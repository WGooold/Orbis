# Orbis Virtual Microphone for Windows (`ROOT\OrbisVirtualMic`)

Native Windows 10/11 PortCls `WaveRT` virtual microphone loopback miniport (`OrbisVirtualMic.sys` + `OrbisVirtualMic.inf`) paired with `WinVirtualMicController` in `packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`.

## Out-of-the-Box Architecture & Windows Secure Boot Signing

Unlike Windows virtual displays (`drivers/sudovda/`, which uses Microsoft's user-mode `IddCx` / UMDF 2.0 framework so `.cat` catalogs can be signed locally at runtime), Windows audio miniports (`PortCls` / `WaveRT` `.sys`) execute in **Ring-0 kernel mode**. On consumer Windows 10/11 PCs with **Secure Boot** enabled, `ci.dll` requires a **Microsoft Windows Hardware Compatibility Publisher (WHQL Attestation)** signature on `.sys` binaries.

To guarantee zero-click **out-of-the-box** setup for end users without disabling Secure Boot:

1. **Priority 1 — Orbis Native Driver (`drivers/orbis-virtual-mic/OrbisVirtualMic.inf`)**:
   - Build `OrbisVirtualMic.sys` (x64 & ARM64) with WDK 10.0.22621+.
   - Submit the driver CAB to Microsoft Partner Center Hardware Dashboard for WHQL Attestation Signing.
   - Place the signed `OrbisVirtualMic.inf`, `OrbisVirtualMic.cat`, and `OrbisVirtualMic.sys` under `packages/windows-host/drivers/orbis-virtual-mic/`.
2. **Priority 2 — Bundled WHQL Loopback Package (`drivers/vbcable/`)**:
   - When `drivers/orbis-virtual-mic/` is not yet present, `orbis-desktop-helper.exe` (running as `LocalSystem` via `OrbisDesktopService`) automatically registers and provisions the bundled WHQL-signed virtual audio package via `SetupDiCreateDeviceInfoW` + `UpdateDriverForPlugAndPlayDevicesW` on first probe, while snapshotting and immediately restoring all 6 default `eRender`/`eCapture` roles (`eConsole`, `eMultimedia`, `eCommunications`) so the user's physical speakers/headset are never hijacked.
