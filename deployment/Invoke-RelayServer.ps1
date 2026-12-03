param(
    [Parameter(Mandatory)]
    [ValidateSet('probe', 'deploy', 'admin', 'bootstrap', 'clear-bootstrap', 'pair')]
    [string]$Mode,
    [string]$Script,
    [string]$Binary,
    [string]$DesktopId,
    [switch]$EnableInvites
)

$ErrorActionPreference = 'Stop'
$settings = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'DeepSeek_SSH'
$credential = Import-Clixml -LiteralPath (Join-Path $settings 'deploy-150.158.155.182.credential.xml')
if ($credential.UserName -ne 'root') {
    throw 'The locally stored deployment account is unexpected.'
}

$arguments = @((Join-Path $PSScriptRoot 'server_ssh.py'), $Mode)
if ($Script) { $arguments += @('--script', (Resolve-Path -LiteralPath $Script).Path) }
if ($Binary) { $arguments += @('--binary', (Resolve-Path -LiteralPath $Binary).Path) }
if ($DesktopId) { $arguments += @('--desktop-id', $DesktopId) }
if ($EnableInvites) {
    if ($Mode -ne 'deploy') { throw '-EnableInvites requires -Mode deploy.' }
    $arguments += '--enable-invites'
    $adminCredentialPath = Join-Path $settings 'relay-admin-150.158.155.182.credential.xml'
    if (-not (Test-Path -LiteralPath $adminCredentialPath)) {
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        $secretBytes = [byte[]]::new(32)
        try {
            $random.GetBytes($secretBytes)
            $secret = [Convert]::ToBase64String($secretBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
            $adminCredential = [PSCredential]::new('dsh-relay-admin', (ConvertTo-SecureString $secret -AsPlainText -Force))
            $adminCredential | Export-Clixml -LiteralPath $adminCredentialPath -NoClobber
        } finally {
            [Array]::Clear($secretBytes, 0, $secretBytes.Length)
            $random.Dispose()
            Clear-Variable secret -ErrorAction SilentlyContinue
        }
    }
    $adminCredential = Import-Clixml -LiteralPath $adminCredentialPath
    $hasher = [Security.Cryptography.SHA256]::Create()
    $adminBytes = [Text.Encoding]::UTF8.GetBytes($adminCredential.GetNetworkCredential().Password)
    try {
        $adminDigest = [BitConverter]::ToString($hasher.ComputeHash($adminBytes)).Replace('-', '').ToLowerInvariant()
    } finally {
        [Array]::Clear($adminBytes, 0, $adminBytes.Length)
        $hasher.Dispose()
    }
}
$python = Get-Command python -CommandType Application | Select-Object -First 1
$start = [Diagnostics.ProcessStartInfo]::new($python.Source)
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$returnsSecret = $Mode -in @('bootstrap', 'pair')
$start.RedirectStandardOutput = $returnsSecret
if ($null -ne $start.PSObject.Properties['ArgumentList']) {
    foreach ($argument in $arguments) { $start.ArgumentList.Add($argument) }
} else {
    # These arguments are file paths, a fixed mode and a validated identifier.
    if ($arguments.Where({ $_ -match '["\r\n]' -or $_.EndsWith('\') }).Count) {
        throw 'Invalid Windows process argument.'
    }
    $start.Arguments = ($arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
}
$start.EnvironmentVariables['PYTHONIOENCODING'] = 'utf-8'
$process = [Diagnostics.Process]::Start($start)
try {
    $passwordBytes = [Text.Encoding]::UTF8.GetBytes($credential.GetNetworkCredential().Password + "`n")
    try {
        $process.StandardInput.BaseStream.Write($passwordBytes, 0, $passwordBytes.Length)
    } finally {
        [Array]::Clear($passwordBytes, 0, $passwordBytes.Length)
    }
    if ($EnableInvites) {
        $digestBytes = [Text.Encoding]::ASCII.GetBytes($adminDigest + "`n")
        try {
            $process.StandardInput.BaseStream.Write($digestBytes, 0, $digestBytes.Length)
        } finally {
            [Array]::Clear($digestBytes, 0, $digestBytes.Length)
        }
    }
    $process.StandardInput.Close()
    if ($returnsSecret) { $response = $process.StandardOutput.ReadToEnd() }
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) {
        throw "Relay server command failed with exit code $($process.ExitCode)."
    }
    if ($returnsSecret) { $response | ConvertFrom-Json }
} finally {
    $process.Dispose()
}
