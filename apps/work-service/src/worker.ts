import type { RateLimit, Request as WorkerRequest, Response as WorkerResponse } from '@cloudflare/workers-types'
import type { WorkServiceEnv } from './object.ts'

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

/** What the throttle needs of a request: the address in front of the Worker, which Cloudflare puts in a header. */
type Limiter = Pick<RateLimit, 'limit'>

/**
 * The throttle in front of the object: the one address a request is counted by, and whether that address has spent its
 * minute. A flood is answered here with one 429 and never reaches the object, so it costs a request, not a claim, a row
 * or a Durable Object's time. No bound throttle (a local run) and no address both let the request through uncounted.
 */
export class Throttle {
  /**
   * The one address a request is counted by: `cf-connecting-ip`, which Cloudflare sets and strips from what the caller
   * sent. No other header is read, so `x-forwarded-for`, `x-real-ip` or a `true-client-ip` of the caller's own cannot
   * move the count. Behind no proxy the header is absent, and an absent address is never counted.
   */
  static addressOf(request: { readonly headers: { get(name: string): string | null } }): string {
    return request.headers.get('cf-connecting-ip') ?? ''
  }

  /**
   * The key one caller is counted under: its address, or for IPv6 the /64 block it comes from. One machine holds a
   * whole block and may rotate through it, so counting single addresses would let a flood look like many callers. A
   * shape this cannot read (a mapped IPv4, anything else) is counted as it came.
   */
  static bucketOf(address: string): string {
    if (!address.includes(':')) return address
    const groups = Throttle.groupsOf(address)
    if (groups === undefined) return address

    return `${groups
      .slice(0, 4)
      .map(group => Number.parseInt(group, 16).toString(16))
      .join(':')}::/64`
  }

  static async spent(throttle: Limiter | undefined, address: string): Promise<boolean> {
    if (throttle === undefined || address === '') return false
    const { success } = await throttle.limit({ key: Throttle.bucketOf(address) })

    return !success
  }

  /** The eight groups of an IPv6 address, or undefined for anything else (`2001:db8::1`, `::1`, a mapped IPv4 is not). */
  private static groupsOf(address: string): ReadonlyArray<string> | undefined {
    const halves = address.split('::')
    if (halves.length > 2) return undefined
    const [head = '', tail] = halves
    const left = head === '' ? [] : head.split(':')
    const right = tail === undefined || tail === '' ? [] : tail.split(':')
    const groups = halves.length === 1 ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]

    return groups.length === 8 && groups.every(group => /^[0-9a-f]{1,4}$/iu.test(group)) ? groups : undefined
  }
}

export default {
  fetch: async (request: WorkerRequest, env: WorkWorkerEnv): Promise<WorkerResponse> => {
    const url = new URL(request.url)
    const [, workspace, action] = route.exec(url.pathname) ?? []
    // Only the workspace the host named: a guessed name must not create an object.
    if (workspace === undefined || action === undefined || workspace !== env.WORKSPACE)
      return Response.json({ message: 'No such workspace.', hint: 'Check the address the maintainer gave you.' }, { status: 404 })
    if (await Throttle.spent(env.THROTTLE, Throttle.addressOf(request)))
      return problem(429, 'Too many requests from this address.', 'Wait a minute, then try again.')
    url.pathname = `/${action}`

    return env.WORK.get(env.WORK.idFromName(workspace)).fetch(url.toString(), request)
  },
}
