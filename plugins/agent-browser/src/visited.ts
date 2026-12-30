import { migrate, type Migration } from '@notrecode/storage'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { webHostOf } from './address.ts'
import type { BrowserPlace } from './protocol.ts'
import { VisitedPage } from './contracts.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-agent-browser-visited',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE agent_browser_visited (
          person TEXT NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (person, url)
        )`
        yield* sql`CREATE INDEX agent_browser_visited_latest ON agent_browser_visited (person, at DESC)`
      }),
    ),
  },
]

/** How many pages are kept of a person: the ones they saw longest ago leave first. */
const keptPages = 500
const longestAddress = 2000

/** The name of a parameter that signs someone in. An address that has one would do so for whoever reads the list. */
const secretName = /token|secret|passw|pwd|credential|session|signature|api_?key|^(?:auth|code|key|login|otp|sid|sig|state|ticket)$/iu

const carriesSecret = ({ username, password, searchParams, hash }: URL) =>
  username !== '' ||
  password !== '' ||
  [...searchParams.keys(), ...new URLSearchParams(hash.replace(/^#[^?=&]*\?|^#/u, '')).keys()].some(name => secretName.test(name))

/** The page a person has in front of them, once it is there and if its address may be kept. */
export const pageToKeep = (place: BrowserPlace | undefined) => {
  const front = place?.loading === false ? place.tabs.find(tab => tab.id === place.active) : undefined
  if (front === undefined || webHostOf(front.url) === undefined || front.url.length > longestAddress || carriesSecret(new URL(front.url))) return undefined

  return { url: front.url, title: front.title.trim() }
}

const decodePages = Schema.decodeUnknownEffect(Schema.Array(VisitedPage))

/**
 * The pages each person saw in the Browser panel, for the address bar to offer again. Kept per person, so nobody reads
 * where another one went. A server without a database keeps none.
 */
export const makeVisited = Effect.gen(function* () {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient))
  if (sql === undefined) return { latest: () => Effect.succeed([]), keep: () => Effect.void, forget: () => Effect.void }
  yield* migrate({ plugin: 'agent-browser', migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql))

  return {
    latest: (person: string) =>
      Effect.flatMap(sql`SELECT url, title FROM agent_browser_visited WHERE person = ${person} ORDER BY at DESC LIMIT ${keptPages}`, decodePages),
    keep: (person: string, { url, title }: VisitedPage) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis
        yield* sql`INSERT INTO agent_browser_visited (person, url, title, at) VALUES (${person}, ${url}, ${title}, ${at})
          ON CONFLICT (person, url) DO UPDATE SET title = excluded.title, at = excluded.at`
        yield* sql`DELETE FROM agent_browser_visited WHERE person = ${person}
          AND at < (SELECT at FROM agent_browser_visited WHERE person = ${person} ORDER BY at DESC LIMIT 1 OFFSET ${keptPages - 1})`
      }),
    forget: (person: string) => Effect.asVoid(sql`DELETE FROM agent_browser_visited WHERE person = ${person}`),
  }
})
