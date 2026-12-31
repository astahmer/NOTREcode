# LAN carrier

The opt-in `carrier-lan` plugin tries direct TCP for code pairing between installations on one local network. When `relay.serve` runs, code offers include the bound LAN addresses. The joiner tries those addresses in parallel; iroh (if enabled) and the relay remain fallbacks. Both sides report `lan` as the pairing path when it wins.

A dropped LAN channel comes back on the LAN: the device-side socket reconnects on its own and the resume races the reach its credentials kept again, so a request after the drop takes the direct path instead of waiting out the relay. `notre relay status` names the carrier each device last connected on (`direct (LAN) 192.168.1.4:51234` or `via wss://…`), before and after the drop.

A portal races the same reach before the relay, so `notre portals attach` forwards a page over the LAN with the same channel, handshake and access check. When the owner closes the portal, every stream still open on that channel is reset with the reason, so a browser waiting on a request reads "the portal closed" instead of an empty refusal page.

## Setup

1. On both installations, run `notre plugins enable carrier-lan`. Enable and configure the relay as usual; it still supplies the fallback.
2. Share a code from `notre get-help --method code` and follow its join instructions. Use `notre relay status` on the serving installation to inspect candidate addresses and the selected path.
3. Run `notre plugins disable carrier-lan` to opt out. The next serve or join will not use it.

| Setting                     | Default     | Meaning                                                                                                  |
| --------------------------- | ----------- | -------------------------------------------------------------------------------------------------------- |
| `carrier-lan.bindAddr`      | `0.0.0.0:0` | Bind to all IPv4 interfaces on an available TCP port. Set `127.0.0.1:0` for same-machine use only.       |
| `carrier-lan.dialTimeoutMs` | `1500`      | Maximum time for parallel LAN dials or for an incoming preface to finish.                                |
| `carrier-lan.hostnames`     | `true`      | Include internal IPv6 interfaces as candidates on wildcard binds. Candidates still need to be reachable. |

## Trust and limits

1. The listener signs a fresh joiner nonce, the advertised address and the relay rendezvous under its installation key. The joiner verifies against the DID pinned in its offer. Installation seeds are never shared.
2. The preface authenticates only the listener. The end-to-end relay channel still proves the device key, derives the match code and requires the owner's consent before admitting a code join. The listener allows at most four incomplete prefaces per source IP at once and drops failed or expired ones.
3. Enable only on a network where you want to listen. The code carries the listener's private addresses; share it only with the intended joiner. This plugin adds no multicast discovery.
4. A resume races the address its join won, not the installation's current one: a listener that came back on another port falls back to the relay until the device joins again. That race runs on every resume, a reconnect after a drop included, but only a caller that hands the carrier to its socket gets it: `RelaySocket.layer(credentials)` alone stays on the relay. WebTransport and overlays such as Tailscale are not built.

Tests: `pnpm exec vitest run plugins/carrier-lan` exercises two installations with separate state, the LAN and fallback paths, refusal of a wrong DID or replayed proof, a resume on the reach its join won, a LAN channel the installation drops coming back on the LAN on the next request (three times in a row, the path badge still naming `lan`), a portal that crosses the LAN and names that carrier in its audit, and a portal close that answers the request a viewer had in flight on a LAN channel (`portal-lan.test.ts` covers the request, `portal-close-lan.test.ts` pins that the channel it was answered on is the LAN one).
