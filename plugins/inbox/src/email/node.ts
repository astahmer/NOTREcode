import * as NodeSocket from '@effect/platform-node/NodeSocket'
import type { SmtpConnect } from './smtp.ts'

/**
 * The Node connector the SMTP client speaks over: a TCP socket, or TLS from the first byte for port 465. STARTTLS upgrades
 * the TCP socket in place (`Reader.upgrade`), so it needs nothing more here. The plugin core stays host-neutral.
 */
export const nodeSmtpConnect: SmtpConnect = input =>
  input.tls
    ? NodeSocket.makeTls({ host: input.host, port: input.port, servername: input.host, openTimeout: 15_000 })
    : NodeSocket.makeNet({ host: input.host, port: input.port, openTimeout: 15_000 })
