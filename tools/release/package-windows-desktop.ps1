# Builds the per-account Desktop installer from a Flutter release bundle.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$')]
    [string]$Version,

    [Parameter(Mandatory)]
    [string]$Bundle,

    [Parameter(Mandatory)]
    [string]$Runtime,

    [Parameter(Mandatory)]
    [string]$Output,

    [string]$Compiler = 'ISCC.exe'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Bundle = (Resolve-Path -LiteralPath $Bundle).Path
$Runtime = (Resolve-Path -LiteralPath $Runtime).Path
$Output = (New-Item -ItemType Directory -Force -Path $Output).FullName
$Compiler = (Get-Command -CommandType Application $Compiler).Source

foreach ($name in @('alfred_client.exe', 'flutter_windows.dll', 'flutter_secure_storage_windows_plugin.dll', 'data/app.so', 'data/icudtl.dat')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Bundle $name) -PathType Leaf)) {
        throw "The Flutter release bundle is missing $name."
    }
}

$desktopBinary = Get-Item -LiteralPath (Join-Path $Bundle 'alfred_client.exe')
$fileVersion = $desktopBinary.VersionInfo
$bundleVersion = '{0}.{1}.{2}' -f $fileVersion.FileMajorPart, $fileVersion.FileMinorPart, $fileVersion.FileBuildPart
if ($bundleVersion -ne $Version) {
    throw "The Desktop binary version is $bundleVersion. Expected $Version."
}

foreach ($name in @('msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Runtime $name) -PathType Leaf)) {
        throw "The Visual C++ x64 runtime is missing $name."
    }
}

& (Join-Path $PSScriptRoot 'sign-windows.ps1') -Path (Join-Path $Bundle 'alfred_client.exe')

$definition = Join-Path $PSScriptRoot '../../packaging/windows/alfred-desktop.iss'
& $Compiler "/DAppVersion=$Version" "/DSourceDir=$Bundle" "/DRuntimeDir=$Runtime" "/DOutputDir=$Output" $definition
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$installer = Join-Path $Output "Alfred-Setup-$Version-windows-x64.exe"
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
    throw 'The compiler did not produce the Alfred Desktop installer.'
}
& (Join-Path $PSScriptRoot 'sign-windows.ps1') -Path $installer

# Install into an empty per-account directory, check the payload, then uninstall.
$temporaryRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$probe = Join-Path $temporaryRoot ('ad' + [guid]::NewGuid().ToString('N'))
try {
    $install = Start-Process -FilePath $installer -ArgumentList @("/DIR=`"$probe`"", '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOICONS') -WindowStyle Hidden -Wait -PassThru
    if ($install.ExitCode -ne 0) { throw 'The Desktop installer could not install into an empty directory.' }
    foreach ($name in @('alfred_client.exe', 'flutter_windows.dll', 'data/app.so', 'data/icudtl.dat', 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll')) {
        if (-not (Test-Path -LiteralPath (Join-Path $probe $name) -PathType Leaf)) {
            throw "The installed Desktop app is missing $name."
        }
    }
    $installedVersion = (Get-Item -LiteralPath (Join-Path $probe 'alfred_client.exe')).VersionInfo
    if (('{0}.{1}.{2}' -f $installedVersion.FileMajorPart, $installedVersion.FileMinorPart, $installedVersion.FileBuildPart) -ne $Version) {
        throw 'The installed Desktop app has the wrong version.'
    }
    $uninstall = Start-Process -FilePath (Join-Path $probe 'unins000.exe') -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') -WindowStyle Hidden -Wait -PassThru
    if ($uninstall.ExitCode -ne 0) { throw 'The Desktop uninstaller failed.' }
} finally {
    Remove-Item -LiteralPath $probe -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output $installer
