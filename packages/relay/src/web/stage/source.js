// Static excerpts from packages/windows-host/macos/stage/StageWindowManager.swift:301
export const swift = `func currentTarget() -> StageCaptureTarget? {
    lock.lock()
    defer { lock.unlock() }
    return activeTarget
}

func currentDisplay() -> StageDisplay? {
    lock.lock()
    defer { lock.unlock() }
    return display
}

func updateTarget(_ target: StageCaptureTarget?) {
    lock.lock()
    activeTarget = target
    lock.unlock()
}

func nextOpenAppGeneration() -> UInt64 {
    lock.lock()
    openAppGeneration &+= 1
    activeOpenAppGen = 0
    let gen = openAppGeneration
    lock.unlock()
    return gen
`
// packages/host/src/stage/stage-controller.ts:67
export const ts = `export interface StageConfigureOutcome {
  state: RemoteDesktopStageState;
  displayId?: string | undefined;
  superseded?: boolean | undefined;
  error?: string | undefined;
}

interface StageOwner {
  deviceId: string;
  sessionId: string;
}

interface RecentStageWindow {
  windowId: string;
  pid: number;
  appName: string;
  bundleId?: string;
}
`
