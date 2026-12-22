# Regenerate web/icon-192.png and web/icon-512.png from the vector mark in web/icon.svg.
param([string]$OutDir = (Join-Path (Split-Path $PSScriptRoot -Parent) 'web'))

Add-Type -AssemblyName System.Drawing
$sizes = @(192, 512)
foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap $s, $s
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $k = $s / 512.0

  function Round-Rect([double]$x, [double]$y, [double]$w, [double]$h, [double]$r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $p.AddArc($x, $y, $d, $d, 180, 90)
    $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $p.CloseFigure()
    return $p
  }

  $bgRect = Round-Rect 0 0 $s $s (112 * $k)
  $rect = New-Object System.Drawing.RectangleF(0, 0, [single]$s, [single]$s)
  $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect,
    [System.Drawing.Color]::FromArgb(255, 17, 26, 46),
    [System.Drawing.Color]::FromArgb(255, 8, 11, 18), 45)
  $g.FillPath($bgBrush, $bgRect)

  $fgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect,
    [System.Drawing.Color]::FromArgb(255, 157, 180, 255),
    [System.Drawing.Color]::FromArgb(255, 95, 127, 240), 45)
  $pen = New-Object System.Drawing.Pen($fgBrush, [single](26 * $k))
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $cx = [single](256 * $k); $top = [single](96 * $k)
  $g.DrawLine($pen, $cx, $top, $cx, [single](208 * $k))
  $r = [single](132 * $k)
  $g.DrawArc($pen, [single]($cx - $r), [single](($top + 112 * $k) - $r), [single]($r * 2), [single]($r * 2), 135, 270)

  $green = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(230, 53, 217, 154))
  $gpen = New-Object System.Drawing.Pen($green, [single](22 * $k))
  $gpen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $gpen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $ox = [single](96 * $k); $oy = [single](416 * $k)
  foreach ($rr in @(88, 160)) {
    $rad = [single]($rr * $k)
    $g.DrawArc($gpen, ($ox - $rad), ($oy - $rad), [single]($rad * 2), [single]($rad * 2), 180, 90)
  }
  $g.FillEllipse($green, ($ox - [single](16 * $k)), ($oy - [single](16 * $k)), [single](32 * $k), [single](32 * $k))

  $pen.Dispose(); $gpen.Dispose(); $fgBrush.Dispose(); $bgBrush.Dispose(); $green.Dispose()
  $g.Dispose()
  $file = Join-Path $OutDir "icon-$s.png"
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Output ("wrote {0} ({1} bytes)" -f $file, (Get-Item $file).Length)
}
