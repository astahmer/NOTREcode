import type { HttpRequestLike, HttpResponseLike, HttpStreamLike } from '../../src/server/device-hub-real.ts'

export const nodeHttpRequest = async (request: HttpRequestLike): Promise<HttpResponseLike> => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(request.signal === undefined ? null : { signal: request.signal }),
    ...(request.body === undefined ? null : { body: request.body }),
  })
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    body: new Uint8Array(await response.arrayBuffer()),
  }
}

export const nodeHttpStreamRequest = async (request: HttpRequestLike, signal: AbortSignal): Promise<HttpStreamLike> => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    signal,
    ...(request.body === undefined ? null : { body: request.body }),
  }).catch(error => {
    if (signal.aborted) {
      throw new Error('aborted')
    }
    throw error
  })
  async function* chunks(): AsyncGenerator<Uint8Array> {
    const reader = response.body?.getReader()
    if (reader === undefined) {
      return
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          return
        }
        if (value !== undefined) {
          yield value
        }
      }
    } finally {
      reader.releaseLock()
    }
  }
  return { status: response.status, contentType: response.headers.get('content-type'), body: chunks() }
}
