import type { DurableObjectNamespace, DurableObjectState, Response as WorkerResponse } from '@cloudflare/workers-types'
import { Clock, Schema } from 'effect'
import { StoreModel } from '@notrecode/integration-queue/landing-store-model'
import { answerCommand, type StoreCell } from '@notrecode/integration-queue/landing-store-wire'

declare const Response: typeof WorkerResponse

/** The Durable Object's callbacks are sync: they read Effect's default clock, the one `Clock.currentTimeMillis` yields. */
const currentTimeMillis = (): number => Clock.Clock.defaultValue().currentTimeMillisUnsafe()

export interface LandingStoreEnv {
  readonly STORE: DurableObjectNamespace
  readonly LANDING_STORE_TOKEN?: string
}

const StateRow = Schema.Struct({ value: Schema.String })
const EventRow = Schema.Struct({ at: Schema.Number, seq: Schema.Number, branch: Schema.String, state: Schema.String, detail: Schema.String })
const decodeStateRows = Schema.decodeUnknownSync(Schema.Array(StateRow))
const decodeEventRows = Schema.decodeUnknownSync(Schema.Array(EventRow))

/** `YYYY-MM-DD HH:MM:SS` in UTC, the ledger's time column. */
const ledgerTime = (millis: number) => new Date(millis).toISOString().slice(0, 19).replace('T', ' ')

/**
 * One landing queue: its state in one SQLite row, the ledger rows it wrote in an append-only table. Every command runs
 * synchronously inside `fetch`, so the object's input gate serializes hosts and a read never interleaves with a write.
 */
export class LandingStoreObject {
  private readonly sql: DurableObjectState['storage']['sql']

  constructor(state: DurableObjectState) {
    this.sql = state.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, seq INTEGER NOT NULL, branch TEXT NOT NULL, state TEXT NOT NULL, detail TEXT NOT NULL)',
    )
  }

  private readonly cell: StoreCell = {
    load: () => decodeStateRows(this.sql.exec("SELECT value FROM state WHERE key = 'store'").toArray())[0]?.value,
    save: input => {
      this.sql.exec("INSERT INTO state (key, value) VALUES ('store', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", input.state)
      for (const event of input.events)
        this.sql.exec(
          'INSERT INTO events (at, seq, branch, state, detail) VALUES (?, ?, ?, ?, ?)',
          input.now,
          event.seq,
          event.branch,
          event.state,
          event.detail,
        )
    },
  }

  async fetch(request: Request): Promise<WorkerResponse> {
    const path = new URL(request.url).pathname
    if (path === '/command' && request.method === 'POST') {
      const answer = answerCommand({ cell: this.cell, now: currentTimeMillis(), body: await request.text() })
      return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } })
    }
    if (path === '/ledger' && request.method === 'GET') {
      const rows = decodeEventRows(this.sql.exec('SELECT at, seq, branch, state, detail FROM events ORDER BY id').toArray())
      const text = rows
        .map(row => StoreModel.ledgerLine({ seq: row.seq, at: ledgerTime(row.at), branch: row.branch, state: row.state, detail: row.detail }))
        .join('')
      return new Response(text, { headers: { 'content-type': 'text/tab-separated-values; charset=utf-8' } })
    }
    return Response.json({ message: 'not found' }, { status: 404 })
  }
}
