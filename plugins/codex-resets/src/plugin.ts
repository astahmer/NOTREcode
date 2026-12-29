import { accountAnnouncement, accountsList } from '@notrecode/ai-accounts/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { type SourceEvent, SourceFailed } from '@notrecode/triggers/contracts'
import { triggerSource } from '@notrecode/triggers/source'
import { Clock, Effect, Option, Ref, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { FetchHttpClient } from 'effect/http'
import { resetStatus } from './contracts.ts'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { callerDecides } from '@notrecode/runtime-contracts/person-only'
import { automaticResets, makeSaved, savedOptions, savedReset } from './saved.ts'
import { AccountHold } from './hold.ts'
import { ResetNotice } from './notice.ts'
import { openSession } from './session.ts'
import { sweep } from './sweep.ts'
import { makeReader } from './reader.ts'
import { ResetStatus, Status } from './status.ts'

const source = 'https://codex-resets.com/'
const cursorSchema = Status.fields.data.fields.scheduled_reset
const changes = triggerSource({
  type: 'codex-resets.changed',
  description: 'A Codex reset was announced, moved or passed according to https://codex-resets.com/. Passing the time does not confirm a refill.',
  config: Schema.Struct({}),
  describe: () => ({ summary: 'Codex reset announcements from https://codex-resets.com/' }),
  events: (_, context) => {
    const initial = Option.getOrNull(Schema.decodeUnknownOption(cursorSchema)(context.cursor))
    const start = { previous: initial, first: true }
    return Stream.paginate(start, state =>
      Effect.gen(function* () {
        if (!state.first) yield* Effect.sleep('1 minute')
        const kernel = yield* Kernel
        const result = yield* kernel.invoke(resetStatus, {}).pipe(
          Effect.mapError(
            error =>
              new SourceFailed({
                type: 'codex-resets.changed',
                message: error._tag,
                hint: 'Enable Codex resets and check codexResets.status.',
              }),
          ),
        )
        const now = yield* Clock.currentTimeMillis
        const scheduled = result.data ? result.data.scheduled_reset : state.previous
        const next = scheduled && Date.parse(scheduled.scheduled_for) > now ? scheduled : null
        const change = ResetStatus.change(state.previous, next, now)
        const reset = next ?? state.previous
        const event: SourceEvent =
          change && reset
            ? {
                key: [reset.id, change, reset.scheduled_for].join('/'),
                subject: reset.id,
                summary: 'Codex reset ' + change + ' · ' + source,
                data: { change, kind: reset.reset_type, scheduledFor: reset.scheduled_for, source },
                cursor: next,
              }
            : { key: null, subject: null, summary: '', data: null, cursor: next, checkpoint: true }

        return [[event], Option.some({ previous: next, first: false })] as const
      }),
    )
  },
})

export const codexResetsPlugin = (pollMinutes: number, windowHours: number, enabled = false) =>
  definePlugin({
    id: 'codex-resets',
    version: '0.1.0',
    operations: [resetStatus, savedReset, savedOptions, automaticResets],
    setup: Effect.gen(function* () {
      const read = yield* makeReader
      const scope = yield* Effect.scope
      const request = read(pollMinutes).pipe(Effect.provide(FetchHttpClient.layer))
      const latest = yield* Ref.make<Effect.Success<typeof request> | null>(null)
      const refresh = request.pipe(Effect.tap(value => Ref.set(latest, value)))
      const running = yield* Ref.make(false)

      const spawner = enabled ? yield* ChildProcessSpawner.ChildProcessSpawner : null
      const store = enabled ? yield* makeSaved : null
      const handle = yield* KernelHandle
      const profile = Effect.fn(function* (id: string) {
        const kernel = yield* handle.ready
        const accounts = yield* kernel.invoke(accountsList, { kind: 'codex', host: 'local' })
        const view = accounts.find(row => row.account.id === id)
        const account = view?.account
        if (!account?.enabled || account.host !== 'local' || account.kind !== 'codex' || !account.profileDir) return null
        const now = yield* Clock.currentTimeMillis
        const week = view?.quota?.state === 'known' ? view.quota.windows.find(window => window.kind === 'weekly') : undefined

        return {
          name: account.displayName,
          directory: account.profileDir,
          limit: account.maximums?.weekly ?? 100,
          refusedUntil: AccountHold.refusedUntil(view),
          week: week?.resetsAt && week.resetsAt > now ? { usedPercent: week.usedPercent, refillsAt: week.resetsAt } : null,
          lift: AccountHold.lift(kernel, id),
        }
      })
      /** What the tracker says for the rule: an old, missed or unread answer is unknown, never "no reset". */
      const news = refresh.pipe(
        Effect.map(cache => {
          if (cache.stale || cache.missed || !cache.last) return 'unknown' as const
          // A banked reset adds a saved one and leaves the week as it is: only a regular one is worth waiting for.
          return cache.last.data.scheduled_reset?.reset_type === 'regular' ? ('announced' as const) : ('none' as const)
        }),
      )
      const tell = (notice: Effect.Effect<unknown, unknown, Kernel>) =>
        handle.ready.pipe(
          Effect.flatMap(kernel => notice.pipe(Effect.provideService(Kernel, kernel))),
          Effect.ignore,
        )
      if (store && spawner) {
        const open = (directory: string) => openSession(directory, 'codex').pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
        const pass = sweep(store, { profile, news, open, tell })
        yield* Effect.forkScoped(pass.pipe(repeatWhileCurrent(handle, '1 minute')))
      }

      return [
        contribute(automaticResets).impl({
          name: 'automatic',
          run: t =>
            store ? Effect.flatMap(callerDecides, person => store.configure(t, person)).pipe(Effect.orElseSucceed(() => false)) : Effect.succeed(false),
        }),
        contribute(savedOptions).impl({
          name: 'available',
          run: ({ account }) => {
            if (!store || !spawner) return Effect.succeed(null)
            return Effect.gen(function* () {
              const kernel = yield* Kernel
              const rows = yield* kernel.invoke(accountsList, { kind: 'codex' })
              const row = rows.find(r => r.account.id === account)
              if (!row?.account.enabled || row.account.host !== 'local' || !row.account.profileDir) return null
              const session = yield* openSession(row.account.profileDir, 'codex')
              const options = yield* store.card(account, session, yield* news)
              const name = row.account.displayName
              const duplicate = rows.some(r => r.account.id !== account && r.account.displayName === name)

              return { ...options, name, email: duplicate ? (row.auth?.identity?.email ?? null) : null }
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.scoped,
              Effect.timeout('25 seconds'),
              Effect.orElseSucceed(() => null),
            )
          },
        }),
        contribute(savedReset).impl({
          name: 'saved',
          run: ({ action, ...t }) =>
            Effect.gen(function* () {
              if (!store || !spawner) return 'Saved resets are off. Ask a person to enable saved resets.'
              if (action === 'request') return yield* store.request(t)
              if (action === 'status') return yield* store.status(t)
              if (!(yield* callerDecides)) return 'Only a person can do this, in AI accounts, Usage.'
              if (action === 'cancel') return yield* store.cancel(t)
              const local = yield* profile(t.account)
              if (!local) return 'Not used: this account is off or on another machine. Turn it on, then try again.'
              const { left, answer } = yield* Effect.gen(function* () {
                return yield* store.use(t, yield* openSession(local.directory, 'codex'))
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.scoped,
                Effect.timeout('25 seconds'),
                // Whatever broke off, the stored state says whether the reset may have been sent.
                Effect.catch(() => Effect.map(store.status(t), status => ({ left: null, answer: status }))),
              )
              if (left !== null) {
                yield* tell(ResetNotice.used(local.name, 'person', left))
                yield* local.lift.pipe(Effect.ignore)
              }

              return answer
            }).pipe(Effect.orElseSucceed(() => 'Check the saved resets in Codex before you try again.')),
        }),
        whenLoaded(
          contribute(accountAnnouncement).finalize({
            name: 'tracker',
            map: () =>
              Effect.gen(function* () {
                const cache = yield* Ref.get(latest)
                const now = yield* Clock.currentTimeMillis
                if ((!cache || cache.retryAt <= now) && !(yield* Ref.getAndSet(running, true)))
                  yield* refresh.pipe(Effect.ensuring(Ref.set(running, false)), Effect.forkIn(scope))
                if (!cache) return null
                const scheduled = cache.last?.data.scheduled_reset
                if (!scheduled || !cache.last) return null
                const at = Date.parse(scheduled.scheduled_for)

                return {
                  kind: scheduled.reset_type,
                  at,
                  startsAt: at - windowHours * 3600000,
                  validUntil: cache.last.checkedAt + 2 * pollMinutes * 60000,
                  missed: cache.missed,
                }
              }),
          }),
        ),
        contribute(resetStatus).impl({
          name: 'tracker',
          run: () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const cache = yield* refresh
              const now = yield* Clock.currentTimeMillis
              const views = yield* kernel.invoke(accountsList, { kind: 'codex' }).pipe(Effect.option)
              const accounts = Option.isNone(views)
                ? null
                : views.value.map(({ account, quota }) => {
                    const week = quota?.state === 'known' ? quota.windows.find(window => window.kind === 'weekly') : undefined
                    return {
                      id: account.id,
                      weeklyRemainingPercent: week ? 100 - week.usedPercent : null,
                      weeklyResetsAt: week?.resetsAt ?? null,
                      checkedAt: quota?.checkedAt ?? null,
                    }
                  })

              return {
                source,
                checkedAt: cache.last?.checkedAt ?? null,
                ageMs: cache.last ? now - cache.last.checkedAt : null,
                stale: cache.stale,
                missed: cache.missed,
                windowHours,
                data: cache.last?.data ?? null,
                accounts,
              }
            }),
        }),
        whenLoaded(
          exposeTools({
            name: 'codex-resets',
            entries: [
              { _tag: 'Tool', operation: resetStatus.id },
              { _tag: 'Tool', operation: savedReset.id },
              { _tag: 'Tool', operation: savedOptions.id },
              { _tag: 'Tool', operation: automaticResets.id },
            ],
          }),
        ),
        ...changes.map(whenLoaded),
      ]
    }),
  })
