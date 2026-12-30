param(
    [string]$QtRoot = 'D:\Qt\6.8.3\mingw_64',
    [string]$CompilerRoot = 'D:\Qt\Tools\mingw1310_64',
    [string]$DefaultRelay = 'wss://orbising.com/relay',
    [switch]$Package,
    [switch]$SkipJsBuild,
    [int]$Parallel = 0,
    [string]$InnoCompiler
)
$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$buildDir = Join-Path $repoRoot '.artifacts\windows-host-build'
$artifactRoot = Join-Path $repoRoot '.artifacts\host'
$packageSucceeded = $false
$savedPath = $env:Path
try {
    # 半删比不删更糟：先确认没有进程正从产物目录里跑，再动它。
    # （Orbis Host 自己、以及任何从该目录启动的 Codex Desktop 都会锁住 exe/dll。）
    $blockers = @()
    foreach ($process in @(Get-Process -ErrorAction SilentlyContinue)) {
        try {
            $path = $process.Path
            if ($path -and $path.StartsWith($artifactRoot, [StringComparison]::OrdinalIgnoreCase)) {
                $blockers += "$($process.ProcessName)($($process.Id))"
            }
        } catch { }
    }
    if ($blockers.Count -gt 0) {
        throw "进程正在从产物目录运行，无法替换：$($blockers -join ', ')。请先关闭 Orbis Host，再重新构建。"
    }
    if (Test-Path -LiteralPath $artifactRoot) { Remove-Item -LiteralPath $artifactRoot -Recurse -Force }
    $env:Path = "$CompilerRoot\bin;$QtRoot\bin;$savedPath"
    if (!(Test-Path -LiteralPath "$QtRoot\bin\windeployqt.exe")) { throw 'Qt 6.8.3 is missing. Run windows-host-setup.ps1 first.' }
    if (!(Test-Path -LiteralPath "$CompilerRoot\bin\g++.exe")) { throw 'Matching MinGW 13.1 toolchain is missing.' }
    $ninja = (Get-Command ninja.exe -ErrorAction Stop).Source
    Push-Location $repoRoot
    try {
        node -p 'process.execPath'
        if (!$SkipJsBuild) {
            npm run build
            if ($LASTEXITCODE -ne 0) { throw 'Host build failed' }
        }
        $buildJobs = if ($Parallel -gt 0) { $Parallel } elseif ($env:GITHUB_ACTIONS -eq 'true') { [Math]::Max(2, [Environment]::ProcessorCount) } else { 2 }
        $cmakeLauncherArgs = @()
        if ($env:SCCACHE_PATH -and (Test-Path -LiteralPath $env:SCCACHE_PATH)) {
            $cmakeLauncherArgs += @("-DCMAKE_C_COMPILER_LAUNCHER=$env:SCCACHE_PATH", "-DCMAKE_CXX_COMPILER_LAUNCHER=$env:SCCACHE_PATH")
        }
        cmake -S packages/windows-host -B $buildDir -G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_PREFIX_PATH=$QtRoot" "-DCMAKE_CXX_COMPILER=$CompilerRoot/bin/g++.exe" "-DCMAKE_MAKE_PROGRAM=$ninja" "-DORBIS_DEFAULT_RELAY=$DefaultRelay" @cmakeLauncherArgs
        if ($LASTEXITCODE -ne 0) { throw 'CMake configuration failed' }
        cmake --build $buildDir --parallel $buildJobs
        if ($LASTEXITCODE -ne 0) { throw 'Qt build failed' }
        # Keep the failing test's own output: the default 1024-byte cap truncated the report to
        # nothing for installer-update, which hid the Windows-only failure twice.
        $ctestJobs = [Math]::Min(4, $buildJobs)
        ctest --test-dir $buildDir --parallel $ctestJobs --output-on-failure --test-output-size-failed 200000
        $nativeTestExit = $LASTEXITCODE
        $diagnosticLog = Join-Path $buildDir 'diagnostic-log.txt'
        if (Test-Path -LiteralPath $diagnosticLog) { Get-Content -LiteralPath $diagnosticLog }
        if ($nativeTestExit -ne 0) {
            $testLog = Join-Path $buildDir 'Testing\Temporary\LastTest.log'
            $txtLogs = @(Get-ChildItem -LiteralPath $buildDir -Filter '*.txt' -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'CMakeCache.txt' -and $_.Name -notlike 'install_manifest*' } | ForEach-Object { $_.FullName })
            foreach ($log in (@($testLog) + $txtLogs | Select-Object -Unique)) {
                if (!(Test-Path -LiteralPath $log)) { continue }
                Select-String -LiteralPath $log -Pattern 'FAIL!|QFATAL|Actual |Expected |Loc:' | ForEach-Object { Write-Output $_.Line }
                if ($env:GITHUB_ACTIONS -eq 'true') {
                    $evidence = Join-Path $repoRoot '.artifacts\windows-native-test-diagnostics'
                    New-Item -ItemType Directory -Path $evidence -Force | Out-Null
                    Copy-Item -LiteralPath $log -Destination $evidence
                }
            }
            throw 'Native tests failed'
        }
        if ($Package) {
            # Fresh directory per packaging run: no stale dependency can silently survive an upgrade.
            $releaseRoot = $artifactRoot
            $stage = Join-Path $releaseRoot 'OrbisHost'
            New-Item -ItemType Directory -Path $stage -Force | Out-Null
            Copy-Item -LiteralPath "$buildDir\OrbisHost.exe" -Destination $stage
            Copy-Item -LiteralPath "$buildDir\orbis-desktop-helper.exe" -Destination $stage
            Copy-Item -LiteralPath "$buildDir\OrbisVirtualCamera.dll" -Destination $stage
            if (Test-Path -LiteralPath "$repoRoot\packages\windows-host\drivers") {
                Copy-Item -LiteralPath "$repoRoot\packages\windows-host\drivers" -Destination "$stage\drivers" -Recurse -Force
            } elseif (Test-Path -LiteralPath "$buildDir\drivers") {
                Copy-Item -LiteralPath "$buildDir\drivers" -Destination "$stage\drivers" -Recurse -Force
            }
            & "$QtRoot\bin\windeployqt.exe" --release --compiler-runtime --no-translations --verbose 0 --qmldir "$repoRoot\packages\windows-host\src\qml" "$stage\OrbisHost.exe"
            if ($LASTEXITCODE -ne 0) { throw 'Qt deployment failed' }
            node scripts/prune-deployed-qt.mjs "$stage" --qml-source "$repoRoot\packages\windows-host\src\qml"
            if ($LASTEXITCODE -ne 0) { throw 'Qt bundle pruning failed' }
            node scripts/package-host-runtime.mjs "$stage\runtime"
            if ($LASTEXITCODE -ne 0) { throw 'Runtime packaging failed' }
            # Codex Desktop 包装器的入口必须是 PE（桌面版不带 shell 启动 CLI），
            # 所以它随运行时一起编译并放进 runtime\bin。
            $launcherBin = Join-Path $stage 'runtime\bin'
            New-Item -ItemType Directory -Path $launcherBin -Force | Out-Null
            & "$CompilerRoot\bin\g++.exe" -O2 -o (Join-Path $launcherBin 'codex-launcher.exe') "$repoRoot\packages\host\native\codex-launcher.c" -lshell32
            if ($LASTEXITCODE -ne 0) { throw 'Codex desktop wrapper launcher build failed' }
            # 桌面版启动时会传带引号的 JSON（--startup-client-info），参数丢引号会让它停在
            # 「组织设置无法加载」。这条冒烟检查钉住「参数原样转发」：`_wspawnv` 转发会把引号剥掉。
            $probeDir = Join-Path $releaseRoot 'wrapper-smoke'
            New-Item -ItemType Directory -Path $probeDir -Force | Out-Null
            $probeDump = Join-Path $probeDir 'argv-probe.mjs'
            Set-Content -LiteralPath $probeDump -Encoding ascii -Value 'process.stdout.write(JSON.stringify(process.argv.slice(2)));'
            $probeRunner = Join-Path $probeDir 'launcher-argv-smoke.mjs'
            $probeSource = @'
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const [launcher, dump] = process.argv.slice(2);
const info = JSON.stringify({ name: "codex_desktop", title: "Codex Desktop", version: "0" });
const result = spawnSync(launcher, ["app-server", "--startup-client-info", info], {
  env: { ...process.env, ORBIS_CODEX_WRAPPER_NODE: process.execPath, ORBIS_CODEX_WRAPPER_SCRIPT: dump },
  encoding: "utf8", timeout: 15_000, windowsHide: true,
});
const expected = JSON.stringify(["app-server", "--startup-client-info", info]);
if (result.status !== 0 || result.stdout?.trim() !== expected) {
  console.error(`launcher argv smoke failed: status=${result.status} error=${result.error ?? ""} stdout=${result.stdout} stderr=${result.stderr}`);
  process.exit(1);
}

// CODEX-DESKTOP-BOOTSTRAP-01: as from the Start menu, use the actual PE and
// bundled Node with no wrapper overrides and no package scope at the staged .js.
const runtime = dirname(dirname(launcher));
const installedHost = join(runtime, "packages", "host", "dist");
const { stageCodexWrapper } = await import(pathToFileURL(join(installedHost, "codex-desktop-launcher.js")).href);
const root = mkdtempSync(join(tmpdir(), "orbis-codex-bootstrap-"));
try {
  const fixture = join(root, "Host install's fixture");
  mkdirSync(fixture);
  writeFileSync(join(fixture, "package.json"), '{"type":"module"}');
  const script = join(fixture, "entry.js");
  // Load the actual packaged implementation and its imports, but do not run
  // real Codex or let its recovery path write to the user's registry.
  writeFileSync(script, [
    `import ${JSON.stringify(pathToFileURL(join(installedHost, "codex-desktop-wrapper.js")).href)};`,
    'export function main(argv) { process.stdout.write(JSON.stringify({ argv, endpoint: process.env.ORBIS_CODEX_DESKTOP_ENDPOINT })); }',
  ].join("\n"));
  const endpoint = join(root, "custom state", "codex-desktop-endpoint.json");
  const staged = stageCodexWrapper({ launcher, node: join(runtime, "node", "node.exe"), script }, join(root, "Orbis wrapper"), endpoint, "win32");
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(NODE_OPTIONS|CODEX_CLI_PATH|ORBIS_CODEX_)/i.test(key)) delete env[key];
  }
  env.NODE_OPTIONS = "--no-experimental-detect-module";
  const argv = ["app-server", "--print-startup-config", "--startup-client-info", info];
  const shell = spawnSync(staged.launcher, argv, { env, encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (shell.status !== 0 || shell.stdout?.trim() !== JSON.stringify({ argv, endpoint }) || shell.stderr?.trim() !== "") {
    throw new Error(`staged launcher smoke failed: status=${shell.status} error=${shell.error ?? ""} stdout=${shell.stdout} stderr=${shell.stderr}`);
  }
  console.log("Verified the staged Codex Desktop launcher without JS syntax detection or Host overrides.");
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
'@
            Set-Content -LiteralPath $probeRunner -Encoding ascii -Value $probeSource
            node $probeRunner (Join-Path $launcherBin 'codex-launcher.exe') $probeDump
            if ($LASTEXITCODE -ne 0) { throw 'Codex desktop wrapper launch smoke failed' }
            Copy-Item -LiteralPath "$repoRoot\LICENSE" -Destination $stage
            Copy-Item -LiteralPath "$repoRoot\packages\windows-host\README.md" -Destination "$stage\README.md"
            Copy-Item -LiteralPath "$repoRoot\packages\windows-host\THIRD-PARTY-NOTICES.md" -Destination $stage
            Copy-Item -LiteralPath "$repoRoot\packages\windows-host\licenses" -Destination "$stage\licenses" -Recurse
            Copy-Item -LiteralPath "$CompilerRoot\licenses" -Destination "$stage\licenses\mingw" -Recurse
            $smokeDir = Join-Path $releaseRoot 'smoke'
            New-Item -ItemType Directory -Path $smokeDir -Force | Out-Null
            # Remove development tooling from PATH when checking the portable package.
            $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
            $testProcess = Start-Process -FilePath "$stage\OrbisHost.exe" -ArgumentList '--smoke-test','--smoke-agents','--data-dir',('"' + $smokeDir + '"'),'--screenshot',('"' + $releaseRoot + '\preview.png"') -WindowStyle Hidden -PassThru -Wait -RedirectStandardError "$smokeDir\qml.log"
            $env:Path = "$CompilerRoot\bin;$QtRoot\bin;$savedPath"
            if ($testProcess.ExitCode -ne 0) {
                foreach ($diagnostic in @('qml.log', 'smoke-result.json')) {
                    $diagnosticPath = Join-Path $smokeDir $diagnostic
                    if (Test-Path -LiteralPath $diagnosticPath) { Get-Content -LiteralPath $diagnosticPath | Write-Output }
                }
                throw "Packaged app smoke test failed: $($testProcess.ExitCode). Diagnostics printed above."
            }
            Get-ChildItem -LiteralPath $releaseRoot -File -Filter 'preview.png.*.png' -ErrorAction SilentlyContinue | Remove-Item -Force
            foreach ($requiredNative in @('OrbisHost.exe', 'orbis-desktop-helper.exe', 'OrbisVirtualCamera.dll', 'drivers\sudovda\SudoVDA.inf', 'drivers\sudovda\SudoVDA.dll', 'drivers\sudovda\sudovda.cat', 'runtime\bin\codex-launcher.exe')) {
                $requiredPath = Join-Path $stage $requiredNative
                if (!(Test-Path -LiteralPath $requiredPath)) {
                    throw "Packaged Host stage missing required native component: $requiredNative"
                }
            }
            # Bind installer cleanup support to this exact executable; stale markers after a downgrade
            # must not send an unknown option to an older Qt app (which may show an error dialog).
            [IO.File]::WriteAllText((Join-Path $stage 'installer-update-v1.sha256'), (Get-FileHash -LiteralPath "$stage\OrbisHost.exe" -Algorithm SHA256).Hash.ToLowerInvariant() + "`n", [Text.Encoding]::ASCII)
            $archive = Join-Path $releaseRoot 'OrbisHost-0.1.37-windows-x64.zip'
            $sevenZip = (Get-Command '7z.exe' -ErrorAction SilentlyContinue)?.Source
            if (!$sevenZip -and (Test-Path -LiteralPath 'C:\Program Files\7-Zip\7z.exe')) {
                $sevenZip = 'C:\Program Files\7-Zip\7z.exe'
            }
            if ($sevenZip) {
                & $sevenZip a -tzip -mx=5 -mmt=on $archive $stage | Out-Null
                if ($LASTEXITCODE -ne 0) { throw 'Portable ZIP compression failed' }
            } else {
                Compress-Archive -LiteralPath $stage -DestinationPath $archive
            }
            [IO.File]::WriteAllText("$archive.sha256", (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + (Split-Path -Leaf $archive) + "`n", [Text.Encoding]::ASCII)
            if ($InnoCompiler) {
                # Inno's file reader still encounters MAX_PATH with nested npm packages.
                # A temporary drive alias shortens source paths without changing the payload.
                $installerDrive = $null
                try {
                    foreach ($letter in 90..68) {
                        $candidate = ([char]$letter).ToString() + ':'
                        if (Test-Path -LiteralPath ($candidate + '\')) { continue }
                        & "$env:SystemRoot\System32\subst.exe" $candidate $stage
                        if ($LASTEXITCODE -eq 0) { $installerDrive = $candidate; break }
                    }
                    if (!$installerDrive) { throw 'No drive letter available for installer staging' }
                    $nativeList = Join-Path $buildDir 'host-native.txt'
                    $nativeFiles = Get-ChildItem -LiteralPath $stage -Recurse -File -Include '*.exe','*.dll','*.node' |
                        ForEach-Object { [IO.Path]::GetRelativePath($stage, $_.FullName) }
                    [IO.File]::WriteAllLines($nativeList, [string[]]$nativeFiles, [Text.Encoding]::UTF8)
                    & $InnoCompiler '/Qp' "/DNativeList=$nativeList" "/DStageDir=$installerDrive" "/DOutputDir=$releaseRoot" "$repoRoot\packages\windows-host\installer\OrbisHost.iss"
                    if ($LASTEXITCODE -ne 0) { throw 'Installer build failed' }
                } finally {
                    if ($installerDrive) { & "$env:SystemRoot\System32\subst.exe" $installerDrive /D }
                }
                $installer = Join-Path $releaseRoot 'OrbisHost-0.1.37-windows-x64-setup.exe'
                [IO.File]::WriteAllText("$installer.sha256", (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + (Split-Path -Leaf $installer) + "`n", [Text.Encoding]::ASCII)
            }
            Write-Output "Portable release: $archive"
            Write-Output "Executable: $stage\OrbisHost.exe"
            $packageSucceeded = $true
        }
    } finally { Pop-Location }
} finally {
    if (Test-Path -LiteralPath $buildDir) {
        Remove-Item -LiteralPath $buildDir -Recurse -Force
    }
    if ($Package -and -not $packageSucceeded -and (Test-Path -LiteralPath $artifactRoot)) {
        Remove-Item -LiteralPath $artifactRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    $env:Path = $savedPath
}
