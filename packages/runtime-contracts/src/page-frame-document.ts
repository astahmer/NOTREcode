import { PageFrame } from './page-frame.ts'

/** Response policies for the self-contained page document. The embedding app and plugin frames load their own assets. */
export const pageFramePolicies = {
  'content-security-policy': PageFrame.securityPolicy,
  'connection-allowlist': '()',
} as const

/**
 * The document of `PageFrame.path`, served by the app route. A page is one document: it gets no frames with text of their
 * own, so the guard below removes what would start one, and the page's own script is the only text that runs in it.
 */
const guard = `(() => {
  const call = Function.prototype.call
  const slice = call.bind(String.prototype.slice)
  const hasAttribute = call.bind(Element.prototype.hasAttribute)
  const remove = call.bind(Element.prototype.remove)
  const queryAll = call.bind(Element.prototype.querySelectorAll)
  const typeOf = call.bind(Object.getOwnPropertyDescriptor(Node.prototype, 'nodeType').get)
  const nameOf = call.bind(Object.getOwnPropertyDescriptor(Element.prototype, 'localName').get)
  const addedOf = call.bind(Object.getOwnPropertyDescriptor(MutationRecord.prototype, 'addedNodes').get)
  const nodesLength = call.bind(Object.getOwnPropertyDescriptor(NodeList.prototype, 'length').get)
  const nodeAt = call.bind(NodeList.prototype.item)
  const observe = call.bind(MutationObserver.prototype.observe)
  const attach = call.bind(Element.prototype.attachShadow)
  const Observer = MutationObserver
  const embedder = parent
  const tt = window.trustedTypes
  const gone = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel', 'RTCIceGatherer', 'RTCIceTransport', 'WebTransport', 'WebSocketStream', 'XSLTProcessor']
  for (let i = 0; i < gone.length; i++) Object.defineProperty(window, gone[i], { value: undefined, writable: false, configurable: false })
  if (!tt) return

  const htmlSinks = ['Element innerHTML', 'Element outerHTML', 'Element insertAdjacentHTML', 'Element setHTMLUnsafe', 'ShadowRoot innerHTML', 'ShadowRoot setHTMLUnsafe', 'Range createContextualFragment']
  const scriptSinks = ['HTMLScriptElement text', 'HTMLScriptElement textContent', 'HTMLScriptElement innerText']
  const isOne = (list, sink) => { for (let i = 0; i < list.length; i++) if (list[i] === sink) return true; return false }
  const low = 'srcdoc', up = 'SRCDOC'
  const plain = text => {
    let out = '', from = 0
    for (let i = 0; i + 6 <= text.length; i++) {
      let k = 0
      while (k < 6 && (text[i + k] === low[k] || text[i + k] === up[k])) k++
      if (k === 6) { out += slice(text, from, i) + 'data-text'; from = i + 6; i += 5 }
    }
    return from === 0 ? text : out + slice(text, from)
  }
  // The flag is used up by the first call it lets through, so a script that runs while the page is written gets no pass.
  let writing = false
  const blocked = new TypeError('This page is one document')
  tt.createPolicy('default', {
    createHTML: (text, type, sink) => {
      if (writing) { writing = false; return plain(text) }
      if (!isOne(htmlSinks, sink)) throw blocked
      return plain(text)
    },
    createScript: (text, type, sink) => isOne(scriptSinks, sink) || slice(sink, 0, 10) === 'Element on' ? text : null,
    createScriptURL: () => null,
  })
  delete TrustedTypePolicy.prototype.createHTML
  delete TrustedTypePolicy.prototype.createScript
  delete TrustedTypePolicy.prototype.createScriptURL
  delete TrustedTypePolicyFactory.prototype.defaultPolicy

  const drop = node => {
    const name = nameOf(node)
    if (name === 'iframe' ? hasAttribute(node, 'srcdoc') : name === 'frame' || name === 'object' || name === 'embed' || name === 'fencedframe') remove(node)
  }
  const watch = root => observe(new Observer(records => {
    for (let r = 0; r < records.length; r++) {
      const added = addedOf(records[r])
      for (let a = 0; a < nodesLength(added); a++) {
        const node = nodeAt(added, a)
        if (typeOf(node) !== 1) continue
        const inside = queryAll(node, 'iframe,frame,object,embed,fencedframe')
        for (let n = 0; n < nodesLength(inside); n++) drop(nodeAt(inside, n))
        drop(node)
      }
    }
  }), root, { childList: true, subtree: true })
  watch(document)
  Element.prototype.attachShadow = function (init) { const root = attach(this, init); watch(root); return root }

  // The page is drawn with its scripts only where every part above holds.
  // Only a refusal from this policy counts. A different exception does not prove that the policy ran.
  const refused = work => { try { work(); return false } catch (error) { return error === blocked } }
  const holds = refused(() => { document.createElement('iframe').srcdoc = 'x' }) && refused(() => document.write('x')) &&
    !('defaultPolicy' in tt) && !('createHTML' in TrustedTypePolicy.prototype) && window.RTCPeerConnection === undefined
  if (!holds) return

  addEventListener('message', event => {
    if (event.source !== embedder || event.data?.type !== '${PageFrame.messageType}') return
    const source = event.data.source
    if (typeof source !== 'string') return
    document.open()
    writing = true
    try { document.write(source) } finally { writing = false }
    document.close()
  })
  embedder.postMessage({ type: '${PageFrame.readyType}' }, '*')
})()`

/** The frame's whole document: the guard, then the page's text when the embedding window sends it. */
export const pageFrameDocument = `<!doctype html><meta charset="utf-8"><script>${guard}</script>`
