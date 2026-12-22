import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type AgentInfo, type AgentModelCatalog, type AgentModelChoice, agentsList } from '@notrecode/agent-loop/contracts'
import type { ReplCalls } from '@notrecode/agent-loop/cli/turn'
import { failure, Output } from '@notrecode/cli-plugin'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type ModelInfo, modelsList } from '@notrecode/models/contracts'
import { type Message, messagesList, type Thread, threadsGet } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Path, Queue, Ref, Stdio, Stream, Terminal } from 'effect'
import { type ReplGenerated, replLoop, type ReplShell } from '../src/repl-loop.ts'

/**
 * `/model` sends the model and the runtime together, and a saved choice belongs to the thread it was made on.
 *
 * A CLI's ids are its own: `/model <id>` sets the agent that listed it, so a turn never asks one CLI for another's model.
 * A native id takes a thread that runs a CLI back to the native agent. `/switch` restores the pair the thread was given,
 * or the defaults when it never had one: a pick made on one thread never follows this terminal to another.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt: 0,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

/** A native agent, or — with ids — the CLI agent that lists them and nothing else. */
const agent = (id: string, isDefault: boolean, choices: ReadonlyArray<string> = []): AgentInfo => {
  const native: AgentInfo = {
    id,
    description: `${id} answers`,
    model: null,
    systemPrompt: '',
    tools: [],
    approvalMode: 'inherit',
    maxSteps: 10,
    isDefault,
  }
  if (choices.length === 0) return native
  const modelChoices: ReadonlyArray<AgentModelChoice> = choices.map(choice => ({
    id: choice,
    source: 'discovered',
    accounts: ['claude-1'],
    available: true,
    efforts: [],
  }))
  const modelCatalog: AgentModelCatalog = { state: 'discovered', detail: `${choices.length} model(s) from the CLI's own catalog` }
  return { ...native, external: true, modelChoices, modelCatalog }
}

const modelInfo = (id: string): ModelInfo => ({ id, provider: 'scripted', available: true, price: null })

/** What the installation answers: two native agents, two CLI agents with their own ids, and two native models. */
const catalog = {
  agents: [
    agent('default', true),
    agent('reviewer', false),
    agent('claude-code', false, ['claude-opus-4-1', 'claude-sonnet-4-5']),
    agent('codex', false, ['gpt-5-codex']),
  ],
  models: [modelInfo('scripted/default'), modelInfo('scripted/alt')],
}

/** A thread page with nothing in it: `/switch` prints the tail of a thread it opens. */
const emptyMessages: ReadonlyArray<Message> = []

const catalogPlugin = (answered: typeof catalog) =>
  definePlugin({
    id: 'catalog-fixture',
    version: '1.0.0',
    operations: [agentsList, modelsList, threadsGet, messagesList],
    setup: Effect.succeed([
      contribute(agentsList).impl({ name: 'fixture', run: () => Effect.succeed(answered.agents) }),
      contribute(modelsList).impl({ name: 'fixture', run: () => Effect.succeed(answered.models) }),
      contribute(threadsGet).impl({ name: 'fixture', run: input => Effect.succeed(thread(input.thread, `thread ${input.thread}`)) }),
      contribute(messagesList).impl({
        name: 'fixture',
        run: () => Effect.succeed({ messages: emptyMessages, next: null }),
      }),
    ]),
  })

/** A line-mode terminal fed from a list: `readLine` answers each line, then fails like a closed stdin. */
const scriptedTerminal = (lines: ReadonlyArray<string>) =>
  Layer.effect(
    Terminal.Terminal,
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<string, Terminal.QuitError>()
      for (const line of lines) yield* Queue.offer(queue, line)
      yield* Queue.fail(queue, new Terminal.QuitError({}))

      return Terminal.make({
        columns: Effect.succeed(100),
        rows: Effect.succeed(30),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Queue.take(queue),
        display: () => Effect.void,
      })
    }),
  )

/** A kernel as the loop's calls: a failure reads as one sentence and a hint, as the CLI hands it over. */
const callsOf = (kernel: KernelShape): ReplCalls => {
  const failed = (error: unknown) => failure(String(error), 'This test answers agents, models and threads only.', 'operation_failed')
  return {
    invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.mapError(failed)),
    stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.mapError(failed)),
    invokeEncoded: (operationId, input) => kernel.invokeEncoded(operationId, input).pipe(Effect.mapError(failed)),
    streamEncoded: (operationId, input) => kernel.streamEncoded(operationId, input).pipe(Stream.mapError(failed)),
  }
}

const emptyShell: ReplShell<ReplGenerated, never> = {
  tableCommands: [],
  generatedCommands: Effect.succeed([]),
  generatedFor: () => Effect.succeed(undefined),
  slashFallback: () => Effect.void,
  runGenerated: () => Effect.void,
}

/** Runs one REPL session over the scripted lines and answers everything it printed. */
const session = (lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cli-repl-' })
    const home = path.join(root, 'home')
    yield* fs.makeDirectory(home, { recursive: true })
    const kernel = yield* makeKernel([catalogPlugin(catalog)])
    const printed = yield* Ref.make('')
    const append = (text: string) => Ref.update(printed, current => current + text)
    const loop = replLoop({
      calls: callsOf(kernel),
      shell: emptyShell,
      home,
      project: root,
      options: { agent: undefined, model: undefined, thread: undefined, continueLast: false, resumePick: false, initialPrompt: undefined },
    })
    const environment = Layer.mergeAll(
      Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(`${lines.join('\n')}\n`)), stdinIsTerminal: Effect.succeed(false) }),
      scriptedTerminal(lines),
      Layer.succeed(Output, {
        write: append,
        line: text => append(`${text ?? ''}\n`),
        status: text => append(`${text ?? ''}\n`),
        diagnostic: append,
      }),
    )
    yield* loop.pipe(Effect.provide(environment))
    return yield* Ref.get(printed)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie)

describe('the model and the runtime a REPL picks', () => {
  it.live(
    'a CLI id takes its runtime with it, and a native id moves the thread back to the native agent',
    () =>
      Effect.gen(function* () {
        const screen = yield* session(['/model claude-opus-4-1', '/model scripted/alt', '/exit'])
        assert.include(screen, '[model claude-opus-4-1 on claude-code for the next turns]', 'the pick set the runtime too')
        assert.include(screen, '[model scripted/alt on default for the next turns]', 'a native id left the CLI')
      }),
    30_000,
  )

  it.live(
    'an id one CLI lists sets that CLI, and an id nobody lists keeps the agent the thread already runs',
    () =>
      Effect.gen(function* () {
        const screen = yield* session(['/model claude-opus-4-1', '/model gpt-5-codex', '/model anthropic/claude', '/exit'])
        assert.include(screen, '[model claude-opus-4-1 on claude-code for the next turns]')
        assert.include(screen, '[model gpt-5-codex on codex for the next turns]', 'the second CLI list serves its own id')
        // Nobody advertises it and the thread runs a CLI: the CLI here would refuse it, so the pick returns to native.
        assert.include(screen, '[model anthropic/claude on default for the next turns]')
      }),
    30_000,
  )

  it.live(
    'the model list names the runtime behind every CLI id, and lists the native models apart',
    () =>
      Effect.gen(function* () {
        const screen = yield* session(['/model', '/exit'])
        assert.include(screen, 'claude-opus-4-1\tclaude-code · from the CLI')
        assert.include(screen, 'gpt-5-codex\tcodex · from the CLI')
        assert.include(screen, 'scripted/alt')
      }),
    30_000,
  )

  it.live(
    'a choice belongs to the thread it was made on: switching away drops it, and switching back restores the pair',
    () =>
      Effect.gen(function* () {
        const screen = yield* session(['/switch t1', '/model claude-sonnet-4-5', '/switch t2', '/model', '/switch t1', '/model', '/exit'])
        assert.include(screen, '[thread t2: thread t2]')
        assert.include(screen, '[thread t1: thread t1]')
        // The pair is marked on t1's list and on no other thread's: one occurrence, after the switch back.
        assert.strictEqual(screen.split('* claude-sonnet-4-5\tclaude-code').length - 1, 1)
        assert.notInclude(screen, '* scripted/alt')
      }),
    30_000,
  )
})
