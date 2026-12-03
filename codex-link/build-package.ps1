param([string]$OutputFile)

$ErrorActionPreference = 'Stop'
$manifest = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'plugin.json') | ConvertFrom-Json
if (!$OutputFile) {
    $OutputFile = Join-Path $PSScriptRoot "release\CDX-Remote-Relay-$($manifest.version).zip"
}
$outputPath = [IO.Path]::GetFullPath($OutputFile)
if (Test-Path -LiteralPath $outputPath) { throw "Output already exists: $outputPath" }

$stageBase = [IO.Path]::GetTempPath()
$stageRoot = Join-Path $stageBase ('cdx-package-' + [Guid]::NewGuid().ToString('N'))
$package = Join-Path $stageRoot $manifest.name
$dsh = Join-Path (Split-Path -Parent $PSScriptRoot) 'desktop-link'

try {
    New-Item -ItemType Directory -Path $package, (Join-Path $package 'shared\src'), (Join-Path $package 'shared\vendor') -Force | Out-Null
    foreach ($entry in @('plugin.json', 'mcp.json', '.codex-plugin', 'src', 'bridge.example.json', 'CDX.ps1', 'README.md')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $entry) -Destination $package -Recurse -Force
    }
    foreach ($entry in @('desktop-binding.mjs', 'desktop-config.mjs', 'box.mjs', 'relay-connection.mjs', 'operation-error.mjs')) {
        Copy-Item -LiteralPath (Join-Path $dsh "src\$entry") -Destination (Join-Path $package 'shared\src')
    }
    Copy-Item -LiteralPath (Join-Path $dsh 'vendor\ws') -Destination (Join-Path $package 'shared\vendor') -Recurse
    New-Item -ItemType Directory -Path (Split-Path -Parent $outputPath) -Force | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($package, $outputPath, [IO.Compression.CompressionLevel]::Optimal, $true)
    Get-Item -LiteralPath $outputPath
} finally {
    if (Test-Path -LiteralPath $stageRoot) {
        $resolved = (Resolve-Path -LiteralPath $stageRoot).Path
        $expected = [IO.Path]::GetFullPath($stageRoot)
        if ($resolved -eq $expected -and (Split-Path -Leaf $resolved) -match '^cdx-package-[0-9a-f]{32}$') {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}
