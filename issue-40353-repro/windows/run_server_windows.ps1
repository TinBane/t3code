# Windows counterpart of run_server.sh: start a throwaway T3 Code server whose Codex provider is
# fake_codex.py (through fake_codex.cmd) and print its pairing URL.
# Usage: powershell -ExecutionPolicy Bypass -File run_server_windows.ps1 -Work C:\path\run -Port 37771 [-ServerCmd "npx -y t3@0.1.13"]
# Needs node/npx and python on PATH (a portable Node zip extracted anywhere works).
param(
  [Parameter(Mandatory = $true)][string]$Work,
  [int]$Port = 37771,
  [string]$ServerCmd = "npx -y t3@0.1.13"
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
if (Test-Path $Work) { Remove-Item -Recurse -Force $Work }
New-Item -ItemType Directory -Force "$Work\base\userdata", "$Work\demo-project" | Out-Null
$Work = (Resolve-Path $Work).Path
Copy-Item "$root\fake_codex.py", "$here\fake_codex.cmd" $Work
$settings = @{ providerInstances = @{ codex = @{ driver = "codex"; enabled = $true;
  config = @{ binaryPath = "$Work\fake_codex.cmd" } } } } | ConvertTo-Json -Depth 6
[IO.File]::WriteAllText("$Work\base\userdata\settings.json", $settings)
$env:T3CODE_HOME = if ($env:T3CODE_RUNTIME_CACHE) { $env:T3CODE_RUNTIME_CACHE } else { "$Work\runtime-cache" }
if (-not $env:T3CODE_ENVIRONMENT_LABEL) { $env:T3CODE_ENVIRONMENT_LABEL = "windows-host" }
$env:FAKE_CODEX_LOG = "$Work\fake_codex_frames.jsonl"
$cmdline = "$ServerCmd --base-dir `"$Work\base`" --host 127.0.0.1 --port $Port --no-browser --auto-bootstrap-project-from-cwd"
$proc = Start-Process -FilePath "cmd.exe" -ArgumentList "/c $cmdline > `"$Work\server.log`" 2>&1" `
  -WorkingDirectory "$Work\demo-project" -WindowStyle Hidden -PassThru
$proc.Id | Set-Content "$Work\server.pid"
for ($i = 0; $i -lt 300; $i++) {
  if (Test-Path "$Work\server.log") {
    $m = Select-String -Path "$Work\server.log" -Pattern "http://\S+/pair#token=[A-Za-z0-9]+" | Select-Object -Last 1
    if ($m) { $m.Matches[0].Value; exit 0 }
  }
  if ($proc.HasExited) { break }
  Start-Sleep -Seconds 1
}
Write-Error "server did not print a pairing URL; see $Work\server.log"; exit 1
