# Builds the Windows host payload and its payload-only installer.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$')]
    [string]$Version,

    [Parameter(Mandatory)]
    [string]$WebBundle,

    [Parameter(Mandatory)]
    [string]$NodeExecutable,

    [Parameter(Mandatory)]
    [string]$ReleasePublicKey,

    [Parameter(Mandatory)]
    [string]$Output,

    [string]$Compiler = 'ISCC.exe'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repository = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$WebBundle = (Resolve-Path -LiteralPath $WebBundle).Path
$NodeExecutable = (Resolve-Path -LiteralPath $NodeExecutable).Path
$Output = (New-Item -ItemType Directory -Force -Path $Output).FullName
$Compiler = (Get-Command -CommandType Application $Compiler).Source

try {
    $publicKey = [Convert]::FromBase64String($ReleasePublicKey)
} catch {
    throw 'ReleasePublicKey must be a base64-encoded Ed25519 SPKI DER public key.'
}
if ($publicKey.Length -lt 32) { throw 'ReleasePublicKey is too short to be an Ed25519 SPKI key.' }

foreach ($name in @('index.html', 'flutter_bootstrap.js', 'main.dart.js')) {
    if (-not (Test-Path -LiteralPath (Join-Path $WebBundle $name) -PathType Leaf)) {
        throw "The Flutter web bundle is missing $name."
    }
}

$temporary = Join-Path ([IO.Path]::GetTempPath()) ('alfred-host-' + [guid]::NewGuid().ToString('N'))
$compiled = Join-Path $temporary 'compiled'
$compiledProtocol = Join-Path $temporary 'compiled-protocol'
$payload = Join-Path $temporary 'payload'
$hostPayload = Join-Path $payload 'host'
$deploy = Join-Path $hostPayload 'app'
New-Item -ItemType Directory -Path $temporary, $compiled, $compiledProtocol, $payload, $hostPayload | Out-Null

try {
    Push-Location $repository
    try {
        & pnpm exec tsc -p apps/daemon/tsconfig.json --noEmit false --rewriteRelativeImportExtensions --skipLibCheck --outDir $compiled
        if ($LASTEXITCODE -ne 0) { throw 'Daemon JavaScript compilation failed.' }
        & pnpm exec tsc -p packages/protocol/tsconfig.json --noEmit false --rewriteRelativeImportExtensions --skipLibCheck --outDir $compiledProtocol
        if ($LASTEXITCODE -ne 0) { throw 'Protocol JavaScript compilation failed.' }
    } finally {
        Pop-Location
    }

    New-Item -ItemType Directory -Path $deploy | Out-Null
    Copy-Item -Path (Join-Path $compiled '*') -Destination $deploy -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $repository 'apps/daemon/agents') -Destination $deploy -Recurse
    Copy-Item -LiteralPath (Join-Path $repository 'apps/daemon/environment') -Destination $deploy -Recurse
    $daemonPackage = Get-Content -LiteralPath (Join-Path $repository 'apps/daemon/package.json') -Raw | ConvertFrom-Json
    $runtimeDependencies = [ordered]@{}
    foreach ($property in $daemonPackage.dependencies.PSObject.Properties) {
        if ($property.Value -ne 'workspace:*') { $runtimeDependencies[$property.Name] = $property.Value }
    }
    $runtimeDependencies.zod = '4.6.7'
    $appPackage = [ordered]@{
        name = 'alfred-host-runtime'
        private = $true
        type = 'module'
        dependencies = $runtimeDependencies
    } | ConvertTo-Json -Depth 10
    Set-Content -LiteralPath (Join-Path $deploy 'package.json') -Encoding utf8 -NoNewline -Value $appPackage
    Push-Location $deploy
    try {
        & pnpm install --prod --node-linker=hoisted --ignore-scripts --no-lockfile
        if ($LASTEXITCODE -ne 0) { throw 'Host runtime dependency installation failed.' }
    } finally {
        Pop-Location
    }

    $protocolLink = Join-Path $deploy 'node_modules/@alfred/protocol'
    New-Item -ItemType Directory -Path $protocolLink | Out-Null
    Copy-Item -Path (Join-Path $compiledProtocol '*') -Destination $protocolLink -Recurse -Force
    Set-Content -LiteralPath (Join-Path $protocolLink 'package.json') -Encoding utf8 -NoNewline -Value '{"name":"@alfred/protocol","type":"module","exports":"./index.js"}'
    $protocolTests = Join-Path $protocolLink 'tests'
    if (Test-Path -LiteralPath $protocolTests) { Remove-Item -LiteralPath $protocolTests -Recurse -Force }
    $hostApp = $deploy
    $management = Join-Path $hostPayload 'management'
    $managementFiles = @('host-upgrade.ts', 'host-windows.ts', 'host-launch.ts')
    $availableManagementFiles = @($managementFiles | Where-Object { Test-Path -LiteralPath (Join-Path $repository "tools/release/$_") -PathType Leaf })
    if ($availableManagementFiles.Count -gt 0) {
        New-Item -ItemType Directory -Path $management | Out-Null
        foreach ($name in $availableManagementFiles) {
            Copy-Item -LiteralPath (Join-Path $repository "tools/release/$name") -Destination $management
        }
    }
    Copy-Item -LiteralPath $WebBundle -Destination (Join-Path $hostPayload 'web') -Recurse
    New-Item -ItemType Directory -Path (Join-Path $hostPayload 'node') | Out-Null
    Copy-Item -LiteralPath $NodeExecutable -Destination (Join-Path $hostPayload 'node/node.exe')
    Set-Content -LiteralPath (Join-Path $hostPayload 'alfred-daemon.cmd') -Encoding ascii -Value @'
@echo off
setlocal
if not defined ALFRED_DATA_DIR (
  echo ALFRED_DATA_DIR must point to Alfred's persistent state directory. 1>&2
  exit /b 2
)
set "ALFRED_WEB_ROOT=%~dp0web"
"%~dp0node\node.exe" "%~dp0app\start.js" %*
exit /b %ERRORLEVEL%
'@
    $releaseInfo = [ordered]@{
        schemaVersion = 1
        version = $Version
        releasePublicKey = $ReleasePublicKey
    } | ConvertTo-Json -Compress
    Set-Content -LiteralPath (Join-Path $hostPayload 'release.json') -Encoding utf8 -NoNewline -Value $releaseInfo

    $definition = Join-Path $PSScriptRoot '../../packaging/windows/alfred-host.iss'
    & $Compiler "/DAppVersion=$Version" "/DSourceDir=$payload" "/DOutputDir=$Output" $definition
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $installer = Join-Path $Output "Alfred-Host-$Version-windows-x64.exe"
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
        throw 'The compiler did not produce the Alfred Host installer.'
    }

    $installProbe = Join-Path $temporary 'installer-stage'
    $stageData = Join-Path $temporary 'installer-stage-data'
    New-Item -ItemType Directory -Path $installProbe, $stageData | Out-Null
    & $installer "/DIR=$installProbe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART
    if ($LASTEXITCODE -ne 0) { throw 'The host installer could not stage into an empty directory.' }
    $installedHost = Join-Path $installProbe 'host'
    $env:ALFRED_DATA_DIR = $stageData
    $env:ALFRED_WEB_ROOT = Join-Path $installedHost 'web'
    $stageInput = '{"username":"release-smoke","password":"release-smoke-password-123"}'
    $stageInput | & (Join-Path $installedHost 'node/node.exe') (Join-Path $installedHost 'app/start.js') setup-owner
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $stageData 'profiles.sqlite'))) {
        throw 'The installed host payload did not complete its isolated setup smoke check.'
    }
    Remove-Item Env:ALFRED_DATA_DIR, Env:ALFRED_WEB_ROOT
    Write-Output $installer
} finally {
    Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction SilentlyContinue
}
