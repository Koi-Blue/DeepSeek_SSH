param(
    [ValidateSet('Prepare', 'Start', 'Trust')]
    [Parameter(Mandatory)] [string] $Action,
    [string] $SdkRoot = (Join-Path $env:LOCALAPPDATA 'Android/Sdk'),
    [string] $OpenSsl = 'C:/Program Files/Git/mingw64/bin/openssl.exe'
)

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$work = Join-Path $workspace 'android/.gradle/isolated-phone'
$avdName = 'DSH_CDX_Isolated_API33'
$serial = 'emulator-5588'
$env:ANDROID_AVD_HOME = Join-Path $work 'avd'
$env:ANDROID_USER_HOME = Join-Path $work 'user'
$avd = Join-Path $env:ANDROID_AVD_HOME ($avdName + '.avd')
$systemImages = Join-Path $work 'system-images/android-33/default'
$image = Join-Path $systemImages 'x86_64'
$tls = Join-Path $work 'tls'
$ca = Join-Path $tls 'relay-ca.pem'
$adb = Join-Path $SdkRoot 'platform-tools/adb.exe'

function Confirm-NativeExit([string] $Operation) {
    if ($LASTEXITCODE -ne 0) { throw "$Operation failed." }
}

function Invoke-Device([Parameter(ValueFromRemainingArguments)] [string[]] $Arguments) {
    & $adb -s $serial @Arguments
    Confirm-NativeExit 'ADB operation on the isolated emulator'
}

function Wait-Boot {
    Invoke-Device wait-for-device | Out-Null
    $deadline = (Get-Date).AddSeconds(45)
    do {
        $ready = (Invoke-Device shell getprop sys.boot_completed | Out-String).Trim()
        if ($ready -ne '1') { Start-Sleep -Milliseconds 500 }
    } until ($ready -eq '1' -or (Get-Date) -ge $deadline)
    if ($ready -ne '1') { throw 'The isolated Android emulator did not finish booting.' }
}

if ($Action -eq 'Prepare') {
    New-Item -ItemType Directory -Path $avd,$env:ANDROID_USER_HOME,$systemImages,$tls -Force | Out-Null
    $archive = Join-Path $work 'aosp-api33-x86_64.zip'
    if (!(Test-Path -LiteralPath $archive)) {
        & curl.exe --location --fail --silent --show-error --retry 1 --connect-timeout 12 --max-time 300 `
            --output $archive 'https://dl.google.com/android/repository/sys-img/android/x86_64-33_r02.zip'
        Confirm-NativeExit 'Official AOSP image download'
    }
    if ((Get-Item -LiteralPath $archive).Length -ne 694005732 -or
        (Get-FileHash -LiteralPath $archive -Algorithm SHA1).Hash -ne 'd4698590184a21fe1e8754284130ad3006b5fc79') {
        throw 'The AOSP image archive does not match the Android SDK catalog.'
    }
    if (!(Test-Path -LiteralPath (Join-Path $image 'system.img'))) {
        Expand-Archive -LiteralPath $archive -DestinationPath $systemImages
    }
    $ini = Join-Path $env:ANDROID_AVD_HOME ($avdName + '.ini')
    @('avd.ini.encoding=UTF-8', "path=$avd", 'target=android-33') | Set-Content -LiteralPath $ini -Encoding utf8NoBOM
    @('avd.ini.encoding=UTF-8', "AvdId=$avdName", 'abi.type=x86_64', 'hw.cpu.arch=x86_64', 'hw.cpu.ncore=4',
      'hw.ramSize=2048', 'hw.lcd.width=1080', 'hw.lcd.height=1920', 'hw.lcd.density=420', 'hw.keyboard=yes',
      'hw.gpu.enabled=yes', 'hw.gpu.mode=swiftshader_indirect', 'disk.dataPartition.size=3072M',
      'tag.id=default', 'tag.display=Default', "image.sysdir.1=$image") |
        Set-Content -LiteralPath (Join-Path $avd 'config.ini') -Encoding utf8NoBOM

    if (!(Test-Path -LiteralPath $ca)) {
        $caKey = Join-Path $tls 'relay-ca-key.pem'
        $serverKey = Join-Path $tls 'relay-server-key.pem'
        $request = Join-Path $tls 'relay-server.csr'
        $ext = Join-Path $tls 'relay-san.txt'
        @('subjectAltName=IP:10.0.2.2,IP:127.0.0.1,DNS:localhost', 'extendedKeyUsage=serverAuth',
          'keyUsage=critical,digitalSignature,keyEncipherment', 'basicConstraints=critical,CA:FALSE') |
            Set-Content -LiteralPath $ext -Encoding Ascii
        & $OpenSsl req -x509 -newkey rsa:2048 -sha256 -nodes -days 3 -subj '/CN=Disposable Android fixture CA' `
            -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout $caKey -out $ca
        Confirm-NativeExit 'Fixture CA creation'
        & $OpenSsl req -new -newkey rsa:2048 -sha256 -nodes -subj '/CN=10.0.2.2' -keyout $serverKey -out $request
        Confirm-NativeExit 'Fixture server CSR creation'
        & $OpenSsl x509 -req -in $request -CA $ca -CAkey $caKey -CAcreateserial -out (Join-Path $tls 'relay-server.pem') `
            -days 3 -sha256 -extfile $ext
        Confirm-NativeExit 'Fixture server certificate signing'
    }
    & $OpenSsl verify -CAfile $ca -verify_ip 10.0.2.2 (Join-Path $tls 'relay-server.pem')
    Confirm-NativeExit 'Fixture server certificate verification'
}

if ($Action -eq 'Start') {
    if (!(Test-Path -LiteralPath (Join-Path $avd 'config.ini'))) { throw 'Prepare the isolated emulator first.' }
    $emulator = Join-Path $SdkRoot 'emulator/emulator.exe'
    $arguments = @('-avd', $avdName, '-sysdir', ('"' + $image + '"'), '-no-window', '-writable-system',
      '-gpu', 'swiftshader_indirect', '-no-snapshot', '-no-boot-anim', '-no-audio', '-no-metrics', '-port', '5588')
    Start-Process -FilePath $emulator -ArgumentList $arguments -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $work 'emulator.stdout.log') -RedirectStandardError (Join-Path $work 'emulator.stderr.log')
}

if ($Action -eq 'Trust') {
    $actual = (Invoke-Device emu avd name | Select-Object -First 1).Trim()
    if ($actual -ne $avdName) { throw 'The selected emulator is not the disposable AOSP fixture.' }
    Wait-Boot
    Invoke-Device root
    Invoke-Device wait-for-device
    $remount = (Invoke-Device remount | Out-String)
    if ($remount -match 'reboot') {
        Invoke-Device reboot
        Wait-Boot
        Invoke-Device root
        Invoke-Device wait-for-device
        Invoke-Device remount
    }
    $hash = (& $OpenSsl x509 -subject_hash_old -noout -in $ca).Trim()
    Confirm-NativeExit 'Test CA subject hash'
    if ($hash -notmatch '^[0-9a-f]{8}$') { throw 'Unexpected OpenSSL test CA subject hash.' }
    $target = "/system/etc/security/cacerts/$hash.0"
    Invoke-Device push $ca $target
    Invoke-Device shell chmod 0644 $target
    Invoke-Device shell restorecon $target
    Invoke-Device shell ls -lZ $target
    Invoke-Device install (Join-Path $workspace 'android/DSH-Remote-1.3.1.apk')
}
