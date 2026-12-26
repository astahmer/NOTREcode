import { assert, describe, it } from '@effect/vitest'
import { platform } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * What happens in other threads while a person allows a change to agents' rights: a turn that is running, a card that
 * waits and a question that is open all go on, also when the change makes the server load its plugins again.
 */

const Created = Schema.Struct({ id: Schema.String })
const Runs = Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String }))
const Questions = Schema.Array(Schema.Struct({ id: Schema.String, threadId: Schema.NullOr(Schema.String) }))
const Setting = Schema.Struct({ value: Schema.Json })
const Presets = Schema.Struct({ presets: Schema.Array(Schema.Struct({ id: Schema.String })) })

const mine = { id: 'mine', name: 'Mine', description: '', instructions: 'Be brief.', model: 'scripted/default' }

const cases = [
  { name: 'a change a person allows on its card', reloads: false },
  { name: 'a setting that loads the plugins again', reloads: true },
] as const

describe('web: other threads while agents’ rights change', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(cases)(
      '$name: a running turn, a waiting card and an open question go on',
      ({ reloads }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const gate = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-rights-running-' }), 'open')
          const script = JSON.stringify([
            { match: 'Hold the build', toolCalls: [{ name: 'shell_run', params: { command: `while [ ! -e ${gate} ]; do sleep 0.05; done; echo released` } }] },
            { match: 'Hold the build', text: ['The build is done.'] },
            { match: 'Make a preset', toolCalls: [{ name: 'agentPresets_create', params: { preset: mine } }] },
            { match: 'Make a preset', text: ['The preset is made.'] },
            {
              match: 'Ask me first',
              toolCalls: [{ name: 'questions_ask', params: { questions: [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] } }],
            },
            { match: 'Ask me first', text: ['Thank you for the answer.'] },
            { match: 'Review by default', toolCalls: [{ name: 'agentPresets_set', params: { preset: 'reviewer' } }] },
            { match: 'Review by default', text: ['Reviewer is the default now.'] },
          ])
          const { invoke } = yield* openLiveSession(script, { devArgs: ['--project', path.resolve(import.meta.dirname, '..')] })
          const tools = ['shell.run', 'questions.ask', 'agentPresets.create', 'agentPresets.set']
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools, model: 'scripted/default' }] })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })

          const start = (text: string) =>
            Effect.gen(function* () {
              const { id } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: text }))
              yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text }] })
              yield* invoke('agent.run', { threadId: id, agent: 'default', wait: false })

              return id
            })
          const runOf = (threadId: string) =>
            Effect.gen(function* () {
              const [run] = Schema.decodeUnknownSync(Runs)(yield* invoke('runs.list', { threadId, kind: 'agent.turn', limit: 1 }))
              if (run === undefined) return yield* Effect.die(new Error(`thread ${threadId} has no turn`))

              return run
            })
          const reaches = (threadId: string, state: string) =>
            runOf(threadId).pipe(
              Effect.repeat({ until: run => run.state === state, schedule: Schedule.spaced('50 millis') }),
              Effect.timeoutOrElse({
                duration: '20 seconds',
                orElse: () => Effect.flatMap(runOf(threadId), run => Effect.die(new Error(`the turn is ${run.state}, not ${state}`))),
              }),
            )
          const openQuestion = (threadId: string) =>
            Effect.map(invoke('questions.list', {}), answer => Schema.decodeUnknownSync(Questions)(answer).find(question => question.threadId === threadId))
          const says = (threadId: string, text: string) =>
            Effect.map(invoke('messages.list', { thread: threadId }), answer => assert.include(JSON.stringify(answer), text))

          const building = yield* start('Hold the build')
          const waiting = yield* start('Make a preset')
          const asking = yield* start('Ask me first')
          const card = yield* reaches(waiting, 'waitingApproval')
          const question = yield* openQuestion(asking).pipe(
            Effect.repeat({ until: found => found !== undefined, schedule: Schedule.spaced('50 millis') }),
            Effect.timeout('20 seconds'),
          )
          const before = { building: yield* runOf(building), asking: yield* runOf(asking) }
          assert.strictEqual(before.building.state, 'running')

          if (reloads) {
            const set = yield* invoke('config.set', { key: 'agent-presets.picker', value: false })
            assert.match(JSON.stringify(set), /"generation":\d/u, 'this change loads the plugins again')
          } else {
            const changing = yield* start('Review by default')
            yield* invoke('runs.approve', { runId: (yield* reaches(changing, 'waitingApproval')).runId })
            yield* reaches(changing, 'completed')
            yield* says(changing, 'Reviewer is the default now.')
            const { value } = Schema.decodeUnknownSync(Setting)(yield* invoke('config.resolve', { key: 'agent-presets.preset' }))
            assert.strictEqual(value, 'reviewer')
          }

          assert.deepStrictEqual({ building: yield* runOf(building), asking: yield* runOf(asking) }, before, 'both turns still run')
          assert.deepStrictEqual(yield* runOf(waiting), card, 'the card still waits')
          assert.deepStrictEqual(yield* openQuestion(asking), question, 'the question is still open')

          yield* fs.writeFileString(gate, '')
          yield* invoke('runs.approve', { runId: card.runId })
          yield* invoke('questions.answer', { id: question?.id ?? '', selected: ['A'] })
          for (const [thread, text] of [
            [building, 'The build is done.'],
            [waiting, 'The preset is made.'],
            [asking, 'Thank you for the answer.'],
          ] as const) {
            yield* reaches(thread, 'completed')
            yield* says(thread, text)
          }
          const { presets } = Schema.decodeUnknownSync(Presets)(yield* invoke('agentPresets.list', {}))
          assert.include(
            presets.map(({ id }) => id),
            'mine',
          )
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
