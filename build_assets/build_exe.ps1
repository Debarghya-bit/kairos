$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$PyInstaller = Join-Path $Root ".venv-build\Scripts\pyinstaller.exe"
if (-not (Test-Path $PyInstaller)) {
    throw "Build environment not found at .venv-build. Create it and run: pip install -r requirements.txt"
}

# PyInstaller builds in the system temp folder, and only the finished app is copied to
# release\: PyInstaller empties its output folder, and release\ may hold instance\
# (a portable copy's database).
$ReleaseDir = Join-Path $Root "release"
$WorkDir = Join-Path $env:TEMP "kairos-pyinstaller-work"
$DistDir = Join-Path $env:TEMP "kairos-pyinstaller-dist"

& $PyInstaller --clean --noconfirm --distpath $DistDir --workpath $WorkDir build_assets\Kairos.spec
if ($LASTEXITCODE -ne 0) {
    throw "PyInstaller build failed with exit code $LASTEXITCODE."
}

$BuiltDir = Join-Path $DistDir "Kairos"
if (-not (Test-Path (Join-Path $BuiltDir "Kairos.exe"))) {
    throw "Expected executable not found in $BuiltDir"
}

New-Item -ItemType Directory -Force $ReleaseDir | Out-Null
$ExePath = Join-Path $ReleaseDir "Kairos.exe"
$InternalDir = Join-Path $ReleaseDir "_internal"
# Kairos.exe goes first: if Kairos is running this fails before anything has changed.
if (Test-Path $ExePath) { Remove-Item $ExePath -Force }
if (Test-Path $InternalDir) { Remove-Item $InternalDir -Recurse -Force }
Copy-Item (Join-Path $BuiltDir "*") $ReleaseDir -Recurse

# The download for the Releases page, made from the clean build so it never contains data.
$ZipPath = Join-Path $ReleaseDir "Kairos.zip"
Compress-Archive -Path $BuiltDir -DestinationPath $ZipPath -Force

Write-Host "Built $ExePath and $ZipPath ($([math]::Round((Get-Item $ZipPath).Length / 1MB, 2)) MB)"
