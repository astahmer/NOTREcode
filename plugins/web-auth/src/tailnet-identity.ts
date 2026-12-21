import { Option } from 'effect'

/**
 * `tailscale serve` proxies a tailnet device's request to this machine's loopback and names who sent it in
 * `Tailscale-User-Login`, after deleting any value the device sent itself. Anything else that reaches the server can
 * write that header too, so it is believed only when everything else says tailscaled carried the request: the socket is
 * loopback (a LAN bind's Wi-Fi clients are not), the Host is a tailnet name, and no Funnel or cloudflared marker says
 * the request came off the internet through a tunnel that also dials loopback.
 */
const tunnelMarkers = ['tailscale-funnel-request', 'cf-connecting-ip', 'cf-ray'] as const

const loopbackAddress = (address: string): boolean => address === '::1' || /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(address)

const tailnetName = (host: string): boolean => {
  const name = host.replace(/:\d+$/u, '').toLowerCase()
  return name.endsWith('.ts.net') && name.length > '.ts.net'.length
}

/** The tailnet login tailscaled vouches for on this request, or `None` when anything but tailscaled could have sent it. */
export const tailnetLogin = (request: {
  readonly address: string | null
  readonly headers: Readonly<Record<string, string | undefined>>
}): Option.Option<string> => {
  if (request.address === null || !loopbackAddress(request.address)) return Option.none()
  if (!tailnetName(request.headers['host'] ?? '')) return Option.none()
  if (tunnelMarkers.some(marker => request.headers[marker] !== undefined)) return Option.none()
  const login = request.headers['tailscale-user-login']?.trim().toLowerCase() ?? ''
  return login === '' ? Option.none() : Option.some(login)
}
