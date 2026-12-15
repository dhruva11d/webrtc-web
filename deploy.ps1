
# Builds the web app and copies it to the call server, where its web server serves it at the same address.
# The server must have been deployed once with the Caddyfile that serves /var/www/call-web.
# Example: .\deploy.ps1 -Server ubuntu@203.0.113.10 -Domain mycalls.duckdns.org -Key C:\keys\oracle.key
param(
  [Parameter(Mandatory)][string]$Server,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9.-]+$')][string]$Domain,
  [Parameter(Mandatory)][string]$Key
)
$ErrorActionPreference = "Stop"
if (-not (Test-Path $Key)) { throw "SSH key not found: $Key" }

Push-Location $PSScriptRoot
try {
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "build failed" }
} finally { Pop-Location }

ssh -i $Key $Server 'rm -rf web-upload'
if ($LASTEXITCODE -ne 0) { throw "cannot reach $Server over SSH" }
scp -i $Key -r "$PSScriptRoot\out" "${Server}:web-upload"
if ($LASTEXITCODE -ne 0) { throw "upload failed" }

# Copied aside first and then swapped, so that a visitor never gets half of the new version.
ssh -i $Key $Server 'set -e; sudo rm -rf /var/www/call-web.new; sudo mkdir -p /var/www; sudo cp -r web-upload /var/www/call-web.new; sudo chmod -R u=rwX,go=rX /var/www/call-web.new; sudo rm -rf /var/www/call-web; sudo mv /var/www/call-web.new /var/www/call-web; rm -rf web-upload'
if ($LASTEXITCODE -ne 0) { throw "install on the server failed: read the lines above" }

try {
  $page = (Invoke-WebRequest -UseBasicParsing "https://$Domain/").Content
} catch {
  $page = ""
}
if ($page -notmatch "<title>Calls</title>") {
  throw "The files are on the server, but https://$Domain/ does not show them. Deploy the server once first: it holds the web server's settings."
}
Write-Host ""
Write-Host "Web app: https://$Domain"
