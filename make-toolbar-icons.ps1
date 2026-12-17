# Generate the toolbar marks independently of the full-colour app / store logo.
# Run under Windows PowerShell 5.1 or PowerShell 7. No browser or network required.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$icons = Join-Path $PSScriptRoot 'extension\icons\toolbar'
$work = Join-Path $PSScriptRoot 'build'
foreach ($folder in @($icons, $work)) { [void][IO.Directory]::CreateDirectory($folder) }

# A 16-unit design grid with transparent gaps. Rasterise the vector shapes only
# once at each resolution, then colour both icons with exactly the same alpha.
if (-not ('EdgeHistory.ToolbarGlyph' -as [type])) {
    Add-Type -TypeDefinition @'
using System;

namespace EdgeHistory {
    public static class ToolbarGlyph {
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

        static bool Classic(double x, double y, int size) {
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

        static bool Archive(double x, double y, int size) {
            // Carve a clear gap between the box and the clock even at 16px.
            double pen = size <= 20 ? .56 : .51;
            double dx = x - 11.25, dy = y - 11.25;
            double r = Math.Sqrt(dx * dx + dy * dy);
            if (r < 5.7)
                return Math.Abs(r - 4) <= pen || Stroke(dx, dy, 0, -2, pen) ||
                       Stroke(dx, dy, 1.55, .95, pen);
            bool lid = RoundedRect(x, y, .15, 1, 15.85, 5.1, 1.15) &&
                      !RoundedRect(x, y, 1.25, 2.1, 14.75, 4, .24);
            bool box = y >= 4.5 && RoundedRect(x, y, 1, 4, 15, 14.4, 1.8) &&
                      !RoundedRect(x, y, 2.1, 4, 13.9, 13.3, .72);
            return lid || box || Stroke(x - 4, y - 7.5, 1.75, 0, pen);
        }

        static bool Book(double x, double y, int size) {
            // Facing pages, a centre fold and a narrow ribbon in the right leaf.
            double pen = size <= 20 ? .57 : .52;
            double u = Math.Abs(x - 8);
            double top = 2.05 + .077 * (u - 4.4) * (u - 4.4);
            double bottom = top + 10.85;
            if (y >= top && y <= bottom && (u <= pen || Math.Abs(u - 7.25) <= pen)) return true;
            if (u <= 7.25 && (Math.Abs(y - top) <= pen || Math.Abs(y - bottom) <= pen)) return true;
            if (u > 7.25 && RoundedRect(u, y, 7.25 - pen, 2.68 - pen, 7.25 + pen, 13.53 + pen, pen)) return true;
            return (y >= top && y <= 7.7 && (Math.Abs(x - 10.65) <= pen || Math.Abs(x - 13.15) <= pen)) ||
                   Stroke(x - 10.65, y - 7.7, 1.25, -1.1, pen) ||
                   Stroke(x - 13.15, y - 7.7, -1.25, -1.1, pen);
        }

        static bool Hourglass(double x, double y, int size) {
            // The two bowls share a waist. The lower mound and upper sand are solid.
            double u = Math.Abs(x - 8), v = Math.Abs(y - 8);
            if (Stroke(u, v - 7.1, 5.9, 0, .72)) return true;
            if (v > 7.1) return false;
            double t = Math.Min(1, v / 6.2);
            double edge = .9 + 4.05 * t * (2 - t);
            double slope = 8.1 / 6.2 * (1 - t);
            double pen = size <= 20 ? .58 : .53;
            if (Math.Abs(u - edge) <= pen * Math.Sqrt(1 + slope * slope)) return true;
            return y < 8 ? (v <= 3.85 && u <= edge) : (v >= 3.65 + .86 * u && u < edge);
        }

        public static byte[] Raster(string style, int size) {
            Func<double,double,int,bool> ink;
            switch (style) {
                case "archive": ink = Archive; break;
                case "book": ink = Book; break;
                case "hourglass": ink = Hourglass; break;
                case "classic": ink = Classic; break;
                default: throw new ArgumentException("Unknown style");
            }
            const int n = 16;
            byte[] pixels = new byte[size * size];
            double step = 16.0 / (n * size);
            for (int y = 0; y < size; y++)
                for (int x = 0; x < size; x++) {
                    int hits = 0;
                    for (int sy = 0; sy < n; sy++)
                        for (int sx = 0; sx < n; sx++)
                            if (ink((x * n + sx + 0.5) * step,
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
$styles = @('archive','book','hourglass','classic')
$sheet = [Drawing.Bitmap]::new(844, (384 * $styles.Count))
$graphics = [Drawing.Graphics]::FromImage($sheet)
$font = [Drawing.Font]::new('Segoe UI', 14, [Drawing.FontStyle]::Regular, [Drawing.GraphicsUnit]::Pixel)
$format = [Drawing.StringFormat]::new()
$format.Alignment = [Drawing.StringAlignment]::Center
try {
    $graphics.Clear([Drawing.Color]::White)
    $graphics.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    foreach ($style in $styles) {
        $top = $styles.IndexOf($style) * 384
        $prefix = if ($style -eq 'archive') { '' } else { "$style-" }
        $graphics.FillRectangle([Drawing.Brushes]::Black, 0, ($top + 192), 844, 192)
        $left = 36
        foreach ($size in $sizes) {
            $alpha = [EdgeHistory.ToolbarGlyph]::Raster($style, $size)
            $width = $size + 50
            foreach ($shade in @('black','white')) {
                $rgb = if ($shade -eq 'black') { 0 } else { 255 }
                $row = $top + 192 * [int]($rgb -gt 0)
                $brush = if ($rgb) { [Drawing.Brushes]::White } else { [Drawing.Brushes]::Black }
                $file = Join-Path $icons "$prefix$shade-$size.png"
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
    }
    $sheet.Save((Join-Path $work 'toolbar-icons-preview.png'), [Drawing.Imaging.ImageFormat]::Png)
    Write-Output 'PASS: 64 monochrome PNGs with matching alpha masks and correct dimensions.'
} finally {
    $font.Dispose()
    $format.Dispose()
    $graphics.Dispose()
    $sheet.Dispose()
}
