import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * A line of pictures to one page on this machine, as bytes. A picture nearly without loss is 1 MB: over the debugging
 * protocol, as text inside a message, it takes 19 ms, and here one. Each is sent as its length in four bytes, then itself.
 */
export const openFeed = async () => {
  // oxlint-disable-next-line no-restricted-imports -- this child has no Effect runtime, and Chromium takes bytes from an address only
  const { createServer } = await import('node:http')
  // The port is open to every program on this machine, and the page's pictures are not theirs to see.
  const secret = `/${WallClock.randomId()}`
  let line: { readonly write: (bytes: Uint8Array) => void } | undefined
  const server = createServer((request, response) => {
    if (request.url === secret) {
      response.setHeader('content-type', 'text/html').end('<!doctype html>')
      return
    }
    if (request.url !== `${secret}/pictures`) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.flushHeaders()
    line = response
  })
  await new Promise<void>((listening, failed) => {
    server.once('error', failed)
    server.listen(0, '127.0.0.1', listening)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the pictures have no way to the encoder')

  return {
    /** The page that reads them: from `<url>/pictures`. A page on this machine counts as secure, which WebCodecs ask for. */
    url: `http://127.0.0.1:${address.port}${secret}`,
    send: (picture: Uint8Array) => {
      const length = new Uint8Array(4)
      new DataView(length.buffer).setUint32(0, picture.length)
      line?.write(length)
      line?.write(picture)
    },
    close: () => {
      server.close()
      server.closeAllConnections()
    },
  }
}
