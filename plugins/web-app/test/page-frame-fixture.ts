// The page's own text: inline script and handler, a frame with text of its own, a second write at run time.
export const pageText = `<!doctype html><meta charset="utf-8"><title>One document</title>
<button id="inline" onclick="window.__onclick = true">inline</button>
<button id="attr">attr</button>
<button id="write" onclick="try { document.write('<p id=written>written later</p>') } catch (error) { window.__writeRefused = true }">write</button>
<iframe id="own" srcdoc="<p id='inner'>own text</p>"></iframe>
<div id="table"></div>
<div id="drawing"></div>
<script>
window.__inline = true;
window.__docId = 'first';
document.getElementById('attr').setAttribute('onclick', 'window.__attr = true');
document.getElementById('table').innerHTML = '<table><tr><td>cell</td></tr></table>';
document.getElementById('drawing').innerHTML = '<svg width="10" height="10"><circle cx="5" cy="5" r="4"></circle></svg>';
var made = document.createElement('script');
made.text = 'window.__made = true';
document.body.appendChild(made);
</script>`

export const readSeen = () => {
  const own = document.getElementById('own')

  return {
    inline: '__inline' in window && window.__inline === true,
    onclick: '__onclick' in window && window.__onclick === true,
    attr: '__attr' in window && window.__attr === true,
    table: document.querySelector('#table td') !== null,
    drawing: document.querySelector('#drawing circle') !== null,
    made: '__made' in window && window.__made === true,
    ownFrameEmpty: own === null || !own.hasAttribute('srcdoc'),
    innerTextInPage: document.getElementById('inner') !== null || (document.body.textContent ?? '').includes('own text'),
    writtenLater: document.getElementById('written') !== null,
    writeRefused: '__writeRefused' in window && window.__writeRefused === true,
    docKept: '__docId' in window && window.__docId === 'first',
  }
}
