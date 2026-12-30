"""Developer-only smoke. Build first. Run with Playwright and a local frontal portrait.
python tools/portrait_smoke.py /path/neutral.png /tmp/frames
No real hardware, SDK or paid generation. SWITCHES must be even.
"""
import subprocess, tempfile, os, urllib.request, time, json
from playwright.sync_api import sync_playwright
import sys, socket, shutil
from pathlib import Path
root = Path(__file__).resolve().parents[1]
sample = Path(sys.argv[1]).resolve()
out = Path(sys.argv[2]).resolve()
out.mkdir(parents=True, exist_ok=True)
assert sample.is_file()
temp = tempfile.TemporaryDirectory()
ports = []
for i in range(4):
    sock = socket.socket()
    sock.bind(('127.0.0.1', 0))
    ports.append(sock)
env = dict(os.environ, KAGURA_FAKE_PROVIDERS='1', KAGURA_DATA_DIR=temp.name, KAGURA_BRAIN='pi')
for name, sock in zip(['KAGURA_PORT', 'KAGURA_MQTT_PORT', 'KAGURA_STREAM_PORT', 'KAGURA_DISC_PORT'], ports):
    env[name] = str(sock.getsockname()[1])
    sock.close()
url = 'http://127.0.0.1:' + env['KAGURA_PORT']

def api(path, data=None, method=None):
    req = urllib.request.Request(url + '/api/admin/' + path, data=json.dumps(data).encode() if data is not None else None, headers={'Content-Type': 'application/json'}, method=method)
    return json.load(urllib.request.urlopen(req, timeout=10))

def start():
    proc = subprocess.Popen(['node', str(root / 'server/dist/kagura.cjs'), '--no-browser'], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    for i in range(60):
        if proc.poll() is not None:
            raise RuntimeError('server exited')
        try:
            if urllib.request.urlopen(url + '/health').status == 200:
                return proc
        except:
            time.sleep(0.15)
    proc.terminate()
    raise RuntimeError('server')
p = start()
try:
    print([(a['id'], a['name']) for a in api('agents')])
    api('agents/main', {'name': '神乐'}, 'PATCH')
    api('agents', {'id': 'moon-test', 'name': '凛'})
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=shutil.which('chromium'), headless=True, args=['--enable-unsafe-swiftshader', '--use-angle=swiftshader'])
        page = browser.new_page(viewport={'width': 1440, 'height': 900})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.set_default_timeout(15000)
        if os.getenv("REACTION_SMOKE"):
            # Feed the actual live stream reader deterministic NDJSON without an LLM.
            page.add_init_script(r"""
              const originalFetch = window.fetch;
              window.fetch = (url, init) => {
                if (!String(url).endsWith('/live')) return originalFetch(url, init);
                return Promise.resolve(new Response(new ReadableStream({
                  start(c) {
                    window.live = e => c.enqueue(new TextEncoder().encode(JSON.stringify(e)+'\n'));
                    window.live({type:'idle'});
                    init.signal.addEventListener('abort', () => c.close());
                  }
                })));
              };
            """)
            def board(path, data):
                req = urllib.request.Request(url + path, data=json.dumps(data).encode(), headers={'Content-Type': 'application/json'})
                return json.load(urllib.request.urlopen(req))
            board('/heartbeat', dict(device_id='unit71', visual=1, visual_seq=0))
            page.goto(url + '/admin#/devices')
            page.locator('select').filter(has_text='无设备包').select_option('moon-test')
            assert page.get_by_text('只跟随外观', exact=True).is_disabled()
            page.get_by_text('试用动态凛',exact=True).click()
            page.wait_for_function("async () => (await (await fetch('/api/admin/devices/unit71/visual')).json()).preset === 'rin'")
            assert api('devices/unit71/visual')['frameCount'] > 3
            assert not api('agents/moon-test/skins')
            assert api('devices')[0]['agent']=='main'
            page.locator('select').filter(has_text='无设备包').select_option('main')
            page.get_by_text('绑定并完整跟随', exact=True).click()
            page.get_by_role('alertdialog').get_by_text('确定', exact=True).click()
            page.wait_for_function("async () => (await (await fetch('/api/admin/devices/unit71/visual')).json()).mode === 'full'")
            target = api('devices/unit71/visual')
            assert target['role'] == '' and target['agent'] == 'main', target
            print('default role confirmed')
            page.goto(url + '/admin#/sessions/main')
            page.wait_for_selector('figure canvas:visible')
            def pose(name, state, event=None):
                if event: page.evaluate('e => window.live(e)',event)
                page.wait_for_selector('figure canvas[data-activity="'+state+'"]:visible')
                page.wait_for_timeout(540)
                page.locator('figure').screenshot(path=str(out / (name+'.png')))
                print(name, state)
            page.mouse.move(60, 140)
            pose('left','idle')
            page.mouse.move(810,680)
            pose('right','idle')
            page.locator('.composer textarea').focus()
            pose('listening','listen')
            pose('thinking','think',dict(type='start',run=dict(since=100, messages=[],partial=dict(text='',thinking=''),tools=[])))
            pose('working','tool',dict(type='tool',name='test',running=True))
            page.evaluate('() => window.live({type:"tool",name:"test",running:false})')
            pose('reply','speak',dict(type='delta',kind='text',delta='你好'))
            pose('done','idle',dict(type='end'))
            assert not errors, errors
            print('PASS')
            sys.exit(0)
        import hashlib
        def board(path, data=None):
            req = urllib.request.Request(url + path, data=json.dumps(data).encode() if data else None, headers={'Content-Type': 'application/json'})
            return json.load(urllib.request.urlopen(req))
        board('/heartbeat', dict(device_id='unit70', visual=1, visual_seq=0))
        original = api("devices")[0]["role"]
        page.goto(url + '/admin#/sessions/main')
        page.wait_for_selector('figure canvas:visible')
        assert 'Rig2D' in page.locator('figure .engine').inner_text()
        assert not api("agents/main/skins")
        page.goto(url + '/admin#/devices')
        page.get_by_text("只跟随外观", exact=True).click()
        page.wait_for_timeout(700)
        initial = api("devices/unit70/visual")
        print("default", initial["agent"], initial["total"])
        assert initial["total"] and not api("agents/main/skins")
        page.goto(url + '/admin#/sessions/main')
        page.wait_for_selector('figure canvas:visible')
        page.locator('.composer textarea').fill("保留草稿")
        for name in ["动态凛", "动态神乐"]:
            page.locator('.agent-trigger').click()
            page.screenshot(path=str(out / (name+'-drawer.png')))
            page.locator('#agent-drawer').get_by_text(name, exact=True).click()
            page.wait_for_timeout(1500)
            rev = api("agents/main/skins")[0]
            t = api("devices/unit70/visual")
            assert rev["skin"]["name"] == name
            assert t["manifestHash"] == rev["core"]["manifestHash"] and t["total"]
            assert (initial["manifestHash"] == t["manifestHash"]) == (name == "动态神乐")
            body = board("/device/visual/unit70")["body"]
            assert hashlib.sha256(body.encode()).hexdigest() == t["manifestHash"]
            files = json.loads(body)["files"]
            assert len(files) == 11
            assert len({files[k][0] for k in ("idle","blink","half","open")}) == 4
            assert api("devices")[0]["role"] == original
            page.wait_for_selector('figure canvas:visible')
            assert page.locator('.composer textarea').input_value() == "保留草稿"
            page.screenshot(path=str(out / (name+'.png')))
            print(name, rev["version"], t["total"])
        page.goto(url + '/admin#/agents/main')
        page.locator('.atelier > summary').click()
        page.locator('.atelier').get_by_text('动态凛', exact=True).click()
        page.locator('.motion-options > summary').click()
        page.locator('.calibrate summary').click()
        page.locator('img[alt=设备预览]').wait_for()
        assert not errors, errors
        page.goto(url + '/admin#/devices')
        page.get_by_text("解除并恢复原图", exact=True).first.click()

        page.goto(url + '/admin#/agents/moon-test')
        page.locator('.atelier > summary').click()
        page.locator('[aria-label=上传图片]').set_input_files(sample)
        page.wait_for_timeout(1300)
        click = lambda t: page.get_by_text(t, exact=True).first.click(timeout=4500)
        page.locator('.motion-options > summary').click()
        click('自动拆层与绑定')
        page.wait_for_timeout(1000)
        assert 'Rig2D' in page.locator('.atelier .engine').inner_text()
        for k in ['中性', '闭眼', '开口', '左转', '右转', '播放']:
            click(k)
            page.wait_for_timeout(250)
            page.locator('.rig-view').screenshot(path=str(out) + '/' + k + '.png')
        page.locator('.calibrate summary').click()
        click('烘焙设备预览')
        page.wait_for_timeout(1100)
        page.locator('.calibrate details').screenshot(path=str(out) + '/core.png')
        click('应用外观')
        page.wait_for_timeout(600)
        import hashlib

        def device(path, data=None):
            req = urllib.request.Request(url + path, data=json.dumps(data).encode() if data else None, headers={'Content-Type': 'application/json'})
            return json.load(urllib.request.urlopen(req))
        device('/heartbeat', dict(device_id='sim', visual=1, visual_seq=0))
        route = 'devices/sim/visual'
        before = next((x['role'] for x in api('devices') if x['id'] == 'sim'))
        t = api(route, dict(mode='visual', owner='local-smoke-012345', agent='moon-test'))
        assert t['manifestHash'], t
        pkg = device('/device/visual/sim')
        for digest, n, ms in json.loads(pkg['body'])['files'].values():
            b = urllib.request.urlopen(url + '/device/visual/sim/' + digest).read()
            assert len(b) == n and hashlib.sha256(b).hexdigest() == digest
        for state in ['downloading', 'verified', 'active']:
            device('/device/visual/sim', dict(selectionSeq=t['selectionSeq'], manifestHash=t['manifestHash'], state=state))
        assert api(route)['state'] == 'active'
        assert before == next((x['role'] for x in api('devices') if x['id'] == 'sim'))
        print('simulated device', t['total'])
        page.goto(url + '/admin#/sessions/moon-test')
        page.wait_for_selector('figure canvas:visible')
        page.locator('.composer textarea').fill('draft')
        page.wait_for_timeout(350)
        print(page.locator('figure .engine').inner_text())
        page.screenshot(path=str(out) + '/desktop.png')
        page.locator('figure canvas').click(position={'x': 250, 'y': 200})
        for i in range(4):
            page.wait_for_timeout(115)
            page.locator('figure').screenshot(path=str(out) + '/frame%d.png' % i)
        page.set_viewport_size({'width': 850, 'height': 800})
        assert not page.locator('figure').is_visible()
        page.set_viewport_size({'width': 1440, 'height': 900})
        for i in range(int(os.getenv('SWITCHES', '100'))):
            page.locator('.agent-trigger').evaluate('(e)=>e.click()')
            page.locator('#agent-drawer button').filter(has_text='神乐' if i % 2 == 0 else '凛').first.evaluate('(e)=>e.click()')
            page.wait_for_function('n=>document.querySelector(".agent-trigger")?.textContent.includes(n)', arg='神乐' if i % 2 == 0 else '凛')
            if i % 2:
                page.wait_for_selector('figure canvas:visible')
            if i % 20 == 19:
                print('switch', i + 1, page.evaluate('document.querySelectorAll("canvas.rig").length'), page.evaluate('performance.memory.usedJSHeapSize'))
        assert page.locator('.composer textarea').input_value() == 'draft'
        click('隐藏立绘')
        assert page.locator('figure canvas').count() == 0
        click('显示立绘')
        page.wait_for_selector('figure canvas:visible')
        page.locator('figure .engine').click()
        page.wait_for_selector('figure canvas', state='hidden')
        assert not errors, errors
        # Simulate only a model reference. An absent SDK must never be reported as playback.
        page.evaluate("localStorage.removeItem('kg-reduce')")
        saved = api("agents/moon-test/skins")[0]
        skin = saved["skin"]
        skin.pop("rig", None)
        skin.update(motion="cubism", model="a" * 64, portrait="", idle="", scene="")
        page.route("**/api/admin/agents/moon-test/skins", lambda r: r.fulfill(json=[saved]))
        page.route("**/api/admin/appearance/runtime", lambda r: r.abort())
        page.reload()
        page.wait_for_selector("figure .portrait-placeholder")
        page.locator("figure .engine").filter(has_text="未安装").wait_for()
        assert not page.locator("figure canvas").is_visible()
        assert not errors, errors
        print('PASS')
finally:
    p.terminate()
    p.wait(timeout=10)
    temp.cleanup()
