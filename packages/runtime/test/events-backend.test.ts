import { assert, describe, it } from '@effect/vitest'
import { inboxWatch, notificationsSend } from '@notrecode/inbox/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsCreate, threadsWatch } from '@notrecode/threads/contracts'
import { Effect, Layer, Queue, Stream } from 'effect'
import { local, type ProfileOptions } from '../src/index.ts'
import { onlyBuiltins } from '../src/testing.ts'
import { environment, platform, scratch } from './harness.ts'

const booted = onlyBuiltins(['threads', 'inbox'])

/** Runs `use` with a kernel of a fresh runtime on `home`. */
const runtimeOn = <A, E>(home: string, options: ProfileOptions, use: Effect.Effect<A, E, Kernel>) =>
  Effect.provide(
    use,
    local({ project: null, builtins: booted.entries, pluginLoad: 'off', ...options }).pipe(Layer.provide(environment({ NOTRECODE_HOME: home }))),
  ).pipe(booted.named)

/** Waits until the watcher of runtime A sees the thread runtime B created. */
const seenAcross = (home: string, options: ProfileOptions) =>
  runtimeOn(
    home,
    options,
    Effect.gen(function* () {
      const watcher = yield* Kernel
      const events = yield* Queue.unbounded<string>()
      yield* watcher.stream(threadsWatch, {}).pipe(
        Stream.runForEach(event => Queue.offer(events, JSON.stringify(event))),
        Effect.forkScoped,
      )
      yield* Queue.take(events) // the snapshot
      const created = yield* runtimeOn(
        home,
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          return yield* kernel.invoke(threadsCreate, { title: 'from another process' })
        }),
      )
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- events arrive one at a time
      while (!(yield* Queue.take(events)).includes(created.id));

      return created.id
    }).pipe(Effect.scoped),
  )

describe('events backend', () => {
  // Two runtimes boot on one home (migrations, built-ins), the second while the first polls the same file: above the
  // 2 s default, and slower when the machine is loaded.
  it.live(
    'default backend on a file home is sqlite: a runtime sees what another runtime on the same home did, live',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // No `eventsBackend`: the library default. With an in-process default the watcher never sees the other runtime.
        assert.isString(yield* seenAcross(dirs.home, {}))
      }).pipe(Effect.provide(platform)),
    20_000,
  )

  // Two runtimes boot on one home, the second while the first polls the same file: see the note above.
  it.live(
    'events.backend: sqlite makes another runtime’s notification wake a local inbox.watch',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, { events: { backend: 'sqlite' } })
        yield* runtimeOn(
          dirs.home,
          {},
          Effect.gen(function* () {
            const watcher = yield* Kernel
            const events = yield* Queue.unbounded<string>()
            yield* watcher.stream(inboxWatch, {}).pipe(
              Stream.runForEach(event => Queue.offer(events, JSON.stringify(event))),
              Effect.forkScoped,
            )
            yield* Queue.take(events) // the empty snapshot
            const sent = yield* runtimeOn(
              dirs.home,
              {},
              Effect.gen(function* () {
                const kernel = yield* Kernel
                return yield* kernel.invoke(notificationsSend, {
                  participant: { id: 'local', kind: 'human', installation: null },
                  title: 'from another process',
                  body: 'a notification the watcher never wrote',
                })
              }),
            )
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- events arrive one at a time
            while (!(yield* Queue.take(events)).includes(sent.id));
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.provide(platform)),
    20_000,
  )
})
