$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    $nodeVersion = '24.22.3'
    $uri = "https://nodejs.org/dist/v$nodeVersion"
    $archive = "node-v$nodeVersion-win-x64.zip"
    $temp = Join-Path ([IO.Path]::GetTempPath()) ("libretv-stage-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $temp | Out-Null
    $zip = Join-Path $temp $archive
    Invoke-WebRequest -Uri "$uri/$archive" -OutFile $zip
    $manifest = (Invoke-WebRequest -Uri "$uri/SHASUMS256.txt").Content
    $line = $manifest -split "\r?\n" | Where-Object { $_ -match "^[0-9a-f]{64}\s+$([regex]::Escape($archive))$" } | Select-Object -First 1
    if (!$line -or (Get-FileHash $zip -Algorithm SHA256).Hash -ine (($line -split '\s+')[0])) {
        throw 'Node.js SHA-256 verification failed.'
    }
    Expand-Archive -LiteralPath $zip -DestinationPath $temp
    $nodeDir = Join-Path $temp "node-v$nodeVersion-win-x64"

    $env:DOCKER_BUILD = '1'
    $env:NEXT_TELEMETRY_DISABLED = '1'
    npm ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw 'Next.js build failed.' }

    $tauri = Join-Path $PSScriptRoot 'src-tauri'
    $payload = Join-Path $tauri 'payload'
    $binaries = Join-Path $tauri 'binaries'
    if (Test-Path $payload) { Remove-Item -Force -Recurse $payload }
    New-Item -ItemType Directory -Force -Path $binaries | Out-Null
    Copy-Item -Recurse (Join-Path $root '.next/standalone') $payload
    Copy-Item -Recurse (Join-Path $root 'public') (Join-Path $payload 'public')
    Copy-Item -Recurse (Join-Path $root '.next/static') (Join-Path $payload '.next/static')
    Copy-Item (Join-Path $PSScriptRoot 'bootstrap.cjs') (Join-Path $payload 'desktop-bootstrap.cjs')
    Copy-Item (Join-Path $root 'LICENSE') (Join-Path $payload 'LibreTV-LICENSE.txt')
    Copy-Item (Join-Path $nodeDir 'LICENSE') (Join-Path $payload 'Node-LICENSE.txt')
    Copy-Item (Join-Path $nodeDir 'node.exe') (Join-Path $binaries 'node-x86_64-pc-windows-msvc.exe') -Force

    foreach ($frag in @('node_modules/sharp','node_modules/@img')) {
        $path = Join-Path $payload $frag
        if (Test-Path $path) { Remove-Item -Force -Recurse $path }
    }
    Get-ChildItem -LiteralPath $payload -Force -Filter '.env*' | Remove-Item -Force -ErrorAction Stop
    $unexpected = Get-ChildItem -LiteralPath $payload -Force -Recurse -File | Where-Object {
        $_.Name -like '.env*' -or $_.Extension -eq '.node'
    } | Select-Object -First 1
    if ($unexpected) { throw "Unexpected artifact in sidecar: $($unexpected.Name)" }
    if (!(Test-Path (Join-Path $payload 'server.js'))) { throw 'Missing official standalone server.' }
} finally {
    Pop-Location
    if ($temp -and (Test-Path $temp)) { Remove-Item -Force -Recurse $temp }
}
