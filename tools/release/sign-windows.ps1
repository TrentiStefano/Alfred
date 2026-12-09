# Authenticode-signs Windows release files when a code signing certificate is configured.
# Without ALFRED_WINDOWS_CERTIFICATE the files stay unsigned; the signed release manifest still
# authenticates them.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string[]]$Path
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (-not $env:ALFRED_WINDOWS_CERTIFICATE) {
    Write-Host 'No Windows code signing certificate is configured; leaving files unsigned.'
    return
}
if (-not $env:ALFRED_WINDOWS_CERTIFICATE_PASSWORD) {
    throw 'ALFRED_WINDOWS_CERTIFICATE_PASSWORD is required with ALFRED_WINDOWS_CERTIFICATE.'
}

$kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits/10/bin'
$signtool = Get-ChildItem -Path $kits -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.Directory.Name -eq 'x64' } |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending |
    Select-Object -First 1
if (-not $signtool) { throw 'signtool.exe was not found in the Windows SDK.' }

$temporaryRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$certificate = Join-Path $temporaryRoot ('sign-' + [guid]::NewGuid().ToString('N') + '.pfx')
[IO.File]::WriteAllBytes($certificate, [Convert]::FromBase64String($env:ALFRED_WINDOWS_CERTIFICATE))
try {
    foreach ($file in $Path) {
        $resolved = (Resolve-Path -LiteralPath $file).Path
        & $signtool.FullName sign /fd SHA256 /td SHA256 /tr 'http://timestamp.digicert.com' /f $certificate /p $env:ALFRED_WINDOWS_CERTIFICATE_PASSWORD $resolved
        if ($LASTEXITCODE -ne 0) { throw "Could not sign $resolved." }
        & $signtool.FullName verify /pa $resolved
        if ($LASTEXITCODE -ne 0) { throw "The signature on $resolved does not verify." }
    }
} finally {
    Remove-Item -LiteralPath $certificate -Force -ErrorAction SilentlyContinue
}
