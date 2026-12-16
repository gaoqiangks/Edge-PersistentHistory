# Generate the toolbar marks independently of the full-colour app / store logo.
# Run under Windows PowerShell 5.1 or PowerShell 7. No browser or network required.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$icons = Join-Path $PSScriptRoot 'extension\icons\toolbar'
$work = Join-Path $PSScriptRoot 'build'
foreach ($folder in @($icons, $work)) { [void][IO.Directory]::CreateDirectory($folder) }

# A 16-unit design grid with transparent gaps. Rasterise the vector shapes only
# once at each resolution, then colour both icons with exactly the same alpha.
if (-not ('EdgeHistory.ArchiveGlyph' -as [type])) {
    Add-Type -TypeDefinition @'
using System;

namespace EdgeHistory {
    public static class ArchiveGlyph {
        static bool RoundedRect(double x, double y, double left, double top,
                                double right, double bottom, double radius) {
            double dx = Math.Max(0, Math.Max(left + radius - x, x - right + radius));
            double dy = Math.Max(0, Math.Max(top + radius - y, y - bottom + radius));
            return dx * dx + dy * dy <= radius * radius;
        }

        static bool Stroke(double x, double y, double endX, double endY, double radius) {
            double t = Math.Max(0, Math.Min(1, (x * endX + y * endY) /
                                                (endX * endX + endY * endY)));
            double dx = x - t * endX, dy = y - t * endY;
            return dx * dx + dy * dy <= radius * radius;
        }

        static bool Ink(double x, double y, int size) {
            // Lid and drawer. A small recessed label stays clear of the clock.
            if (RoundedRect(x, y, 0, 1, 16, 4, 1)) return true;
            double dx = x - 11.5, dy = y - 11.5;
            double r2 = dx * dx + dy * dy;
            if (r2 > 5.55 * 5.55)
                return RoundedRect(x, y, 1, 5, 15, 14, 1.25) &&
                      !RoundedRect(x, y, 2.75, 7, 6.18, 8.5, 0.75);

            // Knock the hands out of the clock, slightly bolder at small sizes.
            double pen = size <= 20 ? 0.70 : 0.62;
            return r2 <= 4.5 * 4.5 &&
                  !Stroke(dx, dy, 0, -2.52, pen) && !Stroke(dx, dy, 1.89, 1.12, pen);
        }

        public static byte[] Raster(int size) {
            const int n = 16;
            byte[] pixels = new byte[size * size];
            double step = 16.0 / (n * size);
            for (int y = 0; y < size; y++)
                for (int x = 0; x < size; x++) {
                    int hits = 0;
                    for (int sy = 0; sy < n; sy++)
                        for (int sx = 0; sx < n; sx++)
                            if (Ink((x * n + sx + 0.5) * step,
                                    (y * n + sy + 0.5) * step, size)) hits++;
                    pixels[y * size + x] = (byte)((hits * 255 + n * n / 2) / (n * n));
                }
            return pixels;
        }
    }
}
'@
}

$sizes = @(16,20,24,32,40,48,64,128)
$sheet = [Drawing.Bitmap]::new(844, 384)
$graphics = [Drawing.Graphics]::FromImage($sheet)
$font = [Drawing.Font]::new('Segoe UI', 14, [Drawing.FontStyle]::Regular, [Drawing.GraphicsUnit]::Pixel)
$format = [Drawing.StringFormat]::new()
$format.Alignment = [Drawing.StringAlignment]::Center
try {
    $graphics.Clear([Drawing.Color]::White)
    $graphics.FillRectangle([Drawing.Brushes]::Black, 0, 192, 844, 192)
    $graphics.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $left = 36
    foreach ($size in $sizes) {
        $alpha = [EdgeHistory.ArchiveGlyph]::Raster($size)
        $width = $size + 50
        foreach ($shade in @('black','white')) {
            $rgb = if ($shade -eq 'black') { 0 } else { 255 }
            $row = if ($rgb) { 192 } else { 0 }
            $brush = if ($rgb) { [Drawing.Brushes]::White } else { [Drawing.Brushes]::Black }
            $file = Join-Path $icons "$shade-$size.png"
            $bitmap = [Drawing.Bitmap]::new($size, $size, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
            try {
                for ($y=0; $y -lt $size; $y++) {
                    for ($x=0; $x -lt $size; $x++) {
                        $a = $alpha[$y * $size + $x]
                        $bitmap.SetPixel($x,$y,[Drawing.Color]::FromArgb($a,$rgb,$rgb,$rgb))
                    }
                }
                $bitmap.Save($file, [Drawing.Imaging.ImageFormat]::Png)
            } finally { $bitmap.Dispose() }

            # Inspect the actual saved PNG, including all antialiased edge pixels.
            $png = [Drawing.Bitmap]::new($file)
            try {
                if ($png.Width -ne $size -or $png.Height -ne $size -or
                    $alpha -notcontains 0 -or $alpha -notcontains 255) { throw "Incorrect mask: $file" }
                for ($y=0; $y -lt $size; $y++) {
                    for ($x=0; $x -lt $size; $x++) {
                        $p = $png.GetPixel($x,$y)
                        if ($p.A -ne $alpha[$y * $size + $x] -or
                            ($p.A -gt 0 -and ($p.R -ne $rgb -or $p.G -ne $rgb -or $p.B -ne $rgb))) {
                            throw "Incorrect RGBA in $file at $x, $y"
                        }
                    }
                }
                $graphics.DrawImageUnscaled($png, ($left + 25), ($row + 82 - $size / 2))
                $graphics.DrawString("$size px", $font, $brush, ($left + $width / 2), ($row + 154), $format)
            } finally { $png.Dispose() }
        }
        $left += $width
    }
    $sheet.Save((Join-Path $work 'toolbar-icons-preview.png'), [Drawing.Imaging.ImageFormat]::Png)
    Write-Output 'PASS: 16 monochrome PNGs with matching alpha masks and correct dimensions.'
} finally {
    $font.Dispose()
    $format.Dispose()
    $graphics.Dispose()
    $sheet.Dispose()
}
