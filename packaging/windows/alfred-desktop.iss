#ifndef AppVersion
  #error AppVersion is required.
#endif
#ifndef SourceDir
  #error SourceDir is required.
#endif
#ifndef RuntimeDir
  #error RuntimeDir is required.
#endif
#ifndef OutputDir
  #error OutputDir is required.
#endif

[Setup]
AppId={{36F00429-B990-4C5B-AE84-D9729AD21CC0}
AppName=Alfred
AppVersion={#AppVersion}
AppPublisher=Alfred contributors
AppPublisherURL=https://github.com/TrentiStefano/Alfred
DefaultDirName={localappdata}\Programs\Alfred
DefaultGroupName=Alfred
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\alfred_client.exe
SetupIconFile=..\..\apps\client\windows\runner\resources\app_icon.ico
OutputDir={#OutputDir}
OutputBaseFilename=Alfred-Setup-{#AppVersion}-windows-x64
Compression=lzma2
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
WizardStyle=modern

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#RuntimeDir}\*.dll"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Alfred"; Filename: "{app}\alfred_client.exe"
Name: "{autodesktop}\Alfred"; Filename: "{app}\alfred_client.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\alfred_client.exe"; Description: "Launch Alfred"; Flags: postinstall nowait skipifsilent
