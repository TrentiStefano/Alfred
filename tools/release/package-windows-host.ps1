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

$temporaryRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$temporary = Join-Path $temporaryRoot ('ah' + [guid]::NewGuid().ToString('N'))
$dependencyTemporary = Join-Path $repository ('.release-host-deps-' + [guid]::NewGuid().ToString('N'))
$dependencyModules = Join-Path $dependencyTemporary 'node_modules'
$dependencyModulesRelative = [IO.Path]::GetRelativePath($repository, $dependencyModules)
$compiled = Join-Path $temporary 'compiled'
$compiledProtocol = Join-Path $temporary 'compiled-protocol'
$payload = Join-Path $temporary 'payload'
$hostPayload = Join-Path $payload 'host'
$deploy = Join-Path $hostPayload 'app'
$repositoryPrefix = [IO.Path]::GetFullPath($repository).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
$dependencyTemporaryPath = [IO.Path]::GetFullPath($dependencyTemporary)
$temporaryPrefix = [IO.Path]::GetFullPath($temporaryRoot).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
$temporaryPath = [IO.Path]::GetFullPath($temporary)
if (-not $dependencyTemporaryPath.StartsWith($repositoryPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The dependency staging directory must stay inside the repository worktree.'
}
if (-not $temporaryPath.StartsWith($temporaryPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The payload staging directory must stay inside the configured temporary root.'
}
New-Item -ItemType Directory -Path $temporary, $dependencyTemporary, $compiled, $compiledProtocol, $payload, $hostPayload, $deploy | Out-Null

try {
    Push-Location $repository
    try {
        & pnpm exec tsc -p apps/daemon/tsconfig.json --noEmit false --rewriteRelativeImportExtensions --skipLibCheck --outDir $compiled
        if ($LASTEXITCODE -ne 0) { throw 'Daemon JavaScript compilation failed.' }
        & pnpm exec tsc -p packages/protocol/tsconfig.json --noEmit false --rewriteRelativeImportExtensions --skipLibCheck --outDir $compiledProtocol
        if ($LASTEXITCODE -ne 0) { throw 'Protocol JavaScript compilation failed.' }
        & pnpm install --filter @alfred/daemon --prod --node-linker=hoisted --modules-dir $dependencyModulesRelative --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw 'The lockfile-backed production dependency install failed.' }
    } finally {
        Pop-Location
    }

    Copy-Item -Path (Join-Path $compiled '*') -Destination $deploy -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $repository 'apps/daemon/agents') -Destination $deploy -Recurse
    Copy-Item -LiteralPath (Join-Path $repository 'apps/daemon/environment') -Destination $deploy -Recurse
    Copy-Item -LiteralPath (Join-Path $repository 'apps/daemon/package.json') -Destination $deploy
    Copy-Item -LiteralPath $dependencyModules -Destination $deploy -Recurse
    $protocolLink = Join-Path $deploy 'node_modules/@alfred/protocol'
    New-Item -ItemType Directory -Path $protocolLink | Out-Null
    Copy-Item -Path (Join-Path $compiledProtocol '*') -Destination $protocolLink -Recurse -Force
    Set-Content -LiteralPath (Join-Path $protocolLink 'package.json') -Encoding utf8 -NoNewline -Value '{"name":"@alfred/protocol","type":"module","exports":"./index.js"}'
    if (-not (Test-Path -LiteralPath (Join-Path $deploy 'node_modules/zod/package.json') -PathType Leaf)) {
        throw 'The deployed daemon is missing its lockfile-resolved zod runtime dependency.'
    }
    foreach ($path in @((Join-Path $deploy 'tests'), (Join-Path $deploy 'e2e-daemon.js'), (Join-Path $deploy 'tsconfig.json'))) {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
    Get-ChildItem -LiteralPath $deploy -Filter '*.ts' -File | Remove-Item -Force
    Get-ChildItem -LiteralPath (Join-Path $deploy 'lib') -Filter '*.ts' -File -ErrorAction SilentlyContinue | Remove-Item -Force
    foreach ($path in @(
        (Join-Path $deploy 'node_modules/.pnpm'),
        (Join-Path $deploy 'node_modules/.bin'),
        (Join-Path $deploy 'node_modules/.modules.yaml'),
        (Join-Path $deploy 'node_modules/.pnpm-workspace-state-v1.json')
    )) {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
    $hostApp = $deploy
    $management = Join-Path $hostPayload 'management'
    $managementFiles = @('host-upgrade.ts', 'host-windows.ts', 'host-launch.ts')
    foreach ($name in $managementFiles) {
        $source = Join-Path $repository "tools/release/$name"
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
            throw "Host management source $name is required for a release payload."
        }
    }
    New-Item -ItemType Directory -Path $management | Out-Null
    foreach ($name in $managementFiles) {
        Copy-Item -LiteralPath (Join-Path $repository "tools/release/$name") -Destination $management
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
    $compileLog = Join-Path $temporary 'inno-compile.log'
    & $Compiler "/DAppVersion=$Version" "/DSourceDir=$payload" "/DOutputDir=$Output" $definition *> $compileLog
    if ($LASTEXITCODE -ne 0) {
        Get-Content -LiteralPath $compileLog -Tail 40
        throw 'Inno Setup could not build the host installer.'
    }
    $installer = Join-Path $Output "Alfred-Host-$Version-windows-x64.exe"
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
        throw 'The compiler did not produce the Alfred Host installer.'
    }
    & (Join-Path $PSScriptRoot 'sign-windows.ps1') -Path $installer

    $installProbe = Join-Path $temporary 'installer-stage'
    $stageData = Join-Path $temporary 'installer-stage-data'
    New-Item -ItemType Directory -Path $installProbe, $stageData | Out-Null
    $installerArgs = @("/DIR=`"$installProbe`"", '/ALFRED_STAGE=1', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART')
    $installProcess = Start-Process -FilePath $installer -ArgumentList $installerArgs -WindowStyle Hidden -Wait -PassThru
    if ($installProcess.ExitCode -ne 0) { throw 'The host installer could not stage into an empty directory.' }
    $installedHost = Join-Path $installProbe 'host'
    foreach ($path in @('alfred-daemon.cmd', 'release.json', 'app/start.js', 'web/index.html', 'node/node.exe', 'management/host-windows.ts', 'management/host-upgrade.ts', 'management/host-launch.ts')) {
        if (-not (Test-Path -LiteralPath (Join-Path $installedHost $path) -PathType Leaf)) {
            throw "The staged host installer is missing $path."
        }
    }
    $installedRelease = Get-Content -LiteralPath (Join-Path $installedHost 'release.json') -Raw | ConvertFrom-Json
    if ($installedRelease.schemaVersion -ne 1 -or $installedRelease.version -ne $Version -or $installedRelease.releasePublicKey -ne $ReleasePublicKey) {
        throw 'The staged host release metadata does not match the requested release.'
    }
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
    Remove-Item -LiteralPath $dependencyTemporary -Recurse -Force -ErrorAction SilentlyContinue
}
