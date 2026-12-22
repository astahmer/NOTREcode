import type { Request as WorkerRequest, Response as WorkerResponse } from '@cloudflare/workers-types'
import type { LandingStoreEnv } from './object.ts'
import { sameSecret } from './secret.ts'

export { LandingStoreObject } from './object.ts'

declare const Response: typeof WorkerResponse

/** `/queues/<name>/command` and `/queues/<name>/ledger`: one Durable Object per queue name. */
const queueRoute = /^\/queues\/([a-z0-9][a-z0-9-]{0,62})\/(command|ledger)$/u

const bearer = (request: WorkerRequest) => {
  const header = request.headers.get('authorization')
  return header?.startsWith('Bearer ') === true ? header.slice('Bearer '.length) : undefined
}

export default {
  fetch: async (request: WorkerRequest, env: LandingStoreEnv): Promise<WorkerResponse> => {
    const url = new URL(request.url)
    if (url.pathname === '/health') return Response.json({ ok: true })
    const route = queueRoute.exec(url.pathname)
    if (route === null) return Response.json({ message: 'not found' }, { status: 404 })
    const expected = env.LANDING_STORE_TOKEN
    const given = bearer(request)
    if (expected === undefined || given === undefined || !(await sameSecret(given, expected)))
      return Response.json({ message: 'send `Authorization: Bearer <LANDING_STORE_TOKEN>`' }, { status: 401 })
    url.pathname = `/${route[2] ?? ''}`
    const stub = env.STORE.get(env.STORE.idFromName(route[1] ?? ''))
    return request.method === 'POST'
      ? stub.fetch(url.toString(), { method: 'POST', body: await request.text() })
      : stub.fetch(url.toString(), { method: request.method })
  },
}
