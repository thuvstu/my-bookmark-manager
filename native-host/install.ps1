# Bookmark Suite — llama.cpp 起動ホストの登録（初回のみ・ユーザー単位 / 管理者権限不要）
#
#   powershell -ExecutionPolicy Bypass -File native-host\install.ps1 -ExtensionId <拡張ID>
#
# 拡張IDは chrome://extensions の Bookmark Suite カード、またはエディタの AI設定 に表示されます。
param(
    [Parameter(Mandatory = $true)][string]$ExtensionId,
    [string]$Python
)
$ErrorActionPreference = 'Stop'
function Write-Utf8NoBom($Path, $Text) { [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding $false)) }
$HostName = 'com.bookmarksuite.llama'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($ExtensionId -notmatch '^[a-p]{32}$') { throw "拡張IDの形式が不正です: $ExtensionId (a-p の32文字)" }

if (-not $Python) {
    $cmd = Get-Command python.exe -ErrorAction SilentlyContinue | Where-Object { $_.Source -notmatch 'WindowsApps' } | Select-Object -First 1
    if (-not $cmd) { $cmd = Get-Command py.exe -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if (-not $cmd) { throw 'Python が見つかりません。-Python で python.exe のパスを指定してください。' }
    $Python = $cmd.Source
}

# 1) Chrome から起動されるラッパー
$bat = Join-Path $Dir 'llama_host.bat'
Set-Content -Path $bat -Encoding ASCII -Value @"
@echo off
"$Python" -I "%~dp0llama_host.py" %*
"@

# 2) 設定ファイル（無ければ既定値で作成。exe / model / port はここで変更）
$cfgPath = Join-Path $Dir 'llama_host.config.json'
if (-not (Test-Path $cfgPath)) {
    [ordered]@{
        serverExe = "$env:USERPROFILE\source\llama.cpp\build\bin\Release\llama-server.exe"
        model     = "$env:USERPROFILE\models\embedgemma2.gguf"
        host      = '127.0.0.1'
        port      = 8080
        extraArgs = @()
    } | ConvertTo-Json | ForEach-Object { Write-Utf8NoBom $cfgPath $_ }
}

# 3) ホストマニフェスト
$manifestPath = Join-Path $Dir "$HostName.json"
[ordered]@{
    name            = $HostName
    description     = 'Bookmark Suite llama.cpp launcher'
    path            = $bat
    type            = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
} | ConvertTo-Json | ForEach-Object { Write-Utf8NoBom $manifestPath $_ }

# 4) Chrome へ登録（HKCU なので管理者不要）
$key = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
New-Item -Path $key -Force | Out-Null
Set-ItemProperty -Path $key -Name '(Default)' -Value $manifestPath

Write-Host "登録しました: $HostName"
Write-Host "  Python : $Python"
Write-Host "  設定   : $cfgPath"
Write-Host 'Chrome で拡張機能を再読み込みしてから「▶ 起動」を押してください。'
