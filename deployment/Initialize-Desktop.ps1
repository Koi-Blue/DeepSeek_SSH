$ErrorActionPreference = 'Stop'
$directory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'DeepSeek_SSH'
$desktopPath = Join-Path $directory 'desktop.json'

function Protect-LocalFile([string]$path) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $path
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($entry in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($entry) }
    foreach ($sid in @($identity, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'),
        [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))) {
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow')
        $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $path -AclObject $acl
}

if (Test-Path -LiteralPath $desktopPath) {
    Protect-LocalFile $desktopPath
    Write-Output 'Existing desktop setup authorization kept.'
    return
}

$bootstrap = & (Join-Path $PSScriptRoot 'Invoke-RelayServer.ps1') -Mode bootstrap
if (-not $bootstrap.desktopToken) {
    throw 'Incomplete bootstrap data.'
}
@{
    relayUrl = 'https://' + $env:DSH_RELAY_PUBLIC_HOST.ToLowerInvariant()
    desktopToken = $bootstrap.desktopToken
} | ConvertTo-Json | Set-Content -LiteralPath $desktopPath -Encoding utf8NoBOM
Protect-LocalFile $desktopPath
try {
    & (Join-Path $PSScriptRoot 'Invoke-RelayServer.ps1') -Mode clear-bootstrap
} catch {
    Write-Warning 'Local configuration is ready; cleaning up the server bootstrap file requires retrying clear-bootstrap.'
}
Write-Output 'Desktop setup authorization saved. Sign in to the DSH plugin, then connect from Android or another PC.'
