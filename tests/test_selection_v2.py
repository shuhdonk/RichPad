from browser import app

with app() as p:
    for value, selected, version, expected in [
        ('abc abc', 'abc', 2, [0,0]), ('aaa', 'aa', 2, [0,0]),
        ('abc','abc',1,[0,0]), ('abc','b',2,[1,2]), ('abc','zzz',2,[0,0]),
        ('abc','abc',2,[0,3]), ('a\nb','\nb',2,[1,3]),
        ('a😀b','😀',2,[1,3]), ('x'*10001,'x'*10001,2,[0,0]),
    ]:
        result = p.evaluate('''([plain,selection_v2,selection_version])=>{
          installSession({tabs:[{plain,selection_v2,selection_version,is_rich:false}]});
          let a=pad.surface();return [a.selectionStart,a.selectionEnd];
        }''',[value,selected,version])
        assert result == expected, result
    p.keyboard.press('Control+a')
    p.evaluate('captureEditor()')
    assert p.evaluate('tabs[0].selection_v2') == ''
    print('Selection compatibility and limits passed')

with app() as p:
    q=p.evaluate
    p.locator('#plain-editor').fill('abc abc')
    q('pad.surface().setSelectionRange(4,7,"backward");flush()');q('installSession(storage)')
    assert q('[pad.surface().selectionStart,pad.surface().selectionEnd,pad.surface().selectionDirection]')==[4,7,'backward']
    p.locator('#plain-editor').fill('x'*15000);p.keyboard.press('Control+a');q('flush()');q('installSession(storage)')
    assert q('[pad.surface().selectionStart,pad.surface().selectionEnd]')==[0,15000]
    q('''installSession({tabs:[{...newTabObj(1),is_rich:true,content:'<b>abc</b> <i>abc</i>'}]});getSelection().setBaseAndExtent(editor.lastChild.firstChild,3,editor.firstChild.firstChild,1);flush()''')
    q('installSession(storage)');assert q('getSelection().toString()')=='bc abc'
    assert q('getSelection().anchorOffset')==3
    p.keyboard.press('ArrowRight');q('flush()');q('installSession(storage)');assert q('getSelection().isCollapsed')
    print('Repeated words, long selection, backward rich range and deselection restart passed')

with app() as p:
    q=p.evaluate
    def split():
        q('''installSession({tabs:[{...newTabObj(1),is_rich:true,content:'abc<b>xyz</b><br>def'}]});getSelection().selectAllChildren(editor.querySelector('b'))''')
        p.keyboard.press('Control+b')
    split();q('addTab();switchTab(0)');assert q('getSelection().toString()')=='xyz'
    split();p.keyboard.press('Control+Home');p.keyboard.press('Control+Shift+ArrowDown')
    assert q('getSelection().toString()')=='abcxyz\n'
    q('flush()');q('installSession(storage)');assert q('getSelection().toString()')=='abcxyz\n'
    split();p.keyboard.press('End');q('flush()');q('installSession(storage)')
    assert q('getSelection().isCollapsed && getSelection().anchorOffset===6')
    for rich in [False,True]:
        q('''rich=>{const text='abc\\n'.repeat(500);installSession({font_scale:2,tabs:[{...newTabObj(1),plain:rich?null:text,content:rich?text:'',is_rich:rich}]});pad.surface().scrollTop=3000;addTab();switchTab(0)}''',rich)
        assert q('pad.surface().scrollTop')==3000
        q('flush()');q('editor.style.fontSize="15px";pad.surface().style.fontSize="15px";installSession(storage)')
        assert q('pad.surface().scrollTop')==3000
    print('Merged nodes, selected BR, collapsed caret, 200% scroll and live tabs passed')

with app() as p:
    q=p.evaluate
    p.keyboard.type('abcdef');p.keyboard.press('Control+a')
    p.click('[title="Paragraph"]');p.click('[title="Bulleted list"]')
    p.keyboard.press('Control+Home');p.keyboard.press('Shift+ArrowRight')
    assert q('getSelection().toString()')=='a'
    q('flush()');q('installSession(storage)');assert q('getSelection().toString()')=='a'
    q('addTab();switchTab(0)');assert q('getSelection().toString()')=='a'
    for rich in [False,True]:
        q('''rich=>{const text='abc\\n'.repeat(500);installSession({font_scale:1,tabs:[{...newTabObj(1),plain:rich?null:text,content:rich?text:'',is_rich:rich}]});
        if(rich)getSelection().collapse(editor.firstChild,1600);else pad.surface().setSelectionRange(1600,1600);
        pad.surface().scrollTop=8800;}''',rich)
        p.keyboard.type('Q');q('addTab();changeFont(1);switchTab(0)')
        for key,offset in [(None,1601),('Control+z',1600),('Control+y',1601)]:
            if key:p.keyboard.press(key)
            assert abs(q('pad.surface().scrollTop')-17600)<80
            assert q('tabs[active].is_rich?getSelection().focusOffset:pad.surface().selectionEnd')==offset
            assert q('(tabs[active].is_rich?editor.textContent:pad.surface().value).includes("Q")')==(offset==1601)
    print('Paragraph-list reparenting, inactive zoom and zoomed undo/redo passed')

with app() as p:
    q=p.evaluate
    for empty in [False,True]:
        q('addTab()');p.keyboard.type('abc')
        if not empty:p.keyboard.press('Enter');p.keyboard.type('def')
        p.keyboard.press('Control+a');p.click('[title="Paragraph"]');p.click('[title="Bulleted list"]')
        p.keyboard.press('Control+End');p.keyboard.press('Enter' if empty else 'Home')
        q('addTab();switchTab(tabs.length-2)');q('flush()');q('installSession(storage)')
        p.keyboard.type('Z');assert p.locator('#editor li').all_text_contents()==['abc','Z' if empty else 'Zdef']
    for rich in [False,True]:
        for wrapped in [False,True]:
            q('''([rich,wrapped])=>{const text=(wrapped?'word '.repeat(60)+'\\n':'abc\\n').repeat(200)+'end';installSession({font_scale:1,tabs:[{...newTabObj(1),plain:rich?null:text,content:rich?text:'',is_rich:rich}]})}''',[rich,wrapped])
            p.keyboard.press('Control+End');p.keyboard.type('Q');q('addTab();changeFont(1);switchTab(0)')
            for key,tail in [(None,'endQ'),('Control+z','end'),('Control+y','endQ')]:
                if key:p.keyboard.press(key)
                assert q('t=>(tabs[active].is_rich?editor.textContent:pad.surface().value).endsWith(t)',tail)
                assert q('''()=>{const v=pad.surface();if(v!==editor)return v.selectionStart===v.value.length && v.selectionEnd===v.value.length && v.scrollHeight-v.scrollTop-v.clientHeight<=16;
                    const sel=getSelection(),range=sel.getRangeAt(0), box=range.getBoundingClientRect(), view=v.getBoundingClientRect();
                    const end=document.createRange();end.selectNodeContents(editor);end.setStart(sel.focusNode,sel.focusOffset);
                    return sel.isCollapsed && end.toString()==='' && box.top>=view.top && box.bottom<=view.bottom+1}'''),[rich,wrapped,key]
    print('Second and empty bullet typing, wrapped and unwrapped EOF zoom and undo passed')

with app() as p:
    q=p.evaluate
    for rich in [False,True]:
        for select in [False,True]:
            q('''rich=>{const text='abc\\n'.repeat(500);installSession({font_scale:1,tabs:[{...newTabObj(1),plain:rich?null:text,content:rich?text:'',is_rich:rich}]})}''',rich)
            p.keyboard.press('Control+a' if select else 'Control+Home')
            q('pad.surface().scrollTop=5000;addTab();changeFont(1);switchTab(0)')
            assert abs(q('pad.surface().scrollTop')-10000)<5
        q('''rich=>{const text='word '.repeat(10000)+'end';installSession({font_scale:1,tabs:[{...newTabObj(1),plain:rich?null:text,content:rich?text:'',is_rich:rich}]})}''',rich)
        p.keyboard.press('Control+End');p.keyboard.type('Q');p.keyboard.press('Control+=')
        def eof():
            return q('''()=>{const v=pad.surface();if(v===editor){const s=getSelection(),r=s.getRangeAt(0),b=r.getBoundingClientRect(),box=v.getBoundingClientRect();const rest=document.createRange();rest.selectNodeContents(v);rest.setStart(s.focusNode,s.focusOffset);return s.isCollapsed && !rest.toString() && b.top>=box.top && b.bottom<=box.bottom+1}return v.selectionStart===v.value.length && v.selectionEnd===v.value.length && v.scrollHeight-v.scrollTop-v.clientHeight<=16}''')
        assert eof()
        q('addTab();switchTab(0)')
        for key in [None,'Control+z','Control+y']:
            if key:p.keyboard.press(key)
            assert eof(),[rich,key,q('pad.surface().scrollTop')]
    for promoted in [False,True]:
        q('''promoted=>installSession({font_scale:1,tabs:[{...newTabObj(1),is_rich:!promoted,plain:promoted?'abc\\n'.repeat(500):null,content:promoted?'':'abc<br>'.repeat(500)+'<br>'}]})''',promoted)
        if promoted:p.keyboard.press('Control+a');p.keyboard.press('Control+b')
        p.keyboard.press('Control+End');q('addTab();changeFont(1);switchTab(0)')
        assert q('''()=>{let s=getSelection(),b=s.focusNode.childNodes[s.focusOffset];if(b?.nodeName!=='BR')return false;
          let box=b.getBoundingClientRect(),v=editor.getBoundingClientRect();return box.top>=v.top && box.bottom<=v.bottom+1}'''),promoted
    print('Active zoom, intentional reading scroll, root and promoted blank-line caret passed')

with app() as p:
    q=p.evaluate
    for rich in [False,True]:
        for inactive in [False,True]:
            p.set_viewport_size({'width':1280,'height':720})
            q('''rich=>{const text=Array.from({length:400},(_,i)=>i+' '+'word '.repeat(60)).join('\\n');installSession({font_scale:1,tabs:[{...newTabObj(1),plain:rich?null:text,content:rich?text:'',is_rich:rich}]});pad.surface().scrollTop=pad.surface().scrollHeight/2}''',rich)
            q('addTab();changeFont(.5);switchTab(0)' if inactive else 'changeFont(.5)')
            assert abs(q('pad.surface().scrollTop/pad.surface().scrollHeight')-.5)<.01
        p.keyboard.press('Control+End');q('addTab()');p.set_viewport_size({'width':960,'height':720});q('changeFont(.1);switchTab(0)')
        assert q('pad.surface().scrollHeight-pad.surface().scrollTop-pad.surface().clientHeight')<=16
    q('''installSession({tabs:[{...newTabObj(1),is_rich:true,content:'<pre>'+'a'.repeat(500)+'</pre>'}]})''')
    p.keyboard.press('Control+End');p.keyboard.press('Control+=')
    for step in ['void 0','addTab();switchTab(0)','flush()','installSession(storage)']:
        q(step)
        assert q('''()=>{const box=editor.querySelector('pre').getBoundingClientRect(),s=getSelection(),rect=s.getRangeAt(0).getBoundingClientRect();return s.focusOffset===500 && rect.left>=box.left && rect.left<box.right}''')
    print('Wrapped reading position, resize and horizontal PRE scroll passed')

with app() as p:
    q=p.evaluate
    for rich in [False,True]:
        for old,new,zoom in [((1200,900),(1200,550),0),((1280,520),(960,1000),.1)]:
            p.set_viewport_size(dict(zip(['width','height'],old)))
            q('''rich=>{const text='word '.repeat(10000)+'end';installSession({font_scale:1,tabs:[{...newTabObj(1),plain:rich?null:text,content:rich?text:'',is_rich:rich}]})}''',rich)
            p.keyboard.press('Control+End');q('addTab()');p.set_viewport_size(dict(zip(['width','height'],new)))
            q('delta=>{changeFont(delta);switchTab(0)}',zoom)
            assert q('pad.surface().scrollHeight-pad.surface().clientHeight-pad.surface().scrollTop')<=16,(rich,old,new)
    q('''installSession({tabs:[{...newTabObj(1),is_rich:true,content:'<pre>'+'a'.repeat(1000)+'</pre>'}]})''')
    p.keyboard.press('Control+Home');q('editor.firstChild.scrollLeft=3000;changeFont(.1)')
    assert q('editor.firstChild.scrollLeft')>=3000
    q('addTab()');p.set_viewport_size({'width':1100,'height':700});q('switchTab(0)')
    assert q('editor.firstChild.scrollLeft')>=3000
    for marker in ['<div id="mark"><br></div>','<p id="mark"><br></p>','<br id="mark">']:
        q('''marker=>{installSession({font_scale:1,tabs:[{...newTabObj(1),is_rich:true,content:'<div>'+ 'word '.repeat(10000)+'</div>'+marker+'abc<br>'.repeat(500)}]});editor.scrollTop+=document.getElementById('mark').getBoundingClientRect().top-editor.getBoundingClientRect().top-16;changeFont(.5)}''',marker)
        assert abs(q('document.getElementById("mark").getBoundingClientRect().top-editor.getBoundingClientRect().top')-16)<5,marker
    print('Height-only and combined resize, horizontal reading scroll and uneven blank-line anchors passed')

with app() as p:
    q=p.evaluate
    for mode in ['plain','rich','pre']:
        p.set_viewport_size({'width':1280,'height':720})
        q('''mode=>{const t='word '.repeat(10000)+'\\n'.repeat(11)+'MARK\\n'+'abc\\n'.repeat(500);
          installSession({font_scale:1,tabs:[{...newTabObj(1),is_rich:mode!=='plain',plain:mode==='plain'?t:null,content:mode==='pre'?'<div>'+'word '.repeat(10000)+'</div><pre>'+t+'</pre>':mode==='rich'?t:''}]});
          window.lineY=(at)=>{const v=pad.surface();if(v!==editor){const line=parseFloat(getComputedStyle(v).lineHeight);return v.scrollHeight-16-(501+50011-at)*line-v.scrollTop;}
          const node=editor.querySelector('pre')?.firstChild || editor.firstChild;const r=document.createRange();r.setStart(node,at);r.setEnd(node,at+1);return r.getBoundingClientRect().top-editor.getBoundingClientRect().top};
          pad.surface().scrollTop+=lineY(50011)-60;changeFont(.5)}''',mode)
        assert 30<q('lineY(50011)')<130,(mode,q('lineY(50011)'))
        q('''()=>{const v=pad.surface();if(v===editor)getSelection().collapse(editor.querySelector('pre')?.firstChild||editor.firstChild,50005);else v.setSelectionRange(50005,50005);v.scrollTop+=lineY(50005)-500;}''')
        assert 495<q('lineY(50005)')<505,(mode,q('lineY(50005)'))
        q('addTab()')
        p.set_viewport_size({'width':1280,'height':450});q('switchTab(0)')
        assert q('lineY(50005)>=0 && lineY(50005)<pad.surface().clientHeight'),(mode,q('lineY(50005)'))
    print('Literal newline reading and caret anchors passed for textarea, rich text and PRE')

    for pre in [False,True]:
        p.set_viewport_size({'width':1280,'height':720})
        q('''pre=>{const h='<b>'+'abc\\n'.repeat(200)+'\\n</b>\\n\\nMARK\\n'+'abc\\n'.repeat(500);
          installSession({font_scale:1,tabs:[{...newTabObj(1),is_rich:true,content:pre?'<pre>'+h+'</pre>':h}]});
          window.splitY=()=>{const n=editor.querySelector('b').nextSibling,r=document.createRange();r.setStart(n,0);r.setEnd(n,1);return r.getBoundingClientRect().top-editor.getBoundingClientRect().top};
          getSelection().collapse(editor.querySelector('b').firstChild,801);editor.scrollTop+=splitY()-500}''',pre)
        assert 495<q('splitY()')<505
        q('addTab()');p.set_viewport_size({'width':1280,'height':450});q('switchTab(0)')
        assert q('getSelection().focusOffset===801 && splitY()>=0 && splitY()<editor.clientHeight'),pre
    print('Split-node blank lines and PRE resize preconditions passed')
