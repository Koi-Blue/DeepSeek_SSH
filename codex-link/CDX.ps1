param(
    [Parameter(Mandatory)]
    [ValidateSet('pair', 'run', 'status', 'forget', 'recover')]
    [string]$Action,
    [string]$ConfigPath,
    [string]$ConnectionId
)

$ErrorActionPreference = 'Stop'
$nodeCommand = (Get-Command node -ErrorAction Stop).Source
$bridgeScript = Join-Path $PSScriptRoot 'src\bridge.mjs'
$bridgeArguments = @($bridgeScript, $Action)
if ($ConfigPath) {
    $bridgeArguments += @('--config', [IO.Path]::GetFullPath($ConfigPath))
}

if ($Action -eq 'pair') {
    if (!$ConnectionId) { $ConnectionId = Read-Host 'CDX 连接 ID' }
    $bridgeArguments += @('--id', $ConnectionId)
    $secret = Read-Host 'CDX 连接密码' -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer))
        try {
            [Convert]::ToBase64String($bytes) | & $nodeCommand @bridgeArguments
        } finally {
            [Array]::Clear($bytes, 0, $bytes.Length)
        }
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
} else {
    & $nodeCommand @bridgeArguments
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
