import type { ConfigStoreShape, ConfigTarget, JsonObject } from '@notrecode/runtime-contracts/services'
import { Effect, Fiber, Option, Stream } from 'effect'
import { expect } from './expect.ts'
import { type AdapterCase, type AdapterImplementation, runAdapterSuite } from './run.ts'

const installation: ConfigTarget = { scope: 'installation' }
const document: JsonObject = { approvals: { mode: 'ask' }, list: [1, 'two', null, true, { nested: 3.5 }], unicode: 'héllo ✓' }

/** What `ConfigStore` promises (packages/runtime/src/config-store.ts): raw JSON objects per target, nothing more. */
const configStoreCases = (options: { readonly project: string }): ReadonlyArray<AdapterCase<ConfigStoreShape>> => [
  {
    name: 'a target never written reads as none',
    run: store => Effect.map(store.read(installation), Option.isNone),
  },
  {
    name: 'a written document reads back unchanged',
    run: store =>
      Effect.gen(function* () {
        yield* store.write(installation, document)

        return Option.getOrNull(yield* store.read(installation))
      }),
  },
  {
    name: 'a second write replaces the document, it never merges',
    run: store =>
      Effect.gen(function* () {
        yield* store.write(installation, { a: 1, b: 2 })
        yield* store.write(installation, { c: 3 })

        return Option.getOrNull(yield* store.read(installation))
      }),
  },
  {
    name: 'installation, project and thread targets are separate',
    run: store =>
      Effect.gen(function* () {
        const project: ConfigTarget = { scope: 'project', project: options.project }
        const thread: ConfigTarget = { scope: 'thread', thread: 'thread-1' }
        yield* store.write(project, { from: 'project' })
        yield* store.write(thread, { from: 'thread' })

        return {
          installation: Option.isNone(yield* store.read(installation)),
          project: Option.getOrNull(yield* store.read(project)),
          thread: Option.getOrNull(yield* store.read(thread)),
          otherThread: Option.isNone(yield* store.read({ scope: 'thread', thread: 'thread-2' })),
        }
      }),
  },
  {
    name: 'a write through the store is announced on changes',
    run: store =>
      Effect.gen(function* () {
        // A stream subscribes only once it runs, so writes repeat until the running subscription sees one.
        const writes = Effect.forever(Effect.andThen(store.write(installation, { changed: true }), Effect.yieldNow))
        const first = yield* Effect.race(Stream.runHead(store.changes), Effect.andThen(writes, Effect.never))

        return Option.map(first, target => target.scope).pipe(Option.getOrNull)
      }),
  },
  {
    name: 'a write made the moment the store is armed is announced to the reader started before it',
    run: store =>
      Effect.scoped(
        Effect.gen(function* () {
          const first = yield* Effect.forkScoped(Stream.runHead(store.changes))
          yield* store.armed
          yield* store.write(installation, { changed: true })

          return Option.map(yield* Fiber.join(first), target => target.scope).pipe(Option.getOrNull)
        }),
      ),
  },
  {
    name: 'edits made at once through exclusive are all kept',
    run: store =>
      Effect.gen(function* () {
        const add = (key: string) =>
          store.exclusive(
            Effect.gen(function* () {
              const current = Option.getOrElse(yield* store.read(installation), (): JsonObject => ({}))
              yield* Effect.yieldNow
              yield* store.write(installation, { ...current, [key]: true })
            }),
          )
        yield* Effect.all([add('a'), add('b'), add('c')], { concurrency: 'unbounded' })

        return Option.getOrNull(yield* store.read(installation))
      }),
  },
  {
    name: 'every target has a distinct location',
    run: store =>
      Effect.gen(function* () {
        const locations = [installation, { scope: 'project', project: options.project } as const, { scope: 'thread', thread: 'a' } as const].map(store.location)
        yield* expect(new Set(locations).size === 3 && locations.every(location => location.length > 0), `locations collide: ${locations.join(', ')}`)

        return true
      }),
  },
]

/** Runs the config store suite on each implementation (file, memory, SQLite, a Durable Object store…). */
export const configStoreConformance = <R>(options: {
  readonly project: string
  readonly implementations: ReadonlyArray<AdapterImplementation<ConfigStoreShape, R>>
}) => runAdapterSuite({ suite: 'config store', cases: configStoreCases(options), implementations: options.implementations })
