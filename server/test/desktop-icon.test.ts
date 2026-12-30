import { it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

it("Windows 安装包和应用快捷方式使用设计稿的应用图标", () => {
  const cwd = mkdtempSync(join(tmpdir(), "kagura-icon-"));
  try {
    execFileSync(process.execPath, [resolve("scripts/make-icon.mjs")], { cwd });
    const icon = readFileSync(join(cwd, "dist/icon.ico"));
    expect(icon.equals(readFileSync("../docs/design/kagura-desktop/Kagura.ico"))).toBe(true);
    expect(icon.equals(readFileSync(join(cwd, "dist/tray.ico")))).toBe(false);
    const installer = readFileSync("packaging/windows/kagura.iss", "utf8");
    expect(installer).toContain(String.raw`dist\icon.ico"; DestDir: "{app}\branding"`);
    const shortcuts = installer.split(/\r?\n/).filter(line => /^Name: .*Filename: .*\.(exe|url)"/.test(line));
    expect(shortcuts.some(line => line.includes("{autodesktop}"))).toBe(true);
    for (const line of shortcuts) expect(line).toContain(String.raw`IconFilename: "{app}\branding\icon.ico"; IconIndex: 0`);
    expect(readFileSync("packaging/windows/app/build.ps1", "utf8")).toContain(String.raw`/win32icon:$dist\icon.ico`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
