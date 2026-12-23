import type * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import type { RuntimeServices } from '@notrecode/runtime'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { type Message, ModelRef, messagesSend } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { agentExternalModels } from '@notrecode/agent-runtime-contracts/cli'
import { claudeCodeAgentId } from '@notrecode/agent-runtime-contracts/ids'
import { claudeCodeProtocol, codexProtocol } from '../src/index.ts'
import { detailOf, live, messagesOf, type Scratch, scratch, session, spawns, textOf, threadWith, withSession } from './harness.ts'

/**
 * A thread's model reaches the CLI a turn runs. `agent.run { model }` and the thread's own `agent-loop.defaultModel`
 * pick it, the runtime journals the request and forwards it as the CLI's own model flag, and the CLI's report still
 * names the model on the messages it answers with. Two threads of the same runtime never share one thread's choice.
 */

/** The metadata a runtime writes on a message to name the model that answered it (the agent loop's step stamp). */
const StepStamp = Schema.Struct({
  runId: Schema.String,
  step: Schema.Number,
  promptThrough: Schema.Number,
  model: ModelRef,
})
const decodeStamp = Schema.decodeUnknownOption(StepStamp)

const stampOf = (message: Message) => {
  for (const part of message.parts) if (part._tag === 'Extension' && part.kind === 'agent.step') return Option.getOrUndefined(decodeStamp(part.data))
  return undefined
}

/** The messages one agent answers with: everything but its metadata-only markers (a session marker, a model change). */
const answersOf = (messages: ReadonlyArray<Message>, agent: string) =>
  messages.filter(message => message.author.id === `agent:${agent}` && message.parts.some(part => part._tag !== 'Extension'))

const modelsOf = (messages: ReadonlyArray<Message>, agent: string) => answersOf(messages, agent).map(message => stampOf(message)?.model ?? null)

const TurnInput = Schema.Struct({ model: Schema.optionalKey(Schema.String), selectedModel: Schema.optionalKey(Schema.String) })
type TurnInput = typeof TurnInput.Type

/** The turn a run journaled: what it was asked to run, so a resumed turn and a steering follow-up ask for it again. */
const turnInputOf = (runId: string) =>
  Effect.flatMap(detailOf(runId), detail => {
    const decoded = Schema.decodeUnknownOption(TurnInput)(detail.input)
    assert.isTrue(Option.isSome(decoded), `the run journaled no turn input: ${JSON.stringify(detail.input)}`)
    return Effect.succeed(Option.getOrElse(decoded, (): TurnInput => ({})))
  })

/**
 * The thread layer `notre config set agent-loop.defaultModel <model> --thread <id>` writes, for `values`: it overrides the
 * runtime's live resolver for that one key and hands every other key to it, so `resolveSetting` runs its real precedence
 * (a thread value only for the thread that set one) without a settings store.
 */
const threadModelSetting = (values: ReadonlyMap<string, string>) =>
  definePlugin({
    id: 'thread-model-setting',
    version: '0.0.0',
    operations: [configResolve],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'thread-setting',
        overrides: ['runtime/live'],
        run: (input, previous) => {
          const value = input.key === 'agent-loop.defaultModel' && input.threadId !== undefined ? values.get(input.threadId) : undefined
          if (value !== undefined) return Effect.succeed({ key: input.key, value, source: 'thread' as const, apply: 'reconnect' as const, threadScoped: true })
          return Option.match(previous, {
            onNone: () => Effect.succeed({ key: input.key, value: null, source: 'default' as const, apply: 'reconnect' as const, threadScoped: false }),
            onSome: next => next(input),
          })
        },
      }),
    ]),
  })

/**
 * The model a runtime's definition carries: left out entirely when the runtime configures none, because an absent key and
 * an explicit `undefined` are not the same definition.
 */
const configuredModel = (model: string | undefined): { readonly model?: string } => (model === undefined ? {} : { model })

/**
 * One boot of the claude-code runtime as a distribution ships it, on the fake CLI plus that CLI's own `--fake-echo-argv`
 * so the answer carries the argv the protocol built; `plugins` ride beside it (the thread's settings).
 */
const withClaude = (
  use: (dirs: Scratch) => Effect.Effect<void, unknown, Kernel | NodeServices.NodeServices>,
  plugins: ReadonlyArray<Plugin<RuntimeServices>> = [],
  /** The model this runtime configures (`claudeCodeRuntime({ model })`); none by default, so the CLI runs its own. */
  runtime: { readonly model?: string } = {},
) =>
  Effect.flatMap(scratch, (dirs: Scratch) =>
    session(
      {
        ...dirs,
        mode: 'protocols',
        providers: [
          {
            definition: {
              id: claudeCodeAgentId,
              description: 'Claude Code through `claude -p --output-format stream-json`, echoing the argv it received.',
              protocol: 'claude-code',
              binary: process.execPath,
              args: [dirs.fakeCli, '--fake-echo-argv'],
              ...configuredModel(runtime.model),
            },
            protocols: [claudeCodeProtocol],
          },
          {
            definition: {
              id: 'codex',
              description: 'OpenAI Codex through `codex exec --json`, echoing the argv it received.',
              protocol: 'codex',
              binary: process.execPath,
              args: [dirs.fakeCli, '--fake-codex', '--fake-echo-argv'],
            },
            protocols: [codexProtocol],
          },
        ],
        plugins,
      },
      use(dirs),
    ),
  )

/** `@notrecode/ai-accounts` behind the seam: the efforts the CLI's own list says each model takes. */
const listing = (models: Readonly<Record<string, ReadonlyArray<ReasoningEffort>>>) =>
  definePlugin({
    id: 'test-model-catalog',
    version: '1',
    operations: [agentExternalModels],
    setup: Effect.succeed([
      contribute(agentExternalModels).impl({
        name: 'catalog',
        run: () =>
          Effect.succeed({
            state: 'discovered',
            detail: 'fixture',
            choices: Object.entries(models).map(([id, efforts]) => ({ id, source: 'discovered' as const, accounts: ['login-1'], available: true, efforts })),
          }),
      }),
    ]),
  })

const toMax = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/** What the fake CLI echoed as the argv the protocol built, cut out of its answer. */
const argvOf = (text: string) => {
  const start = text.indexOf('argv:[')
  assert.isAbove(start, -1, `the fake CLI echoed no argv: ${text}`)
  const end = text.indexOf(']', start)
  return text.slice(start + 'argv:['.length, end)
}

describe.concurrent('the model a thread asks an external CLI to run', () => {
  live(
    'routes a keyed turn to Codex once and returns the same run on replay',
    () =>
      withClaude(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('a keyed turn')
          const input = { threadId, model: 'codex/gpt-5-codex', idempotencyKey: 'composer-send', wait: true as const }
          const first = yield* kernel.invoke(agentRun, input).pipe(Effect.timeout('4 seconds'))
          assert.strictEqual(first.state, 'completed')
          assert.strictEqual((yield* kernel.invoke(agentRun, input)).runId, first.runId)
        }),
      ),
    spawns(1),
  )

  live(
    "forwards each thread's own model, journals the request, and keeps the CLI's reported model on the answer",
    () =>
      withClaude(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const opus = yield* threadWith('first')
          const haiku = yield* threadWith('second')
          const first = yield* kernel.invoke(agentRun, { threadId: opus, agent: claudeCodeAgentId, model: 'claude-code/claude-opus-4-1', wait: true })
          const second = yield* kernel.invoke(agentRun, { threadId: haiku, agent: claudeCodeAgentId, model: 'claude-haiku-4-5', wait: true })
          assert.deepStrictEqual([first.state, second.state], ['completed', 'completed'])

          // The runtime's own `<agent>/` namespace is the picker's business, not the CLI's: the flag carries the CLI's id.
          const firstArgv = argvOf(textOf(yield* messagesOf(opus)))
          assert.include(firstArgv, '--model claude-opus-4-1')
          assert.notInclude(firstArgv, 'claude-haiku-4-5', 'a thread runs the model it was asked for, not another thread’s')
          const secondArgv = argvOf(textOf(yield* messagesOf(haiku)))
          assert.include(secondArgv, '--model claude-haiku-4-5')
          assert.notInclude(secondArgv, 'claude-opus-4-1')

          // The request is in the journal as it was asked: a resumed turn and a steering follow-up read it back.
          assert.strictEqual((yield* turnInputOf(first.runId)).model, 'claude-code/claude-opus-4-1')

          // Claude Code names the model it actually ran, and that report wins over the one the thread asked for.
          for (const model of modelsOf(yield* messagesOf(opus), claudeCodeAgentId))
            assert.deepStrictEqual(model, { model: 'claude-sonnet-4-5', provider: claudeCodeAgentId, effort: null })
        }),
      ),
    spawns(2),
  )

  live(
    'lowers an effort the model does not take to the highest it does, and to the highest the CLI takes for a model no catalog lists',
    () =>
      withClaude(
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const argvOn = (model: string) =>
              Effect.gen(function* () {
                const threadId = yield* threadWith('ping')
                yield* kernel.invoke(agentRun, { threadId, agent: claudeCodeAgentId, model, reasoningEffort: 'ultra', wait: true })

                return argvOf(textOf(yield* messagesOf(threadId)))
              })
            assert.include(yield* argvOn('claude-code/claude-opus-5-5'), '--effort max')
            assert.include(yield* argvOn('claude-code/opus'), '--effort max', 'an alias takes what its model takes')
            assert.include(yield* argvOn('claude-code/claude-unlisted'), '--effort max')
          }),
        [listing({ opus: toMax, 'claude-opus-5-5': toMax })],
      ),
    spawns(3),
  )

  live(
    'asks for no model when none is selected, and names a CLI that reports none by the one the thread asked for',
    () =>
      withClaude(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const plain = yield* threadWith('no model at all')
          yield* kernel.invoke(agentRun, { threadId: plain, agent: claudeCodeAgentId, wait: true })
          assert.notInclude(argvOf(textOf(yield* messagesOf(plain))), '--model', 'an unselected model adds no flag')

          // Codex's stream never says which model answered: the thread's own choice is what its answers are named by.
          const codex = yield* threadWith('a codex turn')
          yield* kernel.invoke(agentRun, { threadId: codex, agent: 'codex', model: 'codex/gpt-5-codex', wait: true })
          assert.include(argvOf(textOf(yield* messagesOf(codex))), '--model gpt-5-codex')
          for (const model of modelsOf(yield* messagesOf(codex), 'codex'))
            assert.deepStrictEqual(model, { model: 'gpt-5-codex', provider: 'codex', effort: null })
        }),
      ),
    spawns(2),
  )

  live(
    'takes the model from the thread setting for that thread alone, and an explicit one over it',
    () =>
      Effect.gen(function* () {
        const chosen = new Map<string, string>()
        yield* withClaude(
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const selected = yield* threadWith('first')
              const other = yield* threadWith('second')
              chosen.set(selected, 'claude-sonnet-4-1')

              yield* kernel.invoke(agentRun, { threadId: selected, agent: claudeCodeAgentId, wait: true })
              yield* kernel.invoke(agentRun, { threadId: other, agent: claudeCodeAgentId, wait: true })
              assert.include(argvOf(textOf(yield* messagesOf(selected))), '--model claude-sonnet-4-1', 'the thread’s own setting selects the model')
              assert.notInclude(argvOf(textOf(yield* messagesOf(other))), '--model', 'another thread’s turn has no setting of its own')

              // The setting is a default for the thread, not a lock: `agent.run { model }` still wins for that turn.
              yield* kernel.invoke(messagesSend, { thread: selected, parts: [{ _tag: 'Text', text: 'once more' }] })
              const run = yield* kernel.invoke(agentRun, { threadId: selected, agent: claudeCodeAgentId, model: 'claude-opus-4-1', wait: true })
              assert.include(textOf(yield* messagesOf(selected)), '--model claude-opus-4-1')
              assert.strictEqual((yield* turnInputOf(run.runId)).selectedModel, 'claude-sonnet-4-1', 'the thread setting is journaled beside the request')
            }),
          [threadModelSetting(chosen)],
        )
      }),
    spawns(3),
  )

  live(
    "ignores a thread default from another provider and runs the runtime's own model, while an explicit foreign model is still refused",
    () =>
      Effect.gen(function* () {
        const chosen = new Map<string, string>()
        const foreign = 'opencode-go/deepseek-v4.1-flash'
        yield* withClaude(
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('run whatever this runtime runs')
              // The installation holds a Claude login and an opencode-go key, and the thread's default names the latter.
              chosen.set(threadId, foreign)

              // It is ignored here, never a refusal: the turn runs the model this runtime configures.
              const ambient = yield* kernel.invoke(agentRun, { threadId, agent: claudeCodeAgentId, wait: true })
              assert.strictEqual(ambient.state, 'completed')
              const argv = argvOf(textOf(yield* messagesOf(threadId)))
              assert.include(argv, '--model opus', 'the runtime’s own model ran')
              assert.notInclude(argv, 'deepseek', 'the other provider’s default never reached this CLI')
              assert.isUndefined((yield* turnInputOf(ambient.runId)).selectedModel, 'the ignored default is not journaled as a choice')

              // A model the caller names is a request, not a default: a foreign one is still refused, never replaced.
              yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'run kimi' }] })
              const explicit = yield* kernel.invoke(agentRun, { threadId, agent: claudeCodeAgentId, model: foreign, wait: true }).pipe(Effect.flip)
              assert.strictEqual(explicit._tag, 'OperationDenied')
              assert.include('reason' in explicit ? explicit.reason : '', 'opencode-go', 'the refusal names the provider it cannot run')
            }),
          [threadModelSetting(chosen)],
          { model: 'opus' },
        )
      }),
    spawns(2),
  )

  live(
    "refuses another provider's model instead of launching a CLI that cannot run it",
    () =>
      withClaude(() =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('run a kimi model')
          const refused = yield* kernel
            .invoke(agentRun, { threadId, agent: claudeCodeAgentId, model: 'opencode-go/kimi-k2#fast', wait: true })
            .pipe(Effect.flip)
          // Refused at the call, before a run exists: the reason names the provider and the way to pick a model.
          assert.strictEqual(refused._tag, 'OperationDenied')
          assert.include('reason' in refused ? refused.reason : '', 'opencode-go')
          assert.include('reason' in refused ? refused.reason : '', 'notre models list')
          assert.deepStrictEqual(answersOf(yield* messagesOf(threadId), claudeCodeAgentId), [])
        }),
      ),
    spawns(1),
  )
})

describe.concurrent('the Vibe session a model selects', () => {
  live(
    'resumes the session the same alias opened, and starts a fresh one when the alias changes',
    () =>
      withSession('vibe', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          // Vibe takes `--model` on a new session only, so the alias a session was opened with is what it kept running.
          yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', model: 'vibe/deepseek-v4-1-flash-1017', wait: true })
          assert.include(textOf(yield* messagesOf(threadId)), 'resume:none model:deepseek-v4-1-flash-1017')

          const ask = (text: string, model?: string) =>
            Effect.gen(function* () {
              yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })
              const asked = model === undefined ? { threadId, agent: 'vibe', wait: true } : { threadId, agent: 'vibe', model, wait: true }
              const run = yield* kernel.invoke(agentRun, asked)

              assert.strictEqual(run.state, 'completed')
              return textOf(yield* messagesOf(threadId))
            })

          // The same alias again: the session is resumed and the CLI keeps its model, so no `--model` is passed.
          assert.include(yield* ask('second', 'vibe/deepseek-v4-1-flash-1017'), 'resume:vibe-sess-1 model:none')
          // A different alias: Vibe would ignore it on a resumed session, so this turn opens a new one with it.
          assert.include(yield* ask('third', 'vibe/mistral-medium-3-1'), 'resume:none model:mistral-medium-3-1')
          assert.include(yield* ask('fourth', 'vibe/mistral-medium-3-1'), 'resume:vibe-sess-1 model:none', 'the switched session is the one the thread keeps')

          // The session's own alias is the model a turn that selects none runs: the CLI keeps it, so the turn names it
          // instead of claiming the runtime's default (which Vibe is not running on a resumed session).
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'fifth' }] })
          const carried = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
          assert.strictEqual(carried.state, 'completed')
          assert.include(textOf(yield* messagesOf(threadId)), 'fifth resume:vibe-sess-1 model:none', 'no --model: the session keeps its alias')
          assert.deepStrictEqual(modelsOf(yield* messagesOf(threadId), 'vibe').at(-1), {
            model: 'mistral-medium-3-1',
            provider: 'vibe',
            effort: null,
          })
          // The marker records the alias the turn really ran: the next turn does not think the session changed model.
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'sixth' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
          assert.include(textOf(yield* messagesOf(threadId)), 'sixth resume:vibe-sess-1 model:none', 'the session is still the one the alias opened')
          assert.deepStrictEqual(modelsOf(yield* messagesOf(threadId), 'vibe').at(-1), {
            model: 'mistral-medium-3-1',
            provider: 'vibe',
            effort: null,
          })

          // With nothing selected, a fresh Vibe session takes the runtime's own builtin default alias.
          const plain = yield* threadWith('no model at all')
          yield* kernel.invoke(agentRun, { threadId: plain, agent: 'vibe', wait: true })
          assert.include(textOf(yield* messagesOf(plain)), 'resume:none model:deepseek-v4-1-flash-1017')
        }),
      ),
    spawns(6),
  )

  live(
    'opens a fresh session when the reasoning effort changes, resumes it when it does not, and sends none for a model nobody lists levels for',
    () =>
      withSession(
        'vibe',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('first')
            const ask = (thread: string, model: string, reasoningEffort?: ReasoningEffort) =>
              Effect.gen(function* () {
                const asked = { threadId: thread, agent: 'vibe', model: `vibe/${model}`, wait: true as const }
                const run = yield* kernel.invoke(agentRun, reasoningEffort === undefined ? asked : { ...asked, reasoningEffort })
                assert.strictEqual(run.state, 'completed')

                return textOf(yield* messagesOf(thread))
              })
            const next = (text: string) => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })

            assert.include(yield* ask(threadId, 'thinker', 'high'), 'resume:none model:thinker thinking:high')
            yield* next('second')
            assert.include(yield* ask(threadId, 'thinker', 'high'), 'second resume:vibe-sess-1 model:none thinking:none')
            yield* next('third')
            assert.include(yield* ask(threadId, 'thinker', 'off'), 'resume:none model:thinker thinking:off', 'Vibe keeps a session at its level')
            yield* next('fourth')
            // Low is not one of its levels, and a request to think never turns thinking off.
            assert.include(yield* ask(threadId, 'thinker', 'low'), 'resume:none model:thinker thinking:high')

            const unlisted = yield* threadWith('nobody lists this one')
            assert.include(yield* ask(unlisted, 'unlisted', 'high'), 'resume:none model:unlisted thinking:none')
          }),
        { plugins: [listing({ thinker: ['off', 'high'] })] },
      ),
    spawns(5),
  )
})
