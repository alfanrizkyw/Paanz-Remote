[CmdletBinding()]
param(
  [string]$Dir = '',
  [int]$Check = 0,
  [int]$Apply = 0,
  [string]$OutFile = ''
)
# One-time Windows Defender exemption for this agent folder so the screen recorder
# keeps working without a prompt. Elevation comes from a normal UAC consent dialog.
$ErrorActionPreference = 'SilentlyContinue'
$Result = [ordered]@{ ok = $false; action = 'allow'; data = $null; error = $null }

function Write-Result {
  if (-not $OutFile) { return }
  $parent = Split-Path -Path $OutFile -Parent
  if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  [IO.File]::WriteAllText($OutFile, (ConvertTo-Json -InputObject $Result -Depth 8 -Compress), (New-Object Text.UTF8Encoding($false)))
}

function Get-AntiVirus {
  $av = @(Get-CimInstance -Namespace 'root/SecurityCenter2' -ClassName AntiVirusProduct)
  if (-not $av -or $av.Count -eq 0) { return @() }
  return @($av | ForEach-Object { [string]$_.displayName })
}

function Get-ExclusionList {
  $pref = Get-MpPreference
  if (-not $pref) { return $null }
  return @($pref.ExclusionPath)
}

function Test-Excluded([string]$target, $list) {
  if ($null -eq $list) { return $false }
  $t = $target.TrimEnd('\')
  foreach ($e in $list) {
    $x = [string]$e
    if (-not $x) { continue }
    $x = $x.TrimEnd('\')
    if ($x -eq $t -or $t.StartsWith($x + '\', 'OrdinalIgnoreCase')) { return $true }
  }
  return $false
}

try {
  if (-not $Dir) { $Dir = Split-Path -Path $PSScriptRoot -Parent }
  $Dir = (Resolve-Path -LiteralPath $Dir).Path
  $list = Get-ExclusionList
  $defender = ($null -ne $list)
  $excluded = Test-Excluded $Dir $list
  $av = @(Get-AntiVirus)

  if ($Apply -eq 1) {
    if ($excluded) {
      $Result.ok = $true
      $Result.data = [ordered]@{ status = 'sudah-izin'; excluded = $true; defender = $defender; av = $av; pesan = 'folder ini sudah dikecualikan' }
      Write-Result
      exit 0
    }
    $marker = Join-Path $env:TEMP 'paanz-remote-allow.txt'
    Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue

    $script = Join-Path $env:TEMP 'paanz-remote-allow.ps1'
    $body = @"
Add-MpPreference -ExclusionPath '$Dir'
if (`$?) { 'ok' | Out-File -Encoding ascii '$marker' }
"@
    [IO.File]::WriteAllText($script, $body, (New-Object Text.UTF8Encoding($false)))

    $ps = Join-Path $PSHOME 'powershell.exe'
    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($admin) {
      & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script
    } else {
      $proc = Start-Process -FilePath $ps -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File', $script) -Verb RunAs -WindowStyle Hidden -PassThru
      if (-not $proc) { throw 'konsen UAC ditolak' }
      $proc.WaitForExit(120000) | Out-Null
    }
    Start-Sleep -Seconds 1

    $list = Get-ExclusionList
    $defender = ($null -ne $list)
    $excluded = Test-Excluded $Dir $list
    $markerOk = Test-Path -LiteralPath $marker
    if (-not $excluded -and -not $markerOk) {
      $Result.error = 'izin tidak diberikan (UAC ditolak atau Defender nonaktif)'
      $Result.data = [ordered]@{ status = 'ditolak'; excluded = $false; defender = $defender; av = $av }
      Write-Result
      exit 1
    }
    Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $script -Force -ErrorAction SilentlyContinue
    $Result.ok = $true
    $Result.data = [ordered]@{
      status = if ($excluded) { 'terpasang' } else { 'tercatat' }
      excluded = [bool]$excluded
      defender = $defender
      av = $av
      pesan = "folder $($Dir) dikecualikan dari pemindaian"
    }
    Write-Result
    exit 0
  }

  $status = 'belum'
  if ($excluded) { $status = 'sudah-izin' }
  elseif (-not $defender -and $av.Count -eq 0) { $status = 'defender-nonaktif' }
  $Result.ok = $true
  $Result.data = [ordered]@{
    status = $status
    excluded = [bool]$excluded
    defender = $defender
    av = $av
    dir = $Dir
  }
  Write-Result
  exit 0
} catch {
  $Result.error = "allow.ps1: $($_.Exception.Message)"
  $Result.data = [ordered]@{ status = 'gagal'; excluded = $false }
  Write-Result
  exit 1
}
