$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$PyInstaller = Join-Path $Root ".venv-build\Scripts\pyinstaller.exe"
if (-not (Test-Path $PyInstaller)) {
    throw "Build environment not found at .venv-build. Create it and install requirements.txt + pyinstaller + waitress + pywebview."
}

# The finished executable goes to release\; PyInstaller's intermediate files go
# to the system temp folder so release\ only ever contains Routine.exe.
$DistDir = Join-Path $Root "release"
$WorkDir = Join-Path $env:TEMP "routine-pyinstaller-work"

& $PyInstaller --clean --noconfirm --distpath $DistDir --workpath $WorkDir Routine.spec
if ($LASTEXITCODE -ne 0) {
    throw "PyInstaller build failed with exit code $LASTEXITCODE."
}

$ExePath = Join-Path $DistDir "Routine.exe"
if (-not (Test-Path $ExePath)) {
    throw "Expected executable not found at $ExePath"
}

Write-Host "Built $ExePath ($([math]::Round((Get-Item $ExePath).Length / 1MB, 2)) MB)"
