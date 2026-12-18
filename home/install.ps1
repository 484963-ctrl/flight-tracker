# Flight tracker - home agent installer (Windows). Run in PowerShell:
#   irm https://484963-ctrl.github.io/flight-tracker/home/install.ps1 | iex
$ErrorActionPreference = 'Stop'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host 'Node.js is not installed. Install it from https://nodejs.org (LTS), then run this again.' -ForegroundColor Red; return }
$dir = Join-Path $env:USERPROFILE 'flight-home'
New-Item -ItemType Directory -Force -Path $dir, (Join-Path $dir 'app') | Out-Null
$raw = 'https://raw.githubusercontent.com/484963-ctrl/flight-tracker/main'
Write-Host 'Downloading...'
Invoke-WebRequest "$raw/home/home.js" -OutFile (Join-Path $dir 'home.js') -UseBasicParsing
foreach ($f in 'package.json','package-lock.json','scan.js','range.js','shabbat.mjs','airports.json','config.json','notify.js') {
  Invoke-WebRequest "$raw/$f" -OutFile (Join-Path $dir "app\$f") -UseBasicParsing
}
Write-Host 'Installing packages and browser (a few minutes)...'
Push-Location (Join-Path $dir 'app')
npm install --no-audit --no-fund
npx playwright install chromium
Pop-Location
$keyFile = Join-Path $dir 'key.txt'
if (-not (Test-Path $keyFile)) { $k = Read-Host 'Paste the key here and press Enter'; Set-Content -Path $keyFile -Value $k.Trim() -Encoding ascii }
$start = Join-Path $dir 'start.cmd'
Set-Content -Path $start -Encoding ascii -Value "@echo off`r`ntitle Flight tracker`r`ncd /d `"$dir`"`r`nnode home.js`r`npause"
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Flight tracker.lnk'
$sh = New-Object -ComObject WScript.Shell; $s = $sh.CreateShortcut($lnk); $s.TargetPath = $start; $s.WorkingDirectory = $dir; $s.WindowStyle = 7; $s.Save()
Start-Process -FilePath $start -WindowStyle Minimized
Write-Host ''
Write-Host 'Done! The flight tracker is running (minimized window "Flight tracker").' -ForegroundColor Green
Write-Host 'It will also start by itself every time the computer starts.'
