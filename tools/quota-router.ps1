param(
  [int]$Attempts = 6,
  [string]$StateDir = "$env:LOCALAPPDATA\FocusCode"
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Endpoint = 'https://opencode.ai/inference/openai/v1/chat/completions'
$TraceUrl = 'https://www.cloudflare.com/cdn-cgi/trace'
$Proxy = 'http://127.0.0.1:40000'

$FreeModels = @(
  'deepseek-v4.1-flash-free',
  'longcat-2.5-free',
  'big-pickle',
  'beam-free',
  'hy4-flash-free',
  'nemotron-3.5-super-vl-free',
  'iceman-free',
  'flint-40b-free',
  'nemotron-3.5-lightning-free',
  'mimo-v2.6-flash-free'
)

if (-not (Test-Path $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }

$StatePath = Join-Path $StateDir 'quota-router.json'
$PayloadPath = Join-Path $StateDir 'quota-router-payload.json'
$HeaderPath = Join-Path $StateDir 'quota-router-headers.txt'
$BodyPath = Join-Path $StateDir 'quota-router-body.txt'

function Format-Arg([string]$value) {
  if ($value -eq '') { return '""' }
  if ($value -match '[\s"]') { return '"' + ($value -replace '"', '\"') + '"' }
  return $value
}

function Invoke-Process([string]$FileName, [string[]]$Arguments, [int]$TimeoutSec) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FileName
  $psi.Arguments = ($Arguments | ForEach-Object { Format-Arg $_ }) -join ' '
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  $proc.StandardInput.Close()

  $outTask = $proc.StandardOutput.ReadToEndAsync()
  $errTask = $proc.StandardError.ReadToEndAsync()

  if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
    try { $proc.Kill() } catch { }
    return [pscustomobject]@{ code = -1; stdout = ''; stderr = 'timeout' }
  }

  $stdout = ''
  $stderr = ''
  try { $stdout = $outTask.Result } catch { }
  try { $stderr = $errTask.Result } catch { }
  return [pscustomobject]@{ code = $proc.ExitCode; stdout = $stdout; stderr = $stderr }
}

function Resolve-WarpCli {
  $candidates = @(
    "$env:ProgramFiles\Cloudflare\Cloudflare WARP\warp-cli.exe",
    "${env:ProgramFiles(x86)}\Cloudflare\Cloudflare WARP\warp-cli.exe"
  )
  foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
  $where = Invoke-Process -FileName 'where.exe' -Arguments @('warp-cli') -TimeoutSec 10
  if ($where.code -eq 0) {
    $line = ($where.stdout -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
    if ($line -and (Test-Path $line.Trim())) { return $line.Trim() }
  }
  return $null
}

$WarpCli = Resolve-WarpCli
if (-not $WarpCli) {
  Write-Host 'warp-cli not found' -ForegroundColor Red
  exit 3
}

function Invoke-Warp([string[]]$WarpArgs, [int]$TimeoutSec) {
  $all = @('--accept-tos', '--no-ansi') + $WarpArgs
  $result = Invoke-Process -FileName $WarpCli -Arguments $all -TimeoutSec $TimeoutSec
  if ($result.code -ne 0) {
    $msg = ($result.stderr + $result.stdout).Trim()
    throw ("warp-cli {0} failed: {1}" -f ($WarpArgs -join ' '), $msg)
  }
  return $result.stdout
}

function Get-WarpState {
  $result = Invoke-Process -FileName $WarpCli -Arguments @('--accept-tos', '--no-ansi', 'status') -TimeoutSec 20
  $text = $result.stdout + $result.stderr
  if ($text -match 'Connected') { return 'connected' }
  if ($text -match 'Disconnected') { return 'disconnected' }
  return 'unknown'
}

function Wait-WarpConnected([int]$TimeoutSec) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if ((Get-WarpState) -eq 'connected') { return $true }
    Start-Sleep -Milliseconds 700
  }
  return ((Get-WarpState) -eq 'connected')
}

function Get-Egress([switch]$UseProxy) {
  $args = @('-sS', '--max-time', '14')
  if ($UseProxy) { $args += @('-x', $Proxy) } else { $args += @('--noproxy', '*') }
  $args += $TraceUrl
  $result = Invoke-Process -FileName 'curl.exe' -Arguments $args -TimeoutSec 22
  if ($result.code -ne 0 -or -not $result.stdout) { return $null }
  return [pscustomobject]@{
    ip   = ([regex]::Match($result.stdout, '(?m)^ip=(.+)$')).Groups[1].Value.Trim()
    warp = ([regex]::Match($result.stdout, '(?m)^warp=(.+)$')).Groups[1].Value.Trim()
  }
}

function Test-Quota([string]$TargetModel) {
  $payload = @{
    model      = $TargetModel
    messages   = @(@{ role = 'user'; content = 'hi' })
    max_tokens = 1
    stream     = $false
  } | ConvertTo-Json -Depth 5 -Compress
  Set-Content -Path $PayloadPath -Value $payload -Encoding ASCII -NoNewline

  $args = @('-sS', '--max-time', '60', '-x', $Proxy)
  $args += @(
    '-o', $BodyPath, '-D', $HeaderPath, '-w', '%{http_code}',
    '-X', 'POST',
    '-H', 'Authorization: Bearer public',
    '-H', 'Content-Type: application/json',
    '-H', 'User-Agent: opencode/2.3.2',
    '--data-binary', "@$PayloadPath",
    $Endpoint
  )

  $result = Invoke-Process -FileName 'curl.exe' -Arguments $args -TimeoutSec 75
  $status = 0
  [void][int]::TryParse(($result.stdout).Trim(), [ref]$status)

  $body = ''
  if (Test-Path $BodyPath) { $body = Get-Content $BodyPath -Raw }
  if (-not $body) { $body = '' }

  $retrySec = $null
  if (Test-Path $HeaderPath) {
    $retryLine = Select-String -Path $HeaderPath -Pattern '^\s*retry-after:\s*(\d+)' -AllMatches | Select-Object -First 1
    if ($retryLine) { $retrySec = [int]$retryLine.Matches[0].Groups[1].Value }
  }

  $state =
    if ($status -eq 200) { 'ok' }
    elseif ($status -eq 0) { 'unreachable' }
    elseif ($body -match 'FreeUsageLimitError') { 'exhausted' }
    elseif ($body -match 'RegionError') { 'region' }
    elseif ($body -match 'Model is unavailable') { 'offline' }
    elseif ($status -eq 401) { 'auth' }
    else { 'other' }

  Remove-Item -Path $BodyPath, $HeaderPath, $PayloadPath -Force -ErrorAction SilentlyContinue
  return [pscustomobject]@{ state = $state; status = $status; retryAfter = $retrySec }
}

function Test-AllModels {
  $last = $null
  foreach ($model in $FreeModels) {
    $probe = Test-Quota -TargetModel $model
    if ($probe.state -eq 'ok') { return [pscustomobject]@{ model = $model; probe = $probe } }
    $last = $probe
    if ($probe.state -eq 'exhausted') { break }
  }
  return [pscustomobject]@{ model = $null; probe = $last }
}

$direct = Get-Egress
Write-Host ("egress (direct): {0}" -f $(if ($direct) { "$($direct.ip) warp=$($direct.warp)" } else { 'unknown' }))

$working = $null
$verdict = $null
$egress = $null
$attempt = 0

while ($attempt -lt $Attempts) {
  $attempt++
  Write-Host ("WARP attempt {0}/{1}" -f $attempt, $Attempts)

  try {
    Invoke-Warp @('connect') 60 | Out-Null
    if (-not (Wait-WarpConnected 30)) { throw 'warp did not reach connected state' }
  } catch {
    Write-Host ("  connect failed: {0}" -f $_.Exception.Message) -ForegroundColor DarkGray
    continue
  }

  $egress = Get-Egress -UseProxy
  Write-Host ("  egress: {0}" -f $(if ($egress) { "$($egress.ip) warp=$($egress.warp)" } else { 'unknown' }))

  $result = Test-AllModels
  $verdict = $result.probe
  if ($result.model) {
    $working = $result.model
    Write-Host ("  quota available on {0}" -f $working) -ForegroundColor Green
    break
  }

  Write-Host ("  that registration is exhausted ({0}), rotating" -f $(if ($verdict) { $verdict.state } else { 'unknown' })) -ForegroundColor Yellow

  try {
    Invoke-Warp @('disconnect') 40 | Out-Null
    try { Invoke-Warp @('registration', 'delete') 60 | Out-Null } catch {
      Write-Host '  no stored registration to delete' -ForegroundColor DarkGray
    }
    Invoke-Warp @('registration', 'new') 90 | Out-Null
  } catch {
    Write-Host ("  rotation failed: {0}" -f $_.Exception.Message) -ForegroundColor DarkGray
    continue
  }
}

$resetAt = (Get-Date).ToUniversalTime().Date.AddDays(1)
$remaining = $resetAt - (Get-Date).ToUniversalTime()

$record = @{
  updatedAt  = (Get-Date).ToString('o')
  egress     = if ($egress) { $egress.ip } else { $null }
  warp       = if ($egress) { $egress.warp } else { $null }
  directIp   = if ($direct) { $direct.ip } else { $null }
  model      = $working
  state      = if ($verdict) { $verdict.state } else { 'unknown' }
  retryAfter = if ($verdict) { $verdict.retryAfter } else { $null }
  attempts   = $attempt
  resetsAt   = $resetAt.ToString('o')
}
$record | ConvertTo-Json -Depth 5 | Set-Content -Path $StatePath -Encoding UTF8

if ($working) {
  Write-Host ("free tier available on {0} via {1}" -f $working, $record.egress) -ForegroundColor Green
  exit 0
}

Write-Host ("no WARP registration had quota after {0} attempts" -f $attempt) -ForegroundColor Yellow
Write-Host ("quota resets {0:u} - {1:hh\:mm} from now" -f $resetAt, $remaining)
exit 1
