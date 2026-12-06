#!/usr/bin/env pwsh
# Windows counterpart of check-install.sh for the release .zip archives. Run it from a
# directory that holds the extracted release (or pass -Archive to extract it here) and a copy
# of examples. smoke.ts runs it on Windows hosts; CI can also run it directly:
#
#   pwsh -File scripts/release/check-install.ps1 -Directory factory-<version>-windows-x64 `
#     -Version <version> -Archive dist/release/factory-<version>-windows-x64.zip
param(
  [Parameter(Mandatory = $true)][string]$Directory,
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Archive
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Fail([string]$Message) {
  [Console]::Error.WriteLine("smoke: $Message")
  exit 1
}

# Run a native command, fail on a non-zero exit and return its standard output as one string.
function Invoke-Checked([string]$Command, [string[]]$Arguments) {
  $output = & $Command @Arguments
  if ($LASTEXITCODE -ne 0) { Fail "$Command $($Arguments -join ' ') exited with $LASTEXITCODE" }
  return ($output -join "`n")
}

$root = (Get-Location).ProviderPath
if ($Archive) {
  Expand-Archive -LiteralPath $Archive -DestinationPath $root -Force
}
$prefix = Join-Path $root $Directory
$factory = Join-Path $prefix 'bin\factory.exe'
$factoryNet = Join-Path $prefix 'bin\factory-net.exe'
foreach ($binary in @($factory, $factoryNet)) {
  if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { Fail "missing $binary" }
}

$env:HOME = Join-Path $root 'home'
$env:USERPROFILE = $env:HOME
$env:GIT_CONFIG_NOSYSTEM = '1'
$env:GIT_TERMINAL_PROMPT = '0'
$env:PATH = "$(Join-Path $prefix 'bin');$env:PATH"
$project = Join-Path $root 'project'
New-Item -ItemType Directory -Force -Path $env:HOME, $project | Out-Null
Set-Location $project

$reported = (Invoke-Checked 'factory' @('--version')).Trim()
if ($reported -ne $Version) { Fail "factory --version printed '$reported', expected '$Version'" }
Write-Output "smoke: version $Version via bin on PATH"

$validation = Invoke-Checked $factory @('validate', (Join-Path $root 'examples'), '--json') |
  ConvertFrom-Json
if (-not $validation.ok -or @($validation.problems).Count -ne 0) {
  Fail "factory validate reported problems: $($validation | ConvertTo-Json -Depth 8 -Compress)"
}
Write-Output 'smoke: validated examples'

$netVersion = (Invoke-Checked $factoryNet @('--version')).Trim()
if (-not $netVersion.StartsWith("factory-net $Version (")) {
  Fail "unexpected factory-net version: $netVersion"
}

# A malformed bunfig would fail during Bun startup if the compiled runtime tried to parse it.
Set-Content -LiteralPath (Join-Path $project 'bunfig.toml') -Value '[unclosed'
$paths = Invoke-Checked $factory @('up', '--print-paths') | ConvertFrom-Json
$web = Join-Path $prefix 'share\factory\web'
$gateway = Join-Path $prefix 'share\factory\gateway'
if ($paths.webDir -ne $web) { Fail "webDir resolved to '$($paths.webDir)', expected '$web'" }
if ($paths.gateway.context -ne $gateway) {
  Fail "gateway context resolved to '$($paths.gateway.context)', expected '$gateway'"
}
if (-not (Test-Path -LiteralPath (Join-Path $gateway 'Dockerfile') -PathType Leaf)) {
  Fail "missing $gateway\Dockerfile"
}
Write-Output "smoke: factory-net $Version and the installed web app and gateway context resolved"
