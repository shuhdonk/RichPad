from browser import app

with app() as p:
    q = p.evaluate
    p.locator('#plain-editor').fill('abc\ndef\nghi')
    p.keyboard.press('Control+a')
    q('flush()')
    assert q('storage.tabs[0].selection_v2') == 'abc\ndef\nghi'
    q('pad.surface().setSelectionRange(2,6)')
    p.keyboard.type('x')
    p.keyboard.press('Control+z')
    assert q('[pad.surface().selectionStart,pad.surface().selectionEnd]') == [2,6]
    p.click('#btn-textcolor')
    p.locator('.swatch').nth(2).click()
    assert q('getSelection().toString()') == 'c\nde',q('editor.innerHTML')
    assert 'color:' in q('editor.innerHTML')
    p.click('#btn-newtab')
    p.keyboard.type('other')
    p.locator('.tab').first.click()
    p.keyboard.press('Control+z')
    assert p.locator('#plain-editor').input_value() == 'abc\ndef\nghi'
    p.keyboard.press('Control+y')
    assert q('tabs[0].is_rich && tabs[1].plain === "other"')
    print('Select-all, multiline color, undo/redo across tabs passed')

with app() as p:
    text = 'a  b\nc\nd'
    p.locator('#plain-editor').fill(text)
    p.keyboard.press('Control+a')
    p.click('[data-cmd=removeFormat]')
    assert p.locator('#plain-editor').input_value() == text
    p.click('#btn-hilitecolor'); p.locator('.swatch').nth(2).click()
    assert 'background-color' in p.evaluate('editor.innerHTML')
    p.keyboard.press('Control+z')
    assert p.locator('#plain-editor').is_visible()
    p.keyboard.press('Control+y'); p.keyboard.press('Control+a')
    p.click('[data-cmd=removeFormat]')
    assert p.evaluate('editor.innerText') == text
    print('Clear format and one-step highlight undo passed')

with app() as p:
    p.evaluate('''nextOpen='legacy.html';files[nextOpen]={stamp:'old',text:marker+'<div style="white-space:pre-wrap">one</div>two<div>three</div>'}''')
    p.evaluate('openFile()')
    assert p.evaluate('editor.innerText') == 'one\ntwo\nthree'
    p.click('#btn-newtab'); p.locator('#plain-editor').fill('abc'); p.keyboard.press('Control+a')
    p.click('#btn-hilitecolor'); p.locator('.swatch').nth(2).click()
    before = p.evaluate('editor.innerHTML')
    p.click('#btn-clearcolor'); assert p.evaluate('editor.innerHTML') != before
    p.keyboard.press('Control+z'); assert p.evaluate('editor.innerHTML') == before
    print('Legacy HTML siblings and one-step clear color undo passed')

with app() as p:
    p.evaluate('html=>insertPaste(html,"abc")', '<pre style="color:red">\n\nabc</pre>')
    assert p.evaluate('editor.innerText') == '\n\nabc'
    print('Sanitized rich paste preserves both leading blank lines')
