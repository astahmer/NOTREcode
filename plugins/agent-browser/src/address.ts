/**
 * Where an address leads, for the guard in front of the browser and for the sidecar that checks where a page ended up,
 * and what a person means by the one they type. The sidecar's child loads this file before any kernel exists, so it
 * imports nothing.
 */
const thisMachine = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** The host of a web address (`http:` or `https:`), and whether it is this machine; `undefined` for anything else. */
export const webHostOf = (address: string) => {
  if (!URL.canParse(address)) return undefined
  const { protocol, hostname } = new URL(address)

  return protocol === 'http:' || protocol === 'https:' ? { name: hostname, local: thisMachine.has(hostname) } : undefined
}

/** How an address with a scheme starts. */
const scheme = /^[a-z][a-z0-9+.-]*:\/\//iu

/** A development server's host: this machine, a name of the local network or a bare number, none of which has a certificate. */
const plainHost = (hostname: string) =>
  thisMachine.has(hostname) || !hostname.includes('.') || /\.(?:localhost|local|test|internal|lan)$/u.test(hostname) || /^[\d.]+$/u.test(hostname)

/** What a name ends in when it is a file or a library someone looks up (`node.js`), never a site: none is a top-level domain. */
const fileEnding = /\.(?:css|html|js|json|jsx|php|toml|ts|tsx|txt|xml|yaml|yml)$/iu

/** Whether a text without a scheme names a host: `localhost`, `box:3000`, `intranet/`, four numbers or a dotted name. A bare word does not. */
const namesHost = (text: string, hostname: string) => {
  const host = /^[^/?#]*/u.exec(text)?.[0] ?? ''
  if (/^[\d.]+(?::\d+)?$/u.test(host)) return host.split('.').length === 4
  if (thisMachine.has(hostname) || /:\d+$/u.test(host) || text === `${host}/`) return true

  return /\.[a-z][a-z0-9-]+\.?$/iu.test(hostname) && !fileEnding.test(text)
}

/**
 * The address a person typed, as a browser's address bar reads it: a port alone (`5173`, `:5173`) is this machine's, a
 * local host is `http`, any other is `https`. `undefined` for what is no web address or carries a password.
 */
export const typedAddress = (typed: string) => {
  const text = typed.trim()
  if (text === '' || /\s/u.test(text)) return undefined
  const port = /^:?(?<port>\d{2,5})(?<rest>\/.*)?$/u.exec(text)?.groups
  const bare = port === undefined ? text : `localhost:${port['port'] ?? ''}${port['rest'] ?? ''}`
  const named = scheme.test(bare)
  const candidate = named ? bare : `http://${bare}`
  if (!URL.canParse(candidate)) return undefined
  const url = new URL(candidate)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') return undefined
  if (!named && !namesHost(bare, url.hostname)) return undefined
  if (!named && !plainHost(url.hostname)) url.protocol = 'https:'

  return url.href
}
