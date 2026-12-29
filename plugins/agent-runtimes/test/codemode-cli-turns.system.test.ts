import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsWatch } from '@notrecode/runs'
import { messagesSend } from '@notrecode/threads/contracts'
import { Effect, Schema, Stream } from 'effect'
import { McpGatewayServers } from '../src/mcp-gateway.ts'
import { type Scratch, firstBootInSetup, live, messagesOf, scratch, session, spawns, textOf, threadWith } from './harness.ts'

firstBootInSetup()

const claudeOptions = (dirs: Scratch) => ({
  ...dirs,
  mode: 'claude' as const,
  config: true,
  claudeArgs: ['--fake-echo-argv'],
  mcpGateway: McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined } }),
})

const set = (key: string, value: string | boolean, extra: { readonly scope?: string; readonly thread?: string; readonly project?: string } = {}) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invokeEncoded('config.set', { key, value, ...extra }))

const countOnly = (text: string) => text.split('--only').length - 1

describe('which Claude Code turns get the one-tool code mode by default', () => {
  live(
    'Opus 5.6 gets it, another Claude model does not, and a switch inside a thread turns it off on the next turn',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          claudeOptions(dirs),
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const opus = yield* threadWith('say hello')
            const first = yield* kernel.invoke(agentRun, { threadId: opus, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            assert.strictEqual(first.state, 'completed')
            assert.strictEqual(countOnly(textOf(yield* messagesOf(opus))), 1, 'Opus 5.6 gets one codemode.run tool')

            const other = yield* threadWith('say hello')
            const second = yield* kernel.invoke(agentRun, { threadId: other, agent: 'claude-code', model: 'claude-code/claude-opus-5-5', wait: true })
            assert.strictEqual(second.state, 'completed')
            assert.strictEqual(countOnly(textOf(yield* messagesOf(other))), 0, 'another Claude model keeps the normal list')

            const fresh = yield* threadWith('say hello')
            yield* kernel.invoke(agentRun, { threadId: fresh, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            assert.strictEqual(countOnly(textOf(yield* messagesOf(fresh))), 1)
            yield* kernel.invoke(messagesSend, { thread: fresh, parts: [{ _tag: 'Text', text: 'say hello again' }] })
            yield* Effect.flatMap(Effect.service(Kernel), kernel =>
              kernel.invokeEncoded('config.set', {
                key: 'agent-loop.modelRoute',
                value: { model: 'claude-code/claude-opus-5-5', account: null, effort: null },
                scope: 'thread',
                thread: fresh,
              }),
            )
            const switched = yield* kernel.invoke(agentRun, { threadId: fresh, agent: 'claude-code', wait: true })
            assert.strictEqual(switched.state, 'completed')
            assert.strictEqual(countOnly(textOf(yield* messagesOf(fresh))), 1, 'the next turn on the switched model lists the normal tools')
          }),
        )
      }),
    spawns(4),
  )

  live(
    'codemode.cliTurns off on the thread, the project or the installation gives every turn the normal list',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { ...claudeOptions(dirs), tools: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* threadWith('say hello')
            yield* set('codemode.cliTurns', 'off', { scope: 'thread', thread })
            yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            assert.strictEqual(countOnly(textOf(yield* messagesOf(thread))), 0, 'off on the thread')

            yield* set('codemode.cliTurns', 'off', { scope: 'project', project: dirs.workspace })
            const fromProject = yield* threadWith('say hello')
            yield* kernel.invoke(agentRun, { threadId: fromProject, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            assert.strictEqual(countOnly(textOf(yield* messagesOf(fromProject))), 0, 'off on the project')

            yield* set('codemode.cliTurns', 'off', { scope: 'installation' })
            const second = yield* threadWith('say hello')
            yield* kernel.invoke(agentRun, { threadId: second, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            assert.strictEqual(countOnly(textOf(yield* messagesOf(second))), 0, 'off on the installation')
          }),
        )
      }),
    40_000,
  )

  // One thread, three turns from three sources: a person's run, an agent's mail that wakes the thread, and a person's
  // message that starts another run. Each turn's launch must list the one code tool, the same way.
  live(
    'one thread, three turns (a person, an agent mail, a person again): each launch lists the one code tool',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          claudeOptions(dirs),
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* threadWith('say hello')
            // The thread's model is Opus 5.6, so the mail's turn and the others take the same route.
            yield* kernel.invokeEncoded('config.set', {
              key: 'agent-loop.modelRoute',
              value: { model: 'claude-code/claude-opus-5-6', account: null, effort: null },
              scope: 'thread',
              thread,
            })
            const lines = () => Effect.map(messagesOf(thread), messages => textOf(messages))
            const before = yield* lines()
            const person = yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code', wait: true })
            assert.strictEqual(person.state, 'completed', 'the person turn completed')
            const afterPerson = (yield* lines()).slice(before.length)

            const sent = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.NullOr(Schema.String) }))(
              yield* kernel.invokeEncoded('agents.send', { to: `thread:${thread}`, body: 'a mailed task', wake: true }),
            )
            if (sent.runId === null) return yield* Effect.die('the mail started no turn')
            const mailed = yield* kernel.stream(runsWatch, { runId: sent.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
              Stream.runHead,
            )
            assert.isTrue(mailed._tag === 'Some', 'the mail turn completed')
            const afterMail = (yield* lines()).slice(before.length + afterPerson.length)

            const again = yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'say hello again' }] })
            assert.isDefined(again)
            const last = yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code', wait: true })
            assert.strictEqual(last.state, 'completed', 'the last turn completed')
            const afterLast = (yield* lines()).slice(before.length + afterPerson.length + afterMail.length)

            // Each launch's text carries its own gateway arguments: one `--only codemode.run` per launch, the same list every time.
            assert.strictEqual(countOnly(afterPerson), 1, 'the person turn lists the one code tool')
            assert.strictEqual(countOnly(afterMail), 1, 'the mail turn lists the one code tool')
            assert.strictEqual(countOnly(afterLast), 1, 'the last turn lists the one code tool')
          }),
        )
      }),
    spawns(4),
  )

  live(
    'a codemode plugin switched off gives every turn the normal list',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          claudeOptions(dirs),
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* set('codemode.enabled', false, { scope: 'installation' })
            const thread = yield* threadWith('say hello')
            yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            assert.strictEqual(countOnly(textOf(yield* messagesOf(thread))), 0)
          }),
        )
      }),
    spawns(2),
  )
})
