from browser import app

with app() as p:
    q = p.evaluate
    for path, text in [('crlf.txt','\r\n a  b\t\r\n'),('mix.txt','a\rb\r\nc\n'),('lf.md','\nx\n')]:
        q('([path,text])=>{files[path]={text,stamp:"original",bom:true}; nextOpen=path}', [path,text])
        q('openFile()'); q('saveActive()')
        assert q('files[nextOpen].text') == '\ufeff'+text
        assert q('calls.at(-1)[1].expected') == 'original'
    q('nextSave="copy.md"'); q('saveAs()')
    assert q('tabs[active].name') == 'copy.md'
    p.keyboard.press('Control+a'); p.keyboard.press('Control+b')
    q('calls.length=0'); q('saveActive()')
    assert q('calls.map(c=>c[0])') == ['write_file']
    assert q('files[nextSave].text') == '\ufeff\nx\n'
    q('nextSave="copy.html"'); q('saveAs()')
    assert 'RichPad2' in q('files[nextSave].text')
    q('window.delay=true;void saveActive()'); p.wait_for_function('!!window.complete')
    p.keyboard.type('x'); q('complete()'); p.wait_for_function('!busy')
    assert q('tabs[active].dirty')
    q('fail=true');q('closeHandler({preventDefault(){}})')
    assert q('!window.destroyed && !document.body.inert')
    q('fail=false');q('closeHandler({preventDefault(){}})')
    assert q('window.destroyed && storage.tabs[active].content.includes("x")')
    print('File round trips, protected formats, concurrent save and guarded close passed')

with app() as p:
    for fail in (False,True):
        p.evaluate('''async failSave=>{
            fail=failSave;
            const path=fail?'close-failure.md':'closing.md';
            files[path]={stamp:path,text:path};
            const close=closeHandler({preventDefault(){}});
            window.queue=[path];requestLaunchFiles();await close;
        }''',fail)
        p.wait_for_function('!busy && !closing')
        assert p.evaluate('!window.destroyed && !document.body.inert')
        assert p.locator('#plain-editor').input_value()==('close-failure.md' if fail else 'closing.md')
    print('Open during successful and failed final save passed')

with app() as p:
    for left,right,expected in [(r'C:\notes\..\..\a.md','C:/a.md',True),
                                ('C:/../a.md','D:/../a.md',False),
                                ('//host/share/../../a.md','//host/share/a.md',True)]:
        assert p.evaluate('([a,b])=>samePath(a,b)',[left,right]) == expected
    for a,b in [(r'\\?\C:\notes\a.md',r'C:\notes\a.md'),
                (r'\\?\UNC\host\share\notes.md',r'\\host\share\notes.md')]:
        assert p.evaluate('([a,b])=>samePath(a,b)',[a,b])
    print('Windows drive and UNC path boundaries passed')

with app() as p:
    q = p.evaluate
    q('saveActive()')
    assert q('calls.at(-1)[1].defaultName') == 'Untitled.txt'
    q('files["notes.txt"]={text:"one",stamp:"v1"};nextOpen="notes.txt";openFile()')
    p.keyboard.press('Control+End')
    p.evaluate('''()=>{const data=new DataTransfer();data.setData('text/plain',' more');data.setData('text/html','<b> more</b>');pad.surface().dispatchEvent(new ClipboardEvent('paste',{clipboardData:data}))}''')
    assert not q('tabs[active].is_rich')
    p.keyboard.press('Control+a');p.keyboard.press('Control+b')
    q('calls.length=0');p.click('#btn-save');p.keyboard.press('Control+s')
    assert q('calls.filter(c=>c[0]==="write_file").length') == 2
    assert not q('calls.some(c=>c[0]==="save_file_dialog")')
    assert q('files[nextOpen].text') == 'one more'
    q('saveAs()');assert q('calls.at(-1)[1].defaultName') == 'notes.txt'
    print('New file, plain paste, formatted TXT in-place Save and explicit Save As passed')

with app() as p:
    q=p.evaluate
    q('files["a.txt"]={text:"abc\\ndef",stamp:"v"};nextOpen="a.txt";openFile()')
    p.keyboard.press('Control+a');p.keyboard.press('Control+b');p.keyboard.press('Control+End')
    p.keyboard.press('Enter');q('saveActive()');assert q('files[nextOpen].text')=='abc\ndef\n'
    p.keyboard.press('Enter');p.keyboard.type('x');q('saveActive()')
    assert q('files[nextOpen].text')=='abc\ndef\n\nx'
    assert q('pad.fromHTML("<table><tr><th>A</th><th>B</th></tr><tr><td>C</td><td>D</td></tr></table>")')=='A\tB\nC\tD'
    q('''Object.defineProperty(navigator,'clipboard',{value:{read:async()=>[{types:['text/plain','text/html'],getType:async t=>new Blob([t==='text/plain'?'A\\tB':'<b>AB</b>'])}]}})''')
    q('files["b.md"]={text:"",stamp:"x"};nextOpen="b.md";openFile()')
    p.click('#btn-paste');p.wait_for_function('tabs[active].plain==="A\\tB"');assert not q('tabs[active].is_rich')
    q('files["b.md"]={text:"A\\r\\nB",stamp:"y",bom:true};installSession({tabs:[{...newTabObj(1),path:"b.md",plain:"A\\nB",eol:"\\n"}]});calls.length=0;saveActive()')
    assert q('files[nextOpen].text')=='\ufeffA\r\nB' and not q('calls.some(c=>c[0]==="confirm_dialog")')
    print('Formatted blank lines, table separators, toolbar paste and legacy CRLF passed')

with app() as p:
    q=p.evaluate
    q('files["c.txt"]={text:"abc",stamp:"v"};nextOpen="c.txt";openFile()')
    p.keyboard.press('Control+End');q('t=>insertPaste("",t)','10\u00a0km');q('saveActive()')
    assert q('files[nextOpen].text')=='abc10\u00a0km'
    p.keyboard.press('Control+a');p.keyboard.press('Control+b');p.keyboard.press('Control+End')
    p.keyboard.press('Shift+Enter');q('saveActive()')
    assert q('files[nextOpen].text')=='abc10\u00a0km\r\n',q('editor.innerHTML')
    p.keyboard.type('x');q('saveActive()');assert q('files[nextOpen].text')=='abc10\u00a0km\r\nx'
    q('files["d.md"]={text:"",stamp:"v"};nextOpen="d.md";openFile()')
    q('html=>insertPaste(html,"")','<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n<p>x</p>\n<p>y</p>')
    assert q('tabs[active].plain')=='a\nb\nx\ny'
    print('Literal NBSP, Shift+Enter and HTML-only paste passed')

with app() as p:
    q=p.evaluate
    for key in ['Enter','Shift+Enter']:
        for text,expected in [('abc\ndef','abc\n\nxdef'), ('abc\n','abc\n\nx')]:
            q('addTab()');p.locator('#plain-editor').fill(text)
            p.keyboard.press('Control+a');p.keyboard.press('Control+b');p.keyboard.press('Control+End')
            if text.endswith('def'):p.keyboard.press('Home')
            p.keyboard.press(key);p.keyboard.type('x')
            q('nextSave="lines"+tabs.length+".txt";saveAs()')
            assert q('files[nextSave].text')==expected.replace('\n','\r\n'),q('[editor.innerHTML,files[nextSave].text]')
    q('addTab()');p.keyboard.type('abc');p.keyboard.press('Control+a');p.keyboard.press('Control+b')
    p.keyboard.press('Control+End');p.keyboard.press('Shift+Enter');q('nextSave="new.txt";saveAs()')
    assert q('files[nextSave].text')=='abc\r\n'
    for html,expected in [('<ul>\n<li>a\n<ul>\n<li>b</li>\n</ul>\n</li>\n</ul>','a\nb'),
        ('<div style="white-space:pre-wrap"><div>A</div>   <div>B</div></div>','A\n   \nB'),
        ('<p>a</p>\u3000<p>b</p>', 'a\n\u3000\nb'), ('<p>a</p>&nbsp;<p>b</p>','a\n\xa0\nb'),
        ('<div>\n  <span>a</span>\n  <span>b</span>\n</div>','a b')]:
        assert q('html=>pad.fromHTML(html,false,true)',html)==expected,html
    print('Enter, Shift+Enter, first Save As and HTML whitespace cases passed')

with app() as p:
    q=p.evaluate
    for html,expected in [('<b>Hello </b><i>world</i>','Hello world'),('<span>a</span><span> b</span>','a b'),('<p>one<br>\ntwo</p>','one\ntwo')]:
        assert q('h=>pad.fromHTML(h,false,true)',html)==expected
    assert q('h=>pad.fromHTML(h,true)','<table>\n<tr><td>A</td></tr>\n<tr><td>B</td></tr>\n</table>')=='A\nB'
    for key in ['Enter','Shift+Enter']:
        q('addTab()');p.locator('#plain-editor').fill('a\nb\nc\nd');p.keyboard.press('Control+a');p.keyboard.press('Control+b')
        for letter in ['b','c']:
            q('''letter=>{let w=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);while(w.nextNode()){let i=w.currentNode.data.indexOf(letter);if(i>=0){getSelection().collapse(w.currentNode,i);return}}}''',letter)
            p.keyboard.press(key)
        assert q('fileText(tabs[active],"n.txt")')=='a\r\n\r\nb\r\n\r\nc\r\nd',q('editor.innerHTML')
    for path in ['notes.html',None]:
        q('path=>installSession({tabs:[{...newTabObj(1),path,is_rich:true,content:"<ul><li>one</li></ul>"}]})',path)
        p.keyboard.press('Control+End');p.keyboard.press('Shift+Enter');p.keyboard.type('two')
        assert p.locator('#editor li').count()==1 and 'two' in p.locator('#editor li').inner_text()
    print('Repeated line splits, table indentation, inline spacing and list soft breaks passed')

with app() as p:
    q=p.evaluate
    for html,expected in [('<b>Hello </b><i> world</i>','Hello world'),('<p><span> a</span></p>','a'),('<p><b>a </b></p><p>b</p>','a\nb')]:
        assert q('h=>pad.fromHTML(h,false,true)',html)==expected
    assert q('h=>pad.fromHTML(h,true)','<div>one<br><br></div><div>two</div>')=='one\n\ntwo'
    q('files["r.txt"]={text:"a\\r\\nb\\r\\nc",stamp:"v"};nextOpen="r.txt";openFile()')
    for key in ['Control+a','Control+b','Control+Home','ArrowRight','ArrowRight','Enter','Backspace']:p.keyboard.press(key)
    q('saveActive()');assert q('files[nextOpen].text')=='a\r\nb\r\nc',q('editor.innerHTML')
    q('installSession({tabs:[{...newTabObj(1),path:"n.txt",stamp:"v",is_rich:true,content:"<ul><li>one</li></ul>"}]})')
    p.keyboard.press('Control+End');p.keyboard.press('Shift+Enter');q('saveActive()')
    assert q('files["n.txt"].text')=='one\r\n'
    print('Inline clipboard layout, Enter/Backspace, explicit breaks and immediate list save passed')

with app() as p:
    q=p.evaluate
    for html,expected in [('<dl><dt>Term</dt><dd>Def</dd></dl>','Term\nDef'),('a<hr>b','a\nb'),
        ('<center>a</center><center>b</center>','a\nb'),('<a><div>x</div></a><a><div>y</div></a>','x\ny'),
        ('<li>one\n\n</li><li>two</li>','one\n\ntwo'),('<h1>T\n\n</h1><p>x</p>','T\n\nx'),
        ('<p>one<br></p><p>two</p>','one\ntwo'),('<pre>one\n\n</pre>','one\n')]:
        assert q('h=>pad.fromHTML(h,true)',html)==expected,html
    p.locator('#plain-editor').fill('abc\n')
    for key in ['Control+a','Control+b','Control+End','Backspace']:p.keyboard.press(key)
    assert q('fileText(tabs[active],"a.txt")')=='abc'
    q('addTab()');q('insertPaste("<div></div>","Invoice 42")')
    assert p.locator('#plain-editor').input_value()=='Invoice 42'
    q('''files['mixed.md']={text:'a\\r\\nb\\nc\\n',stamp:'m'};nextOpen='mixed.md';openFile()''')
    p.keyboard.press('Control+Home');p.keyboard.press('Enter');q('saveActive()')
    assert q('files[nextOpen].text')=='\r\na\r\nb\nc\n'
    p.keyboard.press('Backspace');q('saveActive()');assert q('files[nextOpen].text')=='a\r\nb\nc\n'
    q('''installSession({tabs:[{...newTabObj(1),is_rich:true,content:'<span style="color:red;background-color:yellow;font-weight:bold">abcdef</span>'}]});getSelection().setBaseAndExtent(editor.firstChild.firstChild,1,editor.firstChild.firstChild,4)''')
    p.click('#btn-clearcolor')
    assert q('''()=>{const middle=editor.children[1];return middle.textContent==='bcd' && !middle.outerHTML.includes('color') && getComputedStyle(middle).fontWeight==='700' && editor.firstChild.style.color==='red'}'''),q('editor.innerHTML')
    print('Rich export, caret deletion, fallback paste, mixed endings and partial Clear Color passed')

with app() as p:
    q=p.evaluate
    assert q('''alignEndings('A\\r\\nb\\nc\\n\\r\\nd\\n','\\nA\\nb\\nc\\n\\nD2\\n','WLLWL')''') == 'WWLLWL'
    q('files["a.txt"]={text:"A\\rB\\r\\n\\nC",stamp:"v"};nextOpen="a.txt";openFile()')
    p.locator('#plain-editor').fill('A\n\nC');q('saveActive()')
    assert q('files[nextOpen].text')=='A\r\r\nC'
    q('files["b.txt"]={text:"abc\\n",stamp:"v"};nextOpen="b.txt";openFile()')
    q('nextSave="b.html";saveAs()');q('installSession({tabs:[]});nextOpen="b.html";openFile()')
    q('nextSave="back.txt";saveAs()');assert q('files[nextSave].text.replace(/\\r\\n/g,"\\n")')=='abc\n'
    assert q('pad.fromHTML("<table><tr><td>A</td><td>B</td></tr><tr><td></td><td>D</td></tr></table><div>x</div>",true)')=='A\tB\n\tD\nx'
    q('addTab()');q('insertPaste("<div>Amount: </div>","Amount: 42")');assert p.locator('#plain-editor').input_value()=='Amount: 42'
    for html in ['<div style="background-color:yellow;color:red">abcdef</div>', '<mark>abcdef</mark>', '<font color="#000000">abcdef</font>']:
        q('h=>{installSession({tabs:[{...newTabObj(1),is_rich:true,content:h}]});getSelection().setBaseAndExtent(editor.firstChild.firstChild,1,editor.firstChild.firstChild,4)}',html)
        p.click('#btn-clearcolor')
        assert q('''()=>{const w=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);while(w.nextNode()){if(w.currentNode.data==='bcd'){let el=w.currentNode.parentElement;if(getComputedStyle(el).color!==getComputedStyle(editor).color)return false;while(el!==editor){if(getComputedStyle(el).backgroundColor!=='rgba(0, 0, 0, 0)')return false;el=el.parentElement}return true}}return false}'''),q('editor.innerHTML')
    print('Mixed edits, CR/LF collision, HTML round trip, empty cells, partial fallback and ancestor colours passed')

with app() as p:
    q=p.evaluate
    for space in [' ','\n','\t']:
        assert q('h=>pad.fromHTML(h,true)',f'<table><tr><td>A</td><td>B</td></tr><tr><td>{space}</td><td>D</td></tr></table>')=='A\tB\n\tD'
    for html,text in [('<b>bold</b>','**bold**'),('<ul><li>one</li></ul>','• one'),('<b>hello</b>','HELLO'),('<ol><li>one</li><li>two</li></ol>','1. one\n2. two')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich'),html
        if html.startswith('<ol>'):
            assert p.locator('#editor ol li').all_text_contents()==['one','two']
        elif html.startswith('<ul>'):
            assert p.locator('#editor ul li').all_text_contents()==['one']
        else:
            assert p.locator('#editor b').all_text_contents()==[text if text.isupper() else html[3:-4]]
    for html,text in [('<div>1234</div>','12\t34'),('<div>FirstLast</div>','First Last')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert p.locator('#plain-editor').input_value()==text
    def rich(html):
        q('h=>installSession({tabs:[{...newTabObj(1),is_rich:true,content:h}]})',html)
    rich('<mark><b>ab</b><i>cd</i></mark>')
    q('getSelection().selectAllChildren(editor.firstChild)');p.click('#btn-clearcolor')
    assert q('getSelection().toString()')=='abcd' and 'background-color' not in q('editor.innerHTML'),q('editor.innerHTML')
    rich('<table style="background-color:yellow">\n<tbody>\n<tr>\n<td>aaa</td>\n<td>bbb</td>\n</tr>\n</tbody>\n</table>')
    q('getSelection().selectAllChildren(editor.querySelector("td"))');p.click('#btn-clearcolor')
    assert q('pad.fromHTML(editor.innerHTML,true)')=='aaa\tbbb',q('editor.innerHTML')
    rich('<div style="background-color:yellow"><span style="background-color:transparent">abcdef</span> xyz</div>')
    q('getSelection().setBaseAndExtent(editor.firstChild.lastChild,1,editor.firstChild.lastChild,4)');p.click('#btn-clearcolor')
    assert q('editor.innerHTML.includes("yellow;\\\">abcdef")'),q('editor.innerHTML')
    q('window.alerts=[];window.alert=s=>alerts.push(s);window.saveWarning="retained";window.sessionWarning="backup";nextSave="note.html";saveAs()')
    q('flush()');q('flush()')
    assert q('alerts.length===1 && alerts[0]==="retained" && !tabs[active].dirty && tabs[active].stamp==="saved" && statusMsg.title==="backup"')
    print('Whitespace cells, decorated paste, separators, table and mark selection, warning receipts passed')

with app() as p:
    q=p.evaluate
    for html,text in [('<b>AB</b>','A_B'),('<p>2<math><mo>*</mo></math>3</p>','2*3'),('<p><button>-</button> 5</p>','- 5')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert p.locator('#plain-editor').input_value()==text
    for html,text,selector,value in [('<b>foo_bar</b>','**foo_bar**','b','foo_bar'),('<ul><li><b>foo_bar</b></li><li>x</li></ul>','- foo_bar\n- x','ul li b','foo_bar'),('<ul><li>2 * 3</li></ul>','- 2 * 3','ul li','2 * 3'),('<ol type=a><li>one</li><li>two</li></ol>','a. one\nb. two','ol li','one'),('<b>See</b> <a href="https://b.c">docs</a>','See [docs](https://b.c)','a','docs'),('<b>Mail</b> <a href="mailto:a@b.c">Bob</a>','Mail Bob <mailto:a@b.c>','a','Bob')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich'),html
        assert p.locator('#editor '+selector).first.text_content(timeout=1500)==value,q('editor.innerHTML')
    for color in ['#ffffff00','rgba(255,0,0,0)']:
        q('c=>installSession({tabs:[{...newTabObj(1),is_rich:true,content:\x60<div style="background-color:yellow"><span style="background-color:\x24{c}">abcdef</span> xyz</div>\x60}]})',color)
        q('getSelection().setBaseAndExtent(editor.firstChild.lastChild,1,editor.firstChild.lastChild,4)');p.click('#btn-clearcolor')
        assert q('editor.innerHTML.includes("yellow;\\\">abcdef")'),q('editor.innerHTML')
    q('window.alerts=[];window.alert=s=>alerts.push([s,!!window.destroyed]);window.sessionWarning="recovery path";closeHandler({preventDefault(){}})')
    assert q('calls.at(-2)[0]==="confirm_dialog" && calls.at(-2)[1].message.includes("recovery path") && window.destroyed')
    print('Operator preservation, actual rich paste content, transparent colours and close warning passed')

with app() as p:
    q=p.evaluate
    for html,text in [('<ul><li>Balance</li></ul><p>5</p>','- Balance\n- 5'),('<b>Cost</b> <span>foo</span>','Cost _foo_'),('<b>See</b> <a href="guide.md">docs</a>','See [docs](guide.md)')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert p.locator('#plain-editor').input_value()==text,html
    for html,text,selector,expected in [
        ('<ul><li>Balance</li></ul><p>- 5</p>','- Balance\n- 5','li',['Balance']),
        ('<b>x</b> __init__','**x** __init__','b',['x']),
        ('<p>Run <code>npm i</code>.</p>','Run \x60npm i\x60.','code',['npm i']),
        ('<p><del>old</del>, new</p>','~~old~~, new','del',['old']),
        ('<p><strong>a <em>b</em> c</strong></p>','**a *b* c**','strong em',['b']),
        ('<strong><em>hi</em></strong> x','***hi*** x','strong em',['hi']),
        ('<pre><code>let a=1</code></pre>','\x60\x60\x60\nlet a=1\n\x60\x60\x60','code',['let a=1']),
        ('<ol type="i"><li>one</li><li>two</li></ol>','i. one\nii. two','ol[type=i] li',['one','two']),
        ('<ol start="4"><li>one</li><li value="8">two</li></ol>','4. one\n8. two','ol[start="4"] li',['one','two']),
        ('<b>See</b> <a href="https://b.c">docs</a>','See [docs](https://b.c)','a[href="https://b.c"]',['docs'])]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich'),html
        assert p.locator('#editor '+selector).all_text_contents()==expected,q('editor.innerHTML')
        if '- 5' in text: assert '- 5' in q('editor.innerText')
        if '__init__' in text: assert '__init__' in q('editor.innerText')
        if '8. two' in text: assert q('editor.querySelectorAll("li")[1].value')==8
    q('window.sessionWarnings=["recovery X",null];window.allowConfirm=false;flush();closeHandler({preventDefault(){}})')
    assert q('!window.destroyed && !closing && calls.at(-1)[1].message.includes("recovery X")')
    q('window.allowConfirm=true;closeHandler({preventDefault(){}})');assert q('window.destroyed')
    print('Mixed signed values, scoped formatting, sanitized URLs, list labels and pending close warnings passed')

with app() as p:
    q=p.evaluate
    for html,text in [('<ul><li><button>-</button> 5</li></ul>','- 5'),('<a href="https://example.org/a">docs</a>','[docs](https://example.org/A)')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert p.locator('#plain-editor').input_value()==text
    for html,text,selector in [('<p><b>Note: </b>text</p>','**Note:** text','b'),('<p>foo<b> bar</b></p>','foo **bar**','b'),
        ('<span style="font-weight:700">Cost</span>','**Cost**','span[style]'),('<b>x</b> <strong>__init__</strong>','**x** __init__','strong'),
        ('<section><b>A</b></section><section>B</section>','**A**\nB','b'),('<blockquote>a<br>b</blockquote>','> a\n> b','blockquote'),
        ('<ol><li>one</li><li>two</li></ol>','1. one\n1. two','ol li'),('<a href="https://b.c"><b>d</b></a>','**[d](https://b.c)**','a[href="https://b.c"] b'),
        ('<pre><code>let a=1</code></pre>','\x60\x60\x60js\nlet a=1\n\x60\x60\x60','code')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich'),html
        assert p.locator('#editor '+selector).count(),q('editor.innerHTML')
        assert q('editor.textContent')==q('h=>{const t=document.createElement("template");t.innerHTML=h;return t.content.textContent}',html),q('editor.innerHTML')
    q('for(let i=0;i<50;i++)reportRecovery("Saved; previous copy retained " + i,true);window.allowConfirm=false;void 0')
    q('closeHandler({preventDefault(){}})');assert q('calls.at(-1)[1].message.includes("47 additional") && !window.destroyed')
    print('Dropped signs, URL case, rich variants, adjacent blocks and bounded recovery summary passed')

with app() as p:
    q=p.evaluate
    for html,text in [('<p>12</p><p>34</p>','1234'),('<b>1</b><br>2','12'),('<b>foo</b> bar','foobar'),
        ('<ul><li><map name="m">-</map> 5</li></ul>','- 5'),('<b>https://example.org/a</b>','https://example.org/A')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert p.locator('#plain-editor').input_value()==text,html
    for html,text,sel in [('<b>Title</b><img alt="">','**Title**','b'),('<ul><li><b>Sale</b></li></ul>','- SALE','li b'),
        ('<p><b>Sale</b></p><p><a href="https://b.c">docs</a></p>','SALE\n\ndocs','a[href="https://b.c"]'),
        ('<b>x</b> <strong><span>__init__</span></strong>','**x** __init__','strong'),
        ('<a href="https://b.c"><i>d</i></a>','*[d](https://b.c)*','a[href="https://b.c"] i'),
        ('<blockquote>a<br><br>b</blockquote>','> a\n>\n> b','blockquote'),
        ('<ul><li><b>Foo</b><a href="https://b.c">[1]</a></li></ul>','- Foo[1]','a[href="https://b.c"]')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich'),html
        assert p.locator('#editor '+sel).count(),q('editor.innerHTML')
    q('window.allowConfirm=false;reportRecovery("a".repeat(99)+"😀"+"b".repeat(240),true);closeHandler({preventDefault(){}})')
    assert q('calls.at(-1)[1].message.isWellFormed()')
    print('Required separators, map sign, icons, mixed case, links, nested identifiers and Unicode warnings passed')

with app() as p:
    q=p.evaluate
    for html,text in [('<blockquote>5</blockquote>','> > 5'),('<code>myVar</code>','\x60MYVAR\x60'),('<b>x</b> <a href="https://b.c">/Api/Key</a>','**x** /Api/KEY'),('<b>localhost:80/a</b>','localhost:80/A')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert p.locator('#plain-editor').input_value()==text,html
    for html,text,selector in [('<blockquote>&gt; 5</blockquote>','> > 5','blockquote'),('<b>Title</b><img alt="Logo">','**Title**','b'),
        ('<p><b>Sale</b></p><p><a href="https://b.c">docs</a></p>','SALE\n\n[docs](https://b.c)','a[href="https://b.c"]'),
        ('<ul><li>foo<b><span> bar</span></b></li></ul>','- foo **bar**','li b'),('<b>x</b> <a href="https://b.c">[[ref]]</a>','**x** [[ref]]','a[href="https://b.c"]'),
        ('<a href="https://b.c"><h3>Title</h3></a>','[Title](https://b.c)','a[href="https://b.c"]'),('<a href="https://b.c">\n <span>docs</span>\n</a>','[docs](https://b.c)','a[href="https://b.c"]'),('<b>\n<span>x</span></b> y','**x** y','b')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich'),html
        assert p.locator('#editor '+selector).count(),q('editor.innerHTML')
    assert q('shortWarning("😀".repeat(170))')=='😀'*170
    print('Scoped case, nested whitespace, wiki labels, quotes, card links and Unicode lengths passed')

with app() as p:
    q=p.evaluate
    for html,text in [('<blockquote>One<br>Two</blockquote>','> One > Two'),
        ('<a href="https://b.c"><b>[[ref]]</b></a>','**[[ref]]'),('<ul><li><img alt="-"> 5</li><li>A-B</li></ul>','- 5\n- A-B')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert p.locator('#plain-editor').input_value()==text,html
    for html,text,selector in [('<blockquote><p>One</p><p>Two</p></blockquote>','> One\n>\n> Two','blockquote'),
        ('<blockquote><blockquote>a<br><br>b</blockquote></blockquote>','> > a\n> >\n> > b','blockquote blockquote'),
        ('<blockquote><p>a</p><ul><li>b</li></ul></blockquote>','> a\n>\n> - b','blockquote li'),
        ('<a href="https://b.c"><b>[[ref]]</b></a>','**[[ref]]**','a[href="https://b.c"] b'),
        ('<b>Sale now</b>','SALE NOW','b'),('<b>On</b> sale','ON sale','b'),('<b>Sale!</b> now','SALE! now','b')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich'),html
        assert p.locator('#editor '+selector).count(),q('editor.innerHTML')
    print('Path segments, literal signs, nested quote rows, paired links and heading case passed')
    print('Repeated word matcher (nodes, ms):',q('''()=>[1000,2000,4000,8000,16000].map(n=>{
        const html='<p>'+'sale<br>'.repeat(n)+'</p>',text='SALE '.repeat(n).trim();
        const start=performance.now();for(let i=0;i<3;i++) if(!matchesRichClipboard(html,text,s=>s.trim()))throw Error('mismatch');
        return [n,Math.round((performance.now()-start)/3)]})'''))

with app() as p:
    q=p.evaluate
    for html,text,expected in [('<p>8 <b>b</b></p>','8 B','8 B'),('<p>tar -<b>x</b> file</p>','tar -X file','tar -X file'),('<p>Speed 5 <b>Mb</b></p>','Speed 5 MB','Speed 5 MB'),('<p>/Api/<b>key</b></p>','/Api/**KEY**','/Api/KEY'),('<p>/Api/<b>key</b></p>','/Api/KEY','/Api/KEY'),('<p>$<b>key</b></p>','$KEY','$KEY'),('<b>Note</b>: read','NOTE: read','NOTE: read'),('<h1>Sale ends today.</h1>','SALE ENDS TODAY.','SALE ENDS TODAY.'),('<b>Catalog</b><img alt="Cat">','**Catalog**','Catalog'),('<img alt="Acme"><b>Acme</b> news','**Acme** news','Acme news')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich && editor.textContent')==expected,(html,q('editor.innerHTML'))
    for html,text in [('<blockquote><blockquote>a<br>b</blockquote></blockquote>','>> a\n>> b'),('<blockquote><p>One\nTwo</p></blockquote>','> One\n> Two'),('<ul><li><blockquote>quoted</blockquote></li></ul>','- > quoted')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich && !editor.hidden'),html
        assert p.locator('#editor blockquote').count()==html.count('<blockquote>'),html
        assert q('editor.innerText.trim()')=={'>> a\n>> b':'a\nb','> One\n> Two':'One\nTwo','- > quoted':'quoted'}[text]
    q('addTab()');q('insertPaste("<blockquote><p>10</p><p>5</p></blockquote>","10\\n>\\n5")');assert p.locator('#plain-editor').input_value()=='10\n>\n5'
    print('Exact clipboard case, signed comparisons, compact and inline quotes, repeated logo text passed')

with app() as p:
    q=p.evaluate
    for text in ['10\n>5','10\n> 5']:
        q('addTab()');q('s=>insertPaste("<blockquote><p>10</p><p>5</p></blockquote>",s)',text)
        assert p.locator('#plain-editor').input_value()==text
    for html,text,expected in [('<ul><li>5 mW</li></ul>','- 5 MW','5 MW'),('<b>Key</b>','KEY','KEY'),('<b>5 Mb</b>','**5 MB**','5 MB'),('<h1>Sale 50% off</h1>','# SALE 50% OFF','SALE 50% OFF'),('<b>Acme2</b><img alt="Acme2">','**Acme2**','Acme2'),('<b>sale</b><pre>\n\nabc</pre>','SALE\n\nabc','SALE\n\nabc'),('<blockquote><p><b>A</b></p><p>&gt;5</p></blockquote>','**A**\n>5','A>5')]:
        q('addTab()');q('([h,t])=>insertPaste(h,t)',[html,text]);assert q('tabs[active].is_rich && editor.textContent')==expected,(html,q('editor.innerHTML'))
    print('Comparison signs, styled units, Unicode normalization, numbered logos and PRE case preservation passed')
