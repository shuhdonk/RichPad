from pathlib import Path
from playwright.sync_api import sync_playwright
from contextlib import contextmanager

ROOT = Path(__file__).resolve().parents[1]
MOCK = '''
window.calls=[]; window.storage={tabs:[]}; window.files={}; window.fail=false;
window.__TAURI__={event:{listen:async()=>{}},window:{getCurrentWindow:()=>({
 onCloseRequested: async cb => {window.closeHandler=cb;return ()=>{}},
 destroy:async()=>{window.destroyed=true}
})},core:{invoke:async(name,args={})=>{
 calls.push([name, args]);
 switch(name){
 case 'finish_close':if(!window.queue?.length)window.destroyed=true;return (window.queue||[]).splice(0);
 case 'take_launch_files':return (window.queue || []).splice(0);
 case 'load_session':return structuredClone(storage);
 case 'save_session':if(fail) throw 'disk full'; storage=args.session; return window.sessionWarnings ? window.sessionWarnings.shift() : window.sessionWarning;
 case 'confirm_dialog':return window.allowConfirm ?? true;
 case 'open_file_dialog':return window.nextOpen;
 case 'save_file_dialog':return window.nextSave ? {path:nextSave,expected:files[nextSave]?.stamp || null} : null;
 case 'read_file':return files[args.path];
 case 'sanitize_paste':{
   const t=document.createElement('template');t.innerHTML=args.html;
   const dropped=t.content.querySelectorAll('math,button,select,textarea,img,map,svg');
   for(const a of t.content.querySelectorAll('a[href]')) if(!/^(https?:|mailto:)/i.test(a.getAttribute('href')))a.removeAttribute('href');
   if(!dropped.length && !t.content.querySelector('a'))return args.html;
   dropped.forEach(el=>el.remove());return t.innerHTML;
 }
 case 'write_file':if(window.delay)await new Promise(r=>window.complete=r);
 files[args.path]={text:args.contents,stamp:'saved'};return {stamp:'saved',warning:window.saveWarning};
 default:throw name;
 }
}}};'''

@contextmanager
def app(initial=None):
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        p = browser.new_page()
        errors = []
        p.on('pageerror', lambda e: errors.append(str(e)))
        p.add_init_script(MOCK + (initial or ''))
        p.goto((ROOT/'src/index.html').as_uri())
        try:
            p.wait_for_function('window.pad && !document.body.inert && document.querySelector(".tab")',timeout=2500)
        except Exception:
            print(errors, p.locator('#status-msg').inner_text())
            raise
        yield p
        assert not errors, errors
        browser.close()
