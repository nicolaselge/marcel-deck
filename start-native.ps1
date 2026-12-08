# Starts Marcel Deck directly on this machine (no Docker), on Windows.
# Native mode keeps every tool: your Claude login, MCP servers, hooks.
#   .\start-native.ps1                              projects in your Documents folder
#   $env:WORKSPACE = "C:\code"; .\start-native.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot 'server')
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error 'Node.js 22 or newer is required: https://nodejs.org'
}
if (-not (Test-Path 'node_modules')) {
  npm install --omit=dev
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
if (-not $env:WORKSPACE) { $env:WORKSPACE = [Environment]::GetFolderPath('MyDocuments') }
node server.mjs
exit $LASTEXITCODE
