/**
 * The relay token is a bearer token: every pull and every answer carries it, so over plain `http://` anyone on the path
 * between two servers reads it and can then pull their conversations (multiplayer M66, VISION §6 item 34). A relay or
 * hub address is refused unless it is `https://`, or `http://` to this machine itself (tests, two servers on one host),
 * where nothing crosses a network.
 */

/** Whether a URL host is this machine: `localhost` and its subdomains, 127.0.0.0/8, or `[::1]`. */
const loopback = (host: string) => host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(host)

/**
 * Why `url` may not carry the relay token, or undefined when it may: `https://` anywhere, `http://` to a loopback host.
 * An address that does not parse is left to the format check beside it.
 */
export const plainHttpRelayProblem = (url: string): string | undefined => {
  const parsed = URL.parse(url)
  if (parsed === null || parsed.protocol !== 'http:' || loopback(parsed.hostname)) return undefined
  return `${parsed.origin} is plain http, so the relay token would cross the network readable: use https:// (a TLS proxy or the tailnet's certificate in front of that server); plain http is kept for 127.0.0.1, localhost and [::1] only`
}
