# 编译桌面窗口 KaguraApp.exe。用系统自带的 .NET Framework 编译器，不用装 Visual Studio。
#   用法：pwsh packaging/windows/app/build.ps1      需要先有 dist/icon.ico（scripts/make-icon.mjs）
#   产物：dist/app/（KaguraApp.exe 和它要的 WebView2 几个 dll，一起装进安装目录）
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$dist = Join-Path $here '..\..\..\dist'
$out = Join-Path $dist 'app'
$ver = '1.0.4443.33'
$sha = 'a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b'
$tmp = Join-Path ([IO.Path]::GetTempPath()) "kagura-webview2-$ver"
New-Item -ItemType Directory -Force $out, $tmp | Out-Null
$pkg = Join-Path $tmp 'webview2.zip'
Invoke-WebRequest "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$ver/microsoft.web.webview2.$ver.nupkg" -OutFile $pkg
if ((Get-FileHash $pkg -Algorithm SHA256).Hash.ToLower() -ne $sha) { throw 'WebView2 包的校验和不对' }
Expand-Archive $pkg "$tmp\x" -Force
Copy-Item "$tmp\x\lib\net462\Microsoft.Web.WebView2.Core.dll", "$tmp\x\lib\net462\Microsoft.Web.WebView2.WinForms.dll", "$tmp\x\runtimes\win-x64\native\WebView2Loader.dll" $out
Copy-Item "$tmp\x\LICENSE.txt" "$out\WebView2-LICENSE.txt"
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /optimize+ /target:winexe /platform:x64 /warnaserror+ `
  "/out:$out\KaguraApp.exe" "/win32icon:$dist\icon.ico" "/win32manifest:$here\app.manifest" `
  /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll /r:System.Web.Extensions.dll `
  "/r:$out\Microsoft.Web.WebView2.Core.dll" "/r:$out\Microsoft.Web.WebView2.WinForms.dll" "$here\KaguraApp.cs"
if ($LASTEXITCODE -ne 0) { throw '编译失败' }
Get-ChildItem $out
