import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Ref, Schema, Stream } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { mcpPlugin } from '../../../plugins/mcp/src/plugin.ts'
import { SqlitePlatform } from '../../../packages/storage/src/platform-sqlite.ts'
import { triggersCreate, triggersDisable, triggersRunNow, triggersHistory, triggersList } from '../../../plugins/triggers/src/contracts.ts'
import { triggersPlugin } from '../../../plugins/triggers/src/plugin.ts'
import { layerEnvSecrets } from '../../../packages/runtime/src/secrets.ts'
import { type Fire } from '../../../plugins/triggers/src/contracts.ts'
import { insightsRunsRequest, pipelineRunRequest, ThrottleState } from '../throttle.ts'
import { ciThrottlePlugin, CiThrottleTickOutput, TICK_OPERATION_ID } from '../notre-throttle.ts'

/**
 * The CircleCI throttle on the coordinator: one durable 15-minute timer (the triggers store) invokes `ciThrottle.tick`,
 * which runs the fenced core (`tooling/ci-circleci/throttle.ts`, proved by `throttle-fence.system.test.ts`) as a child
 * on the installation's own config and ledger. This file proves the arrangement, not the core again: one approved tick
 * spends once and records the receipt; a second tick, a restart or a spent budget spends nothing; an unread budget, a
 * missing credential, a revoked timer and a foreign caller all hold without a POST; and the `--once` ledger the owner
 * ran by hand is the same ledger the timer reads.
 *
 * The stand-in serves the CircleCI API on loopback and counts what reached it, so the "no POST" cases are counted, not
 * inferred. Nothing here touches the live project, a real token or a real pipeline.
 */

const root = new URL('../../../', import.meta.url).pathname
const throttleScript = `${root}tooling/ci-circleci/throttle.ts`
const PROJECT_SLUG = 'circleci/aaaa/bbbb'
const DEFINITION_ID = 'definition-1'
const PIPELINE_ID = '5034460f-c7c4-4c43-9457-de07e2029e7b'
const TOKEN = 'test-token'
const SECRET_ENV = 'NOTRECODE_SECRET_CIRCLECI_TOKEN'

/** The name the owner gives the one timer, so a restart finds it instead of creating a second. */
const timerName = 'ci throttle tick'

const owner = { id: 'owner', kind: 'human' } as const
const ownerCall = withInvocation({ participant: owner, scope: {}, correlationId: 'test:owner' })
const agentCall = withInvocation({ participant: { id: 'agent:runner', kind: 'agent' }, scope: {}, correlationId: 'test:agent' })

const postPath = new URL(pipelineRunRequest({ projectSlug: PROJECT_SLUG, definitionId: DEFINITION_ID, branch: 'main' }).url).pathname
const insightsPath = new URL(insightsRunsRequest({ projectSlug: PROJECT_SLUG, workflowName: 'ci' }).url).pathname

/** What the stand-in answers: a readable budget, a refused one, and a trigger that is accepted or refused. */
interface Wire {
  readonly url: string
  readonly posts: Ref.Ref<number>
  readonly insightsReads: Ref.Ref<number>
}

const wire = (options: { readonly insights?: 'ok' | 'refused'; readonly post?: 'accepted' | 'refused' }) =>
  Effect.gen(function* () {
    const posts = yield* Ref.make(0)
    const insightsReads = yield* Ref.make(0)
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const url = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const path = new URL(request.url, 'http://circleci.local').pathname
          if (request.method === 'POST' && path === postPath) {
            yield* Ref.update(posts, count => count + 1)
            if ((options.post ?? 'accepted') === 'refused')
              return HttpServerResponse.text('{"message":"nope"}', { status: 422, contentType: 'application/json' })
            return HttpServerResponse.jsonUnsafe({ id: PIPELINE_ID, number: 645 }, { contentType: 'application/json' })
          }
          if (request.method === 'GET' && path === insightsPath) {
            yield* Ref.update(insightsReads, count => count + 1)
            if ((options.insights ?? 'ok') === 'refused')
              return HttpServerResponse.text('{"message":"Insights is down"}', { status: 500, contentType: 'application/json' })
            return HttpServerResponse.text(JSON.stringify({ items: [], next_page_token: null }), { contentType: 'application/json' })
          }

          return HttpServerResponse.text('{"message":"not found"}', { status: 404, contentType: 'application/json' })
        }),
      )
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))

    return { url, posts, insightsReads } satisfies Wire
  })

const run = (input: { readonly args: ReadonlyArray<string>; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [throttleScript, ...input.args], { cwd: root, stdin: 'ignore', extendEnv: false, env: input.env }),
    )
    const [code, stdout, stderr] = yield* Effect.all(
      [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
      { concurrency: 'unbounded' },
    )

    return { code: Number(code), stdout, stderr }
  })

const git = (input: { readonly cwd: string; readonly args: ReadonlyArray<string>; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('git', input.args, { cwd: input.cwd, stdin: 'ignore', extendEnv: false, env: input.env }))
    const [code, stdout, stderr] = yield* Effect.all(
      [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
      { concurrency: 'unbounded' },
    )

    if (Number(code) !== 0) throw new Error(`git ${input.args.join(' ')} failed: ${stderr}`)
    return stdout
  })

/** A real checkout whose `origin/main` is one old commit, a scratch installation home, and a first state path beside them. */
const scratch = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ci-throttle-' })
    const home = path.join(dir, 'home')
    const origin = path.join(dir, 'origin.git')
    const work = path.join(dir, 'work')
    const env = {
      PATH: process.env['PATH'] ?? '',
      HOME: home,
      GIT_AUTHOR_NAME: 'notrecode CI',
      GIT_AUTHOR_EMAIL: 'ci@notrecode.invalid',
      GIT_COMMITTER_NAME: 'notrecode CI',
      GIT_COMMITTER_EMAIL: 'ci@notrecode.invalid',
      GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
    }
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.makeDirectory(work, { recursive: true })
    yield* git({ cwd: dir, args: ['init', '--bare', '--quiet', origin], env })
    yield* git({ cwd: work, args: ['init', '--quiet'], env })
    yield* git({ cwd: work, args: ['commit', '--allow-empty', '--quiet', '-m', 'test: a landing'], env })
    yield* git({ cwd: work, args: ['remote', 'add', 'origin', origin], env })
    yield* git({ cwd: work, args: ['push', '--quiet', 'origin', 'HEAD:main'], env })
    const main = (yield* git({ cwd: work, args: ['rev-parse', 'HEAD'], env })).trim()

    return { dir, home, work, main, env, stateFile: path.join(dir, 'ci-throttle.json'), db: path.join(dir, 'notrecode.sqlite') }
  })

/** A landing on `main`: the tip moves, so the next tick's rule is the dispatch interval rather than "nothing new". */
const advanceMain = (work: Scratch) =>
  Effect.gen(function* () {
    yield* git({ cwd: work.work, args: ['commit', '--allow-empty', '--quiet', '-m', 'test: another landing'], env: work.env })
    yield* git({ cwd: work.work, args: ['push', '--quiet', 'origin', 'HEAD:main'], env: work.env })

    return (yield* git({ cwd: work.work, args: ['rev-parse', 'HEAD'], env: work.env })).trim()
  })

type Scratch = Effect.Success<ReturnType<typeof scratch>>

/** The installation config one project-local plugin file passes: immutable, never an operation input. */
const configOf = (work: Scratch, standIn: Wire) => ({
  repo: work.work,
  stateFile: work.stateFile,
  projectSlug: PROJECT_SLUG,
  definitionId: DEFINITION_ID,
  apiBase: standIn.url,
})

/** What the environment hands the secret chain: the alias set, or nothing at all (the missing-credential case). */
const environment = (token: string | null) => (token === null ? {} : { [SECRET_ENV]: token })

/** One process lifetime: the trigger store on `db`, the tools it can invoke, and this checkout's throttle plugin. */
const boot = (work: Scratch, standIn: Wire, token: string | null) =>
  Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        SqlitePlatform.node({ filename: work.db }),
        NodeServices.layer,
        layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: environment(token) })))),
      ),
    ),
    services =>
      makeKernel([
        mcpPlugin({}),
        triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
        ciThrottlePlugin(configOf(work, standIn)),
      ]).pipe(Effect.provideContext(services)),
  )

type Kernel = Effect.Success<ReturnType<typeof boot>>

/** The timer the owner creates: the exact capability the tick accepts, durable in the triggers store. */
const timerSpec = (input: { readonly operation?: string; readonly every?: string } = {}) => ({
  name: timerName,
  source: { type: 'timer', config: { every: input.every ?? '15 minutes' } },
  action: { _tag: 'Invoke' as const, operation: input.operation ?? TICK_OPERATION_ID, input: {} },
})

const createdTimer = (kernel: Kernel) => ownerCall(kernel.invoke(triggersCreate, timerSpec()))

const tickOf = (fire: Fire) => {
  const decoded = Schema.decodeUnknownOption(CiThrottleTickOutput)(fire.result)
  if (Option.isNone(decoded)) throw new Error(`the fire carried no tick receipt: ${JSON.stringify(fire.result)}`)
  return decoded.value
}

const stateOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(ThrottleState))(yield* fs.readFileString(file))
    if (Option.isNone(decoded)) throw new Error(`the state file is not the receipt the core writes: ${yield* fs.readFileString(file)}`)

    return decoded.value
  })

describe('the hosted CircleCI throttle', () => {
  it.live(
    'the owner’s timer starts one pipeline, then the ledger refuses the next tick',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const work = yield* scratch()
          const standIn = yield* wire({})
          const kernel = yield* boot(work, standIn, TOKEN)
          const timer = yield* createdTimer(kernel)
          assert.strictEqual(timer.source.type, 'timer', 'the durable 15-minute timer lives in the trigger store')
          assert.deepStrictEqual(timer.source.config, { every: '15 minutes' })
          assert.deepStrictEqual(timer.action, { _tag: 'Invoke', operation: TICK_OPERATION_ID, input: {} }, 'the exact capability, no input')

          const first = yield* ownerCall(kernel.invoke(triggersRunNow, { id: timer.id }))
          assert.strictEqual(first.outcome, 'fired', first.reason)
          const tick = tickOf(first)
          assert.strictEqual(tick.decision, 'started', tick.reason)
          assert.strictEqual(tick.observedTip, work.main, 'the tip this tick observed is the receipt’s SHA')
          assert.strictEqual(tick.acceptedPipelineId, '#645', 'the accepted pipeline is recorded, not the revision it checks out')
          assert.strictEqual(tick.recovery, null)
          assert.strictEqual(tick.timer, timer.id)
          assert.strictEqual(yield* Ref.get(standIn.posts), 1)

          const receipt = yield* stateOf(work.stateFile)
          assert.strictEqual(receipt.lastTriggered?.sha, work.main)
          assert.strictEqual(receipt.runsToday, 1)
          assert.isUndefined(receipt.inFlight)

          // A landing moves the tip: the next tick is refused by the dispatch interval, not by "nothing new".
          const moved = yield* advanceMain(work)
          assert.notStrictEqual(moved, work.main)
          const second = yield* ownerCall(kernel.invoke(triggersRunNow, { id: timer.id }))
          assert.strictEqual(second.outcome, 'fired', second.reason)
          const again = tickOf(second)
          assert.strictEqual(again.decision, 'skipped', again.reason)
          assert.include(again.reason, 'too soon')
          assert.include(again.reason, 'every 60 min')
          assert.strictEqual(again.observedTip, moved, 'the refused tick still recorded the tip it observed')
          assert.strictEqual(yield* Ref.get(standIn.posts), 1, 'an hour of min dispatch holds the second tick')
          assert.lengthOf(yield* ownerCall(kernel.invoke(triggersHistory, { limit: 10 })), 2, 'both ticks are in the history')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    45_000,
  )

  it.live(
    'a restart on the same ledger and trigger store spends nothing twice',
    () =>
      Effect.gen(function* () {
        const work = yield* scratch()
        const standIn = yield* wire({})
        yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* boot(work, standIn, TOKEN)
            const timer = yield* createdTimer(kernel)
            const fired = yield* ownerCall(kernel.invoke(triggersRunNow, { id: timer.id }))
            assert.strictEqual(tickOf(fired).decision, 'started')
          }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
        )
        const again = yield* boot(work, standIn, TOKEN)
        const timers = (yield* ownerCall(again.invoke(triggersList, {}))).filter(trigger => trigger.name === timerName)
        assert.lengthOf(timers, 1, 'the timer the owner created is the one the restarted store holds')
        const fired = yield* ownerCall(again.invoke(triggersRunNow, { id: timers[0]?.id ?? 'missing' }))
        assert.strictEqual(fired.outcome, 'fired', fired.reason)
        const tick = tickOf(fired)
        assert.strictEqual(tick.decision, 'skipped')
        assert.include(tick.reason, 'nothing new')
        assert.strictEqual(yield* Ref.get(standIn.posts), 1, 'a restart reads the same receipt and starts nothing')
      }).pipe(Effect.provide(NodeServices.layer)),
    45_000,
  )

  it.live(
    'an unread budget holds with a retryable recovery and posts nothing',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const work = yield* scratch()
          const standIn = yield* wire({ insights: 'refused' })
          const kernel = yield* boot(work, standIn, TOKEN)
          const timer = yield* createdTimer(kernel)
          const fired = yield* ownerCall(kernel.invoke(triggersRunNow, { id: timer.id }))
          const tick = tickOf(fired)
          assert.strictEqual(tick.decision, 'held')
          assert.include(tick.reason, 'unread budget')
          assert.include(tick.recovery ?? '', 'retryable')
          assert.strictEqual(yield* Ref.get(standIn.posts), 0, 'an unread plan buys no run')
          const fs = yield* FileSystem.FileSystem
          assert.isFalse(yield* fs.exists(work.stateFile), 'a held tick writes no receipt')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    45_000,
  )

  it.live(
    'a missing credential holds before anything is spawned',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const work = yield* scratch()
          const standIn = yield* wire({})
          const kernel = yield* boot(work, standIn, null)
          const timer = yield* createdTimer(kernel)
          const fired = yield* ownerCall(kernel.invoke(triggersRunNow, { id: timer.id }))
          const tick = tickOf(fired)
          assert.strictEqual(tick.decision, 'held')
          assert.include(tick.reason, 'secret:CIRCLECI_TOKEN')
          assert.include(tick.recovery ?? '', 'notre secrets set CIRCLECI_TOKEN')
          assert.strictEqual(yield* Ref.get(standIn.posts), 0)
          assert.strictEqual(yield* Ref.get(standIn.insightsReads), 0, 'nothing was spawned to read the budget either')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    45_000,
  )

  it.live(
    'an unconfirmed pipeline start holds before a second spend',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const work = yield* scratch()
          const standIn = yield* wire({})
          // Exactly the marker the core leaves when a POST's acceptance is unknown.
          const fs = yield* FileSystem.FileSystem
          yield* fs.writeFileString(
            work.stateFile,
            JSON.stringify({
              lastTriggered: null,
              day: '',
              runsToday: 0,
              inFlight: { sha: work.main, at: '2026-12-02T10:00:00.000Z', state: 'in-flight' },
            }),
          )
          const kernel = yield* boot(work, standIn, TOKEN)
          const timer = yield* createdTimer(kernel)
          const fired = yield* ownerCall(kernel.invoke(triggersRunNow, { id: timer.id }))
          const tick = tickOf(fired)
          assert.strictEqual(tick.decision, 'held', tick.reason)
          assert.include(tick.reason, 'unconfirmed')
          assert.include(tick.recovery ?? '', '--reconcile-pipeline')
          assert.strictEqual(yield* Ref.get(standIn.posts), 0, 'the marker stops the second spend')
          assert.strictEqual(yield* Ref.get(standIn.insightsReads), 0, 'the hold came before any credits read')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    45_000,
  )

  it.live(
    'a revoked timer, a mis-provisioned timer and a foreign caller are refused without a spend',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const work = yield* scratch()
          const standIn = yield* wire({})
          const kernel = yield* boot(work, standIn, TOKEN)
          const timer = yield* createdTimer(kernel)

          // Revoked: the owner disabled the capability, so a fire reaches no action at all.
          yield* ownerCall(kernel.invoke(triggersDisable, { id: timer.id }))
          // A test fire still reaches the action; the tick’s own gate reads the timer and holds a disabled one.
          const revoked = yield* ownerCall(kernel.invoke(triggersRunNow, { id: timer.id }))
          assert.strictEqual(revoked.outcome, 'fired', revoked.reason)
          assert.strictEqual(tickOf(revoked).decision, 'held')
          assert.include(tickOf(revoked).reason, 'disabled')
          assert.strictEqual(yield* Ref.get(standIn.posts), 0)

          // Mis-provisioned: a timer at another cadence is not the approved capability.
          const fast = yield* ownerCall(kernel.invoke(triggersCreate, { ...timerSpec({ every: '5 minutes' }), name: 'ci throttle fast' }))
          const misprovisioned = yield* ownerCall(kernel.invoke(triggersRunNow, { id: fast.id }))
          assert.strictEqual(misprovisioned.outcome, 'fired', misprovisioned.reason)
          assert.strictEqual(tickOf(misprovisioned).decision, 'held', 'a 5-minute timer is held, not obeyed')
          assert.include(tickOf(misprovisioned).reason, '15 minutes')
          assert.strictEqual(yield* Ref.get(standIn.posts), 0)

          // Foreign: a paired device (a grant without the owner flag) and an agent may not spend the owner's credits.
          const asDevice = kernel.invokeEncoded(TICK_OPERATION_ID, { confirm: true }).pipe(Effect.provideService(CallerGrant, new Set([TICK_OPERATION_ID])))
          const refused = yield* Effect.result(asDevice)
          assert.strictEqual(refused._tag, 'Failure')
          const asAgent = yield* Effect.result(agentCall(kernel.invokeEncoded(TICK_OPERATION_ID, { confirm: true })))
          assert.strictEqual(asAgent._tag, 'Failure', 'an agent is not the owner, even with confirm')
          assert.include(asAgent._tag === 'Failure' ? JSON.stringify(asAgent.failure) : '', 'owner', 'the refusal names who may spend')
          assert.strictEqual(yield* Ref.get(standIn.posts), 0)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    45_000,
  )

  it.live(
    'the --once ledger the owner ran by hand is the ledger the timer reads',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const work = yield* scratch()
          const standIn = yield* wire({})
          const env = {
            PATH: process.env['PATH'] ?? '',
            HOME: work.home,
            CIRCLECI_TOKEN: TOKEN,
            CIRCLECI_API_BASE: standIn.url,
          }
          // The migration: the hourly shell command an owner runs today, against the same state path.
          const once = yield* run({
            args: [
              '--once',
              '--repo',
              work.work,
              '--state',
              work.stateFile,
              '--project-slug',
              PROJECT_SLUG,
              '--definition-id',
              DEFINITION_ID,
              '--credits-per-run',
              '250',
            ],
            env,
          })
          assert.strictEqual(once.code, 0, once.stderr)
          assert.include(once.stdout, 'started pipeline #645')
          assert.strictEqual(yield* Ref.get(standIn.posts), 1)

          const kernel = yield* boot(work, standIn, TOKEN)
          const timer = yield* createdTimer(kernel)
          const fired = yield* ownerCall(kernel.invoke(triggersRunNow, { id: timer.id }))
          const tick = tickOf(fired)
          assert.strictEqual(tick.decision, 'skipped', tick.reason)
          assert.strictEqual(tick.observedTip, work.main, 'the timer read the receipt --once wrote')
          assert.strictEqual(yield* Ref.get(standIn.posts), 1, 'flipping the scheduler does not spend a second run')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    45_000,
  )
})
