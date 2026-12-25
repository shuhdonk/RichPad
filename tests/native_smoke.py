"""Exercise a debug build with its real Tauri bridge and disposable notes."""
import os, subprocess, tempfile, time, json, socket, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

TARGET = Path(os.environ.get('CARGO_TARGET_DIR', Path(__file__).resolve().parents[1]/'src-tauri'/'target')).resolve()
EXE = TARGET/'debug'/'richpad2.exe'
with tempfile.TemporaryDirectory(dir=EXE.parents[1]) as temp, sync_playwright() as pw:
    root = Path(temp)
    sample = root/'test.txt'
    sample.write_bytes(b'\xef\xbb\xbf\r\none\r\ntwo\r\n')
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
    env = dict(os.environ, RICHPAD_TEST_DIR=temp, WEBVIEW2_USER_DATA_FOLDER=str(root/'webview'),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f'--remote-debugging-port={port}')
    def start(*paths):
        proc = subprocess.Popen([EXE,*paths],env=env)
        try:
            for _ in range(80):
                if proc.poll() is not None: raise RuntimeError('App exited or already running')
                try:
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/json/list',timeout=.5) as r:
                        if json.load(r): break
                except OSError: pass
                time.sleep(.2)
            browser = pw.chromium.connect_over_cdp(f'http://127.0.0.1:{port}')
            p = browser.contexts[0].pages[0]
            p.wait_for_function('typeof ready !== "undefined" && ready',timeout=8000)
            return proc,p
        except Exception:
            if proc.poll() is None: proc.terminate(); proc.wait()
            raise
    def close(proc,p):
        import ctypes as c
        user=c.windll.user32
        @c.WINFUNCTYPE(c.c_bool,c.c_void_p,c.c_void_p)
        def visit(hwnd,_):
            pid=c.c_ulong()
            user.GetWindowThreadProcessId(c.c_void_p(hwnd),c.byref(pid))
            title=c.create_unicode_buffer(512)
            user.GetWindowTextW(c.c_void_p(hwnd),title,512)
            if pid.value==proc.pid and 'RichPad' in title.value and user.IsWindowVisible(c.c_void_p(hwnd)):
                user.PostMessageW(c.c_void_p(hwnd),0x10,0,0)
            return True
        user.EnumWindows(visit,0)
        assert proc.wait(10)==0
    first = root/'first notes Ω.md'
    second = root/'second notes.md'
    first.write_text('# First',encoding='utf8'); second.write_text('# Second',encoding='utf8')
    proc,p = start(first)
    try:
        p.wait_for_function("!busy && tabs[active].plain === '# First'", timeout=8000)
        assert p.locator('#plain-editor').input_value() == '# First'
        p.locator('#plain-editor').fill('unsaved edit')
        assert subprocess.run([EXE,second.name],cwd=root,env=env,timeout=10).returncode==0
        p.wait_for_function("!busy && tabs[active].plain === '# Second'", timeout=8000)
        count = p.evaluate('tabs.length')
        assert subprocess.run([EXE,'.\\'+first.name],cwd=root,env=env,timeout=10).returncode==0
        p.wait_for_function("!busy && tabs[active].plain === 'unsaved edit'", timeout=8000)
        assert p.evaluate('tabs.length') == count
        print('Cold launch, forwarded Markdown, spaces/Unicode and unsaved duplicate passed')
        p.evaluate('path=>switchTab(tabs.findIndex(t=>t.path===path))',str(second))
        assert p.evaluate('tabs[active].path') == str(second)
        close(proc,p)
        first.write_text('changed externally',encoding='utf8')
        proc,p=start(first)
        p.wait_for_function("!busy && tabs[active].plain === 'unsaved edit'",timeout=8000)
        assert p.evaluate('tabs.length') == count
        assert p.evaluate('tabs[active].path') == str(first)
        print('Dirty restored tab preserved on cold launch')
        close(proc,p)
        second.write_text('updated elsewhere', encoding='utf8')
        proc,p=start(second)
        p.wait_for_function("!busy && tabs[active].plain === 'updated elsewhere'", timeout=8000)
        assert p.evaluate('tabs.length') == count
        print('Clean restored tab refreshed on cold launch')
        p.click('#btn-newtab')
        assert subprocess.run([EXE],env=env,timeout=10).returncode==0
        assert proc.poll() is None
        p.evaluate('html=>insertPaste(html,"abc")', '<pre style="color:red">\n\n\nabc</pre>')
        assert p.evaluate('editor.innerText') == '\n\nabc'
        p.evaluate('''async path=>{ const f=await invoke('read_file',{path});
        if(!f.bom)throw 'no BOM'; installSession({tabs:[{...newTabObj(1),path,stamp:f.stamp,bom:true,plain:f.text}]});
        await saveActive(); }''',str(sample))
        assert sample.read_bytes()==b'\xef\xbb\xbf\r\none\r\ntwo\r\n'
        p.keyboard.press('Control+End');p.keyboard.type('added')
        p.keyboard.press('Control+a');p.keyboard.press('Control+b')
        p.click('#btn-save');p.wait_for_function('!busy',timeout=4000)
        assert sample.read_bytes()==b'\xef\xbb\xbf\r\none\r\ntwo\r\nadded'
        p.locator('#editor').focus();p.keyboard.press('Control+End');p.keyboard.press('Enter');p.keyboard.press('Enter');p.keyboard.type('next')
        p.keyboard.press('Shift+Enter')
        assert p.evaluate('tabs[active].dirty')
        p.keyboard.press('Control+s');p.wait_for_function('!busy && !tabs[active].dirty',timeout=4000)
        assert sample.read_bytes()==b'\xef\xbb\xbf\r\none\r\ntwo\r\nadded\r\n\r\nnext\r\n', sample.read_bytes()
        print('Native formatted .txt Save button and Ctrl+S preserved BOM, CRLF and plain text')
        for key in ['Enter','Shift+Enter']:
            p.click('#btn-newtab');p.locator('#plain-editor').fill('abc\ndef')
            p.keyboard.press('Control+a');p.keyboard.press('Control+b');p.keyboard.press('Control+End');p.keyboard.press('Home')
            p.keyboard.press(key);p.keyboard.type('x')
            assert p.evaluate("fileText(tabs[active],'test.md')")=='abc\r\n\r\nxdef'
        p.evaluate('switchTab(0)')
        p.click('#btn-newtab')
        p.evaluate('''insertPaste('<p>Speed 5 <b>Mb</b></p>', 'Speed 5 MB')''')
        assert p.locator('#editor b').inner_text(timeout=2000)=='MB'
        p.evaluate('switchTab(0)')
        sample.write_text('external')
        p.evaluate('saveActive()'); assert sample.read_text()=='external'
        assert 'changed' in p.locator('#status-msg').inner_text()
        sample.unlink()
        p.evaluate('saveActive()');assert 'Save As' in p.locator('#status-msg').inner_text()
        p.click('#btn-newtab')
        p.evaluate('''insertPaste('<div><img alt="Invoice 42"></div>', 'Invoice 42')''')
        assert p.locator('#plain-editor').input_value()=='Invoice 42'
        for html,plain in [('<p>2<math><mo>*</mo></math>3</p>', '2*3'), ('<p><button>-</button> 5</p>', '- 5'),('<b><var>key</var></b>', '**KEY**'),('<ul><li><img alt="-"> 5</li><li>A-B</li></ul>', '- 5\n- A-B'),('<ul><li><map name="m">-</map> 5</li></ul>', '- 5'), ('<ul><li><button>-</button> 5</li></ul>', '- 5'), ('<a href="https://example.org/a">docs</a>', '[docs](https://example.org/A)')]:
            p.keyboard.press('Control+a')
            p.evaluate('([h,t])=>insertPaste(h,t)',[html,plain])
            assert p.locator('#plain-editor').input_value()==plain,plain
        assert p.evaluate('''async()=>pad.fromHTML(await invoke('sanitize_paste',{html:'<address>a</address><address>b</address>'}),true)''')=='a\nb'
        p.click('#btn-newtab');p.locator('#plain-editor').fill('a\nb\nc')
        p.evaluate('pad.surface().setSelectionRange(2,5)');p.click('#btn-textcolor');p.locator('.swatch').nth(2).click()
        assert 'color:' in p.evaluate('editor.innerHTML')
        p.keyboard.press('Control+a')
        assert p.evaluate('getSelection().toString()')=='a\nb\nc'
        p.click('#btn-newtab');p.keyboard.type('final edit')
        p.keyboard.press('Control+Shift+ArrowLeft')
        close(proc,p)
        assert json.loads((root/'session.json').read_bytes())['tabs'][-1]['plain']=='final edit'
        proc,p=start()
        assert p.locator('#plain-editor').input_value()=='final edit'
        assert p.evaluate('[pad.surface().selectionStart,pad.surface().selectionEnd]')==[6,10]
        current = root/'session.json'
        current.write_bytes(b'externally replaced')
        assert p.evaluate('flush().then(()=>false,()=>true)')
        assert current.read_bytes()==b'externally replaced'
        current.unlink()
        p.evaluate('flush()')
        assert json.loads(current.read_bytes())['tabs'][-1]['plain']=='final edit'
        p.evaluate('switchTab(tabs.length-2)')
        assert 'color:' in p.evaluate('editor.innerHTML')
        assert p.evaluate('getSelection().toString()')=='a\nb\nc'
        p.keyboard.press('Control+Home');p.keyboard.press('Shift+ArrowRight')
        close(proc,p)
        proc,p=start()
        assert p.evaluate('getSelection().toString()')=='a'
        close(proc,p)
        proc,p=start()
        p.evaluate('''addTab();fontScale=2;applyFontScale();''')
        p.locator('#plain-editor').fill('abc\n'*500)
        p.evaluate('pad.surface().setSelectionRange(268,271);pad.surface().scrollTop=3000')
        close(proc,p)
        proc,p=start()
        assert p.evaluate('[fontScale,pad.surface().scrollTop,pad.surface().selectionStart,pad.surface().selectionEnd]')==[2,3000,268,271]
        close(proc,p)
        proc,p=start()
        p.wait_for_function('ready && !busy && fontScale===2 && pad.surface().scrollTop===3000')
        p.evaluate('addTab();changeFont(-1);switchTab(tabs.length-2)')
        assert abs(p.evaluate('pad.surface().scrollTop')-1500)<3
        p.click('#btn-newtab');p.keyboard.type('abcdef');p.keyboard.press('Control+a')
        p.click('[title="Paragraph"]');p.click('[title="Bulleted list"]')
        p.keyboard.press('Control+Home');p.keyboard.press('Shift+ArrowRight')
        assert p.evaluate('getSelection().toString()')=='a'
        close(proc,p)
        proc,p=start()
        assert p.evaluate('getSelection().toString()')=='a'
        close(proc,p)
        print('Native inactive zoom and paragraph-list restart passed')
        print('Native restart at 200% restored scroll and repeated text range')
        print('Plain and formatted text selections survived native restart and tab switches')
        print('WebView2 native bridge, second-instance exit, BOM/CRLF, conflicts, color, close and restart passed')
    finally:
        if proc.poll() is None: proc.terminate();proc.wait()
        time.sleep(1)
