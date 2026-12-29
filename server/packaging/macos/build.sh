#!/usr/bin/env bash
set -euo pipefail
umask 022
cd "$(dirname "$0")/../.."
ver=${1:?version}
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/Kagura.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources" "$work/Kagura.iconset"
install -m755 dist/kagura "$contents/MacOS/kagura-server"
# 默认的 macOS 文件系统不区分大小写，窗口和服务不能只靠首字母区分。
swiftc -O packaging/macos/main.swift -o "$contents/MacOS/Kagura"
for size in 16 32 128 256; do
  sips -z "$size" "$size" dist/icon.png --out "$work/Kagura.iconset/icon_${size}x${size}.png" >/dev/null
done
iconutil -c icns "$work/Kagura.iconset" -o "$contents/Resources/Kagura.icns"
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>io.github.miska-raligun.kagura</string>
<key>CFBundleName</key><string>Kagura</string>
<key>CFBundleExecutable</key><string>Kagura</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>Kagura</string>
<key>CFBundleShortVersionString</key><string>${ver%%-*}</string>
<key>CFBundleVersion</key><string>${GITHUB_RUN_NUMBER:-1}</string>
<key>NSMicrophoneUsageDescription</key><string>用于语音对话</string>
<key>NSCameraUsageDescription</key><string>用于拍摄对话图片</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST
plutil -lint "$contents/Info.plist"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$app" "dist/Kagura-$ver-macOS-$(uname -m).zip"
