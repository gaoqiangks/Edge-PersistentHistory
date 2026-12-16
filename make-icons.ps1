$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$dir = Join-Path $PSScriptRoot 'extension\icons'
[void][IO.Directory]::CreateDirectory($dir)
foreach ($size in @(16, 24, 32, 48, 128)) {
  $image = [Drawing.Bitmap]::new($size,$size)
  $g = [Drawing.Graphics]::FromImage($image)
  $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.ScaleTransform(($size / 128.0), ($size / 128.0))
  $path = [Drawing.Drawing2D.GraphicsPath]::new()
  $path.AddArc(3,3,54,54,180,90)
  $path.AddArc(71,3,54,54,270,90)
  $path.AddArc(71,71,54,54,0,90)
  $path.AddArc(3,71,54,54,90,90)
  $path.CloseFigure()
  $gradient = [Drawing.Drawing2D.LinearGradientBrush]::new([Drawing.Rectangle]::new(0,0,128,128),[Drawing.Color]::FromArgb(14,157,154),[Drawing.Color]::FromArgb(0,87,99),60.0)
  $g.FillPath($gradient,$path)
  $pen = [Drawing.Pen]::new([Drawing.Color]::White, $(if($size -lt 24){11}else{9}))
  $pen.StartCap = $pen.EndCap = [Drawing.Drawing2D.LineCap]::Round
  $pen.LineJoin = [Drawing.Drawing2D.LineJoin]::Round
  $g.DrawArc($pen,26,25,78,78,148,322)
  $g.DrawLines($pen, [Drawing.Point[]]@([Drawing.Point]::new(22,62),[Drawing.Point]::new(27,83),[Drawing.Point]::new(47,77)))
  $g.DrawLines($pen, [Drawing.Point[]]@([Drawing.Point]::new(65,43),[Drawing.Point]::new(65,65),[Drawing.Point]::new(80,74)))
  $image.Save((Join-Path $dir "icon$size.png"),[Drawing.Imaging.ImageFormat]::Png)
  $pen.Dispose(); $gradient.Dispose(); $path.Dispose(); $g.Dispose(); $image.Dispose()
}
