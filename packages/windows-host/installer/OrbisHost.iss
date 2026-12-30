#ifndef StageDir
  #error StageDir is required
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif
[Setup]
AppId={{7D5CE083-9F47-48CA-B802-CC14F269FAE1}
AppName=Orbis Host
AppVersion=0.1.37
AppPublisher=Orbis
AppPublisherURL=https://github.com/WGooold/Orbis
DefaultDirName={localappdata}\Programs\Orbis Host
DefaultGroupName=Orbis
PrivilegesRequired=admin
PrivilegesRequiredOverridesAllowed=commandline dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename=OrbisHost-0.1.37-windows-x64-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupIconFile=..\src\assets\orbis.ico
UninstallDisplayIcon={app}\OrbisHost.exe
CloseApplications=no
RestartApplications=no

[Files]
Source: "inspect-installation.ps1"; Flags: dontcopy
Source: "{#NativeList}"; Flags: dontcopy
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs overwritereadonly uninsremovereadonly

[Tasks]
Name: desktopicon; Description: "Create a desktop shortcut"; Flags: unchecked

[Icons]
Name: "{group}\Orbis Host"; Filename: "{app}\OrbisHost.exe"
Name: "{userdesktop}\Orbis Host"; Filename: "{app}\OrbisHost.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\OrbisHost.exe"; Parameters: "{code:PostInstallHostLaunchParams}"; Description: "Launch Orbis Host"; Flags: nowait postinstall runasoriginaluser skipifsilent; Check: not RelaunchAfterUpdate

[Code]
type
  TServiceStatus = record
    dwServiceType: LongWord;
    dwCurrentState: LongWord;
    dwControlsAccepted: LongWord;
    dwWin32ExitCode: LongWord;
    dwServiceSpecificExitCode: LongWord;
    dwCheckPoint: LongWord;
    dwWaitHint: LongWord;
  end;

var
  InspectionExtracted: Boolean;
  ProvisionDeclinedDuringSetup: Boolean;

function RelaunchAfterUpdate: Boolean;
begin
  Result := ExpandConstant('{param:ORBISRELAUNCH|0}') = '1';
end;

function PostInstallHostLaunchParams(Param: String): String;
begin
  if ProvisionDeclinedDuringSetup then
    Result := '--skip-provision-prompt'
  else
    Result := '';
end;

function SupportsInstallerCleanup(const InstalledHost: String): Boolean;
var
  SupportedHash: AnsiString;
begin
  { A downgraded executable must not inherit a newer install's capability marker. }
  Result := LoadStringFromFile(ExpandConstant('{app}\installer-update-v1.sha256'), SupportedHash);
  if Result then
    Result := CompareText(Trim(String(SupportedHash)), GetSHA256OfFile(InstalledHost)) = 0;
end;

function NativeAttributes(Path: String): LongWord;
  external 'GetFileAttributesW@kernel32.dll stdcall';
function OpenForReplacement(Path: String; Access, Share, Security, Disposition, Flags, Template: LongWord): THandle;
  external 'CreateFileW@kernel32.dll stdcall';
function CloseNativeHandle(Handle: THandle): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';
function OpenSCManagerNative(lpMachineName, lpDatabaseName: THandle; dwDesiredAccess: LongWord): THandle;
  external 'OpenSCManagerW@advapi32.dll stdcall';
function OpenServiceNative(hSCManager: THandle; lpServiceName: String; dwDesiredAccess: LongWord): THandle;
  external 'OpenServiceW@advapi32.dll stdcall';
function QueryServiceStatusNative(hService: THandle; var lpServiceStatus: TServiceStatus): Boolean;
  external 'QueryServiceStatus@advapi32.dll stdcall';
function ControlServiceNative(hService: THandle; dwControl: LongWord; var lpServiceStatus: TServiceStatus): Boolean;
  external 'ControlService@advapi32.dll stdcall';
function CloseServiceHandleNative(hSCObject: THandle): Boolean;
  external 'CloseServiceHandle@advapi32.dll stdcall';

const
  DeleteAccess = $10000;
  WriteAccess = $40000000;
  ShareAll = 7;
  OpenExisting = 3;
  ReadOnlyAttribute = 1;
  ScManagerConnect = $0001;
  ServiceQueryStatus = $0004;
  ServiceStop = $0020;
  ServiceControlStop = $00000001;
  ServiceStopped = $00000001;
  ServiceStopPending = $00000003;

function CanReplaceInstalledFile(const Path: String): Boolean;
var
  Handle: THandle;
  Access: LongWord;
begin
  if not FileExists(Path) then begin
    Result := True;
    Exit;
  end;
  Access := DeleteAccess;
  if (NativeAttributes(Path) and ReadOnlyAttribute) = 0 then Access := Access or WriteAccess;
  Handle := OpenForReplacement(Path, Access, ShareAll, 0, OpenExisting, 0, 0);
  if Handle = THandle(-1) then begin
    Result := False;
    Exit;
  end;
  CloseNativeHandle(Handle);
  Result := True;
end;

function IsDesktopServiceRegisteredForApp(const InstalledHelper: String): Boolean;
var
  ServiceImagePath, LowerImage, LowerQuoted, LowerUnquoted: String;
begin
  Result := False;
  if not RegQueryStringValue(HKLM, 'SYSTEM\CurrentControlSet\Services\OrbisDesktopService', 'ImagePath', ServiceImagePath) then
    Exit;
  LowerImage := AnsiLowerCase(Trim(ServiceImagePath));
  LowerQuoted := '"' + AnsiLowerCase(InstalledHelper) + '"';
  LowerUnquoted := AnsiLowerCase(InstalledHelper);
  Result := (Pos(LowerQuoted + ' ', LowerImage) = 1) or
            (LowerImage = LowerQuoted) or
            (Pos(LowerUnquoted + ' ', LowerImage) = 1) or
            (LowerImage = LowerUnquoted);
end;

function StopInstalledDesktopServiceForApp(const InstalledHelper: String): Boolean;
var
  Scm, Svc: THandle;
  Status: TServiceStatus;
  Attempt: Integer;
begin
  if not FileExists(InstalledHelper) then begin
    Result := True;
    Exit;
  end;
  // ADR-0075 HOST-UPDATE-03: stop OrbisDesktopService directly via Win32 SCM without executing any binary inside {app}.
  if IsDesktopServiceRegisteredForApp(InstalledHelper) then begin
    Scm := OpenSCManagerNative(0, 0, ScManagerConnect);
    if Scm <> 0 then begin
      Svc := OpenServiceNative(Scm, 'OrbisDesktopService', ServiceStop or ServiceQueryStatus);
      if Svc <> 0 then begin
        if QueryServiceStatusNative(Svc, Status) and (Status.dwCurrentState <> ServiceStopped) then begin
          Log(Format('Stopping OrbisDesktopService via Win32 SCM (state=%d).', [Status.dwCurrentState]));
          if Status.dwCurrentState <> ServiceStopPending then begin
            if ControlServiceNative(Svc, ServiceControlStop, Status) then
              Log('Sent SERVICE_CONTROL_STOP to OrbisDesktopService via Win32 SCM.')
            else
              Log('ControlService(SERVICE_CONTROL_STOP) returned false for OrbisDesktopService.');
          end;
          for Attempt := 1 to 100 do begin
            if QueryServiceStatusNative(Svc, Status) and (Status.dwCurrentState = ServiceStopped) then begin
              Log('OrbisDesktopService reached SERVICE_STOPPED via Win32 SCM.');
              Break;
            end;
            Sleep(100);
          end;
        end;
        CloseServiceHandleNative(Svc);
      end;
      CloseServiceHandleNative(Scm);
    end;
  end;
  if CanReplaceInstalledFile(InstalledHelper) then begin
    Result := True;
    Exit;
  end;
  if not IsDesktopServiceRegisteredForApp(InstalledHelper) then begin
    Result := False;
    Exit;
  end;
  // Also allows non-elevated /CURRENTUSER updates to wait out OrbisDesktopService's 8s idle auto-stop window.
  for Attempt := 1 to 100 do begin
    if CanReplaceInstalledFile(InstalledHelper) then begin
      Result := True;
      Exit;
    end;
    Sleep(100);
  end;
  Result := CanReplaceInstalledFile(InstalledHelper);
end;

function RunInstallationInspector(const Mode: String; const WaitPid: Integer; var Details: String): Integer;
var
  AppDir, ReportPath, Params: String;
  Report: AnsiString;
begin
  Result := 11;
  Details := '';
  try
    if not InspectionExtracted then begin
      ExtractTemporaryFile('inspect-installation.ps1');
      InspectionExtracted := True;
    end;
    AppDir := ExpandConstant('{app}');
    ReportPath := ExpandConstant('{tmp}\orbis-installation-inspection.txt');
    DeleteFile(ReportPath);
    { A trailing dot avoids escaping the closing quote for a drive root. }
    Params := '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' +
      ExpandConstant('{tmp}\inspect-installation.ps1') + '" -InstallDir "' + AddBackslash(AppDir) +
      '." -ReportPath "' + ReportPath + '" -Mode ' + Mode;
    if WaitPid > 0 then
      Params := Params + ' -WaitPid ' + IntToStr(WaitPid);
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params, '', SW_HIDE,
      ewWaitUntilTerminated, Result) then Result := 11;
    if (Result <> 0) and LoadStringFromFile(ReportPath, Report) then Details := Trim(UTF8Decode(Report));
  except
    Log('Orbis installation inspection could not run.');
    Result := 11;
  end;
end;

function PrepareOldHost: String;
var
  ExitCode, Inspection, WaitPid: Integer;
  InstalledHost, InstalledHelper, Details, ShellDetails: String;
begin
  Result := '';
  InstalledHost := ExpandConstant('{app}\OrbisHost.exe');
  InstalledHelper := ExpandConstant('{app}\orbis-desktop-helper.exe');
  if not FileExists(InstalledHost) and not DirExists(ExpandConstant('{app}\runtime')) then Exit;

  WaitPid := StrToIntDef(ExpandConstant('{param:ORBISWAITPID|0}'), 0);
  { ADR-0075 HOST-UPDATE-03: a verified idle install can be repaired without executing old code. }
  Inspection := RunInstallationInspector('Inspect', WaitPid, Details);
  if Inspection = 0 then begin
    if not StopInstalledDesktopServiceForApp(InstalledHelper) then begin
      Result := '无法停止旧版 OrbisDesktopService 后台服务或文件仍被占用，未覆盖安装。请以管理员身份重试。';
      Exit;
    end;
    Log('Orbis installation is idle; continuing without old Host cleanup.');
    Exit;
  end;
  if Inspection <> 10 then begin
    Result := '无法确认旧安装的后台是否已退出，未覆盖文件。' + #13#10 + Details;
    Exit;
  end;
  if WizardSilent or (ExpandConstant('{param:ORBISHOSTCLOSED|0}') = '1') then begin
    Result := '仍有后台运行，未覆盖文件。请关闭以下进程后重试：' + #13#10 + Details;
    Exit;
  end;
  if SuppressibleMsgBox('停止后台并安装新版 Host？' + #13#10 + #13#10 +
    '手机连接将断开，Orbis 管理的相关后台将停止，正在执行的任务可能中断。' + #13#10 + Details,
    mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) <> IDYES then begin
    Result := '安装已取消。';
    Exit;
  end;
  ExitCode := 1;
  try
    if SupportsInstallerCleanup(InstalledHost) then
      if not Exec(InstalledHost, '--prepare-update-confirmed', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) then
        ExitCode := -1;
  except
    ExitCode := -1;
  end;
  Log(Format('Old Host cleanup returned %d; rechecking running processes.', [ExitCode]));
  Inspection := RunInstallationInspector('Inspect', 0, Details);
  if (Inspection = 10) and (ExitCode <> 0) and
     (RunInstallationInspector('CheckShellOnly', 0, ShellDetails) = 12) then begin
    if SuppressibleMsgBox('旧版 Host 核心已退出，但界面进程未能自行关闭（旧版运行文件可能已损坏）：' + #13#10 +
      ShellDetails + #13#10 + #13#10 + '是否结束该旧版 OrbisHost.exe 进程并继续修复安装？',
      mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) = IDYES then begin
      RunInstallationInspector('StopShellOnly', 0, ShellDetails);
      Inspection := RunInstallationInspector('Inspect', 0, Details);
    end;
  end;
  if Inspection = 0 then begin
    if not StopInstalledDesktopServiceForApp(InstalledHelper) then
      Result := '无法停止旧版 OrbisDesktopService 后台服务或文件仍被占用，未覆盖安装。请以管理员身份重试。';
  end else if Inspection = 10 then
    Result := '仍有后台运行，未覆盖文件。请关闭以下进程后重试：' + #13#10 + Details
  else
    Result := '无法确认剩余后台是否已退出，未覆盖文件。' + #13#10 + Details;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Files: TArrayOfString;
  I: Integer;
  Path: String;
begin
  Result := PrepareOldHost;
  if (Result <> '') or not DirExists(ExpandConstant('{app}')) then Exit;

  { Inno rollback removes new modules but does not restore overwritten ones. Probe before copying. }
  Result := '无法检查 Host 程序文件，未覆盖安装。';
  if not FileExists(ExpandConstant('{tmp}\host-native.txt')) then
    ExtractTemporaryFile('host-native.txt');
  if not LoadStringsFromFile(ExpandConstant('{tmp}\host-native.txt'), Files) or (GetArrayLength(Files) = 0) then Exit;
  for I := 0 to GetArrayLength(Files) - 1 do begin
    Path := AddBackslash(ExpandConstant('{app}')) + Files[I];
    if not CanReplaceInstalledFile(Path) then begin
      Result := '无法替换文件：' + Files[I] + '。未覆盖安装，请关闭占用程序或检查权限后重试。';
      Log(Result);
      Exit;
    end;
  end;
  Result := '';
end;

function ExecUserNode(const NodeExe, Params: String; var ResultCode: Integer): Boolean;
begin
  Result := False;
  if IsAdminInstallMode and not WizardSilent then
    Result := ExecAsOriginalUser(NodeExe, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  if not Result then
    Result := Exec(NodeExe, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ExitCode: Integer;
  NeedsPerUserCameraFallback: Boolean;
  RuntimeRoot, HelperExe, CameraDll: String;
begin
  if CurStep <> ssPostInstall then Exit;
  RuntimeRoot := ExpandConstant('{app}\runtime');
  HelperExe := ExpandConstant('{app}\orbis-desktop-helper.exe');
  CameraDll := ExpandConstant('{app}\OrbisVirtualCamera.dll');
  { CODEX-DESKTOP-BOOTSTRAP-01: repair a registered legacy bootstrap before the user opens Codex from Start. }
  ExitCode := -1;
  if not ExecUserNode(RuntimeRoot + '\node\node.exe',
    '"' + RuntimeRoot + '\packages\host\dist\codex-desktop-launcher.js" --repair-windows-entry',
    ExitCode) or (ExitCode <> 0) then
    Log('Could not refresh the registered Orbis Codex Desktop bootstrap.');
  ExitCode := -1;
  if not ExecUserNode(RuntimeRoot + '\node\node.exe',
    '"' + RuntimeRoot + '\packages\host\dist\pi-integration-install.js" "' + RuntimeRoot + '\packages\pi-extension"',
    ExitCode) or (ExitCode <> 0) then
    RaiseException('Could not register Orbis with Pi. Check the current user''s Pi configuration.');
  ExitCode := -1;
  if not ExecUserNode(RuntimeRoot + '\node\node.exe',
    '"' + RuntimeRoot + '\packages\host\dist\codex-shim-install.js" --install "' + RuntimeRoot + '"',
    ExitCode) or (ExitCode <> 0) then
    RaiseException('Could not install the Codex terminal shim.');
  ExitCode := -1;
  if not ExecUserNode(RuntimeRoot + '\node\node.exe',
    '"' + RuntimeRoot + '\packages\host\dist\claude-integration-install.js" "' + RuntimeRoot + '\packages\claude-mod" --settings "' + ExpandConstant('{localappdata}\Orbis\Orbis Host\settings.ini') + '"',
    ExitCode) or (ExitCode <> 0) then
    Log('Could not register Orbis with Claude Code. The desktop app will retry when opened.');
  // Provision OrbisDesktopService (LocalSystem + TokenUIAccess=1), Stage virtual display driver (SudoVDA),
  // UDP P2P firewall allowance, and machine-wide HKLM OrbisVirtualCamera.dll before launching OrbisHost.exe
  // so Setup is the sole UAC owner.
  ProvisionDeclinedDuringSetup := False;
  NeedsPerUserCameraFallback := False;
  if FileExists(HelperExe) then begin
    if IsAdminInstallMode or IsAdmin then begin
      ExitCode := -1;
      if not Exec(HelperExe, '--provision-system --quiet', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
        Log(Format('Could not provision Orbis Windows system components (exit=%d).', [ExitCode]));
    end else begin
      ExitCode := -1;
      if not Exec(HelperExe, '--check-provisioned', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then begin
        if WizardSilent then begin
          NeedsPerUserCameraFallback := True;
        end else begin
          ExitCode := -1;
          if not ShellExec('runas', HelperExe, '--provision-system --quiet', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then begin
            Log(Format('Elevated Orbis Windows system provisioning was skipped or failed (exit=%d).', [ExitCode]));
            ExitCode := -1;
            if not Exec(HelperExe, '--check-provisioned', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then begin
              ProvisionDeclinedDuringSetup := True;
              NeedsPerUserCameraFallback := True;
            end;
          end;
        end;
      end;
    end;
  end else if FileExists(CameraDll) then begin
    ExitCode := -1;
    if not Exec(ExpandConstant('{sys}\regsvr32.exe'), '/s "' + CameraDll + '"', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
      Log(Format('Could not register OrbisVirtualCamera.dll during post-install (exit=%d).', [ExitCode]));
  end;
  // Non-elevated /CURRENTUSER fallback ONLY when machine-wide provisioning is actually absent:
  // register OrbisVirtualCamera.dll into HKCU\Software\Classes without creating a shadow on an already-provisioned install.
  if not (IsAdminInstallMode or IsAdmin) and NeedsPerUserCameraFallback and FileExists(CameraDll) then begin
    ExitCode := -1;
    if not Exec(ExpandConstant('{sys}\regsvr32.exe'), '/s "' + CameraDll + '"', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
      Log(Format('Could not register per-user OrbisVirtualCamera.dll fallback during post-install (exit=%d).', [ExitCode]));
  end;
  if RelaunchAfterUpdate then begin
    ExitCode := -1;
    if not ExecAsOriginalUser(ExpandConstant('{app}\OrbisHost.exe'), PostInstallHostLaunchParams(''), '', SW_SHOWNORMAL, ewNoWait, ExitCode) then
      Exec(ExpandConstant('{app}\OrbisHost.exe'), PostInstallHostLaunchParams(''), '', SW_SHOWNORMAL, ewNoWait, ExitCode);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  ExitCode: Integer;
  RuntimeRoot, HelperExe, CameraDll: String;
begin
  if CurUninstallStep <> usUninstall then Exit;
  RuntimeRoot := ExpandConstant('{app}\runtime');
  HelperExe := ExpandConstant('{app}\orbis-desktop-helper.exe');
  CameraDll := ExpandConstant('{app}\OrbisVirtualCamera.dll');
  if FileExists(HelperExe) then begin
    ExitCode := -1;
    if not Exec(HelperExe, '--unprovision-user --quiet', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
      Log(Format('Could not unprovision per-user Orbis virtual camera registration (exit=%d).', [ExitCode]));
    if IsAdminInstallMode or IsAdmin then begin
      StopInstalledDesktopServiceForApp(HelperExe);
      ExitCode := -1;
      if not Exec(HelperExe, '--unprovision-system --quiet', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
        Log(Format('Could not unprovision Orbis Windows system components during uninstall (exit=%d).', [ExitCode]));
    end else begin
      ExitCode := -1;
      if Exec(HelperExe, '--check-needs-unprovision', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) and (ExitCode = 0) then begin
        if UninstallSilent then begin
          Log('Machine-level Orbis components belong to this /CURRENTUSER install, but silent non-admin uninstall cannot prompt for elevation.');
        end else begin
          ExitCode := -1;
          if not ShellExec('runas', HelperExe, '--unprovision-system --quiet', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
            Log(Format('Elevated unprovision during /CURRENTUSER uninstall was skipped or failed (exit=%d).', [ExitCode]));
        end;
      end;
    end;
  end else if FileExists(CameraDll) then begin
    ExitCode := -1;
    if not Exec(ExpandConstant('{sys}\regsvr32.exe'), '/u /s "' + CameraDll + '"', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
      Log(Format('Could not unregister OrbisVirtualCamera.dll during uninstall (exit=%d).', [ExitCode]));
  end;
  if FileExists(RuntimeRoot + '\packages\host\dist\pi-integration-install.js') then begin
    ExitCode := -1;
    if not Exec(RuntimeRoot + '\node\node.exe',
      '"' + RuntimeRoot + '\packages\host\dist\pi-integration-install.js" "' + RuntimeRoot + '\packages\pi-extension" --uninstall',
      '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
      Log('Could not remove the Orbis Pi integration from user settings.');
  end;
  if FileExists(RuntimeRoot + '\packages\host\dist\codex-shim-install.js') then begin
    ExitCode := -1;
    if not Exec(RuntimeRoot + '\node\node.exe',
      '"' + RuntimeRoot + '\packages\host\dist\codex-shim-install.js" --uninstall',
      '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
      Log('Could not remove the Orbis Codex terminal shim.');
  end;
  if FileExists(RuntimeRoot + '\packages\host\dist\claude-integration-install.js') then begin
    ExitCode := -1;
    if not Exec(RuntimeRoot + '\node\node.exe',
      '"' + RuntimeRoot + '\packages\host\dist\claude-integration-install.js" "' + RuntimeRoot + '\packages\claude-mod" --uninstall',
      '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
      Log('Could not remove the Orbis Claude Code plugin.');
  end;
end;

[UninstallDelete]
; User configuration, Windows-protected activation and pairing records are deliberately retained.

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "OrbisHost"; Flags: uninsdeletevalue
