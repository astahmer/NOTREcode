import * as NodeSocket from '@effect/platform-node/NodeSocket'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'

/**
 * The fleet's plain TCP sockets on Node, kept here so the plugin's core reaches `@effect/platform-node` only through
 * this module: a port tunnel listens on the host and dials the forwarded port on the worker, both on loopback.
 */

/** A listener on `127.0.0.1` and a free port: the host's end of a port tunnel. */
export const listenLoopback = () => NodeSocketServer.make({ host: '127.0.0.1', port: 0 })

/** A connection to `127.0.0.1:<port>`, given up after 5 s: the worker's end of a port tunnel. */
export const dialLoopback = (port: number) => NodeSocket.makeNet({ host: '127.0.0.1', port, openTimeout: 5_000 })
