import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeWorkService } from '@notrecode/work-service-contract/client'
import type { Backup } from '@notrecode/work-service-contract/contract'
import { Logger, Tracer, Clock, Console, Effect, FileSystem, Layer, Path, Redacted, Schema, type Scope } from 'effect'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { unstable_startWorker } from 'wrangler'
import { WorkBackup } from '../src/backup.ts'

/** The Worker and its Durable Object in local workerd, driven by the contract's own client, with invented items only. */

const setupCode = 'invented-setup-code-of-more-than-32-characters'
const day = 86_400_000

/** What a test asks the object's own tables: the ceiling rules are counted on rows, so the rows are what it checks. */
const Rows = Schema.Struct({ rows: Schema.Int })
const rowsOf = Schema.decodeUnknownSync(Rows)

/**
 * The Worker in `directory`, with whatever state that directory already holds: calling this twice over one directory
 * is a redeploy of the same workspace, which is what the setup code and the tokens have to survive.
 */
const booting = (directory: string, setup = setupCode) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(new URL('clock-worker.ts', import.meta.url))
    const config = path.join(directory, 'wrangler.json')
    yield* fs.writeFileString(
      config,
      JSON.stringify({
        name: 'notrecode-work-service-test',
        main,
        compatibility_date: '2026-11-01',
        durable_objects: { bindings: [{ name: 'WORK', class_name: 'ClockedWorkServiceObject' }] },
        migrations: [{ tag: 'v1', new_sqlite_classes: ['ClockedWorkServiceObject'] }],
        vars: { SETUP_CODE: setup, WORKSPACE: 'invented' },
      }),
    )
    const started = yield* Effect.promise(async () => {
      const worker = await unstable_startWorker({
        config,
        dev: { server: { port: 0 }, inspector: false, persist: path.join(directory, 'state'), logLevel: 'warn', watch: false, generateTypes: false },
      })
      await worker.ready
      return worker
    })
    // Disposed once, by `stop` when the test says so or at its end, whichever comes first.
    let live = true
    const stop = Effect.promise(async () => {
      if (!live) return
      live = false
      await started.dispose()
    })
    yield* Effect.addFinalizer(() => stop)
    const root = yield* Effect.promise(() => started.url)
    const url = new URL('/workspaces/invented', root).toString()
    const guest = yield* makeWorkService({ url })
    const asking = (token: Redacted.Redacted) => makeWorkService({ url, token })
    const join = (invitation: string) =>
      Effect.gen(function* () {
        const joined = yield* guest.send({ _tag: 'Join', invitation })

        return yield* asking(Redacted.make(joined.token))
      })

    return {
      url,
      guest,
      join,
      /** One more computer of the person behind `who`, asked for by that person. */
      another: (who: Service) => Effect.flatMap(who.send({ _tag: 'AddComputer' }), added => join(added.invitation)),
      asking,
      stop,
      rows: (query: Readonly<Record<string, string>>) =>
        Effect.promise(async () => {
          const address = new URL('/rows', root)
          for (const [key, value] of Object.entries(query)) address.searchParams.set(key, value)

          return rowsOf(await (await fetch(address)).json()).rows
        }),
      pass: (millis: number) => Effect.promise(() => fetch(new URL(`/clock?ahead=${String(millis)}`, root))),
    }
  })

const startWorker = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-work-service-' })
  const booted = yield* booting(directory)
  const joined = yield* booted.guest.send({ _tag: 'Join', invitation: setupCode })
  const maintainer = yield* booted.asking(Redacted.make(joined.token))
  const invite = (name: string, role: 'maintainer' | 'contributor' = 'contributor') =>
    Effect.gen(function* () {
      const invited = yield* maintainer.send({ _tag: 'Invite', name, role })

      return invited._tag === 'Invited' ? invited.invitation : assert.fail(`not invited: ${invited.reason}`)
    })

  return {
    ...booted,
    directory,
    token: joined.token,
    maintainer,
    invite,
    member: (name: string) => Effect.flatMap(invite(name), booted.join),
  }
})

const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient | FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)))

const invented = (count: number, text = 'Invented text. ') =>
  Array.from({ length: count }, (_, index) => ({
    id: `test${String(index).padStart(4, '0')}`,
    title: `Invented task ${String(index)}`,
    text: text.repeat(30),
  }))
const item = 'test0000'
const nothing: Backup = { format: 1, workspace: 'invented', version: 0, items: [], done: [], claims: [], members: [] }

type Service = Effect.Success<ReturnType<typeof makeWorkService>>
const take = (who: Service, operation: string) => who.send({ _tag: 'Take', item, operation })
const taken = (who: Service, operation: string) =>
  Effect.map(take(who, operation), answer =>
    answer._tag === 'Granted' ? { item, epoch: answer.epoch, number: answer.claim.number } : assert.fail(`not granted: ${answer._tag}`),
  )
const listed = (who: Service) => Effect.map(who.list(), answer => (answer._tag === 'List' ? answer : assert.fail('no list')))
const ended = { _tag: 'Refused', reason: 'claim-ended' } as const

/** Processor time the workerd of this test used so far, in ms, from Linux's own count (10 ms steps); else undefined. */
const workerdMillis = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists('/proc/self/stat'))) return undefined
  const stat = (pid: string) =>
    fs.readFileString(`/proc/${pid}/stat`).pipe(
      Effect.map(line => ({ pid, name: line.slice(line.indexOf('(') + 1, line.lastIndexOf(')')), rest: line.slice(line.lastIndexOf(')') + 2).split(' ') })),
      Effect.orElseSucceed(() => undefined),
    )
  const self = (yield* fs.readFileString('/proc/self/stat')).split(' ')[0]
  const all = yield* Effect.forEach(
    (yield* fs.readDirectory('/proc')).filter(name => /^\d+$/u.test(name)),
    stat,
    { concurrency: 32 },
  )
  const mine = all.flatMap(each => (each !== undefined && each.name === 'workerd' && each.rest[1] === self ? [each.rest] : []))

  return mine.length === 0 ? undefined : mine.reduce((sum, rest) => sum + 10 * (Number(rest[11]) + Number(rest[12])), 0)
})

describe('shared work service in workerd', () => {
  it.live(
    'one of two people who take at once gets the item, and an ended claim can write nothing more',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const ann = yield* service.member('ann')
          const bob = yield* service.member('bob')
          assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(3) }), {
            _tag: 'Published',
            version: 1,
          })
          assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: [] }), { _tag: 'Moved', version: 1 })

          const both = yield* Effect.all([take(ann, 'ann-take-1'), take(bob, 'bob-take-1')], { concurrency: 'unbounded' })
          assert.deepStrictEqual(both.map(answer => answer._tag).sort(), ['Granted', 'Held'])
          const annWon = both[0]._tag === 'Granted'
          const [first, second] = annWon ? [ann, bob] : [bob, ann]
          const operation = annWon ? 'ann-take-1' : 'bob-take-1'
          const old = yield* taken(first, operation)
          assert.strictEqual(old.number, 1, 'the same operation again answers the same claim')
          assert.strictEqual((yield* take(first, 'another-take'))._tag, 'Held', 'also for the person who holds it')

          const before = yield* listed(second)
          assert.deepStrictEqual(yield* second.list(before.tag), { _tag: 'Unchanged' })
          yield* service.pass(7 * day)
          assert.isNull((yield* listed(second)).items[0]?.claim)
          assert.deepStrictEqual(yield* first.send({ _tag: 'Extend', ...old }), ended)

          const next = yield* taken(second, 'second-take')
          assert.strictEqual(next.number, 2)
          for (const attempt of [
            first.send({ _tag: 'HandIn', ...old, pullRequest: 7 }),
            first.send({ _tag: 'GiveBack', ...old }),
            first.send({ _tag: 'HandIn', ...next, pullRequest: 7 }),
            first.send({ _tag: 'GiveBack', ...next }),
            second.send({ _tag: 'GiveBack', ...next, epoch: 'before-a-restore' }),
          ])
            assert.deepStrictEqual(yield* attempt, ended)
          assert.deepStrictEqual(yield* second.send({ _tag: 'GiveBack', ...next }), { _tag: 'GivenBack' })
          assert.deepStrictEqual(yield* take(second, 'second-take'), ended, 'a late retry does not take it again')
        }),
      ),
    60_000,
  )

  it.live(
    'a hand-in waits 14 days for the maintainer, then the item is free and names the pull request',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const ann = yield* service.member('ann')
          yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(1) })
          const claim = yield* taken(ann, 'ann-take-1')
          const handIn = ann.send({ _tag: 'HandIn', ...claim, pullRequest: 12 })
          const first = yield* handIn
          yield* service.pass(8 * day)
          assert.deepStrictEqual(yield* handIn, first, 'a retry does not move the deadline')
          assert.deepStrictEqual(yield* ann.send({ _tag: 'Extend', ...claim }), ended, 'only the maintainer extends it')
          assert.strictEqual((yield* service.maintainer.send({ _tag: 'Extend', ...claim }))._tag, 'Granted')
          yield* service.pass(13 * day)
          assert.strictEqual((yield* listed(ann)).items[0]?.claim?.state, 'handed-in')
          yield* service.pass(day)
          const free = (yield* listed(ann)).items[0]
          assert.deepStrictEqual([free?.claim, free?.pullRequest], [null, 12])

          assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'PublishDone', replaces: 1, ids: [item] }), {
            _tag: 'Published',
            version: 2,
          })
          assert.deepStrictEqual(yield* take(ann, 'ann-take-2'), { _tag: 'Refused', reason: 'done' })
          yield* service.maintainer.send({ _tag: 'PublishDone', replaces: 2, ids: [] })
          assert.strictEqual((yield* take(ann, 'ann-take-3'))._tag, 'Granted', 'a revert opens it again')
        }),
      ),
    60_000,
  )

  it.live(
    'a removed person loses every computer, claim and open invitation at once',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(1) })
          const status = <A, E extends { readonly status?: number }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.status)
          const invitation = yield* service.invite('ann')
          const ann = yield* service.join(invitation)
          assert.strictEqual(yield* status(service.join(invitation)), 401, 'an invitation works once')
          assert.strictEqual(yield* status(service.join(setupCode)), 401, 'the setup code ends with the first person')
          assert.strictEqual(yield* status(ann.send({ _tag: 'Invite', name: 'eve', role: 'maintainer' })), 403)
          assert.strictEqual(yield* status(ann.send({ _tag: 'Publish', replaces: 1, items: [] })), 403)
          assert.strictEqual(yield* status(service.guest.list()), 401)

          const laptop = yield* service.another(ann)
          const claim = yield* taken(ann, 'ann-take-1')
          assert.strictEqual((yield* laptop.send({ _tag: 'Extend', ...claim }))._tag, 'Granted', 'a person’s second computer writes too')
          const { invitation: open } = yield* ann.send({ _tag: 'AddComputer' })
          const second = yield* Effect.flatMap(service.invite('second', 'maintainer'), service.join)
          assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'Remove', name: 'ann' }), { _tag: 'Removed', claimsEnded: 1 })
          assert.deepStrictEqual(
            yield* Effect.all([status(ann.list()), status(laptop.list()), status(service.join(open)), status(laptop.send({ _tag: 'Extend', ...claim }))]),
            [401, 401, 401, 401],
          )
          assert.isNull((yield* listed(second)).items[0]?.claim)

          const late = yield* service.invite('late')
          yield* service.pass(7 * day)
          assert.strictEqual(yield* status(service.join(late)), 401, 'an invitation ends after 7 days')
          const byRemoved = yield* service.invite('eve')
          assert.strictEqual((yield* second.send({ _tag: 'Remove', name: 'maintainer' }))._tag, 'Removed')
          assert.strictEqual(yield* status(service.join(byRemoved)), 401, 'what a removed maintainer sent out ends too')
          assert.deepStrictEqual(yield* second.send({ _tag: 'Remove', name: 'second' }), { _tag: 'Refused', reason: 'last-maintainer' })
        }),
      ),
    60_000,
  )

  it.live(
    'a request without a token writes nothing, whatever it sends',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(2) })
          const before = yield* listed(service.maintainer)
          const status = <A, E extends { readonly status?: number }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.status)
          const stranger = (token?: string) => makeWorkService({ url: service.url, ...(token === undefined ? {} : { token: Redacted.make(token) }) })
          const made = yield* stranger('made-up-token')
          assert.deepStrictEqual(
            yield* Effect.all([
              status(service.guest.send({ _tag: 'Publish', replaces: 1, items: invented(1) })),
              status(service.guest.send({ _tag: 'Take', item, operation: 'stranger-take' })),
              status(service.guest.send({ _tag: 'Join', invitation: 'made-up-invitation' })),
              status(service.guest.list()),
              status(made.send({ _tag: 'PublishDone', replaces: 1, ids: [item] })),
              status(made.send({ _tag: 'Remove', name: 'maintainer' })),
            ]),
            [401, 401, 401, 401, 401, 401],
          )
          const after = yield* listed(service.maintainer)
          assert.strictEqual(after.version, before.version, 'no version moved')
          assert.strictEqual(after.items.length, before.items.length, 'no row was written')
          assert.isTrue(
            after.items.every(each => each.claim === null),
            'nothing was taken',
          )
        }),
      ),
    60_000,
  )

  it.live(
    'refuses another protocol, another workspace and a computer that asks too often',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const plain = (url: string, protocol: string) =>
            Effect.promise(() => fetch(url, { headers: { 'work-protocol': protocol } }).then(response => response.status))
          assert.strictEqual(yield* plain(`${service.url}/list`, '0'), 426)
          assert.strictEqual(yield* plain(`${service.url}-other/list`, '1'), 404)
          const ann = yield* service.member('ann')
          const asked = yield* Effect.forEach(Array.from({ length: 260 }), () => Effect.result(ann.list('none')), { concurrency: 20 })
          assert.isTrue(asked.some(answer => answer._tag === 'Failure' && answer.failure.status === 429))
          assert.strictEqual((yield* service.maintainer.list())._tag, 'List', 'the others go on')
        }),
      ),
    60_000,
  )

  it.live(
    'takes a list of 321 items in one request and prints what it cost',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const publish = (replaces: number, items: ReturnType<typeof invented>) => service.maintainer.send({ _tag: 'Publish', replaces, items })
          const measure = <E, R>(what: string, times: number, each: (round: number) => Effect.Effect<unknown, E, R>) =>
            Effect.gen(function* () {
              const [cpu, wall] = [yield* workerdMillis, yield* Clock.currentTimeMillis]
              for (let round = 0; round < times; round += 1) yield* each(round)
              const [cpuAfter, wallAfter] = [yield* workerdMillis, yield* Clock.currentTimeMillis]
              const used = cpu === undefined || cpuAfter === undefined ? 'unknown' : `${((cpuAfter - cpu) / times).toFixed(1)} ms`
              yield* Console.log(`work-service cost: ${what}: ${used} processor, ${((wallAfter - wall) / times).toFixed(1)} ms wall, mean of ${String(times)}`)
            })
          const lists = [invented(321), invented(321, 'Another text. ')] as const
          yield* measure('first publish of 321', 1, () => publish(0, lists[0]))
          assert.strictEqual((yield* listed(service.maintainer)).items.length, 321)
          assert.deepStrictEqual(yield* publish(1, lists[0]), { _tag: 'Published', version: 1 }, 'the same list again changes nothing')
          yield* measure('publish with all 321 changed', 30, round => publish(round + 1, lists[round % 2 === 0 ? 1 : 0]))
          // Another token is another count of requests per minute.
          const reader = yield* service.member('reader')
          yield* measure('publish with nothing changed', 30, () => publish(31, lists[0]))
          yield* measure('whole list', 30, () => reader.list())
          const { tag } = yield* listed(reader)
          yield* measure('unchanged list', 30, () => reader.list(tag))
          // The largest publish the contract and the request size allow: what the processor limit of the deploy has to fit.
          const whole = [
            invented(2_000, 'As long a text as one whole publish may carry. '),
            invented(2_000, 'Another text as long as one publish may carry. '),
          ] as const
          yield* measure('first publish of 2,000', 1, () => publish(31, whole[0]))
          yield* measure('publish with all 2,000 changed', 4, round => publish(round + 32, whole[round % 2 === 0 ? 1 : 0]))
          assert.strictEqual((yield* listed(reader)).items.length, 2_000)
          yield* measure('whole list of 2,000', 5, () => reader.list())
          // Stays in the Worker, so the rest of the lines above is the object's share.
          yield* measure('request the Worker answers alone', 30, () =>
            Effect.promise(() => fetch(`${service.url}-other/list`).then(response => response.text())),
          )
        }),
      ),
    60_000,
  )

  it.live(
    'each role can do only its own commands, and a removed person’s token does none of them',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const status = <A, E extends { readonly status?: number }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.status)
          const allowed = <A, E, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.result(ask), result => result._tag)
          yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(2) })
          const ann = yield* service.member('ann')
          const claim = yield* taken(ann, 'ann-take-1')
          const invitation = yield* service.invite('eve')

          // A contributor sends ids and numbers: the list, the people and the removal are the maintainer's.
          assert.deepStrictEqual(
            yield* Effect.all([
              status(ann.send({ _tag: 'Publish', replaces: 1, items: invented(1) })),
              status(ann.send({ _tag: 'PublishDone', replaces: 1, ids: [item] })),
              status(ann.send({ _tag: 'Invite', name: 'eve', role: 'contributor' })),
              status(ann.send({ _tag: 'Remove', name: 'maintainer' })),
              status(ann.send({ _tag: 'People' })),
              status(ann.send({ _tag: 'Export' })),
              status(ann.send({ _tag: 'Restore', backup: nothing })),
            ]),
            [403, 403, 403, 403, 403, 403, 403],
          )
          assert.deepStrictEqual(
            yield* Effect.all([
              allowed(ann.list()),
              allowed(take(ann, 'ann-take-2')),
              allowed(ann.send({ _tag: 'Extend', ...claim })),
              allowed(ann.send({ _tag: 'HandIn', ...claim, pullRequest: 3 })),
              allowed(ann.send({ _tag: 'GiveBack', ...claim })),
              allowed(ann.send({ _tag: 'AddComputer' })),
              allowed(ann.send({ _tag: 'EndOtherComputers' })),
            ]),
            ['Success', 'Success', 'Success', 'Success', 'Success', 'Success', 'Success'],
            'everything else answers, whatever it decides',
          )
          // Every maintainer command, from the person who may: none is refused for its role.
          assert.deepStrictEqual(
            yield* Effect.all([
              allowed(service.maintainer.send({ _tag: 'Publish', replaces: 1, items: invented(2) })),
              allowed(service.maintainer.send({ _tag: 'PublishDone', replaces: 2, ids: [] })),
              allowed(service.maintainer.send({ _tag: 'Invite', name: 'eve', role: 'contributor' })),
              allowed(service.maintainer.send({ _tag: 'Remove', name: 'eve' })),
            ]),
            ['Success', 'Success', 'Success', 'Success'],
          )

          // Removed, every command is a 401 with the token she still holds, ids and all.
          yield* service.maintainer.send({ _tag: 'Remove', name: 'ann' })
          const next = yield* taken(service.maintainer, 'maintainer-take')
          assert.deepStrictEqual(
            yield* Effect.all([
              status(ann.list()),
              status(ann.send({ _tag: 'Publish', replaces: 1, items: invented(1) })),
              status(ann.send({ _tag: 'PublishDone', replaces: 1, ids: [item] })),
              status(take(ann, 'ann-take-3')),
              status(ann.send({ _tag: 'Extend', ...claim })),
              status(ann.send({ _tag: 'HandIn', ...next, pullRequest: 4 })),
              status(ann.send({ _tag: 'GiveBack', ...next })),
              status(ann.send({ _tag: 'Invite', name: 'eve', role: 'contributor' })),
              status(ann.send({ _tag: 'Remove', name: 'maintainer' })),
              status(ann.send({ _tag: 'AddComputer' })),
              status(ann.send({ _tag: 'EndOtherComputers' })),
              status(ann.send({ _tag: 'People' })),
              status(ann.send({ _tag: 'Export' })),
              status(ann.send({ _tag: 'Restore', backup: nothing })),
              status(ann.send({ _tag: 'Join', invitation })),
            ]),
            [401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401],
          )
        }),
      ),
    60_000,
  )

  it.live(
    'two people using one invitation at once make one member, and the setup code is dead after a redeploy too',
    () =>
      run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-work-service-redeploy-' })
          const status = <A, E extends { readonly status?: number }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.status)

          const first = yield* booting(directory)
          const joined = yield* first.guest.send({ _tag: 'Join', invitation: setupCode })
          const maintainer = yield* first.asking(Redacted.make(joined.token))
          const invitation = yield* Effect.map(maintainer.send({ _tag: 'Invite', name: 'ann', role: 'contributor' }), invited =>
            invited._tag === 'Invited' ? invited.invitation : assert.fail(`not invited: ${invited.reason}`),
          )

          const both = yield* Effect.all([Effect.result(first.join(invitation)), Effect.result(first.join(invitation))], { concurrency: 'unbounded' })
          assert.strictEqual(both.filter(each => each._tag === 'Success').length, 1, 'one invitation, one member')
          const refusedOne = both.find(each => each._tag === 'Failure')
          assert.strictEqual(refusedOne?._tag === 'Failure' ? refusedOne.failure.status : undefined, 401, 'the other is told it was used')
          // One member and not two: a second removal of that name finds nobody.
          assert.deepStrictEqual(yield* maintainer.send({ _tag: 'Remove', name: 'ann' }), { _tag: 'Removed', claimsEnded: 0 })
          assert.deepStrictEqual(yield* maintainer.send({ _tag: 'Remove', name: 'ann' }), { _tag: 'Refused', reason: 'not-a-member' })

          // The same workspace, booted again over its own state: the deploy is new, the rows are not.
          yield* first.stop
          const again = yield* booting(directory)
          assert.strictEqual(yield* status(again.guest.send({ _tag: 'Join', invitation: setupCode })), 401, 'the setup code stays dead')
          assert.strictEqual(yield* status(again.guest.send({ _tag: 'Join', invitation })), 401, 'and the used invitation too')
          const kept = yield* again.asking(Redacted.make(joined.token))
          assert.strictEqual((yield* kept.list())._tag, 'List', 'the maintainer’s token still reads the same workspace')
          assert.strictEqual((yield* kept.send({ _tag: 'Publish', replaces: 0, items: invented(1) }))._tag, 'Published', 'and still writes to it')
        }),
      ),
    120_000,
  )

  it.live(
    'the whole workspace is bounded: past the bound it is a refusal, and no row of it is stored',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ id: String(index).padStart(8, '0'), title: 't', text: '' }))
          const raw = (body: string) =>
            Effect.promise(async () => {
              const response = await fetch(`${service.url}/command`, {
                method: 'POST',
                headers: { 'work-protocol': '1', authorization: `Bearer ${service.token}` },
                body,
              })

              return { status: response.status, body: await response.text() }
            })

          assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: ids(2_000) }), { _tag: 'Published', version: 1 })
          assert.strictEqual((yield* listed(service.maintainer)).items.length, 2_000, 'two thousand items are the whole of it')

          // A client cannot even build one item more: the contract is the first bound.
          assert.isTrue(
            (yield* Effect.exit(Effect.sync(() => service.maintainer.send({ _tag: 'Publish', replaces: 1, items: ids(2_001) }))))._tag === 'Failure',
            'the contract refuses the command',
          )
          // A caller who writes the body itself is refused by the service, and nothing of it is written.
          assert.deepStrictEqual(
            yield* Effect.all([
              raw(JSON.stringify({ _tag: 'Publish', replaces: 1, items: ids(2_001) })),
              raw(JSON.stringify({ _tag: 'Publish', replaces: 1, items: [{ id: '00000000', title: 't', text: 'x'.repeat(8_001) }] })),
              raw(JSON.stringify({ _tag: 'Publish', replaces: 1, items: [{ id: '00000000', title: 'x'.repeat(301), text: '' }] })),
              raw(JSON.stringify({ _tag: 'PublishDone', replaces: 1, ids: ids(20_001).map(each => each.id) })),
            ]),
            [
              { status: 400, body: '{"message":"The work service does not understand this request.","hint":"Update your tool, then try again."}' },
              { status: 400, body: '{"message":"The work service does not understand this request.","hint":"Update your tool, then try again."}' },
              { status: 400, body: '{"message":"The work service does not understand this request.","hint":"Update your tool, then try again."}' },
              { status: 400, body: '{"message":"The work service does not understand this request.","hint":"Update your tool, then try again."}' },
            ],
          )
          const after = yield* listed(service.maintainer)
          assert.deepStrictEqual([after.version, after.items.length], [1, 2_000], 'the list did not move and no row came of it')
        }),
      ),
    120_000,
  )

  it.live(
    'no answer, and no error a client builds, carries the token, the invitation or the setup code it was sent',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const madeUpToken = 'synth-token-9f5a2c'
          const madeUpInvitation = 'synth-invitation-4b7d'
          const secrets = [
            { what: 'a made-up token', value: madeUpToken },
            { what: 'a made-up invitation', value: madeUpInvitation },
            { what: 'the setup code', value: setupCode },
            { what: 'a real token', value: service.token },
          ] as const
          const raw = (path: string, init: RequestInit) =>
            Effect.promise(async () => {
              const response = await fetch(`${service.url}${path}`, init)

              return { status: response.status, body: await response.text() }
            })
          const answers = yield* Effect.all([
            raw('/list', { headers: { 'work-protocol': '1', authorization: `Bearer ${madeUpToken}` } }),
            raw('/list', { headers: { 'work-protocol': '1' } }),
            raw('/command', { method: 'POST', headers: { 'work-protocol': '1' }, body: JSON.stringify({ _tag: 'Join', invitation: madeUpInvitation }) }),
            raw('/command', {
              method: 'POST',
              headers: { 'work-protocol': '1', authorization: `Bearer ${service.token}` },
              body: JSON.stringify({ _tag: 'Nonsense', note: madeUpInvitation }),
            }),
            raw('/command', {
              method: 'POST',
              headers: { 'work-protocol': '1', authorization: `Bearer ${service.token}` },
              body: JSON.stringify({ _tag: 'Join', invitation: madeUpInvitation }),
            }),
            raw('/command', { method: 'POST', headers: { 'work-protocol': '0', authorization: `Bearer ${madeUpToken}` }, body: '{}' }),
            raw('/command/other', { method: 'POST', headers: { 'work-protocol': '1', authorization: `Bearer ${madeUpToken}` }, body: '{}' }),
          ])
          assert.deepStrictEqual(
            answers.map(answer => answer.status),
            [401, 401, 401, 400, 401, 426, 404],
          )
          for (const secret of secrets)
            for (const answer of answers) assert.isFalse(answer.body.includes(secret.value), `an answer carries ${secret.what}: ${answer.body}`)

          // The same for what a client keeps and what it says when the call fails.
          const stranger = yield* makeWorkService({ url: service.url, token: Redacted.make(madeUpToken) })
          const said = yield* Effect.flip(stranger.list())
          assert.isFalse(`${said.message} ${said.hint}`.includes(madeUpToken))
          assert.isFalse(JSON.stringify(stranger).includes(madeUpToken), 'the client holds the token, and says nothing of it')
          assert.isFalse(String(Redacted.make(madeUpToken)).includes(madeUpToken), 'even printed plainly a redacted token stays hidden')
        }),
      ),
    60_000,
  )

  it.live(
    'an item keeps five claims, the number goes on from where it was, and a write naming a deleted one is refused',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(1) })
          const ann = yield* service.member('ann')
          const first = yield* taken(ann, 'ann-take-1')
          yield* ann.send({ _tag: 'GiveBack', ...first })
          for (let round = 2; round <= 7; round += 1) {
            const next = yield* taken(ann, `ann-take-${String(round)}`)
            assert.strictEqual(next.number, round, 'the number rises by one, never back to an old row')
            if (round < 7) yield* ann.send({ _tag: 'GiveBack', ...next })
          }
          assert.strictEqual(yield* service.rows({ table: 'claims', item }), 5, 'five rows are what an item keeps')

          const retry = yield* taken(ann, 'ann-take-7')
          assert.strictEqual(retry.number, 7, 'the current operation still answers the same claim')
          assert.deepStrictEqual(yield* ann.send({ _tag: 'HandIn', ...first, pullRequest: 9 }), ended, 'a write naming a claim whose row is gone is refused')
          assert.strictEqual(yield* service.rows({ table: 'claims', item }), 5, 'and it added no row')
        }),
      ),
    60_000,
  )

  it.live(
    'a full workspace says so: a hundred people, a hundred open invitations, five tokens a person',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const status = <A, E extends { readonly status?: number }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.status)
          const said = <A, E extends { readonly hint?: string }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.hint ?? '')
          const name = (prefix: string, index: number) => `${prefix}${String(index).padStart(2, '0')}`

          // A hundred people: the setup code made the first, so ninety-nine more fill it.
          const invitations: string[] = []
          for (let index = 0; index < 99; index += 1) {
            invitations.push(yield* service.invite(name('p', index)))
            if (index === 50) yield* service.pass(60_000)
          }
          for (const invitation of invitations) yield* service.join(invitation)
          assert.strictEqual(yield* service.rows({ table: 'members' }), 100, 'a hundred people are the whole of it')
          const oneTooMany = yield* service.invite('one-more')
          assert.strictEqual(yield* status(service.join(oneTooMany)), 409, 'the hundred and first is refused')
          assert.include(yield* said(service.join(oneTooMany)), 'remove someone', 'and says what to do about it')

          // A hundred open invitations: the one the full workspace kept alive above is one of them.
          yield* service.pass(60_000)
          let open = yield* service.rows({ table: 'invitations' })
          let made = 0
          while (open < 100) {
            yield* service.invite(name('q', made))
            made += 1
            open = yield* service.rows({ table: 'invitations' })
            if (made % 60 === 0) yield* service.pass(60_000)
          }
          assert.strictEqual(open, 100, 'a hundred open invitations are the whole of it')
          assert.strictEqual(yield* status(service.invite('over')), 409, 'the hundred and first invitation is refused')
          assert.include(yield* said(service.invite('over')), 'wait 7 days', 'and says what to do about it')

          // Room for the token rounds: a removed person makes room, and so does an invitation taken back.
          yield* service.pass(60_000)
          for (let index = 10; index < 99; index += 1) {
            yield* service.maintainer.send({ _tag: 'Remove', name: name('p', index) })
            if (index < 20) yield* service.maintainer.send({ _tag: 'Remove', name: name('q', index) })
            if (index === 60) yield* service.pass(60_000)
          }

          // Five tokens a person, the oldest dropped: the sixth computer takes the first one's place.
          yield* service.pass(60_000)
          const first = yield* service.member('six')
          let newest = yield* service.another(first)
          for (let round = 0; round < 4; round += 1) newest = yield* service.another(newest)
          assert.strictEqual(yield* service.rows({ table: 'tokens', name: 'six' }), 5, 'five tokens are what a person keeps')
          assert.strictEqual(yield* status(first.list()), 401, 'the oldest computer is out')
          assert.strictEqual((yield* newest.list())._tag, 'List', 'the newest works')
        }),
      ),
    120_000,
  )

  it.live(
    'a person’s name stays theirs: only they add a computer, and the maintainer sees who is in',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const status = <A, E extends { readonly status?: number }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.status)
          const [early, late] = [yield* service.invite('second', 'maintainer'), yield* service.invite('second', 'maintainer')]
          const second = yield* service.join(early)
          assert.strictEqual(yield* status(service.join(late)), 401, 'another invitation of that name does not join as the person')
          const taken_ = { _tag: 'Refused', reason: 'already-a-member' } as const
          for (const role of ['maintainer', 'contributor'] as const) {
            assert.deepStrictEqual(yield* second.send({ _tag: 'Invite', name: 'maintainer', role }), taken_)
            assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'Invite', name: 'second', role }), taken_)
          }

          const ann = yield* Effect.flatMap(second.send({ _tag: 'Invite', name: 'ann', role: 'contributor' }), invited =>
            invited._tag === 'Invited' ? service.join(invited.invitation) : assert.fail(invited.reason),
          )
          const { invitation: replaced } = yield* ann.send({ _tag: 'AddComputer' })
          const added = yield* service.another(ann)
          assert.strictEqual(yield* status(service.join(replaced)), 401, 'the newest invitation of one’s own is the one that works')
          assert.strictEqual((yield* added.list())._tag, 'List')
          assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'People' }), {
            _tag: 'People',
            people: [
              { name: 'ann', role: 'contributor', computers: 2, invitedBy: 'second' },
              { name: 'maintainer', role: 'maintainer', computers: 1, invitedBy: null },
              { name: 'second', role: 'maintainer', computers: 1, invitedBy: 'maintainer' },
            ],
          })
        }),
      ),
    60_000,
  )

  it.live(
    'a person ends their other computers and keeps this one, its claims and everybody else',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const status = <A, E extends { readonly status?: number }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.status)
          yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(1) })
          const bob = yield* service.member('bob')
          const ann = yield* service.member('ann')
          const claim = yield* taken(ann, 'ann-take-1')
          const [laptop, phone] = [yield* service.another(ann), yield* service.another(ann)]
          const { invitation: open } = yield* phone.send({ _tag: 'AddComputer' })
          assert.deepStrictEqual(yield* laptop.send({ _tag: 'EndOtherComputers' }), { _tag: 'ComputersEnded', computers: 2 })
          assert.deepStrictEqual(yield* Effect.all([status(ann.list()), status(phone.list()), status(service.join(open))]), [401, 401, 401])
          assert.strictEqual((yield* laptop.send({ _tag: 'Extend', ...claim }))._tag, 'Granted', 'the claim is the person’s, not the computer’s')
          assert.strictEqual((yield* bob.list())._tag, 'List')
          assert.deepStrictEqual(yield* laptop.send({ _tag: 'EndOtherComputers' }), { _tag: 'ComputersEnded', computers: 0 })
        }),
      ),
    60_000,
  )

  it.live(
    'a contributor holds five items at once, and work that is given back or done makes room',
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* startWorker
          const list = invented(8)
          const takes = (who: Service, index: number) => who.send({ _tag: 'Take', item: list[index]?.id ?? '', operation: `take-number-${String(index)}` })
          yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: list })
          const ann = yield* service.member('ann')
          const first = yield* taken(ann, 'take-number-0')
          for (let index = 1; index < 5; index += 1) assert.strictEqual((yield* takes(ann, index))._tag, 'Granted')
          const enough = { _tag: 'Refused', reason: 'too-many-claims' } as const
          assert.deepStrictEqual(yield* takes(ann, 5), enough)
          assert.strictEqual((yield* takes(ann, 4))._tag, 'Granted', 'a repeated take still answers its claim')
          yield* ann.send({ _tag: 'HandIn', ...first, pullRequest: 5 })
          assert.deepStrictEqual(yield* takes(ann, 5), enough, 'a hand-in waits for the maintainer and still counts')
          yield* service.maintainer.send({ _tag: 'PublishDone', replaces: 1, ids: [item] })
          assert.strictEqual((yield* takes(ann, 5))._tag, 'Granted', 'done work does not count')
          assert.deepStrictEqual(yield* takes(ann, 6), enough)
          yield* service.pass(7 * day)
          assert.strictEqual((yield* takes(ann, 6))._tag, 'Granted', 'nor does a claim that ran out')
          for (let index = 1; index < 6; index += 1) assert.strictEqual((yield* takes(service.maintainer, index))._tag, 'Granted')
          assert.strictEqual((yield* takes(service.maintainer, 7))._tag, 'Granted', 'a maintainer has no such limit')
        }),
      ),
    60_000,
  )

  it.live(
    'a setup code under 32 characters makes nobody a maintainer',
    () =>
      run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-work-service-short-' })
          const short = 'x'.repeat(31)
          const service = yield* booting(directory, short)
          const failed = yield* Effect.flip(service.guest.send({ _tag: 'Join', invitation: short }))
          assert.strictEqual(failed.status, 401)
          assert.strictEqual(yield* service.rows({ table: 'members' }), 0)
        }),
      ),
    60_000,
  )

  it.live(
    'a restore writes nothing into a used workspace, from another workspace, or from a damaged or newer file',
    () =>
      run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const service = yield* startWorker
          const file = (name: string) => `${service.directory}/${name}`
          const said = (name: string) => Effect.map(Effect.flip(WorkBackup.bringBack(service.maintainer, file(name))), error => error.message)
          const empty = yield* service.maintainer.send({ _tag: 'Export' })
          const claim = { item, number: 1, member: 'nobody', operation: 'nobody-1', state: 'taken' as const, endsAt: 1, pullRequest: null }
          const good: Backup = { ...nothing, version: 1, items: invented(1) }
          yield* fs.writeFileString(file('other.json'), JSON.stringify({ ...good, workspace: 'another' }))
          yield* fs.writeFileString(file('orphan.json'), JSON.stringify({ ...good, claims: [claim] }))
          yield* fs.writeFileString(file('twice.json'), JSON.stringify({ ...good, items: [...invented(1), ...invented(1)] }))
          yield* fs.writeFileString(file('cut.json'), JSON.stringify(good).slice(0, -20))
          yield* fs.writeFileString(file('newer.json'), JSON.stringify({ ...good, format: 2 }))
          yield* fs.writeFileString(file('good.json'), JSON.stringify(good))

          assert.include(yield* said('other.json'), 'another workspace')
          assert.include(yield* said('orphan.json'), 'do not fit together')
          assert.include(yield* said('twice.json'), 'do not fit together')
          assert.include(yield* said('cut.json'), 'damaged')
          assert.include(yield* said('newer.json'), 'newer version')
          assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'Export' }), empty, 'nothing of them was written')

          // One item, one finished id or one more person: each alone makes the workspace a used one.
          yield* service.member('ann')
          assert.include(yield* said('good.json'), 'holds something already')
          yield* service.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(2) })
          const used = yield* service.maintainer.send({ _tag: 'Export' })
          assert.include(yield* said('good.json'), 'holds something already')
          assert.deepStrictEqual(yield* service.maintainer.send({ _tag: 'Export' }), used, 'and it keeps what it holds')
        }),
      ),
    120_000,
  )

  it.live(
    'an exported workspace comes back in an empty one: the same rows, access for the restorer alone, every item free',
    () =>
      run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const status = <A, E extends { readonly status?: number }, R>(ask: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(ask), error => error.status)
          const old = yield* startWorker
          yield* old.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(4) })
          yield* old.maintainer.send({ _tag: 'PublishDone', replaces: 1, ids: ['test0003'] })
          const ann = yield* old.member('ann')
          const bob = yield* old.member('bob')
          const annToken = yield* Effect.flatMap(ann.send({ _tag: 'AddComputer' }), added => old.guest.send({ _tag: 'Join', invitation: added.invitation }))
          const held = yield* taken(ann, 'ann-take-1')
          const second = yield* bob.send({ _tag: 'Take', item: 'test0001', operation: 'bob-take-1' })
          if (second._tag !== 'Granted') return assert.fail('not granted')
          yield* bob.send({ _tag: 'HandIn', item: 'test0001', epoch: second.epoch, number: second.claim.number, pullRequest: 7 })
          const own = yield* old.maintainer.send({ _tag: 'Take', item: 'test0002', operation: 'own-take-1' })
          if (own._tag !== 'Granted') return assert.fail('not granted')
          yield* old.member('eve')
          yield* old.maintainer.send({ _tag: 'Remove', name: 'eve' })
          const pending = yield* old.invite('zoe')

          const file = `${old.directory}/backup.json`
          assert.deepStrictEqual(yield* WorkBackup.save(old.maintainer, file), { file, items: 4, people: 3 })
          const written = yield* fs.readFileString(file)
          assert.isFalse(
            [old.token, annToken.token, pending, setupCode].some(secret => written.includes(secret)),
            'no token, invitation or setup code is in the file',
          )
          assert.isFalse(/[0-9a-f]{64}/u.test(written), 'and no hash of one')
          assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600, 'only its owner reads it')
          assert.include((yield* Effect.flip(WorkBackup.save(old.maintainer, file))).message, 'was not written')
          assert.strictEqual(yield* fs.readFileString(file), written, 'an older backup is never written over')
          yield* fs.makeDirectory(`${old.directory}/checkout/.git`, { recursive: true })
          assert.include((yield* Effect.flip(WorkBackup.save(old.maintainer, `${old.directory}/checkout/backup.json`))).message, 'inside the repository')
          assert.isFalse(yield* fs.exists(`${old.directory}/checkout/backup.json`))
          const { backup: before } = yield* old.maintainer.send({ _tag: 'Export' })
          const listBefore = yield* listed(old.maintainer)
          yield* old.stop

          const fresh = yield* startWorker
          assert.deepStrictEqual(yield* WorkBackup.bringBack(fresh.maintainer, file), {
            items: 4,
            toInvite: [
              { name: 'ann', role: 'contributor' },
              { name: 'bob', role: 'contributor' },
            ],
          })

          // Row for row the same, but for access: the others are names only, and what they held has ended.
          const { backup: after } = yield* fresh.maintainer.send({ _tag: 'Export' })
          assert.deepStrictEqual([after.items, after.done, after.version], [before.items, before.done, before.version])
          assert.deepStrictEqual(
            after.members,
            before.members.map(each => ({ ...each, active: each.name === 'maintainer' })),
          )
          const keeper = before.members.find(each => each.name === 'maintainer')?.id
          assert.deepStrictEqual(
            after.claims.map(({ endsAt: _, ...each }) => each),
            before.claims.map(({ endsAt: _, ...each }) => (each.member === keeper ? each : { ...each, state: 'ended' as const })),
          )
          const list = yield* listed(fresh.maintainer)
          assert.deepStrictEqual(
            list.items.map(each => [each.id, each.done, each.claim?.holder ?? null, each.pullRequest]),
            [
              ['test0000', false, null, null],
              ['test0001', false, null, 7],
              ['test0002', false, 'maintainer', null],
              ['test0003', true, null, null],
            ],
          )

          // No token from before opens it; the one maintainer is in.
          for (const token of [old.token, annToken.token]) assert.strictEqual(yield* status((yield* fresh.asking(Redacted.make(token))).list()), 401)
          assert.strictEqual(yield* status(fresh.guest.send({ _tag: 'Join', invitation: pending })), 401)
          assert.deepStrictEqual(
            (yield* fresh.maintainer.send({ _tag: 'People' })).people.map(each => each.name),
            ['maintainer'],
          )

          // A late write names the old epoch: refused, for the maintainer whose claim is still live too.
          assert.notStrictEqual(list.epoch, listBefore.epoch)
          const late = { item: 'test0002', epoch: own.epoch, number: own.claim.number }
          assert.deepStrictEqual(yield* fresh.maintainer.send({ _tag: 'Extend', ...late }), ended)
          assert.strictEqual((yield* fresh.maintainer.send({ _tag: 'Extend', ...late, epoch: list.epoch }))._tag, 'Granted')

          // Invited again under the same name, a person takes the item anew, with the number after the old one.
          const back = yield* fresh.member('ann')
          assert.deepStrictEqual(yield* back.send({ _tag: 'Extend', ...held }), ended)
          assert.strictEqual((yield* taken(back, 'ann-take-1')).number, held.number + 1)
        }),
      ),
    120_000,
  )
})

it.live('Work keeps the last verified installation connection across restarts', () =>
  run(
    Effect.gen(function* () {
      const { sharedClient } = yield* Effect.promise(() => import('@notrecode/shared-work/client'))
      const worker = yield* startWorker
      const restart = () => sharedClient(worker.directory, () => Effect.succeed(Redacted.make(worker.token)))
      const connection = { address: new URL(worker.url).origin, workspace: 'invented', alias: 'secret:TEST' }
      yield* restart().connect(connection)
      assert.isTrue(yield* Effect.isFailure(restart().connect({ ...connection, workspace: 'missing' })))
      assert.deepEqual((yield* restart().list).items, [])
      yield* restart().disconnect
      assert.isTrue(yield* Effect.isFailure(restart().list))
    }),
  ),
)
it.live('Share preserves existing tasks and refuses stale text and list versions', () =>
  run(
    Effect.gen(function* () {
      const { sharedClient } = yield* Effect.promise(() => import('@notrecode/shared-work/client'))
      const worker = yield* startWorker
      const client = sharedClient(worker.directory, () => Effect.succeed(Redacted.make(worker.token)))
      yield* client.connect({ address: new URL(worker.url).origin, workspace: 'invented', alias: 'secret:TEST' })
      yield* worker.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(1) })
      const items = [{ id: 'bbbb0002', title: 'Second', text: 'Approved text' }]
      const review = { ...(yield* client.preview), publicItems: items }
      assert.isTrue(yield* Effect.isFailure(client.share(review, [{ ...items[0]!, text: 'Changed' }])))
      assert.strictEqual((yield* client.list).items.length, 1)
      yield* worker.maintainer.send({ _tag: 'Publish', replaces: review.version, items: invented(2) })
      assert.isTrue(yield* Effect.isFailure(client.share(review, items)))
      assert.strictEqual((yield* client.list).items.length, 2)
      yield* client.share({ ...(yield* client.preview), publicItems: items }, items)
      assert.deepEqual((yield* client.list).items.map(({ id }) => id).sort(), ['bbbb0002', 'test0000', 'test0001'])
    }),
  ),
)

it.live('protected invitation joins once and only the reference survives restart in settings', () => {
  const told: string[] = []
  const tracer = Tracer.make({
    span: options => {
      const span = new Tracer.NativeSpan(options)
      const end = span.end.bind(span)
      span.end = (at, exit) => {
        told.push(JSON.stringify([options.name, [...span.attributes], span.events]))
        end(at, exit)
      }

      return span
    },
  })
  const logger = Logger.make<unknown, void>(line => {
    told.push(JSON.stringify(line.message))
  })

  return run(
    Effect.gen(function* () {
      const { sharedClient } = yield* Effect.promise(() => import('@notrecode/shared-work/client'))
      const worker = yield* startWorker
      const owner = sharedClient(worker.directory, () => Effect.succeed(Redacted.make(worker.token)))
      yield* owner.connect({ address: new URL(worker.url).origin, workspace: 'invented', alias: 'secret:TEST' })
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const fields: Array<Redacted.Redacted<string>> = []
      const show = (value: Redacted.Redacted<string>) =>
        Effect.sync(() => {
          fields.push(value)
        })
      const invited = yield* owner.invite('sam', show)
      const link = fields[0] ?? assert.fail('no link')
      const store = (value: Redacted.Redacted<string>) =>
        fs.writeFileString(home + '/TOKEN', Redacted.value(value), { mode: 0o600 }).pipe(Effect.as('secret:TOKEN'))
      const restart = () => sharedClient(home, () => fs.readFileString(home + '/TOKEN').pipe(Effect.map(Redacted.make)))
      const joined = yield* restart().join(link, store, show)
      assert.strictEqual(fields.length, 2)
      assert.strictEqual(joined.name, 'sam')
      assert.isTrue(yield* Effect.isFailure(restart().join(link, store, show)))
      assert.strictEqual(fields.length, 2)
      assert.deepEqual((yield* restart().list).items, [])
      assert.isTrue(told.length > 0)
      const output = JSON.stringify([invited, joined, fields, told, yield* fs.readFileString(home + '/shared-work.json')])
      assert.isFalse(/work-(?:token|invitation)-[a-f0-9]{64}/u.test(output))
    }).pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
  )
})

it.live('shared work retries the winning take and hands in only for that claim', () =>
  run(
    Effect.gen(function* () {
      const { sharedClient } = yield* Effect.promise(() => import('@notrecode/shared-work/client'))
      const worker = yield* startWorker
      yield* worker.maintainer.send({ _tag: 'Publish', replaces: 0, items: invented(1) })
      const member = Effect.fn('test member join')(function* (name: string) {
        const fs = yield* FileSystem.FileSystem
        const invitation = yield* worker.invite(name)
        const joined = yield* worker.guest.send({ _tag: 'Join', invitation })
        const client = sharedClient(yield* fs.makeTempDirectoryScoped(), () => Effect.succeed(Redacted.make(joined.token)))
        yield* client.connect({ address: new URL(worker.url).origin, workspace: 'invented', alias: 'secret:TEST' })

        return client
      })
      const a = yield* member('ann')
      const b = yield* member('bob')
      const request = { item, operation: 'attempt-01' }
      const [first, second] = yield* Effect.all([a.take(request), b.take(request)], { concurrency: 2 })
      const winner = first._tag === 'Granted' ? a : b
      const granted = first._tag === 'Granted' ? first : second
      assert.strictEqual(first._tag === 'Granted' ? second._tag : first._tag, 'Held')
      if (granted._tag !== 'Granted') return assert.fail('no winner')
      assert.deepEqual(yield* winner.take(request), granted)
      const submission = { item, epoch: granted.epoch, number: granted.claim.number, pullRequest: 42 }
      assert.isTrue(yield* Effect.isFailure(winner.handIn({ ...submission, pullRequest: 0 })))
      assert.strictEqual((yield* winner.handIn({ ...submission, epoch: 'stale' }))._tag, 'Refused')
      assert.strictEqual((yield* winner.handIn(submission))._tag, 'Granted')
      assert.strictEqual((yield* listed(worker.maintainer)).items[0]?.pullRequest, 42)
    }),
  ),
)

it.live('shared rows need no checkout and show availability, holder, expiry and pull request', () =>
  run(
    Effect.gen(function* () {
      const { sharedClient } = yield* Effect.promise(() => import('@notrecode/shared-work/client'))
      const worker = yield* startWorker
      const client = sharedClient(worker.directory, () => Effect.succeed(Redacted.make(worker.token)))
      yield* client.connect({ address: new URL(worker.url).origin, workspace: 'invented', alias: 'secret:TEST' })
      const literal = '<b>Review</b>'
      yield* worker.maintainer.send({ _tag: 'Publish', replaces: 0, items: [{ id: item, title: literal, text: 'A description' }] })
      const free = yield* client.list
      assert.strictEqual(free.workspace, 'invented')
      assert.strictEqual(free.items[0]?.title, literal)
      assert.isTrue(free.items[0]?.canTake)
      const ann = yield* worker.member('ann')
      const key = yield* taken(ann, 'attempt-02')
      yield* ann.send({ _tag: 'HandIn', ...key, pullRequest: 42 })
      const held = (yield* client.list).items[0]
      assert.isFalse(held?.canTake)
      assert.strictEqual(held?.claim?.holder, 'ann')
      assert.strictEqual(held?.avatarInitial, 'A')
      assert.strictEqual(held?.pullRequest, 42)
      yield* worker.pass(15 * day)
      const expired = yield* client.list
      assert.isTrue(expired.items[0]?.canTake)
      assert.isNull(expired.items[0]?.avatarInitial)
      yield* worker.maintainer.send({ _tag: 'PublishDone', replaces: expired.version, ids: [item] })
      assert.isFalse((yield* client.list).items[0]?.canTake)
    }),
  ),
)
