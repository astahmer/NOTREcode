import { assert, describe } from '@effect/vitest'
import { agentRun, agentSteer } from '@notrecode/agent-loop'
import { agentQueueAdd, agentQueueList, agentQueueSend } from '@notrecode/agent-loop/queue'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet, runsList, runsWatch } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Ref, Schedule, Schema, Stream } from 'effect'
import { type ChildProcess, ChildProcessSpawner } from 'effect/process'
import { McpGatewayServers } from '../src/mcp-gateway.ts'
import { live, messagesOf, scratch, session, spawns, textOf, type Scratch } from './harness.ts'

/** A fake Claude one CLI per turn, logging the preset env, thread and arguments of every start. */
const fakeClaude = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const beside = (name: string) => path.join(path.dirname(dirs.home), name)
    const script = yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
    const file = beside('claude')
    const log = beside('launches.log')
    const body = [
      '#!/bin/sh',
      `printf '%s\\t%s\\t%s\\n' "\${NOTRE_PRESET_ID-unset}" "\${NOTRE_THREAD_ID-unset}" "$*" >> '${log}'`,
      `exec env FAKE_CLI_SPAWNS='${beside('spawns.log')}' '${process.execPath}' '${script}' "$@"`,
      '',
    ].join('\n')
    yield* fs.writeFileString(file, body)
    yield* fs.chmod(file, 0o755)

    return {
      binary: file,
      launched: Effect.map(fs.readFileString(log).pipe(Effect.orElseSucceed(() => '')), text =>
        text
          .split('\n')
          .filter(line => line !== '')
          .map(line => {
            const [preset = 'unset', thread = '', args = ''] = line.split('\t')
            return { preset, thread, args, tools: /--tools (\S+)/u.exec(args)?.[1] }
          }),
      ),
    }
  })

const reviewer = 'AskUserQuestion,Glob,Grep,Read,TaskCreate,TaskGet,TaskList,TaskUpdate,TodoWrite,ToolSearch'

const say = (thread: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }))

const setSavedAgent = (threadId: string, profile: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invokeEncoded('config.set', { key: 'agent-loop.agent', value: profile, scope: 'thread', thread: threadId }),
  )

const refusedMessage = (agent: string) => `the agent ${agent} of this thread was deleted, so the turn was not started. Choose another agent for this thread`
const refusedHint = `Pick one in the composer's agent select. Messages already in the thread are read by the next turn; a queued message goes out with Send now.`

const runClaude = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true }))

const settled = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
      Effect.andThen(kernel.invoke(runsGet, { runId })),
    ),
  )

const textParts = (messages: ReadonlyArray<Message>, text: string) =>
  messages.flatMap(message => message.parts).filter(part => part._tag === 'Text' && part.text === text).length

const countOf = (text: string, needle: string) => text.split(needle).length - 1

const argsOf = (command: ChildProcess.Command): ReadonlyArray<string> => (command._tag === 'StandardCommand' ? command.args.map(word => String(word)) : [])

/** The real spawner, with every command it starts written down. */
const recording = (launched: Ref.Ref<ReadonlyArray<string>>) => (real: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
  ChildProcessSpawner.make(command =>
    Effect.andThen(
      Ref.update(launched, all => [...all, argsOf(command).join(' ')]),
      real.spawn(command),
    ),
  )

interface Launched {
  readonly preset: string
  readonly thread: string
  readonly args: string
  readonly tools: string | undefined
}

const launchedAtLeast = (claude: { readonly launched: Effect.Effect<ReadonlyArray<Launched>> }, count: number) =>
  claude.launched.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: lines => lines.length >= count }), Effect.timeout('15 seconds'))

const Trigger = Schema.Struct({ trigger: Schema.Struct({ id: Schema.String }) })
const decodeTrigger = Schema.decodeUnknownOption(Trigger)
const FireProbe = Schema.Struct({ outcome: Schema.String, reason: Schema.String })
const decodeFire = Schema.decodeUnknownOption(FireProbe)
const WireFailure = Schema.Struct({
  _tag: Schema.Literal('OperationFailed'),
  error: Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String) }),
})
const decodeWireFailure = Schema.decodeUnknownOption(WireFailure)

describe('a wake or mail on a thread with a saved agent', () => {
  live(
    'uses the saved agent’s preset list and brief, and a thread without one starts as before',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const claude = yield* fakeClaude(dirs)
        const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined }, shellHook: false })
        yield* session(
          {
            ...dirs,
            mode: 'claude',
            tools: true,
            claudeBinary: claude.binary,
            mcpGateway: gateway,
            agentLoop: { agents: [{ id: 'held', preset: 'reviewer' }] },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel

            // (a) A fired wake that names no agent.
            const woken = yield* kernel.invoke(threadsCreate, { title: 'wake me' })
            yield* say(woken.id, 'first')
            yield* setSavedAgent(woken.id, 'held')
            assert.strictEqual((yield* runClaude(woken.id)).state, 'completed')
            const made = yield* kernel.invokeEncoded('wake.me', {
              threadId: woken.id,
              on: 'timer',
              target: '1h',
              message: 'wake up',
            })
            const trigger = decodeTrigger(made)
            assert.isTrue(trigger._tag === 'Some')
            if (trigger._tag !== 'Some') return
            yield* kernel.invokeEncoded('triggers.runNow', { id: trigger.value.trigger.id, summary: 'test wake' })
            const wokenLaunches = yield* launchedAtLeast(claude, 2)
            const wake = wokenLaunches[1]
            assert.strictEqual(wake?.thread, woken.id)
            assert.strictEqual(wake?.tools, reviewer)
            assert.include(wake?.args, '"NOTRE_PRESET_ID":"reviewer"', 'the woken turn carries the saved profile’s preset to the gateway')

            // (b) Mail to the idle thread.
            const mailed = yield* kernel.invoke(threadsCreate, { title: 'mail me' })
            yield* say(mailed.id, 'first')
            yield* setSavedAgent(mailed.id, 'held')
            assert.strictEqual((yield* runClaude(mailed.id)).state, 'completed')
            yield* kernel.invokeEncoded('agents.send', { to: `thread:${mailed.id}`, body: 'mail says hi', wake: true })
            const mailedLaunches = yield* launchedAtLeast(claude, 3)
            const mail = mailedLaunches[2]
            assert.strictEqual(mail?.thread, mailed.id)
            assert.strictEqual(mail?.tools, reviewer)
            assert.include(mail?.args, '"NOTRE_PRESET_ID":"reviewer"')

            // A thread with no saved agent starts exactly as before.
            const plain = yield* kernel.invoke(threadsCreate, { title: 'plain' })
            yield* say(plain.id, 'first')
            assert.strictEqual((yield* runClaude(plain.id)).state, 'completed')
            const plainLaunches = yield* launchedAtLeast(claude, 4)
            const free = plainLaunches[3]
            assert.strictEqual(free?.thread, plain.id)
            assert.isUndefined(free?.tools)
            assert.strictEqual(free?.preset, 'unset')
          }),
        )
      }),
    spawns(4),
  )
})

describe('a saved agent that cannot take the turn', () => {
  live(
    'refuses a turn naming no profile when the thread’s saved agent no longer exists, before anything starts',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const claude = yield* fakeClaude(dirs)
        const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined }, shellHook: false })
        yield* session(
          { ...dirs, mode: 'claude', tools: true, claudeBinary: claude.binary, mcpGateway: gateway },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'gone' })
            yield* say(thread.id, 'first')
            yield* setSavedAgent(thread.id, 'gone-agent')
            const refused = yield* kernel
              .invoke(agentRun, {
                threadId: thread.id,
                agent: 'claude-code',
                wait: true,
                message: { parts: [{ _tag: 'Text', text: 'again' }] },
              })
              .pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'AgentLoopFailure')
            const message = refused._tag === 'AgentLoopFailure' ? refused.message : ''
            const hint = refused._tag === 'AgentLoopFailure' ? refused.hint : ''
            const refusal = refused._tag === 'AgentLoopFailure' ? refused.refusal : undefined
            assert.strictEqual(message, refusedMessage('gone-agent'))
            assert.strictEqual(hint, refusedHint)
            assert.strictEqual(refusal, 'saved-agent')
            assert.lengthOf(yield* claude.launched, 0, 'no CLI started')
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: thread.id, limit: 10 }), 0, 'no run recorded')
            const { messages } = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 20 })
            assert.lengthOf(messages, 1, 'the refused turn posted no message')
          }),
        )
      }),
    spawns(1),
  )

  live(
    'refuses a turn on another CLI when the saved agent runs on Claude Code and its preset names a tool list',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const launched = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          {
            ...dirs,
            mode: 'both',
            config: true,
            agentLoop: { agents: [{ id: 'elsewhere', preset: 'reviewer', harness: 'claude-code' }] },
            spawner: recording(launched),
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'elsewhere' })
            yield* say(thread.id, 'first')
            yield* setSavedAgent(thread.id, 'elsewhere')
            const refused = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'codex', wait: true }).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'AgentLoopFailure')
            const message = refused._tag === 'AgentLoopFailure' ? refused.message : ''
            const hint = refused._tag === 'AgentLoopFailure' ? refused.hint : ''
            const refusal = refused._tag === 'AgentLoopFailure' ? refused.refusal : undefined
            assert.include(message, 'preset reviewer')
            assert.include(message, 'codex cannot be kept to its tool list')
            assert.include(message, 'so the turn was not started')
            assert.include(hint, 'Pick a Claude Code or API model for this thread.')
            assert.include(hint, `notre presets set none ${thread.id}`)
            assert.strictEqual(refusal, 'saved-agent')
            assert.isFalse(
              (yield* Ref.get(launched)).some(line => line.includes('fake-cli')),
              'no CLI started',
            )
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: thread.id, limit: 10 }), 0, 'no run recorded')
            const { messages } = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 20 })
            assert.lengthOf(messages, 1, 'the refused turn posted no message')
          }),
        )
      }),
    spawns(1),
  )

  live(
    'a saved agent on another CLI whose preset names no tool list still starts the turn as before',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const launched = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          {
            ...dirs,
            mode: 'both',
            config: true,
            agentLoop: { agents: [{ id: 'elsewhere-free', preset: 'executor', harness: 'claude-code' }] },
            spawner: recording(launched),
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'free' })
            yield* say(thread.id, 'first')
            yield* setSavedAgent(thread.id, 'elsewhere-free')
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'codex', wait: true })
            const settled = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(settled.state, 'completed', settled.reason ?? '')
            assert.isTrue(
              (yield* Ref.get(launched)).some(line => line.includes('fake-cli')),
              'the codex CLI started',
            )
          }),
        )
      }),
    spawns(1),
  )
})

describe('a refusal loses nothing', () => {
  live(
    'a queued message refused on a deleted saved agent stays failed with its text, then goes out on Send now after another agent is chosen',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const claude = yield* fakeClaude(dirs)
        const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined }, shellHook: false })
        yield* session(
          {
            ...dirs,
            mode: 'claude',
            tools: true,
            claudeBinary: claude.binary,
            mcpGateway: gateway,
            agentLoop: { agents: [{ id: 'held', preset: 'reviewer' }] },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'queued refusal' })
            yield* say(thread.id, 'first')
            yield* setSavedAgent(thread.id, 'held')
            const first = yield* runClaude(thread.id)
            assert.strictEqual(first.state, 'completed')
            yield* setSavedAgent(thread.id, 'gone-agent')

            const queuedText = 'the whole text of a queued message stays in the row'
            const { queued } = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: queuedText })
            const refusedRow = yield* kernel.invoke(agentQueueList, { threadId: thread.id }).pipe(
              Effect.map(list => list.messages.find(message => message.id === queued.id)),
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: row => row?.state === 'failed' }),
              Effect.timeout('15 seconds'),
            )
            assert.isDefined(refusedRow)
            assert.strictEqual(refusedRow?.state, 'failed')
            assert.strictEqual(refusedRow?.text, queuedText, 'the full text stays in the row')
            assert.strictEqual(refusedRow?.error, refusedMessage('gone-agent'), 'the refusal reason is kept')
            assert.isTrue(refusedRow?.posted, 'its message is in the thread')
            assert.lengthOf(yield* claude.launched, 1, 'no CLI started for the refused turn')

            // A later completed turn on another thread: the refused row is still failed and did not send itself again.
            const other = yield* kernel.invoke(threadsCreate, { title: 'other thread' })
            yield* say(other.id, 'another')
            yield* setSavedAgent(other.id, 'held')
            assert.strictEqual((yield* runClaude(other.id)).state, 'completed')
            const stillRefused = (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages.find(message => message.id === queued.id)
            assert.strictEqual(stillRefused?.state, 'failed')
            assert.strictEqual(stillRefused?.text, queuedText)
            assert.strictEqual(textParts(yield* messagesOf(thread.id), queuedText), 1, 'the queued text stands once, not again by itself')
            assert.lengthOf(
              (yield* claude.launched).filter(line => line.thread === thread.id),
              1,
              'no CLI started for the refused row meanwhile',
            )

            yield* setSavedAgent(thread.id, 'held')
            const { sent } = yield* kernel.invoke(agentQueueSend, { threadId: thread.id, id: queued.id })
            assert.isNotNull(sent)
            if (sent === null) return
            const done = yield* settled(sent.runId)
            assert.strictEqual(done.state, 'completed', done.reason ?? '')
            assert.lengthOf((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, 0, 'the row is gone')
            const after = yield* messagesOf(thread.id)
            assert.strictEqual(textParts(after, queuedText), 1, 'the text stands in the thread exactly once')
            assert.include(textOf(after), `echo: ${queuedText}`, 'the chosen agent answered it')
          }),
        )
      }),
    spawns(3),
  )

  live(
    'a steer on an ended turn keeps its text when the saved agent is deleted, and is answered after another agent is chosen',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const claude = yield* fakeClaude(dirs)
        const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined }, shellHook: false })
        yield* session(
          {
            ...dirs,
            mode: 'claude',
            tools: true,
            claudeBinary: claude.binary,
            mcpGateway: gateway,
            agentLoop: { agents: [{ id: 'held', preset: 'reviewer' }] },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'steer refusal' })
            yield* say(thread.id, 'first')
            yield* setSavedAgent(thread.id, 'held')
            const first = yield* runClaude(thread.id)
            assert.strictEqual(first.state, 'completed')
            yield* setSavedAgent(thread.id, 'gone-agent')

            const steerText = 'and a follow-up'
            const refused = yield* kernel.invoke(agentSteer, { runId: first.runId, text: steerText }).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'AgentLoopFailure')
            if (refused._tag !== 'AgentLoopFailure') return
            assert.strictEqual(textParts(yield* messagesOf(thread.id), steerText), 1, 'the steering text is in the thread once')
            assert.strictEqual(refused.message, refusedMessage('gone-agent'))
            assert.strictEqual(refused.hint, refusedHint)
            assert.strictEqual(refused.refusal, 'saved-agent')
            assert.lengthOf(yield* claude.launched, 1, 'no CLI started for the refused steer')

            yield* setSavedAgent(thread.id, 'held')
            const answered = yield* runClaude(thread.id)
            assert.strictEqual(answered.state, 'completed')
            const after = yield* messagesOf(thread.id)
            assert.strictEqual(textParts(after, steerText), 1, 'the steering text stands once')
            assert.include(textOf(after), `echo: ${steerText}`, 'the chosen agent answered the steering text')
            assert.lengthOf(yield* claude.launched, 2, 'the chosen agent ran one CLI turn')
          }),
        )
      }),
    spawns(2),
  )

  live(
    'a refused mail gives the sender the refusal and keeps the mail text in the thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const claude = yield* fakeClaude(dirs)
        const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined }, shellHook: false })
        yield* session(
          {
            ...dirs,
            mode: 'claude',
            tools: true,
            claudeBinary: claude.binary,
            mcpGateway: gateway,
            agentLoop: { agents: [{ id: 'held', preset: 'reviewer' }] },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'mail refusal' })
            yield* say(thread.id, 'first')
            yield* setSavedAgent(thread.id, 'held')
            const first = yield* runClaude(thread.id)
            assert.strictEqual(first.state, 'completed')
            yield* setSavedAgent(thread.id, 'gone-agent')

            const failed = yield* kernel.invokeEncoded('agents.send', { to: `thread:${thread.id}`, body: 'mail says hi', wake: true }).pipe(Effect.flip)
            const detail = decodeWireFailure(failed)
            assert.isTrue(detail._tag === 'Some', `the sender gets an operation failure: ${failed._tag}`)
            if (detail._tag !== 'Some') return
            assert.strictEqual(detail.value.error._tag, 'MailFailure')
            assert.include(detail.value.error.message ?? '', refusedMessage('gone-agent'))
            assert.strictEqual(countOf(textOf(yield* messagesOf(thread.id)), 'mail says hi'), 1, 'the mail text is in the thread once')
            assert.lengthOf(yield* claude.launched, 1, 'no CLI started for the refused mail')
          }),
        )
      }),
    spawns(1),
  )

  live(
    'a refused timer wake keeps its text and the not-started line once, also when the fire is tried again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const claude = yield* fakeClaude(dirs)
        const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined }, shellHook: false })
        yield* session(
          {
            ...dirs,
            mode: 'claude',
            tools: true,
            claudeBinary: claude.binary,
            mcpGateway: gateway,
            agentLoop: { agents: [{ id: 'held', preset: 'reviewer' }] },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'wake refusal' })
            yield* say(thread.id, 'first')
            yield* setSavedAgent(thread.id, 'held')
            const first = yield* runClaude(thread.id)
            assert.strictEqual(first.state, 'completed')
            yield* setSavedAgent(thread.id, 'gone-agent')

            const made = yield* kernel.invokeEncoded('wake.me', {
              threadId: thread.id,
              on: 'timer',
              target: '1h',
              message: 'wake up',
            })
            const trigger = decodeTrigger(made)
            assert.isTrue(trigger._tag === 'Some')
            if (trigger._tag !== 'Some') return
            const notStarted = `Not started: ${refusedMessage('gone-agent')}. ${refusedHint}`
            const fire = (key: string) =>
              kernel.invokeEncoded('triggers.runNow', { id: trigger.value.trigger.id, key, summary: 'test wake' }).pipe(Effect.map(decodeFire))

            const firstFire = yield* fire('wake-retry')
            assert.isTrue(firstFire._tag === 'Some')
            if (firstFire._tag !== 'Some') return
            assert.strictEqual(firstFire.value.outcome, 'failed')
            assert.include(firstFire.value.reason, refusedMessage('gone-agent'))
            const afterFirst = yield* messagesOf(thread.id)
            assert.strictEqual(textParts(afterFirst, 'wake up'), 1, 'the wake text is in the thread')
            assert.strictEqual(textParts(afterFirst, notStarted), 1, 'the not-started line is in the thread')
            assert.lengthOf(yield* claude.launched, 1, 'no CLI started for the refused wake')

            const retried = yield* fire('wake-retry')
            assert.isTrue(retried._tag === 'Some')
            if (retried._tag !== 'Some') return
            assert.strictEqual(retried.value.outcome, 'failed')
            assert.include(retried.value.reason, refusedMessage('gone-agent'))
            const afterRetry = yield* messagesOf(thread.id)
            assert.strictEqual(textParts(afterRetry, 'wake up'), 1, 'trying the fire again posts the wake text no second time')
            assert.strictEqual(textParts(afterRetry, notStarted), 1, 'trying the fire again posts the not-started line no second time')
            assert.lengthOf(yield* claude.launched, 1, 'no CLI started for the refused wake retry')
          }),
        )
      }),
    spawns(1),
  )
})
