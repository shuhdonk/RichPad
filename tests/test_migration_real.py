from browser import app

with app() as p:
    for html, expected in [
        ('one<div>two</div><div>three</div>', 'one\ntwo\nthree'),
        ('a<div><br></div><div>b</div>', 'a\n\nb'),
        ('A<span><br></span>B', 'A\nB'),
        ('<pre>\n  abc\n</pre>', '\n  abc\n'),
        ('<p>one</p><p>two</p>', 'one\ntwo'),
        ('A<br>B', 'A\nB'), ('&lt;div&gt;&amp;', '<div>&'),
    ]:
        actual = p.evaluate('html=>migrateTab({is_rich:false,content:html}).plain', html)
        assert actual == expected, (html,actual)
    p.evaluate("installSession({tabs:[{is_rich:true,content:'<pre>\\n\\nabc</pre>'}]}); addTab(); switchTab(0)")
    assert p.locator('#editor pre').text_content() == '\n\nabc'
    print('Legacy migration and rich PRE switching passed')
