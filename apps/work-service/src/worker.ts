import type { RateLimit, Request as WorkerRequest, Response as WorkerResponse } from '@cloudflare/workers-types'
import type { WorkServiceEnv } from './object.ts'
import { Throttle } from './throttle.ts'

export { WorkServiceObject } from './object.ts'

declare const Response: typeof WorkerResponse

/** What the Worker itself needs: the object it routes to, and the throttle in front of it. */
export interface WorkWorkerEnv extends WorkServiceEnv {
  /** Per caller's address, counted before the object is reached (`alchemy.run.ts`). Absent in a local workerd run. */
  readonly THROTTLE?: RateLimit
}

/** One Durable Object per workspace. The Worker only routes: its own part is a few milliseconds, the object's far more. */
const route = /^\/workspaces\/([a-z0-9][a-z0-9-]{0,62})\/(command|list)$/u

const problem = (status: number, message: string, hint: string) => Response.json({ message, hint }, { status })

export default {
  fetch: async (request: WorkerRequest, env: WorkWorkerEnv): Promise<WorkerResponse> => {
    const url = new URL(request.url)
    const [, workspace, action] = route.exec(url.pathname) ?? []
    // Only the workspace the host named: a guessed name must not create an object.
    if (workspace === undefined || action === undefined || workspace !== env.WORKSPACE)
      return Response.json({ message: 'No such workspace.', hint: 'Check the address the maintainer gave you.' }, { status: 404 })
    if (await Throttle.spent(env.THROTTLE, Throttle.addressOf(request)))
      return problem(429, 'Too many requests from this address.', 'Wait a minute, then retry.')
    url.pathname = `/${action}`

    return env.WORK.get(env.WORK.idFromName(workspace)).fetch(url.toString(), request)
  },
}
