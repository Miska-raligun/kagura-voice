# 桌面窗口冒烟（发版 CI 用，对着装好的程序跑）。用法：smoke.ps1 <安装目录> <截图和日志放哪>
param($app, $out)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $out | Out-Null
$exe = Join-Path $app 'KaguraApp.exe'
$data = Join-Path ([IO.Path]::GetTempPath()) 'kagura-window-smoke'
Remove-Item $data -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $data | Out-Null
# 端口写在 config.json 里（带 BOM，和记事本存的一样）：窗口得自己读对。update_check 关掉，免得真机模式去查更新
[IO.File]::WriteAllText("$data\config.json", '{"port": 5394, "update_check": false}', (New-Object Text.UTF8Encoding $true))
$env:KAGURA_DATA_DIR = $data; $env:KAGURA_MQTT_PORT = '11394'; $env:KAGURA_STREAM_PORT = '15398'; $env:KAGURA_DISC_PORT = '15399'
# 不能开假服务商：假模式会把默认模型设成 fake/fake，setup_needed 就成了 false，
# 窗口不会停在设置向导——这里要验的正是真机第一次打开的样子
Remove-Item Env:KAGURA_FAKE_PROVIDERS -ErrorAction SilentlyContinue
$env:KAGURA_NO_TRAY = '1'
# 第一次打开的判定看 WebView2 数据目录在不在，先清掉保证是「第一次」
Remove-Item "$env:LOCALAPPDATA\Kagura\WebView2" -Recurse -Force -ErrorAction SilentlyContinue
$base = 'http://127.0.0.1:5394'
function Up { try { (Invoke-RestMethod "$base/health" -TimeoutSec 2).app -eq 'kagura' } catch { $false } }
# 窗口停在哪一页看它自己写的 window.log（页面 ok <url>）。别用 WebView2 远程调试口查：
# CI 上 --remote-debugging-port 开了也查不到页面，setup_needed 和页面本身都是对的
function WindowLog { Get-Content "$data\logs\window.log" -Encoding utf8 -ErrorAction SilentlyContinue }
function Until($what, $sec, $cond) { for ($i = 0; $i -lt $sec * 2; $i++) { if (& $cond) { Write-Host "ok: $what"; return }; Start-Sleep -Milliseconds 500 }; throw "没等到：$what" }
function Shot($name) {
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
    [Drawing.Graphics]::FromImage($bmp).CopyFromScreen(0, 0, 0, 0, $b.Size); $bmp.Save((Join-Path (Resolve-Path $out) "$name.png"))
  } catch { Write-Host "截图失败：$_" }
}
$p = $null
try {
  if (Up) { throw '测试端口上已经有服务端了' }
  $p = Start-Process $exe -PassThru
  Until '服务端被窗口拉起来' 60 { Up }
  try {
    Until '窗口里打开了管理界面，第一次停在设置向导' 60 { [bool](WindowLog | Select-String -Pattern '页面 ok .*#/settings/wizard' -Quiet) }
  } catch {
    # 超时先把现场打出来再抛：服务端认不认需要设置（窗口日志在 finally 里打）
    try { Write-Host "overview setup_needed: $((Invoke-RestMethod "$base/api/admin/overview" -TimeoutSec 5).setup_needed)" } catch { Write-Host "overview 读不到：$_" }
    throw
  }
  Until '窗口标题是 Kagura' 10 { $p.Refresh(); $p.MainWindowTitle -eq 'Kagura' }
  Start-Sleep 3; Shot 'open'

  $second = Start-Process $exe -PassThru
  Until '第二次点：新进程自己退出' 15 { $second.HasExited }
  if ($p.HasExited -or @(Get-Process KaguraApp -ErrorAction SilentlyContinue).Count -ne 1) { throw '第二次点之后窗口不对' }

  Invoke-RestMethod -Method Post "$base/api/admin/quit" -TimeoutSec 5 | Out-Null
  Until '服务端退了' 20 { -not (Up) }
  Start-Sleep 25; Shot 'server-gone'
  if ($p.HasExited) { throw '服务端退出把窗口也带走了' }
  $tray = Start-Process (Join-Path $app 'kagura-tray.exe') -ArgumentList '--tray', '--no-browser' -PassThru
  Until '服务端又起来' 30 { Up }
  Start-Sleep 8; Shot 'server-back'

  if (-not $p.CloseMainWindow()) { throw '窗口关不掉' }
  Until '窗口进程退出' 15 { $p.HasExited }
  if (-not (Up)) { throw '关窗口把服务端也关了' }
  if (-not (Test-Path "$env:LOCALAPPDATA\Kagura\window.txt")) { throw '窗口位置没存' }

  # 没有 WebView2 的电脑：指到一个空目录，效果一样。数据目录也得换新的：
  # 上一个窗口的 WebView2 浏览器进程可能还活着、共用旧数据目录，那样空目录根本不会被用上
  $env:WEBVIEW2_BROWSER_EXECUTABLE_FOLDER = Join-Path $data 'no-webview2'
  $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $data 'fresh-webview2-data'
  $p = Start-Process $exe -PassThru
  Until '没有 WebView2：退回浏览器，自己退出' 30 { $p.HasExited }
  if (-not (Select-String -Path "$data\logs\window.log" -Pattern 'fallback' -Quiet)) { throw '没有走退回' }
  Shot 'fallback'
} finally {
  Remove-Item Env:WEBVIEW2_BROWSER_EXECUTABLE_FOLDER, Env:WEBVIEW2_USER_DATA_FOLDER -ErrorAction SilentlyContinue
  Write-Host '--- window.log'; Get-Content "$data\logs\window.log" -Encoding utf8 -ErrorAction SilentlyContinue
  Copy-Item "$data\logs\*.log" $out -ErrorAction SilentlyContinue
  try { Invoke-RestMethod -Method Post "$base/api/admin/quit" -TimeoutSec 5 | Out-Null } catch {}
  if ($p -and -not $p.HasExited) { Stop-Process $p -Force }
}
