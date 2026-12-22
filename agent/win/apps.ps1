[CmdletBinding()]
param(
  [string]$OutFile = '',
  [string]$IconDir = '',
  [int]$Rebuild = 0,
  [int]$IconSize = 64
)
# Enumerates launchable apps on this Windows device and writes the real shell icon
# for each one, so the dashboard shows exactly what the device shows.
$ErrorActionPreference = 'SilentlyContinue'
$Result = [ordered]@{ ok = $false; action = 'apps'; data = $null; error = $null }
$Warnings = New-Object System.Collections.Generic.List[string]

function Write-Result {
  if (-not $OutFile) { return }
  $dir = Split-Path -Path $OutFile -Parent
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $json = ConvertTo-Json -InputObject $Result -Depth 8 -Compress
  [IO.File]::WriteAllText($OutFile, $json, (New-Object Text.UTF8Encoding($false)))
}

try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Windows.Forms
} catch {
  $Result.error = 'System.Drawing tidak tersedia (butuh .NET GDI+)'
  Write-Result
  exit 1
}

$Src = @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ShellIconApi {
  [StructLayout(LayoutKind.Sequential)]
  public struct SHFILEINFO {
    public IntPtr hIcon;
    public int iIcon;
    public uint dwAttributes;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szDisplayName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)] public string szTypeName;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SHGetFileInfo(string pszPath, uint dwFileAttributes, ref SHFILEINFO psfi, uint cbFileInfo, uint uFlags);
  [DllImport("shell32.dll", EntryPoint = "ExtractIconExW", CharSet = CharSet.Unicode)]
  public static extern uint ExtractIconEx(string lpszFile, int nIconIndex, IntPtr[] phiconLarge, IntPtr[] phiconSmall, uint nIcons);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern int SHLoadIndirectString(string pszSource, StringBuilder pszOutBuf, int cchOutBuf, IntPtr ppvReserved);
  [DllImport("user32.dll")]
  public static extern bool DestroyIcon(IntPtr hIcon);
}
"@
try { Add-Type -TypeDefinition $Src -Language CSharp -ErrorAction Stop } catch { $Warnings.Add('pinvokeskrip: pakai jalur icon cadangan') }

function Resolve-IndirectString([string]$Value) {
  if (-not $Value) { return '' }
  if ($Value -notmatch '^\@') { return [Environment]::ExpandEnvironmentVariables($Value) }
  $sb = New-Object Text.StringBuilder 1024
  try {
    $rc = [ShellIconApi]::SHLoadIndirectString($Value, $sb, $sb.Capacity, [IntPtr]::Zero)
    if ($rc -eq 0) { return [Environment]::ExpandEnvironmentVariables($sb.ToString()) }
  } catch { }
  return ''
}

function New-LetterTile([string]$Name, [string]$File, [int]$Size) {
  try {
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias
    $letters = ($Name -replace '[^A-Za-z0-9]', '')
    $txt = if ($letters.Length -ge 2) { $letters.Substring(0, 2).ToUpper() } elseif ($letters.Length -eq 1) { $letters.ToUpper() } else { '?' }
    $sum = 0
    foreach ($ch in $Name.ToCharArray()) { $sum += [int]$ch }
    $hue = $sum % 360
    $c1 = [System.Drawing.Color]::FromArgb(255, 96, 110, 140)
    $rect = New-Object System.Drawing.Rectangle(0, 0, $Size, $Size)
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.Color]::FromArgb(255, 40, 47, 66), [System.Drawing.Color]::FromArgb(255, 62, 72, 98), 45)
    $g.FillRectangle($brush, $rect)
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(70, 255, 255, 255), 1)
    $g.DrawRectangle($pen, 0, 0, $Size - 1, $Size - 1)
    $font = New-Object System.Drawing.Font('Segoe UI', [single]($Size * 0.36), [System.Drawing.FontStyle]::Bold)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $rectf = New-Object System.Drawing.RectangleF(0, 0, $Size, $Size)
    $g.DrawString($txt, $font, [System.Drawing.Brushes]::White, $rectf, $sf)
    $g.Dispose(); $brush.Dispose(); $pen.Dispose(); $font.Dispose()
    $bmp.Save($File, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    return $true
  } catch { return $false }
}

function Save-AsIconPng([System.Drawing.Bitmap]$Src2, [string]$File, [int]$Size) {
  try {
    if (-not $Src2) { return $false }
    if ($Src2.Width -lt 2 -or $Src2.Height -lt 2) { $Src2.Dispose(); return $false }
    $canvas = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($canvas)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)
    $scale = [Math]::Min(($Size - 2) / [double]$Src2.Width, ($Size - 2) / [double]$Src2.Height)
    $dw = [int][Math]::Round($Src2.Width * $scale)
    $dh = [int][Math]::Round($Src2.Height * $scale)
    $g.DrawImage($Src2, [int](($Size - $dw) / 2), [int](($Size - $dh) / 2), $dw, $dh)
    $g.Dispose()
    $canvas.Save($File, [System.Drawing.Imaging.ImageFormat]::Png)
    $canvas.Dispose(); $Src2.Dispose()
    return $true
  } catch { return $false }
}

function Get-BitmapFromHicon([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return $null }
  try {
    $ic = [System.Drawing.Icon]::FromHandle($h)
    $bm = $ic.ToBitmap()
    return $bm
  } catch { return $null }
}

function Get-IconFromFile([string]$Path, [int]$Index) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    if ($Path -match '\.(png|jpg|jpeg|gif|bmp|tif|webp)$') {
      $img = [System.Drawing.Image]::FromFile($Path)
      $copy = New-Object System.Drawing.Bitmap($img)
      $img.Dispose()
      return $copy
    }
    if ($Path -match '\.ico$') {
      $ic = New-Object System.Drawing.Icon($Path, 128, 128)
      $bm = $ic.ToBitmap()
      $ic.Dispose()
      return $bm
    }
    if ($Index -ge 0) {
      $large = @([IntPtr]::Zero); $small = @([IntPtr]::Zero)
      $n = [ShellIconApi]::ExtractIconEx($Path, $Index, $large, $small, 1)
      if ($n -ge 1 -and $large[0] -ne [IntPtr]::Zero) {
        $bm = Get-BitmapFromHicon $large[0]
        [ShellIconApi]::DestroyIcon($large[0]) | Out-Null
        if ($small[0] -ne [IntPtr]::Zero) { [ShellIconApi]::DestroyIcon($small[0]) | Out-Null }
        if ($bm) { return $bm }
      }
    }
  } catch { }
  return $null
}

function Get-IconFromShell([string]$Path) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    $fi = New-Object ShellIconApi+SHFILEINFO
    $size = [Runtime.InteropServices.Marshal]::SizeOf($fi)
    [void][ShellIconApi]::SHGetFileInfo($Path, 0, [ref]$fi, $size, 0x101)   # ICON | SMALL_ICON
    $fi2 = New-Object ShellIconApi+SHFILEINFO
    [void][ShellIconApi]::SHGetFileInfo($Path, 0, [ref]$fi2, $size, 0x100) # ICON | LARGE_ICON
    $h = if ($fi2.hIcon -ne [IntPtr]::Zero) { $fi2.hIcon } else { $fi.hIcon }
    $bm = Get-BitmapFromHicon $h
    if ($fi.hIcon -ne [IntPtr]::Zero) { [ShellIconApi]::DestroyIcon($fi.hIcon) | Out-Null }
    if ($fi2.hIcon -ne [IntPtr]::Zero) { [ShellIconApi]::DestroyIcon($fi2.hIcon) | Out-Null }
    return $bm
  } catch { return $null }
}

function Get-AppId([string]$Kind, [string]$Target, [string]$Name) {
  try {
    $sha = [Security.Cryptography.SHA1]::Create()
    $bytes = [Text.Encoding]::UTF8.GetBytes("$Kind|$Target|$Name")
    $hex = ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLower()
    return $hex.Substring(0, 12)
  } catch { return [Guid]::NewGuid().ToString('N').Substring(0, 12) }
}

$Bad = '(?i)(uninstall|unsinst|^\s*remove\b|modify installation|read ?me|license|licence|changelog|what''s new|help|documentation|\.net framework (setup|repair)|visual studio installation|setup wizard$|open file location|get started|microsoft edge.*help)'

# WindowsApps stores the real tile art next to AppxManifest.xml; the manifest keeps the
# asset path in a namespaced element, so the attribute text is read instead of the DOM.
function Get-UwpLogo([string]$Loc) {
  if (-not $Loc) { return '' }
  $man = Join-Path $Loc 'AppxManifest.xml'
  if (-not (Test-Path -LiteralPath $man)) { return '' }
  $txt = ''
  try { $txt = [IO.File]::ReadAllText($man) } catch { return '' }
  $rel = ''
  foreach ($attr in @('Square44x44Logo', 'Square150x150Logo', 'Wide310x150Logo', 'Logo')) {
    $m = [regex]::Match($txt, ($attr + '\s*=\s*"([^"]+)"'))
    if ($m.Success) { $rel = $m.Groups[1].Value; break }
  }
  if (-not $rel) {
    $any = @(Get-ChildItem -LiteralPath $Loc -Recurse -Include '*.png' -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match '(?i)\\(Assets|Images)\\' -and $_.Name -match '(?i)(44|48|150)' } |
      Select-Object -First 1)
    if ($any.Count) { return $any[0].FullName }
    return ''
  }
  $rel = $rel -replace '(?i)^~', '' -replace '(?i)^ms-appx(:///)?', '' -replace '/', '\' -replace '^\\+', ''
  $rel = [Environment]::ExpandEnvironmentVariables($rel)
  $base = Join-Path $Loc $rel
  $dir = Split-Path -Path $base -Parent
  $stem = [IO.Path]::GetFileNameWithoutExtension($base)
  $ext = [IO.Path]::GetExtension($base)
  if (-not $ext) { $ext = '.png' }
  foreach ($cand in @(
    $base,
    (Join-Path $dir ($stem + '.targetsize-48_altform-unplated' + $ext)),
    (Join-Path $dir ($stem + '.targetsize-48_altform-lightunplated' + $ext)),
    (Join-Path $dir ($stem + '.targetsize-48' + $ext)),
    (Join-Path $dir ($stem + '.scale-100' + $ext)),
    (Join-Path $dir ($stem + $ext))
  )) {
    if ($cand -and (Test-Path -LiteralPath $cand)) { return $cand }
  }
  $pick = @(Get-ChildItem -LiteralPath $dir -Filter ($stem + '*' + $ext) -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '(?i)targetsize-(48|44)' } | Select-Object -First 1)
  if (-not $pick.Count) { $pick = @(Get-ChildItem -LiteralPath $dir -Filter ($stem + '*' + $ext) -ErrorAction SilentlyContinue | Select-Object -First 1) }
  if ($pick.Count) { return $pick[0].FullName }
  return ''
}

try {
  if (-not $IconDir) { $IconDir = Join-Path $env:LOCALAPPDATA 'PaanzRemote\icons' }
  if (-not (Test-Path -LiteralPath $IconDir)) { New-Item -ItemType Directory -Path $IconDir -Force | Out-Null }

  # running process map
  $procByPath = @{}
  $procByName = @{}
  foreach ($p in @(Get-Process)) {
    try { $nm = $p.ProcessName } catch { continue }
    if (-not $procByName.ContainsKey($nm)) { $procByName[$nm] = New-Object System.Collections.Generic.List[int] }
    $procByName[$nm].Add($p.Id)
    $pp = $null
    try { $pp = $p.Path } catch { }
    if ($pp) {
      $k = $pp.ToLowerInvariant()
      if (-not $procByPath.ContainsKey($k)) { $procByPath[$k] = New-Object System.Collections.Generic.List[int] }
      $procByPath[$k].Add($p.Id)
    }
  }

  $apps = New-Object System.Collections.Generic.List[object]
  $seenKey = @{}
  $sh = New-Object -ComObject WScript.Shell

  $roots = @()
  foreach ($f in @('CommonStartMenu', 'StartMenu', 'CommonPrograms', 'Programs', 'DesktopDirectory')) {
    try { $roots += [Environment]::GetFolderPath($f) } catch { }
  }
  $lnkFiles = @()
  foreach ($r in $roots) {
    if (-not $r -or -not (Test-Path -LiteralPath $r)) { continue }
    $lnkFiles += @(Get-ChildItem -LiteralPath $r -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue)
  }

  foreach ($f in $lnkFiles) {
    try {
      $sc = $sh.CreateShortcut($f.FullName)
      $target = $sc.TargetPath
      if (-not $target) { continue }
      if ($target -match '^\{') { continue }
      if ($target -notmatch '^[A-Za-z]:\\' -and $target -notmatch '^\\\\') { continue }
      if (-not (Test-Path -LiteralPath $target)) { continue }
      $name = ($f.BaseName -replace '\.lnk$', '').Trim()
      if (-not $name) { continue }
      if ($name -match $Bad) { continue }
      $args2 = ([string]$sc.Arguments).Trim()
      if ($args2 -match '(?i)uninstall') { continue }
      $key = "$($target.ToLowerInvariant())|$($args2.ToLowerInvariant())"
      if ($seenKey.ContainsKey($key)) { continue }
      $seenKey[$key] = $true

      $iconLoc = ([string]$sc.IconLocation).Trim()
      $ip = ''; $ix = 0
      if ($iconLoc -and $iconLoc -ne ',0') {
        $parts = $iconLoc -split ','
        $ip = [Environment]::ExpandEnvironmentVariables(($parts[0] -f '').Trim())
        if ($parts.Count -gt 1) { $ix = [int]($parts[1]) }
      }
      if ($ip -match '^\@') { $ip = Resolve-IndirectString $ip }

      $apps.Add([ordered]@{
        name = $name
        kind = 'win32'
        target = $target
        args = $args2
        workdir = [string]$sc.WorkingDirectory
        iconPath = $ip
        iconIndex = $ix
        source = 'startmenu'
        lck = $f.FullName
      })
    } catch { }
  }

  # Store / UWP apps
  $pkgLoc = @{}
  try {
    foreach ($pk in @(Get-AppxPackage -ErrorAction SilentlyContinue)) {
      $fn = [string]$pk.PackageFamilyName
      if ($fn -and -not $pkgLoc.ContainsKey($fn) -and $pk.InstallLocation) { $pkgLoc[$fn] = [string]$pk.InstallLocation }
    }
  } catch { $Warnings.Add('get-appxpackage gagal: icon store app mungkin diganti huruf') }
  $uwpCount = 0
  try {
    foreach ($s in @(Get-StartApps -ErrorAction SilentlyContinue)) {
      try {
        $appId = [string]$s.AppID
        $nm = ([string]$s.Name).Trim()
        if (-not $appId -or -not $nm) { continue }
        if ($appId -notmatch '!') { continue }          # win32 entries already covered by .lnk scan
        if ($nm -match $Bad) { continue }
        if ($seenKey.ContainsKey("uwp|$appId")) { continue }
        $seenKey["uwp|$appId"] = $true
        $family = ($appId -split '!')[0]
        $exeName = ''
        $logoFile = ''
        $loc = if ($pkgLoc.ContainsKey($family)) { [string]$pkgLoc[$family] } else { '' }
        if ($loc) {
          try {
            $man = Join-Path $loc 'AppxManifest.xml'
            if (Test-Path -LiteralPath $man) {
              $mt = [regex]::Match([IO.File]::ReadAllText($man), '(?i)Executable\s*=\s*"([^"]+)"')
              if ($mt.Success) { $exeName = $mt.Groups[1].Value }
            }
            $logoFile = Get-UwpLogo $loc
          } catch { }
        }
        $apps.Add([ordered]@{
          name = $nm
          kind = 'uwp'
          target = "shell:AppsFolder\$appId"
          args = ''
          workdir = ''
          iconPath = $logoFile
          iconIndex = -1
          source = 'uwp'
          exe = $exeName
          loc = $loc
          appId = $appId
        })
        $uwpCount++
      } catch { }
    }
  } catch { $Warnings.Add('get-startapps gagal: store apps mungkin tidak muncul') }

  # finalise: id, running pids, icon file
  $now = Get-Date
  foreach ($a in $apps) {
    $id = Get-AppId $a.kind $a.target $a.name
    $a['id'] = $id
    $png = Join-Path $IconDir "$id.png"
    $pids = @()
    if ($a.kind -eq 'win32') {
      $k = ([string]$a.target).ToLowerInvariant()
      if ($procByPath.ContainsKey($k)) { $pids = @($procByPath[$k]) }
    } elseif ($a.exe) {
      $stem = [IO.Path]::GetFileNameWithoutExtension([string]$a.exe)
      if ($procByName.ContainsKey($stem)) { $pids = @($procByName[$stem]) }
    }
    $a['running'] = @($pids | ForEach-Object { [int]$_ })
    $a['canStop'] = ($a.running.Count -gt 0)

    if ((-not (Test-Path -LiteralPath $png)) -or $Rebuild -eq 1) {
      $saved = $false
      if ($a.iconPath) {
        $bm = Get-IconFromFile ([string]$a.iconPath) ([int]$a.iconIndex)
        if ($bm) { $saved = Save-AsIconPng $bm $png $IconSize }
      }
      if (-not $saved -and $a.kind -eq 'win32') {
        $bm = Get-IconFromFile ([string]$a.target) 0
        if ($bm) { $saved = Save-AsIconPng $bm $png $IconSize }
      }
      if (-not $saved) {
        $probe = if ($a.kind -eq 'win32') { [string]$a.target } elseif ($a.exe -and $a.loc) { Join-Path ([string]$a.loc) ([string]$a.exe) } else { '' }
        $bm = Get-IconFromShell $probe
        if ($bm) { $saved = Save-AsIconPng $bm $png $IconSize }
      }
      if (-not $saved) {
        $saved = New-LetterTile $a.name $png $IconSize
        if ($saved) { $a['iconFallback'] = $true }
      }
    }
    if (Test-Path -LiteralPath $png) {
      $a['hasIcon'] = $true
      $a['iconAge'] = [int]($now - (Get-Item -LiteralPath $png).LastWriteTime).TotalSeconds
    } else {
      $a['hasIcon'] = $false
    }
    $a.Remove('iconPath'); $a.Remove('iconIndex'); $a.Remove('lck'); $a.Remove('workdir'); $a.Remove('exe'); $a.Remove('loc')
  }

  $sorted = @($apps | Sort-Object { $_.name.ToLower() })
  if ($sorted.Count -gt 500) { $sorted = $sorted[0..499] }
  $Result.ok = $true
  $Result.data = [ordered]@{
    apps = $sorted
    count = $sorted.Count
    uwp = $uwpCount
    warnings = @($Warnings)
    scannedAt = (Get-Date).ToString('o')
  }
  Write-Result
  exit 0
} catch {
  $Result.error = "apps.ps1: $($_.Exception.Message)"
  Write-Result
  exit 1
}
