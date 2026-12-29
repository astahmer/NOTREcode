import type { DurableObjectState, Request as WorkerRequest, Response as WorkerResponse, SqlStorage } from '@cloudflare/workers-types'
import { type WorkServiceEnv, WorkServiceObject } from '@notrecode/work-service/object'
import worker from '@notrecode/work-service/worker'
import { Schema } from 'effect'

declare const Response: typeof WorkerResponse

/** The tables a test may count. A request names one of these and nothing else, so no name ever reaches SQL. */
const tables = ['claims', 'members', 'invitations', 'tokens'] as const
type Table = (typeof tables)[number]

const Counted = Schema.Struct({ count: Schema.Int })
const counted = Schema.decodeUnknownSync(Schema.Array(Counted))

/** The service with a clock the test moves. It lives here, so the Worker people deploy has no way to change its time. */
export class ClockedWorkServiceObject extends WorkServiceObject {
  private ahead = 0
  private readonly sql: SqlStorage

  constructor(state: DurableObjectState, env: WorkServiceEnv) {
    super(state, env)
    this.sql = state.storage.sql
  }

  protected override now(): number {
    return super.now() + this.ahead
  }

  /** What one table holds, and of one item or one person: what a ceiling is counted on. */
  private rowsOf(table: Table | undefined, item: string | null, name: string | null): number {
    const one = (query: string, ...values: ReadonlyArray<string>) => counted(this.sql.exec(query, ...values).toArray())[0]?.count ?? 0
    if (table === 'claims') return item === null ? 0 : one('SELECT COUNT(*) AS count FROM claims WHERE item = ?', item)
    if (table === 'tokens') return name === null ? 0 : one('SELECT COUNT(*) AS count FROM tokens t JOIN members m ON m.id = t.member WHERE m.name = ?', name)
    if (table === 'members') return one('SELECT COUNT(*) AS count FROM members WHERE active = 1')
    if (table === 'invitations') return one('SELECT COUNT(*) AS count FROM invitations')

    return 0
  }

  override fetch(request: WorkerRequest): Promise<WorkerResponse> {
    const url = new URL(request.url)
    if (url.pathname === '/rows') {
      const named = url.searchParams.get('table')
      const table = tables.find(each => each === named)

      return Promise.resolve(Response.json({ rows: this.rowsOf(table, url.searchParams.get('item'), url.searchParams.get('name')) }))
    }
    if (url.pathname !== '/clock') return super.fetch(request)
    this.ahead += Number(url.searchParams.get('ahead'))

    return Promise.resolve(Response.json({}))
  }
}

export default {
  fetch: (request: WorkerRequest, env: WorkServiceEnv): Promise<WorkerResponse> => {
    const path = new URL(request.url).pathname

    return path === '/clock' || path === '/rows' ? env.WORK.get(env.WORK.idFromName(env.WORKSPACE ?? '')).fetch(request.url) : worker.fetch(request, env)
  },
}
