[CmdletBinding()]
param(
  [string]$NodeExe = 'node',
  [string]$AgentDir = '',
  [int]$Port = 8712,
  [int]$Remove = 0,
  [string]$TaskName = 'PaanzRemote',
  [string]$OutFile = ''
)
# Registers the agent as a per-user scheduled task that starts at logon and
# restarts if it dies, plus a private-network inbound firewall rule.
$ErrorActionPreference = 'SilentlyContinue'
$Result = [ordered]@{ ok = $false; action = 'install'; data = $null; error = $null }
$steps = New-Object System.Collections.Generic.List[string]
$manual = New-Object System.Collections.Generic.List[string]

function Write-Result {
  if (-not $OutFile) { return }
  $dir = Split-Path -Path $OutFile -Parent
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [IO.File]::WriteAllText($OutFile, (ConvertTo-Json -InputObject $Result -Depth 8 -Compress), (New-Object Text.UTF8Encoding($false)))
}

try {
  $server = Join-Path $AgentDir 'server.mjs'
  if (-not (Test-Path -LiteralPath $server)) { throw "server.mjs tidak ada di $AgentDir" }
  if (-not (Get-Command schtasks.exe)) { throw 'schtasks.exe tidak ditemukan' }

  if ($Remove -eq 1) {
    schtasks.exe /Delete /TN $TaskName /F | Out-Null
    $fw = @(Get-NetFirewallRule -DisplayName 'Paanz Remote Agent' -ErrorAction SilentlyContinue)
    foreach ($r in $fw) { Remove-NetFirewallRule -Name $r.Name -ErrorAction SilentlyContinue }
    $Result.ok = $true
    $Result.data = [ordered]@{ pesan = "task $TaskName dihapus; firewall rule dibersihkan"; langkah = @() }
    Write-Result
    exit 0
  }

  $argLine = '"' + $server + '" --port=' + $Port
  $existing = @(schtasks.exe /Query /TN $TaskName /FO LIST 2>$null)
  if ($existing.Count -gt 0) { schtasks.exe /Delete /TN $TaskName /F | Out-Null }

  # logon trigger + repeat every minute if the process is gone
  $xmlTemplate = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Paanz Remote agent</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$($env:USERNAME)</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>true</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$NodeExe</Command>
      <Arguments>$argLine</Arguments>
      <WorkingDirectory>$AgentDir</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
  $xmlFile = Join-Path $env:TEMP "paanzremote-task.xml"
  [IO.File]::WriteAllText($xmlFile, $xmlTemplate, (New-Object Text.UTF8Encoding($false)))
  $out = @(schtasks.exe /Create /TN $TaskName /XML $xmlFile /F 2>&1)
  if ($LASTEXITCODE -ne 0) {
    $manual.Add("Buka Terminal (PowerShell) sebagai administrator lalu jalankan ulang install ini, atau: schtasks /Create /TN $TaskName /XML `"$xmlFile`" /F")
    $manual.Add($out -join ' ')
  } else {
    $steps.Add("scheduled task $TaskName dibuat (auto-start tiap login, auto-restart)")
    schtasks.exe /Run /TN $TaskName | Out-Null
    $steps.Add('agent langsung dijalankan sekali')
  }

  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($admin) {
    New-NetFirewallRule -DisplayName 'Paanz Remote Agent' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -Profile Private -ErrorAction SilentlyContinue | Out-Null
    if ($?) { $steps.Add("firewall inbound port $Port (profile Private) diizinkan") }
  } else {
    $manual.Add("Agar bisa diakses dari HP di wifi yang sama, jalankan SEKALI di PowerShell as administrator:")
    $manual.Add("  New-NetFirewallRule -DisplayName 'Paanz Remote Agent' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -Profile Private")
  }

  $manual.Add('Untuk akses di luar rumah: install Tailscale di device ini dan HP, login akun sama, lalu jalankan:  tailscale serve --https=443 ' + $Port)

  $Result.ok = $true
  $Result.data = [ordered]@{
    pesan = ($steps -join '; ')
    langkah = @($manual)
    task = $TaskName
    admin = [bool]$admin
    port = $Port
  }
  Write-Result
  exit 0
} catch {
  $Result.error = "install.ps1: $($_.Exception.Message)"
  $Result.data = [ordered]@{ pesan = ''; langkah = @($manual) }
  Write-Result
  exit 1
}
