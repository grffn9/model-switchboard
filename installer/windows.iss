; Builds the Windows installer with Inno Setup 6, from what installer/archive.ts put in dist/:
;   iscc /DVersion=1.2.3 installer\windows.iss
; It installs for the signed-in user only, so it never asks for an administrator.

#ifndef Version
  #error Pass the version: iscc /DVersion=1.2.3 installer\windows.iss
#endif

[Setup]
AppId=io.github.grffn9.model-switchboard
AppName=Model Switchboard
AppVersion={#Version}
AppPublisher=grffn9
AppPublisherURL=https://github.com/grffn9/model-switchboard
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.18362
DefaultDirName={localappdata}\ModelSwitchboard
; The dashboard's data, updates and uninstall all expect this folder.
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
OutputDir=..\dist
OutputBaseFilename=ModelSwitchboard-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=Model Switchboard
; The supervisor is stopped below, the way that lets it finish saving.
CloseApplications=no

[Files]
Source: "..\dist\model-switchboard\*"; DestDir: "{app}\versions\{#Version}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\Model Switchboard"; Filename: "{sys}\conhost.exe"; Parameters: "--headless ""{app}\node.exe"" ""{app}\supervisor.mts"" open"; IconFilename: "{app}\node.exe"

[Registry]
; Node is a console program, so Windows would show it in a window. A headless console host gives it
; a console no one sees.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "ModelSwitchboard"; ValueData: """{sys}\conhost.exe"" --headless ""{app}\node.exe"" ""{app}\supervisor.mts"" run"; Flags: uninsdeletevalue

[UninstallRun]
Filename: "{app}\node.exe"; Parameters: """{app}\supervisor.mts"" stop"; Flags: runhidden; RunOnceId: "stop"

[UninstallDelete]
; Everything but {app}\user, which has the person's keys, sessions and settings. Updates add
; versions Setup doesn't know of.
Type: filesandordirs; Name: "{app}\versions"
Type: filesandordirs; Name: "{app}\downloads"
; With node.exe.old, which is there when the last one was replaced while in use.
Type: files; Name: "{app}\node.exe*"
Type: files; Name: "{app}\supervisor.mts"
Type: files; Name: "{app}\current.json"
Type: dirifempty; Name: "{app}"

[Code]
var
  Failed: Boolean;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  { Without its Node there is nothing to ask, and nothing that could be running. }
  if not FileExists(ExpandConstant('{app}\supervisor.mts')) or
    not FileExists(ExpandConstant('{app}\node.exe')) then
    exit;
  { Windows can't replace a program that is running. }
  if not Exec(ExpandConstant('{app}\node.exe'), ExpandConstant('"{app}\supervisor.mts" stop'), '',
    SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    Result := 'Model Switchboard is still running. Restart your computer, then run this again.';
end;

function RunHidden(Filename, Params, Folder, Status: String): Boolean;
var
  Code: Integer;
begin
  WizardForm.StatusLabel.Caption := Status;
  Result := Exec(Filename, Params, Folder, SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

{ Not in a [Run] section, which doesn't look at how a program ended. }
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep <> ssPostInstall then
    exit;
  Failed := not RunHidden(ExpandConstant('{app}\versions\{#Version}\node.exe'),
    ExpandConstant('src\installed\install.ts install --no-open --root "{app}"'),
    ExpandConstant('{app}\versions\{#Version}'), 'Setting up Model Switchboard...');
  if Failed then
    SuppressibleMsgBox('Model Switchboard couldn''t be set up, most likely because Windows is ' +
      'still using one of its files. Run this again in a few minutes. Your keys and sessions ' +
      'are still there.', mbCriticalError, MB_OK, IDOK);
  { It opens the dashboard, or a page that says why it can't. If this failed, that's the version
    there was before, which was stopped above, or nothing when there was none. }
  if FileExists(ExpandConstant('{app}\current.json')) then
    RunHidden(ExpandConstant('{app}\node.exe'), ExpandConstant('"{app}\supervisor.mts" open'),
      ExpandConstant('{app}'), 'Starting Model Switchboard...');
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if Failed and (CurPageID = wpFinished) then
    WizardForm.FinishedLabel.Caption :=
      'This version of Model Switchboard isn''t set up yet. Run this again in a few minutes.';
end;

{ What Setup ends with, for a script that runs it: 4 is its own code for failing partway. }
function GetCustomSetupExitCode: Integer;
begin
  Result := 0;
  if Failed then
    Result := 4;
end;
