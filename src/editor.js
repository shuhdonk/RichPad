// Classic script, loaded before main.js. Rich HTML is sanitized by the caller.
(() => {
  "use strict";

  const rich = document.getElementById("editor");
  const plain = document.createElement("textarea");
  plain.id = "plain-editor";
  plain.spellcheck = false;
  plain.setAttribute("aria-label", "Plain text editor");
  plain.hidden = true;
  rich.after(plain);

  function surface() {
    return plain.hidden ? rich : plain;
  }

  // Old contenteditable sessions contain a mix of literal newlines, inline
  // runs, <br> and sibling blocks. Only insert separators BETWEEN runs. An
  // empty block with a placeholder <br> is one blank line, not two.
  const blocks = new Set(["DIV", "P", "PRE", "LI", "UL", "OL", "TR", "BLOCKQUOTE",
    "H1", "H2", "H3", "H4", "H5", "H6", "SECTION", "ARTICLE", "HEADER", "FOOTER", "TABLE", "THEAD", "TBODY", "TFOOT"]);

  function fromHTML(html, preserveSpaces = false, clipboard = false) {
    const template = document.createElement("template");
    // HTML parsing consumes one initial LF inside <pre>. Supply that LF
    // ourselves, leaving even multiple leading blank lines intact.
    template.innerHTML = html.replace(/<pre(?:\s[^>]*)?>/gi, "$&\n");
    // Rich export uses Chromium's rendered copy semantics, in a separate
    // selection context. Never change the user's focus, range or clipboard.
    if (preserveSpaces) {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox','allow-same-origin');
      frame.setAttribute('aria-hidden','true');
      frame.tabIndex = -1;
      frame.style.cssText = 'position:fixed;left:-100000px;top:0;width:1024px;pointer-events:none';
      document.body.append(frame);
      try {
        const body = frame.contentDocument.body;
        body.style.whiteSpace = 'pre-wrap';
        body.append(template.content);
        for (const p of body.querySelectorAll('p')) {
          const div = body.ownerDocument.createElement('div');
          div.style.whiteSpace = p.style.whiteSpace;
          div.append(...p.childNodes);
          p.replaceWith(div);
        }
        // Chromium's copied text skips empty leading cells. A temporary
        // non-empty token keeps their column separators, even on empty rows.
        const cells = body.querySelectorAll('td,th');
        let token = '\uE000';
        if (cells.length) {
          const source = body.textContent;
          while (source.includes(token)) token += '\uE001';
          for (const cell of cells) if (/^[ \t\r\n\f]*$/.test(cell.textContent) && !cell.querySelector('table')) cell.textContent = token;
        }
        const selection = frame.contentWindow.getSelection();
        selection.selectAllChildren(body);
        return cells.length ? selection.toString().split(token).join('') : selection.toString();
      } finally { frame.remove(); }
    }
    // Only legacy plain tabs need the old markup decoder.
    function read(parent, verbatim) {
      const runs = [];
      let inline = "";
      if (parent.nodeName === 'TR') {
        return Array.from(parent.cells, cell => read(cell, verbatim)).join('\t');
      }
      // Chromium nests its empty-line placeholder inside formatting spans.
      // Only unwrap sole inline children; embedded line breaks remain literal.
      if (blocks.has(parent.nodeName) || parent === template.content || /^(TD|TH)$/.test(parent.nodeName)) {
        let child = parent;
        while (child.childNodes.length === 1 && !blocks.has(child.firstChild.nodeName)) {
          child = child.firstChild;
          if (child.nodeName === 'BR') return '';
        }
      }
      for (const node of parent.childNodes) {
        const tag = node.nodeName;
        if (node.nodeType === Node.TEXT_NODE) {
          let text = node.data;
          if (/^(TABLE|THEAD|TBODY|TFOOT|COLGROUP)$/.test(parent.nodeName) && /^[ \t\r\n\f]*$/.test(text)) continue;
          inline += verbatim ? text : text.replace(/\u00a0/g, ' ');
        } else if (tag === "BR") {
          if (node.classList.contains('pad-caret') && !node.nextSibling && inline.endsWith('\n')) continue;
          inline += '\n';
        } else if (blocks.has(tag)) {
          if (inline) runs.push(inline);
          inline = '';
          const value = read(node, verbatim || tag === 'PRE');
          runs.push(value);
        } else if (node.nodeType === Node.ELEMENT_NODE && tag !== "SCRIPT" && tag !== "STYLE") {
          inline += read(node, verbatim);
        }
      }
      if (inline) runs.push(inline);
      const result = runs.join('\n');
      return result;
    }
    if (clipboard) {
      // Let browser layout collapse ordinary whitespace across inline boundaries.
      // Neutral block boxes avoid innerText's extra paragraph separators.
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:-100000px;top:0;white-space:normal;width:max-content;pointer-events:none';
      box.setAttribute('aria-hidden','true');
      for (const el of template.content.querySelectorAll('p,h1,h2,h3,h4,h5,h6')) {
        const div = document.createElement('div');
        div.style.whiteSpace = el.style.whiteSpace;
        div.append(...el.childNodes);
        el.replaceWith(div);
      }
      box.append(template.content);
      document.body.append(box);
      try { return box.innerText; } finally { box.remove(); }
    }
    return read(template.content, preserveSpaces);
  }

  // Version 2 stores only the selected literal, never offsets. Don't guess
  // between duplicate matches on session load (even overlapping ones).
  const MAX_SELECTION_UNITS = 10000;
  function initialSelection(t) {
    const text = t.selection_v2;
    if (t.selection_version === 2 && text && text.length <= MAX_SELECTION_UNITS) {
      const at = plain.value.indexOf(text);
      if (at >= 0 && plain.value.indexOf(text, at + 1) < 0) return [at, at + text.length];
    }
    return [0, 0];
  }

  // Persist the exact range separately from the old unique-text fallback.
  // A selection belongs to the saved document, never to a file on disk.
  function saveSelection(t) {
    const ends = selection();
    if (!ends) return; // The toolbar or a dialog may temporarily own focus.
    const view = surface();
    const saved = { rich:t.is_rich, ends, top:view.scrollTop, left:view.scrollLeft,
      size:parseFloat(view.style.fontSize) || 15 };
    saved.width=view.offsetWidth;
    saved.height=view.clientHeight;
    if (view===rich) {
      saved.pre=[];
      Array.from(rich.getElementsByTagName('pre')).forEach((el,i)=>{
        if(el.scrollLeft) saved.pre.push([i,el.scrollLeft]);
      });
    }
    t.selection_range = JSON.stringify(saved);
    let text = "";
    if (!t.is_rich) {
      const start = plain.selectionStart;
      const end = plain.selectionEnd;
      if (end > start && end - start <= MAX_SELECTION_UNITS) {
        text = t.plain.slice(start, end);
        if (/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(text)) text = "";
      }
    }
    t.selection_version = text ? 2 : 0;
    t.selection_v2 = text;
  }

  // Live history keeps exact endpoints, including collapsed carets. Store
  // child indexes, not Ranges that retain or move with detached DOM trees.
  function canonicalIndex(parent, limit) {
    let count = 0, text = false;
    for (let i=0;i<limit;i++) {
      const child = parent.childNodes[i];
      if (child.nodeType === Node.TEXT_NODE) {
        if (!child.length) continue;
        if (!text) count++;
        text = true;
      } else { count++; text = false; }
    }
    return count;
  }

  function point(node, offset) {
    // The parser may move lists out of paragraphs. Keep an independent
    // content coordinate for those changes, counting BR as one unit.
    const position = linearPosition(node,offset);
    const kind = node.nodeType;
    // innerHTML merges adjacent text nodes. Compute paths in that same
    // shape without modifying the live document or collapsing its range.
    if (node.nodeType === Node.ELEMENT_NODE) {
      const left = node.childNodes[offset-1];
      const right = node.childNodes[offset];
      if (left?.nodeType === 3 && right?.nodeType === 3) {
        node = left; offset = left.length;
      } else {
        offset = canonicalIndex(node,offset);
      }
    }
    if (node.nodeType === Node.TEXT_NODE) {
      while (node.previousSibling?.nodeType === Node.TEXT_NODE) {
        node = node.previousSibling;
        offset += node.length;
      }
    }
    const path = [];
    let item;
    while (node !== rich) {
      // Paragraph repair can move a list without changing its items. Keep
      // an item-relative path so either side of a boundary stays distinct.
      if (!item && node.nodeName === 'LI') {
        item = { index:Array.prototype.indexOf.call(rich.getElementsByTagName('li'),node), depth:path.length };
      }
      const parent = node.parentNode;
      path.push(canonicalIndex(parent,Array.prototype.indexOf.call(parent.childNodes, node)));
      node = parent;
    }
    return { path: path.reverse(), offset, position, kind, item };
  }

  function selection() {
    if (!plain.hidden) return [plain.selectionStart, plain.selectionEnd, plain.selectionDirection];
    const s = window.getSelection();
    if (!rich.contains(s.anchorNode) || !rich.contains(s.focusNode)) return null;
    return [point(s.anchorNode, s.anchorOffset), point(s.focusNode, s.focusOffset)];
  }

  function weight(node) {
    if (node.nodeType === 3) return node.length;
    if (node.nodeType !== 1) return 0;
    if (node.tagName === 'BR') return 1;
    return node.textContent.length + node.getElementsByTagName('br').length;
  }

  function linearPosition(node, offset) {
    let total = node.nodeType === 3 ? offset : 0;
    if (node.nodeType === 1) {
      for (let i=0;i<offset;i++) total+=weight(node.childNodes[i]);
    }
    while (node && node !== rich) {
      for (let n=node.previousSibling;n;n=n.previousSibling) total+=weight(n);
      node=node.parentNode;
    }
    return total;
  }

  function linearPoint(position, preferNext) {
    const walker = document.createTreeWalker(rich, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let last = null;
    while (walker.nextNode()) {
      const n = walker.currentNode;
      if (n.nodeType!==3 && n.nodeName!=='BR') continue;
      const length = weight(n);
      const at = i => n.nodeType===3 ? [n,i] : [n.parentNode,Array.prototype.indexOf.call(n.parentNode.childNodes,n)+i];
      if (position < length || (position===length && !preferNext)) return at(position);
      position-=length;
      if (!position) last=at(length);
    }
    return position===0 ? last : null;
  }

  function resolve({ path, offset, position, kind, item }, other) {
    let node = rich;
    if (item && Number.isSafeInteger(item.depth) && item.depth>=0 && item.depth<=path.length && Number.isSafeInteger(item.index)) {
      const li = rich.getElementsByTagName('li')[item.index];
      if (li) { node=li; path=path.slice(path.length-item.depth); }
    }
    for (const index of path) {
      node = node.childNodes[index];
      if (!node) break;
    }
    if (node && (node.nodeType===1 || node.nodeType===3) && offset <= (node.length ?? node.childNodes.length)) {
      if (position===undefined || (kind===node.nodeType && linearPosition(node,offset)===position)) return [node,offset];
    }
    return Number.isSafeInteger(position) && position>=0 ? linearPoint(position, position<other.position || (position===other.position && offset===0)) : null;
  }

  function persisted(t) {
    if (!t.selection_range) return null;
    try {
      const data = JSON.parse(t.selection_range);
      const valid = n => Number.isSafeInteger(n) && n >= 0;
      if (data.rich !== t.is_rich || !Array.isArray(data.ends)) return null;
      const [a,b,dir] = data.ends;
      if (t.is_rich) {
        for (const p of [a,b]) if (!Array.isArray(p?.path) || !p.path.every(valid) || !valid(p.offset)) return null;
      } else if (!valid(a) || !valid(b) || b<a || b>t.plain.length || !['none','backward','forward'].includes(dir)) return null;
      return data;
    } catch { return null; }
  }

  // Only measure on zoom changes; same-scale restoration keeps the user's
  // exact viewport, even if they intentionally scrolled away from the caret.
  // Chromium gives a collapsed range between literal LFs no geometry.
  // Measure the LF on that line without moving the actual selection.
  function caretRect(range) {
    const rect=range.getClientRects()[0];
    let node=range.startContainer, at=range.startOffset;
    if (rect || node.nodeType!==Node.TEXT_NODE) return rect;
    // A formatting boundary can split the two newlines. Stay inside the
    // same block and measure the following LF, not a different paragraph.
    if (at===node.length && node.data.endsWith('\n') && rich.contains(node)) {
      while (!node.nextSibling && node.parentNode!==rich) {
        node=node.parentNode;
        if (getComputedStyle(node).display!=='inline') return rect;
      }
      node=node.nextSibling;
      while (node?.nodeType===Node.ELEMENT_NODE && getComputedStyle(node).display==='inline') node=node.firstChild;
      if (node?.nodeType!==Node.TEXT_NODE) return rect;
      at=0;
    }
    if (node.data[at]!=='\n') return rect;
    const probe=range.cloneRange();
    probe.setStart(node,at);
    probe.setEnd(node,at+1);
    return probe.getClientRects()[0];
  }

  function focusBox() {
    const view = surface();
    let rect;
    if (view === rich) {
      const sel=getSelection(), range=document.createRange();
      if (!rich.contains(sel.focusNode)) return null;
      range.setStart(sel.focusNode,sel.focusOffset);
      range.collapse(true);
      rect=caretRect(range);
      if (!rect) {
        // Element-offset carets (especially blank lines) often have no
        // collapsed range rect. Measure the adjacent leaf, not the wrapper.
        const container=sel.focusNode;
        if (container.nodeType===1) {
          const next=container.childNodes[sel.focusOffset];
          let leaf=next || container.childNodes[sel.focusOffset-1];
          while (leaf?.firstChild) leaf=next ? leaf.firstChild : leaf.lastChild;
          if (leaf) {
            range.selectNode(leaf);
            const boxes=range.getClientRects();
            rect=boxes[next ? 0 : boxes.length-1];
          } else if (container!==rich && !container.childNodes.length) rect=container.getBoundingClientRect();
        }
      }
    } else {
      // Textareas expose no DOM Range. Mirror the text and wrapping width
      // without changing selection, focus or the textarea's undo history.
      const mirror=document.createElement('div'), style=getComputedStyle(view);
      mirror.style.cssText='position:fixed;left:0;top:0;visibility:hidden;box-sizing:border-box;';
      for(const prop of ['font','lineHeight','letterSpacing','padding','whiteSpace','wordBreak','overflowWrap','tabSize','textIndent','direction']) mirror.style[prop]=style[prop];
      mirror.style.width=view.clientWidth+'px';
      const offset=view.selectionDirection==='backward'?view.selectionStart:view.selectionEnd;
      const text=document.createTextNode(view.value+'\u200b');
      mirror.append(text);
      document.body.append(mirror);
      try {
        const range=document.createRange();
        range.setStart(text,offset);range.collapse(true);
        const box=caretRect(range);
        if(box) rect={top:box.top+view.getBoundingClientRect().top-view.scrollTop,height:box.height};
      } finally { mirror.remove(); }
    }
    if(!rect)return null;
    return {y:rect.top-view.getBoundingClientRect().top,height:rect.height};
  }

  // Anchor a wrapped reading position to a character, not a fraction of
  // document height. Textarea hit testing needs a temporary rendered copy.
  function readingPoint(view, point) {
    let box=view;
    if (view===plain) {
      box=document.createElement('div');
      const style=getComputedStyle(view);
      box.style.cssText='position:fixed;left:0;top:0;box-sizing:border-box;overflow:hidden;opacity:0;z-index:2147483647;';
      for(const prop of ['font','lineHeight','letterSpacing','padding','whiteSpace','wordBreak','overflowWrap','tabSize','textIndent','direction']) box.style[prop]=style[prop];
      box.style.width=view.clientWidth+'px';
      box.style.height=view.clientHeight+'px';
      box.textContent=view.value+'\u200b';
      document.body.append(box);
      box.scrollTop=view.scrollTop;
    }
    try {
      const bounds=box.getBoundingClientRect();
      const range=point ? document.createRange() : document.caretRangeFromPoint(bounds.left+26,bounds.top+24);
      if (!range) return null;
      if (point) {
        range.setStart(view===plain?box.firstChild:point.node,point.offset);
        range.collapse(true);
      }
      if (!box.contains(range.startContainer)) return null;
      const node=range.startContainer, offset=range.startOffset;
      let rect=caretRect(range);
      if (!rect && node.nodeType===1) {
        const next=node.childNodes[offset], child=next || node.childNodes[offset-1];
        if (child) {
          range.selectNode(child);
          const boxes=range.getClientRects();
          rect=boxes[next ? 0 : boxes.length-1];
        }
      }
      return rect ? {node,offset,y:rect.top-bounds.top} : null;
    } finally { if(view===plain)box.remove(); }
  }

  function preFocus(view) {
    if (view!==rich) return null;
    const sel=getSelection(), node=sel.focusNode;
    const pre=(node?.nodeType===1?node:node?.parentElement)?.closest('pre');
    if (!pre || !rich.contains(pre)) return null;
    const range=document.createRange();
    range.setStart(node,sel.focusOffset);range.collapse(true);
    const rect=caretRect(range);
    if (!rect) return null;
    const x=rect.left-pre.getBoundingClientRect().left-pre.clientLeft;
    return {pre,x,visible:x>=-1 && x<=pre.clientWidth+1};
  }

  function zoomView(size, resetSize=false) {
    const view=surface(), old=parseFloat(view.style.fontSize) || 15;
    if (old===size && !resetSize) return;
    const horizontal=preFocus(view);
    const before=focusBox(), top=view.scrollTop, left=view.scrollLeft;
    const visible=before && before.y+before.height>0 && before.y<view.clientHeight;
    const anchor=!visible && top>0 ? readingPoint(view) : null;
    const oldHeight=view.scrollHeight;
    const preOffsets=view===rich ? Array.from(rich.getElementsByTagName('pre'),pre=>[pre,pre.scrollLeft]) : [];
    if(resetSize) {
      for(const prop of ['min-width','max-width','min-height','max-height']) view.style.removeProperty(prop);
    }
    view.style.fontSize=size+'px';
    view.scrollTop=top*size/old;
    view.scrollLeft=left*size/old;
    for (const [pre,x] of preOffsets) pre.scrollLeft=x*size/old;
    if (!visible) {
      const after=anchor && readingPoint(view,anchor);
      if (after) view.scrollTop+=after.y-anchor.y;
      else if (oldHeight) view.scrollTop=top*view.scrollHeight/oldHeight;
      return;
    }
    const after=focusBox();
    if (after && (after.y<0 || after.y+after.height>view.clientHeight)) {
      view.scrollTop+=after.y-Math.min(Math.max(0,before.y),Math.max(0,view.clientHeight-after.height-8));
    }
    if(horizontal?.visible) {
      const next=preFocus(view);
      if(next && !next.visible) next.pre.scrollLeft+=next.x-next.pre.clientWidth/2;
    }
  }

  function display(t) {
    const data = persisted(t);
    const saved = data?.ends;
    plain.hidden = t.is_rich;
    rich.hidden = !t.is_rich;
    window.getSelection().removeAllRanges();
    if (t.is_rich) {
      rich.innerHTML = t.content.replace(/<pre(?:\s[^>]*)?>/gi, "$&\n");
      rich.focus();
      const anchor = saved && resolve(saved[0],saved[1]);
      const focus = saved && resolve(saved[1],saved[0]);
      if (anchor && focus) getSelection().setBaseAndExtent(...anchor,...focus);
      else getSelection().collapse(rich,0);
    } else {
      plain.value = t.plain || "";
      plain.focus();
      plain.setSelectionRange(...(saved || initialSelection(t)));
    }
    if (data) {
      const size = parseFloat(surface().style.fontSize) || 15;
      if (Number.isFinite(data.size) && data.size>=7.5 && data.size<=45) surface().style.fontSize=data.size+'px';
      const view=surface();
      const resize=Number.isFinite(data.width) && data.width>0 && data.width<=32768 && data.width!==view.offsetWidth;
      const resizedHeight=Number.isFinite(data.height) && data.height>0 && data.height<=32768 && data.height!==view.clientHeight;
      if(resize)view.style.minWidth=view.style.maxWidth=data.width+'px';
      if(resizedHeight)view.style.minHeight=view.style.maxHeight=data.height+'px';
      if(view===rich && Array.isArray(data.pre)) {
        const blocks=rich.getElementsByTagName('pre');
        for(const pair of data.pre) if(Array.isArray(pair) && Number.isInteger(pair[0]) && blocks[pair[0]] && Number.isFinite(pair[1])) blocks[pair[0]].scrollLeft=pair[1];
      }
      surface().scrollTop = Number(data.top) || 0;
      surface().scrollLeft = Number(data.left) || 0;
      zoomView(size,resize || resizedHeight);
    }
  }

  // Per-tab snapshots are intentionally not part of session JSON. Bound by
  // both steps and UTF-16 units; keep at least one undo even on a huge file.
  const histories = new WeakMap();
  const MAX_STATES = 101;
  const MAX_UNITS = 8 * 1024 * 1024;

  function snapshot(t) {
    return { rich: t.is_rich, value: t.is_rich ? t.content : t.plain, selection: t.selection_range };
  }

  function show(t) {
    const history = histories.get(t);
    display(t);
    capture(t);
    if (!history) histories.set(t, { states: [snapshot(t)], index: 0 });
  }

  function capture(t) {
    t.content = t.is_rich ? rich.innerHTML : "";
    t.plain = t.is_rich ? null : plain.value;
    if (!t.is_rich) t.plain_version = 1;
    saveSelection(t);
    const history = histories.get(t);
    if (history) {
      const current = history.states[history.index];
      if (current.rich === t.is_rich && current.value === (t.is_rich ? t.content : t.plain)) {
        current.selection = t.selection_range;
      }
    }
  }

  // Promote before execCommand. One text node with literal LFs keeps both
  // UTF-16 endpoints exact, including tabs, emoji and consecutive blank lines.
  // The caller records promotion + formatting as a single undoable edit.
  function promote(t) {
    if (t.is_rich) return;
    capture(t);
    const { selectionStart: start, selectionEnd: end, selectionDirection } = plain;
    const span = document.createElement("span");
    span.style.whiteSpace = "pre-wrap";
    span.textContent = t.plain;
    rich.replaceChildren();
    if (span.firstChild) rich.append(span);
    // Provide a caret on the last empty line, outside the selected text.
    if (t.plain.endsWith('\n')) span.append(Object.assign(document.createElement('br'), {className:'pad-caret'}));
    plain.hidden = true;
    rich.hidden = false;
    rich.focus();
    const node = span.firstChild || rich;
    const backward = selectionDirection === "backward";
    window.getSelection().setBaseAndExtent(node, backward ? end : start, node, backward ? start : end);
    t.is_rich = true;
    capture(t);
  }

  function record(t) {
    capture(t);
    const history = histories.get(t);
    const { states, index } = history;
    const current = states[index];
    const next = snapshot(t);
    if (next.rich === current.rich && next.value === current.value) return;
    states.splice(index + 1, Infinity, next);
    let units = states.reduce((sum, state) => sum + state.value.length, 0);
    while (states.length > MAX_STATES || (states.length > 2 && units > MAX_UNITS)) {
      units -= states.shift().value.length;
    }
    history.index = states.length - 1;
  }

  function move(t, delta) {
    const history = histories.get(t);
    const state = history?.states[history.index + delta];
    if (!state) return false;
    capture(t);
    history.index += delta;
    t.is_rich = state.rich;
    if (state.rich) t.content = state.value;
    else t.plain = state.value;
    t.selection_range = state.selection;
    display(t);
    capture(t);
    return true;
  }

  window.pad = { show, zoomView, capture, promote, surface, fromHTML, record,
    undo: (t) => move(t, -1), redo: (t) => move(t, 1) };
})();
