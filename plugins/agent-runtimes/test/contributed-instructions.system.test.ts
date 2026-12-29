import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { instructionsPlugin } from '@notrecode/instructions'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesSend } from '@notrecode/threads/contracts'
import { Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { McpGatewayServers } from '../src/index.ts'
import { contributors } from './contributors.ts'
import { firstBootInSetup, live, messagesOf, type RuntimeMode, scratch, session, sessionMarkers, spawns, textOf, threadWith } from './harness.ts'

/**
 * A plugin adds a document to `instructions.resolve` and a thread run by an external CLI reads it: in the CLI's own system prompt when it appends to one, else in the first message.
 *
 * The landing gate runs this file for a change to 'plugins/agent-runtimes/src/turn.ts' or 'plugins/agent-runtimes/src/session-kept.ts'.
 */

/** One thread on `mode`'s runtime: the launches it asked for, and a way to take one more turn. */
const withDocuments = <A>(
  mode: RuntimeMode,
  documents: Map<string, string>,
  use: (at: {
    readonly launches: ReadonlyArray<ReadonlyArray<string>>
    readonly turn: (text: string) => Effect.Effect<string, unknown, Kernel>
    readonly markers: Effect.Effect<ReadonlyArray<string>, unknown, Kernel>
  }) => Effect.Effect<A, unknown, Kernel>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dirs = yield* scratch
    yield* fs.writeFileString(`${dirs.workspace}/AGENTS.md`, 'THE-PROJECT-FILE every CLI reads by itself.\n')
    const launches: Array<ReadonlyArray<string>> = []
    yield* session(
      {
        ...dirs,
        mode,
        // The gateway is part of a real launch: its server name and allow rule stand before the instructions.
        mcpGateway: McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined } }),
        plugins: [instructionsPlugin({ home: dirs.home }), ...contributors(documents)],
        spawner: real =>
          ChildProcessSpawner.make(command =>
            Effect.andThen(
              Effect.sync(() => {
                if (ChildProcess.isStandardCommand(command)) launches.push(command.args.map(String))
              }),
              real.spawn(command),
            ),
          ),
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threadId = yield* threadWith('first')
        let sent = false
        let read = 0
        yield* use({
          launches,
          markers: Effect.map(messagesOf(threadId), sessionMarkers),
          turn: text =>
            Effect.gen(function* () {
              if (sent) yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })
              sent = true
              const done = yield* kernel.invoke(agentRun, { threadId, agent: mode === 'claude' ? 'claude-code' : mode, wait: true })
              assert.strictEqual(done.state, 'completed')
              const messages = yield* messagesOf(threadId)
              const answered = textOf(messages.slice(read))
              read = messages.length

              return answered
            }),
        })
      }),
    )
  })

/** The system text a launch appended, or null. */
const appendedIn = (args: ReadonlyArray<string> | undefined) => {
  const at = args?.indexOf('--append-system-prompt') ?? -1
  return at < 0 ? null : (args?.[at + 1] ?? null)
}

/**
 * A launch without its two parts that change per turn and never enter the prompt: the session to continue, and the run
 * id in the gateway's environment. What is left decides the prompt's cached prefix.
 */
const withoutTurn = (args: ReadonlyArray<string>) => {
  const at = args.indexOf('--resume')
  const rest = at < 0 ? args : args.toSpliced(at, 2)
  return rest.map(arg => arg.replace(/"NOTRE_RUN_ID":"[^"]*"/, '"NOTRE_RUN_ID":"any"'))
}

/** The launches of the CLI itself, by a word every one of them carries. */
const of = (launches: ReadonlyArray<ReadonlyArray<string>>, word: string) => launches.filter(args => args.some(arg => arg.includes(word)))

firstBootInSetup()

describe.concurrent('the documents plugins contribute, in a thread an external CLI runs', () => {
  live(
    'Claude Code gets each plugin’s document in its system prompt, without the project files, and the same launch text on a resume',
    () => {
      const documents = new Map([
        ['cards', 'DRAW-A-CARD'],
        ['pins', 'READ-PAGE-7'],
      ])
      return withDocuments('claude', documents, ({ turn, launches, markers }) =>
        Effect.gen(function* () {
          const first = yield* turn('first')
          assert.include(first, 'prompt:first resume:none', 'the person’s message reaches the CLI as written')
          const second = yield* turn('second')
          assert.include(second, 'prompt:second resume:sess-1')
          const [opened, resumed] = of(launches, 'fake-cli.mjs').map(appendedIn)
          assert.include(opened ?? '', 'DRAW-A-CARD')
          assert.include(opened ?? '', 'READ-PAGE-7')
          assert.notInclude(opened ?? '', 'THE-PROJECT-FILE')
          assert.strictEqual(resumed, opened, 'the cached prefix and a warm process stay valid')
          assert.deepStrictEqual(yield* markers, ['sess-1'], 'an unchanged session posts no second marker')
        }),
      )
    },
    spawns(2),
  )

  live(
    'three turns of one Claude session launch the CLI with the same arguments, so the cached prefix stays the same',
    () =>
      withDocuments('claude', new Map([['cards', 'DRAW-A-CARD']]), ({ turn, launches }) =>
        Effect.gen(function* () {
          yield* turn('first')
          assert.include(yield* turn('second'), 'prompt:second resume:sess-1')
          assert.include(yield* turn('third'), 'prompt:third resume:sess-1')
          const [opened, ...later] = of(launches, 'fake-cli.mjs').map(withoutTurn)
          assert.include(opened ?? [], '--mcp-config', 'the launch carries the gateway, as a real one does')
          assert.isNotEmpty(later)
          for (const args of later) assert.deepStrictEqual(args, opened)
        }),
      ),
    spawns(3),
  )

  live(
    'a document that changes while a Claude session lives reaches it once, in the message, and the launch text stays',
    () => {
      const documents = new Map([['cards', 'DRAW-A-CARD']])
      return withDocuments('claude', documents, ({ turn, launches }) =>
        Effect.gen(function* () {
          yield* turn('first')
          documents.set('cards', 'DRAW-TWO-CARDS')
          assert.include(yield* turn('second'), 'DRAW-TWO-CARDS')
          assert.notInclude(yield* turn('third'), 'DRAW-TWO-CARDS')
          documents.delete('cards')
          assert.include(yield* turn('fourth'), 'The instructions from fixture:cards no longer apply.')
          assert.notInclude(yield* turn('fifth'), 'no longer apply')
          assert.strictEqual(new Set(of(launches, 'fake-cli.mjs').map(appendedIn)).size, 1)
        }),
      )
    },
    spawns(5),
  )

  live(
    'a summary of a Claude session tells a document changed in a message again, once, and the message after does not; the system prompt stays the same',
    () => {
      const documents = new Map([['cards', 'DRAW-A-CARD']])
      return withDocuments('claude', documents, ({ turn, launches }) =>
        Effect.gen(function* () {
          yield* turn('first')
          documents.set('cards', 'DRAW-TWO-CARDS')
          assert.include(yield* turn('second'), 'DRAW-TWO-CARDS', 'the changed document reaches the session in its message')
          yield* turn('COMPACTS')
          const after = yield* turn('fourth')
          assert.strictEqual(after.split('DRAW-TWO-CARDS').length - 1, 1, 'the next message carries the changed document once')
          assert.notInclude(yield* turn('fifth'), 'DRAW-TWO-CARDS', 'the message after that does not')
          assert.strictEqual(new Set(of(launches, 'fake-cli.mjs').map(appendedIn)).size, 1, 'every launch has the same system prompt')
        }),
      )
    },
    spawns(5),
  )

  live(
    'a requesting status line that is not a summary empties nothing: the document told in a message is not told again',
    () => {
      const documents = new Map([['cards', 'DRAW-A-CARD']])
      return withDocuments('claude', documents, ({ turn }) =>
        Effect.gen(function* () {
          yield* turn('first')
          documents.set('cards', 'DRAW-TWO-CARDS')
          assert.include(yield* turn('second'), 'DRAW-TWO-CARDS', 'the changed document reaches the session in its message')
          assert.notInclude(yield* turn('status-requesting'), 'DRAW-TWO-CARDS', 'the turn whose CLI reports requesting is not told it again')
          assert.notInclude(yield* turn('fourth'), 'DRAW-TWO-CARDS', 'the turn after the requesting line does not tell it again')
        }),
      )
    },
    spawns(4),
  )

  live(
    'after a failed summary, a requesting status line does not make the next message tell the changed document again',
    () => {
      const documents = new Map([['cards', 'DRAW-A-CARD']])
      return withDocuments('claude', documents, ({ turn }) =>
        Effect.gen(function* () {
          yield* turn('first')
          documents.set('cards', 'DRAW-TWO-CARDS')
          assert.include(yield* turn('second'), 'DRAW-TWO-CARDS', 'the changed document reaches the session in its message')
          yield* turn('COMPACT-FAILS')
          assert.notInclude(yield* turn('fourth'), 'DRAW-TWO-CARDS', 'the message after the failed summary does not tell it again')
        }),
      )
    },
    spawns(4),
  )

  live(
    'pi gets them in its system prompt and OpenCode at the head of the first message only',
    () =>
      Effect.gen(function* () {
        const documents = new Map([['cards', 'DRAW-A-CARD']])
        yield* withDocuments('pi', documents, ({ turn, launches }) =>
          Effect.gen(function* () {
            assert.include(yield* turn('first'), 'prompt:first session:none')
            assert.include(appendedIn(of(launches, 'fake-pi.mjs')[0]) ?? '', 'DRAW-A-CARD')
          }),
        )
        yield* withDocuments('opencode', documents, ({ turn }) =>
          Effect.gen(function* () {
            const first = yield* turn('first')
            assert.include(first, 'DRAW-A-CARD')
            assert.include(first, '</notrecode-instructions>\n\nfirst session:none')
            assert.notInclude(first, 'THE-PROJECT-FILE')
            assert.include(yield* turn('second'), 'prompt:second session:ses-1', 'a resumed session is not told again')
          }),
        )
      }),
    spawns(3),
  )
})
