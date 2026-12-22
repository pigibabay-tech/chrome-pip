# Сборка помощника Auto PiP встроенным компилятором .NET Framework 4.8
# (без Visual Studio и без установки SDK).
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File helper\build.ps1
param(
  [string]$OutputDir = ""
)

$ErrorActionPreference = "Stop"

$helperDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectRoot = Split-Path -Parent $helperDir
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
  $OutputDir = Join-Path $projectRoot "dist"
}
if (-not [System.IO.Path]::IsPathRooted($OutputDir)) {
  $OutputDir = Join-Path $projectRoot $OutputDir
}
if (-not (Test-Path -LiteralPath $OutputDir)) {
  New-Item -ItemType Directory -Path $OutputDir | Out-Null
}

$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path -LiteralPath $csc)) {
  $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe"
}
if (-not (Test-Path -LiteralPath $csc)) {
  throw "Не найден csc.exe .NET Framework 4.x."
}

$out = Join-Path $OutputDir "AutoPiP-Setup.exe"
$sources = @("Core.cs", "MainForm.cs", "Program.cs") | ForEach-Object {
  Join-Path $helperDir $_
}

$compilerArgs = @(
  "/nologo",
  "/target:winexe",
  "/optimize+",
  "/platform:anycpu",
  "/warn:4",
  "/r:System.dll",
  "/r:System.Drawing.dll",
  "/r:System.Management.dll",
  "/r:System.Windows.Forms.dll",
  "/r:System.Web.Extensions.dll",
  "/out:$out"
)

$manifest = Join-Path $helperDir "app.manifest"
if (Test-Path -LiteralPath $manifest) {
  $compilerArgs += "/win32manifest:$manifest"
}
$icon = Join-Path $helperDir "app.ico"
if (Test-Path -LiteralPath $icon) {
  $compilerArgs += "/win32icon:$icon"
}
$compilerArgs += $sources

& $csc @compilerArgs
if ($LASTEXITCODE -ne 0) {
  throw "csc.exe завершился с кодом $LASTEXITCODE."
}

$item = Get-Item -LiteralPath $out
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $stream = [System.IO.File]::OpenRead($out)
  try {
    $bytes = $sha.ComputeHash($stream)
  }
  finally {
    $stream.Dispose()
  }
  $hash = ([BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
}
finally {
  $sha.Dispose()
}
Write-Host ("Собрано: {0} ({1} байт)" -f $item.FullName, $item.Length)
Write-Host ("SHA-256: {0}" -f $hash)
