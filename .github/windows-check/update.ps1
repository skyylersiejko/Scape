# Helpers of the Windows update check (workflows/windows-update-check.yml).
. "$PSScriptRoot\check.ps1"

$Port = 9333
$Profile_ = Join-Path $env:APPDATA 'Scape'
$Link = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Scape.lnk'

# Asks again every second until it gets an answer that isn't empty or false.
function WaitFor([string]$what, [int]$seconds, [scriptblock]$ask) {
  $end = (Get-Date).AddSeconds($seconds)
  do {
    $answer = & $ask
    if ($answer) { return $answer }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $end)
  Shot 'waited-in-vain' | Out-Null
  throw "waited $seconds s for: $what"
}

# The feed (feed.mjs). A program that a step has started may end with that step, so each step starts it when it doesn't
# answer.
function FeedAnswers {
  try { (Invoke-WebRequest 'http://127.0.0.1:48261/latest.yml' -TimeoutSec 5).StatusCode -eq 200 } catch { $false }
}
function StartFeed {
  if (FeedAnswers) { return 'the feed is there' }
  Start-Process node -ArgumentList "$PSScriptRoot\feed.mjs", 'feed', 'out\feed.txt' -WindowStyle Hidden
  WaitFor 'the feed' 30 { FeedAnswers } | Out-Null
  'the feed is started'
}

# Where the shortcut leads, and which version is there: '' while the installer replaces it, also when the file is gone or
# only half there by the time it is read.
function Exe { (New-Object -ComObject WScript.Shell).CreateShortcut($Link).TargetPath }
function Version {
  $exe = Exe
  if ($exe -and (Test-Path $exe)) { "$((Get-Item $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion)" } else { '' }
}

# An expression in the app's page; null while there is no page. That is an answer, not a mistake: a step ends with
# the exit code of its last program, so it isn't left standing.
$PSNativeCommandUseErrorActionPreference = $false
function Page([string]$expression) {
  $out = node "$PSScriptRoot\evaluate.mjs" $Port $expression 2>$null
  $there = $LASTEXITCODE -eq 0
  $global:LASTEXITCODE = 0
  if ($there) { $out | ConvertFrom-Json } else { $null }
}
function UpdateState { Page 'window.electronAPI.update.state()' }
# What the bar says: '' while there is none.
function Bar { Page "document.querySelector('.update-box:not([hidden]) .update-line')?.innerText ?? ''" }

# Installs a version without a window, over whatever is there, for a player who has never played.
function Install([string]$version) {
  StopScape
  KeepUpdatesLog
  Remove-Item $Profile_ -Recurse -Force -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath "builds\Scape-Setup-$version-win.exe" -ArgumentList '/S' -PassThru
  if (-not $p.WaitForExit(300000)) { throw "the installer of $version is still running after 5 minutes" }
  if ($p.ExitCode -ne 0) { throw "the installer of $version ended with $($p.ExitCode)" }
  if (-not (Version).StartsWith($version)) { throw "installed $version, but there is $(Version)" }
  # What an earlier case has downloaded.
  Remove-Item (Join-Path $env:LOCALAPPDATA 'scape-willow-updater\pending') -Recurse -Force -ErrorAction SilentlyContinue
  "installed $version"
}

# The app's windows; none while the installer replaces it.
function AppWindows { @(Get-Process Scape -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }) }

function StartScape {
  Start-Process -FilePath (Exe) -ArgumentList "--remote-debugging-port=$Port" | Out-Null
  WaitFor 'the start screen' 90 { Page "document.querySelector('#btn-play') !== null" } | Out-Null
  "started $(Version)"
}
function StopScape {
  Get-Process Scape -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Seconds 2
}
# As a player closes it: with the window's X.
function CloseScape {
  $shown = @(AppWindows)
  if ($shown.Count -ne 1) { throw "$($shown.Count) Scape windows" }
  $shown[0].CloseMainWindow() | Out-Null
  WaitFor 'Scape to end' 30 { -not (Get-Process Scape -ErrorAction SilentlyContinue) } | Out-Null
  'closed'
}

# The downloaded installer and the old version's uninstaller, while they are at work.
function Installers { @(Get-Process | Where-Object { $_.Path -match '\\scape-willow-updater\\|\\ns\w+\.tmp\\' }) }

# Waits until an update that nobody looks at has come and gone. It must not open a window: no progress, no message box.
function WaitForQuietUpdate([int]$seconds) {
  $begun = Get-Date
  WaitFor 'the installer to start' 30 { (Installers).Count -gt 0 } | Out-Null
  WaitFor 'the installer to end' $seconds {
    $windows = @(Installers | Where-Object { $_.MainWindowHandle -ne 0 })
    if ($windows.Count -gt 0) {
      Shot 'a-window-of-the-installer' | Out-Null
      throw "the installer has opened a window: '$($windows[0].MainWindowTitle)'"
    }
    (Installers).Count -eq 0
  } | Out-Null
  "the installer was at work for about $([int]((Get-Date) - $begun).TotalSeconds) s"
}

# Closes every window of a program that can be closed, as its X does: a question counts that as "Cancel". A key would go
# to whatever has the keyboard, and on a new Windows that can be a page of its own over everything.
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class WindowCloser {
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  const uint Close = 0x0010;
  public static void CloseAll(int of) {
    EnumWindows((window, data) => {
      uint process;
      GetWindowThreadProcessId(window, out process);
      if (process == of && IsWindowVisible(window) && IsWindowEnabled(window)) PostMessage(window, Close, IntPtr.Zero, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
  }
}
'@
# Cancels whatever the installer asks, until it is gone.
function CancelInstaller([int]$seconds) {
  WaitFor 'the installer to give up' $seconds {
    foreach ($one in Installers) { [WindowCloser]::CloseAll($one.Id) }
    (Installers).Count -eq 0
  } | Out-Null
}

function UpdatesLog { Get-Content (Join-Path $Profile_ 'updates.log') -ErrorAction SilentlyContinue }
function KeepUpdatesLog { UpdatesLog | Out-File out\updates.txt -Append }

StartFeed
