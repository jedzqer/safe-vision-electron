# Safe Vision — 应用图标生成脚本
# 现代极简扁平风：「深绿圆角方块 + 白色盾牌 + 深绿眼睛（负空间）+ 琥珀播放键瞳孔」。
# 纯色块、无渐变；配色与界面一致（绿 #0F6B52 / 深绿 #0B3B2C / 琥珀 #BF6A2F）。
# 输出多尺寸 PNG 与 Windows .ico（PNG 压缩条目，Vista+ 支持）。
# 用法: pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/generate-icon.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$assetsDir = Join-Path $root 'assets'
$iconsDir  = Join-Path $assetsDir 'icons'
New-Item -ItemType Directory -Force -Path $assetsDir, $iconsDir | Out-Null

function Get-Color {
    param([string]$Hex, [int]$Alpha = 255)
    $h = $Hex.TrimStart('#')
    if ($h.Length -eq 8) {
        return [System.Drawing.Color]::FromArgb(
            [Convert]::ToInt32($h.Substring(0, 2), 16),
            [Convert]::ToInt32($h.Substring(2, 2), 16),
            [Convert]::ToInt32($h.Substring(4, 2), 16),
            [Convert]::ToInt32($h.Substring(6, 2), 16))
    }
    return [System.Drawing.Color]::FromArgb(
        $Alpha,
        [Convert]::ToInt32($h.Substring(0, 2), 16),
        [Convert]::ToInt32($h.Substring(2, 2), 16),
        [Convert]::ToInt32($h.Substring(4, 2), 16))
}

function New-RoundedRectPath {
    param([float]$X, [float]$Y, [float]$W, [float]$H, [float]$R)
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = 2 * $R
    $p.AddArc($X, $Y, $d, $d, 180, 90)
    $p.AddArc($X + $W - $d, $Y, $d, $d, 270, 90)
    $p.AddArc($X + $W - $d, $Y + $H - $d, $d, $d, 0, 90)
    $p.AddArc($X, $Y + $H - $d, $d, $d, 90, 90)
    $p.CloseFigure()
    return $p
}

function New-IconBitmap {
    param([int]$Size)
    $s = $Size / 1024.0

    $bmp = New-Object -TypeName System.Drawing.Bitmap -ArgumentList @($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $tileColor  = Get-Color '#0F6B52'   # 深绿（底色）
    $shieldColor = Get-Color '#FFFFFF'  # 白色（盾牌）
    $eyeColor   = Get-Color '#0B3B2C'   # 墨绿（眼睛负空间）
    $playColor  = Get-Color '#BF6A2F'   # 琥珀（播放键，应用主色）

    # ---- 背景圆角方块 ----
    $bgPath = New-RoundedRectPath 16 16 992 992 224
    $g.FillPath((New-Object -TypeName System.Drawing.SolidBrush -ArgumentList @($tileColor)), $bgPath)

    # ---- 盾牌（白色实心） ----
    $shield = New-Object System.Drawing.Drawing2D.GraphicsPath
    $shield.AddArc(306 * $s, 208 * $s, 140 * $s, 140 * $s, 180, 90)
    $shield.AddArc(578 * $s, 208 * $s, 140 * $s, 140 * $s, 270, 90)
    $shield.AddBezier(718 * $s, 278 * $s, 718 * $s, 478 * $s, 692 * $s, 652 * $s, 512 * $s, 780 * $s)
    $shield.AddBezier(512 * $s, 780 * $s, 332 * $s, 652 * $s, 306 * $s, 478 * $s, 306 * $s, 278 * $s)
    $shield.CloseFigure()
    $g.FillPath((New-Object -TypeName System.Drawing.SolidBrush -ArgumentList @($shieldColor)), $shield)

    # ---- 眼睛（墨绿负空间杏仁形） ----
    $eye = New-Object System.Drawing.Drawing2D.GraphicsPath
    $eye.AddBezier(380 * $s, 470 * $s, 410 * $s, 362 * $s, 614 * $s, 362 * $s, 644 * $s, 470 * $s)
    $eye.AddBezier(644 * $s, 470 * $s, 614 * $s, 578 * $s, 410 * $s, 578 * $s, 380 * $s, 470 * $s)
    $eye.CloseFigure()
    $g.FillPath((New-Object -TypeName System.Drawing.SolidBrush -ArgumentList @($eyeColor)), $eye)

    # ---- 播放键瞳孔（琥珀色） ----
    $tri = New-Object System.Drawing.Drawing2D.GraphicsPath
    $tri.AddPolygon([System.Drawing.PointF[]]@(
        (New-Object -TypeName System.Drawing.PointF -ArgumentList @([float](484 * $s), [float](438 * $s))),
        (New-Object -TypeName System.Drawing.PointF -ArgumentList @([float](484 * $s), [float](502 * $s))),
        (New-Object -TypeName System.Drawing.PointF -ArgumentList @([float](552 * $s), [float](470 * $s)))))
    $tri.CloseFigure()
    $g.FillPath((New-Object -TypeName System.Drawing.SolidBrush -ArgumentList @($playColor)), $tri)

    $g.Dispose()
    return $bmp
}

$sizes = @(16, 24, 32, 48, 64, 128, 256, 512)
foreach ($sz in $sizes) {
    $bmp = New-IconBitmap $sz
    $bmp.Save((Join-Path $iconsDir "icon-$sz.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Host "已生成 assets/icons/icon-$sz.png"
}
$master = New-IconBitmap 1024
$master.Save((Join-Path $assetsDir 'icon.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$master.Dispose()
Write-Host '已生成 assets/icon.png (1024)'

# ---- 组装 .ico（PNG 压缩条目，Vista+ 支持） ----
$icoSizes = @(16, 24, 32, 48, 64, 128, 256)
$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ms)
$bw.Write([UInt16]0)   # reserved
$bw.Write([UInt16]1)   # type: icon
$bw.Write([UInt16]$icoSizes.Count)
$offset = 6 + 16 * $icoSizes.Count
foreach ($sz in $icoSizes) {
    $dim = if ($sz -ge 256) { 0 } else { $sz }   # 0 表示 256
    $data = [System.IO.File]::ReadAllBytes((Join-Path $iconsDir "icon-$sz.png"))
    $bw.Write([byte]$dim)
    $bw.Write([byte]$dim)
    $bw.Write([byte]0)
    $bw.Write([byte]0)
    $bw.Write([UInt16]1)   # planes
    $bw.Write([UInt16]32)  # bit count
    $bw.Write([UInt32]$data.Length)
    $bw.Write([UInt32]$offset)
    $offset += $data.Length
}
foreach ($sz in $icoSizes) {
    $data = [System.IO.File]::ReadAllBytes((Join-Path $iconsDir "icon-$sz.png"))
    $bw.Write($data)
}
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $assetsDir 'icon.ico'), $ms.ToArray())
$bw.Dispose()
$ms.Dispose()
Write-Host '已生成 assets/icon.ico'
