"""Developer only. Regenerate the shipped JPEG timelines with the Workshop renderer.
Run after npm ci in server, with Python Playwright and Chromium installed.
"""
import base64
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from playwright.sync_api import sync_playwright

server = Path(__file__).resolve().parents[1] / "server"
art = server.parent / "docs/design/kagura-desktop"
entry = """
import { animatedPreset } from './src/appearance.ts';
import { bake } from './admin-ui/portrait/Core.tsx';
window.preset = animatedPreset;
window.render = async (url, rig, asset) => bake(url, '', rig, () => '', asset);
"""
result = {}
with tempfile.TemporaryDirectory() as tmp, sync_playwright() as driver:
    script = Path(tmp) / "bake.js"
    subprocess.run([server / 'node_modules/.bin/esbuild', '--bundle', '--jsx=automatic',
                    '--jsx-import-source=preact', '--outfile=' + str(script)],
                   cwd=server, input=entry, text=True, check=True)
    browser = driver.chromium.launch(executable_path=shutil.which("chromium"),
                                     args=["--enable-unsafe-swiftshader", "--use-angle=swiftshader"])
    page = browser.new_page()
    page.add_script_tag(path=script)
    for name in ("kagura", "rin"):
        skin = page.evaluate('name => window.preset(name)', name)
        png = (art / skin['portrait']).read_bytes()
        url = "data:image/png;base64," + base64.b64encode(png).decode()
        frames = page.evaluate('([url, rig, asset]) => window.render(url,rig,asset)', [url, skin["rig"],skin['portrait']])
        if len({frames[k] for k in ("idle", "blink", "half", "open")}) != 4:
            raise ValueError("Missing eye or mouth animation")
        unique = list(dict.fromkeys(frames.values()))
        result[name] = dict(source=hashlib.sha256(png).hexdigest(), rig=skin["rig"],
                            slots={k: unique.index(v) for k, v in frames.items()}, frames=unique)
    browser.close()
(server / "src/visual/preset-frames.json").write_text(json.dumps(result, indent=2) + "\n")
