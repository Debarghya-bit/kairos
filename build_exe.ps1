$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$PyInstaller = Join-Path $Root ".venv-build\Scripts\pyinstaller.exe"
if (-not (Test-Path $PyInstaller)) {
    throw "Build environment not found at .venv-build. Create it and run: pip install -r requirements-dev.txt"
}

# The finished executable goes to release\; PyInstaller's intermediate files go
# to the system temp folder so release\ only ever contains Kairos.exe.
$DistDir = Join-Path $Root "release"
$WorkDir = Join-Path $env:TEMP "kairos-pyinstaller-work"

& $PyInstaller --clean --noconfirm --distpath $DistDir --workpath $WorkDir Kairos.spec
if ($LASTEXITCODE -ne 0) {
    throw "PyInstaller build failed with exit code $LASTEXITCODE."
}

$ExePath = Join-Path $DistDir "Kairos.exe"
if (-not (Test-Path $ExePath)) {
    throw "Expected executable not found at $ExePath"
}

Write-Host "Built $ExePath ($([math]::Round((Get-Item $ExePath).Length / 1MB, 2)) MB)"
