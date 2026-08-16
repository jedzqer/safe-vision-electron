# Icon render pipeline: rasterize assets/icon.svg into all PNG sizes via Edge/Chrome headless.
# Usage: powershell -ExecutionPolicy Bypass -File scripts/render-icons.ps1
# Output: assets/icon.png (1024) + assets/icons/icon-{16..512}.png
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$svg = Join-Path $root 'assets\icon.svg'
$out1024 = Join-Path $root 'assets\icon.png'
$outDir = Join-Path $root 'assets\icons'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$browser = $null
foreach ($p in @(
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Google\Chrome\Application\chrome.exe'
)) { if (Test-Path $p) { $browser = $p; break } }
if (-not $browser) { throw 'No Edge/Chrome found, cannot render icons' }

$svgUri = 'file:///' + ($svg -replace '\\', '/')
$tmp = Join-Path $env:TEMP ('safe-vision-icons-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null

try {
    $sizes = @(16, 24, 32, 48, 64, 128, 256, 512, 1024)
    foreach ($size in $sizes) {
        $wrap = Join-Path $tmp "wrap-$size.html"
        $html = '<!DOCTYPE html><html><head><style>html,body{margin:0;padding:0;overflow:hidden;background:transparent}img{display:block;width:100vw;height:100vh}</style></head><body><img src="' + $svgUri + '"></body></html>'
        Set-Content -Path $wrap -Value $html -Encoding UTF8
        $out = if ($size -eq 1024) { $out1024 } else { Join-Path $outDir "icon-$size.png" }
        $wrapUri = 'file:///' + ($wrap -replace '\\', '/')
        $oldEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'  # Edge 的 stderr 噪音不应终止渲染
        & $browser --headless=new --disable-gpu --no-first-run --no-default-browser-check `
            --user-data-dir="$tmp\profile-$size" --default-background-color=00000000 `
            --window-size="$size,$size" --virtual-time-budget=3000 `
            --screenshot=$out $wrapUri 2>$null | Out-Null
        $ErrorActionPreference = $oldEap
        if (-not (Test-Path $out)) { throw "Render failed: $out" }
        Write-Host "  rendered ${size}x${size} -> $out"
    }
    Write-Host 'OK: all icon sizes rendered'
}
finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
