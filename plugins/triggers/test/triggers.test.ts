import { assert, describe, it } from '@effect/vitest'
import type { Participant } from '@notrecode/kernel/invocation'
import { runsGet, runsStart, runsWatch } from '@notrecode/runs'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, Queue, Ref, Schedule, Schema, Stream } from 'effect'
import {
  hmacHex,
  macLayer,
  triggersCreate,
  triggersRunNow,
  triggersGet,
  triggersHistory,
  triggersList,
  triggersRemove,
  triggersSource,
  triggersWebhook,
  type SourceEvent,
} from '../src/index.ts'
import { triggerExposures } from '../src/exposures.ts'
import { TriggerIdentity } from '../src/pipeline.ts'
import { as, boot, type Recorded, scratch, secretValue, status, supervise } from './harness.ts'
import * as NodeServices from '@effect/platform-node/NodeServices'

type Json = typeof Schema.Json.Type

const recordAction = (note: Json = '{{event.data}}') => ({ _tag: 'Invoke' as const, operation: 'fixture.record', input: { note } })

/** Publishes again every 20 ms until the caller's race ends it: the supervisor subscribes asynchronously and sends no ready signal. */
const publishUntilHeard = <A, E, R>(publish: Effect.Effect<A, E, R>) => publish.pipe(Effect.repeat(Schedule.spaced('20 millis')), Effect.andThen(Effect.never))

/** Pulls events from one source the way the supervisor does, so a test reads them in order. */
const sourceEvents = (kernel: Effect.Success<ReturnType<typeof boot>>, type: string, config: Json) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<SourceEvent>()
    yield* Effect.forkScoped(
      Stream.runForEach(kernel.stream(triggersSource, { triggerId: 'probe', type, config, cursor: null, createdAt: yield* Clock.currentTimeMillis }), event =>
        Queue.offer(queue, event),
      ),
    )

    return { next: Queue.take(queue) }
  })

describe('triggers', () => {
  it.live('webhook: a valid HMAC fires, a bad signature is rejected, a replayed delivery is deduped, a stale timestamp refused', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'deploy hook',
          source: { type: 'webhook', config: { preset: 'generic', secret: 'secret:HOOK' } },
          action: recordAction('{{event.data.payload.ref}}'),
        }),
      )
      const body = JSON.stringify({ ref: 'main', summary: 'deploy finished' })
      const now = yield* Clock.currentTimeMillis
      const sign = (timestamp: number, payload: string) => Effect.provide(hmacHex(secretValue, `${timestamp}.${payload}`), macLayer)
      const deliver = (headers: Record<string, string>, payload = body) => kernel.invoke(triggersWebhook, { id: trigger.id, headers, body: payload })

      const valid = yield* deliver({
        'X-Notrecode-Timestamp': String(now),
        'X-Notrecode-Signature': `sha256=${yield* sign(now, body)}`,
        'X-Notrecode-Delivery': 'd-1',
      })
      assert.strictEqual(valid.status, 202)
      assert.strictEqual(valid.fire?.outcome, 'fired')
      assert.deepStrictEqual(
        (yield* Ref.get(calls)).map(call => [call.note, call.participant]),
        [['main', `trigger:${trigger.id}`]],
        'the action runs as the trigger, with the templated payload',
      )

      const forged = yield* deliver({
        'X-Notrecode-Timestamp': String(now),
        'X-Notrecode-Signature': `sha256=${yield* sign(now, '{"ref":"evil"}')}`,
        'X-Notrecode-Delivery': 'd-2',
      })
      assert.strictEqual(forged.status, 401)
      assert.strictEqual(forged.fire?.outcome, 'rejected')

      const replay = yield* deliver({
        'X-Notrecode-Timestamp': String(now),
        'X-Notrecode-Signature': `sha256=${yield* sign(now, body)}`,
        'X-Notrecode-Delivery': 'd-1',
      })
      assert.strictEqual(replay.status, 200)
      assert.strictEqual(replay.fire?.outcome, 'deduped')

      const stale = now - 10 * 60_000
      const late = yield* deliver({
        'X-Notrecode-Timestamp': String(stale),
        'X-Notrecode-Signature': `sha256=${yield* sign(stale, body)}`,
        'X-Notrecode-Delivery': 'd-3',
      })
      assert.strictEqual(late.status, 409)

      assert.lengthOf(yield* Ref.get(calls), 1, 'only the valid delivery ran the action')
      const history = yield* kernel.invoke(triggersHistory, { id: trigger.id })
      assert.deepStrictEqual(history.map(fire => fire.outcome).toSorted(), ['deduped', 'fired', 'rejected', 'rejected'])
      assert.strictEqual((yield* kernel.invoke(triggersGet, { id: trigger.id })).fires, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('webhook: the GitHub preset verifies X-Hub-Signature-256 and filters by event name', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'PR merged',
          source: { type: 'webhook', config: { preset: 'github', secret: 'secret:HOOK', events: ['pull_request.closed'] } },
          where: [{ path: 'data.payload.pull_request.merged', equals: true }],
          action: recordAction('{{event.summary}}'),
        }),
      )
      const deliver = (event: string, payload: Schema.Json, delivery: string) =>
        Effect.gen(function* () {
          const body = JSON.stringify(payload)
          const signature = yield* Effect.provide(hmacHex(secretValue, body), macLayer)
          return yield* kernel.invoke(triggersWebhook, {
            id: trigger.id,
            headers: { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': `sha256=${signature}` },
            body,
          })
        })
      const opened = yield* deliver('pull_request', { action: 'opened', repository: { full_name: 'astahmer/notrecode' } }, 'g-1')
      assert.match(opened.message, /^ignored/)
      const closed = yield* deliver(
        'pull_request',
        { action: 'closed', pull_request: { merged: false }, repository: { full_name: 'astahmer/notrecode' } },
        'g-2',
      )
      assert.match(closed.message, /^filtered/)
      const merged = yield* deliver(
        'pull_request',
        { action: 'closed', pull_request: { merged: true }, repository: { full_name: 'astahmer/notrecode' } },
        'g-3',
      )
      assert.strictEqual(merged.fire?.outcome, 'fired')
      assert.deepStrictEqual(
        (yield* Ref.get(calls)).map(call => call.note),
        ['GitHub pull_request.closed on astahmer/notrecode'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('poll: the first observation is a baseline, a change in the selected field is one event, other changes are none', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      yield* Ref.set(status, { state: 'OPEN', checks: 3 })
      const events = yield* sourceEvents(kernel, 'poll', { operation: 'fixture.status', every: '10 millis', select: 'state' })
      const baseline = yield* events.next
      // The bookmark also says since when the value is the same, so a restart does not count the quiet time from zero.
      const seen = Schema.decodeUnknownSync(Schema.Struct({ last: Schema.String, at: Schema.Number }))
      assert.deepStrictEqual([baseline.checkpoint, seen(baseline.cursor).last], [true, 'OPEN'])
      // A change outside the selected field is not a change.
      yield* Ref.set(status, { state: 'OPEN', checks: 4 })
      yield* Ref.set(status, { state: 'MERGED', checks: 4 })
      const changed = yield* events.next
      assert.deepStrictEqual([changed.checkpoint, changed.data, seen(changed.cursor).last], [undefined, { value: 'MERGED', previous: 'OPEN' }, 'MERGED'])
      assert.match(changed.key ?? '', /^poll:[\da-f]{8}$/)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live(
    'script: each stdout line is an event; JSON lines keep their key and summary',
    () =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
        const kernel = yield* boot({ db, calls })
        const events = yield* sourceEvents(kernel, 'script', { command: `printf '%s\\n' '{"key":"build-7","summary":"build 7 green"}' 'plain line'` })
        const first = yield* events.next
        const second = yield* events.next
        assert.deepStrictEqual([first.key, first.summary, first.data], ['script:build-7', 'build 7 green', { key: 'build-7', summary: 'build 7 green' }])
        assert.deepStrictEqual([second.key, second.summary, second.data], [null, 'plain line', { line: 'plain line' }])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One shell start (~0.5 s on the dev Mac).
    5_000,
  )

  it.live('MCP event source: a notification on events.watch signals a run parked in awaitEvent', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const parked = yield* kernel.invoke(runsStart, { kind: 'fixture.await', input: { event: 'issue.updated' }, runId: 'await-1' })
      assert.strictEqual(parked.state, 'waiting')
      yield* as(
        kernel.invoke(triggersCreate, {
          name: 'github resource updated',
          source: { type: 'event', config: { sources: ['mcp:github'], types: ['notifications/resources/updated'] } },
          action: { _tag: 'Signal', event: 'issue.updated', data: { uri: '{{event.data.subject}}' } },
        }),
      )
      const fires = yield* supervise(kernel)
      // The supervisor subscribes asynchronously: publish until the source hears one (each publish is a distinct event).
      const publish = kernel.invokeEncoded('events.publish', {
        source: 'mcp:github',
        type: 'notifications/resources/updated',
        subject: 'repo://notrecode/issues/1',
      })
      const fire = yield* Effect.raceFirst(fires.next, publishUntilHeard(publish))
      assert.strictEqual(fire.outcome, 'fired')
      assert.deepStrictEqual(fire.result, { delivered: [{ runId: 'await-1', recorded: true, state: 'completed' }] })
      const run = yield* kernel.invoke(runsGet, { runId: 'await-1' })
      assert.deepInclude(run.output, { _tag: 'Received', data: { uri: 'repo://notrecode/issues/1' } })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('loop protection: a trigger never fires on its own output, and a chain of triggers stops at maxDepth', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls, triggers: { maxDepth: 1 } })
      const echo = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'echo',
          source: { type: 'event', config: { sources: ['app'] } },
          action: { _tag: 'Invoke', operation: 'events.publish', input: { source: 'app', type: 'echo' } },
        }),
      )
      const fires = yield* supervise(kernel)
      const publish = kernel.invokeEncoded('events.publish', { source: 'app', type: 'outside' })
      const first = yield* Effect.raceFirst(fires.next, publishUntilHeard(publish))
      assert.deepStrictEqual([first.outcome, first.depth], ['fired', 0])
      // The echo's own event comes back to it and is refused instead of fired again.
      const looped = yield* fires.next.pipe(Effect.repeat({ until: fire => fire.outcome === 'loop' }))
      assert.strictEqual(looped.triggerId, echo.id)
      assert.match(looped.reason, /own run/)
      assert.strictEqual(looped.event.summary, 'app echo')

      // a → b → c: b fires at depth 1, a's second hop would be depth 2 > maxDepth 1.
      const ping = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'ping',
          source: { type: 'event', config: { sources: ['ping'] } },
          action: { _tag: 'Invoke', operation: 'events.publish', input: { source: 'pong', type: 'hop' } },
        }),
      )
      const pong = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'pong',
          source: { type: 'event', config: { sources: ['pong'] } },
          action: { _tag: 'Invoke', operation: 'events.publish', input: { source: 'ping', type: 'hop' } },
        }),
      )
      const start = kernel.invokeEncoded('events.publish', { source: 'ping', type: 'start' })
      const pinged = yield* Effect.raceFirst(fires.next.pipe(Effect.repeat({ until: fire => fire.triggerId === ping.id })), publishUntilHeard(start))
      assert.strictEqual(pinged.depth, 0)
      const ponged = yield* fires.next.pipe(Effect.repeat({ until: fire => fire.triggerId === pong.id }))
      assert.deepStrictEqual([ponged.outcome, ponged.depth], ['fired', 1])
      const stopped = yield* fires.next.pipe(Effect.repeat({ until: fire => fire.triggerId === ping.id && fire.outcome === 'loop' }))
      assert.match(stopped.reason, /2 trigger hops \(max 1\)/)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('dedup, dry run, rate limit and history: every decision is recorded with its reason', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'manual',
          source: { type: 'timer', config: { every: '1h' } },
          action: recordAction(),
          dedupKey: '{{event.key}}',
          rateLimit: { max: 2, perSeconds: 3_600 },
        }),
      )
      assert.deepInclude(trigger, { summary: 'every 1 hour', once: false, enabled: true, createdBy: 'alice' })
      const fire = (order: number, dryRun = false) => kernel.invoke(triggersRunNow, { id: trigger.id, data: { order }, key: `order:${order}`, dryRun })
      assert.strictEqual((yield* fire(1, true)).outcome, 'dryRun')
      assert.strictEqual((yield* fire(1)).outcome, 'fired')
      const again = yield* fire(1)
      assert.deepStrictEqual([again.outcome, again.reason], ['deduped', 'dedup key order:1 already ran'])
      assert.strictEqual((yield* fire(2)).outcome, 'fired')
      const limited = yield* fire(3)
      assert.strictEqual(limited.outcome, 'rateLimited')
      assert.deepStrictEqual(
        (yield* Ref.get(calls)).map(call => call.note),
        [{ order: 1 }, { order: 2 }],
      )
      const listed = yield* kernel.invoke(triggersList, {})
      assert.deepStrictEqual(
        listed.map(entry => [entry.id, entry.fires]),
        [[trigger.id, 2]],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('history by thread: only the fires of the triggers that wake that thread', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const wake = (title: string) =>
        Effect.gen(function* () {
          const thread = yield* kernel.invoke(threadsCreate, { title })
          const trigger = yield* as(
            kernel.invoke(triggersCreate, {
              name: `wake ${title}`,
              source: { type: 'timer', config: { every: '1h' } },
              action: { _tag: 'Wake', threadId: thread.id },
            }),
          )

          return { thread, trigger }
        })
      const mine = yield* wake('mine')
      const theirs = yield* wake('theirs')
      const unrelated = yield* as(kernel.invoke(triggersCreate, { name: 'record', source: { type: 'timer', config: { every: '1h' } }, action: recordAction() }))
      for (const id of [mine.trigger.id, theirs.trigger.id, unrelated.id]) yield* kernel.invoke(triggersRunNow, { id, dryRun: true })

      const fires = yield* kernel.invoke(triggersHistory, { threadId: mine.thread.id })
      assert.deepStrictEqual(
        fires.map(fire => [fire.triggerId, fire.outcome]),
        [[mine.trigger.id, 'dryRun']],
      )
      assert.strictEqual((yield* kernel.invoke(triggersHistory, {})).length, 3)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('delete: the trigger leaves the list, `confirm` has no default and an unknown id names the list command', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'the wrong one',
          source: { type: 'timer', config: { every: '1h' } },
          action: recordAction(),
        }),
      )
      const removed = yield* as(kernel.invoke(triggersRemove, { id: trigger.id, confirm: true }))
      assert.strictEqual(removed.id, trigger.id, 'delete answers with the trigger it removed')
      assert.deepStrictEqual(yield* as(kernel.invoke(triggersList, {})), [], 'triggers.list no longer has it')

      // `confirm: true` is an opt-in with no default: the field is required and nothing else decodes.
      const withoutConfirm = yield* Effect.flip(as(kernel.invokeEncoded('triggers.remove', { id: trigger.id })))
      assert.strictEqual(withoutConfirm._tag, 'InvalidInput', 'the boundary refuses a delete with no confirm')
      const withFalse = yield* Effect.flip(as(kernel.invokeEncoded('triggers.remove', { id: trigger.id, confirm: false })))
      assert.strictEqual(withFalse._tag, 'InvalidInput')

      const unknown = yield* Effect.flip(as(kernel.invoke(triggersRemove, { id: 'trg_missing', confirm: true })))
      assert.strictEqual(unknown._tag, 'TriggerNotFound', 'an unknown id refuses instead of answering "not removed"')
      assert.match(unknown._tag === 'TriggerNotFound' ? unknown.hint : '', /triggers\.list/, 'the next step is the list command')

      // `notre triggers remove <id> --yes` is the generated command; `notre triggers delete` is the alias a person types.
      const exposure = triggerExposures.find(entry => entry._tag === 'Tool' && entry.operation === triggersRemove.id)
      const spellings =
        exposure?._tag === 'Tool'
          ? [exposure.cli?.path ?? [], ...(exposure.cli?.aliases ?? []).flatMap(alias => (typeof alias === 'string' ? [] : [alias]))]
          : []
      assert.deepInclude(spellings, ['triggers', 'delete'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('run source: a batched "all done" event once every listed run settled', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      yield* kernel.invoke(runsStart, { kind: 'fixture.await', input: { event: 'a' }, runId: 'child-a' })
      yield* kernel.invoke(runsStart, { kind: 'fixture.await', input: { event: 'b' }, runId: 'child-b' })
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'children done',
          source: { type: 'run', config: { runIds: ['child-a', 'child-b'], all: true } },
          action: recordAction('{{event.summary}}'),
        }),
      )
      assert.isTrue(trigger.once, 'a batched run source is one-shot by default')
      const fires = yield* supervise(kernel)
      yield* kernel.invokeEncoded('runs.signal', { event: 'a' })
      yield* kernel.invokeEncoded('runs.signal', { event: 'b' })
      const fire = yield* fires.next
      assert.strictEqual(fire.outcome, 'fired')
      assert.deepStrictEqual(
        (yield* Ref.get(calls)).map(call => call.note),
        ['all 2 runs finished (2 completed)'],
      )
      const after = yield* kernel.invoke(triggersGet, { id: trigger.id })
      assert.isFalse(after.enabled, 'once: disabled after the fire')
      // Nothing else waits: the watch of either run sees completion exactly once.
      const done = yield* kernel.stream(runsWatch, { runId: 'child-b' }).pipe(
        Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
        Stream.runHead,
      )
      assert.isTrue(Option.isSome(done))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('create refuses a template path the source’s events do not carry, and names the paths they do', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const runSource = { type: 'run', config: { runIds: ['run-a'] } }
      const refused = yield* Effect.result(
        as(
          kernel.invoke(triggersCreate, {
            name: 'hand the finished run to the queue',
            source: runSource,
            action: { _tag: 'Invoke', operation: 'fixture.record', input: { note: '{{event.data.data.threadId}}' } },
          }),
        ),
      )
      assert.strictEqual(refused._tag, 'Failure', 'the run source’s events carry no `data`, so the path is refused')
      const message = refused._tag === 'Failure' ? refused.failure.message : ''
      assert.match(message, /event\.data\.data\.threadId/, 'the refusal names the path it refused')
      assert.match(message, /event\.data\.threadId/, 'the refusal lists the path the run source does carry')

      yield* as(
        kernel.invoke(triggersCreate, {
          name: 'hand the finished run to the queue',
          source: runSource,
          action: { _tag: 'Invoke', operation: 'fixture.record', input: { note: '{{event.data.threadId}}' } },
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a fire whose event has no field the template reads fails with the paths the source carries', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'manual',
          source: { type: 'timer', config: { every: '1h' } },
          action: recordAction('{{event.data.due}}'),
        }),
      )
      const fire = yield* kernel.invoke(triggersRunNow, { id: trigger.id })
      assert.strictEqual(fire.outcome, 'failed')
      assert.match(fire.reason, /event\.data\.due/, 'the reason names the path the event did not have')
      assert.match(fire.reason, /event\.data\.firedAt/, 'the reason lists the paths a timer event carries')
      assert.deepStrictEqual(yield* Ref.get(calls), [], 'the action never ran on a missing path')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const person: Participant = { id: 'alice', kind: 'human' }
const agent: Participant = { id: 'agent:build', kind: 'agent', onBehalfOf: person }

describe('whom a trigger acts for', () => {
  it('is who created it, and a record that only holds an id counts as a person’s for the person of this computer alone', () => {
    const behind = (createdBy: string, creator?: Participant) =>
      TriggerIdentity.participant({ id: 't', createdBy, ...(creator === undefined ? {} : { creator }) }).onBehalfOf

    assert.deepStrictEqual(behind('alice', person), person)
    assert.deepStrictEqual(behind('agent:build', agent), agent)
    assert.deepStrictEqual(behind('local'), { id: 'local', kind: 'human' })
    for (const id of ['agent:build', 'mcp:cli', 'alice']) assert.deepStrictEqual(behind(id), { id, kind: 'agent' })
  })
})
