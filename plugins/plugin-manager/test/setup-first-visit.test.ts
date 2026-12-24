import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Option, Schema, Stream } from 'effect'
import { SetupFirstVisit } from '../src/ui/setup-first-visit.ts'

const thread = {
  id: 't-1',
  title: 'Apples',
  project: null,
  createdBy: { id: 'local', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
}

const ListInput = Schema.Struct({ includeArchived: Schema.optionalKey(Schema.Boolean) })

/** An installation that is not set up, with these threads and this `web.setupOpens`, recording the operations asked. */
const installation = (options: {
  readonly threads: ReadonlyArray<Omit<typeof thread, 'archivedAt'> & { readonly archivedAt: number | null }>
  readonly setting: 'first-visit' | 'never'
  readonly asked: Array<string>
}) =>
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) =>
      Effect.suspend(() => {
        options.asked.push(operation.id)
        if (operation.id === 'onboarding.status') return Schema.decodeUnknownEffect(operation.output)({ complete: false, steps: [] }).pipe(Effect.orDie)
        if (operation.id !== 'threads.list') return Effect.die(`no ${operation.id} in this test`)
        const { includeArchived } = Schema.decodeUnknownSync(ListInput)(input)
        const threads = options.threads.filter(each => includeArchived === true || each.archivedAt === null)
        return Schema.decodeUnknownEffect(operation.output)({ threads, next: null, empty: [] }).pipe(Effect.orDie)
      }),
    invokeById: operation =>
      Effect.sync(() => {
        options.asked.push(operation)
        return { settings: [{ value: options.setting }] }
      }),
    stream: operation => Stream.die(`no ${operation.id} in this test`),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/**
 * Which visit opens the setup page by itself: the host machine's browser on a brand-new installation, until the
 * installation's `web.setupOpens` says it was left. The browser walk is `setup-first-visit.system.test.ts`.
 */
describe('the setup page opens by itself', () => {
  const fresh = { setting: 'first-visit', complete: false, threads: 0, remote: false, owner: true } as const

  it('on a brand-new installation’s first visit, the default included', () => {
    assert.isTrue(SetupFirstVisit.opens(fresh))
    assert.isTrue(SetupFirstVisit.opens({ ...fresh, setting: undefined }), 'an unset setting is its default')
  })

  it('never once left, nor once set up, nor once a thread exists, nor for another machine’s browser', () => {
    assert.isFalse(SetupFirstVisit.opens({ ...fresh, setting: 'never' }), 'skipped or finished')
    assert.isFalse(SetupFirstVisit.opens({ ...fresh, complete: true }), 'nothing left to set up')
    assert.isFalse(SetupFirstVisit.opens({ ...fresh, threads: 1 }), 'someone already uses it')
    assert.isFalse(SetupFirstVisit.opens({ ...fresh, remote: true }), 'its steps are the host’s own')
  })

  it('only for the owner: an invited guest never gets the installation’s first-run setup, even on this machine', () => {
    assert.isTrue(SetupFirstVisit.owner(Option.some('owner')), 'the installation’s own participant')
    assert.isFalse(SetupFirstVisit.owner(Option.some('guest:inv_a:1')), 'an invitation’s guest')
    assert.isFalse(SetupFirstVisit.owner(Option.none()), 'a page that does not know who it speaks for yet')
    assert.isFalse(SetupFirstVisit.opens({ ...fresh, owner: SetupFirstVisit.owner(Option.some('guest:inv_a:1')) }), 'a fresh installation, a guest’s visit')
  })

  const visit = { remote: false, owner: true }

  // 2026-12-24: every load of a used installation asked `onboarding.status`, 6.9 s of answer for a check that draws nothing.
  it.effect('a used installation is asked for one thread, never for its setup state', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      assert.isFalse(yield* SetupFirstVisit.check(installation({ threads: [thread], setting: 'first-visit', asked }), visit))
      assert.deepStrictEqual(asked, ['threads.list'])
    }),
  )

  it.effect('an installation whose only threads are archived does not get setup again', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const archived = { ...thread, archivedAt: 2 }
      assert.isFalse(yield* SetupFirstVisit.check(installation({ threads: [archived], setting: 'first-visit', asked }), visit))
      assert.deepStrictEqual(asked, ['threads.list'])
    }),
  )

  it.effect('an installation with no thread still gets setup, until it was left once', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      assert.isTrue(yield* SetupFirstVisit.check(installation({ threads: [], setting: 'first-visit', asked }), visit))
      assert.deepStrictEqual(asked.toSorted(), ['config.get', 'onboarding.status', 'threads.list'])
      assert.isFalse(yield* SetupFirstVisit.check(installation({ threads: [], setting: 'never', asked }), visit))
    }),
  )

  it.effect('a guest’s or another machine’s visit asks nothing', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const fresh = installation({ threads: [], setting: 'first-visit', asked })
      assert.isFalse(yield* SetupFirstVisit.check(fresh, { remote: false, owner: false }))
      assert.isFalse(yield* SetupFirstVisit.check(fresh, { remote: true, owner: true }))
      assert.deepStrictEqual(asked, [])
    }),
  )
})
