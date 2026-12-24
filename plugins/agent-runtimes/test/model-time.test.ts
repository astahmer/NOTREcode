import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ModelTime } from '../src/model-time.ts'
import { claudeCodeProtocol, codexProtocol } from '../src/protocols.ts'

const Recorded = Schema.fromJsonString(Schema.Struct({ t: Schema.Number, dir: Schema.String, data: Schema.Json }))
const decodeRecorded = Schema.decodeUnknownEffect(Recorded)

type Usage = Extract<ExternalEvent, { readonly _tag: 'Usage' }>

/** The usage lines a recorded Claude Code session printed, in order. */
const recordedUsages = Effect.fnUntraced(function* (name: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL(`./fixtures/claude-live/${name}.ndjson`, import.meta.url))
  const lines = yield* Effect.forEach((yield* fs.readFileString(file)).trim().split('\n'), line => decodeRecorded(line))

  return lines
    .filter(line => line.dir === 'stdout')
    .flatMap(line => Option.getOrElse(claudeCodeProtocol.parseLine(JSON.stringify(line.data)), (): ReadonlyArray<ExternalEvent> => []))
    .filter((event): event is Usage => event._tag === 'Usage')
})

const take = (time: ModelTime, usage: Usage, at = 0) => time.take({ time: usage.time, outputTokens: usage.outputTokens, at })

describe('the time the model worked for a usage row', () => {
  // The third turn ran a 20 s command: its wall time (22.1 s) read as 10 tokens a second, its requests took 1.9 s.
  it.effect('takes what Claude Code spent in model requests, never its tools, out of a warm process’s running total', () =>
    Effect.gen(function* () {
      const usages = yield* recordedUsages('real-warm-steer')
      const time = new ModelTime({ startedAt: 0 })
      assert.deepStrictEqual(
        usages.map(usage => [usage.outputTokens, take(time, usage)]),
        [
          [201, 1_519],
          [3, 511],
          [225, 1_873],
        ],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('counts a subagent’s requests beside its tokens', () =>
    Effect.gen(function* () {
      const [usage] = yield* recordedUsages('real-nested-agent')
      if (usage === undefined) return assert.fail('the recording has a result line')
      assert.deepStrictEqual([usage.outputTokens, take(new ModelTime({ startedAt: 0 }), usage)], [750, 6_300])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('goes on from the total the previous turn left, and is unknown when that total is another process’s', () =>
    Effect.gen(function* () {
      const [first, second] = yield* recordedUsages('real-warm-steer')
      if (first === undefined || second === undefined) return assert.fail('the recording has three result lines')
      const before = new ModelTime({ startedAt: 0 })
      take(before, first)
      assert.strictEqual(take(new ModelTime({ startedAt: 0, total: before.total }), second), 511)
      assert.isUndefined(take(new ModelTime({ startedAt: 0 }), second))
      assert.isUndefined(take(new ModelTime({ startedAt: 0, total: { ms: 1_519, outputTokens: 200 } }), second))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  const codex = (line: Schema.Json) => Option.getOrElse(codexProtocol.parseLine(JSON.stringify(line)), (): ReadonlyArray<ExternalEvent> => [])
  const command = (id: string) => ({ id, type: 'command_execution', command: 'ls' })
  const codexTurn = (lines: ReadonlyArray<readonly [number, Schema.Json]>) => {
    const time = new ModelTime({ startedAt: 0 })
    let taken: number | undefined
    for (const [at, line] of lines)
      for (const event of codex(line)) {
        time.see(event, at)
        if (event._tag === 'Usage') taken = take(time, event, at)
      }
    return taken
  }
  const completed = { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50 } }

  it('leaves out the time a Codex tool ran, and counts tools side by side once', () => {
    assert.strictEqual(
      codexTurn([
        [1_000, { type: 'thread.started', thread_id: 't1' }],
        [2_000, { type: 'item.started', item: command('a') }],
        [3_000, { type: 'item.started', item: command('b') }],
        [10_000, { type: 'item.completed', item: command('a') }],
        [12_000, { type: 'item.completed', item: command('b') }],
        [14_000, completed],
      ]),
      3_000,
    )
  })

  it('is unknown for a Codex tool that never said when it started', () => {
    assert.isUndefined(
      codexTurn([
        [1_000, { type: 'thread.started', thread_id: 't1' }],
        [10_000, { type: 'item.completed', item: command('a') }],
        [14_000, completed],
      ]),
    )
  })

  it('is unknown for a turn with a subagent, whose tokens Codex may not count', () => {
    const time = new ModelTime({ startedAt: 0 })
    time.see({ _tag: 'Subagent', parent: 'a', activity: { _tag: 'Text', text: 'hi' } }, 1_000)
    assert.isUndefined(time.take({ time: { _tag: 'ToolsMarked' }, outputTokens: 50, at: 2_000 }))
    // The next row starts clean.
    assert.strictEqual(time.take({ time: { _tag: 'ToolsMarked' }, outputTokens: 50, at: 5_000 }), 3_000)
  })

  it('is unknown for a runtime that reports neither', () => {
    assert.isUndefined(new ModelTime({ startedAt: 0 }).take({ time: undefined, outputTokens: 50, at: 2_000 }))
  })
})
