<#
.SYNOPSIS
  Checks, end to end, that the Herdr quota bar can read Antigravity (agy) on this Windows machine.

.DESCRIPTION
  Prints PASS <name> or FAIL <name>: <what to do> for five checks and exits 1 if any failed.
  Safe to rerun. It never opens a prompt and never starts agy interactively: agy only runs as
  "agy --version" and inside mods/usage-limits-fleet-canary/helpers/agy-usage.sh, which has its own
  deadline, empty stdin and a stubbed browser. Nothing secret is read or printed.

  Run it on the machine whose Herdr window shows the bar. Needs Git for Windows (the helper is POSIX sh).

.PARAMETER Install
  Copy mods/usage-limits-fleet-canary from this checkout into <AppHome>\mods when it is missing or
  differs. Without it the script only checks.

.PARAMETER AppHome
  Herdr app home. Default: $env:HERDR_APP_HOME, else <profile>\.config\herdr-app, the default this
  repo documents (INSTALL.md); the Windows location is not verified, so pass it if yours differs.

.PARAMETER SourceDir
  The mod to install. Default: this checkout's mods\usage-limits-fleet-canary.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows\check-agy-quota.ps1 -Install
#>
[CmdletBinding()]
param(
  [switch]$Install,
  [string]$AppHome = $(if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config\herdr-app' }),
  [string]$SourceDir = (Join-Path $PSScriptRoot '..\..\mods\usage-limits-fleet-canary')
)

$MOD = 'usage-limits-fleet-canary'
$MIN_VERSION = @(1, 1, 11)
$STALE_AFTER_S = 15 * 60
$CLOCK_SKEW_S = 60
$VERSION_DEADLINE_MS = 20 * 1000
$HELPER_DEADLINE_MS = 150 * 1000
$failures = 0

function Pass($name, $detail) {
  Write-Output "PASS $name"
  if ($detail) { Write-Output "  $detail" }
}

function Fail($name, $todo) {
  $script:failures++
  Write-Output "FAIL ${name}: $todo"
}

# Runs a program with no stdin and a deadline; returns its exit code, stdout and stderr, or TimedOut.
function Invoke-Capped($file, $arguments, $deadlineMs) {
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $file
  $info.Arguments = ($arguments | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' '
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $proc = [System.Diagnostics.Process]::Start($info)
  $proc.StandardInput.Close()
  $out = $proc.StandardOutput.ReadToEndAsync()
  $err = $proc.StandardError.ReadToEndAsync()
  if (-not $proc.WaitForExit($deadlineMs)) {
    try { $proc.Kill() } catch { }
    return @{ TimedOut = $true; Code = $null; Out = ''; Err = '' }
  }
  $proc.WaitForExit()
  return @{ TimedOut = $false; Code = $proc.ExitCode; Out = $out.Result; Err = $err.Result }
}

function Find-Agy {
  $found = Get-Command agy -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.Source }
  # The same fallback as helpers/agy-usage.sh, so this check and the bar find the same agy.
  if ($env:LOCALAPPDATA) {
    $candidate = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  }
  return $null
}

# Same order as the bar (io/sh.js): a plain sh on PATH first, then the one bundled with Git.
function Find-Sh {
  $plain = Get-Command sh -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($plain) { return $plain.Source }
  $git = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($git) {
    $core = (& $git.Source --exec-path 2>$null | Select-Object -First 1)
    if ($core -match '^(.*)[\\/][^\\/]+[\\/]libexec[\\/]git-core$') {
      $bundled = Join-Path $Matches[1] 'bin\sh.exe'
      if (Test-Path -LiteralPath $bundled -PathType Leaf) { return $bundled }
    }
  }
  foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
    if (-not $root) { continue }
    $candidate = Join-Path $root 'Git\bin\sh.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  }
  return $null
}

# A shell script with CRLF line endings breaks under sh, so helpers are compared and copied as LF.
function Get-LfBytes($path) {
  $bytes = [System.IO.File]::ReadAllBytes($path)
  $kept = New-Object 'System.Collections.Generic.List[byte]' $bytes.Length
  foreach ($b in $bytes) { if ($b -ne 13) { $kept.Add($b) } }
  return , $kept.ToArray()
}

function Get-Sha($bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  return [BitConverter]::ToString($sha.ComputeHash($bytes))
}

function Install-Mod($source, $target) {
  New-Item -ItemType Directory -Force -Path $target | Out-Null
  Get-ChildItem -LiteralPath $source -Recurse -File | ForEach-Object {
    $relative = $_.FullName.Substring((Get-Item -LiteralPath $source).FullName.Length).TrimStart('\', '/')
    $dest = Join-Path $target $relative
    New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
    if ($_.Extension -eq '.sh') {
      [System.IO.File]::WriteAllBytes($dest, (Get-LfBytes $_.FullName))
    } else {
      Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
    }
  }
}

# Mirrors providers/agy.js: seconds since the epoch, $null for no reset time, $false when unreadable.
function Get-ResetSeconds($value) {
  if ($null -eq $value) { return $null }
  if ($value -is [datetime]) { $seconds = ([DateTimeOffset]$value.ToUniversalTime()).ToUnixTimeSeconds() }
  elseif ($value -is [string] -and $value -match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$') {
    try {
      $seconds = [DateTimeOffset]::Parse($value, [Globalization.CultureInfo]::InvariantCulture).ToUnixTimeSeconds()
    } catch { return $false }
  } else { return $false }
  if ($seconds -gt 0) { return $seconds }
  return $null
}

function Get-Percent($remaining) {
  if ($remaining -eq 0) { return 100 }
  return [Math]::Min(99, [int][Math]::Floor((1 - $remaining) * 100 + 0.5))
}

# Returns @{ Windows = list; Error = text }.
function Read-Windows($report) {
  $bad = @{ Windows = $null; Error = 'the saved report is not a usage report' }
  if ($null -eq $report -or $report.status -ne 'SUCCESS' -or $report.num_turns -ne 0 -or $report.command.name -ne 'usage') { return $bad }
  $groups = @($report.command.data.groups)
  if ($groups.Count -gt 8) { return $bad }
  $buckets = @()
  foreach ($group in $groups) { $buckets += @($group.buckets) }
  $kinds = @(
    @('gemini-5h', 'session'), @('gemini-weekly', 'weekly_all'),
    @('3p-5h', '3p_session'), @('3p-weekly', '3p_weekly'))
  $windows = @()
  foreach ($kind in $kinds) {
    $found = @($buckets | Where-Object { $_.id -eq $kind[0] })
    if ($found.Count -gt 1) { return $bad }
    if ($found.Count -eq 0) { $windows += @{ Id = $kind[1]; Skipped = 'not reported' }; continue }
    $bucket = $found[0]
    if ($bucket.disabled -eq $true) { $windows += @{ Id = $kind[1]; Skipped = 'disabled' }; continue }
    $remaining = $bucket.remaining_fraction
    $isNumber = ($remaining -is [double]) -or ($remaining -is [int]) -or ($remaining -is [long]) -or ($remaining -is [decimal])
    $reset = Get-ResetSeconds $bucket.reset_time
    if (-not $isNumber -or $remaining -lt 0 -or $remaining -gt 1 -or $reset -is [bool]) { return $bad }
    $windows += @{ Id = $kind[1]; Percent = (Get-Percent $remaining); Reset = $reset; Skipped = $null }
  }
  if (@($windows | Where-Object { -not $_.Skipped }).Count -eq 0) {
    return @{ Windows = $null; Error = 'the report has no enabled window' }
  }
  return @{ Windows = $windows; Error = $null }
}

# ---- 1. agy-version ---------------------------------------------------------------------------
$agy = Find-Agy
$agyOk = $false
if (-not $agy) {
  Fail 'agy-version' 'install agy (Antigravity CLI) 1.1.11 or newer and make sure `agy` is on PATH'
} else {
  try {
    $ran = Invoke-Capped $agy @('--version') $VERSION_DEADLINE_MS
  } catch {
    $ran = @{ TimedOut = $false; Code = -1; Out = ''; Err = '' }
  }
  $first = ($ran.Out -split "`r?`n" | Select-Object -First 1)
  if ($ran.TimedOut) {
    Fail 'agy-version' "'$agy --version' did not answer in 20 seconds; check that agy starts from a terminal"
  } elseif ($first -notmatch '^\s*(\d+)\.(\d+)\.(\d+)') {
    Fail 'agy-version' "'$agy --version' did not print a version number; reinstall or update agy"
  } else {
    $have = @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
    $older = $false
    foreach ($i in 0..2) {
      if ($have[$i] -ne $MIN_VERSION[$i]) { $older = $have[$i] -lt $MIN_VERSION[$i]; break }
    }
    if ($older) {
      Fail 'agy-version' ("agy {0} is older than {1}; update agy" -f ($have -join '.'), ($MIN_VERSION -join '.'))
    } else {
      $agyOk = $true
      Pass 'agy-version' ("agy {0} at {1}" -f ($have -join '.'), $agy)
    }
  }
}

# ---- 2. git-sh --------------------------------------------------------------------------------
$sh = Find-Sh
if (-not $sh) {
  Fail 'git-sh' 'install Git for Windows (https://gitforwindows.org); the helper runs through its sh.exe'
} else {
  Pass 'git-sh' $sh
}

# ---- 3. mod-installed -------------------------------------------------------------------------
$modDir = Join-Path $AppHome "mods\$MOD"
$helper = Join-Path $modDir 'helpers\agy-usage.sh'
$sourceHelper = Join-Path $SourceDir 'helpers\agy-usage.sh'
$haveSource = Test-Path -LiteralPath $sourceHelper -PathType Leaf

function Test-ModInstalled {
  foreach ($part in @('mod.json', 'providers\agy.js', 'helpers\agy-usage.sh')) {
    if (-not (Test-Path -LiteralPath (Join-Path $modDir $part) -PathType Leaf)) { return "missing $part" }
  }
  if ($haveSource) {
    $installed = [System.IO.File]::ReadAllBytes($helper)
    if ($installed -contains 13) { return 'helper has CRLF line endings, which break sh' }
    if ((Get-Sha $installed) -ne (Get-Sha (Get-LfBytes $sourceHelper))) { return 'helper differs from this checkout' }
  }
  return $null
}

$problem = Test-ModInstalled
if ($problem -and $Install) {
  if (-not (Test-Path -LiteralPath (Join-Path $SourceDir 'mod.json') -PathType Leaf)) {
    Fail 'mod-installed' "cannot install: no mod at $SourceDir; run this script from a checkout or pass -SourceDir"
    $problem = 'no source'
  } else {
    try {
      Install-Mod $SourceDir $modDir
      $problem = Test-ModInstalled
    } catch {
      Fail 'mod-installed' "copying to $modDir failed ($($_.Exception.Message)); close Herdr or fix permissions, then rerun"
      $problem = 'copy failed'
    }
  }
  $reported = ($problem -eq 'no source' -or $problem -eq 'copy failed')
} else {
  $reported = $false
}
if (-not $reported) {
  if ($problem) {
    Fail 'mod-installed' "$problem in $modDir; rerun with -Install (or pass -AppHome if Herdr's app home is elsewhere)"
  } else {
    Pass 'mod-installed' $modDir
  }
}
$modOk = (-not $problem)

# ---- 4. agy-signed-in -------------------------------------------------------------------------
$stateText = $null
if (-not ($agyOk -and $sh -and $modOk)) {
  Fail 'agy-signed-in' 'skipped until agy-version, git-sh and mod-installed pass'
} else {
  # The helper sets BROWSER, DISPLAY and the MSYS conversion switches for agy itself. BROWSER is also set
  # here as a second guard; a native agy.exe that ignores it could still open a browser at a failed sign-in.
  $saved = @{ BROWSER = $env:BROWSER; MSYS_NO_PATHCONV = $env:MSYS_NO_PATHCONV; MSYS2_ARG_CONV_EXCL = $env:MSYS2_ARG_CONV_EXCL }
  $env:BROWSER = '/bin/false'
  $env:MSYS_NO_PATHCONV = $null
  $env:MSYS2_ARG_CONV_EXCL = $null
  try {
    $ran = Invoke-Capped $sh @(($helper -replace '\\', '/')) $HELPER_DEADLINE_MS
  } catch {
    $ran = @{ TimedOut = $false; Code = -1; Out = ''; Err = $_.Exception.Message }
  } finally {
    $env:BROWSER = $saved.BROWSER
    $env:MSYS_NO_PATHCONV = $saved.MSYS_NO_PATHCONV
    $env:MSYS2_ARG_CONV_EXCL = $saved.MSYS2_ARG_CONV_EXCL
  }
  $state = $null
  if (-not $ran.TimedOut -and $ran.Code -eq 0) {
    try { $state = $ran.Out | ConvertFrom-Json } catch { $state = $null }
  }
  if ($ran.TimedOut) {
    Fail 'agy-signed-in' 'the helper did not finish in 150 seconds; run `agy` once in a terminal to see what it waits for'
  } elseif ($ran.Code -eq 127) {
    Fail 'agy-signed-in' "Git's sh could not find agy; add the folder of agy.exe to the system PATH, then rerun"
  } elseif ($ran.Code -ne 0 -or -not $state) {
    $why = ($ran.Err -split "`r?`n" | Select-Object -First 1)
    if ($why.Length -gt 200) { $why = $why.Substring(0, 200) }
    Fail 'agy-signed-in' "the helper failed (exit $($ran.Code)) $why; check that $sh runs"
  } else {
    switch ($state.outcome) {
      'ok' { Pass 'agy-signed-in'; $stateText = $state }
      'signed-out' { Fail 'agy-signed-in' 'sign in to agy once in a terminal, then rerun' }
      'unsupported' { Fail 'agy-signed-in' 'this agy cannot report usage without a model turn; update agy to 1.1.11 or newer, then rerun' }
      'failed' { Fail 'agy-signed-in' 'agy did not report usage; the helper retries with a growing wait (10 minutes up to an hour), so run agy once in a terminal to check it works, then rerun later' }
      default { Fail 'agy-signed-in' 'no agy reading yet; rerun in a minute' }
    }
  }
}

# ---- 5. bar-reading ---------------------------------------------------------------------------
if (-not $stateText) {
  Fail 'bar-reading' 'skipped until agy-signed-in passes'
} else {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $observed = $stateText.observedAt
  $read = Read-Windows $stateText.report
  if ($read.Error) {
    Fail 'bar-reading' "$($read.Error); update the repo and rerun with -Install, or report this with the agy version"
  } elseif ($observed -isnot [int] -and $observed -isnot [long]) {
    Fail 'bar-reading' 'the saved reading has no observation time; rerun'
  } elseif ($observed -le 0 -or $observed -gt $now + $CLOCK_SKEW_S) {
    Fail 'bar-reading' 'the saved reading has an impossible observation time; check the computer clock'
  } elseif ($now - $observed -ge $STALE_AFTER_S) {
    Fail 'bar-reading' 'the saved reading is older than 15 minutes, so the bar would show it as out of date; rerun'
  } elseif (-not (@($read.Windows | Where-Object { -not $_.Skipped -and ($null -eq $_.Reset -or $_.Reset -gt $now) }).Count)) {
    Fail 'bar-reading' 'every window has already reset, so the bar would show it as out of date; rerun later'
  } else {
    Pass 'bar-reading' ("observed {0}s ago" -f ($now - $observed))
    foreach ($w in $read.Windows) {
      if ($w.Skipped) { Write-Output ("  {0}: skipped ({1})" -f $w.Id, $w.Skipped); continue }
      $reset = if ($null -eq $w.Reset) { 'no reset time' } else { 'resets ' + [DateTimeOffset]::FromUnixTimeSeconds($w.Reset).ToString('u') }
      Write-Output ("  {0}: {1}% used, {2}" -f $w.Id, $w.Percent, $reset)
    }
  }
}

if ($failures -gt 0) {
  Write-Output "$failures check(s) failed."
  exit 1
}
Write-Output 'All checks passed.'
exit 0
