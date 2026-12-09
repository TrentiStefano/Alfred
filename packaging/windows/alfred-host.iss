#ifndef AppVersion
  #error AppVersion is required.
#endif
#ifndef SourceDir
  #error SourceDir is required.
#endif
#ifndef OutputDir
  #error OutputDir is required.
#endif

[Setup]
AppId={{A2541C13-AF3D-4D7B-8A19-758670E25D25}
AppName=Alfred Host
AppVersion={#AppVersion}
AppPublisher=Alfred contributors
AppPublisherURL=https://github.com/TrentiStefano/Alfred
DefaultDirName={localappdata}\Programs\Alfred Host
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Uninstallable=no
OutputDir={#OutputDir}
OutputBaseFilename=Alfred-Host-{#AppVersion}-windows-x64
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Files]
Source: "{#SourceDir}\host\*"; DestDir: "{app}\host"; Flags: ignoreversion recursesubdirs createallsubdirs
