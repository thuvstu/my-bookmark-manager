# Bookmark Suite — llama.cpp 起動ホストの登録解除
$HostName = 'com.bookmarksuite.llama'
Remove-Item -Path "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName" -Force -ErrorAction SilentlyContinue
Write-Host "登録を解除しました: $HostName"
