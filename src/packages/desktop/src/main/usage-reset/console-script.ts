
export type RestartCommand = {
  executable: string
  args: string[]
  directory: string
}

export type ConsoleScriptOptions = {
  cli: string | undefined
  /** A real OpenCode executable used to check whether free usage actually works again. */
  probe: string | undefined
  restart: RestartCommand
  port: number | undefined
  automatic: boolean
  needsInstall: boolean
  pid: number
}

function ps(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'"
}

function windowsArgument(value: string): string {
  if (!/[\s"]/u.test(value)) return value

  let result = '"'
  let backslashes = 0

  for (const character of value) {
    if (character === "\\") {
      backslashes++
      continue
    }

    if (character === '"') {
      result += "\\".repeat(backslashes * 2 + 1) + '"'
      backslashes = 0
      continue
    }

    result += "\\".repeat(backslashes) + character
    backslashes = 0
  }

  result += "\\".repeat(backslashes * 2) + '"'
  return result
}

export function consoleScript(options: ConsoleScriptOptions): string {
  // Arguments arrive as one pre-windowsArgument-quoted command line: Start-Process passes
  // a single string verbatim to CreateProcess, so the quoting must be done here.
  const argumentList = options.restart.args
    .map(windowsArgument)
    .join(" ")

  return `$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { $Host.UI.RawUI.WindowTitle = 'FocusCode - usage reset' } catch {}
Clear-Host

Write-Host '#####   ####    ####   #   #   ####' -ForegroundColor Cyan
Write-Host '#       #   #  #       #   #  #' -ForegroundColor Cyan
Write-Host '####    #   #  #       #   #   ###' -ForegroundColor Cyan
Write-Host '#       #   #  #       #   #      #' -ForegroundColor Cyan
Write-Host '#        ####    ####    ###   ####' -ForegroundColor Cyan
Write-Host ''
Write-Host ' hollup mate - resetting ur ip to another one so u can use ai again.' -ForegroundColor White
Write-Host ''

$cli = ${ps(options.cli ?? "")}
$needsInstall = ${options.needsInstall ? "$true" : "$false"}
$appPid = ${options.pid}
$proxy = ${ps(options.port !== undefined ? `http://127.0.0.1:${options.port}` : "")}
$warpProxy = $proxy
$proxied = $false
$automatic = ${options.automatic ? "$true" : "$false"}
$restartExe = ${ps(options.restart.executable)}
$restartArgs = ${ps(argumentList)}
$restartCwd = ${ps(options.restart.directory)}
$probeCli = ${ps(options.probe ?? "")}

$stateRoot = $env:XDG_STATE_HOME
if (-not $stateRoot) {
  $stateRoot = Join-Path $env:USERPROFILE '.local\\state'
}
$resetMarker = Join-Path (Join-Path $stateRoot 'opencode') 'focuscode-usage-reset'

# The automatic window is created hidden, so the transcript is the only visible record for
# reviewing overnight resets; a manual run keeps its console instead.
$transcript = $null
if ($automatic) {
  try {
    $transcript = Join-Path $env:TEMP ('focuscode-reset-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
    Start-Transcript -Path $transcript -ErrorAction Stop | Out-Null
  } catch {
    $transcript = $null
  }
}

$torProxy = 'http://127.0.0.1:9250'
$torData = Join-Path $env:TEMP 'focustor-data'
$viaTor = $false
$torProcess = $null

function Step($text) { Write-Host "  > $text" -ForegroundColor DarkGray }
function Ok($text) { Write-Host "  + $text" -ForegroundColor Green }
function Bad($text) { Write-Host "  x $text" -ForegroundColor Red }

function TraceIp {
  $request = @{
    UseBasicParsing = $true
    Uri = 'https://www.cloudflare.com/cdn-cgi/trace'
    TimeoutSec = 8
  }

  $content = $null

  if ($proxy) {
    try {
      $content = (Invoke-WebRequest @request -Proxy $proxy).Content
      $script:proxied = $true
    } catch {}
  }

  if (-not $content) {
    $content = (Invoke-WebRequest @request).Content
  }

  $content -split '\\r?\\n' |
    Where-Object { $_ -match '^ip=' } |
    ForEach-Object { $_.Substring(3).Trim() } |
    Select-Object -First 1
}

# Strict tor-only trace: never falls back to the direct request, so a still-bootstrapping
# tunnel reads as no address instead of the machine's own one.
function TraceTor {
  $request = @{
    UseBasicParsing = $true
    Uri = 'https://www.cloudflare.com/cdn-cgi/trace'
    TimeoutSec = 12
  }

  try {
    $content = (Invoke-WebRequest @request -Proxy $torProxy).Content
  } catch {
    return $null
  }

  $content -split '\\r?\\n' |
    Where-Object { $_ -match '^ip=' } |
    ForEach-Object { $_.Substring(3).Trim() } |
    Select-Object -First 1
}

# Free usage is what actually matters, and the address is only a proxy for it: the gateway still answers
# "free usage limit" on some fresh exits, so a changed address alone is not a reset. This asks a real
# client, in an isolated data directory, whether the model answers; the app is then relaunched only on
# an address where it will work. Raw HTTP probes are not a substitute: they disagree with real clients.
function TestUsage {
  if (-not $probeCli -or -not (Test-Path -LiteralPath $probeCli -PathType Leaf)) {
    return $null
  }

  $root = Join-Path $env:TEMP 'focuscode-usage-probe'

  foreach ($directory in @('data', 'config', 'state', 'cache')) {
    New-Item -ItemType Directory -Force -Path (Join-Path $root $directory) | Out-Null
  }

  $saved = @{
    XDG_DATA_HOME = $env:XDG_DATA_HOME
    XDG_CONFIG_HOME = $env:XDG_CONFIG_HOME
    XDG_STATE_HOME = $env:XDG_STATE_HOME
    XDG_CACHE_HOME = $env:XDG_CACHE_HOME
  }

  $env:XDG_DATA_HOME = Join-Path $root 'data'
  $env:XDG_CONFIG_HOME = Join-Path $root 'config'
  $env:XDG_STATE_HOME = Join-Path $root 'state'
  $env:XDG_CACHE_HOME = Join-Path $root 'cache'

  try {
    # Bounded on purpose: a wedged CLI must not keep the app closed while the window sits here.
    # ProcessStartInfo rather than Start-Process because redirection loses ExitCode there.
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $probeCli
    $start.Arguments = 'run --standalone --model opencode/deepseek-v4.1-flash-free "Reply with exactly FC_OK and nothing else."'
    $start.WorkingDirectory = $root
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $start
    $null = $process.Start()

    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()

    if (-not $process.WaitForExit(45000)) {
      try { $process.Kill() } catch {}
      return $null
    }

    $code = $process.ExitCode
    $text = $stdout.Result + [Environment]::NewLine + $stderr.Result
  } catch {
    return $null
  } finally {
    foreach ($name in $saved.Keys) {
      if ($saved[$name]) {
        Set-Item -Path ('Env:' + $name) -Value $saved[$name]
      } else {
        Remove-Item -Path ('Env:' + $name) -ErrorAction SilentlyContinue
      }
    }
  }

  if ($text -match 'Free usage limit|FreeUsageLimitError|free usage limit') {
    return $false
  }

  if ($code -eq 0 -and $text -match 'FC_OK') {
    return $true
  }

  return $null
}

# Two clean answers, not one: an exit on the edge of a window can answer a single request and then
# refuse the next. Limited answers in between do not erase the successes. An unverifiable probe returns
# null so the caller keeps the old address-change-only behaviour instead of burning registrations.
function ConfirmUsage {
  $successes = 0

  for ($attempt = 1; $attempt -le 3; $attempt++) {
    $result = TestUsage

    if ($result -eq $null) {
      return $null
    }

    if ($result) {
      $successes = $successes + 1
      if ($successes -ge 2) { return $true }
      continue
    }

    if ($successes -eq 0) { Step 'free usage is still limited here...' }
  }

  return $false
}

# Finds a tor.exe: PATH first, then the expert bundle and Tor Browser installs.
function FindTor {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Tor\\Tor\\tor.exe'),
    (Join-Path $env:ProgramFiles 'Tor Browser\\Browser\\TorBrowser\\Tor\\tor.exe'),
    (Join-Path $env:LOCALAPPDATA 'Tor Browser\\Browser\\TorBrowser\\Tor\\tor.exe'),
    (Join-Path $env:USERPROFILE 'Desktop\\Tor Browser\\Browser\\TorBrowser\\Tor\\tor.exe')
  )

  $x86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')

  if ($x86) {
    $candidates = @((Join-Path $x86 'Tor\\Tor\\tor.exe')) + $candidates
  }

  try {
    $paths = @((where.exe tor 2> $null) | Where-Object { $_ -match '\\.exe\\z' })
    if ($paths.Count -gt 0) { $candidates = $paths + $candidates }
  } catch {}

  foreach ($path in $candidates) {
    if ($path -and (Test-Path -LiteralPath $path.Trim() -PathType Leaf)) {
      return $path.Trim()
    }
  }

  return $null
}

# Ends every bun.exe and opencode*.exe on the machine, engine or not. This is deliberately blunt: a
# surviving engine gets adopted by the relaunched app with pre-reset API connections, which reads as
# a failed reset. Collateral is accepted: other bun projects lose their processes until relaunched.
function StopEngine {
  foreach ($name in @('bun', 'opencode*')) {
    try { Stop-Process -Name $name -Force -ErrorAction SilentlyContinue } catch {}
  }

  Start-Sleep -Milliseconds 600
}

# Kills a tor binary previously spawned by this script (recognised by the focustor
# data directory in its command line) so a new start gets fresh circuits. A user's
# own tor, such as Tor Browser's, has a different command line and survives.
function KillOldTor {
  try {
    Get-CimInstance Win32_Process -Filter "Name = 'tor.exe'" -ErrorAction Stop |
      Where-Object { $_.CommandLine -and $_.CommandLine.Contains('focustor') } |
      ForEach-Object {
        try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {}
      }
  } catch {}

  Start-Sleep -Milliseconds 500
}

# Grabs any warp-cli.exe already on the machine so a plain reset does not reinstall anything.
function WarpCli {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Cloudflare\\Cloudflare WARP\\warp-cli.exe'),
    (Join-Path $env:LOCALAPPDATA 'Cloudflare\\Cloudflare WARP\\warp-cli.exe')
  )

  $x86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')

  if ($x86) {
    $candidates = @((Join-Path $x86 'Cloudflare\\Cloudflare WARP\\warp-cli.exe')) + $candidates
  }

  foreach ($path in $candidates) {
    if ((Test-Path -LiteralPath $path -PathType Leaf)) {
      return $path
    }
  }

  return $null
}

# No client found: download the Windows installer and run it silently. The MSI needs elevation, so Windows
# shows one UAC prompt; a decline lands in the tor fallback instead of a manual-install lecture.
function InstallWarp {
  $msi = Join-Path $env:TEMP 'Cloudflare_WARP_installer.msi'

  Step 'downloading the WARP client from Cloudflare...'
  Invoke-WebRequest 'https://downloads.cloudflareclient.com/v1/download/windows/ga' -OutFile $msi -UseBasicParsing

  if (-not (Test-Path -LiteralPath $msi)) {
    throw 'the WARP installer did not finish downloading.'
  }

  Step 'installing - accept the Windows prompt if one appears...'
  $install = Start-Process msiexec -ArgumentList @('/i', ('"' + $msi + '"'), '/qn', '/norestart') -Verb RunAs -Wait -PassThru -ErrorAction Stop

  Remove-Item $msi -Force -ErrorAction SilentlyContinue

  if (@(0, 3010) -notcontains $install.ExitCode) {
    throw ("the WARP installer exited with code " + $install.ExitCode)
  }
  Start-Sleep -Seconds 3  

  $cli = WarpCli

  if (-not $cli) {
    throw 'the install finished but warp-cli.exe is still missing.'
  }

  return $cli
}

# Drops the stored provider identity so the next engine start cannot reconnect with the same credentials, and
# leaves a marker its boot consumes to clear the connection tables stored next to the sessions.
function ClearAuth {
  $authRoots = @((Join-Path $env:USERPROFILE '.local\\share\\opencode'))

  if ($env:XDG_DATA_HOME) {
    $authRoots += (Join-Path $env:XDG_DATA_HOME 'opencode')
  }

  foreach ($root in $authRoots) {
    $auth = Join-Path $root 'auth.json'

    if (Test-Path -LiteralPath $auth) {
      Remove-Item -LiteralPath $auth -Force -ErrorAction SilentlyContinue
      Ok ("removed " + $auth)
    }
  }

  $state = Join-Path $stateRoot 'opencode'
  New-Item -ItemType Directory -Force -Path $state | Out-Null

  Set-Content -LiteralPath (Join-Path $state 'focuscode-auth-reset') -Value '' -NoNewline -Force
  Ok 'queued an auth purge for the next engine start'
}

$failure = $null
$success = $false
$verified = $false
$warpDone = $false
$refusals = 0
$sameIp = 0

try {
  Step 'closing FocusCode...'

  $exitDeadline = (Get-Date).AddSeconds(30)

  while ((Get-Process -Id $appPid -ErrorAction SilentlyContinue) -and (Get-Date) -lt $exitDeadline) {
    Start-Sleep -Milliseconds 250
  }

  if (Get-Process -Id $appPid -ErrorAction SilentlyContinue) {
    throw 'FocusCode did not close within 30 seconds.'
  }

  Start-Sleep -Milliseconds 400

  Step 'stopping the background engine so the fresh session starts clean...'
  StopEngine

  Step 'clearing the stored auth identity so the next start reconnects fresh...'
  ClearAuth

  $before = $null
  try { $before = TraceIp } catch {}

  if ($proxied -and $proxy) {
    $env:HTTPS_PROXY = $proxy
    $env:HTTP_PROXY = $proxy
    $env:FOCUSCODE_PROXY = $proxy
  }

  # The old engine held long-lived connections that can keep answering after the address has run out of
  # free usage. A fresh client is what the relaunched app will be, so check before touching the tunnel.
  if ($probeCli) {
    Step 'checking whether free usage still works on the current address...'

    $current = ConfirmUsage

    if ($current -eq $true) {
      $success = $true
      $verified = $true
      $warpDone = $true
      Ok 'free usage works here, so the address stays.'
    } elseif ($current -eq $false) {
      Step 'this address is rate-limited; looking for a fresh one...'
    } else {
      Step 'could not check free usage; changing the address as before...'
    }
  }

  if (-not $verified) {
    Step 'looking for the WARP client...'

    if (-not $cli) {
      $cli = WarpCli
    }

    if (-not $cli -and $needsInstall) {
      try {
        $cli = InstallWarp
        Ok ("WARP installed at " + $cli)
      } catch {
        Bad ("WARP install failed: " + $_.Exception.Message)
      }
    }

    if (-not $cli) {
      throw 'no warp client is available.'
    }

    Step 'asking Cloudflare for a fresh registration...'

    for ($attempt = 1; $attempt -le 4; $attempt++) {
      if ($attempt -gt 1) {
        $backoff = [int](4 * [Math]::Pow(2, $attempt - 2) + (Get-Random -Minimum 0 -Maximum 4))
        Step "attempt $attempt of 4: waiting $backoff seconds for the rate-limit window..."

        Start-Sleep -Seconds $backoff
      }

      & $cli --accept-tos --no-ansi disconnect | Out-Null
      if ($LASTEXITCODE -ne 0) { Step 'already disconnected.' }

      & $cli --accept-tos --no-ansi registration delete | Out-Null
      if ($LASTEXITCODE -ne 0) { Step 'no old registration to delete; continuing.' }

      & $cli --accept-tos --no-ansi registration new | Out-Null

      if ($LASTEXITCODE -ne 0) {
        Start-Sleep -Seconds 8
        & $cli --accept-tos --no-ansi registration new | Out-Null
      }

      if ($LASTEXITCODE -ne 0) {
        $failure = 'WARP refused the new registration (Cloudflare often rate-limits these after a few resets).'
        $refusals = $refusals + 1
        if ($refusals -ge 2) { break }

        continue
      }

      $refusals = 0

      & $cli --accept-tos --no-ansi connect | Out-Null
      if ($LASTEXITCODE -ne 0) {
        Start-Sleep -Seconds 3
        & $cli --accept-tos --no-ansi connect | Out-Null
      }

      if ($LASTEXITCODE -ne 0) { throw 'WARP refused to connect.' }

      Step 'waiting for the new address...'

      $after = $null
      $deadline = (Get-Date).AddSeconds(25)

      while ((Get-Date) -lt $deadline) {
        try {
          $ip = TraceIp
          if ($ip -and $ip -ne $before) {
            $after = $ip
            break
          }
        } catch {}

        Start-Sleep -Milliseconds 500
      }

      if (-not $after) {
        $failure = 'WARP connected, but the address did not change in time.'
        $sameIp = $sameIp + 1
        if ($sameIp -ge 2) { break }
        continue
      }

      $failure = $null

      Write-Host ''

      if ($before) {
        Ok "new ip: $after (was $before)"
      } else {
        Ok "new ip: $after"
      }

      $before = $after

      # No probe means no way to tell a real reset from a merely different, still-limited address.
      if (-not $probeCli) {
        $success = $true
        $warpDone = $true
        break
      }

      Step 'checking free usage on the new address...'
      $result = ConfirmUsage

      if ($result -eq $true) {
        $success = $true
        $verified = $true
        $warpDone = $true
        Ok 'free usage works on this address.'
        break
      }

      if ($result -eq $null) {
        $success = $true
        $warpDone = $true
        break
      }

      $failure = 'every new address was still rate-limited.'
      Step 'still rate-limited; rotating again...'
    }
  }
} catch {
  $failure = $_.Exception.Message
}

# WARP exhausted: Cloudflare refused or handed back the same address. Different transport
# instead of a third registration: tor on a dedicated HTTP tunnel port, which both the app
# (Chromium proxy switch) and the engine (HTTPS_PROXY) can traverse; socks5 by contrast
# stops the engine bridge.
if (-not $warpDone) {
  Write-Host ''

  if ($failure) { Bad $failure }

  Step 'warp was stuck, so a tor exit takes over the ip change...'

  $torExe = FindTor

  if ($torExe) {
    Step "using $torExe"

    KillOldTor

    try {
      $torProcess = Start-Process -FilePath $torExe -ArgumentList @('--HTTPTunnelPort', '9250', '--SocksPort', '0', '--DataDirectory', $torData) -WindowStyle Hidden -PassThru -ErrorAction Stop
      Start-Sleep -Seconds 2
    } catch {
      $torProcess = $null
    }

    if ($torProcess) {
      Step 'waiting for tor to pick an exit node (up to 90 seconds)...'

      $after = $null
      $gone = $false
      $torDeadline = (Get-Date).AddSeconds(90)

      while ((Get-Date) -lt $torDeadline) {
        $gone = $false
        try { $gone = [bool]$torProcess.HasExited } catch {}

        if ($gone) { break }

        try {
          $ip = TraceTor
          if ($ip -and $ip -ne $before) { $after = $ip; break }
        } catch {}

        Start-Sleep -Milliseconds 1500
      }

      if ($after) {
        $viaTor = $true
        $failure = $null
        $proxy = $torProxy
        $proxied = $true

        Write-Host ''
        Ok "new ip: $after (via tor)"

        $env:HTTPS_PROXY = $torProxy
        $env:HTTP_PROXY = $torProxy
        $env:FOCUSCODE_PROXY = $torProxy

        if ($probeCli) {
          Step 'checking free usage through tor...'
          $result = ConfirmUsage

          if ($result -eq $true) {
            $success = $true
            $verified = $true
            Ok 'free usage works through tor.'
          } elseif ($result -eq $false) {
            # Tor did not help either, so release it instead of leaving the app on a slow, still-limited
            # exit. The tunnel reconnect below puts the machine back on its normal route.
            $failure = 'the tor exit is rate-limited too.'
            Bad 'the tor exit is rate-limited too.'
            KillOldTor
            $viaTor = $false
            $proxy = $warpProxy
            $proxied = [bool]$warpProxy
          } else {
            $success = $true
          }
        } else {
          $success = $true
        }
      } else {
        KillOldTor

        if ($gone) {
          Bad 'tor exited immediately (port busy, or this tor build lacks HTTPTunnelPort).'
        } else {
          Bad 'tor did not deliver an address in time.'
        }
      }
    } else {
      Bad 'tor could not be started.'
    }
  } else {
    Bad 'no tor.exe found on this machine (install Tor Browser or the Tor expert bundle).'
  }

  if (-not $viaTor) {
    Step 'reconnecting the tunnel so the machine still has net...'

    if ($cli) {
      & $cli --accept-tos --no-ansi connect | Out-Null
      if ($LASTEXITCODE -ne 0) {
        & $cli --accept-tos --no-ansi registration new | Out-Null
        & $cli --accept-tos --no-ansi connect | Out-Null
      }
    }
  }
}

# A reset that could not find a usable address must not read as a success: the relaunched app would
# fail again, and the auto-continue it armed before quitting would start the reset over. The marker is
# consumed by the next start, which suppresses that resume and holds off the next automatic reset.
if ($probeCli) {
  $markerDirectory = Join-Path $stateRoot 'opencode'
  New-Item -ItemType Directory -Force -Path $markerDirectory | Out-Null

  if ($success) {
    Remove-Item -LiteralPath $resetMarker -Force -ErrorAction SilentlyContinue
  } else {
    $milliseconds = [int64]((Get-Date).ToUniversalTime() - [datetime]'1970-01-01T00:00:00Z').TotalMilliseconds
    Set-Content -LiteralPath $resetMarker -Value ([string]$milliseconds) -NoNewline -Force
    Write-Host ''
    Bad 'free usage could not be restored on any available address.'
    Write-Host ' FocusCode restarts anyway; the interrupted prompt stays stopped so it cannot loop.' -ForegroundColor DarkGray
    Write-Host ' Try again in a few minutes - the free window moves between exits.' -ForegroundColor DarkGray
  }
}

if ($success) {
  Ok 'done. back to vibecoding.'
}

Write-Host ''

if ($viaTor) {
  $proxy = $torProxy
  $proxied = $true
}

if ($proxied) {
  Step 'pointing FocusCode at the new address...'

  $env:HTTPS_PROXY = $proxy
  $env:HTTP_PROXY = $proxy
  $env:FOCUSCODE_PROXY = $proxy

  $env:NO_PROXY = (
    @($env:NO_PROXY, '127.0.0.1', 'localhost', '::1') |
      Where-Object { $_ } |
      ForEach-Object { $_.Trim() } |
      Where-Object { $_ } |
      Select-Object -Unique
  ) -join ','
} else {
  Remove-Item Env:HTTPS_PROXY -ErrorAction SilentlyContinue
  Remove-Item Env:HTTP_PROXY -ErrorAction SilentlyContinue
  Remove-Item Env:FOCUSCODE_PROXY -ErrorAction SilentlyContinue
}

if ($viaTor -and -not $automatic) {
  Write-Host ' (tor keeps running in the background; a new reset will pick up a fresh exit.)'
}

Step 'detaching FocusCode from the terminal...'

try {
  if (-not (Test-Path -LiteralPath $restartExe -PathType Leaf)) {
    throw "Executable not found: $restartExe"
  }

  if (-not (Test-Path -LiteralPath $restartCwd -PathType Container)) {
    throw "Working directory not found: $restartCwd"
  }

  $commandLine = '"' + $restartExe + '"'

  if ($restartArgs) {
    $commandLine = $commandLine + ' ' + $restartArgs
  }

  # The relaunched app must not share the reset console's process set: closing the window
  # sends the console close event down the chain, Chromium's network service dies with
  # STATUS_CONTROL_C_EXIT (0xC000013A) and the app follows. The cmd start relay is how
  # run.bat launches focuscode; it detaches the app from the console entirely.
  Start-Process -FilePath $env:ComSpec -ArgumentList ('/c start "" ' + $commandLine) -WorkingDirectory $restartCwd -WindowStyle Hidden -ErrorAction Stop

  Ok 'FocusCode launcher started independently.'

} catch {
  Bad "Launch failed: $($_.Exception.Message)"
}

Write-Host ''
Write-Host '========================================' -ForegroundColor Cyan
Write-Host ' Finished. Check the messages above.' -ForegroundColor Cyan
Write-Host '========================================' -ForegroundColor Cyan

# Both run shapes close themselves now: an automatic run is created hidden and a manual one gets a
# short beat to read the tail of the run. Neither waits for a keypress anymore, so no window can
# park itself in the taskbar and block later ones.
try { Stop-Transcript | Out-Null } catch {}

$settleSeconds = 30

if ($automatic) {
  $settleSeconds = 20
}

Start-Sleep -Seconds $settleSeconds

if ($failure -or ($probeCli -and -not $success)) { exit 1 }
exit 0
`
}
