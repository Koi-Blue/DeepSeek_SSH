param(
    [string]$Relay = 'https://150.158.155.182',
    [string]$OutputFile = (Join-Path $PSScriptRoot 'DSH-Remote-1.4.0.apk'),
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$windowsLocal = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$keyDirectory = Join-Path $windowsLocal 'DeepSeek_SSH\android-signing'
$keystoreFile = Join-Path $keyDirectory 'dsh-remote.p12'
$passwordFile = Join-Path $keyDirectory 'dsh-remote-password.xml'
$keytool = if ($env:JAVA_HOME) {
    Join-Path $env:JAVA_HOME 'bin\keytool.exe'
} else {
    (Get-Command keytool -ErrorAction Stop).Source
}

if (!(Test-Path -LiteralPath $keystoreFile)) {
    New-Item -Path $keyDirectory -ItemType Directory -Force | Out-Null
    $password = if (Test-Path -LiteralPath $passwordFile) {
        Import-Clixml -LiteralPath $passwordFile
    } else {
        $bytes = New-Object byte[] 32
        $random = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        try { $random.GetBytes($bytes) } finally { $random.Dispose() }
        $secure = ConvertTo-SecureString ([Convert]::ToBase64String($bytes)) -AsPlainText -Force
        Export-Clixml -InputObject $secure -LiteralPath $passwordFile
        $secure
    }
} elseif (Test-Path -LiteralPath $passwordFile) {
    $password = Import-Clixml -LiteralPath $passwordFile
} else {
    throw 'Existing signing key requires its original DPAPI password file.'
}

$passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
try {
    $env:DSH_REMOTE_KEYSTORE = $keystoreFile
    $env:DSH_REMOTE_STORE_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
    $env:DSH_REMOTE_KEY_PASSWORD = $env:DSH_REMOTE_STORE_PASSWORD
    if (!(Test-Path -LiteralPath $keystoreFile)) {
        & $keytool -genkeypair -storetype PKCS12 -keystore $keystoreFile -storepass:env DSH_REMOTE_STORE_PASSWORD -keyalg RSA -keysize 3072 -validity 10000 -alias dsh-remote -dname 'CN=DSH Remote, O=DeepSeek SSH' -noprompt
        if ($LASTEXITCODE -ne 0) { throw 'Android signing key creation failed.' }
    }
    Push-Location -LiteralPath $PSScriptRoot
    try {
        $arguments = @('--no-daemon', ':app:testDebugUnitTest', ':app:assembleRelease', "-PDSH_REMOTE_RELAY=$Relay")
        if ($Offline) { $arguments = @('--offline') + $arguments }
        & .\gradlew.bat @arguments
        if ($LASTEXITCODE -ne 0) { throw 'Android release build failed.' }
        $apk = Join-Path $PSScriptRoot 'app\build\outputs\apk\release\app-release.apk'
        Copy-Item -LiteralPath $apk -Destination $OutputFile
    } finally {
        Pop-Location
    }
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
    Remove-Item Env:DSH_REMOTE_KEYSTORE, Env:DSH_REMOTE_STORE_PASSWORD, Env:DSH_REMOTE_KEY_PASSWORD -ErrorAction SilentlyContinue
}
