param(
  [string]$Url = "https://swarm.tovie.it.com",
  [string]$Device = "",
  [string]$KeyFile = "",
  [string]$Python = "",
  [string]$PairCode = "",
  [switch]$PromptKey,
  [switch]$NoStart
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$Bridge = Join-Path $RepoRoot "scripts\freebuff-sync.py"
$PairScript = Join-Path $RepoRoot "scripts\swarm-view-pair.py"
$ServiceCmd = Join-Path $RepoRoot "scripts\win\freebuff-sync-service.cmd"
$StopCmd = Join-Path $RepoRoot "scripts\win\freebuff-sync-stop.cmd"
if (-not (Test-Path -LiteralPath $Bridge)) { throw "freebuff-sync.py niet gevonden in $RepoRoot." }
if (-not (Test-Path -LiteralPath $ServiceCmd)) { throw "freebuff-sync-service.cmd niet gevonden in $RepoRoot." }

$AgentDir = Join-Path $env:USERPROFILE ".agents"
New-Item -ItemType Directory -Force -Path $AgentDir | Out-Null
$ConfigPath = Join-Path $AgentDir "swarm-view.json"
$KeyPath = Join-Path $AgentDir "swarm-view-key.txt"
$PythonPathFile = Join-Path $AgentDir "swarm-view-python.txt"

function Resolve-PythonExe {
  param([string]$Preferred)
  $candidates = @()
  if ($Preferred) { $candidates += $Preferred }
  if (Test-Path -LiteralPath $PythonPathFile) {
    $saved = (Get-Content -LiteralPath $PythonPathFile -TotalCount 1 -ErrorAction SilentlyContinue)
    if ($saved) { $candidates += $saved.Trim() }
  }
  foreach ($name in @("python", "python3", "py")) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if (-not $cmd -or -not $cmd.Source) { continue }
    if ($name -eq "py") {
      try {
        $exe = & $cmd.Source -3 -c "import sys; print(sys.executable)" 2>$null
        $first = @($exe)[0]
        if ($first) {
          $pyPath = ([string]$first).Trim()
          if ($pyPath -and (Test-Path -LiteralPath $pyPath)) { $candidates += $pyPath }
        }
      } catch {}
    } else {
      $candidates += $cmd.Source
    }
  }
  $candidates += Get-ChildItem (Join-Path $env:LOCALAPPDATA "Programs\Python\Python3*\python.exe") -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
  $candidates += Get-ChildItem (Join-Path $env:ProgramFiles "Python3*\python.exe") -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }

  $checked = @()
  foreach ($candidate in $candidates) {
    if (-not $candidate -or $checked -contains $candidate) { continue }
    $checked += $candidate
    if (-not (Test-Path -LiteralPath $candidate)) { continue }
    try {
      $version = (& $candidate --version 2>&1 | Out-String)
      if ($version -match 'Python 3\.(\d+)' -and [int]$Matches[1] -ge 8) {
        return (Resolve-Path -LiteralPath $candidate).Path
      }
    } catch {}
  }
  return $null
}

$PythonExe = Resolve-PythonExe -Preferred $Python
if (-not $PythonExe) {
  throw "Python 3.8 of nieuwer is niet gevonden. Installeer het met: winget install -e --id Python.Python.3.13 --scope user. Open daarna een nieuw terminalvenster en start dit script opnieuw."
}

$DeviceGiven = [bool]$Device
if (-not $Device) { $Device = $env:COMPUTERNAME }
$Device = ($Device -replace '[^A-Za-z0-9._-]+', '-').Trim('-._')
if (-not $Device) { $Device = "device" }
if ($Device.Length -gt 64) { $Device = $Device.Substring(0, 64) }
$Url = $Url.Trim().TrimEnd('/')
if (-not $Url) { throw "Geen Worker-URL opgegeven." }

$keyValue = ""
if ($PairCode) {
  if (-not (Test-Path -LiteralPath $PairScript)) { throw "Koppelscript niet gevonden: $PairScript" }
  & $PythonExe $PairScript --url $Url --code $PairCode --device $Device --key-file $KeyPath --config $ConfigPath
  if ($LASTEXITCODE -ne 0) { throw "Koppelen met de koppelcode is mislukt (exit $LASTEXITCODE)." }
  if (-not (Test-Path -LiteralPath $KeyPath)) { throw "Koppelen is gelukt, maar $KeyPath ontbreekt." }
  $keyValue = (Get-Content -Raw -LiteralPath $KeyPath).Trim()
  if (-not $DeviceGiven -and (Test-Path -LiteralPath $ConfigPath)) {
    try {
      $paired = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
      if ($paired.device) { $Device = [string]$paired.device }
    } catch {}
  }
} elseif ($KeyFile) {
  if (-not (Test-Path -LiteralPath $KeyFile)) { throw "Sleutelbestand niet gevonden: $KeyFile" }
  $keyValue = (Get-Content -Raw -LiteralPath $KeyFile).Trim()
} elseif ($env:SWARM_VIEW_KEY) {
  $keyValue = $env:SWARM_VIEW_KEY.Trim()
} elseif (Test-Path -LiteralPath $KeyPath) {
  $keyValue = (Get-Content -Raw -LiteralPath $KeyPath).Trim()
} elseif (Test-Path -LiteralPath $ConfigPath) {
  try {
    $old = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
    if ($old.key) { $keyValue = ([string]$old.key).Trim() }
    elseif ($old.keyFile -and (Test-Path -LiteralPath $old.keyFile)) {
      $keyValue = (Get-Content -Raw -LiteralPath $old.keyFile).Trim()
    }
  } catch {}
}
if (-not $keyValue -and $PromptKey) {
  $secure = Read-Host "Plak de apparaatsleutel (invoer is verborgen)" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $keyValue = ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
if (-not $keyValue) {
  throw "Geen apparaatsleutel gevonden. Gebruik -PairCode voor een koppelcode, zet de sleutel in $KeyPath, geef -KeyFile mee of gebruik -PromptKey."
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($KeyPath, $keyValue, $utf8)
[IO.File]::WriteAllText($PythonPathFile, $PythonExe, [System.Text.Encoding]::ASCII)
$config = [ordered]@{
  url = $Url
  keyFile = ($KeyPath -replace '\\', '/')
  device = $Device
}
[IO.File]::WriteAllText($ConfigPath, (($config | ConvertTo-Json) + "`n"), $utf8)

$StartupDir = [Environment]::GetFolderPath("Startup")
$VbsPath = Join-Path $StartupDir "freebuff-sync-service.vbs"
$vbsLine = 'sh.Run """' + $ServiceCmd + '""", 0, False'
$vbsText = "rem freebuff-sync live swarm bridge, started at Windows login`r`nSet sh = CreateObject(""WScript.Shell"")`r`n" + $vbsLine + "`r`n"
[IO.File]::WriteAllText($VbsPath, $vbsText, [System.Text.Encoding]::ASCII)

if (-not $NoStart) {
  if (Test-Path -LiteralPath $StopCmd) {
    & $StopCmd | Out-Null
    Start-Sleep -Milliseconds 500
  }
  Start-Process -FilePath (Join-Path $env:SystemRoot "System32\wscript.exe") -ArgumentList @("`"$VbsPath`"") -WindowStyle Hidden
  Start-Sleep -Seconds 2
}

Write-Host "Installatie klaar."
Write-Host "Repo: $RepoRoot"
Write-Host "Python: $PythonExe"
Write-Host "Apparaat: $Device"
Write-Host "Worker: $Url"
Write-Host "Opstartitem: $VbsPath"
Write-Host "Config: $ConfigPath"
Write-Host "Sleutel: $KeyPath"
Write-Host "Log: $(Join-Path $AgentDir 'swarm-view-bridge.log')"
if (-not $NoStart) {
  Write-Host "De brug en watchdog zijn nu gestart."
  Write-Host "Stoppen: $StopCmd"
}
