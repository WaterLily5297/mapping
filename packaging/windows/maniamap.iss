; maniamap Windows installer (Inno Setup 6). Per-user install, no administrator rights.
; Built by scripts/desktop/build-windows.ps1:
;   ISCC.exe /DAppVersion=1.9.1 /DStageDir=<staged maniamap-<v> folder> /DOutDir=<out> [/DSIGN /Smaniamapsign=...] maniamap.iss
; The staged folder carries its own Node.js runtime (runtime\node.exe), so no system Node.js is needed.

#ifndef AppVersion
  #error AppVersion is required (/DAppVersion=x.y.z)
#endif
#ifndef StageDir
  #error StageDir is required (/DStageDir=...)
#endif
#ifndef OutDir
  #define OutDir "."
#endif

[Setup]
AppId={{6F3E2B1C-7A54-4C1D-9E0B-5A2D8C4F1E77}
AppName=maniamap
AppVersion={#AppVersion}
AppVerName=maniamap {#AppVersion}
AppPublisher=maniamap
AppPublisherURL=https://github.com/WaterLily5297/mapping
AppSupportURL=https://github.com/WaterLily5297/mapping/issues
AppUpdatesURL=https://github.com/WaterLily5297/mapping/releases
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
DefaultDirName={autopf}\maniamap
DisableProgramGroupPage=yes
DisableDirPage=auto
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutDir}
OutputBaseFilename=maniamap-{#AppVersion}-windows-x64-setup
SetupIconFile={#StageDir}\app\assets\maniamap.ico
UninstallDisplayIcon={app}\app\assets\maniamap.ico
UninstallDisplayName=maniamap {#AppVersion}
LicenseFile={#StageDir}\app\LICENSE
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ChangesEnvironment=yes
CloseApplications=yes
#ifdef SIGN
SignTool=maniamapsign
SignedUninstaller=yes
#endif

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
; no console window: the launcher starts the local editor server and the app opens in the browser
Name: "{autoprograms}\maniamap"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\maniamap-launch.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\app\assets\maniamap.ico"; Comment: "Generate and edit osu!mania maps (1K-18K)"

[Registry]
Root: HKCU; Subkey: "Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{olddata};{app}\bin"; Check: (not IsAdminInstallMode) and NeedsAddPath(ExpandConstant('{app}\bin'))
Root: HKLM; Subkey: "SYSTEM\CurrentControlSet\Control\Session Manager\Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{olddata};{app}\bin"; Check: IsAdminInstallMode and NeedsAddPath(ExpandConstant('{app}\bin'))

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\maniamap-launch.vbs"""; Description: "Start maniamap"; Flags: postinstall nowait skipifsilent

[Code]
function PathKey(): String;
begin
  if IsAdminInstallMode then Result := 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'
  else Result := 'Environment';
end;

function PathRoot(): Integer;
begin
  if IsAdminInstallMode then Result := HKLM else Result := HKCU;
end;

function NeedsAddPath(Dir: String): Boolean;
var
  Paths: String;
begin
  if not RegQueryStringValue(PathRoot(), PathKey(), 'Path', Paths) then
  begin
    Result := True;
    exit;
  end;
  Result := Pos(';' + Uppercase(Dir) + ';', ';' + Uppercase(Paths) + ';') = 0;
end;

procedure RemovePath(Dir: String);
var
  Paths: String;
  P: Integer;
begin
  if not RegQueryStringValue(PathRoot(), PathKey(), 'Path', Paths) then exit;
  Paths := ';' + Paths + ';';
  P := Pos(';' + Uppercase(Dir) + ';', Uppercase(Paths));
  if P = 0 then exit;
  Delete(Paths, P, Length(Dir) + 1);
  Paths := Copy(Paths, 2, Length(Paths) - 2);
  RegWriteExpandStringValue(PathRoot(), PathKey(), 'Path', Paths);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then RemovePath(ExpandConstant('{app}\bin'));
end;
