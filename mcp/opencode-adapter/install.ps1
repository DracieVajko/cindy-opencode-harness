# install.ps1 — Set up the Cindy ↔ OpenCode adapter on PATH
# Run:  C:\Users\Randall\Downloads\PC_Commands\ai\cindy-opencode-adapter\install.ps1

$ErrorActionPreference = "Stop"

$adapterDir = "$PSScriptRoot"
$adapter    = "$adapterDir\adapter.py"
$binDir     = "$env:USERPROFILE\bin"
$shim       = "$binDir\opencode-cindy.bat"

if (-not (Test-Path $adapter)) {
    Write-Error "adapter.py not found at $adapter"
}

# OpenCode CLI must be installed globally (one time):
$oc = Get-Command opencode -ErrorAction SilentlyContinue
if (-not $oc) {
    Write-Warning "OpenCode CLI ('opencode') is not on PATH."
    Write-Warning "Install it once:  npm install -g @opencode/cli"
} else {
    Write-Host "OpenCode CLI found: $($oc.Source)"
}

# Make sure C:\Users\Randall\bin exists and is on PATH for this user
if (-not (Test-Path $binDir)) {
    New-Item -ItemType Directory -Path $binDir | Out-Null
    Write-Host "Created $binDir"
}
$newPath = [Environment]::GetEnvironmentVariable("PATH", "User")
if (-not $newPath -or $newPath -notlike "*$binDir*") {
    $newPath = ("$binDir;" + $newPath).Trim(";")
    [Environment]::SetEnvironmentVariable("PATH", $newPath, "User")
    Write-Host "Added $binDir to user PATH (sign out/in or open a new shell to take effect)."
} else {
    Write-Host "$binDir already on user PATH."
}

# Create the .bat shim so `opencode-cindy` works from any shell
$bat = "@echo off`r`npython `"$adapter`" %*`r`n"
[System.IO.File]::WriteAllText($shim, $bat)
Write-Host "Created shim: $shim"
Write-Host "Try:  opencode-cindy --print \"PING_OK\""
Write-Host "Try:  opencode-cindy --list-models"
