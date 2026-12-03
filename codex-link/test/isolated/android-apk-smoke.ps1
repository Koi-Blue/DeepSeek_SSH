param(
    [Parameter(Mandatory)] [string] $FixtureDirectory,
    [string] $SdkRoot = (Join-Path $env:LOCALAPPDATA 'Android/Sdk')
)

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$adb = Join-Path $SdkRoot 'platform-tools/adb.exe'
$serial = 'emulator-5588'
$activity = 'dev.deepseek.pocket.remote/dev.deepseek.remote.MainActivity'
$package = 'dev.deepseek.pocket.remote'
$uiPath = '/data/local/tmp/cdx-android-smoke.xml'
$setup = Get-Content -LiteralPath (Join-Path $FixtureDirectory 'setup.json') -Raw | ConvertFrom-Json
if ($setup.relayUrl -notmatch '^https://10\.0\.2\.2:\d{1,5}$' -or @($setup.profiles).Count -ne 2) {
    throw 'This smoke test only accepts a local two-profile Android relay fixture.'
}
$deviceName = (& $adb -s $serial emu avd name | Select-Object -First 1).Trim()
if ($deviceName -ne 'DSH_CDX_Isolated_API33') { throw 'The disposable Android emulator is not running.' }

function Invoke-Device([Parameter(ValueFromRemainingArguments)] [string[]] $Arguments) {
    & $adb -s $serial @Arguments
    if ($LASTEXITCODE -ne 0) { throw 'An adb operation on the disposable emulator failed.' }
}

function Get-Ui {
    $null = Invoke-Device shell uiautomator dump $uiPath
    [xml] ((Invoke-Device shell cat $uiPath) -join '')
}

function Find-Text([string] $Text, [int] $Attempts = 8) {
    for ($attempt = 0; $attempt -lt $Attempts; $attempt++) {
        $screen = Get-Ui
        $node = $screen.SelectNodes('//node') | Where-Object { $_.text -eq $Text -or $_.'content-desc' -eq $Text } | Select-Object -First 1
        if ($node) { return $node }
        Start-Sleep -Milliseconds 350
    }
    throw "Could not find expected test UI text: $Text"
}

function Assert-NotVisible([string] $Text) {
    $screen = Get-Ui
    if ($screen.SelectNodes('//node') | Where-Object { $_.text -eq $Text -or $_.'content-desc' -eq $Text }) {
        throw "Unexpected data from another fixture: $Text"
    }
}

function Tap-Text([string] $Text) {
    $node = Find-Text $Text
    if ($node.bounds -notmatch '^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$') { throw 'Invalid test control bounds.' }
    $x = ([int]$Matches[1] + [int]$Matches[3]) -shr 1
    $y = ([int]$Matches[2] + [int]$Matches[4]) -shr 1
    Invoke-Device shell input tap $x $y | Out-Null
}

function Enter-Field([string] $Label, [string] $Value, [switch] $Clear) {
    Tap-Text $Label
    if ($Clear) {
        Invoke-Device shell input keyevent KEYCODE_MOVE_END | Out-Null
        $keys = @('shell', 'input', 'keyevent') + (@('67') * 100)
        Invoke-Device @keys | Out-Null
    }
    Invoke-Device shell input text $Value | Out-Null
    Invoke-Device shell input keyevent KEYCODE_BACK | Out-Null
}

function Login-Fixture($Profile, [switch] $FirstLogin) {
    Tap-Text '中继设置'
    if ($FirstLogin) { Enter-Field '中继 HTTPS 地址' $setup.relayUrl -Clear }
    $null = Find-Text $setup.relayUrl
    Tap-Text '中继设置'
    if (!$FirstLogin) { Enter-Field '连接名称（可选）' $Profile.name }
    Enter-Field '连接 ID' $Profile.id
    Enter-Field '连接密码' $Profile.password
    Tap-Text '登录并连接'
    $null = Find-Text "$($Profile.name) isolation fixture"
}

function Check-Approval($Profile, [string] $Choice, [string] $Decision) {
    Tap-Text "$($Profile.name) isolation fixture"
    Tap-Text '查看审批'
    $null = Find-Text "$($Profile.name) · $($Profile.name) isolation fixture" -Attempts 1
    $null = Find-Text "$($Profile.name) test approval" -Attempts 1
    Tap-Text $Choice
    Tap-Text '提交决定'
    $null = Find-Text '该事项已不再等待审批。'
    Assert-NotVisible '查看审批'
    $log = Get-Content -LiteralPath (Join-Path $FixtureDirectory 'approvals.jsonl') | ConvertFrom-Json
    $records = @($log | Where-Object { $_.approvalId -eq $Profile.approvalId })
    if ($records.Count -ne 1 -or $records[0].sessionId -ne $Profile.sessionId -or $records[0].decision -ne $Decision) {
        throw "The fixture did not receive exactly one matching $($Profile.name) approval decision."
    }
    Write-Output "$($Profile.name) fixture: signed APK displayed and submitted the same session and approval ID exactly once."
}

Invoke-Device shell input keyevent KEYCODE_WAKEUP | Out-Null
Invoke-Device shell wm dismiss-keyguard | Out-Null
Invoke-Device shell wm density 320 | Out-Null
Invoke-Device shell am start -n $activity | Out-Null
$dsh, $codex = $setup.profiles
Login-Fixture $dsh -FirstLogin
Invoke-Device install -r (Join-Path $workspace 'android/DSH-Remote-1.4.0.apk') | Out-Null
Invoke-Device shell am start -n $activity | Out-Null
$null = Find-Text '现有 DSH 连接'
$null = Find-Text 'DSH isolation fixture'
Write-Output '1.3.1 to 1.4.0 signed upgrade: the existing encrypted DSH authorization reopened without logging in.'

Tap-Text '设置'
Tap-Text '添加连接'
Login-Fixture $codex
Assert-NotVisible 'DSH isolation fixture'
Check-Approval $codex 'Decline' 'decline'
Tap-Text '返回会话'
Tap-Text '设置'
Tap-Text '切换'
$null = Find-Text 'DSH isolation fixture'
Assert-NotVisible 'Codex isolation fixture'

Tap-Text '设置'
Tap-Text '切换'
$null = Find-Text 'Codex isolation fixture'
Invoke-Device shell am force-stop $package | Out-Null
Invoke-Device shell am start -n $activity | Out-Null
$null = Find-Text 'Codex isolation fixture'
Assert-NotVisible 'DSH isolation fixture'
Tap-Text '设置'
Tap-Text '切换'
$null = Find-Text 'DSH isolation fixture'

$dsh.name = '现有 DSH 连接'
Tap-Text 'DSH isolation fixture'
Tap-Text '查看审批'
$null = Find-Text '现有 DSH 连接 · DSH isolation fixture'
Tap-Text 'Allow once'
Tap-Text '提交决定'
$null = Find-Text '该事项已不再等待审批。'
Assert-NotVisible '查看审批'
$log = Get-Content -LiteralPath (Join-Path $FixtureDirectory 'approvals.jsonl') | ConvertFrom-Json
$dshRecords = @($log | Where-Object { $_.approvalId -eq $dsh.approvalId })
if ($dshRecords.Count -ne 1 -or $dshRecords[0].sessionId -ne $dsh.sessionId -or $dshRecords[0].decision -ne 'allow-once') {
    throw 'The fixture did not receive exactly one matching DSH approval decision.'
}
Write-Output 'DSH fixture: signed APK displayed and submitted the same session and approval ID exactly once.'
Write-Output 'Signed APK: two profiles switched in both directions, remained isolated and restored the last selection after app restart.'
