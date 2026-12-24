# Helpers of the Windows installer check (workflows/windows-installer-check.yml).
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

# The whole screen as out\<name>.png.
function Shot([string]$name) {
  try {
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
    $bmp.Save((Join-Path 'out' "$name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    "screenshot $name.png ($($b.Width)x$($b.Height))"
  } catch {
    "no screenshot ${name}: $($_.Exception.Message)"
  }
}

# The app's processes and their windows. It fails when none of them has a window.
function Apps([string]$when) {
  $all = @(Get-Process Scape -ErrorAction SilentlyContinue)
  "$when`: $($all.Count) Scape process(es)"
  $all | Format-Table Id, MainWindowTitle, MainWindowHandle, Responding, StartTime -AutoSize | Out-String -Width 200
  $shown = @($all | Where-Object { $_.MainWindowHandle -ne 0 })
  "$when`: $($shown.Count) with a window"
  if ($shown.Count -eq 0) { Shot 'no-window' | Out-Null; throw "$when`: no Scape window" }
}
