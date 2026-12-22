param(
  [int]$Width = 1280,
  [ValidateRange(1, 99)][int]$Quality = 55,
  [int]$MinDelay = 160,
  [string]$MsgFile = '',
  [int]$MaxFrames = 0
)
# Long-lived screen capture: framed JPEGs on stdout as
#   "PRF1 <len> <w> <h> <flags> <seq>\n" + <len> raw bytes
# flags bit0 = lock screen (LogonUI) / secure desktop, bit1 = scaled.
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::ASCII

try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Windows.Forms
} catch { [Console]::Error.WriteLine('no-gdi'); exit 2 }

$Src = @"
using System;
using System.Runtime.InteropServices;
public static class DesktopProbe {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr GetInputDesktop();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, IntPtr pvInfo, uint nLength, out uint lpnLengthNeeded);
  public static string InputDesktop() {
    IntPtr h = GetInputDesktop();
    if (h == IntPtr.Zero) return "unknown";
    IntPtr buf = Marshal.AllocHGlobal(512);
    try {
      uint need = 0;
      if (!GetUserObjectInformation(h, 2, buf, 512, out need)) return "unknown";
      return Marshal.PtrToStringUni(buf) ?? "unknown";
    } finally { Marshal.FreeHGlobal(buf); }
  }
}
"@
try { Add-Type -TypeDefinition $Src -Language CSharp | Out-Null } catch { }

$scr = [System.Windows.Forms.Screen]::PrimaryScreen
if (-not $scr) { [Console]::Error.WriteLine('no-screen'); exit 3 }
$b = $scr.Bounds
if ($b.Width -lt 16 -or $b.Height -lt 16) { [Console]::Error.WriteLine('screen-too-small'); exit 3 }

$full = New-Object System.Drawing.Bitmap($b.Width, $b.Height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
$fullG = [System.Drawing.Graphics]::FromImage($full)

$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
if (-not $enc) { [Console]::Error.WriteLine('no-jpeg-encoder'); exit 2 }

$out = [Console]::OpenStandardOutput()
$prevCtl = [DateTime]::MinValue
$seq = 0
$lockedTick = 0
$lastDesktop = ''
$lockedFlag = 0

while ($true) {
  $t0 = Get-Date
  try {
    if ($MsgFile -and (Test-Path -LiteralPath $MsgFile)) {
      $fi = Get-Item -LiteralPath $MsgFile
      if ($fi.LastWriteTimeUtc -gt $prevCtl) {
        $prevCtl = $fi.LastWriteTimeUtc
        $txt = [IO.File]::ReadAllText($MsgFile)
        $p = $txt -split '\|'
        if ($p.Count -ge 1 -and $p[0] -match '^\d+$') { $Width = [int]$p[0] }
        if ($p.Count -ge 2 -and $p[1] -match '^\d+$') { $Quality = [Math]::Max(10, [Math]::Min(95, [int]$p[1])) }
        if ($p.Count -ge 3 -and $p[2] -match '^\d+$') { $MinDelay = [Math]::Max(60, [int]$p[2]) }
        if ($p.Count -ge 4) { $script:mode = $p[3] }
      }
    }

    if ($script:mode -eq 'pause') {
      Start-Sleep -Milliseconds 600
      continue
    }

    $lockedTick++
    if ($lockedTick -ge 6 -or $lockedTick -eq 1) {
      $lockedTick = 0
      $lastDesktop = try { [DesktopProbe]::InputDesktop() } catch { 'unknown' }
      $isLocked = $false
      if ($lastDesktop -and $lastDesktop -ne 'Default') { $isLocked = $true }
      if (-not $isLocked -and @(Get-Process -Name LogonUI -ErrorAction SilentlyContinue).Count -gt 0) { $isLocked = $true }
      $lockedFlag = if ($isLocked) { 1 } else { 0 }
    }

    $fullG.Clear([System.Drawing.Color]::Black)
    $fullG.CopyFromScreen($b.X, $b.Y, 0, 0, (New-Object System.Drawing.Size($b.Width, $b.Height)))

    $scaled = $false
    $target = $full
    if ($Width -lt $b.Width) {
      $scaled = $true
      $dw = [int][Math]::Round($b.Width * ([double]$Width / [double]$b.Width))
      $dh = [int][Math]::Round($b.Height * ([double]$Width / [double]$b.Width))
      $target = New-Object System.Drawing.Bitmap($dw, $dh, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
      $tg = [System.Drawing.Graphics]::FromImage($target)
      $tg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $tg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $tg.DrawImage($full, (New-Object System.Drawing.Rectangle(0, 0, $dw, $dh)))
      $tg.Dispose()
    }

    $flags = $lockedFlag
    if ($scaled) { $flags = $flags -bor 2 }
    $fw = $target.Width
    $fh = $target.Height
    $ms = New-Object System.IO.MemoryStream
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$Quality)
    $target.Save($ms, $enc, $ep)
    $ep.Dispose()
    $bytes = $ms.ToArray()
    $ms.Dispose()
    if ($target -ne $full) { $target.Dispose() }

    $seq++
    $head = "PRF1 $($bytes.Length) $fw $fh $flags $seq`n"
    $hb = [Text.Encoding]::ASCII.GetBytes($head)
    $out.Write($hb, 0, $hb.Length)
    $out.Write($bytes, 0, $bytes.Length)
    $out.Flush()

    if ($MaxFrames -gt 0 -and $seq -ge $MaxFrames) { break }
  } catch {
    [Console]::Error.WriteLine("frame-error: $($_.Exception.Message)")
  }

  $spent = [int]((Get-Date) - $t0).TotalMilliseconds
  $delay = $MinDelay - $spent
  if ($delay -lt 10) { $delay = 10 }
  Start-Sleep -Milliseconds $delay
}

$fullG.Dispose()
$full.Dispose()
exit 0
