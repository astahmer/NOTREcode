import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Caller, type CallerShape, CliSettings, Confirm, failure, Output, type OutputShape, Server } from '@notrecode/cli-plugin'
import { joinCommand } from '@notrecode/pairing/cli/join'
import { Effect, Schema, Stream } from 'effect'

/**
 * `notre join <invite link>` (multiplayer M55): the same join the palette's "Join with a code" runs, from a terminal, on
 * a home where the team plugin is not on yet. Like Share, it turns on what it needs (sharing, federation, the team
 * plugin) before `team.join`, and a home that already has the team plugin writes nothing. A device pairing value still
 * goes to the relay's pairing methods, as before.
 */

const owner = 'did:key:z6MkOwner'
const invite = `notre://${owner}/team/t1?at=https://owner.example:7777#code=mt_abc123`
const generation = { generation: 2, added: [], removed: [], changed: [] }
const joined = { roster: { team: `notre://${owner}/team/t1`, name: 'Alpha', version: 2 }, signature: 'sig' }

/** A caller that answers by operation id, keeps the order it was called in, and refuses an id it was not given. */
const recording = (answers: Record<string, Schema.Json>) => {
  const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
  const unknown = (operation: string) => failure(`unknown operation ${operation}`, 'Enable the plugin that serves it.', 'not_found')
  const reply = (operation: string, input: unknown) =>
    Effect.suspend(() => {
      calls.push({ operation, input })
      const answer = answers[operation]
      return answer === undefined ? Effect.fail(unknown(operation)) : Effect.succeed(answer)
    })
  const caller: CallerShape = {
    remote: false,
    invoke: (operation, input) => Effect.flatMap(reply(operation.id, input), answer => Effect.orDie(Schema.decodeUnknownEffect(operation.output)(answer))),
    invokeTyped: (operation, input) => Effect.flatMap(reply(operation.id, input), answer => Effect.orDie(Schema.decodeUnknownEffect(operation.output)(answer))),
    invokeEncoded: reply,
    stream: () => Stream.die('no stream here'),
    streamEncoded: () => Stream.die('no stream here'),
  }
  return { caller, calls }
}

const lines: Array<string> = []
const out: OutputShape = {
  write: text => Effect.sync(() => void lines.push(text)),
  line: (text = '') => Effect.sync(() => void lines.push(text)),
  status: (text = '') => Effect.sync(() => void lines.push(`! ${text}`)),
  diagnostic: text => Effect.sync(() => void lines.push(`! ${text}`)),
}

const join = (caller: CallerShape, value: string) => {
  lines.length = 0
  return joinCommand.run({ args: { value }, flags: {}, usage: 'notre join', prepared: undefined }).pipe(
    Effect.provideService(Caller, caller),
    Effect.provideService(Output, out),
    Effect.provideService(Confirm, () => Effect.die('asks nobody')),
    Effect.provideService(Server, { invoke: () => Effect.die('reaches no server') }),
    Effect.provideService(CliSettings, { json: false, quiet: false, verbose: false, color: false }),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  )
}

const runtime = (builtin: ReadonlyArray<string>) => ({ plugins: { builtin } })

describe('notre join <invite link>', () => {
  it.effect('a solo home without the team plugin turns sharing, federation and the team plugin on, then joins and picks the team', () =>
    Effect.gen(function* () {
      const { caller, calls } = recording({
        'runtime.info': runtime(['threads', 'plugin-manager']),
        'sharing.status': { on: false },
        'sharing.start': { files: [], generation },
        'plugins.enable': { id: 'team', files: [], generation },
        'team.join': joined,
        'team.pick': {},
      })
      yield* join(caller, `  ${invite} `)
      assert.deepStrictEqual(
        calls.map(call => call.operation),
        ['runtime.info', 'sharing.status', 'sharing.start', 'plugins.enable', 'plugins.enable', 'team.join', 'team.pick'],
      )
      assert.deepStrictEqual(calls[3]?.input, { id: 'federation' })
      assert.deepStrictEqual(calls[4]?.input, { id: 'team' })
      assert.deepStrictEqual(calls[5]?.input, { url: 'https://owner.example:7777', code: 'mt_abc123' })
      assert.deepStrictEqual(lines, [
        `${joined.roster.team}\tAlpha`,
        '! Joined Alpha. Sharing is on. Federation and the Team plugin are on. `notre team list` shows it.',
      ])
    }),
  )

  it.effect('a home that already shares with the team plugin on only joins: no config is written', () =>
    Effect.gen(function* () {
      const { caller, calls } = recording({
        'runtime.info': runtime(['plugin-manager', 'federation', 'team']),
        'sharing.status': { on: true },
        'team.join': joined,
        'team.pick': {},
      })
      yield* join(caller, `notre://${owner}/team/t1?at=https://owner.example:7777`)
      assert.deepStrictEqual(
        calls.map(call => call.operation),
        ['runtime.info', 'sharing.status', 'team.join', 'team.pick'],
      )
      assert.deepStrictEqual(calls[2]?.input, { link: `notre://${owner}/team/t1?at=https://owner.example:7777` })
      assert.deepStrictEqual(lines, [`${joined.roster.team}\tAlpha`, '! Joined Alpha. `notre team list` shows it.'])
    }),
  )

  it.effect('a link without an address says what to paste and writes nothing', () =>
    Effect.gen(function* () {
      const { caller, calls } = recording({})
      const exit = yield* Effect.exit(join(caller, `notre://${owner}/team/t1#code=mt_abc123`))
      assert.isTrue(exit._tag === 'Failure')
      assert.deepStrictEqual(calls, [])
    }),
  )

  it.effect('a bare invite code says to paste the whole link, and reaches neither the team nor the relay', () =>
    Effect.gen(function* () {
      const { caller, calls } = recording({})
      const exit = yield* Effect.exit(join(caller, 'mt_abc123'))
      assert.isTrue(exit._tag === 'Failure')
      assert.include(JSON.stringify(exit), 'paste the whole invite link your teammate sent')
      assert.deepStrictEqual(calls, [])
    }),
  )

  it.effect('a device pairing value still goes to the relay’s pairing methods', () =>
    Effect.gen(function* () {
      const { caller, calls } = recording({})
      const exit = yield* Effect.exit(join(caller, 'notre-door-1:abc'))
      assert.isTrue(exit._tag === 'Failure')
      assert.deepStrictEqual(
        calls.map(call => call.operation),
        ['pairing.methods'],
      )
    }),
  )
})
